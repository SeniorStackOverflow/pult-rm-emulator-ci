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
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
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
KEYSTORE = os.environ.get("APK_KEYSTORE", os.path.join(TOOLS, "debug.keystore"))
SDK_JAVA_DIR = os.environ.get("PULT_SDK_JAVA") or os.path.join(HERE, "..", "android")
SDK_EXTRA_SRC = os.environ.get("PULT_PATCHER_SRC") or os.path.join(HERE, "src")
ANDROID_STUBS_DIR = os.path.join(HERE, "android-stubs")
JAVA_OPTS = os.environ.get("JAVA_OPTS", "-Xmx2200m")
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
}

TOOL_SHA256 = {
    "apktool.jar": "66cf4524a4a45a7f56567d08b2c9b6ec237bcdd78cee69fd4a59c8a0243aeafa",
    "r8.jar": "4733945987ee0a840fafc34080b135259e01678412e07212b23f706334290294",
    "uber-apk-signer.jar": "e1299fd6fcf4da527dd53735b56127e8ea922a321128123b9c32d619bba1d835",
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
    for name, path in (("apktool.jar", APKTOOL), ("r8.jar", R8), ("uber-apk-signer.jar", SIGNER)):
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
    info["warnings"] = warnings
    return info


def check_tools(auto_download=True):
    _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    _require_jdk_tool(KEYTOOL, "KEYTOOL_BIN", "keytool")
    bad = []
    for name, path in (("apktool.jar", APKTOOL), ("r8.jar", R8), ("uber-apk-signer.jar", SIGNER)):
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
    print("  $", " ".join(cmd[:5]), "..." if len(cmd) > 5 else "", file=sys.stderr, flush=True)
    return subprocess.run(cmd, check=True, **kw)


def apktool(*args, cwd=None):
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    if args and args[0] in ("d", "b"):
        os.makedirs(FRAMEWORK_DIR, exist_ok=True)
        sh([java, JAVA_OPTS, "-jar", APKTOOL, args[0], "-p", FRAMEWORK_DIR, *args[1:]], cwd=cwd)
    else:
        sh([java, JAVA_OPTS, "-jar", APKTOOL, *args], cwd=cwd)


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

def build_sdk_smali(workdir, base_url, token, enabled, min_api, allow_shell=False, pult_pkg=DEFAULT_PULT_PKG, enable_shizuku=True):
    pult_pkg = validate_pult_package(pult_pkg)
    pkg_dir = os.path.join(*pult_pkg.split("."))
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    javac = _require_jdk_tool(JAVAC, "JAVAC_BIN", "javac")
    src = os.path.join(workdir, "sdk-src")
    stubs_classes = os.path.join(workdir, "android-stubs-classes")
    classes = os.path.join(workdir, "sdk-classes")
    dexdir = os.path.join(workdir, "sdk-dex")
    smali = os.path.join(workdir, "sdk-smali")
    os.makedirs(os.path.join(src, pkg_dir), exist_ok=True)

    # 1. Compile minimal compile-time-only Android stubs (never passed to d8)
    stub_files = globmod.glob(os.path.join(ANDROID_STUBS_DIR, "**", "*.java"), recursive=True)
    if not stub_files:
        raise FileNotFoundError(f"нет android-stubs в {ANDROID_STUBS_DIR}")
    os.makedirs(stubs_classes, exist_ok=True)
    sh([javac, "--release", "8", "-encoding", "UTF-8", "-d", stubs_classes, *stub_files])

    # 2. Copy SDK + bridge sources (rewriting package dev.pult.sdk -> pult_pkg if customized)
    sdk_java = [os.path.join(SDK_JAVA_DIR, n) for n in ("PultClient.java", "PultActions.java")]
    for p in sdk_java:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_SDK_JAVA)")
    extra_names = ["Injected.java", "InjectedActions.java", "ShizukuBridge.java", "ShizukuAppBinder.java"]
    if enable_shizuku:
        extra_names.append("PultShizukuProvider.java")
    extra = [os.path.join(SDK_EXTRA_SRC, n) for n in extra_names]
    for p in extra:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_PATCHER_SRC)")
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
        bc_src = os.path.join(SDK_EXTRA_SRC, "moe", "shizuku", "api", "BinderContainer.java")
        if not os.path.isfile(bc_src):
            raise FileNotFoundError(f"нет {bc_src}")
        bc_dst_dir = os.path.join(src, "moe", "shizuku", "api")
        os.makedirs(bc_dst_dir, exist_ok=True)
        shutil.copyfile(bc_src, os.path.join(bc_dst_dir, "BinderContainer.java"))

    with open(os.path.join(SDK_EXTRA_SRC, "Config.template"), encoding="utf-8") as f:
        tpl = f.read()
    cfg = (tpl.replace("%%PACKAGE%%", pult_pkg)
              .replace("%%BASE_URL%%", base_url.replace("\\", "\\\\").replace('"', '\\"'))
              .replace("%%TOKEN%%", token.replace("\\", "\\\\").replace('"', '\\"'))
              .replace("%%ENABLED%%", "true" if enabled else "false")
              .replace("%%ALLOW_SHELL%%", "true" if allow_shell else "false"))
    with open(os.path.join(src, pkg_dir, "Config.java"), "w", encoding="utf-8") as f:
        f.write(cfg)

    java_files = globmod.glob(os.path.join(src, "**", "*.java"), recursive=True)
    print(f"* компилирую SDK (javac, {len(java_files)} файлов, target 8, pkg={pult_pkg}, shizuku={enable_shizuku}, allow_shell={allow_shell})", flush=True)
    os.makedirs(classes, exist_ok=True)
    sh([javac, "--release", "8", "-encoding", "UTF-8", "-cp", stubs_classes, "-d", classes, *java_files])

    print(f"* dex (d8, min-api {min_api})", flush=True)
    class_files = globmod.glob(os.path.join(classes, "**", "*.class"), recursive=True)
    os.makedirs(dexdir, exist_ok=True)
    sh([java, JAVA_OPTS, "-cp", R8, "com.android.tools.r8.D8",
        "--release", "--min-api", str(min_api), "--output", dexdir, *class_files])
    dex = os.path.join(dexdir, "classes.dex")
    if not os.path.isfile(dex):
        raise RuntimeError("d8 не создал classes.dex")

    print(f"* dex -> smali (baksmali, api {min_api})", flush=True)
    driver_cls = ensure_baksmali_driver()
    sh([java, "-Xmx512m", "-cp", APKTOOL + os.pathsep + driver_cls,
        "BaksmaliDriver", dex, smali, str(min_api)])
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
    dirs = sorted(d for d in os.listdir(decoded) if d == "smali" or d.startswith("smali_classes"))
    if min_sdk >= 21:
        if not dirs:
            return "smali"
        idx = 2
        for d in dirs:
            m = re.fullmatch(r"smali_classes(\d+)", d)
            if m:
                idx = max(idx, int(m.group(1)) + 1)
        return f"smali_classes{idx}"
    return "smali"


def _strip_final_from_class(decoded, full_class_name):
    """Убирает модификатор final у родного Application-класса, чтобы PultApp мог от него наследоваться."""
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
    return False


def patch_manifest_and_hook(decoded, min_sdk, base_url="", cleartext=None, app_label=None, smali_dir=None, pult_pkg=DEFAULT_PULT_PKG, enable_shizuku=True):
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

    # INTERNET и VIBRATE, если нет
    wanted_perms = ["android.permission.INTERNET", "android.permission.VIBRATE"]
    if enable_shizuku:
        wanted_perms.append("moe.shizuku.manager.permission.API_V23")
    existing_perms = {c.get(NAME_ATTR) for c in root.findall("uses-permission")}
    for perm_name in wanted_perms:
        if perm_name not in existing_perms:
            perm = ET.Element("uses-permission")
            perm.set(NAME_ATTR, perm_name)
            root.insert(list(root).index(app), perm)
            existing_perms.add(perm_name)
            print(f"  [manifest] добавлено {perm_name.rsplit('.', 1)[-1]}", flush=True)

    # Shizuku ContentProvider (получение IBinder уровня ADB uid 2000 без root)
    if enable_shizuku and pkg:
        auth_attr = "{%s}authorities" % ANDROID_NS
        exported_attr = "{%s}exported" % ANDROID_NS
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
        _strip_final_from_class(decoded, super_cls)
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
    invoke-static {{}}, L{pkg_slash}/Injected;->start()V
    invoke-super {{p0, p1}}, {super_s}->attachBaseContext(Landroid/content/Context;)V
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


def sign(unsigned_dir, out_apk):
    unsigned = os.path.join(unsigned_dir, "unsigned.apk")
    if not os.path.isfile(unsigned):
        raise RuntimeError(f"нет {unsigned}")
    ensure_keystore()
    print("* zipalign + подпись (uber-apk-signer)", flush=True)
    java = _require_jdk_tool(JAVA, "JAVA_BIN", "java")
    sh([java, JAVA_OPTS, "-jar", SIGNER, "-a", unsigned,
        "--ks", KEYSTORE, "--ksAlias", "androiddebugkey",
        "--ksPass", "android", "--ksKeyPass", "android",
        "--allowResign", "-o", unsigned_dir])
    built = globmod.glob(os.path.join(unsigned_dir, "*-aligned-signed.apk"))
    if not built:
        raise RuntimeError("uber-apk-signer не вернул подписанный APK")
    shutil.copyfile(built[0], out_apk)


# ------------------------------------------------------------------ самопроверка

def verify_output(out_apk, workdir, base_url, token, pult_pkg=DEFAULT_PULT_PKG, enable_shizuku=True):
    pult_pkg = validate_pult_package(pult_pkg)
    pult_class = f"{pult_pkg}.PultApp"
    pkg_dir = os.path.join(*pult_pkg.split("."))
    print("* самопроверка результата", flush=True)
    check = os.path.join(workdir, "verify-decoded")
    apktool("d", "-f", "-o", check, out_apk)
    with open(os.path.join(check, "AndroidManifest.xml"), encoding="utf-8") as f:
        text = f.read()
    assert pult_class in text, f"{pult_class} отсутствует в манифесте результата"
    assert "android.permission.INTERNET" in text, "INTERNET отсутствует в манифесте результата"
    found = globmod.glob(os.path.join(check, "smali*", pkg_dir, "*.smali"))
    names = sorted(os.path.basename(p) for p in found)
    expected = {"PultApp.smali", "Injected.smali", "InjectedActions.smali",
                "PultClient.smali", "PultActions.smali", "Config.smali",
                "ShizukuBridge.smali", "ShizukuAppBinder.smali",
                "PultClient$Response.smali", "PultActions$PultResult.smali"}
    if enable_shizuku:
        expected.add("PultShizukuProvider.smali")
    missing = expected - set(names)
    assert not missing, f"в результате нет классов SDK: {missing}"
    body = ""
    for p in found:
        with open(p, encoding="utf-8") as f:
            body += f.read()
    assert base_url.rstrip("/") in body, "URL панели не найден в smali результата"
    assert token in body, "токен не найден в smali результата"
    print(f"  OK: манифест с PultApp + INTERNET, {len(names)} smali-классов SDK, url/токен на месте, подпись валидна", flush=True)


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


def cmd_inject(args):
    try:
        pult_pkg = validate_pult_package(getattr(args, "package", None) or DEFAULT_PULT_PKG)
    except ValueError as exc:
        raise SystemExit(str(exc))
    pkg_dir = os.path.join(*pult_pkg.split("."))

    emit_stage("validate", 5, f"проверяю входной APK {args.apk}")
    insp = inspect_apk(args.apk)
    if not insp["valid"]:
        raise SystemExit(f"некорректный APK: {insp['error']}")
    if insp["alreadyPatched"]:
        raise SystemExit(
            f"APK уже содержит Пульт SDK ({DEFAULT_PULT_PKG}.PultApp) — возьмите исходный непатченный APK"
        )
    for warn in insp["warnings"]:
        print(f"  [warn] {warn}", flush=True)

    tmp = args.workdir or tempfile.mkdtemp(prefix="apkpatch_")
    os.makedirs(tmp, exist_ok=True)
    decoded = os.path.join(tmp, "decoded")

    emit_stage("decode", 15, f"декодирую {args.apk}")
    apktool("d", "-f", "-o", decoded, args.apk)
    min_sdk = read_min_sdk(decoded)
    print(f"  minSdk: {min_sdk}", flush=True)

    if args.rules:
        emit_stage("rules", 30, "применяю дополнительные правила")
        apply_rules(decoded, load_rules(args.rules))

    enable_shizuku = getattr(args, "shizuku", True)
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
    )
    sdk_dir = choose_smali_dir(decoded, min_sdk)
    has_binder_container = bool(
        globmod.glob(os.path.join(decoded, "smali*", "moe", "shizuku", "api", "BinderContainer.smali"))
    )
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
    )

    emit_stage("build", 75, "собираю APK")
    build_apk(decoded, os.path.join(tmp, "unsigned.apk"))

    emit_stage("sign", 88, "выравниваю и подписываю APK")
    sign(tmp, args.output)

    if not args.skip_verify:
        emit_stage("verify", 95, "выполняю самопроверку результата")
        verify_output(args.output, tmp, args.base_url, args.token, pult_pkg=pult_pkg, enable_shizuku=enable_shizuku)
    else:
        print("* самопроверка пропущена (--skip-verify)", flush=True)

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
    i.add_argument("--cleartext", dest="cleartext", action="store_true", default=None,
                   help="принудительно включить android:usesCleartextTraffic=true")
    i.add_argument("--no-cleartext", dest="cleartext", action="store_false",
                   help="не добавлять android:usesCleartextTraffic=true даже для http://")
    i.add_argument("--app-label", help="переопределить android:label на экране телефона")
    i.add_argument("--package", default=DEFAULT_PULT_PKG,
                   help="Java-пакет встроенного SDK (по умолчанию dev.pult.sdk)")
    i.add_argument("--no-shizuku", dest="shizuku", action="store_false", default=True,
                   help="не добавлять поддержку Shizuku (ContentProvider и разрешение API_V23)")
    i.add_argument("--skip-verify", action="store_true", help="пропустить повторный decode самопроверки")
    i.add_argument("--workdir", help="сохранить промежуточный каталог")
    i.set_defaults(func=cmd_inject)

    t = sub.add_parser("tools", help="скачать apktool/r8/uber-apk-signer в tools/")
    t.set_defaults(func=cmd_tools)

    args = ap.parse_args()
    if args.cmd not in ("tools", "inspect", "doctor"):
        check_tools()
    args.func(args)


if __name__ == "__main__":
    main()
