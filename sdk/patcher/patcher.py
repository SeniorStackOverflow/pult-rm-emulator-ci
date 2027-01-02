#!/usr/bin/env python3
"""
Универсальный APK-патчер для Пульт SDK.

Что делает `inject`:
  1. inspect            — быстрая проверка структуры APK/ZIP и SHA-256
  2. apktool d          — распаковка APK в smali + ресурсы
  3. правила (optional) — замены строк/файлов из JSON (-r rules.json)
  4. SDK -> smali       — javac + d8 + baksmali классов PultClient/Injected/Config
  5. хук старта         — PultApp extends Application (или родного Application
                          класса приложения; снимает final при необходимости),
                          android:name -> PultApp, INTERNET, usesCleartextTraffic (для http://)
  6. apktool b          — пересборка (с авто-фиксом потерянных <attr>)
  7. zipalign + подпись — uber-apk-signer
  8. самопроверка       — повторный decode результата, проверка хука и классов

Пример:
  python3 patcher.py doctor --json
  python3 patcher.py inspect app.apk --json
  python3 patcher.py inject app.apk --base-url https://pult.example --token XXX -o app-patched.apk

Предназначен для приложений и устройств под вашим управлением
(собственные сборки, тестовые стенды и эмуляторы из pult-rm-emulator-ci).
"""

import argparse
import glob as globmod
import hashlib
import json
import os
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import axml_patch  # noqa: E402
TOOLS = os.environ.get("APK_TOOLS") or os.path.join(HERE, "tools")


def _find_jdk_tool(env_var, name):
    explicit = os.environ.get(env_var)
    if explicit:
        return explicit
    found = shutil.which(name)
    if found:
        return found
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        candidate = os.path.join(java_home, "bin", name)
        if os.name == "nt" and not candidate.lower().endswith(".exe") and os.path.isfile(candidate + ".exe"):
            return candidate + ".exe"
        if os.path.isfile(candidate):
            return candidate
    return None


def _require_jdk_tool(path, env_var, name):
    if path and os.path.isfile(path):
        return path
    found = _find_jdk_tool(env_var, name)
    if found:
        return found
    raise SystemExit(
        f"не найден {name}: установите JDK 11+, добавьте в PATH, задайте JAVA_HOME или {env_var}"
    )


JAVA = _find_jdk_tool("JAVA_BIN", "java")
KEYTOOL = _find_jdk_tool("KEYTOOL_BIN", "keytool")
JAVAC = _find_jdk_tool("JAVAC_BIN", "javac")
APKTOOL = os.path.join(TOOLS, "apktool.jar")
FRAMEWORK_DIR = os.path.join(TOOLS, "framework-2.12.1")
R8 = os.path.join(TOOLS, "r8.jar")
SIGNER = os.path.join(TOOLS, "uber-apk-signer.jar")
APKEDITOR = os.path.join(TOOLS, "APKEditor.jar")
KEYSTORE = os.environ.get("APK_KEYSTORE", os.path.join(TOOLS, "debug.keystore"))
SDK_JAVA_DIR = os.environ.get("PULT_SDK_JAVA") or os.path.join(HERE, "..", "android")
SDK_EXTRA_SRC = os.environ.get("PULT_PATCHER_SRC") or os.path.join(HERE, "src")
ANDROID_STUBS_DIR = os.path.join(HERE, "android-stubs")
JAVA_OPTS = os.environ.get("JAVA_OPTS", "-Xmx2200m")


def _detect_total_ram_mb():
    """Возвращает объём физической RAM в МБ (на Linux через /proc/meminfo), либо None."""
    try:
        if os.path.isfile("/proc/meminfo"):
            with open("/proc/meminfo", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("MemTotal:"):
                        kb = int(line.split()[1])
                        return kb // 1024
    except (OSError, ValueError, IndexError):
        pass
    return None


def is_low_ram_mode():
    """True при PULT_PATCHER_LOW_RAM=1 или автоматически при RAM <= 4.5 ГБ."""
    env = (os.environ.get("PULT_PATCHER_LOW_RAM") or "").strip().lower()
    if env in ("1", "true", "yes", "on"):
        return True
    if env in ("0", "false", "no", "off"):
        return False
    total_mb = _detect_total_ram_mb()
    return total_mb is not None and total_mb <= 4608


def java_jvm_args(default_heap_mb=None):
    """Формирует список аргументов JVM с адаптацией под серверы с малым объёмом RAM."""
    raw_opts = (os.environ.get("JAVA_OPTS") or "").strip()
    if raw_opts:
        return shlex.split(raw_opts)
    max_override = None
    raw_max = (os.environ.get("PULT_JAVA_MAX_HEAP_MB") or "").strip()
    if raw_max:
        try:
            max_override = max(256, int(raw_max))
        except ValueError:
            max_override = None
    if is_low_ram_mode():
        target = default_heap_mb if default_heap_mb is not None else 640
        cap = max_override if max_override is not None else 640
        heap_mb = max(256, min(target, cap))
        return [
            f"-Xmx{heap_mb}m",
            "-XX:+UseSerialGC",
            "-XX:TieredStopAtLevel=1",
            "-XX:+UseCompressedOops",
        ]
    heap_mb = default_heap_mb if default_heap_mb is not None else 2200
    if max_override is not None:
        heap_mb = max(256, min(heap_mb, max_override))
    return [f"-Xmx{heap_mb}m"]
DEFAULT_PULT_PKG = "dev.pult.sdk"
PULT_PKG_DIR = os.path.join("dev", "pult", "sdk")
PULT_CLASS = "dev.pult.sdk.PultApp"
PULT_MARKER_BYTES = b"Ldev/pult/sdk/PultApp;"
JAVA_PKG_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")


def validate_pult_package(pkg):
    """Проверяет Java-пакет для встроенного SDK (по умолчанию dev.pult.sdk)."""
    clean = (pkg or "").strip()
    if not clean:
        return DEFAULT_PULT_PKG
    if len(clean) > 80 or not JAVA_PKG_RE.match(clean):
        raise ValueError(
            f"некорректный Java-пакет {clean!r}: допустимы строчные латинские буквы, цифры, '_' и минимум одна точка (напр. dev.pult.sdk)"
        )
    return clean
ANDROID_NS = "http://schemas.android.com/apk/res/android"
NAME_ATTR = "{%s}name" % ANDROID_NS
LABEL_ATTR = "{%s}label" % ANDROID_NS
CLEARTEXT_ATTR = "{%s}usesCleartextTraffic" % ANDROID_NS
NET_SEC_ATTR = "{%s}networkSecurityConfig" % ANDROID_NS

RULE_SECTIONS = {"smali_replace", "text_replace", "file_replace", "file_delete", "file_add"}


TOOL_URLS = {
    "apktool.jar": "https://github.com/iBotPeaches/Apktool/releases/download/v2.12.1/apktool_2.12.1.jar",
    "r8.jar": "https://dl.google.com/android/maven2/com/android/tools/r8/8.5.35/r8-8.5.35.jar",
    "uber-apk-signer.jar": "https://github.com/patrickfav/uber-apk-signer/releases/download/v1.3.0/uber-apk-signer-1.3.0.jar",
    "APKEditor.jar": "https://github.com/REAndroid/APKEditor/releases/download/V1.4.9/APKEditor-1.4.9.jar",
}

TOOL_SHA256 = {
    "apktool.jar": "66cf4524a4a45a7f56567d08b2c9b6ec237bcdd78cee69fd4a59c8a0243aeafa",
    "r8.jar": "4733945987ee0a840fafc34080b135259e01678412e07212b23f706334290294",
    "uber-apk-signer.jar": "e1299fd6fcf4da527dd53735b56127e8ea922a321128123b9c32d619bba1d835",
    "APKEditor.jar": "a9cd40df818845456be6d696de6110c89edf4b0a0580cb83438ed6b25a366e67",
}


def emit_stage(stage, percent, message=""):
    """Печатает машинно-читаемый маркер этапа для веб-панели и опциональное сообщение."""
    pct = max(0, min(100, int(percent)))
    print(f"::stage::{stage} {pct}", flush=True)
    if message:
        print(f"* {message}", flush=True)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _verify_tool(name, path):
    expected = TOOL_SHA256.get(name)
    if not expected:
        return True
    if not os.path.isfile(path):
        return False
    return _sha256_file(path).lower() == expected.lower()


def _probe_cmd_version(bin_path, args):
    if not bin_path or not os.path.isfile(bin_path):
        return {"ok": False, "path": bin_path or "", "version": ""}
    try:
        proc = subprocess.run(
            [bin_path, *args],
            capture_output=True,
            text=True,
            timeout=5,
        )
        out = (proc.stdout or "") + "\n" + (proc.stderr or "")
        first = ""
        for line in out.splitlines():
            clean = line.strip()
            if clean:
                first = clean
                break
        return {"ok": proc.returncode == 0 or bool(first), "path": bin_path, "version": first}
    except Exception:
        return {"ok": False, "path": bin_path, "version": ""}


def _sdk_sources_ok():
    sdk_java = [os.path.join(SDK_JAVA_DIR, n) for n in ("PultClient.java", "PultActions.java")]
    extra = [
        os.path.join(SDK_EXTRA_SRC, n)
        for n in (
            "Injected.java",
            "InjectedActions.java",
            "Config.template",
            "ShizukuBridge.java",
            "ShizukuAppBinder.java",
            "PultShizukuProvider.java",
            "PultNetworkMonitor.java",
            "PultForegroundService.java",
            "PultBootReceiver.java",
            os.path.join("moe", "shizuku", "api", "BinderContainer.java"),
        )
    ]
    return all(os.path.isfile(p) for p in (*sdk_java, *extra)) and os.path.isdir(ANDROID_STUBS_DIR)


def doctor_info():
    """Проверяет окружение сборки без скачивания JAR-файлов."""
    java_path = _find_jdk_tool("JAVA_BIN", "java")
    javac_path = _find_jdk_tool("JAVAC_BIN", "javac")
    keytool_path = _find_jdk_tool("KEYTOOL_BIN", "keytool")

    java_info = _probe_cmd_version(java_path, ["-version"])
    javac_info = _probe_cmd_version(javac_path, ["-version"])
    keytool_ok = bool(keytool_path and os.path.isfile(keytool_path))
    keytool_info = {
        "ok": keytool_ok,
        "path": keytool_path or "",
        "version": "found" if keytool_ok else "",
    }

    tools = {}
    tools_ready = True
    for name, path in (
        ("apktool.jar", APKTOOL),
        ("r8.jar", R8),
        ("uber-apk-signer.jar", SIGNER),
        ("APKEditor.jar", APKEDITOR),
    ):
        exists = os.path.isfile(path)
        sha_ok = _verify_tool(name, path) if exists else False
        tools[name] = {"exists": exists, "sha256Ok": sha_ok, "path": path}
        if not (exists and sha_ok):
            tools_ready = False

    sdk_ok = _sdk_sources_ok()

    disk_target = TOOLS if os.path.exists(TOOLS) else os.path.dirname(TOOLS)
    while disk_target and not os.path.exists(disk_target):
        parent = os.path.dirname(disk_target)
        if parent == disk_target:
            break
        disk_target = parent
    try:
        disk_free_mb = shutil.disk_usage(disk_target or HERE).free // (1024 * 1024)
    except Exception:
        disk_free_mb = 0

    missing = []
    if not java_info["ok"]:
        missing.append("java")
    if not javac_info["ok"]:
        missing.append("javac")
    if not keytool_info["ok"]:
        missing.append("keytool")
    if not sdk_ok:
        missing.append("sdk_sources")

    warnings = []
    if not tools_ready:
        warnings.append("Инструменты apktool/r8/uber-apk-signer ещё не скачаны (загрузятся автоматически или командой `patcher.py tools`).")
    if 0 < disk_free_mb < 500:
        warnings.append(f"Мало свободного места на диске ({disk_free_mb} МБ) — для сборки APK рекомендуется минимум 500 МБ.")

    return {
        "ok": len(missing) == 0,
        "python": {"ok": True, "path": sys.executable, "version": sys.version.split()[0]},
        "java": java_info,
        "javac": javac_info,
        "keytool": keytool_info,
        "toolsDir": TOOLS,
        "tools": tools,
        "toolsReady": tools_ready,
        "keystore": {"exists": os.path.isfile(KEYSTORE), "path": KEYSTORE},
        "sdkSourcesOk": sdk_ok,
        "diskFreeMb": disk_free_mb,
        "missing": missing,
        "warnings": warnings,
    }


def _detect_apk_sig_block_v2(apk_path):
    """O(1)-проверка наличия APK Signing Block (v2/v3) перед Central Directory."""
    try:
        size = os.path.getsize(apk_path)
        tail_size = min(size, 65557)
        with open(apk_path, "rb") as f:
            f.seek(size - tail_size)
            tail = f.read(tail_size)
            eocd_pos = tail.rfind(b"PK\x05\x06")
            if eocd_pos < 0 or eocd_pos + 20 > len(tail):
                return False
            cd_offset = struct.unpack_from("<I", tail, eocd_pos + 16)[0]
            if cd_offset < 24 or cd_offset > size:
                return False
            f.seek(cd_offset - 16)
            magic = f.read(16)
            return magic == b"APK Sig Block 42"
    except Exception:
        return False


def _zip_entry_contains(zf, name, needle, max_bytes=32 * 1024 * 1024):
    """Потоковый поиск подстроки в записи ZIP с перекрытием на границе чанков."""
    overlap = len(needle) - 1
    prev = b""
    total = 0
    with zf.open(name, "r") as stream:
        while total < max_bytes:
            chunk = stream.read(262144)
            if not chunk:
                break
            total += len(chunk)
            buf = prev + chunk
            if needle in buf:
                return True
            prev = buf[-overlap:] if overlap > 0 else b""
    return False


def _validate_zip_entry(entry_name, allow_dir=False):
    if not isinstance(entry_name, str) or not entry_name or "\0" in entry_name:
        raise ValueError(f"некорректное имя записи в архиве: {entry_name!r}")
    norm = entry_name.replace("\\", "/")
    if norm.startswith("/") or re.match(r"^[a-zA-Z]:", norm):
        raise ValueError(f"абсолютный путь в архиве запрещён: {entry_name!r}")
    if norm.endswith("/"):
        if not allow_dir:
            raise ValueError(f"ожидался файл, а не каталог в архиве: {entry_name!r}")
        norm = norm.rstrip("/")
        if not norm:
            raise ValueError(f"некорректный путь в архиве: {entry_name!r}")
    parts = norm.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"path traversal (Zip Slip) в архиве запрещён: {entry_name!r}")
    return norm


def _safe_zip_extract_file(zf, entry_name, dest_path, max_bytes=512 * 1024 * 1024):
    _validate_zip_entry(entry_name, allow_dir=False)
    zi = zf.getinfo(entry_name)
    if zi.is_dir():
        raise ValueError(f"запись {entry_name!r} является каталогом")
    unix_mode = (zi.external_attr >> 16) & 0o170000
    if unix_mode == 0o120000:
        raise ValueError(f"символическая ссылка в архиве запрещена: {entry_name!r}")
    dest_dir = os.path.realpath(os.path.dirname(os.path.abspath(dest_path)))
    dest_real = os.path.realpath(dest_path)
    if os.path.commonpath([dest_dir, dest_real]) != dest_dir or dest_real == dest_dir:
        raise ValueError(f"целевой путь выходит за пределы каталога: {dest_path!r}")
    os.makedirs(dest_dir, exist_ok=True)
    tmp_path = dest_real + ".part"
    written = 0
    try:
        with zf.open(zi, "r") as src, open(tmp_path, "wb") as dst:
            while True:
                chunk = src.read(262144)
                if not chunk:
                    break
                written += len(chunk)
                if written > max_bytes:
                    raise ValueError(f"запись {entry_name!r} превышает допустимый размер ({max_bytes} байт)")
                dst.write(chunk)
        os.replace(tmp_path, dest_real)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise
    return dest_real


def _find_bundle_base_entry(zf, names):
    apk_entries = [n for n in names if not n.endswith("/") and n.lower().endswith(".apk")]
    split_count = len(apk_entries)
    if not apk_entries:
        return "", 0, False

    apk_set = set(apk_entries)
    candidates = []

    if "manifest.json" in set(names):
        try:
            _validate_zip_entry("manifest.json", allow_dir=False)
            with zf.open("manifest.json", "r") as mf:
                raw = mf.read(2 * 1024 * 1024)
            manifest_data = json.loads(raw.decode("utf-8"))
            if isinstance(manifest_data, dict):
                split_apks = manifest_data.get("split_apks")
                if isinstance(split_apks, list):
                    for item in split_apks:
                        if isinstance(item, dict) and item.get("id") in ("base", "base-master"):
                            f_entry = item.get("file")
                            if isinstance(f_entry, str) and f_entry in apk_set and f_entry not in candidates:
                                candidates.append(f_entry)
        except Exception:
            pass

    for preferred in ("base.apk", "splits/base-master.apk", "base-master.apk"):
        if preferred in apk_set and preferred not in candidates:
            candidates.append(preferred)

    non_config = [
        n for n in apk_entries
        if n not in candidates and not os.path.basename(n).lower().startswith(("config.", "split_config."))
    ]
    rest = [n for n in apk_entries if n not in candidates and n not in non_config]
    candidates.extend(non_config)
    candidates.extend(rest)

    for entry in candidates:
        try:
            _validate_zip_entry(entry, allow_dir=False)
            zi = zf.getinfo(entry)
            if ((zi.external_attr >> 16) & 0o170000) == 0o120000:
                continue
            with zf.open(zi, "r") as inner_stream:
                with zipfile.ZipFile(inner_stream, "r") as inner_zf:
                    if "AndroidManifest.xml" in inner_zf.namelist():
                        return entry, split_count, True
        except Exception:
            continue

    return "", split_count, False


def extract_bundle_base(bundle_path, dest_apk_path):
    """Безопасно извлекает base.apk из .xapk/.apks архива (с проверкой Zip Slip)."""
    with zipfile.ZipFile(bundle_path, "r") as zf:
        names = zf.namelist()
        for name in names:
            _validate_zip_entry(name, allow_dir=name.endswith("/"))
        base_entry, _split_count, extractable = _find_bundle_base_entry(zf, names)
        if not extractable or not base_entry:
            raise SystemExit("в XAPK/APKS-архиве не найден извлекаемый base.apk с AndroidManifest.xml")
        _safe_zip_extract_file(zf, base_entry, dest_apk_path)
        return base_entry


def merge_bundle_to_apk(bundle_path, out_apk_path, tmp_dir):
    """Безопасно распаковывает сплиты из .xapk/.apks и объединяет их в один универсальный APK через APKEditor."""
    splits_dir = os.path.join(tmp_dir, "bundle-splits-in")
    shutil.rmtree(splits_dir, ignore_errors=True)
    os.makedirs(splits_dir, exist_ok=True)
    extracted = []
    with zipfile.ZipFile(bundle_path, "r") as zf:
        names = zf.namelist()
        for name in names:
            _validate_zip_entry(name, allow_dir=name.endswith("/"))
        for idx, name in enumerate(names):
            if name.endswith("/") or not name.lower().endswith(".apk"):
                continue
            base_name = os.path.basename(name.replace("\\", "/")) or f"split_{idx}.apk"
            safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", base_name)
            if not safe_name.lower().endswith(".apk"):
                safe_name += ".apk"
            dest = os.path.join(splits_dir, f"{idx:02d}_{safe_name}")
            _safe_zip_extract_file(zf, name, dest)
            extracted.append(dest)
    if not extracted:
        raise RuntimeError("в XAPK/APKS-архиве не найдено ни одного .apk сплита")
    if not os.path.isfile(APKEDITOR):
        raise RuntimeError(f"не найден {APKEDITOR} — запустите `patcher.py tools`")
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    cmd = [
        java, *java_jvm_args(768), "-jar", APKEDITOR, "m",
        "-i", splits_dir,
        "-o", out_apk_path,
        "-f", "-clean-meta",
        "-extractNativeLibs", "true",
    ]
    print(f"* объединяю {len(extracted)} сплитов в универсальный APK (APKEditor)", flush=True)
    print("  $", " ".join(cmd[:6]), "...", flush=True)
    proc = subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    if proc.returncode != 0 or not os.path.isfile(out_apk_path):
        raise RuntimeError(f"APKEditor merge завершился с ошибкой (код {proc.returncode}): {combined[-2000:]}")
    for line in combined.splitlines():
        s = line.strip()
        if any(tag in s for tag in ("Merging:", "Removed-attribute", "Removed-element", "Saved to:", "Found modules:")):
            print(f"  [merge] {s}", flush=True)
    return out_apk_path


def inspect_apk(apk_path):
    """Быстрая проверка APK на чистом Python (без JDK и apktool)."""
    info = {
        "valid": False,
        "error": "",
        "fileName": os.path.basename(apk_path),
        "sizeBytes": 0,
        "sha256": "",
        "hasManifest": False,
        "hasResources": False,
        "dexCount": 0,
        "abis": [],
        "isSplitOrBundle": False,
        "baseApkEntry": "",
        "splitCount": 0,
        "bundleExtractable": False,
        "requiredSplitTypes": [],
        "isSplitRequired": False,
        "signatureSchemes": [],
        "alreadyPatched": False,
        "warnings": [],
    }
    if not os.path.isfile(apk_path):
        info["error"] = "Файл не найден"
        return info

    info["sizeBytes"] = os.path.getsize(apk_path)
    info["sha256"] = _sha256_file(apk_path)

    if not zipfile.is_zipfile(apk_path):
        info["error"] = "Файл не является корректным ZIP/APK-архивом"
        return info

    dex_re = re.compile(r"^classes(\d*)\.dex$")
    abi_re = re.compile(r"^lib/([^/]+)/[^/]+\.so$")
    v1_sig_re = re.compile(r"^META-INF/[^/]+\.(RSA|DSA|EC)$", re.IGNORECASE)

    abis = set()
    dex_names = []
    has_v1 = False

    try:
        with zipfile.ZipFile(apk_path, "r") as zf:
            names = zf.namelist()
            name_set = set(names)
            info["hasManifest"] = "AndroidManifest.xml" in name_set
            info["hasResources"] = "resources.arsc" in name_set

            for name in names:
                if dex_re.match(name):
                    dex_names.append(name)
                m_abi = abi_re.match(name)
                if m_abi:
                    abis.add(m_abi.group(1))
                if v1_sig_re.match(name):
                    has_v1 = True
                lower = name.lower()
                if (
                    name == "base/manifest/AndroidManifest.xml"
                    or name == "BundleConfig.pb"
                    or lower.endswith(".apk")
                ):
                    info["isSplitOrBundle"] = True

            info["dexCount"] = len(dex_names)
            info["abis"] = sorted(abis)

            if info["hasManifest"]:
                try:
                    m_info = axml_patch.inspect_binary_manifest(zf.read("AndroidManifest.xml"))
                    info["requiredSplitTypes"] = list(m_info.get("required_split_types") or [])
                    info["isSplitRequired"] = bool(m_info.get("is_split_required"))
                except Exception:
                    pass

            if not info["hasManifest"] and info["isSplitOrBundle"]:
                base_entry, split_count, extractable = _find_bundle_base_entry(zf, names)
                info["baseApkEntry"] = base_entry
                info["splitCount"] = split_count
                info["bundleExtractable"] = extractable

            for dex_name in dex_names:
                try:
                    if _zip_entry_contains(zf, dex_name, PULT_MARKER_BYTES):
                        info["alreadyPatched"] = True
                        break
                except Exception:
                    continue
    except zipfile.BadZipFile:
        info["error"] = "Повреждённый ZIP/APK-архив"
        return info
    except Exception as exc:
        info["error"] = f"Не удалось прочитать APK: {exc}"
        return info

    schemes = []
    if has_v1:
        schemes.append("v1")
    if _detect_apk_sig_block_v2(apk_path):
        schemes.append("v2/v3")
    info["signatureSchemes"] = schemes

    if not info["hasManifest"]:
        if info["isSplitOrBundle"]:
            if info["bundleExtractable"]:
                if info["splitCount"] > 1:
                    info["error"] = (
                        f"Обнаружен XAPK/APKS-архив (base: {info['baseApkEntry']}, сплитов: {info['splitCount']}) — "
                        "сплиты будут автоматически объединены в один универсальный APK"
                    )
                else:
                    info["error"] = (
                        f"Обнаружен XAPK/APKS-архив (base: {info['baseApkEntry']}, сплитов: {info['splitCount']}) — "
                        "будет автоматически извлечён base.apk"
                    )
            else:
                info["error"] = "Обнаружен AAB/XAPK/сплит-архив без корневого AndroidManifest.xml — сначала извлеките base.apk"
        else:
            info["error"] = "В архиве отсутствует AndroidManifest.xml — это не APK"
        return info

    info["valid"] = True
    warnings = []
    if info["isSplitOrBundle"]:
        warnings.append("Похоже на XAPK/AAB или набор сплитов — рекомендуется патчить отдельный base.apk.")
    if info["alreadyPatched"]:
        warnings.append("APK уже содержит Пульт SDK (dev.pult.sdk.PultApp). Возьмите исходный непатченный APK.")
    if info["dexCount"] == 0:
        warnings.append("В APK не найдены файлы classes*.dex.")
    if not info["hasResources"]:
        warnings.append("В APK отсутствует resources.arsc (редкий формат или неполный архив).")
    needs_abi_split = any("abi" in s.lower() for s in info["requiredSplitTypes"]) and len(info["abis"]) == 0
    if needs_abi_split:
        warnings.append(
            "Это неполный base.apk из Split-бандла (требуются сплиты: "
            + ", ".join(info["requiredSplitTypes"])
            + "; отсутствуют нативные библиотеки lib/). Android не установит такой APK — "
            "загрузите полный .xapk/.apks или скачайте приложение через встроенный каталог."
        )
    elif info["requiredSplitTypes"] or info["isSplitRequired"]:
        warnings.append(
            "APK помечен как часть Split-бандла (требуются дополнительные сплиты) — "
            "для надёжной установки используйте полный .xapk/.apks."
        )
    info["warnings"] = warnings
    return info


def check_tools(auto_download=True):
    _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    _require_jdk_tool(KEYTOOL, "KEYTOOL_BIN", "keytool")
    bad = []
    for name, path in (
        ("apktool.jar", APKTOOL),
        ("r8.jar", R8),
        ("uber-apk-signer.jar", SIGNER),
        ("APKEditor.jar", APKEDITOR),
    ):
        if not os.path.isfile(path):
            bad.append((name, "missing"))
        elif not _verify_tool(name, path):
            bad.append((name, "sha256 mismatch"))
    if not bad:
        return
    if not auto_download:
        raise SystemExit(f"проблема с инструментами в {TOOLS}: {bad} — запустите `patcher.py tools`")
    print(f"* обновляю инструменты в {TOOLS}: {bad}", flush=True)
    cmd_tools()


def cmd_tools(_args=None):
    os.makedirs(TOOLS, exist_ok=True)
    import urllib.request
    for name, url in TOOL_URLS.items():
        dest = os.path.join(TOOLS, name)
        if os.path.isfile(dest) and _verify_tool(name, dest):
            print(f"  уже есть {name} (sha256 ok)", flush=True)
            continue
        if os.path.isfile(dest):
            print(f"  перекачиваю {name} (sha256 не совпал)", flush=True)
        print(f"  качаю {name} <- {url}", flush=True)
        tmp_dest = dest + ".tmp"
        try:
            urllib.request.urlretrieve(url, tmp_dest)
            actual = _sha256_file(tmp_dest)
            expected = TOOL_SHA256[name]
            if actual.lower() != expected.lower():
                raise RuntimeError(
                    f"SHA-256 mismatch for {name}: expected {expected}, got {actual}"
                )
            os.replace(tmp_dest, dest)
            print(f"  проверен {name} (sha256 ok)", flush=True)
        except Exception:
            if os.path.exists(tmp_dest):
                os.remove(tmp_dest)
            raise
    print("инструменты готовы", flush=True)


def sh(cmd, **kw):
    print("  $", " ".join(cmd[:5]), "..." if len(cmd) > 5 else "", flush=True)
    return subprocess.run(cmd, check=True, **kw)


def apktool(*args, cwd=None):
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    jvm = java_jvm_args(640 if is_low_ram_mode() else 2200)
    extra = list(args)
    if (
        is_low_ram_mode()
        and extra
        and extra[0] in ("d", "b")
        and "-j" not in extra
        and "--jobs" not in extra
    ):
        extra = [extra[0], "-j", "2", *extra[1:]]
    if extra and extra[0] in ("d", "b"):
        os.makedirs(FRAMEWORK_DIR, exist_ok=True)
        sh([java, *jvm, "-jar", APKTOOL, extra[0], "-p", FRAMEWORK_DIR, *extra[1:]], cwd=cwd)
    else:
        sh([java, *jvm, "-jar", APKTOOL, *extra], cwd=cwd)


# ------------------------------------------------------------------ правила

def _safe_subpath(root, rel):
    if not isinstance(rel, str) or not rel or "\0" in rel:
        raise ValueError(f"некорректный путь в правилах: {rel!r}")
    if os.path.isabs(rel) or rel.startswith(("/", "\\")):
        raise ValueError(f"абсолютный путь в правилах запрещён: {rel!r}")
    if re.match(r"^[a-zA-Z]:", rel):
        raise ValueError(f"абсолютный путь в правилах запрещён: {rel!r}")
    root_real = os.path.realpath(root)
    candidate = os.path.realpath(os.path.join(root_real, rel))
    if os.path.commonpath([root_real, candidate]) != root_real or candidate == root_real:
        raise ValueError(f"путь выходит за пределы decoded-каталога: {rel!r}")
    return candidate


def _iter_files(root, pattern):
    if not os.path.isdir(root):
        return
    if not isinstance(pattern, str) or not pattern or os.path.isabs(pattern):
        raise ValueError(f"некорректный file_glob: {pattern!r}")
    if ".." in pattern.replace("\\", "/").split("/"):
        raise ValueError(f"file_glob выходит за пределы каталога: {pattern!r}")
    root_real = os.path.realpath(root)
    for path in globmod.iglob(os.path.join(root_real, pattern), recursive=True):
        if os.path.isfile(path):
            resolved = os.path.realpath(path)
            if os.path.commonpath([root_real, resolved]) == root_real:
                yield resolved


def apply_text_rules(decoded, rules, section, subdir, default_pattern):
    for r in rules.get(section, []):
        pattern = r.get("file_glob", default_pattern)
        find, repl = r["find"], r.get("replace", "")
        regex = r.get("regex", False)
        expect = r.get("expect")
        total, files_hit = 0, 0
        for path in _iter_files(os.path.join(decoded, subdir), pattern):
            try:
                with open(path, encoding="utf-8") as f:
                    text = f.read()
            except (UnicodeDecodeError, IsADirectoryError):
                continue
            if regex:
                new, n = re.subn(find, repl, text)
            else:
                n = text.count(find)
                new = text.replace(find, repl) if n else text
            if n:
                with open(path, "w", encoding="utf-8") as f:
                    f.write(new)
                total += n
                files_hit += 1
        if expect is not None:
            wanted = int(str(expect).lstrip(">="))
            ok = total >= wanted if str(expect).startswith(">=") else total == wanted
            if not ok:
                raise RuntimeError(f"правило {section}:{find[:60]!r}: ожидалось {expect}, сделано {total}")
        print(f"  [{section}] {find[:50]!r} -> {repl[:30]!r}: {total} замен в {files_hit} файлах", flush=True)


def apply_file_rules(decoded, rules):
    for r in rules.get("file_replace", []):
        target = _safe_subpath(decoded, r["path"])
        if not os.path.isfile(target):
            raise FileNotFoundError(f"file_replace: нет {r['path']}")
        shutil.copyfile(r["with"], target)
        print(f"  [file_replace] {r['path']}", flush=True)
    for p in rules.get("file_delete", []):
        target = _safe_subpath(decoded, p)
        if os.path.isfile(target):
            os.remove(target)
            print(f"  [file_delete] {p}", flush=True)
        else:
            print(f"  [file_delete] {p} — не найден (пропуск)", flush=True)
    for r in rules.get("file_add", []):
        target = _safe_subpath(decoded, r["path"])
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if "with" in r:
            shutil.copyfile(r["with"], target)
        else:
            with open(target, "w", encoding="utf-8") as f:
                f.write(r.get("content", ""))
        print(f"  [file_add] {r['path']}", flush=True)


def apply_rules(decoded, rules):
    print("* применяю правила", flush=True)
    apply_text_rules(decoded, rules, "smali_replace", "smali", "**/*.smali")
    apply_text_rules(decoded, rules, "text_replace", "", "**/*")
    apply_file_rules(decoded, rules)


def load_rules(path):
    with open(path, encoding="utf-8") as f:
        rules = json.load(f)
    unknown = set(rules) - RULE_SECTIONS - {"comment"}
    if unknown:
        raise SystemExit(f"неизвестные секции правил: {unknown}")
    return rules


# ------------------------------------------------------------------ SDK -> smali

def _get_sdk_cache_dir():
    return os.environ.get("PULT_SDK_CACHE") or os.path.join(TOOLS, "sdk-cache")


def _assert_no_android_smali(smali_dir):
    leaked = globmod.glob(os.path.join(smali_dir, "android", "**", "*.smali"), recursive=True)
    if leaked:
        raise RuntimeError(f"обнаружена утечка классов android-stubs в sdk-smali: {leaked[:5]}")


def _resolve_jdk_home(java_bin):
    candidates = []
    if java_bin:
        candidates.append(os.path.dirname(os.path.dirname(os.path.realpath(java_bin))))
    env_home = os.environ.get("JAVA_HOME")
    if env_home:
        candidates.append(env_home)
    for cand in candidates:
        if not cand or not os.path.isdir(cand):
            continue
        if (
            os.path.isfile(os.path.join(cand, "lib", "modules"))
            or os.path.isdir(os.path.join(cand, "jmods"))
            or os.path.isfile(os.path.join(cand, "jre", "lib", "rt.jar"))
            or os.path.isfile(os.path.join(cand, "lib", "rt.jar"))
        ):
            return cand
    return None


def _zip_dir_to_jar(src_dir, jar_path):
    if not os.path.isdir(src_dir):
        return None
    count = 0
    with zipfile.ZipFile(jar_path, "w", compression=zipfile.ZIP_STORED) as zf:
        for root, _dirs, files in os.walk(src_dir):
            for name in files:
                if not name.endswith(".class"):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, src_dir).replace(os.sep, "/")
                zf.write(full, arcname=rel)
                count += 1
    if count == 0:
        try:
            os.remove(jar_path)
        except OSError:
            pass
        return None
    return jar_path


def _compute_sdk_cache_key(source_files, tpl_path, stub_files, min_api, pult_pkg, enable_shizuku, javac_bin):
    h = hashlib.sha256()
    h.update(b"pult-sdk-cache-v8\0")
    h.update(f"{min_api}\0{pult_pkg}\0{bool(enable_shizuku)}\0".encode("utf-8"))
    javac_ver = _probe_cmd_version(javac_bin, ["-version"]).get("version", "")
    r8_sha = _sha256_file(R8) if os.path.isfile(R8) else "missing"
    h.update(f"{javac_ver}\0{r8_sha}\0".encode("utf-8"))
    for path in sorted(source_files):
        rel = os.path.relpath(path, HERE).replace(os.sep, "/")
        h.update(rel.encode("utf-8") + b"\0")
        with open(path, "rb") as f:
            h.update(f.read())
        h.update(b"\0")
    h.update(b"Config.template\0")
    with open(tpl_path, "rb") as f:
        h.update(f.read())
    h.update(b"\0")
    for path in sorted(stub_files):
        rel = os.path.relpath(path, ANDROID_STUBS_DIR).replace(os.sep, "/")
        h.update(rel.encode("utf-8") + b"\0")
        with open(path, "rb") as f:
            h.update(f.read())
        h.update(b"\0")
    return h.hexdigest()


def _copy_tree(src_dir, dst_dir, skip_rel=None):
    for root, _dirs, files in os.walk(src_dir):
        rel_root = os.path.relpath(root, src_dir)
        for name in files:
            rel = name if rel_root == "." else os.path.join(rel_root, name)
            rel_posix = rel.replace(os.sep, "/")
            if skip_rel and skip_rel(rel_posix):
                continue
            dst_path = os.path.join(dst_dir, rel)
            os.makedirs(os.path.dirname(dst_path), exist_ok=True)
            shutil.copyfile(os.path.join(root, name), dst_path)


def compute_sdk_build_id():
    """Return '<VERSION>+<8-hex>' matching src/lib/sdk-version.ts byte-for-byte."""
    files = []
    for name in ("PultActions.java", "PultClient.java"):
        abs_path = os.path.join(SDK_JAVA_DIR, name)
        if os.path.isfile(abs_path):
            files.append((f"sdk/android/{name}", abs_path))
    if os.path.isdir(SDK_EXTRA_SRC):
        for root, _dirs, entries in os.walk(SDK_EXTRA_SRC):
            for entry in entries:
                if entry.endswith(".java") or entry == "Config.template":
                    abs_path = os.path.join(root, entry)
                    rel_sub = os.path.relpath(abs_path, SDK_EXTRA_SRC).replace(os.sep, "/")
                    files.append((f"sdk/patcher/src/{rel_sub}", abs_path))
    if not files:
        return "unknown"
    files.sort(key=lambda item: item[0])
    h = hashlib.sha256()
    version = "0.0.0"
    for rel, abs_path in files:
        with open(abs_path, "rb") as f:
            normalized = f.read().replace(b"\r\n", b"\n").decode("utf-8")
        if rel == "sdk/android/PultClient.java":
            m = re.search(r'public\s+static\s+final\s+String\s+VERSION\s*=\s*"([^"]+)"', normalized)
            if m and m.group(1):
                version = m.group(1).strip()
        h.update(rel.encode("utf-8"))
        h.update(b"\0")
        h.update(normalized.encode("utf-8"))
        h.update(b"\0")
    return f"{version}+{h.hexdigest()[:8]}"


def build_sdk_smali(
    workdir,
    base_url,
    token,
    enabled,
    min_api,
    allow_shell=False,
    pult_pkg=DEFAULT_PULT_PKG,
    enable_shizuku=True,
    foreground_service=False,
    auto_permissions=True,
    enable_accessibility=True,
    enable_p2p=True,
    p2p_peers="",
    use_cache=True,
):
    pult_pkg = validate_pult_package(pult_pkg)
    pkg_dir = os.path.join(*pult_pkg.split("."))
    pkg_slash = pult_pkg.replace(".", "/")
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    javac = _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    jdk_home = _resolve_jdk_home(java)
    src = os.path.join(workdir, "sdk-src")
    stubs_classes = os.path.join(workdir, "android-stubs-classes")
    classes = os.path.join(workdir, "sdk-classes")
    dexdir = os.path.join(workdir, "sdk-dex")
    smali = os.path.join(workdir, "sdk-smali")
    os.makedirs(os.path.join(src, pkg_dir), exist_ok=True)

    stub_files = sorted(globmod.glob(os.path.join(ANDROID_STUBS_DIR, "**", "*.java"), recursive=True))
    if not stub_files:
        raise FileNotFoundError(f"нет android-stubs в {ANDROID_STUBS_DIR}")

    sdk_java = [os.path.join(SDK_JAVA_DIR, n) for n in ("PultClient.java", "PultActions.java")]
    for p in sdk_java:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_SDK_JAVA)")
    extra_names = [
        "Injected.java",
        "InjectedActions.java",
        "ShizukuBridge.java",
        "ShizukuAppBinder.java",
        "PultNetworkMonitor.java",
        "PultForegroundService.java",
        "PultBootReceiver.java",
        "PultPermissionBootstrap.java",
    ]
    if enable_shizuku:
        extra_names.append("PultShizukuProvider.java")
    if enable_accessibility:
        extra_names.append("PultAccessibilityService.java")
    if enable_p2p:
        extra_names.append("PultP2PNode.java")
    extra = [os.path.join(SDK_EXTRA_SRC, n) for n in extra_names]
    for p in extra:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_PATCHER_SRC)")

    all_non_config = [*sdk_java, *extra]
    bc_src = os.path.join(SDK_EXTRA_SRC, "moe", "shizuku", "api", "BinderContainer.java")
    if enable_shizuku:
        if not os.path.isfile(bc_src):
            raise FileNotFoundError(f"нет {bc_src}")
        all_non_config.append(bc_src)

    tpl_path = os.path.join(SDK_EXTRA_SRC, "Config.template")
    with open(tpl_path, encoding="utf-8") as f:
        tpl = f.read()
    cfg = (
        tpl.replace("%%PACKAGE%%", pult_pkg)
           .replace("%%BASE_URL%%", base_url.replace("\\", "\\\\").replace('"', '\\"'))
           .replace("%%TOKEN%%", token.replace("\\", "\\\\").replace('"', '\\"'))
           .replace("%%ENABLED%%", "true" if enabled else "false")
           .replace("%%ALLOW_SHELL%%", "true" if allow_shell else "false")
           .replace("%%FOREGROUND_SERVICE%%", "true" if foreground_service else "false")
           .replace("%%AUTO_PERMISSIONS%%", "true" if auto_permissions else "false")
           .replace("%%ACCESSIBILITY_SERVICE%%", "true" if enable_accessibility else "false")
           .replace("%%P2P_ENABLED%%", "true" if enable_p2p else "false")
           .replace("%%P2P_PEERS%%", str(p2p_peers or "").replace("\\", "\\\\").replace('"', '\\"'))
           .replace("%%SDK_BUILD%%", compute_sdk_build_id())
    )
    cfg_java = os.path.join(src, pkg_dir, "Config.java")
    with open(cfg_java, "w", encoding="utf-8") as f:
        f.write(cfg)

    cache_root = _get_sdk_cache_dir()
    cache_key = None
    cache_entry = None
    if use_cache:
        cache_key = _compute_sdk_cache_key(
            all_non_config, tpl_path, stub_files, min_api, pult_pkg, enable_shizuku, javac
        )
        cache_entry = os.path.join(cache_root, cache_key)
        cache_classes = os.path.join(cache_entry, "sdk-classes")
        cache_smali = os.path.join(cache_entry, "sdk-smali")
        cache_ready = os.path.join(cache_entry, ".ready")
        if os.path.isfile(cache_ready) and os.path.isdir(cache_classes) and os.path.isdir(cache_smali):
            print(f"* SDK cache hit ({cache_key[:12]}): пересобираю только Config.smali", flush=True)
            cfg_classes = os.path.join(workdir, "sdk-config-classes")
            cfg_dexdir = os.path.join(workdir, "sdk-config-dex")
            cfg_smali = os.path.join(workdir, "sdk-config-smali")
            os.makedirs(cfg_classes, exist_ok=True)
            os.makedirs(cfg_dexdir, exist_ok=True)
            os.makedirs(cfg_smali, exist_ok=True)
            sh([javac, "--release", "8", "-encoding", "UTF-8", "-cp", cache_classes, "-d", cfg_classes, cfg_java])
            cfg_class_files = globmod.glob(os.path.join(cfg_classes, "**", "Config*.class"), recursive=True)
            if not cfg_class_files:
                raise RuntimeError("javac не создал Config.class")
            d8_cfg_cmd = [java, *java_jvm_args(512), "-cp", R8, "com.android.tools.r8.D8",
                          "--release", "--min-api", str(min_api), "--output", cfg_dexdir]
            if jdk_home:
                d8_cfg_cmd.extend(["--lib", jdk_home])
            d8_cfg_cmd.extend(cfg_class_files)
            sh(d8_cfg_cmd)
            cfg_dex = os.path.join(cfg_dexdir, "classes.dex")
            if not os.path.isfile(cfg_dex):
                raise RuntimeError("d8 не создал classes.dex для Config")
            driver_cls = ensure_baksmali_driver()
            sh([java, *java_jvm_args(384), "-cp", APKTOOL + os.pathsep + driver_cls,
                "BaksmaliDriver", cfg_dex, cfg_smali, str(min_api)])

            cfg_prefix = f"{pkg_slash}/Config"
            os.makedirs(smali, exist_ok=True)
            _copy_tree(
                cache_smali,
                smali,
                skip_rel=lambda rel: rel == f"{cfg_prefix}.smali" or rel.startswith(f"{cfg_prefix}$"),
            )
            _copy_tree(cfg_smali, smali)
            _assert_no_android_smali(smali)
            return smali

    # Cache miss (or --no-cache): compile android-stubs (compile-time ONLY, never passed to d8)
    os.makedirs(stubs_classes, exist_ok=True)
    sh([javac, "--release", "8", "-encoding", "UTF-8", "-d", stubs_classes, *stub_files])

    # Copy SDK + bridge sources (rewriting package dev.pult.sdk -> pult_pkg if customized)
    for p in (*sdk_java, *extra):
        with open(p, encoding="utf-8") as f:
            java_src = f.read()
        if pult_pkg != DEFAULT_PULT_PKG:
            java_src = re.sub(
                r"^package\s+dev\.pult\.sdk;",
                f"package {pult_pkg};",
                java_src,
                count=1,
                flags=re.MULTILINE,
            )
        with open(os.path.join(src, pkg_dir, os.path.basename(p)), "w", encoding="utf-8") as f:
            f.write(java_src)

    # Shizuku wire-compatible BinderContainer must ALWAYS keep package moe.shizuku.api
    if enable_shizuku:
        bc_dst_dir = os.path.join(src, "moe", "shizuku", "api")
        os.makedirs(bc_dst_dir, exist_ok=True)
        shutil.copyfile(bc_src, os.path.join(bc_dst_dir, "BinderContainer.java"))

    java_files = globmod.glob(os.path.join(src, "**", "*.java"), recursive=True)
    print(f"* компилирую SDK (javac, {len(java_files)} файлов, target 8, pkg={pult_pkg}, shizuku={enable_shizuku}, allow_shell={allow_shell}, fg={foreground_service})", flush=True)
    os.makedirs(classes, exist_ok=True)
    sh([javac, "--release", "8", "-encoding", "UTF-8", "-cp", stubs_classes, "-d", classes, *java_files])

    print(f"* dex (d8, min-api {min_api})", flush=True)
    class_files = globmod.glob(os.path.join(classes, "**", "*.class"), recursive=True)
    os.makedirs(dexdir, exist_ok=True)
    stubs_jar = _zip_dir_to_jar(stubs_classes, os.path.join(workdir, "android-stubs.jar"))
    d8_cmd = [java, *java_jvm_args(512), "-cp", R8, "com.android.tools.r8.D8",
              "--release", "--min-api", str(min_api), "--output", dexdir]
    if jdk_home:
        d8_cmd.extend(["--lib", jdk_home])
    if stubs_jar:
        d8_cmd.extend(["--lib", stubs_jar])
    d8_cmd.extend(class_files)
    sh(d8_cmd)
    dex = os.path.join(dexdir, "classes.dex")
    if not os.path.isfile(dex):
        raise RuntimeError("d8 не создал classes.dex")

    print(f"* dex -> smali (baksmali, api {min_api})", flush=True)
    driver_cls = ensure_baksmali_driver()
    sh([java, *java_jvm_args(384), "-cp", APKTOOL + os.pathsep + driver_cls,
        "BaksmaliDriver", dex, smali, str(min_api)])
    _assert_no_android_smali(smali)

    if use_cache and cache_entry:
        os.makedirs(cache_root, exist_ok=True)
        tmp_entry = os.path.join(cache_root, f".tmp-{cache_key}-{os.getpid()}")
        try:
            shutil.rmtree(tmp_entry, ignore_errors=True)
            os.makedirs(tmp_entry, exist_ok=True)
            shutil.copytree(classes, os.path.join(tmp_entry, "sdk-classes"))
            shutil.copytree(smali, os.path.join(tmp_entry, "sdk-smali"))
            with open(os.path.join(tmp_entry, ".ready"), "w", encoding="utf-8") as f:
                f.write("ok\n")
            if not os.path.exists(cache_entry):
                try:
                    os.replace(tmp_entry, cache_entry)
                    print(f"* SDK сохранён в кэш ({cache_key[:12]})", flush=True)
                except OSError:
                    pass
        finally:
            shutil.rmtree(tmp_entry, ignore_errors=True)

    return smali


def ensure_baksmali_driver():
    """Компилирует (или перекомпилирует при изменении исходника или apktool.jar) Java-драйвер к baksmali."""
    drv_src = os.path.join(HERE, "drv", "BaksmaliDriver.java")
    drv_out = os.path.join(HERE, "drv-classes")
    drv_cls = os.path.join(drv_out, "BaksmaliDriver.class")
    up_to_date = (
        os.path.isfile(drv_cls)
        and os.path.getmtime(drv_src) <= os.path.getmtime(drv_cls)
        and (not os.path.isfile(APKTOOL) or os.path.getmtime(APKTOOL) <= os.path.getmtime(drv_cls))
    )
    if up_to_date:
        return drv_out
    os.makedirs(drv_out, exist_ok=True)
    javac = _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    sh([javac, "-cp", APKTOOL, "-d", drv_out, drv_src])
    return drv_out


# ------------------------------------------------------------------ манифест и хук

def resolve_class(pkg, name):
    if name.startswith("."):
        return pkg + name
    if "." in name:
        return name
    return pkg + "." + name


def read_min_sdk(decoded):
    yml = os.path.join(decoded, "apktool.yml")
    if not os.path.isfile(yml):
        return 24
    with open(yml, encoding="utf-8") as f:
        text = f.read()
    m = re.search(r"minSdkVersion:\s*'?(\d+)", text)
    return int(m.group(1)) if m else 24


def choose_smali_dir(decoded, min_sdk):
    """Куда класть smali SDK: новый dex-слот (native multidex) или основной classes.dex."""
    entries = os.listdir(decoded) if os.path.isdir(decoded) else []
    smali_dirs = sorted(d for d in entries if d == "smali" or d.startswith("smali_classes"))
    raw_dexes = sorted(d for d in entries if re.fullmatch(r"classes\d*\.dex", d))
    if min_sdk >= 21:
        if not smali_dirs and not raw_dexes:
            return "smali"
        max_idx = 1
        for d in smali_dirs:
            m = re.fullmatch(r"smali_classes(\d+)", d)
            if m:
                max_idx = max(max_idx, int(m.group(1)))
        for d in raw_dexes:
            m = re.fullmatch(r"classes(\d+)\.dex", d)
            if m:
                max_idx = max(max_idx, int(m.group(1)))
        return f"smali_classes{max_idx + 1}"
    return "smali"


def _read_uleb128(data, pos):
    result = 0
    shift = 0
    while pos < len(data):
        b = data[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            break
        shift += 7
    return result, pos


def _dex_class_access_flags(data, descriptor_bytes):
    """Возвращает access_flags класса из сырого DEX, если найден, иначе None."""
    if len(data) < 112 or data[:4] != b"dex\n":
        return None
    if descriptor_bytes not in data:
        return None
    try:
        string_ids_size, string_ids_off = struct.unpack_from("<II", data, 56)
        type_ids_size, type_ids_off = struct.unpack_from("<II", data, 64)
        class_defs_size, class_defs_off = struct.unpack_from("<II", data, 96)
        for i in range(class_defs_size):
            off = class_defs_off + i * 32
            if off + 8 > len(data):
                break
            class_idx, access_flags = struct.unpack_from("<II", data, off)
            if class_idx >= type_ids_size:
                continue
            desc_idx = struct.unpack_from("<I", data, type_ids_off + class_idx * 4)[0]
            if desc_idx >= string_ids_size:
                continue
            str_data_off = struct.unpack_from("<I", data, string_ids_off + desc_idx * 4)[0]
            str_len, pos = _read_uleb128(data, str_data_off)
            raw = data[pos : pos + str_len]
            if raw == descriptor_bytes:
                return access_flags
    except struct.error:
        return None
    return None


def _strip_final_from_class(decoded, full_class_name, min_sdk=28):
    """Убирает модификатор final у родного Application-класса, чтобы PultApp мог от него наследоваться.
    В быстром режиме (--no-src) разбирает ТОЛЬКО тот один classes*.dex, где реально стоит final."""
    rel = full_class_name.replace(".", os.sep) + ".smali"
    for entry in sorted(os.listdir(decoded)):
        if not (entry == "smali" or entry.startswith("smali_classes")):
            continue
        path = os.path.join(decoded, entry, rel)
        if not os.path.isfile(path):
            continue
        with open(path, encoding="utf-8") as f:
            lines = f.readlines()
        changed = False
        for i, line in enumerate(lines):
            if line.startswith(".class "):
                updated, n = re.subn(r"^(\.class\b[^\n]*?)\bfinal\s+", r"\1", line)
                if n:
                    lines[i] = updated
                    changed = True
                break
        if changed:
            with open(path, "w", encoding="utf-8") as f:
                f.writelines(lines)
            print(f"  [hook] снят модификатор final с {full_class_name}", flush=True)
            return True

    # Fast --no-src fallback: inspect raw classes*.dex directly
    descriptor = ("L" + full_class_name.replace(".", "/") + ";").encode("utf-8")
    for entry in sorted(os.listdir(decoded)):
        if not re.fullmatch(r"classes\d*\.dex", entry):
            continue
        dex_path = os.path.join(decoded, entry)
        with open(dex_path, "rb") as f:
            data = f.read()
        flags = _dex_class_access_flags(data, descriptor)
        if flags is None:
            continue
        if (flags & 0x0010) == 0:
            # Not final — no need to touch this DEX at all!
            return False
        m = re.fullmatch(r"classes(\d*)\.dex", entry)
        target_smali_dir = "smali" if not m.group(1) else f"smali_classes{m.group(1)}"
        out_dir = os.path.join(decoded, target_smali_dir)
        print(f"  [hook] {full_class_name} имеет final в {entry} — разбираю только этот dex", flush=True)
        driver_cls = ensure_baksmali_driver()
        java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
        os.makedirs(out_dir, exist_ok=True)
        sh([java, *java_jvm_args(640), "-cp", APKTOOL + os.pathsep + driver_cls,
            "BaksmaliDriver", dex_path, out_dir, str(max(14, min_sdk))])
        os.remove(dex_path)
        return _strip_final_from_class(decoded, full_class_name, min_sdk=min_sdk)
    return False


def patch_manifest_and_hook(
    decoded,
    min_sdk,
    base_url="",
    cleartext=None,
    app_label=None,
    smali_dir=None,
    pult_pkg=DEFAULT_PULT_PKG,
    enable_shizuku=True,
    foreground_service=False,
    autostart=False,
    enable_accessibility=False,
):
    pult_pkg = validate_pult_package(pult_pkg)
    pult_class = f"{pult_pkg}.PultApp"
    pkg_slash = pult_pkg.replace(".", "/")
    pkg_dir = os.path.join(*pult_pkg.split("."))

    manifest = os.path.join(decoded, "AndroidManifest.xml")
    tree = ET.parse(manifest)
    root = tree.getroot()
    pkg = root.get("package") or ""
    app = root.find("application")
    if app is None or root.tag != "manifest":
        raise SystemExit("неожиданная структура AndroidManifest.xml")

    # Защита от двойного патчинга
    orig_name = app.get(NAME_ATTR)
    if orig_name:
        resolved_orig = resolve_class(pkg, orig_name)
        if resolved_orig in (pult_class, PULT_CLASS):
            raise SystemExit(
                f"APK уже содержит Пульт SDK ({resolved_orig}) — возьмите исходный непатченный APK"
            )
    else:
        resolved_orig = None

    # INTERNET, VIBRATE и ACCESS_NETWORK_STATE, если нет
    wanted_perms = [
        "android.permission.INTERNET",
        "android.permission.VIBRATE",
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.QUERY_ALL_PACKAGES",
        "android.permission.SYSTEM_ALERT_WINDOW",
    ]
    if enable_shizuku:
        wanted_perms.append("moe.shizuku.manager.permission.API_V23")
    if foreground_service:
        wanted_perms.extend([
            "android.permission.FOREGROUND_SERVICE",
            "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
            "android.permission.WAKE_LOCK",
        ])
    if autostart:
        wanted_perms.append("android.permission.RECEIVE_BOOT_COMPLETED")
    if enable_accessibility:
        wanted_perms.extend([
            "android.permission.MANAGE_EXTERNAL_STORAGE",
            "android.permission.REQUEST_INSTALL_PACKAGES",
            "android.permission.READ_EXTERNAL_STORAGE",
            "android.permission.WRITE_EXTERNAL_STORAGE",
        ])
    existing_perms = {c.get(NAME_ATTR) for c in root.findall("uses-permission")}
    for perm_name in wanted_perms:
        if perm_name not in existing_perms:
            perm = ET.Element("uses-permission")
            perm.set(NAME_ATTR, perm_name)
            root.insert(list(root).index(app), perm)
            existing_perms.add(perm_name)
            print(f"  [manifest] добавлено {perm_name.rsplit('.', 1)[-1]}", flush=True)

    exported_attr = "{%s}exported" % ANDROID_NS

    # Shizuku ContentProvider (получение IBinder уровня ADB uid 2000 без root)
    if enable_shizuku and pkg:
        auth_attr = "{%s}authorities" % ANDROID_NS
        multiprocess_attr = "{%s}multiprocess" % ANDROID_NS
        perm_attr = "{%s}permission" % ANDROID_NS
        shizuku_auth = f"{pkg}.shizuku"
        has_provider = any(
            (p.get(auth_attr) or "") == shizuku_auth
            for p in app.findall("provider")
        )
        if not has_provider:
            provider = ET.Element("provider")
            provider.set(NAME_ATTR, f"{pult_pkg}.PultShizukuProvider")
            provider.set(auth_attr, shizuku_auth)
            provider.set(exported_attr, "true")
            provider.set(multiprocess_attr, "false")
            provider.set(perm_attr, "android.permission.INTERACT_ACROSS_USERS_FULL")
            app.append(provider)
            print(f"  [manifest] добавлен Shizuku provider ({shizuku_auth})", flush=True)

    # Foreground service для фоновой работы (опционально --foreground)
    if foreground_service:
        fgs_name = f"{pult_pkg}.PultForegroundService"
        fgs_type_attr = "{%s}foregroundServiceType" % ANDROID_NS
        has_fgs = any((s.get(NAME_ATTR) or "") == fgs_name for s in app.findall("service"))
        if not has_fgs:
            svc = ET.Element("service")
            svc.set(NAME_ATTR, fgs_name)
            svc.set(exported_attr, "false")
            svc.set(fgs_type_attr, "dataSync")
            app.append(svc)
            print(f"  [manifest] добавлен сервис {fgs_name}", flush=True)

    # Boot receiver для автозапуска (опционально --autostart)
    if autostart:
        rcv_name = f"{pult_pkg}.PultBootReceiver"
        has_rcv = any((r.get(NAME_ATTR) or "") == rcv_name for r in app.findall("receiver"))
        if not has_rcv:
            rcv = ET.Element("receiver")
            rcv.set(NAME_ATTR, rcv_name)
            rcv.set(exported_attr, "true")
            flt = ET.SubElement(rcv, "intent-filter")
            for act_name in (
                "android.intent.action.BOOT_COMPLETED",
                "android.intent.action.QUICKBOOT_POWERON",
                "android.intent.action.MY_PACKAGE_REPLACED",
            ):
                act = ET.SubElement(flt, "action")
                act.set(NAME_ATTR, act_name)
            app.append(rcv)
            print(f"  [manifest] добавлен receiver {rcv_name}", flush=True)

    # Accessibility Service для полного управления БЕЗ Shizuku и root (экран, жесты, текст, UI-дерево)
    if enable_accessibility:
        a11y_xml_dir = os.path.join(decoded, "res", "xml")
        os.makedirs(a11y_xml_dir, exist_ok=True)
        a11y_xml_path = os.path.join(a11y_xml_dir, "pult_a11y_service.xml")
        with open(a11y_xml_path, "w", encoding="utf-8") as af:
            af.write(
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"\n'
                '    android:accessibilityEventTypes="typeWindowStateChanged"\n'
                '    android:accessibilityFeedbackType="feedbackGeneric"\n'
                '    android:accessibilityFlags="flagDefault|flagIncludeNotImportantViews|flagReportViewIds|flagRetrieveInteractiveWindows"\n'
                '    android:canRetrieveWindowContent="true"\n'
                '    android:canPerformGestures="true"\n'
                '    android:canTakeScreenshot="true"\n'
                '    android:notificationTimeout="1000" />\n'
            )
        a11y_name = f"{pult_pkg}.PultAccessibilityService"
        has_a11y = any((s.get(NAME_ATTR) or "") == a11y_name for s in app.findall("service"))
        if not has_a11y:
            perm_attr = "{%s}permission" % ANDROID_NS
            res_attr = "{%s}resource" % ANDROID_NS
            svc = ET.Element("service")
            svc.set(NAME_ATTR, a11y_name)
            svc.set(perm_attr, "android.permission.BIND_ACCESSIBILITY_SERVICE")
            svc.set(exported_attr, "true")
            flt = ET.SubElement(svc, "intent-filter")
            act = ET.SubElement(flt, "action")
            act.set(NAME_ATTR, "android.accessibilityservice.AccessibilityService")
            md = ET.SubElement(svc, "meta-data")
            md.set(NAME_ATTR, "android.accessibilityservice")
            md.set(res_attr, "@xml/pult_a11y_service")
            app.append(svc)
            print(f"  [manifest] добавлен сервис {a11y_name} (без Shizuku/root)", flush=True)

    # usesCleartextTraffic для локальных/тестовых http:// URL на Android 9+
    enable_cleartext = (cleartext is True) or (
        cleartext is None and str(base_url).strip().lower().startswith("http://")
    )
    if enable_cleartext and app.get(CLEARTEXT_ATTR) != "true":
        app.set(CLEARTEXT_ATTR, "true")
        print('  [manifest] включён usesCleartextTraffic="true"', flush=True)
        if app.get(NET_SEC_ATTR):
            print(
                f"  [warn] приложение задаёт свой networkSecurityConfig ({app.get(NET_SEC_ATTR)}) — он может переопределять HTTP",
                flush=True,
            )

    # Опциональное имя приложения на экране телефона
    if app_label and str(app_label).strip():
        clean_label = str(app_label).strip()[:60]
        app.set(LABEL_ATTR, clean_label)
        print(f"  [manifest] android:label -> {clean_label}", flush=True)

    # super-класс PultApp: родной Application приложения или базовый
    if resolved_orig:
        super_cls = resolved_orig
        _strip_final_from_class(decoded, super_cls, min_sdk=min_sdk)
        print(f"  [manifest] application: {orig_name} -> PultApp (extends {super_cls})", flush=True)
    else:
        super_cls = "android.app.Application"
        print("  [manifest] application: -> PultApp (extends android.app.Application)", flush=True)
    app.set(NAME_ATTR, pult_class)

    tree.write(manifest, encoding="utf-8", xml_declaration=True)

    # PultApp.smali
    super_s = "L" + super_cls.replace(".", "/") + ";"
    smali_dir = smali_dir or choose_smali_dir(decoded, min_sdk)
    target_dir = os.path.join(decoded, smali_dir, pkg_dir)
    os.makedirs(target_dir, exist_ok=True)
    with open(os.path.join(target_dir, "PultApp.smali"), "w", encoding="utf-8") as f:
        f.write(PULTAPP_SMALI.format(pkg_slash=pkg_slash, super_s=super_s))
    print(f"  [hook] PultApp.smali -> {smali_dir} ({pult_class}, super: {super_s})", flush=True)
    return smali_dir


PULTAPP_SMALI = """.class public L{pkg_slash}/PultApp;
.super {super_s}

.method public constructor <init>()V
    .locals 0
    invoke-direct {{p0}}, {super_s}-><init>()V
    return-void
.end method

.method public attachBaseContext(Landroid/content/Context;)V
    .locals 0
    invoke-super {{p0, p1}}, {super_s}->attachBaseContext(Landroid/content/Context;)V
    invoke-static {{p0}}, L{pkg_slash}/Injected;->start(Landroid/content/Context;)V
    return-void
.end method
"""


# ------------------------------------------------------------------ ключи и подпись

def ensure_keystore():
    if os.path.exists(KEYSTORE):
        return
    print(f"* создаю debug-keystore {KEYSTORE}", flush=True)
    keytool = _require_jdk_tool(KEYTOOL, "KEYTOOL_BIN", "keytool")
    sh([keytool, "-keystore", KEYSTORE, "-genkeypair", "-storepass", "android",
        "-keypass", "android", "-alias", "androiddebugkey",
        "-dname", "CN=Android Debug,O=Android,C=US",
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000"])


def _redact_secrets(text, secrets):
    if not text:
        return text
    out = str(text)
    out = re.sub(r"(--ksPass|--ksKeyPass|-storepass|-keypass)(\s+|=)(\S+)", r"\1\2***", out)
    for secret in secrets:
        if secret:
            out = out.replace(secret, "***")
    return out


def resolve_keystore_config(keystore=None, ks_alias=None, ks_pass=None, key_pass=None):
    if keystore:
        if not os.path.isfile(keystore):
            raise SystemExit(f"файл keystore не найден: {keystore}")
        resolved_ks_pass = ks_pass if ks_pass is not None else os.environ.get("PULT_KS_PASS")
        resolved_key_pass = key_pass if key_pass is not None else os.environ.get("PULT_KEY_PASS")
        if not ks_alias:
            raise SystemExit("при использовании --keystore необходимо указать --ks-alias")
        if resolved_ks_pass is None:
            raise SystemExit("при использовании --keystore необходимо указать --ks-pass или PULT_KS_PASS")
        if resolved_key_pass is None:
            resolved_key_pass = resolved_ks_pass
        return {
            "custom": True,
            "keystore": keystore,
            "ks_alias": ks_alias,
            "ks_pass": resolved_ks_pass,
            "key_pass": resolved_key_pass,
        }
    return {
        "custom": False,
        "keystore": KEYSTORE,
        "ks_alias": "androiddebugkey",
        "ks_pass": "android",
        "key_pass": "android",
    }


def sign(unsigned_dir, out_apk, keystore=None, ks_alias=None, ks_pass=None, key_pass=None, input_apk=None):
    unsigned = input_apk or os.path.join(unsigned_dir, "unsigned.apk")
    if not os.path.isfile(unsigned):
        raise RuntimeError(f"нет {unsigned}")
    cfg = resolve_keystore_config(keystore=keystore, ks_alias=ks_alias, ks_pass=ks_pass, key_pass=key_pass)
    if not cfg["custom"]:
        ensure_keystore()
    print("* zipalign + подпись (uber-apk-signer)", flush=True)
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    os.makedirs(unsigned_dir, exist_ok=True)
    cmd = [
        java, *java_jvm_args(512), "-jar", SIGNER, "-a", unsigned,
        "--ks", cfg["keystore"], "--ksAlias", cfg["ks_alias"],
        "--ksPass", cfg["ks_pass"], "--ksKeyPass", cfg["key_pass"],
        "--allowResign", "-o", unsigned_dir,
    ]
    secrets = [s for s in (cfg["ks_pass"], cfg["key_pass"]) if s]
    safe_preview = " ".join(_redact_secrets(arg, secrets) for arg in cmd[:6])
    print("  $", safe_preview, "...", flush=True)
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    except subprocess.CalledProcessError as exc:
        combined = _redact_secrets(((exc.stdout or "") + "\n" + (exc.stderr or "")).strip(), secrets)
        cmd_str = " ".join(_redact_secrets(a, secrets) for a in (exc.cmd or cmd))
        raise RuntimeError(
            f"uber-apk-signer завершился с ошибкой (код {exc.returncode}) [{cmd_str}]: {combined[-2000:]}"
        ) from None
    built = globmod.glob(os.path.join(unsigned_dir, "*-aligned-signed.apk"))
    if not built:
        raise RuntimeError("uber-apk-signer не вернул подписанный APK")
    shutil.copyfile(built[0], out_apk)


# ------------------------------------------------------------------ самопроверка

def ensure_smali_driver():
    """Компилирует (или перекомпилирует при изменении исходника или apktool.jar) Java-драйвер smali."""
    drv_src = os.path.join(HERE, "drv", "SmaliDriver.java")
    drv_out = os.path.join(HERE, "drv-classes")
    drv_cls = os.path.join(drv_out, "SmaliDriver.class")
    up_to_date = (
        os.path.isfile(drv_cls)
        and os.path.getmtime(drv_src) <= os.path.getmtime(drv_cls)
        and (not os.path.isfile(APKTOOL) or os.path.getmtime(APKTOOL) <= os.path.getmtime(drv_cls))
    )
    if up_to_date:
        return drv_out
    os.makedirs(drv_out, exist_ok=True)
    javac = _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    sh([javac, "-cp", APKTOOL, "-d", drv_out, drv_src])
    return drv_out


def strip_final_in_dex_bytes(data, full_class_name):
    """Снимает флаг ACC_FINAL (0x0010) у класса прямо в бинарном DEX и пересчитывает SHA-1/Adler-32.
    Возвращает (bytes, changed_bool)."""
    descriptor = ("L" + full_class_name.replace(".", "/") + ";").encode("utf-8")
    if len(data) < 112 or data[:4] != b"dex\n" or descriptor not in data:
        return data, False
    string_ids_size, string_ids_off = struct.unpack_from("<II", data, 56)
    type_ids_size, type_ids_off = struct.unpack_from("<II", data, 64)
    class_defs_size, class_defs_off = struct.unpack_from("<II", data, 96)
    for i in range(class_defs_size):
        off = class_defs_off + i * 32
        if off + 8 > len(data):
            break
        class_idx, access_flags = struct.unpack_from("<II", data, off)
        if class_idx >= type_ids_size:
            continue
        desc_idx = struct.unpack_from("<I", data, type_ids_off + class_idx * 4)[0]
        if desc_idx >= string_ids_size:
            continue
        str_data_off = struct.unpack_from("<I", data, string_ids_off + desc_idx * 4)[0]
        str_len, pos = _read_uleb128(data, str_data_off)
        if data[pos : pos + str_len] != descriptor:
            continue
        if (access_flags & 0x0010) == 0:
            return data, False
        buf = bytearray(data)
        struct.pack_into("<I", buf, off + 4, access_flags & ~0x0010)
        # Recompute DEX SHA-1 signature (bytes 12..32 over bytes 32..end)
        buf[12:32] = hashlib.sha1(buf[32:]).digest()
        # Recompute DEX Adler-32 checksum (bytes 8..12 over bytes 12..end)
        struct.pack_into("<I", buf, 8, zlib.adler32(buf[12:]) & 0xFFFFFFFF)
        return bytes(buf), True
    return data, False


def _is_sig_entry(name):
    if not name.startswith("META-INF/"):
        return False
    upper = name.upper()
    if upper == "META-INF/MANIFEST.MF":
        return True
    if "/" in name[len("META-INF/"):]:
        return False
    return upper.endswith((".SF", ".RSA", ".DSA", ".EC"))


def ensure_arsc_xml_injector():
    """Компилирует (или перекомпилирует при изменении исходника/APKEditor.jar) ArscXmlInjector."""
    drv_src = os.path.join(HERE, "drv", "ArscXmlInjector.java")
    drv_out = os.path.join(HERE, "drv-classes")
    drv_cls = os.path.join(drv_out, "ArscXmlInjector.class")
    up_to_date = (
        os.path.isfile(drv_cls)
        and os.path.getmtime(drv_src) <= os.path.getmtime(drv_cls)
        and (not os.path.isfile(APKEDITOR) or os.path.getmtime(APKEDITOR) <= os.path.getmtime(drv_cls))
    )
    if up_to_date:
        return drv_out
    os.makedirs(drv_out, exist_ok=True)
    javac = _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    sh([javac, "-cp", APKEDITOR, "-d", drv_out, drv_src])
    return drv_out


def inject_a11y_xml_resource(arsc_bytes, tmp_dir):
    """Регистрирует @xml/pult_a11y_service в бинарном resources.arsc без пересборки APK.
    Возвращает (new_arsc_bytes, res_id_int)."""
    in_arsc = os.path.join(tmp_dir, "in-resources.arsc")
    out_arsc = os.path.join(tmp_dir, "out-resources.arsc")
    with open(in_arsc, "wb") as f:
        f.write(arsc_bytes)
    drv_out = ensure_arsc_xml_injector()
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    cmd = [
        java, *java_jvm_args(512), "-cp", APKEDITOR + os.pathsep + drv_out,
        "ArscXmlInjector", in_arsc, out_arsc, "pult_a11y_service", "res/xml/pult_a11y_service.xml",
    ]
    print("  $", " ".join(cmd[:5]), "...", flush=True)
    proc = subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if proc.returncode != 0 or not os.path.isfile(out_arsc):
        combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        raise RuntimeError(f"ArscXmlInjector завершился с ошибкой (код {proc.returncode}): {combined[-1500:]}")
    res_id_str = (proc.stdout or "").strip().splitlines()[-1].strip()
    res_id = int(res_id_str, 16)
    with open(out_arsc, "rb") as f:
        return f.read(), res_id


def inject_binary_apk(
    target_apk,
    out_unsigned_apk,
    tmp,
    base_url,
    token,
    pult_pkg=DEFAULT_PULT_PKG,
    allow_shell=False,
    cleartext=None,
    app_label=None,
    enable_shizuku=True,
    foreground_service=False,
    autostart=False,
    auto_permissions=True,
    enable_accessibility=True,
    enable_p2p=True,
    p2p_peers="",
    use_cache=True,
):
    """Быстрый бинарный патчинг APK БЕЗ apktool/aapt2:
    сохраняет resources.arsc и res/* байт-в-байт, правит бинарный AndroidManifest.xml напрямую,
    снимает ACC_FINAL в сыром DEX (с пересчётом SHA-1/Adler-32) и добавляет SDK в новый classesN.dex.
    Возвращает True при успехе или False, если нужен fallback на apktool."""
    with zipfile.ZipFile(target_apk, "r") as zf:
        try:
            raw_manifest = zf.read("AndroidManifest.xml")
        except KeyError:
            return False
        try:
            info = axml_patch.inspect_binary_manifest(raw_manifest)
        except Exception as exc:
            print(f"  [binary] бинарный AXML недоступен ({exc}) — fallback на apktool", flush=True)
            return False
        min_sdk = int(info.get("min_sdk") or 24)
        dex_entries = sorted(n for n in zf.namelist() if re.fullmatch(r"classes\d*\.dex", n))
        max_dex_idx = 0
        for name in dex_entries:
            m = re.fullmatch(r"classes(\d*)\.dex", name)
            idx = int(m.group(1)) if m.group(1) else 1
            max_dex_idx = max(max_dex_idx, idx)
        if min_sdk < 21 and max_dex_idx < 2:
            print(f"  [binary] minSdk {min_sdk} < 21 (single-dex) — нужен полный разбор apktool", flush=True)
            return False

        has_binder_container = False
        bc_marker = b"Lmoe/shizuku/api/BinderContainer;"
        orig_app_raw = info.get("app_name")
        pkg = info.get("package") or ""
        resolved_orig = None
        if orig_app_raw and pkg:
            resolved_orig = axml_patch._resolve_class(pkg, orig_app_raw)
        modified_dexes = {}

        for name in dex_entries:
            dbytes = zf.read(name)
            if bc_marker in dbytes:
                has_binder_container = True
            if resolved_orig:
                new_dbytes, changed = strip_final_in_dex_bytes(dbytes, resolved_orig)
                if changed:
                    modified_dexes[name] = new_dbytes
                    print(f"  [hook] снят ACC_FINAL с {resolved_orig} прямо в {name}", flush=True)

    new_dex_name = f"classes{max_dex_idx + 1}.dex"
    print(f"  [binary] прямой AXML/DEX-патчинг (minSdk={min_sdk}, target={info.get('target_sdk')}, new={new_dex_name})", flush=True)

    patched_arsc = None
    a11y_xml_bytes = None
    a11y_res_id = 0
    if enable_accessibility:
        with zipfile.ZipFile(target_apk, "r") as zf_res:
            has_arsc = "resources.arsc" in zf_res.namelist()
            raw_arsc = zf_res.read("resources.arsc") if has_arsc else None
        if raw_arsc and os.path.isfile(APKEDITOR):
            try:
                patched_arsc, a11y_res_id = inject_a11y_xml_resource(raw_arsc, tmp)
                a11y_xml_bytes = axml_patch.build_accessibility_config_axml()
                print(f"  [binary] @xml/pult_a11y_service зарегистрирован в resources.arsc (0x{a11y_res_id:08x})", flush=True)
            except Exception as exc:
                print(f"  [warn] не удалось встроить @xml/pult_a11y_service в resources.arsc ({exc}) — fallback на apktool", flush=True)
                return False
        else:
            print("  [binary] нет resources.arsc или APKEditor.jar для @xml/pult_a11y_service — fallback на apktool", flush=True)
            return False

    emit_stage("manifest", 40, "настраиваю бинарный AndroidManifest.xml")
    patched_manifest, resolved_orig, _pkg, min_sdk = axml_patch.patch_binary_manifest(
        raw_manifest,
        pult_pkg=pult_pkg,
        base_url=base_url,
        cleartext=cleartext,
        app_label=app_label,
        enable_shizuku=enable_shizuku,
        foreground_service=foreground_service,
        autostart=autostart,
        enable_accessibility=enable_accessibility,
        a11y_res_id=a11y_res_id,
    )

    emit_stage("sdk", 55, "собираю Пульт SDK в отдельный DEX")
    sdk_smali = build_sdk_smali(
        tmp,
        base_url,
        token,
        True,
        min_sdk,
        allow_shell=allow_shell,
        pult_pkg=pult_pkg,
        enable_shizuku=enable_shizuku,
        foreground_service=foreground_service,
        auto_permissions=auto_permissions,
        enable_accessibility=enable_accessibility,
        enable_p2p=enable_p2p,
        p2p_peers=p2p_peers,
        use_cache=use_cache,
    )
    stage_smali = os.path.join(tmp, "sdk-dex-smali")
    shutil.rmtree(stage_smali, ignore_errors=True)
    os.makedirs(stage_smali, exist_ok=True)
    count = 0
    for path in globmod.glob(os.path.join(sdk_smali, "**", "*.smali"), recursive=True):
        rel = os.path.relpath(path, sdk_smali)
        if has_binder_container and rel.replace(os.sep, "/").startswith("moe/shizuku/api/BinderContainer"):
            print(f"  [skip] {rel} уже есть в APK", flush=True)
            continue
        dst = os.path.join(stage_smali, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(path, dst)
        count += 1

    # Write PultApp.smali extending original Application (or android.app.Application)
    pkg_slash = pult_pkg.replace(".", "/")
    pkg_dir = os.path.join(*pult_pkg.split("."))
    super_cls = resolved_orig or "android.app.Application"
    super_s = "L" + super_cls.replace(".", "/") + ";"
    pult_app_dir = os.path.join(stage_smali, pkg_dir)
    os.makedirs(pult_app_dir, exist_ok=True)
    with open(os.path.join(pult_app_dir, "PultApp.smali"), "w", encoding="utf-8") as f:
        f.write(PULTAPP_SMALI.format(pkg_slash=pkg_slash, super_s=super_s))
    count += 1

    # Assemble standalone SDK DEX via SmaliDriver (uses apktool.jar's bundled SmaliBuilder)
    sdk_dex_path = os.path.join(tmp, new_dex_name)
    driver_cls = ensure_smali_driver()
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    sh([java, *java_jvm_args(384), "-cp", APKTOOL + os.pathsep + driver_cls,
        "SmaliDriver", stage_smali, sdk_dex_path, str(max(14, min(35, min_sdk)))])
    print(f"* {count} smali-файлов SDK -> {new_dex_name} ({pult_pkg}, super: {super_s})", flush=True)

    emit_stage("build", 75, "перепаковываю APK без пересборки ресурсов")
    with zipfile.ZipFile(target_apk, "r") as in_zf, zipfile.ZipFile(out_unsigned_apk, "w") as out_zf:
        for zi in in_zf.infolist():
            name = zi.filename
            if _is_sig_entry(name):
                continue
            if name == "AndroidManifest.xml":
                out_zi = zipfile.ZipInfo(name, date_time=zi.date_time)
                out_zi.compress_type = zi.compress_type
                out_zi.external_attr = zi.external_attr
                out_zf.writestr(out_zi, patched_manifest)
                continue
            if name == "resources.arsc" and patched_arsc is not None:
                # Android 11+ requires resources.arsc stored uncompressed (ZIP_STORED)
                out_zi = zipfile.ZipInfo(name, date_time=zi.date_time)
                out_zi.compress_type = zipfile.ZIP_STORED
                out_zi.external_attr = zi.external_attr
                out_zf.writestr(out_zi, patched_arsc)
                continue
            if name == "res/xml/pult_a11y_service.xml" and a11y_xml_bytes is not None:
                continue
            if name in modified_dexes:
                out_zi = zipfile.ZipInfo(name, date_time=zi.date_time)
                out_zi.compress_type = zi.compress_type
                out_zi.external_attr = zi.external_attr
                out_zf.writestr(out_zi, modified_dexes[name])
                continue
            out_zi = zipfile.ZipInfo(name, date_time=zi.date_time)
            out_zi.compress_type = zi.compress_type
            out_zi.external_attr = zi.external_attr
            with in_zf.open(zi, "r") as src_f, out_zf.open(out_zi, "w") as dst_f:
                shutil.copyfileobj(src_f, dst_f, length=1024 * 1024)
        if a11y_xml_bytes is not None:
            xml_zi = zipfile.ZipInfo("res/xml/pult_a11y_service.xml")
            xml_zi.compress_type = zipfile.ZIP_DEFLATED
            out_zf.writestr(xml_zi, a11y_xml_bytes)
        new_zi = zipfile.ZipInfo(new_dex_name)
        new_zi.compress_type = zipfile.ZIP_DEFLATED
        with open(sdk_dex_path, "rb") as nf:
            out_zf.writestr(new_zi, nf.read())
    return True


def verify_output(
    out_apk,
    workdir,
    base_url,
    token,
    pult_pkg=DEFAULT_PULT_PKG,
    enable_shizuku=True,
    foreground_service=False,
    autostart=False,
    enable_accessibility=True,
    enable_p2p=True,
):
    pult_pkg = validate_pult_package(pult_pkg)
    pult_class = f"{pult_pkg}.PultApp"
    pkg_slash = pult_pkg.replace(".", "/")
    pkg_dir = os.path.join(*pult_pkg.split("."))
    print("* самопроверка результата", flush=True)
    check = os.path.join(workdir, "verify-decoded")
    os.makedirs(check, exist_ok=True)

    # Fast binary AndroidManifest.xml inspection (zero apktool needed)
    with zipfile.ZipFile(out_apk, "r") as zf:
        raw_manifest = zf.read("AndroidManifest.xml")
    try:
        m_info = axml_patch.inspect_binary_manifest(raw_manifest)
        min_sdk = int(m_info.get("min_sdk") or 24)
        assert m_info["app_name"] == pult_class, f"{pult_class} отсутствует в android:name манифеста (получено {m_info['app_name']!r})"
        assert "android.permission.INTERNET" in m_info["permissions"], "INTERNET отсутствует в манифесте результата"
        assert "android.permission.ACCESS_NETWORK_STATE" in m_info["permissions"], "ACCESS_NETWORK_STATE отсутствует в манифесте результата"
        if foreground_service:
            assert f"{pult_pkg}.PultForegroundService" in m_info["services"], "PultForegroundService отсутствует в манифесте результата"
            assert "android.permission.FOREGROUND_SERVICE" in m_info["permissions"], "FOREGROUND_SERVICE отсутствует в манифесте результата"
        if autostart:
            assert f"{pult_pkg}.PultBootReceiver" in m_info["receivers"], "PultBootReceiver отсутствует в манифесте результата"
            assert "android.permission.RECEIVE_BOOT_COMPLETED" in m_info["permissions"], "RECEIVE_BOOT_COMPLETED отсутствует в манифесте результата"
    except AssertionError:
        raise
    except Exception:
        # Fallback to apktool -s if manifest isn't standard binary AXML
        apktool("d", "-f", "-s", "-o", check, out_apk)
        with open(os.path.join(check, "AndroidManifest.xml"), encoding="utf-8") as f:
            text = f.read()
        min_sdk = read_min_sdk(check)
        assert pult_class in text, f"{pult_class} отсутствует в манифесте результата"
        assert "android.permission.INTERNET" in text, "INTERNET отсутствует в манифесте результата"
        assert "android.permission.ACCESS_NETWORK_STATE" in text, "ACCESS_NETWORK_STATE отсутствует в манифесте результата"
        if foreground_service:
            assert f"{pult_pkg}.PultForegroundService" in text, "PultForegroundService отсутствует в манифесте результата"
            assert "android.permission.FOREGROUND_SERVICE" in text, "FOREGROUND_SERVICE отсутствует в манифесте результата"
        if autostart:
            assert f"{pult_pkg}.PultBootReceiver" in text, "PultBootReceiver отсутствует в манифесте результата"
            assert "android.permission.RECEIVE_BOOT_COMPLETED" in text, "RECEIVE_BOOT_COMPLETED отсутствует в манифесте результата"

    marker = f"L{pkg_slash}/PultApp;".encode("utf-8")
    smali_verify = os.path.join(check, "sdk-verify-smali")
    os.makedirs(smali_verify, exist_ok=True)
    driver_cls = ensure_baksmali_driver()
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    matched_dexes = 0
    with zipfile.ZipFile(out_apk, "r") as zf:
        for entry in sorted(zf.namelist()):
            if not re.fullmatch(r"classes\d*\.dex", entry):
                continue
            dex_bytes = zf.read(entry)
            if marker not in dex_bytes:
                continue
            matched_dexes += 1
            dex_tmp = os.path.join(check, f"verify-{entry}")
            with open(dex_tmp, "wb") as df:
                df.write(dex_bytes)
            sh([java, "-Xmx512m", "-cp", APKTOOL + os.pathsep + driver_cls,
                "BaksmaliDriver", dex_tmp, smali_verify, str(max(14, min(35, min_sdk)))])
    assert matched_dexes > 0, f"{pult_class} не найден ни в одном classes*.dex результата"

    found = globmod.glob(os.path.join(smali_verify, pkg_dir, "*.smali"))
    names = sorted(os.path.basename(p) for p in found)
    expected = {
        "PultApp.smali", "Injected.smali", "InjectedActions.smali",
        "PultClient.smali", "PultActions.smali", "Config.smali",
        "ShizukuBridge.smali", "ShizukuAppBinder.smali",
        "PultNetworkMonitor.smali", "PultForegroundService.smali", "PultBootReceiver.smali",
        "PultPermissionBootstrap.smali",
        "PultClient$Response.smali", "PultActions$PultResult.smali",
    }
    if enable_shizuku:
        expected.add("PultShizukuProvider.smali")
    if enable_accessibility:
        expected.add("PultAccessibilityService.smali")
    if enable_p2p:
        expected.add("PultP2PNode.smali")
    missing = expected - set(names)
    assert not missing, f"в результате нет классов SDK: {missing}"
    body = ""
    for p in found:
        with open(p, encoding="utf-8") as f:
            body += f.read()
    assert base_url.rstrip("/") in body, "URL панели не найден в smali результата"
    assert token in body, "токен не найден в smali результата"
    # Verify APK signature & zipalign integrity via uber-apk-signer
    if os.path.isfile(SIGNER):
        sh([java, "-Xmx512m", "-jar", SIGNER, "--onlyVerify", "-a", out_apk])
    print(f"  OK: манифест с PultApp + INTERNET, {len(names)} smali-классов SDK, url/токен на месте, подпись и zipalign валидны", flush=True)


# ------------------------------------------------------------------ сборка с авто-фиксом attrs

MISSING_ATTR_RE = re.compile(r"attribute (\w+) \(aka [\w.]+:\1\) not found")
INCOMPAT_ATTR_RE = re.compile(r"is incompatible with attribute (\w+) \(attr\) (\w+)")
ATTR_FORMAT_LADDER = ["boolean", "float", "fraction", "integer", "string"]


def detect_attr_format(decoded, name):
    """Формат attr по фактическому использованию в res/."""
    values = []
    for path in globmod.iglob(os.path.join(decoded, "res", "**", "*.xml"), recursive=True):
        if os.path.basename(path) == "pult_missing_attrs.xml":
            continue
        try:
            with open(path, encoding="utf-8") as f:
                text = f.read()
        except (UnicodeDecodeError, IsADirectoryError):
            continue
        for m in re.finditer(rf'(?:android:|app:)?{re.escape(name)}="([^"]*)"', text):
            values.append(m.group(1))
    values = [v for v in values if v]
    if not values:
        return "boolean"
    if all(v in ("true", "false") for v in values):
        return "boolean"
    if all("%" in v for v in values):
        return "fraction"
    if all(re.fullmatch(r"-?\d+", v) for v in values):
        return "integer"
    if all(re.fullmatch(r"-?[\d.]+", v) for v in values):
        return "float"
    return "string"


def build_apk(decoded, out_apk, max_fixes=4):
    """apktool b с авто-фиксом известного бага apktool: decode теряет
    определения библиотечных <attr> (напр. state_dragged из Material3) и линк
    падает с 'attribute X not found' / 'is incompatible with attribute X'.
    Добавляем/корректируем attr и пересобираем."""
    formats = {}
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    os.makedirs(FRAMEWORK_DIR, exist_ok=True)
    for attempt in range(max_fixes + 1):
        proc = subprocess.run(
            [java, JAVA_OPTS, "-jar", APKTOOL, "b", "-p", FRAMEWORK_DIR, decoded, "-o", out_apk],
            capture_output=True, text=True)
        if proc.returncode == 0:
            return
        output = proc.stdout + proc.stderr
        missing = sorted(set(MISSING_ATTR_RE.findall(output)))
        incompatible = INCOMPAT_ATTR_RE.findall(output)
        for name, fmt in incompatible:
            nxt = "float"
            if fmt in ATTR_FORMAT_LADDER:
                nxt = ATTR_FORMAT_LADDER[
                    min(ATTR_FORMAT_LADDER.index(fmt) + 1, len(ATTR_FORMAT_LADDER) - 1)]
            formats[name] = nxt
        for name in missing:
            if name not in formats:
                formats[name] = detect_attr_format(decoded, name)
        if (not missing and not incompatible) or attempt == max_fixes:
            sys.stderr.write(output[-3000:])
            raise RuntimeError(f"apktool b не смог собрать (attempt {attempt + 1})")
        fixed = [f"{n}={formats[n]}" for n in sorted(set(formats))]
        print(f"  [autofix] attr: {', '.join(fixed)} — пересобираю", flush=True)
        attrs_file = os.path.join(decoded, "res", "values", "pult_missing_attrs.xml")
        lines = ['<?xml version="1.0" encoding="utf-8"?>', "<resources>"]
        for name in sorted(formats):
            lines.append(f'    <attr name="{name}" format="{formats[name]}" />')
        lines.append("</resources>")
        with open(attrs_file, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")


# ------------------------------------------------------------------ команды

def cmd_doctor(args):
    info = doctor_info()
    if args.json:
        print(json.dumps(info, ensure_ascii=False))
        return
    print(f"Python:   {info['python']['version']} ({info['python']['path']})")
    print(f"Java:     {'OK ' + info['java']['version'] if info['java']['ok'] else 'MISSING'}")
    print(f"Javac:    {'OK ' + info['javac']['version'] if info['javac']['ok'] else 'MISSING'}")
    print(f"Keytool:  {'OK' if info['keytool']['ok'] else 'MISSING'}")
    print(f"SDK src:  {'OK' if info['sdkSourcesOk'] else 'MISSING'}")
    print(f"Disk:     {info['diskFreeMb']} MB free")
    print(f"Tools:    {info['toolsDir']}")
    for name, st in info["tools"].items():
        state = "OK (sha256)" if (st["exists"] and st["sha256Ok"]) else ("BAD SHA256" if st["exists"] else "missing")
        print(f"  - {name}: {state}")
    for w in info["warnings"]:
        print(f"WARN: {w}")
    if not info["ok"]:
        raise SystemExit(f"Не хватает зависимостей: {', '.join(info['missing'])}")


def cmd_inspect(args):
    info = inspect_apk(args.apk)
    if args.json:
        print(json.dumps(info, ensure_ascii=False))
        return
    if not info["valid"]:
        print(f"INVALID: {info['error']}")
        raise SystemExit(1)
    print(f"Файл:     {info['fileName']} ({info['sizeBytes']} байт)")
    print(f"SHA-256:  {info['sha256']}")
    print(f"DEX:      {info['dexCount']}")
    print(f"ABI:      {', '.join(info['abis']) or 'нет (чистый Java/Kotlin)'}")
    print(f"Подпись:  {', '.join(info['signatureSchemes']) or 'не обнаружена'}")
    print(f"Патчен:   {'да (PultApp найден)' if info['alreadyPatched'] else 'нет'}")
    for w in info["warnings"]:
        print(f"WARN: {w}")


def cmd_decode(args):
    out = args.out or (os.path.splitext(args.apk)[0] + ".decoded")
    apktool("d", "-f", "-o", out, args.apk)
    print(f"готово: {out}", flush=True)


def cmd_apply(args):
    rules = load_rules(args.rules)
    tmp = args.workdir or tempfile.mkdtemp(prefix="apkpatch_")
    os.makedirs(tmp, exist_ok=True)
    decoded = os.path.join(tmp, "decoded")
    emit_stage("decode", 20, f"декодирую {args.apk}")
    apktool("d", "-f", "-o", decoded, args.apk)
    emit_stage("rules", 45, "применяю правила")
    apply_rules(decoded, rules)
    emit_stage("build", 70, "собираю APK")
    build_apk(decoded, os.path.join(tmp, "unsigned.apk"))
    emit_stage("sign", 90, "подписываю APK")
    sign(tmp, args.output)
    emit_stage("done", 100, f"готово: {args.output}")


def _repackage_bundle(orig_bundle, base_entry, patched_base_apk, out_bundle_path, tmp_dir, ks_cfg):
    print(f"* перепаковываю бандл {os.path.basename(out_bundle_path)} (переподпись сплитов)", flush=True)
    out_tmp = os.path.join(tmp_dir, "repackaged-bundle.zip")
    splits_work = os.path.join(tmp_dir, "bundle-splits")
    os.makedirs(splits_work, exist_ok=True)

    with zipfile.ZipFile(orig_bundle, "r") as in_zf, zipfile.ZipFile(out_tmp, "w") as out_zf:
        for idx, zi in enumerate(in_zf.infolist()):
            entry = zi.filename
            _validate_zip_entry(entry, allow_dir=entry.endswith("/"))
            if entry.endswith("/") or zi.is_dir():
                continue
            if entry == base_entry:
                out_zf.write(patched_base_apk, arcname=entry, compress_type=zipfile.ZIP_STORED)
                continue
            if entry.lower().endswith(".apk"):
                split_dir = os.path.join(splits_work, f"s{idx}")
                os.makedirs(split_dir, exist_ok=True)
                split_in = os.path.join(split_dir, "split-in.apk")
                split_signed = os.path.join(split_dir, "split-signed.apk")
                _safe_zip_extract_file(in_zf, entry, split_in)
                sign(
                    split_dir,
                    split_signed,
                    keystore=ks_cfg["keystore"] if ks_cfg["custom"] else None,
                    ks_alias=ks_cfg["ks_alias"] if ks_cfg["custom"] else None,
                    ks_pass=ks_cfg["ks_pass"] if ks_cfg["custom"] else None,
                    key_pass=ks_cfg["key_pass"] if ks_cfg["custom"] else None,
                    input_apk=split_in,
                )
                out_zf.write(split_signed, arcname=entry, compress_type=zipfile.ZIP_STORED)
                continue
            raw = in_zf.read(zi)
            out_zf.writestr(entry, raw, compress_type=zipfile.ZIP_DEFLATED)

    out_dir = os.path.dirname(os.path.abspath(out_bundle_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    shutil.copyfile(out_tmp, out_bundle_path)


def cmd_inject(args):
    try:
        pult_pkg = validate_pult_package(getattr(args, "package", None) or DEFAULT_PULT_PKG)
    except ValueError as exc:
        raise SystemExit(str(exc))

    ks_cfg = resolve_keystore_config(
        keystore=getattr(args, "keystore", None),
        ks_alias=getattr(args, "ks_alias", None),
        ks_pass=getattr(args, "ks_pass", None),
        key_pass=getattr(args, "key_pass", None),
    )

    emit_stage("validate", 5, f"проверяю входной APK {args.apk}")
    insp = inspect_apk(args.apk)

    tmp = args.workdir or tempfile.mkdtemp(prefix="apkpatch_")
    os.makedirs(tmp, exist_ok=True)

    bundle_base_entry = ""
    target_apk = args.apk
    out_wants_bundle = args.output.lower().endswith((".xapk", ".apks"))
    if not insp["valid"]:
        if insp.get("bundleExtractable") and insp.get("baseApkEntry"):
            if not out_wants_bundle and int(insp.get("splitCount") or 0) > 1:
                emit_stage("decode", 10, f"объединяю {insp['splitCount']} сплитов XAPK/APKS в один универсальный APK")
                merged_apk = os.path.join(tmp, "bundle-merged.apk")
                try:
                    merge_bundle_to_apk(args.apk, merged_apk, tmp)
                except ValueError as exc:
                    raise SystemExit(f"небезопасный архив: {exc}")
                target_apk = merged_apk
                insp = inspect_apk(target_apk)
                if not insp["valid"]:
                    raise SystemExit(f"ошибка объединённого APK: {insp['error']}")
                print(
                    f"  [bundle] объединено в универсальный APK (ABI: {', '.join(insp['abis']) or 'universal'}, DEX: {insp['dexCount']})",
                    flush=True,
                )
            else:
                extracted_base = os.path.join(tmp, "bundle-base.apk")
                try:
                    bundle_base_entry = extract_bundle_base(args.apk, extracted_base)
                except ValueError as exc:
                    raise SystemExit(f"небезопасный архив: {exc}")
                print(f"  [bundle] извлечён {bundle_base_entry} -> {extracted_base}", flush=True)
                target_apk = extracted_base
                insp = inspect_apk(target_apk)
                if not insp["valid"]:
                    raise SystemExit(f"некорректный base.apk в архиве: {insp['error']}")
        else:
            raise SystemExit(f"некорректный APK: {insp['error']}")

    if insp["alreadyPatched"]:
        raise SystemExit(
            f"APK уже содержит Пульт SDK ({DEFAULT_PULT_PKG}.PultApp) — возьмите исходный непатченный APK"
        )
    if (
        not (bundle_base_entry and out_wants_bundle)
        and any("abi" in s.lower() for s in insp.get("requiredSplitTypes", []))
        and not insp.get("abis")
    ):
        req_str = ", ".join(insp["requiredSplitTypes"])
        raise SystemExit(
            f"Это неполный base.apk из Split-бандла (требуются сплиты: {req_str}; нет библиотек lib/). "
            "Android отклонит его как несовместимый. Скачайте приложение через встроенный каталог "
            "(загрузит полный XAPK и объединит в один APK) или загрузите полный .xapk/.apks."
        )
    for warn in insp["warnings"]:
        print(f"  [warn] {warn}", flush=True)

    enable_shizuku = getattr(args, "shizuku", True)
    foreground_service = getattr(args, "foreground", False)
    autostart = getattr(args, "autostart", False)
    auto_permissions = getattr(args, "auto_permissions", True)
    enable_accessibility = getattr(args, "accessibility", True)
    enable_p2p = getattr(args, "p2p", True)
    p2p_peers = getattr(args, "p2p_peers", "") or ""
    use_cache = not getattr(args, "no_cache", False)

    unsigned_apk = os.path.join(tmp, "unsigned.apk")
    used_binary = False
    if not args.rules:
        emit_stage("decode", 15, f"бинарный разбор {target_apk}")
        used_binary = inject_binary_apk(
            target_apk,
            unsigned_apk,
            tmp,
            base_url=args.base_url,
            token=args.token,
            pult_pkg=pult_pkg,
            allow_shell=args.allow_shell,
            cleartext=args.cleartext,
            app_label=args.app_label,
            enable_shizuku=enable_shizuku,
            foreground_service=foreground_service,
            autostart=autostart,
            auto_permissions=auto_permissions,
            enable_accessibility=enable_accessibility,
            enable_p2p=enable_p2p,
            p2p_peers=p2p_peers,
            use_cache=use_cache,
        )

    if not used_binary:
        decoded = os.path.join(tmp, "decoded")
        emit_stage("decode", 15, f"декодирую {target_apk}")
        apktool("d", "-f", "-o", decoded, target_apk)
        min_sdk = read_min_sdk(decoded)
        print(f"  minSdk: {min_sdk}", flush=True)

        if args.rules:
            emit_stage("rules", 30, "применяю дополнительные правила")
            apply_rules(decoded, load_rules(args.rules))

        emit_stage("sdk", 45, "собираю Пульт SDK в smali")
        smali = build_sdk_smali(
            tmp,
            args.base_url,
            args.token,
            True,
            min_sdk,
            allow_shell=args.allow_shell,
            pult_pkg=pult_pkg,
            enable_shizuku=enable_shizuku,
            foreground_service=foreground_service,
            auto_permissions=auto_permissions,
            enable_accessibility=enable_accessibility,
            enable_p2p=enable_p2p,
            p2p_peers=p2p_peers,
            use_cache=use_cache,
        )
        sdk_dir = choose_smali_dir(decoded, min_sdk)
        has_binder_container = bool(
            globmod.glob(os.path.join(decoded, "smali*", "moe", "shizuku", "api", "BinderContainer.smali"))
        )
        if not has_binder_container and os.path.isdir(decoded):
            bc_marker = b"Lmoe/shizuku/api/BinderContainer;"
            for entry in os.listdir(decoded):
                if re.fullmatch(r"classes\d*\.dex", entry):
                    with open(os.path.join(decoded, entry), "rb") as df:
                        if bc_marker in df.read():
                            has_binder_container = True
                            break
        count = 0
        for path in globmod.glob(os.path.join(smali, "**", "*.smali"), recursive=True):
            rel = os.path.relpath(path, smali)
            if has_binder_container and rel.replace(os.sep, "/").startswith("moe/shizuku/api/BinderContainer"):
                print(f"  [skip] {rel} уже есть в APK", flush=True)
                continue
            dst = os.path.join(decoded, sdk_dir, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copyfile(path, dst)
            count += 1
        print(f"* {count} smali-файлов SDK -> {sdk_dir} ({pult_pkg}, shizuku={enable_shizuku})", flush=True)

        emit_stage("manifest", 60, "настраиваю AndroidManifest и хук запуска")
        patch_manifest_and_hook(
            decoded,
            min_sdk,
            base_url=args.base_url,
            cleartext=args.cleartext,
            app_label=args.app_label,
            smali_dir=sdk_dir,
            pult_pkg=pult_pkg,
            enable_shizuku=enable_shizuku,
            foreground_service=foreground_service,
            autostart=autostart,
            enable_accessibility=enable_accessibility,
        )

        emit_stage("build", 75, "собираю APK")
        build_apk(decoded, unsigned_apk)

    out_is_bundle = bool(bundle_base_entry) and args.output.lower().endswith((".xapk", ".apks"))
    patched_base_out = os.path.join(tmp, "patched-base.apk") if out_is_bundle else args.output

    emit_stage("sign", 88, "выравниваю и подписываю APK")
    sign(
        tmp,
        patched_base_out,
        keystore=ks_cfg["keystore"] if ks_cfg["custom"] else None,
        ks_alias=ks_cfg["ks_alias"] if ks_cfg["custom"] else None,
        ks_pass=ks_cfg["ks_pass"] if ks_cfg["custom"] else None,
        key_pass=ks_cfg["key_pass"] if ks_cfg["custom"] else None,
    )

    if not args.skip_verify:
        emit_stage("verify", 95, "выполняю самопроверку результата")
        verify_output(
            patched_base_out,
            tmp,
            args.base_url,
            args.token,
            pult_pkg=pult_pkg,
            enable_shizuku=enable_shizuku,
            foreground_service=foreground_service,
            autostart=autostart,
            enable_accessibility=enable_accessibility,
            enable_p2p=enable_p2p,
        )
    else:
        print("* самопроверка пропущена (--skip-verify)", flush=True)

    if out_is_bundle:
        _repackage_bundle(args.apk, bundle_base_entry, patched_base_out, args.output, tmp, ks_cfg)

    if not args.workdir:
        shutil.rmtree(tmp, ignore_errors=True)
    emit_stage("done", 100, f"готово: {args.output}")


def main():
    ap = argparse.ArgumentParser(
        description="Универсальный APK-патчер: Пульт SDK + правила-замены + пересборка + подпись")
    sub = ap.add_subparsers(dest="cmd", required=True)

    doc = sub.add_parser("doctor", help="проверить Python/JDK/JAR-инструменты и диск")
    doc.add_argument("--json", action="store_true", help="вывести результат в JSON")
    doc.set_defaults(func=cmd_doctor)

    insp = sub.add_parser("inspect", help="быстрая проверка структуры APK (без JDK)")
    insp.add_argument("apk")
    insp.add_argument("--json", action="store_true", help="вывести результат в JSON")
    insp.set_defaults(func=cmd_inspect)

    d = sub.add_parser("decode", help="распаковать APK в smali/ресурсы")
    d.add_argument("apk")
    d.add_argument("out", nargs="?")
    d.set_defaults(func=cmd_decode)

    a = sub.add_parser("apply", help="правила-замены + пересборка + подпись")
    a.add_argument("apk")
    a.add_argument("-r", "--rules", required=True)
    a.add_argument("-o", "--output", required=True)
    a.add_argument("--workdir")
    a.set_defaults(func=cmd_apply)

    i = sub.add_parser("inject", help="встроить Пульт SDK, пересобрать и подписать")
    i.add_argument("apk")
    i.add_argument("--base-url", required=True, help="URL панели, напр. https://pult.example")
    i.add_argument("--token", required=True, help="bearer-токен устройства")
    i.add_argument("-o", "--output", required=True)
    i.add_argument("-r", "--rules", help="JSON с дополнительными правилами-заменами")
    i.add_argument("--allow-shell", action="store_true", help="разрешить команду shell (sh -c) в пропатченном APK")
    i.add_argument("--foreground", action="store_true", help="включить ForegroundService (dataSync) для устойчивой работы в фоне")
    i.add_argument("--autostart", action="store_true", help="добавить BroadcastReceiver для автозапуска после загрузки/обновления")
    i.add_argument("--no-cache", dest="no_cache", action="store_true", help="отключить кэш скомпилированного SDK")
    i.add_argument("--keystore", help="путь к кастомному keystore (.keystore/.jks/.p12)")
    i.add_argument("--ks-alias", help="alias ключа в кастомном keystore")
    i.add_argument("--ks-pass", help="пароль keystore (или переменная PULT_KS_PASS)")
    i.add_argument("--key-pass", help="пароль ключа (или переменная PULT_KEY_PASS)")
    i.add_argument("--cleartext", dest="cleartext", action="store_true", default=None,
                   help="принудительно включить android:usesCleartextTraffic=true")
    i.add_argument("--no-cleartext", dest="cleartext", action="store_false",
                   help="не добавлять android:usesCleartextTraffic=true даже для http://")
    i.add_argument("--app-label", help="переопределить android:label на экране телефона")
    i.add_argument("--package", default=DEFAULT_PULT_PKG,
                   help="Java-пакет встроенного SDK (по умолчанию dev.pult.sdk)")
    i.add_argument("--no-shizuku", dest="shizuku", action="store_false", default=True,
                   help="не добавлять поддержку Shizuku (ContentProvider и разрешение API_V23)")
    i.add_argument("--no-auto-permissions", dest="auto_permissions", action="store_false", default=True,
                   help="не запрашивать разрешения автоматически при запуске")
    i.add_argument("--no-accessibility", dest="accessibility", action="store_false", default=True,
                   help="не встраивать AccessibilityService для полного управления без Shizuku")
    i.add_argument("--no-p2p", dest="p2p", action="store_false", default=True,
                   help="отключить встроенный P2P-узел в APK")
    i.add_argument("--p2p-peers", dest="p2p_peers", default="",
                   help="резервные URL P2P-узлов панели через запятую")
    i.add_argument("--skip-verify", action="store_true", help="пропустить повторный decode самопроверки")
    i.add_argument("--workdir", help="сохранить промежуточный каталог")
    i.set_defaults(func=cmd_inject)

    t = sub.add_parser("tools", help="скачать apktool/r8/uber-apk-signer в tools/")
    t.set_defaults(func=cmd_tools)

    args = ap.parse_args()
    if args.cmd in ("inject", "build") and is_low_ram_mode() and hasattr(os, "nice"):
        try:
            os.nice(10)
        except OSError:
            pass
    if args.cmd not in ("tools", "inspect", "doctor"):
        check_tools()
    args.func(args)


if __name__ == "__main__":
    main()
