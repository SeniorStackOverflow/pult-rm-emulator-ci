#!/usr/bin/env python3
"""Пульт host bridge.

Runs on the owner's computer, discovers iOS targets through IDB and Android
targets through ADB, and executes panel commands on the selected target.
The bridge authenticates with its own bearer token. Child phones do not get
a separate token.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

AGENT_VERSION = "2.2.0"
HEARTBEAT_EVERY = 6
POLL_WAIT = 12
MAX_OUTPUT = 30_000
RETRIES = 4

ALLOWED_KEYEVENTS = {
    "BACK": "KEYCODE_BACK",
    "HOME": "KEYCODE_HOME",
    "RECENTS": "KEYCODE_APP_SWITCH",
    "POWER": "KEYCODE_POWER",
    "VOLUME_UP": "KEYCODE_VOLUME_UP",
    "VOLUME_DOWN": "KEYCODE_VOLUME_DOWN",
}
IDB_BUTTON_MAP = {
    "HOME": "HOME",
    "POWER": "LOCK",
    "LOCK": "LOCK",
    "VOLUME_UP": "SIRI",
    "BACK": "HOME",
}
_PKG_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$")
_LS_LINE_RE = re.compile(
    r"^([d\-l])[rwxstST\-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)?\s*(?:\d{4}-\d{2}-\d{2}|\w{3}\s+\d+)\s+[\d:]+\s+(.+)$"
)
_WM_SIZE_RE = re.compile(r"(?:Override|Physical)\s+size:\s*(\d+)\s*x\s*(\d+)", re.IGNORECASE)


def _clamp_int(val, lo: int = 0, hi: int = 10_000, default: int = 0) -> int:
    try:
        num = int(round(float(val)))
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, num))


def is_safe_pkg(pkg: str) -> bool:
    return bool(pkg and len(pkg) <= 160 and _PKG_RE.match(pkg))


def safe_adb_input_text(text: str) -> str:
    cleaned = "".join(ch if 32 <= ord(ch) <= 126 else "" for ch in str(text or ""))[:500]
    return shlex.quote(cleaned.replace(" ", "%s"))


def parse_ls_la(output: str) -> list[dict]:
    entries: list[dict] = []
    for raw in (output or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("total "):
            continue
        match = _LS_LINE_RE.match(line)
        if not match:
            continue
        name = match.group(3).strip().split(" -> ", 1)[0].strip()
        if not name or name in {".", ".."}:
            continue
        entries.append(
            {
                "name": name,
                "dir": match.group(1) == "d",
                "size": int(match.group(2)) if match.group(2) is not None else None,
            }
        )
    return entries


def parse_adb_notifications(dump: str) -> list[dict]:
    items: list[dict] = []
    cur_pkg = ""
    cur_title = ""
    cur_text = ""

    def flush():
        nonlocal cur_pkg, cur_title, cur_text
        if cur_pkg and (cur_title or cur_text):
            items.append({"packageName": cur_pkg, "title": cur_title[:160], "text": cur_text[:300]})
        cur_pkg = ""
        cur_title = ""
        cur_text = ""

    for raw in (dump or "").splitlines():
        line = raw.strip()
        if "NotificationRecord(" in line:
            flush()
            m_pkg = re.search(r"\bpkg=([A-Za-z0-9._-]+)", line)
            cur_pkg = m_pkg.group(1) if m_pkg else ""
            continue
        if not cur_pkg:
            continue
        if "android.title=" in line and not cur_title:
            m_val = re.search(r"android\.title=String \(([^)]*)\)|android\.title=(.+)", line)
            if m_val:
                cur_title = (m_val.group(1) or m_val.group(2) or "").strip()
        elif "android.text=" in line and not cur_text:
            m_val = re.search(r"android\.text=String \(([^)]*)\)|android\.text=(.+)", line)
            if m_val:
                val = (m_val.group(1) or m_val.group(2) or "").strip()
                if val.lower() != "null":
                    cur_text = val
        if len(items) >= 40:
            break
    flush()
    return items[:40]


def parse_wm_size(output: str) -> tuple[int, int] | None:
    matches = _WM_SIZE_RE.findall(output or "")
    if not matches:
        return None
    w, h = matches[-1]
    return int(w), int(h)


def which(name: str) -> str | None:
    return shutil.which(name)


def clip(text: str, limit: int = MAX_OUTPUT) -> str:
    text = text or ""
    return text if len(text) <= limit else text[:limit] + "\n…[truncated]"


def run(cmd, timeout=25, binary=False, input_bytes=None):
    try:
        completed = subprocess.run(
            cmd,
            input=input_bytes,
            capture_output=True,
            timeout=timeout,
        )
        if binary:
            return completed.returncode, completed.stdout or b"", (completed.stderr or b"").decode("utf-8", "replace")
        return (
            completed.returncode,
            (completed.stdout or b"").decode("utf-8", "replace"),
            (completed.stderr or b"").decode("utf-8", "replace"),
        )
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or (b"" if binary else "")
        err = exc.stderr or b""
        if binary:
            return 124, out if isinstance(out, bytes) else b"", "timeout"
        text = out.decode("utf-8", "replace") if isinstance(out, bytes) else (out or "")
        err_text = err.decode("utf-8", "replace") if isinstance(err, bytes) else (err or "")
        return 124, text, (err_text + "\ntimeout").strip()
    except Exception as exc:  # noqa: BLE001
        if binary:
            return 1, b"", str(exc)
        return 1, "", str(exc)


class Bridge:
    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.locks: dict[str, threading.Lock] = {}
        self.lock_guard = threading.Lock()

    def request(self, method: str, path: str, payload=None, timeout=30):
        data = None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            "User-Agent": f"pult-bridge/{AGENT_VERSION}",
        }
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        last_error = "network"
        for attempt in range(RETRIES):
            req = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    body = resp.read().decode("utf-8")
                    return resp.status, json.loads(body) if body else {}
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", errors="replace")
                try:
                    parsed = json.loads(body) if body else {}
                except json.JSONDecodeError:
                    parsed = {"error": body}
                if exc.code < 500 and exc.code != 429:
                    return exc.code, parsed
                last_error = parsed.get("error") or f"HTTP {exc.code}"
            except Exception as exc:  # noqa: BLE001
                last_error = str(exc)
            time.sleep(min(4, 0.4 * (2 ** attempt)))
        raise RuntimeError(last_error)

    def target_lock(self, key: str) -> threading.Lock:
        with self.lock_guard:
            self.locks.setdefault(key, threading.Lock())
            return self.locks[key]

    def discover(self):
        targets = []
        caps = ["bridge"]
        if which("adb"):
            caps.append("adb")
            targets.extend(self.adb_targets())
        if which("idb"):
            caps.append("idb")
            targets.extend(self.idb_targets())
        return caps, targets

    def adb_targets(self):
        code, out, err = run(["adb", "devices", "-l"], timeout=12)
        targets = []
        if code != 0 or "daemon" in (err or "") and "List of devices" not in out:
            # Transient adb server failure (e.g. port 5037 refused): restart the
            # server and retry once; never mark the bridge broken, next poll retries.
            run(["adb", "start-server"], timeout=20)
            code, out, err = run(["adb", "devices", "-l"], timeout=12)
            if code != 0:
                return targets
        for line in out.splitlines():
            parts = line.split()
            if len(parts) < 2 or parts[0] == "List":
                continue
            serial, state = parts[0], parts[1]
            if state not in {"device", "offline", "unauthorized"}:
                continue
            model = serial
            os_version = ""
            for item in parts[2:]:
                if item.startswith("model:"):
                    model = item.split(":", 1)[1].replace("_", " ")
            if state == "device":
                pcode, pout, _ = run(["adb", "-s", serial, "shell", "getprop", "ro.build.version.release"], timeout=8)
                if pcode == 0:
                    os_version = pout.strip()
                mcode, mout, _ = run(["adb", "-s", serial, "shell", "getprop", "ro.product.model"], timeout=8)
                if mcode == 0 and mout.strip():
                    model = mout.strip()
            targets.append(
                {
                    "targetId": serial,
                    "name": model,
                    "platform": "adb",
                    "model": model,
                    "osName": "Android",
                    "osVersion": os_version,
                    "state": state,
                    "companion": "wireless" if ":" in serial else "usb",
                    "online": state == "device",
                }
            )
        return targets

    def idb_targets(self):
        code, out, _ = run(["idb", "list-targets", "--json"], timeout=12)
        targets = []
        text = out.strip()
        rows = []
        if code == 0 and text:
            try:
                parsed = json.loads(text)
                if isinstance(parsed, list):
                    rows = parsed
                elif isinstance(parsed, dict):
                    rows = [parsed]
            except json.JSONDecodeError:
                # Real fb-idb outputs NDJSON (one JSON object per line).
                for line in text.splitlines():
                    line = line.strip()
                    if not line.startswith("{"):
                        continue
                    try:
                        item = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(item, dict):
                        rows.append(item)
        if rows:
            for row in rows:
                if not isinstance(row, dict):
                    continue
                udid = str(row.get("udid") or row.get("UDID") or "")
                if not udid:
                    continue
                state = str(row.get("state") or row.get("State") or "")
                targets.append(
                    {
                        "targetId": udid,
                        "name": str(row.get("name") or row.get("Name") or udid),
                        "platform": "ios",
                        "model": str(row.get("name") or row.get("Name") or udid),
                        "osName": "iOS",
                        "osVersion": str(row.get("os_version") or row.get("osVersion") or ""),
                        "state": state,
                        "companion": str(row.get("companion") or ""),
                        "online": state.lower() in {"booted", "connected", ""} or "booted" in state.lower(),
                    }
                )
        else:
            code, out, _ = run(["idb", "list-targets"], timeout=12)
            if code == 0:
                for line in out.splitlines():
                    parts = [part.strip() for part in line.split("|")]
                    if len(parts) < 2 or parts[0].lower() in {"udid", "name"}:
                        continue
                    # Real fb-idb: Name | UDID | State | Type | OS Version | Arch | Companion
                    # Legacy/harness: UDID | Name | Type | OS Version | State | Companion
                    if len(parts) >= 3 and parts[2].lower() in {"booted", "shutdown", "creating", "booting", "shutting down", "connected"}:
                        name, udid, state = parts[0], parts[1], parts[2]
                        os_ver = parts[4] if len(parts) > 4 else ""
                        companion = parts[6] if len(parts) > 6 else (parts[5] if len(parts) > 5 else "")
                    else:
                        udid, name = parts[0], parts[1] or parts[0]
                        os_ver = parts[3] if len(parts) > 3 else ""
                        state = parts[4] if len(parts) > 4 else ""
                        companion = parts[5] if len(parts) > 5 else ""
                    if not udid:
                        continue
                    targets.append(
                        {
                            "targetId": udid,
                            "name": name or udid,
                            "platform": "ios",
                            "model": name or udid,
                            "osName": "iOS",
                            "osVersion": os_ver,
                            "state": state,
                            "companion": companion,
                            "online": "boot" in state.lower() or "connect" in state.lower(),
                        }
                    )
        targets.sort(key=lambda item: (not item["online"], item["name"]))
        online_targets = [item for item in targets if item["online"]]
        if len(targets) > 20:
            offline_slots = max(0, 20 - len(online_targets))
            offline_targets = [item for item in targets if not item["online"]][:offline_slots]
            targets = online_targets + offline_targets
        return targets

    def heartbeat(self):
        caps, targets = self.discover()
        status, body = self.request(
            "POST",
            "/api/device/heartbeat",
            {
                "model": "Pult bridge",
                "os": {"name": "bridge", "version": AGENT_VERSION},
                "capabilities": caps,
                "agentVersion": AGENT_VERSION,
                "targets": targets,
            },
        )
        if status >= 400:
            raise RuntimeError(body.get("error") or f"heartbeat HTTP {status}")
        return targets

    def next_command(self):
        status, body = self.request("GET", f"/api/device/commands/next?wait={POLL_WAIT}", timeout=POLL_WAIT + 12)
        if status >= 400:
            raise RuntimeError(body.get("error") or f"poll HTTP {status}")
        return body.get("command")

    def report(self, command_id, exit_code, stdout, stderr, payload=None):
        status, body = self.request(
            "POST",
            f"/api/device/commands/{command_id}/result",
            {
                "exitCode": int(exit_code),
                "stdout": clip(stdout),
                "stderr": clip(stderr),
                "payload": payload or {},
            },
        )
        if status >= 400:
            raise RuntimeError(body.get("error") or f"result HTTP {status}")

    def upload(self, device_id, name, mime, content: bytes):
        status, body = self.request(
            "POST",
            "/api/device/files",
            {
                "deviceId": device_id,
                "name": name,
                "mime": mime,
                "contentBase64": base64.b64encode(content).decode("ascii"),
            },
            timeout=60,
        )
        if status >= 400:
            raise RuntimeError(body.get("error") or f"upload HTTP {status}")
        return body.get("file") or {}

    def download(self, file_id):
        status, body = self.request("GET", f"/api/device/files/{file_id}", timeout=60)
        if status >= 400:
            raise RuntimeError(body.get("error") or f"download HTTP {status}")
        return body.get("name") or "download.bin", base64.b64decode(body.get("contentBase64") or "")

    def execute(self, command):
        platform = command.get("platform") or ""
        target = command.get("targetId") or ""
        kind = command.get("type")
        payload = command.get("payload") or {}
        if kind == "list_targets" or not target:
            caps, targets = self.discover()
            return 0, json.dumps(targets, ensure_ascii=False), "", {"targets": targets, "capabilities": caps}
        if platform == "adb":
            return self.exec_adb(command.get("deviceId"), target, kind, payload)
        if platform == "ios":
            return self.exec_idb(command.get("deviceId"), target, kind, payload)
        return 1, "", f"неизвестная платформа {platform}", {}

    def exec_adb(self, device_id, serial, kind, payload):
        def adb(args, timeout=25, binary=False):
            return run(["adb", "-s", serial, *args], timeout=timeout, binary=binary)

        if kind == "ping":
            code, out, err = adb(["shell", "echo", "pong"])
            return code, out or "pong", err, {"serial": serial}
        if kind == "list_apps":
            code, out, err = adb(["shell", "pm", "list", "packages", "-3"])
            apps = [line.replace("package:", "").strip() for line in out.splitlines() if line.strip()]
            return code, "\n".join(apps), err, {"apps": apps, "count": len(apps)}
        if kind == "launch_app":
            app = str(payload.get("app") or "")
            code, out, err = adb(["shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"])
            return code, out, err, {"app": app}
        if kind == "terminate_app":
            app = str(payload.get("app") or "")
            code, out, err = adb(["shell", "am", "force-stop", app])
            return code, out or f"stopped {app}", err, {"app": app}
        if kind == "open_url":
            url = str(payload.get("url") or "")
            code, out, err = adb(["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url])
            return code, out, err, {"url": url}
        if kind == "shell":
            command = str(payload.get("command") or "")
            code, out, err = adb(["shell", command], timeout=40)
            return code, out, err, {"adb": True}
        if kind == "screenshot":
            code, raw, err = adb(["exec-out", "screencap", "-p"], timeout=20, binary=True)
            if code != 0 or not raw:
                return code or 1, "", err or "снимок не получен", {}
            saved = self.upload(device_id, "screenshot.png", "image/png", raw)
            return 0, f"screenshot {len(raw)} bytes", "", {"fileId": saved.get("id"), "screenshot": True}
        if kind == "clipboard_get":
            code, out, err = adb(["shell", "cmd", "clipboard", "get"])
            text = out if code == 0 else ""
            return 0, text, "" if code == 0 else err, {"text": text, "eventKind": "clipboard", "eventTitle": "Буфер обмена", "eventBody": text[:500]}
        if kind == "clipboard_set":
            text = str(payload.get("text") or "")
            code, out, err = adb(["shell", "cmd", "clipboard", "set", text])
            return code, out or "clipboard updated", err, {"text": text}
        if kind == "file_list":
            remote = str(payload.get("path") or "/sdcard")
            code, out, err = adb(["shell", "ls", "-la", remote])
            return code, out, err, {"path": remote, "entries": parse_ls_la(out)}
        if kind == "input":
            mode = str(payload.get("mode") or "").lower()
            if mode == "tap":
                x = _clamp_int(payload.get("x"), 0, 10_000)
                y = _clamp_int(payload.get("y"), 0, 10_000)
                code, out, err = adb(["shell", "input", "tap", str(x), str(y)], timeout=12)
                return code, out or f"tap {x} {y}", err, {"mode": "tap", "x": x, "y": y}
            if mode == "swipe":
                x1 = _clamp_int(payload.get("x1"), 0, 10_000)
                y1 = _clamp_int(payload.get("y1"), 0, 10_000)
                x2 = _clamp_int(payload.get("x2"), 0, 10_000)
                y2 = _clamp_int(payload.get("y2"), 0, 10_000)
                dur = _clamp_int(payload.get("durationMs"), 50, 5000, 300)
                code, out, err = adb(["shell", "input", "swipe", str(x1), str(y1), str(x2), str(y2), str(dur)], timeout=15)
                return code, out or f"swipe {x1} {y1} -> {x2} {y2} ({dur}ms)", err, {"mode": "swipe", "x1": x1, "y1": y1, "x2": x2, "y2": y2, "durationMs": dur}
            if mode == "keyevent":
                key = str(payload.get("key") or "").upper()
                keycode = ALLOWED_KEYEVENTS.get(key)
                if not keycode:
                    return 1, "", f"неподдерживаемая клавиша: {key}", {}
                code, out, err = adb(["shell", "input", "keyevent", keycode], timeout=12)
                return code, out or f"keyevent {key}", err, {"mode": "keyevent", "key": key, "keycode": keycode}
            if mode == "text":
                raw_text = str(payload.get("text") or "")
                escaped = safe_adb_input_text(raw_text)
                if escaped == "''":
                    return 1, "", "пустой или не-ASCII текст", {}
                code, out, err = adb(["shell", f"input text {escaped}"], timeout=12)
                return code, out or "text entered", err, {"mode": "text"}
            return 1, "", f"неизвестный режим input: {mode}", {}
        if kind == "clear_app_data":
            app = str(payload.get("app") or "").strip()
            if not is_safe_pkg(app):
                return 1, "", f"некорректное имя пакета: {app}", {}
            code, out, err = adb(["shell", "pm", "clear", app], timeout=20)
            return code, out or f"cleared {app}", err, {"app": app}
        if kind == "uninstall_app":
            app = str(payload.get("app") or "").strip()
            if not is_safe_pkg(app):
                return 1, "", f"некорректное имя пакета: {app}", {}
            code, out, err = adb(["uninstall", app], timeout=40)
            return code, out or f"uninstalled {app}", err, {"app": app}
        if kind == "notifications_list":
            code, out, err = adb(["shell", "dumpsys", "notification", "--noredact"], timeout=15)
            if code != 0:
                return code, out, err, {}
            items = parse_adb_notifications(out)
            summary = "\n".join(f"{n['packageName']} | {n['title']} | {n['text']}" for n in items)
            return 0, summary or "(нет уведомлений)", "", {"count": len(items), "notifications": items}
        if kind == "file_download":
            remote = str(payload.get("path") or "")
            with tempfile.TemporaryDirectory() as folder:
                local = str(Path(folder) / (Path(remote).name or "download.bin"))
                code, out, err = adb(["pull", remote, local], timeout=40)
                if code != 0:
                    return code, out, err, {}
                data = Path(local).read_bytes()
                saved = self.upload(device_id, Path(local).name, "application/octet-stream", data)
                return 0, f"uploaded {Path(local).name}", "", {"fileId": saved.get("id"), "eventKind": "file", "eventTitle": "Файл скачан", "eventBody": Path(local).name}
        if kind == "file_write":
            remote = str(payload.get("path") or "")
            content = str(payload.get("content") or "")
            if not remote or not content:
                return 1, "", "нужны путь и содержимое", {}
            with tempfile.TemporaryDirectory() as folder:
                local = str(Path(folder) / "note.txt")
                Path(local).write_text(content, encoding="utf-8")
                code, out, err = adb(["push", local, remote], timeout=40)
                return code, out or f"wrote {remote}", err, {"path": remote}
        if kind == "sms_send":
            return 1, "", "отправка SMS доступна в Termux или SDK, не через голый ADB host", {}
        if kind in {"file_upload", "install_app"}:
            file_id = str(payload.get("fileId") or "")
            if file_id:
                name, data = self.download(file_id)
                with tempfile.TemporaryDirectory() as folder:
                    local = str(Path(folder) / name)
                    Path(local).write_bytes(data)
                    if kind == "install_app":
                        code, out, err = adb(["install", "-r", local], timeout=90)
                        return code, out, err, {"fileId": file_id}
                    remote = str(payload.get("path") or "/sdcard")
                    code, out, err = adb(["push", local, remote], timeout=40)
                    return code, out, err, {"path": remote}
            if kind == "install_app" and payload.get("path"):
                code, out, err = adb(["install", "-r", str(payload.get("path"))], timeout=90)
                return code, out, err, {}
            if kind == "install_app" and payload.get("url"):
                return 1, "", "мост устанавливает APK из загруженного файла или локального пути", {}
            return 1, "", "нет файла", {}
        if kind in {"vibrate", "ring", "sms_list", "notifications_list", "notify"}:
            return 1, "", "эта команда доступна в Termux или SDK, не через голый ADB host", {}
        return 1, "", f"unknown command {kind}", {}

    def exec_idb(self, device_id, udid, kind, payload):
        def idb(args, timeout=25):
            return run(["idb", *args, "--udid", udid], timeout=timeout)

        if kind == "ping":
            targets = self.idb_targets()
            online = any(item["targetId"] == udid and item["online"] for item in targets)
            return (0 if online else 1), (f"pong {udid}" if online else ""), ("" if online else "цель не в сети"), {"udid": udid}
        if kind == "list_apps":
            code, out, err = idb(["list-apps"])
            return code, out, err, {}
        if kind == "launch_app":
            app = str(payload.get("app") or "")
            code, out, err = idb(["launch", app])
            return code, out, err, {"app": app}
        if kind == "terminate_app":
            app = str(payload.get("app") or "")
            code, out, err = idb(["terminate", app])
            return code, out, err, {"app": app}
        if kind == "open_url":
            url = str(payload.get("url") or "")
            code, out, err = idb(["open", url])
            return code, out, err, {"url": url}
        if kind == "shell":
            return 1, "", "произвольный shell на iOS через IDB не выполняется", {}
        if kind == "screenshot":
            with tempfile.TemporaryDirectory() as folder:
                local = str(Path(folder) / "screenshot.png")
                code, out, err = idb(["screenshot", local], timeout=20)
                if code != 0:
                    return code, out, err, {}
                data = Path(local).read_bytes()
                saved = self.upload(device_id, "screenshot.png", "image/png", data)
                return 0, f"screenshot {len(data)} bytes", "", {"fileId": saved.get("id"), "screenshot": True}
        if kind == "clipboard_get":
            code, out, err = idb(["clipboard", "get"])
            if code != 0 and which("xcrun"):
                code, out, err = run(["xcrun", "simctl", "pbpaste", udid], timeout=8)
            text = out if code == 0 else ""
            return (0 if code == 0 else code), text, err if code else "", {"text": text, "eventKind": "clipboard", "eventTitle": "Буфер обмена", "eventBody": text[:500]}
        if kind == "clipboard_set":
            text = str(payload.get("text") or "")
            code, out, err = run(["idb", "clipboard", "set", text, "--udid", udid], timeout=12)
            if code != 0 and which("xcrun"):
                try:
                    completed = subprocess.run(["xcrun", "simctl", "pbcopy", udid], input=text.encode("utf-8"), capture_output=True, timeout=8)
                    code, out, err = completed.returncode, completed.stdout.decode("utf-8", "replace"), completed.stderr.decode("utf-8", "replace")
                except Exception as exc:  # noqa: BLE001
                    code, out, err = 1, "", str(exc)
            return code, out or "clipboard updated", err, {"text": text}
        if kind == "file_list":
            remote = str(payload.get("path") or "/")
            code, out, err = idb(["file", "ls", remote])
            return code, out, err, {"path": remote}
        if kind == "input":
            mode = str(payload.get("mode") or "").lower()
            if mode == "tap":
                x = _clamp_int(payload.get("x"), 0, 10_000)
                y = _clamp_int(payload.get("y"), 0, 10_000)
                code, out, err = idb(["ui", "tap", str(x), str(y)], timeout=12)
                return code, out or f"tap {x} {y}", err, {"mode": "tap", "x": x, "y": y}
            if mode == "swipe":
                x1 = _clamp_int(payload.get("x1"), 0, 10_000)
                y1 = _clamp_int(payload.get("y1"), 0, 10_000)
                x2 = _clamp_int(payload.get("x2"), 0, 10_000)
                y2 = _clamp_int(payload.get("y2"), 0, 10_000)
                code, out, err = idb(["ui", "swipe", str(x1), str(y1), str(x2), str(y2)], timeout=15)
                return code, out or f"swipe {x1} {y1} -> {x2} {y2}", err, {"mode": "swipe", "x1": x1, "y1": y1, "x2": x2, "y2": y2}
            if mode == "keyevent":
                key = str(payload.get("key") or "").upper()
                btn = IDB_BUTTON_MAP.get(key)
                if not btn:
                    return 1, "", f"кнопка {key} не поддерживается на iOS через IDB", {}
                code, out, err = idb(["ui", "button", btn], timeout=12)
                return code, out or f"button {btn}", err, {"mode": "keyevent", "key": key, "button": btn}
            if mode == "text":
                raw_text = str(payload.get("text") or "")[:500]
                if not raw_text:
                    return 1, "", "пустой текст", {}
                code, out, err = idb(["ui", "text", raw_text], timeout=12)
                return code, out or "text entered", err, {"mode": "text"}
            return 1, "", f"неизвестный режим input: {mode}", {}
        if kind == "uninstall_app":
            app = str(payload.get("app") or "").strip()
            if not is_safe_pkg(app):
                return 1, "", f"некорректный bundle id: {app}", {}
            code, out, err = idb(["uninstall", app], timeout=40)
            return code, out or f"uninstalled {app}", err, {"app": app}
        if kind == "file_download":
            remote = str(payload.get("path") or "")
            with tempfile.TemporaryDirectory() as folder:
                local = str(Path(folder) / (Path(remote).name or "download.bin"))
                code, out, err = run(["idb", "file", "pull", remote, local, "--udid", udid], timeout=40)
                if code != 0:
                    code, out, err = run(["idb", "pull", remote, local, "--udid", udid], timeout=40)
                if code != 0:
                    return code, out, err, {}
                data = Path(local).read_bytes()
                saved = self.upload(device_id, Path(local).name, "application/octet-stream", data)
                return 0, f"uploaded {Path(local).name}", "", {"fileId": saved.get("id"), "eventKind": "file", "eventTitle": "Файл скачан", "eventBody": Path(local).name}
        if kind in {"file_write", "sms_send"}:
            return 1, "", f"команда {kind} недоступна через IDB", {}
        if kind in {"file_upload", "install_app"}:
            file_id = str(payload.get("fileId") or "")
            if file_id:
                name, data = self.download(file_id)
                with tempfile.TemporaryDirectory() as folder:
                    local = str(Path(folder) / name)
                    Path(local).write_bytes(data)
                    if kind == "install_app":
                        code, out, err = idb(["install", local], timeout=90)
                        return code, out, err, {"fileId": file_id}
                    remote = str(payload.get("path") or "/")
                    code, out, err = run(["idb", "file", "push", local, remote, "--udid", udid], timeout=40)
                    if code != 0:
                        code, out, err = run(["idb", "push", local, remote, "--udid", udid], timeout=40)
                    return code, out, err, {"path": remote}
            if kind == "install_app" and payload.get("path"):
                code, out, err = idb(["install", str(payload.get("path"))], timeout=90)
                return code, out, err, {}
            return 1, "", "нет файла IPA", {}
        return 1, "", f"unknown command {kind}", {}

    def handle(self, command):
        key = str(command.get("targetId") or command.get("deviceId") or "bridge")
        with self.target_lock(key):
            try:
                code, out, err, payload = self.execute(command)
            except Exception as exc:  # noqa: BLE001
                code, out, err, payload = 1, "", str(exc), {}
            self.report(command["id"], code, out, err, payload)

    def loop(self):
        print(f"Пульт мост {AGENT_VERSION} → {self.base_url}", flush=True)
        last_beat = 0.0
        workers: list[threading.Thread] = []
        while True:
            try:
                now = time.time()
                if now - last_beat >= HEARTBEAT_EVERY:
                    self.heartbeat()
                    last_beat = now
                workers = [worker for worker in workers if worker.is_alive()]
                command = self.next_command()
                if not command:
                    continue
                print(f"команда {command.get('id')} {command.get('type')} {command.get('targetId') or ''}", flush=True)
                worker = threading.Thread(target=self.handle, args=(command,), daemon=True)
                worker.start()
                workers.append(worker)
            except KeyboardInterrupt:
                print("остановлено", flush=True)
                return
            except Exception as exc:  # noqa: BLE001
                print(f"ошибка связи: {exc}", flush=True)
                time.sleep(2)


def main():
    parser = argparse.ArgumentParser(description="Пульт IDB/ADB bridge")
    parser.add_argument("--url", default=os.environ.get("PULT_URL", ""))
    parser.add_argument("--token", default=os.environ.get("BRIDGE_TOKEN") or os.environ.get("PULT_TOKEN", ""))
    parser.add_argument("--adb-connect", default=os.environ.get("PULT_ADB_CONNECT", ""), help="host:port для wireless ADB")
    args = parser.parse_args()
    if not args.url or not args.token:
        print("Нужны --url и --token", file=sys.stderr)
        return 2
    if args.adb_connect and which("adb"):
        run(["adb", "connect", args.adb_connect], timeout=15)
    Bridge(args.url, args.token).loop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
