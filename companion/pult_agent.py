#!/usr/bin/env python3
"""Пульт — companion agent for Android (Termux) and POSIX fallback.

The owner starts this process on their own phone. It authenticates with a
device token, reports real telemetry, and executes commands queued from the
control panel. Termux:API is used when the binaries and permissions exist;
otherwise the agent falls back to shell, getprop, and ADB.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

AGENT_VERSION = "2.0.0"
HEARTBEAT_EVERY = 8
POLL_WAIT = 15
MAX_FILE_BYTES = 1_500_000
MAX_OUTPUT = 30_000


def which(name: str) -> str | None:
    return shutil.which(name)


def run(cmd, timeout=25, shell=False, input_text=None):
    try:
        completed = subprocess.run(
            cmd,
            shell=shell,
            input=input_text,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return completed.returncode, completed.stdout or "", completed.stderr or ""
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode() if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode() if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return 124, out, (err + "\ntimeout").strip()
    except Exception as exc:  # noqa: BLE001
        return 1, "", str(exc)


def clip(text: str, limit: int = MAX_OUTPUT) -> str:
    text = text or ""
    return text if len(text) <= limit else text[:limit] + "\n…[truncated]"


def is_termux() -> bool:
    return bool(os.environ.get("TERMUX_VERSION") or Path("/data/data/com.termux").exists())


def is_android() -> bool:
    return is_termux() or Path("/system/build.prop").exists() or which("getprop") is not None


def getprop(name: str) -> str:
    if not which("getprop"):
        return ""
    code, out, _ = run(["getprop", name], timeout=5)
    return out.strip() if code == 0 else ""


def termux_json(binary: str, args=None, timeout=12):
    if not which(binary):
        return None
    code, out, err = run([binary, *(args or [])], timeout=timeout)
    if code != 0:
        return {"_error": err.strip() or out.strip() or f"{binary} failed"}
    text = out.strip()
    if not text:
        return {}
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"_raw": text}


def local_ip() -> str:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("1.1.1.1", 80))
        ip = sock.getsockname()[0]
        sock.close()
        return ip
    except Exception:
        return ""


def disk_usage():
    target = "/sdcard" if Path("/sdcard").exists() else str(Path.home())
    try:
        usage = shutil.disk_usage(target)
        return int(usage.free / 1024 / 1024), int(usage.total / 1024 / 1024)
    except Exception:
        return None, None


def battery_info():
    data = termux_json("termux-battery-status")
    if isinstance(data, dict) and "percentage" in data:
        status = str(data.get("status", "")).upper()
        return int(data.get("percentage") or 0), status in {"CHARGING", "FULL"}
    for base in (
        Path("/sys/class/power_supply/battery"),
        Path("/sys/class/power_supply/Battery"),
    ):
        cap = base / "capacity"
        status = base / "status"
        if cap.exists():
            try:
                percent = int(cap.read_text().strip())
                charging = status.exists() and status.read_text().strip().lower() in {"charging", "full"}
                return percent, charging
            except Exception:
                pass
    return None, None


def wifi_info():
    data = termux_json("termux-wifi-connectioninfo")
    if isinstance(data, dict) and not data.get("_error"):
        ssid = str(data.get("ssid") or "").strip('"')
        ip = str(data.get("ip") or "") or local_ip()
        return "wifi", ssid, ip
    ip = local_ip()
    if which("cmd"):
        code, out, _ = run(["cmd", "wifi", "status"], timeout=6)
        if code == 0 and out.strip():
            return "wifi", out.strip().splitlines()[0][:80], ip
    return ("wifi" if ip else "unknown"), "", ip


def installed_packages():
    packages = []
    if which("pm"):
        code, out, _ = run(["pm", "list", "packages", "-3"], timeout=20)
        if code == 0:
            packages = [line.replace("package:", "").strip() for line in out.splitlines() if line.strip()]
    elif which("adb"):
        code, out, _ = run(["adb", "shell", "pm", "list", "packages", "-3"], timeout=20)
        if code == 0:
            packages = [line.replace("package:", "").strip() for line in out.splitlines() if line.strip()]
    return packages


def active_app() -> str:
    if which("dumpsys"):
        code, out, _ = run(["dumpsys", "activity", "activities"], timeout=8)
        if code == 0:
            for line in out.splitlines():
                if "mResumedActivity" in line or "topResumedActivity" in line:
                    return line.strip()[:180]
    if which("cmd"):
        code, out, _ = run(["cmd", "activity", "get-current-user"], timeout=5)
        if code == 0 and out.strip():
            return out.strip()[:180]
    return ""


def capabilities():
    caps = ["shell", "files"]
    if is_android():
        caps.append("android")
    if is_termux():
        caps.append("termux")
    for name, cap in (
        ("termux-battery-status", "termux-api"),
        ("termux-clipboard-get", "clipboard"),
        ("termux-notification", "notify"),
        ("termux-sms-list", "sms"),
        ("termux-notification-list", "notifications"),
        ("termux-vibrate", "vibrate"),
        ("adb", "adb"),
        ("pm", "packages"),
    ):
        if which(name):
            caps.append(cap)
    return caps


def allowed_roots():
    roots = [Path.home().resolve()]
    for candidate in ("/sdcard", "/storage/emulated/0", "/storage/self/primary"):
        path = Path(candidate)
        if path.exists():
            roots.append(path.resolve())
    extra = os.environ.get("PULT_FILE_ROOT")
    if extra:
        roots.append(Path(extra).expanduser().resolve())
    return roots


def resolve_path(raw: str) -> Path:
    text = (raw or "~").strip() or "~"
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.home() / path
    resolved = path.resolve()
    for root in allowed_roots():
        try:
            resolved.relative_to(root)
            return resolved
        except ValueError:
            continue
    raise RuntimeError("Путь вне разрешённых каталогов телефона")


class Agent:
    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self.token = token

    def request(self, method: str, path: str, payload=None, timeout=30):
        data = None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            "User-Agent": f"pult-agent/{AGENT_VERSION}",
        }
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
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
            return exc.code, parsed

    def heartbeat(self):
        percent, charging = battery_info()
        net_type, ssid, ip = wifi_info()
        free_mb, total_mb = disk_usage()
        packages = installed_packages()
        model = getprop("ro.product.model") or platform.node() or platform.machine()
        os_name = "Android" if is_android() else platform.system()
        os_version = getprop("ro.build.version.release") or platform.release()
        payload = {
            "battery": {"percent": percent, "charging": charging},
            "network": {"type": net_type, "ssid": ssid, "ip": ip},
            "storage": {"freeMb": free_mb, "totalMb": total_mb},
            "model": model,
            "os": {"name": os_name, "version": os_version},
            "activeApp": active_app(),
            "installedApps": {
                "count": len(packages),
                "summary": ", ".join(packages[:12]),
            },
            "ipAddress": ip,
            "capabilities": capabilities(),
            "agentVersion": AGENT_VERSION,
        }
        clip_text = self.read_clipboard(silent=True)
        if clip_text:
            payload["clipboard"] = clip_text[:8000]
        status, body = self.request("POST", "/api/device/heartbeat", payload)
        if status >= 400:
            raise RuntimeError(body.get("error") or f"heartbeat HTTP {status}")

    def next_command(self):
        status, body = self.request("GET", f"/api/device/commands/next?wait={POLL_WAIT}", timeout=POLL_WAIT + 10)
        if status >= 400:
            raise RuntimeError(body.get("error") or f"poll HTTP {status}")
        return body.get("command")

    def report(self, command_id: str, exit_code: int, stdout: str, stderr: str, payload=None):
        status, body = self.request(
            "POST",
            f"/api/device/commands/{command_id}/result",
            {
                "exitCode": exit_code,
                "stdout": clip(stdout),
                "stderr": clip(stderr),
                "payload": payload or {},
            },
        )
        if status >= 400:
            raise RuntimeError(body.get("error") or f"result HTTP {status}")

    def read_clipboard(self, silent=False) -> str:
        if which("termux-clipboard-get"):
            code, out, err = run(["termux-clipboard-get"], timeout=8)
            if code == 0:
                return out
            if not silent:
                raise RuntimeError(err or "termux-clipboard-get failed")
        if which("wl-paste"):
            code, out, _ = run(["wl-paste"], timeout=5)
            if code == 0:
                return out
        if which("xclip"):
            code, out, _ = run(["xclip", "-selection", "clipboard", "-o"], timeout=5)
            if code == 0:
                return out
        return ""

    def write_clipboard(self, text: str):
        if which("termux-clipboard-set"):
            code, _, err = run(["termux-clipboard-set"], timeout=8, input_text=text)
            if code != 0:
                raise RuntimeError(err or "termux-clipboard-set failed")
            return
        raise RuntimeError("Нет доступа к буферу обмена: установите Termux:API")

    def execute(self, command: dict):
        kind = command.get("type")
        payload = command.get("payload") or {}
        handler = getattr(self, f"cmd_{kind}", None)
        if handler is None:
            return 1, "", f"unknown command {kind}", {}
        return handler(payload)

    def cmd_ping(self, payload):
        started = time.time()
        host = platform.node()
        return 0, f"pong {host}", "", {"latencyMs": int((time.time() - started) * 1000), "agentVersion": AGENT_VERSION}

    def cmd_shell(self, payload):
        command = str(payload.get("command") or "")
        use_adb = bool(payload.get("adb"))
        if use_adb:
            if not which("adb"):
                return 1, "", "adb не найден", {}
            code, out, err = run(["adb", "shell", command], timeout=40)
            return code, out, err, {"adb": True}
        code, out, err = run(command, timeout=40, shell=True)
        return code, out, err, {"adb": False}

    def cmd_list_apps(self, payload):
        packages = installed_packages()
        if not packages and which("pm") is None and which("adb") is None:
            return 1, "", "pm/adb недоступны: запустите агент в Termux на Android", {}
        lines = [f"{index + 1}. {name}" for index, name in enumerate(packages)]
        return 0, "\n".join(lines) or "(нет пользовательских пакетов)", "", {"apps": packages, "count": len(packages)}

    def cmd_launch_app(self, payload):
        app = str(payload.get("app") or "").strip()
        if not app:
            return 1, "", "не указано приложение", {}
        attempts = []
        if which("monkey"):
            attempts.append(["monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"])
        if which("am"):
            attempts.append(["am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", app])
        if which("adb"):
            attempts.append(["adb", "shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"])
        last_err = "нет monkey/am/adb"
        for cmd in attempts:
            code, out, err = run(cmd, timeout=15)
            if code == 0:
                return 0, out or f"launched {app}", err, {"app": app}
            last_err = err or out or last_err
        return 1, "", last_err, {"app": app}

    def cmd_install_app(self, payload):
        url = str(payload.get("url") or "")
        path = str(payload.get("path") or "")
        apk = None
        tmp = None
        try:
            if url:
                tmp = Path.home() / f".pult-install-{int(time.time())}.apk"
                urllib.request.urlretrieve(url, tmp)
                apk = tmp
            elif path:
                apk = resolve_path(path)
            else:
                return 1, "", "нужен url или path", {}
            if which("pm"):
                code, out, err = run(["pm", "install", "-r", str(apk)], timeout=60)
                return code, out, err, {"apk": str(apk)}
            if which("adb"):
                code, out, err = run(["adb", "install", "-r", str(apk)], timeout=60)
                return code, out, err, {"apk": str(apk)}
            return 1, "", "pm/adb недоступны для установки APK", {}
        finally:
            if tmp and tmp.exists():
                tmp.unlink(missing_ok=True)

    def cmd_open_url(self, payload):
        url = str(payload.get("url") or "")
        if which("am"):
            code, out, err = run(["am", "start", "-a", "android.intent.action.VIEW", "-d", url], timeout=12)
            return code, out, err, {"url": url}
        if which("termux-open-url"):
            code, out, err = run(["termux-open-url", url], timeout=12)
            return code, out, err, {"url": url}
        if which("adb"):
            code, out, err = run(["adb", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url], timeout=12)
            return code, out, err, {"url": url}
        if which("xdg-open"):
            code, out, err = run(["xdg-open", url], timeout=12)
            return code, out, err, {"url": url}
        return 1, "", "нечем открыть URL", {"url": url}

    def cmd_clipboard_get(self, payload):
        text = self.read_clipboard()
        return 0, text, "", {"text": text, "eventKind": "clipboard", "eventTitle": "Буфер обмена", "eventBody": text[:500]}

    def cmd_clipboard_set(self, payload):
        text = str(payload.get("text") or "")
        self.write_clipboard(text)
        return 0, "clipboard updated", "", {"text": text, "eventKind": "clipboard", "eventTitle": "Буфер записан", "eventBody": text[:500]}

    def cmd_notify(self, payload):
        title = str(payload.get("title") or "Пульт")
        body = str(payload.get("body") or "")
        if which("termux-notification"):
            code, out, err = run(["termux-notification", "--title", title, "--content", body, "--priority", "high"], timeout=10)
            return code, out or "notification sent", err, {"title": title, "body": body, "eventKind": "notification", "eventTitle": title, "eventBody": body}
        if which("notify-send"):
            code, out, err = run(["notify-send", title, body], timeout=8)
            return code, out or "notification sent", err, {"title": title, "body": body}
        return 1, "", "termux-notification недоступен: установите Termux:API", {}

    def cmd_vibrate(self, payload):
        duration = int(payload.get("durationMs") or 400)
        if which("termux-vibrate"):
            code, out, err = run(["termux-vibrate", "-d", str(duration)], timeout=10)
            return code, out or f"vibrate {duration}ms", err, {"durationMs": duration}
        if which("cmd"):
            code, out, err = run(["cmd", "vibrator", "vibrate", str(duration)], timeout=8)
            if code == 0:
                return 0, out or f"vibrate {duration}ms", err, {"durationMs": duration}
        return 1, "", "вибрация недоступна", {}

    def cmd_ring(self, payload):
        duration = int(payload.get("durationMs") or 4000)
        notes = []
        if which("termux-vibrate"):
            run(["termux-vibrate", "-d", str(min(duration, 1500))], timeout=8)
            notes.append("vibrate")
        if which("termux-notification"):
            run(
                ["termux-notification", "--title", "Пульт", "--content", "Сигнал поиска телефона", "--priority", "max", "--sound"],
                timeout=8,
            )
            notes.append("notification")
        ringtone = None
        for candidate in (
            "/system/media/audio/ringtones/Ring_Classic_02.ogg",
            "/system/media/audio/ui/Effect_Tick.ogg",
            "/product/media/audio/ringtones",
        ):
            if Path(candidate).exists():
                ringtone = candidate
                break
        if ringtone and which("termux-media-player"):
            play_target = ringtone
            if Path(ringtone).is_dir():
                files = sorted(Path(ringtone).glob("*"))
                play_target = str(files[0]) if files else ""
            if play_target:
                run(["termux-media-player", "play", play_target], timeout=8)
                time.sleep(min(duration, 8000) / 1000)
                run(["termux-media-player", "stop"], timeout=5)
                notes.append("media")
        if not notes:
            return 1, "", "не удалось подать сигнал: нужны Termux:API или уведомления", {}
        return 0, "ring: " + ", ".join(notes), "", {"durationMs": duration}

    def cmd_sms_list(self, payload):
        limit = int(payload.get("limit") or 20)
        if not which("termux-sms-list"):
            return 1, "", "termux-sms-list недоступен: выдайте Termux:API разрешение SMS", {}
        data = termux_json("termux-sms-list", ["-l", str(limit)], timeout=20)
        if isinstance(data, dict) and data.get("_error"):
            return 1, "", str(data["_error"]), {}
        messages = data if isinstance(data, list) else []
        lines = []
        for item in messages:
            if not isinstance(item, dict):
                continue
            lines.append(f"{item.get('received', '')} | {item.get('number', '')} | {item.get('body', '')}")
        return 0, "\n".join(lines) or "(нет SMS)", "", {"messages": messages, "count": len(messages)}

    def cmd_notifications_list(self, payload):
        if not which("termux-notification-list"):
            return 1, "", "termux-notification-list недоступен: разрешите доступ к уведомлениям", {}
        data = termux_json("termux-notification-list", timeout=15)
        if isinstance(data, dict) and data.get("_error"):
            return 1, "", str(data["_error"]), {}
        items = data if isinstance(data, list) else []
        lines = []
        for item in items:
            if not isinstance(item, dict):
                continue
            lines.append(f"{item.get('packageName', '')} | {item.get('title', '')} | {item.get('content', '')}")
        return 0, "\n".join(lines) or "(нет уведомлений)", "", {"notifications": items, "count": len(items)}

    def cmd_file_list(self, payload):
        path = resolve_path(str(payload.get("path") or "~"))
        if not path.exists():
            return 1, "", f"нет пути {path}", {}
        if path.is_file():
            stat = path.stat()
            return 0, f"file {path.name} {stat.st_size}", "", {"path": str(path), "entries": []}
        entries = []
        for child in sorted(path.iterdir(), key=lambda item: item.name.lower()):
            try:
                stat = child.stat()
                entries.append(
                    {
                        "name": child.name,
                        "path": str(child),
                        "dir": child.is_dir(),
                        "size": stat.st_size,
                    }
                )
            except OSError:
                continue
        lines = [("d " if item["dir"] else "f ") + f"{item['size']:>10}  {item['name']}" for item in entries]
        return 0, "\n".join(lines) or "(пусто)", "", {"path": str(path), "entries": entries}

    def cmd_file_download(self, payload):
        path = resolve_path(str(payload.get("path") or ""))
        if not path.is_file():
            return 1, "", f"файл не найден: {path}", {}
        size = path.stat().st_size
        if size > MAX_FILE_BYTES:
            return 1, "", "файл больше 1,5 МБ", {}
        content = base64.b64encode(path.read_bytes()).decode("ascii")
        status, body = self.request(
            "POST",
            "/api/device/files",
            {"name": path.name, "mime": "application/octet-stream", "contentBase64": content},
            timeout=40,
        )
        if status >= 400:
            return 1, "", body.get("error") or f"upload HTTP {status}", {}
        file_info = body.get("file") or {}
        return 0, f"uploaded {path.name} ({size} bytes)", "", {
            "fileId": file_info.get("id"),
            "name": path.name,
            "size": size,
            "eventKind": "file",
            "eventTitle": "Файл скачан с телефона",
            "eventBody": path.name,
        }

    def cmd_terminate_app(self, payload):
        app = str(payload.get("app") or "").strip()
        if not app:
            return 1, "", "не указано приложение", {}
        if which("am"):
            code, out, err = run(["am", "force-stop", app], timeout=12)
            return code, out or f"stopped {app}", err, {"app": app}
        if which("adb"):
            code, out, err = run(["adb", "shell", "am", "force-stop", app], timeout=12)
            return code, out or f"stopped {app}", err, {"app": app}
        return 1, "", "am/adb недоступны", {"app": app}

    def cmd_screenshot(self, payload):
        raw = b""
        if which("screencap"):
            try:
                completed = subprocess.run(["screencap", "-p"], capture_output=True, timeout=15)
                raw = completed.stdout or b""
                if completed.returncode != 0 or not raw:
                    return completed.returncode or 1, "", (completed.stderr or b"").decode("utf-8", "replace") or "снимок не получен", {}
            except Exception as exc:  # noqa: BLE001
                return 1, "", str(exc), {}
        elif which("adb"):
            try:
                completed = subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=15)
                raw = completed.stdout or b""
                if completed.returncode != 0 or not raw:
                    return completed.returncode or 1, "", "снимок не получен", {}
            except Exception as exc:  # noqa: BLE001
                return 1, "", str(exc), {}
        else:
            return 1, "", "screencap недоступен", {}
        status, body = self.request(
            "POST",
            "/api/device/files",
            {"name": "screenshot.png", "mime": "image/png", "contentBase64": base64.b64encode(raw).decode("ascii")},
            timeout=40,
        )
        if status >= 400:
            return 1, "", body.get("error") or f"upload HTTP {status}", {}
        file_info = body.get("file") or {}
        return 0, f"screenshot {len(raw)} bytes", "", {"fileId": file_info.get("id"), "screenshot": True}

    def cmd_file_upload(self, payload):
        file_id = str(payload.get("fileId") or "")
        dest = resolve_path(str(payload.get("path") or ""))
        status, body = self.request("GET", f"/api/device/files/{file_id}", timeout=40)
        if status >= 400:
            return 1, "", body.get("error") or f"download HTTP {status}", {}
        raw = base64.b64decode(body.get("contentBase64") or "")
        if dest.exists() and dest.is_dir():
            dest = dest / (body.get("name") or "upload.bin")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
        return 0, f"saved {dest} ({len(raw)} bytes)", "", {
            "path": str(dest),
            "eventKind": "file",
            "eventTitle": "Файл записан на телефон",
            "eventBody": str(dest),
        }

    def loop(self):
        print(f"Пульт агент {AGENT_VERSION} → {self.base_url}", flush=True)
        last_beat = 0.0
        while True:
            try:
                now = time.time()
                if now - last_beat >= HEARTBEAT_EVERY:
                    self.heartbeat()
                    last_beat = now
                command = self.next_command()
                if not command:
                    continue
                print(f"команда {command.get('id')} {command.get('type')}", flush=True)
                try:
                    code, out, err, payload = self.execute(command)
                except Exception as exc:  # noqa: BLE001
                    code, out, err, payload = 1, "", str(exc), {}
                self.report(command["id"], int(code), out, err, payload)
            except KeyboardInterrupt:
                print("остановлено", flush=True)
                return
            except Exception as exc:  # noqa: BLE001
                print(f"ошибка связи: {exc}", flush=True)
                time.sleep(3)


def main():
    parser = argparse.ArgumentParser(description="Пульт companion agent")
    parser.add_argument("--url", default=os.environ.get("PULT_URL", ""), help="URL панели")
    parser.add_argument("--token", default=os.environ.get("PULT_TOKEN", ""), help="токен устройства")
    args = parser.parse_args()
    if not args.url or not args.token:
        print("Нужны --url и --token", file=sys.stderr)
        return 2
    Agent(args.url, args.token).loop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
