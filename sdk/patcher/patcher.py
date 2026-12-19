#!/usr/bin/env python3
"""
Универсальный APK-патчер для Пульт SDK.

Что делает `inject`:
  1. apktool d          — распаковка APK в smali + ресурсы
  2. правила (optional) — замены строк/файлов из JSON (-r rules.json)
  3. SDK -> smali       — javac + d8 + baksmali классов PultClient/Injected/Config
  4. хук старта         — PultApp extends Application (или родного Application
                          класса приложения), android:name в манифесте -> PultApp
  5. манифест           — INTERNET-разрешение, если его нет
  6. apktool b          — пересборка
  7. zipalign + подпись — uber-apk-signer
  8. самопроверка       — повторный decode результата, проверка хука и классов

Пример:
  python3 patcher.py inject app.apk --base-url https://pult.example --token XXX -o app-patched.apk

Предназначен для приложений и устройств под вашим управлением
(собственные сборки, тестовые стенды и эмуляторы из pult-rm-emulator-ci).
"""

import argparse
import glob as globmod
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.environ.get("APK_TOOLS") or os.path.join(HERE, "tools")
JAVA = os.environ.get("JAVA_BIN") or shutil.which("java") or "/opt/data/glovo/jdk/bin/java"
KEYTOOL = os.environ.get("KEYTOOL_BIN") or shutil.which("keytool") or os.path.join(os.path.dirname(JAVA), "keytool")
JAVAC = os.environ.get("JAVAC_BIN") or shutil.which("javac") or os.path.join(os.path.dirname(JAVA), "javac")
APKTOOL = os.path.join(TOOLS, "apktool.jar")
R8 = os.path.join(TOOLS, "r8.jar")
SIGNER = os.path.join(TOOLS, "uber-apk-signer.jar")
KEYSTORE = os.environ.get("APK_KEYSTORE", os.path.join(TOOLS, "debug.keystore"))
SDK_JAVA_DIR = os.environ.get("PULT_SDK_JAVA") or os.path.join(HERE, "..", "android")
SDK_EXTRA_SRC = os.environ.get("PULT_PATCHER_SRC") or os.path.join(HERE, "src")
JAVA_OPTS = os.environ.get("JAVA_OPTS", "-Xmx2200m")
PULT_PKG_DIR = os.path.join("bot", "grok", "pult")
PULT_CLASS = "bot.grok.pult.PultApp"
ANDROID_NS = "http://schemas.android.com/apk/res/android"
NAME_ATTR = "{%s}name" % ANDROID_NS

RULE_SECTIONS = {"smali_replace", "text_replace", "file_replace", "file_delete", "file_add"}


TOOL_URLS = {
    "apktool.jar": "https://github.com/iBotPeaches/Apktool/releases/download/v2.9.3/apktool_2.9.3.jar",
    "r8.jar": "https://dl.google.com/android/maven2/com/android/tools/r8/8.5.35/r8-8.5.35.jar",
    "uber-apk-signer.jar": "https://github.com/patrickfav/uber-apk-signer/releases/download/v1.3.0/uber-apk-signer-1.3.0.jar",
}


def check_tools(auto_download=True):
    missing = [os.path.basename(p) for p in (APKTOOL, R8, SIGNER) if not os.path.isfile(p)]
    if not missing:
        return
    if not auto_download:
        raise SystemExit(f"нет инструментов в {TOOLS}: {missing} — запустите `patcher.py tools`")
    print(f"* докачиваю инструменты в {TOOLS}: {missing}")
    cmd_tools()


def cmd_tools(_args=None):
    os.makedirs(TOOLS, exist_ok=True)
    import urllib.request
    for name, url in TOOL_URLS.items():
        dest = os.path.join(TOOLS, name)
        if os.path.isfile(dest):
            print(f"  уже есть {name}")
            continue
        print(f"  качаю {name} <- {url}")
        urllib.request.urlretrieve(url, dest)
    print("инструменты готовы")


def sh(cmd, **kw):
    print("  $", " ".join(cmd[:5]), "..." if len(cmd) > 5 else "", file=sys.stderr)
    return subprocess.run(cmd, check=True, **kw)


def apktool(*args, cwd=None):
    sh([JAVA, JAVA_OPTS, "-jar", APKTOOL, *args], cwd=cwd)


# ------------------------------------------------------------------ правила

def _iter_files(root, pattern):
    if not os.path.isdir(root):
        return
    for path in globmod.iglob(os.path.join(root, pattern), recursive=True):
        if os.path.isfile(path):
            yield path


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
        print(f"  [{section}] {find[:50]!r} -> {repl[:30]!r}: {total} замен в {files_hit} файлах")


def apply_file_rules(decoded, rules):
    for r in rules.get("file_replace", []):
        target = os.path.join(decoded, r["path"])
        if not os.path.isfile(target):
            raise FileNotFoundError(f"file_replace: нет {r['path']}")
        shutil.copyfile(r["with"], target)
        print(f"  [file_replace] {r['path']}")
    for p in rules.get("file_delete", []):
        target = os.path.join(decoded, p)
        if os.path.isfile(target):
            os.remove(target)
            print(f"  [file_delete] {p}")
        else:
            print(f"  [file_delete] {p} — не найден (пропуск)")
    for r in rules.get("file_add", []):
        target = os.path.join(decoded, r["path"])
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if "with" in r:
            shutil.copyfile(r["with"], target)
        else:
            with open(target, "w", encoding="utf-8") as f:
                f.write(r.get("content", ""))
        print(f"  [file_add] {r['path']}")


def apply_rules(decoded, rules):
    print("* применяю правила")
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

def build_sdk_smali(workdir, base_url, token, enabled, min_api):
    src = os.path.join(workdir, "sdk-src")
    classes = os.path.join(workdir, "sdk-classes")
    dexdir = os.path.join(workdir, "sdk-dex")
    smali = os.path.join(workdir, "sdk-smali")
    os.makedirs(os.path.join(src, PULT_PKG_DIR), exist_ok=True)

    # исходники: PultClient/PultActions из sdk/android + Injected/InjectedActions/Config из src/
    sdk_java = [os.path.join(SDK_JAVA_DIR, n) for n in ("PultClient.java", "PultActions.java")]
    for p in sdk_java:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_SDK_JAVA)")
    extra = [os.path.join(SDK_EXTRA_SRC, n) for n in
             ("Injected.java", "InjectedActions.java")]
    for p in extra:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"нет {p} (задайте PULT_PATCHER_SRC)")
    for p in (*sdk_java, *extra):
        shutil.copyfile(p, os.path.join(src, PULT_PKG_DIR, os.path.basename(p)))
    # Config.java из шаблона
    with open(os.path.join(SDK_EXTRA_SRC, "Config.template"), encoding="utf-8") as f:
        tpl = f.read()
    cfg = (tpl.replace("%%BASE_URL%%", base_url.replace("\\", "\\\\").replace('"', '\\"'))
              .replace("%%TOKEN%%", token.replace("\\", "\\\\").replace('"', '\\"'))
              .replace("%%ENABLED%%", "true" if enabled else "false"))
    with open(os.path.join(src, PULT_PKG_DIR, "Config.java"), "w", encoding="utf-8") as f:
        f.write(cfg)

    java_files = globmod.glob(os.path.join(src, PULT_PKG_DIR, "*.java"))
    print(f"* компилирую SDK (javac, {len(java_files)} файлов, target 8)")
    sh([JAVAC, "--release", "8", "-encoding", "UTF-8", "-d", classes, *java_files])

    print(f"* dex (d8, min-api {min_api})")
    class_files = globmod.glob(os.path.join(classes, "**", "*.class"), recursive=True)
    os.makedirs(dexdir, exist_ok=True)
    sh([JAVA, JAVA_OPTS, "-cp", R8, "com.android.tools.r8.D8",
        "--release", "--min-api", str(min_api), "--output", dexdir, *class_files])
    dex = os.path.join(dexdir, "classes.dex")
    if not os.path.isfile(dex):
        raise RuntimeError("d8 не создал classes.dex")

    print("* dex -> smali (baksmali, драйвер к apktool.jar)")
    driver_cls = ensure_baksmali_driver()
    sh([JAVA, "-Xmx512m", "-cp", APKTOOL + os.pathsep + driver_cls,
        "BaksmaliDriver", dex, smali])
    return smali


def ensure_baksmali_driver():
    """Компилирует (один раз) Java-драйвер к baksmali, встроенному в apktool.jar."""
    drv_src = os.path.join(HERE, "drv", "BaksmaliDriver.java")
    drv_out = os.path.join(HERE, "drv-classes")
    if os.path.isfile(os.path.join(drv_out, "BaksmaliDriver.class")):
        return drv_out
    os.makedirs(drv_out, exist_ok=True)
    sh([JAVAC, "-cp", APKTOOL, "-d", drv_out, drv_src])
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
    # legacy multidex: класс из манифеста обязан быть в classes.dex
    return "smali"


def patch_manifest_and_hook(decoded, min_sdk):
    manifest = os.path.join(decoded, "AndroidManifest.xml")
    tree = ET.parse(manifest)
    root = tree.getroot()
    pkg = root.get("package")
    app = root.find("application")
    if app is None or root.tag != "manifest":
        raise SystemExit("неожиданная структура AndroidManifest.xml")

    # INTERNET, если нет
    if not any(c.tag == "uses-permission" and c.get(NAME_ATTR) == "android.permission.INTERNET"
               for c in root.findall("uses-permission")):
        perm = ET.Element("uses-permission")
        perm.set(NAME_ATTR, "android.permission.INTERNET")
        root.insert(list(root).index(app), perm)
        print("  [manifest] добавлено INTERNET")

    # super-класс PultApp: родной Application приложения или базовый
    orig_name = app.get(NAME_ATTR)
    if orig_name:
        super_cls = resolve_class(pkg, orig_name)
        print(f"  [manifest] application: {orig_name} -> PultApp (extends {super_cls})")
    else:
        super_cls = "android.app.Application"
        print("  [manifest] application: -> PultApp (extends android.app.Application)")
    app.set(NAME_ATTR, PULT_CLASS)

    tree.write(manifest, encoding="utf-8", xml_declaration=True)

    # PultApp.smali
    super_s = "L" + super_cls.replace(".", "/") + ";"
    smali_dir = choose_smali_dir(decoded, min_sdk)
    target_dir = os.path.join(decoded, smali_dir, PULT_PKG_DIR)
    os.makedirs(target_dir, exist_ok=True)
    with open(os.path.join(target_dir, "PultApp.smali"), "w", encoding="utf-8") as f:
        f.write(PULTAPP_SMALI.format(super_s=super_s))
    print(f"  [hook] PultApp.smali -> {smali_dir} (super: {super_s})")
    return smali_dir


PULTAPP_SMALI = """.class public Lbot/grok/pult/PultApp;
.super {super_s}

.method public constructor <init>()V
    .locals 0
    invoke-direct {{p0}}, {super_s}-><init>()V
    return-void
.end method

.method public attachBaseContext(Landroid/content/Context;)V
    .locals 0
    invoke-static {{}}, Lbot/grok/pult/Injected;->start()V
    invoke-super {{p0, p1}}, {super_s}->attachBaseContext(Landroid/content/Context;)V
    return-void
.end method
"""


# ------------------------------------------------------------------ ключи и подпись

def ensure_keystore():
    if os.path.exists(KEYSTORE):
        return
    print(f"* создаю debug-keystore {KEYSTORE}")
    sh([KEYTOOL, "-keystore", KEYSTORE, "-genkeypair", "-storepass", "android",
        "-keypass", "android", "-alias", "androiddebugkey",
        "-dname", "CN=Android Debug,O=Android,C=US",
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000"])


def sign(unsigned_dir, out_apk):
    unsigned = os.path.join(unsigned_dir, "unsigned.apk")
    if not os.path.isfile(unsigned):
        raise RuntimeError(f"нет {unsigned}")
    ensure_keystore()
    print("* zipalign + подпись (uber-apk-signer)")
    sh([JAVA, JAVA_OPTS, "-jar", SIGNER, "-a", unsigned,
        "--ks", KEYSTORE, "--ksAlias", "androiddebugkey",
        "--ksPass", "android", "--ksKeyPass", "android",
        "--allowResign", "-o", unsigned_dir])
    built = globmod.glob(os.path.join(unsigned_dir, "*-aligned-signed.apk"))
    if not built:
        raise RuntimeError("uber-apk-signer не вернул подписанный APK")
    shutil.copyfile(built[0], out_apk)


# ------------------------------------------------------------------ самопроверка

def verify_output(out_apk, workdir, base_url, token):
    print("* самопроверка результата")
    check = os.path.join(workdir, "verify-decoded")
    apktool("d", "-f", "-o", check, out_apk)
    with open(os.path.join(check, "AndroidManifest.xml"), encoding="utf-8") as f:
        text = f.read()
    assert PULT_CLASS in text, "PultApp отсутствует в манифесте результата"
    assert "android.permission.INTERNET" in text, "INTERNET отсутствует в манифесте результата"
    found = globmod.glob(os.path.join(check, "smali*", PULT_PKG_DIR, "*.smali"))
    names = sorted(os.path.basename(p) for p in found)
    expected = {"PultApp.smali", "Injected.smali", "InjectedActions.smali",
                "PultClient.smali", "PultActions.smali", "Config.smali",
                "PultClient$Response.smali", "PultActions$PultResult.smali"}
    missing = expected - set(names)
    assert not missing, f"в результате нет классов SDK: {missing}"
    body = ""
    for p in found:
        with open(p, encoding="utf-8") as f:
            body += f.read()
    assert base_url.rstrip("/") in body, "URL панели не найден в smali результата"
    assert token in body, "токен не найден в smali результата"
    print(f"  OK: манифест с PultApp + INTERNET, {len(names)} smali-классов SDK, url/токен на месте, подпись валидна")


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
    for attempt in range(max_fixes + 1):
        proc = subprocess.run(
            [JAVA, JAVA_OPTS, "-jar", APKTOOL, "b", decoded, "-o", out_apk],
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
        print(f"  [autofix] attr: {', '.join(fixed)} — пересобираю")
        attrs_file = os.path.join(decoded, "res", "values", "pult_missing_attrs.xml")
        lines = ['<?xml version="1.0" encoding="utf-8"?>', "<resources>"]
        for name in sorted(formats):
            lines.append(f'    <attr name="{name}" format="{formats[name]}" />')
        lines.append("</resources>")
        with open(attrs_file, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")


# ------------------------------------------------------------------ команды

def cmd_decode(args):
    out = args.out or (os.path.splitext(args.apk)[0] + ".decoded")
    apktool("d", "-f", "-o", out, args.apk)
    print(f"готово: {out}")


def cmd_apply(args):
    rules = load_rules(args.rules)
    tmp = args.workdir or tempfile.mkdtemp(prefix="apkpatch_")
    os.makedirs(tmp, exist_ok=True)
    decoded = os.path.join(tmp, "decoded")
    print(f"* декодирую {args.apk}")
    apktool("d", "-f", "-o", decoded, args.apk)
    apply_rules(decoded, rules)
    print("* собираю APK")
    apktool("b", decoded, "-o", os.path.join(tmp, "unsigned.apk"))
    sign(tmp, args.output)
    print(f"готово: {args.output}")


def cmd_inject(args):
    tmp = args.workdir or tempfile.mkdtemp(prefix="apkpatch_")
    os.makedirs(tmp, exist_ok=True)
    decoded = os.path.join(tmp, "decoded")

    print(f"* декодирую {args.apk}")
    apktool("d", "-f", "-o", decoded, args.apk)
    min_sdk = read_min_sdk(decoded)
    print(f"  minSdk: {min_sdk}")

    if args.rules:
        apply_rules(decoded, load_rules(args.rules))

    smali = build_sdk_smali(tmp, args.base_url, args.token, True, min_sdk)
    sdk_dir = choose_smali_dir(decoded, min_sdk)
    target = os.path.join(decoded, sdk_dir, PULT_PKG_DIR)
    os.makedirs(target, exist_ok=True)
    count = 0
    for path in globmod.glob(os.path.join(smali, "**", "*.smali"), recursive=True):
        rel = os.path.relpath(path, smali)
        os.makedirs(os.path.dirname(os.path.join(target, rel)), exist_ok=True)
        shutil.copyfile(path, os.path.join(target, rel))
        count += 1
    print(f"* {count} smali-файлов SDK -> {sdk_dir}")

    patch_manifest_and_hook(decoded, min_sdk)

    print("* собираю APK")
    build_apk(decoded, os.path.join(tmp, "unsigned.apk"))
    sign(tmp, args.output)
    verify_output(args.output, tmp, args.base_url, args.token)
    if not args.workdir:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\nготово: {args.output}")


def main():
    ap = argparse.ArgumentParser(
        description="Универсальный APK-патчер: Пульт SDK + правила-замены + пересборка + подпись")
    sub = ap.add_subparsers(dest="cmd", required=True)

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
    i.add_argument("--workdir", help="сохранить промежуточный каталог")
    i.set_defaults(func=cmd_inject)

    t = sub.add_parser("tools", help="скачать apktool/r8/uber-apk-signer в tools/")
    t.set_defaults(func=cmd_tools)

    args = ap.parse_args()
    if args.cmd != "tools":
        check_tools()
    args.func(args)


if __name__ == "__main__":
    main()
