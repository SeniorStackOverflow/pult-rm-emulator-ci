import argparse
import hashlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import xml.etree.ElementTree as ET
import zipfile

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PATCHER_DIR = REPO_ROOT / "sdk" / "patcher"
sys.path.insert(0, str(PATCHER_DIR))

import patcher  # noqa: E402


def _make_zip(path, entries):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_STORED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)


class PatcherSecurityTests(unittest.TestCase):
    def test_safe_subpath_accepts_valid_relative_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            expected = os.path.realpath(os.path.join(tmp, "assets", "note.txt"))
            actual = patcher._safe_subpath(tmp, "assets/note.txt")
            self.assertEqual(actual, expected)

    def test_safe_subpath_rejects_traversal_and_absolute_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            for bad in ("../escape.txt", "assets/../../escape.txt", "/etc/passwd", "", "."):
                with self.assertRaises(ValueError, msg=f"should reject {bad!r}"):
                    patcher._safe_subpath(tmp, bad)
            if os.name == "nt":
                with self.assertRaises(ValueError):
                    patcher._safe_subpath(tmp, r"C:\Windows\System32\cmd.exe")

    def test_apply_file_rules_valid_operations(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(decoded, exist_ok=True)
            src_file = os.path.join(tmp, "replacement.txt")
            with open(src_file, "w", encoding="utf-8") as f:
                f.write("replaced")

            patcher.apply_file_rules(
                decoded,
                {
                    "file_add": [{"path": "assets/hello.txt", "content": "hello"}],
                },
            )
            added = os.path.join(decoded, "assets", "hello.txt")
            self.assertTrue(os.path.isfile(added))
            with open(added, encoding="utf-8") as f:
                self.assertEqual(f.read(), "hello")

            patcher.apply_file_rules(
                decoded,
                {
                    "file_replace": [{"path": "assets/hello.txt", "with": src_file}],
                },
            )
            with open(added, encoding="utf-8") as f:
                self.assertEqual(f.read(), "replaced")

            patcher.apply_file_rules(decoded, {"file_delete": ["assets/hello.txt"]})
            self.assertFalse(os.path.exists(added))

    def test_apply_file_rules_blocks_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(decoded, exist_ok=True)
            outside = os.path.join(tmp, "secret.txt")
            with open(outside, "w", encoding="utf-8") as f:
                f.write("keep")

            with self.assertRaises(ValueError):
                patcher.apply_file_rules(decoded, {"file_delete": ["../secret.txt"]})
            with self.assertRaises(ValueError):
                patcher.apply_file_rules(
                    decoded,
                    {"file_add": [{"path": "../pwn.txt", "content": "bad"}]},
                )
            self.assertTrue(os.path.isfile(outside))

    def test_verify_tool_sha256(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample = os.path.join(tmp, "tool.jar")
            data = b"pult-sha256-test-payload"
            with open(sample, "wb") as f:
                f.write(data)
            digest = hashlib.sha256(data).hexdigest()
            old = dict(patcher.TOOL_SHA256)
            try:
                patcher.TOOL_SHA256["tool.jar"] = digest
                self.assertTrue(patcher._verify_tool("tool.jar", sample))
                patcher.TOOL_SHA256["tool.jar"] = "0" * 64
                self.assertFalse(patcher._verify_tool("tool.jar", sample))
            finally:
                patcher.TOOL_SHA256.clear()
                patcher.TOOL_SHA256.update(old)

    def test_tool_sha256_entries_present_and_valid_hex(self):
        for name in patcher.TOOL_URLS:
            self.assertIn(name, patcher.TOOL_SHA256)
            digest = patcher.TOOL_SHA256[name]
            self.assertEqual(len(digest), 64)
            int(digest, 16)

    def test_allow_shell_flag_defaults_false(self):
        ap = argparse.ArgumentParser()
        sub = ap.add_subparsers(dest="cmd", required=True)
        p = sub.add_parser("inject")
        p.add_argument("apk")
        p.add_argument("--base-url", required=True)
        p.add_argument("--token", required=True)
        p.add_argument("-o", "--output", required=True)
        p.add_argument("--allow-shell", action="store_true")

        src = (PATCHER_DIR / "patcher.py").read_text(encoding="utf-8")
        self.assertIn('"--allow-shell", action="store_true"', src)

        args_default = ap.parse_args(
            ["inject", "a.apk", "--base-url", "https://x", "--token", "t", "-o", "b.apk"]
        )
        self.assertFalse(args_default.allow_shell)
        args_enabled = ap.parse_args(
            ["inject", "a.apk", "--base-url", "https://x", "--token", "t", "-o", "b.apk", "--allow-shell"]
        )
        self.assertTrue(args_enabled.allow_shell)

    def test_config_template_and_injected_actions_guard_shell(self):
        cfg = (PATCHER_DIR / "src" / "Config.template").read_text(encoding="utf-8")
        actions = (PATCHER_DIR / "src" / "InjectedActions.java").read_text(encoding="utf-8")
        self.assertIn("ALLOW_SHELL", cfg)
        self.assertIn("%%ALLOW_SHELL%%", cfg)
        self.assertIn("if (!Config.ALLOW_SHELL)", actions)

    def test_no_hardcoded_jdk_path(self):
        src = (PATCHER_DIR / "patcher.py").read_text(encoding="utf-8")
        self.assertNotIn("/opt/data/glovo", src)

    # --- Upgraded patcher tests (pure Python, no JDK required) ---

    def test_inspect_apk_valid_synthetic(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = os.path.join(tmp, "demo.apk")
            _make_zip(
                apk,
                {
                    "AndroidManifest.xml": b"\x03\x00\x08\x00manifest",
                    "resources.arsc": b"res",
                    "classes.dex": b"dex\n035\x00sample",
                    "classes2.dex": b"dex\n035\x00more",
                    "lib/arm64-v8a/libnative.so": b"elf",
                    "lib/armeabi-v7a/libnative.so": b"elf",
                    "META-INF/CERT.RSA": b"sig",
                },
            )
            info = patcher.inspect_apk(apk)
            self.assertTrue(info["valid"])
            self.assertEqual(info["error"], "")
            self.assertEqual(info["dexCount"], 2)
            self.assertEqual(info["abis"], ["arm64-v8a", "armeabi-v7a"])
            self.assertIn("v1", info["signatureSchemes"])
            self.assertFalse(info["alreadyPatched"])
            self.assertFalse(info["isSplitOrBundle"])
            self.assertEqual(len(info["sha256"]), 64)

    def test_inspect_apk_detects_already_patched(self):
        with tempfile.TemporaryDirectory() as tmp:
            apk = os.path.join(tmp, "patched.apk")
            _make_zip(
                apk,
                {
                    "AndroidManifest.xml": b"m",
                    "resources.arsc": b"r",
                    "classes.dex": b"dex\n035\x00Ldev/pult/sdk/PultApp;\x00",
                },
            )
            info = patcher.inspect_apk(apk)
            self.assertTrue(info["valid"])
            self.assertTrue(info["alreadyPatched"])
            self.assertTrue(len(info["warnings"]) >= 1)

    def test_inspect_apk_detects_xapk_and_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            xapk = os.path.join(tmp, "bundle.xapk")
            _make_zip(
                xapk,
                {
                    "base.apk": b"PK\x03\x04",
                    "config.arm64_v8a.apk": b"PK\x03\x04",
                },
            )
            info = patcher.inspect_apk(xapk)
            self.assertFalse(info["valid"])
            self.assertTrue(info["isSplitOrBundle"])

            bad = os.path.join(tmp, "not.apk")
            with open(bad, "wb") as f:
                f.write(b"not a zip file")
            info_bad = patcher.inspect_apk(bad)
            self.assertFalse(info_bad["valid"])
            self.assertTrue(bool(info_bad["error"]))

    def test_doctor_info_structure(self):
        info = patcher.doctor_info()
        for key in ("ok", "python", "java", "javac", "keytool", "tools", "toolsReady", "sdkSourcesOk", "diskFreeMb", "missing", "warnings"):
            self.assertIn(key, info)
        self.assertTrue(info["python"]["ok"])
        self.assertTrue(info["sdkSourcesOk"])
        self.assertIsInstance(info["missing"], list)
        self.assertIsInstance(info["diskFreeMb"], int)

    def test_patch_manifest_cleartext_label_and_final_hook(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            smali_dir = os.path.join(decoded, "smali", "com", "example")
            os.makedirs(smali_dir, exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application android:name=".MyApp" android:label="Orig" />'
                    '</manifest>'
                )
            app_smali = os.path.join(smali_dir, "MyApp.smali")
            with open(app_smali, "w", encoding="utf-8") as f:
                f.write(".class public final Lcom/example/MyApp;\n.super Landroid/app/Application;\n")

            patcher.patch_manifest_and_hook(
                decoded,
                28,
                base_url="http://10.0.2.2:3000",
                cleartext=None,
                app_label="Demo Pult",
            )

            tree = ET.parse(manifest)
            root = tree.getroot()
            app = root.find("application")
            self.assertEqual(app.get(patcher.NAME_ATTR), "dev.pult.sdk.PultApp")
            self.assertEqual(app.get(patcher.CLEARTEXT_ATTR), "true")
            self.assertEqual(app.get(patcher.LABEL_ATTR), "Demo Pult")
            perms = [c.get(patcher.NAME_ATTR) for c in root.findall("uses-permission")]
            self.assertIn("android.permission.INTERNET", perms)

            new_app_smali = pathlib.Path(app_smali).read_text(encoding="utf-8")
            self.assertNotIn(" final ", new_app_smali.splitlines()[0])
            self.assertTrue(new_app_smali.startswith(".class public Lcom/example/MyApp;"))

            hook_path = os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk", "PultApp.smali")
            self.assertTrue(os.path.isfile(hook_path))
            hook_text = pathlib.Path(hook_path).read_text(encoding="utf-8")
            self.assertIn(".super Lcom/example/MyApp;", hook_text)

    def test_patch_manifest_reuses_explicit_smali_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            chosen = patcher.patch_manifest_and_hook(
                decoded,
                28,
                base_url="https://pult.example",
                smali_dir="smali_classes2",
            )
            self.assertEqual(chosen, "smali_classes2")
            self.assertTrue(
                os.path.isfile(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk", "PultApp.smali"))
            )
            self.assertFalse(os.path.exists(os.path.join(decoded, "smali_classes3")))

    def test_validate_pult_package_and_custom_hook(self):
        self.assertEqual(patcher.validate_pult_package(""), "dev.pult.sdk")
        self.assertEqual(patcher.validate_pult_package("com.acme.agent"), "com.acme.agent")
        for bad in ("nodot", "Com.Upper.Pkg", "com..bad", "../evil", "a/b.c", "com.acme agent"):
            with self.assertRaises(ValueError, msg=f"should reject {bad!r}"):
                patcher.validate_pult_package(bad)

        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "com", "acme", "agent"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(
                decoded,
                28,
                base_url="https://pult.example",
                smali_dir="smali_classes2",
                pult_pkg="com.acme.agent",
            )
            app = ET.parse(manifest).getroot().find("application")
            self.assertEqual(app.get(patcher.NAME_ATTR), "com.acme.agent.PultApp")
            hook_path = os.path.join(decoded, "smali_classes2", "com", "acme", "agent", "PultApp.smali")
            hook_text = pathlib.Path(hook_path).read_text(encoding="utf-8")
            self.assertIn(".class public Lcom/acme/agent/PultApp;", hook_text)
            super_call = "invoke-super {p0, p1}, Landroid/app/Application;->attachBaseContext(Landroid/content/Context;)V"
            start_call = "invoke-static {p0}, Lcom/acme/agent/Injected;->start(Landroid/content/Context;)V"
            self.assertIn(super_call, hook_text)
            self.assertIn(start_call, hook_text)
            self.assertLess(hook_text.index(super_call), hook_text.index(start_call))

    def test_patch_manifest_blocks_double_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(decoded, exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application android:name="dev.pult.sdk.PultApp" />'
                    '</manifest>'
                )
            with self.assertRaises(SystemExit):
                patcher.patch_manifest_and_hook(decoded, 28, base_url="https://pult.example")

    def test_patch_manifest_https_does_not_force_cleartext(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(decoded, exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(decoded, 28, base_url="https://pult.example", cleartext=None)
            app = ET.parse(manifest).getroot().find("application")
            self.assertIsNone(app.get(patcher.CLEARTEXT_ATTR))

    def test_injected_actions_new_commands_present(self):
        actions = (PATCHER_DIR / "src" / "InjectedActions.java").read_text(encoding="utf-8")
        for cmd in (
            '"ping"',
            '"list_apps"',
            '"shell"',
            '"open_url"',
            '"clipboard_get"',
            '"clipboard_set"',
            '"file_list"',
            '"file_download"',
            '"file_upload"',
            '"launch_app"',
            '"terminate_app"',
            '"screenshot"',
            '"install_app"',
            '"vibrate"',
            '"notify"',
            '"shizuku_status"',
            '"shizuku_request"',
        ):
            self.assertIn(cmd, actions)
        self.assertIn("waitFor(SHELL_TIMEOUT_SECONDS, TimeUnit.SECONDS)", actions)
        self.assertIn("destroyForcibly()", actions)

    def test_patch_manifest_adds_shizuku_provider_and_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(
                decoded, 28, base_url="https://pult.example", smali_dir="smali_classes2", enable_shizuku=True
            )
            root = ET.parse(manifest).getroot()
            perms = [c.get(patcher.NAME_ATTR) for c in root.findall("uses-permission")]
            self.assertIn("android.permission.INTERNET", perms)
            self.assertIn("android.permission.VIBRATE", perms)
            self.assertIn("moe.shizuku.manager.permission.API_V23", perms)
            providers = root.find("application").findall("provider")
            self.assertEqual(len(providers), 1)
            self.assertEqual(providers[0].get(patcher.NAME_ATTR), "dev.pult.sdk.PultShizukuProvider")
            self.assertEqual(providers[0].get("{%s}authorities" % patcher.ANDROID_NS), "com.example.shizuku")

    def test_patch_manifest_skips_duplicate_shizuku_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application>'
                    '    <provider android:name="rikka.shizuku.ShizukuProvider" android:authorities="com.example.shizuku" />'
                    '  </application>'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(
                decoded, 28, base_url="https://pult.example", smali_dir="smali_classes2", enable_shizuku=True
            )
            providers = ET.parse(manifest).getroot().find("application").findall("provider")
            self.assertEqual(len(providers), 1)

    def test_patch_manifest_no_shizuku_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(
                decoded, 28, base_url="https://pult.example", smali_dir="smali_classes2", enable_shizuku=False
            )
            root = ET.parse(manifest).getroot()
            perms = [c.get(patcher.NAME_ATTR) for c in root.findall("uses-permission")]
            self.assertNotIn("moe.shizuku.manager.permission.API_V23", perms)
            self.assertEqual(len(root.find("application").findall("provider")), 0)

    def test_pultapp_smali_calls_super_attach_base_context_before_injected_start(self):
        rendered = patcher.PULTAPP_SMALI.format(
            pkg_slash="dev/pult/sdk",
            super_s="Lcom/host/OrigApp;",
        )
        super_call = "invoke-super {p0, p1}, Lcom/host/OrigApp;->attachBaseContext(Landroid/content/Context;)V"
        start_call = "invoke-static {p0}, Ldev/pult/sdk/Injected;->start(Landroid/content/Context;)V"
        self.assertIn(super_call, rendered)
        self.assertIn(start_call, rendered)
        self.assertLess(rendered.index(super_call), rendered.index(start_call))

    def test_config_template_non_final_fields_and_foreground_placeholder(self):
        cfg = (PATCHER_DIR / "src" / "Config.template").read_text(encoding="utf-8")
        self.assertIn("%%FOREGROUND_SERVICE%%", cfg)
        self.assertIn("%%AUTO_PERMISSIONS%%", cfg)
        self.assertIn("%%ACCESSIBILITY_SERVICE%%", cfg)
        self.assertIn("%%P2P_ENABLED%%", cfg)
        self.assertIn("%%P2P_PEERS%%", cfg)
        self.assertIn("%%SDK_BUILD%%", cfg)
        for field in ("BASE_URL", "TOKEN", "ENABLED", "ALLOW_SHELL", "FOREGROUND_SERVICE", "AUTO_PERMISSIONS", "ACCESSIBILITY_SERVICE", "P2P_ENABLED", "P2P_PEERS", "SDK_BUILD"):
            self.assertIn(field, cfg)
            for line in cfg.splitlines():
                if field in line:
                    self.assertNotIn("final ", line, f"{field} must not be final so SDK cache stays valid")

    def test_patch_manifest_network_state_foreground_and_autostart(self):
        with tempfile.TemporaryDirectory() as tmp:
            decoded = os.path.join(tmp, "decoded")
            os.makedirs(os.path.join(decoded, "smali_classes2", "dev", "pult", "sdk"), exist_ok=True)
            manifest = os.path.join(decoded, "AndroidManifest.xml")
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="utf-8"?>'
                    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example">'
                    '  <application />'
                    '</manifest>'
                )
            patcher.patch_manifest_and_hook(
                decoded,
                34,
                base_url="https://pult.example",
                smali_dir="smali_classes2",
                foreground_service=True,
                autostart=True,
            )
            root = ET.parse(manifest).getroot()
            app = root.find("application")
            perms = [c.get(patcher.NAME_ATTR) for c in root.findall("uses-permission")]
            for required_perm in (
                "android.permission.INTERNET",
                "android.permission.VIBRATE",
                "android.permission.ACCESS_NETWORK_STATE",
                "android.permission.QUERY_ALL_PACKAGES",
                "android.permission.SYSTEM_ALERT_WINDOW",
                "android.permission.FOREGROUND_SERVICE",
                "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
                "android.permission.POST_NOTIFICATIONS",
                "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
                "android.permission.WAKE_LOCK",
                "android.permission.RECEIVE_BOOT_COMPLETED",
            ):
                self.assertIn(required_perm, perms)

            services = app.findall("service")
            self.assertEqual(len(services), 1)
            svc = services[0]
            self.assertEqual(svc.get(patcher.NAME_ATTR), "dev.pult.sdk.PultForegroundService")
            self.assertEqual(svc.get(f"{{{patcher.ANDROID_NS}}}exported"), "false")
            self.assertEqual(svc.get(f"{{{patcher.ANDROID_NS}}}foregroundServiceType"), "dataSync")

            receivers = app.findall("receiver")
            self.assertEqual(len(receivers), 1)
            rcv = receivers[0]
            self.assertEqual(rcv.get(patcher.NAME_ATTR), "dev.pult.sdk.PultBootReceiver")
            self.assertEqual(rcv.get(f"{{{patcher.ANDROID_NS}}}exported"), "true")
            actions = [
                a.get(patcher.NAME_ATTR)
                for a in rcv.findall("intent-filter/action")
            ]
            self.assertEqual(
                set(actions),
                {
                    "android.intent.action.BOOT_COMPLETED",
                    "android.intent.action.QUICKBOOT_POWERON",
                    "android.intent.action.MY_PACKAGE_REPLACED",
                },
            )

    def test_inspect_apk_bundle_extractable_xapk_and_apks(self):
        inner_base = io.BytesIO()
        with zipfile.ZipFile(inner_base, "w") as zf:
            zf.writestr("AndroidManifest.xml", b"manifest")
            zf.writestr("classes.dex", b"dex\n035\x00")
        inner_split = io.BytesIO()
        with zipfile.ZipFile(inner_split, "w") as zf:
            zf.writestr("AndroidManifest.xml", b"split-manifest")

        with tempfile.TemporaryDirectory() as tmp:
            xapk = os.path.join(tmp, "app.xapk")
            manifest_json = json.dumps({
                "package_name": "com.demo",
                "split_apks": [
                    {"file": "com.demo.apk", "id": "base"},
                    {"file": "config.arm64_v8a.apk", "id": "config.arm64_v8a"},
                ],
            }).encode("utf-8")
            _make_zip(
                xapk,
                {
                    "manifest.json": manifest_json,
                    "com.demo.apk": inner_base.getvalue(),
                    "config.arm64_v8a.apk": inner_split.getvalue(),
                },
            )
            info = patcher.inspect_apk(xapk)
            self.assertFalse(info["valid"])
            self.assertTrue(info["isSplitOrBundle"])
            self.assertTrue(info["bundleExtractable"])
            self.assertEqual(info["baseApkEntry"], "com.demo.apk")
            self.assertEqual(info["splitCount"], 2)

            apks = os.path.join(tmp, "app.apks")
            _make_zip(
                apks,
                {
                    "splits/base-master.apk": inner_base.getvalue(),
                    "splits/base-hdpi.apk": inner_split.getvalue(),
                },
            )
            info_apks = patcher.inspect_apk(apks)
            self.assertFalse(info_apks["valid"])
            self.assertTrue(info_apks["isSplitOrBundle"])
            self.assertTrue(info_apks["bundleExtractable"])
            self.assertEqual(info_apks["baseApkEntry"], "splits/base-master.apk")
            self.assertEqual(info_apks["splitCount"], 2)

    def test_extract_bundle_base_rejects_zip_slip(self):
        inner_base = io.BytesIO()
        with zipfile.ZipFile(inner_base, "w") as zf:
            zf.writestr("AndroidManifest.xml", b"manifest")

        with tempfile.TemporaryDirectory() as tmp:
            evil_xapk = os.path.join(tmp, "evil.xapk")
            _make_zip(
                evil_xapk,
                {
                    "base.apk": inner_base.getvalue(),
                    "../../escape.txt": b"pwned",
                },
            )
            dest = os.path.join(tmp, "out", "bundle-base.apk")
            with self.assertRaises(ValueError):
                patcher.extract_bundle_base(evil_xapk, dest)
            self.assertFalse(os.path.exists(os.path.join(tmp, "escape.txt")))

            abs_xapk = os.path.join(tmp, "abs.xapk")
            _make_zip(abs_xapk, {"/tmp/base.apk": inner_base.getvalue()})
            with self.assertRaises(ValueError):
                patcher.extract_bundle_base(abs_xapk, dest)

    def test_cmd_inject_extracts_bundle_and_repackages(self):
        inner_base = io.BytesIO()
        with zipfile.ZipFile(inner_base, "w") as zf:
            zf.writestr("AndroidManifest.xml", b"manifest")
            zf.writestr("classes.dex", b"dex\n035\x00")
        inner_split = io.BytesIO()
        with zipfile.ZipFile(inner_split, "w") as zf:
            zf.writestr("AndroidManifest.xml", b"split")

        with tempfile.TemporaryDirectory() as tmp:
            xapk = os.path.join(tmp, "app.xapk")
            _make_zip(
                xapk,
                {
                    "base.apk": inner_base.getvalue(),
                    "config.arm64_v8a.apk": inner_split.getvalue(),
                    "manifest.json": b'{"package_name":"com.demo"}',
                },
            )
            ks_file = os.path.join(tmp, "release.keystore")
            with open(ks_file, "wb") as f:
                f.write(b"fake-ks")

            def fake_apktool(*args, **_kw):
                if args[0] == "d":
                    decoded = args[args.index("-o") + 1]
                    os.makedirs(os.path.join(decoded, "smali"), exist_ok=True)
                    with open(os.path.join(decoded, "AndroidManifest.xml"), "w", encoding="utf-8") as mf:
                        mf.write(
                            '<?xml version="1.0" encoding="utf-8"?>'
                            '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.demo">'
                            '  <application />'
                            '</manifest>'
                        )

            def fake_build_sdk(workdir, *_a, **_kw):
                smali = os.path.join(workdir, "sdk-smali")
                pkg_dir = os.path.join(smali, "dev", "pult", "sdk")
                os.makedirs(pkg_dir, exist_ok=True)
                with open(os.path.join(pkg_dir, "Config.smali"), "w", encoding="utf-8") as f:
                    f.write(".class Ldev/pult/sdk/Config;\n")
                return smali

            def fake_build_apk(_decoded, out_apk, **_kw):
                _make_zip(out_apk, {"AndroidManifest.xml": b"patched-unsigned"})

            sign_calls = []

            def fake_sign(_unsigned_dir, out_apk, keystore=None, ks_alias=None, ks_pass=None, key_pass=None, input_apk=None):
                sign_calls.append((keystore, ks_alias, ks_pass, key_pass, bool(input_apk)))
                _make_zip(out_apk, {"AndroidManifest.xml": b"signed", "META-INF/CERT.RSA": b"sig"})

            def fake_merge_bundle(_bundle, out_apk_path, _tmp_dir):
                _make_zip(
                    out_apk_path,
                    {
                        "AndroidManifest.xml": b"manifest",
                        "classes.dex": b"dex\n035\x00",
                        "lib/arm64-v8a/libnative.so": b"elf",
                    },
                )
                return out_apk_path

            # 1) .xapk -> .apk output (auto-merges splits via merge_bundle_to_apk)
            out_apk = os.path.join(tmp, "patched.apk")
            args_apk = argparse.Namespace(
                apk=xapk,
                base_url="https://pult.example",
                token="tok-1",
                output=out_apk,
                rules=None,
                allow_shell=False,
                foreground=False,
                autostart=False,
                no_cache=False,
                keystore=ks_file,
                ks_alias="myalias",
                ks_pass="pass1",
                key_pass="pass2",
                cleartext=None,
                app_label=None,
                package="dev.pult.sdk",
                shizuku=True,
                skip_verify=True,
                workdir=os.path.join(tmp, "work1"),
            )
            with mock.patch.object(patcher, "merge_bundle_to_apk", side_effect=fake_merge_bundle) as mock_merge, \
                 mock.patch.object(patcher, "apktool", side_effect=fake_apktool), \
                 mock.patch.object(patcher, "build_sdk_smali", side_effect=fake_build_sdk), \
                 mock.patch.object(patcher, "build_apk", side_effect=fake_build_apk), \
                 mock.patch.object(patcher, "sign", side_effect=fake_sign):
                patcher.cmd_inject(args_apk)
            self.assertEqual(mock_merge.call_count, 1)
            self.assertTrue(os.path.isfile(out_apk))
            self.assertEqual(len(sign_calls), 1)
            self.assertEqual(sign_calls[0][:4], (ks_file, "myalias", "pass1", "pass2"))

            # 2) .xapk -> .xapk repackaged bundle with re-signed splits (no merge)
            sign_calls.clear()
            out_xapk = os.path.join(tmp, "patched.xapk")
            args_bundle = argparse.Namespace(**vars(args_apk))
            args_bundle.output = out_xapk
            args_bundle.workdir = os.path.join(tmp, "work2")
            with mock.patch.object(patcher, "merge_bundle_to_apk", side_effect=fake_merge_bundle) as mock_merge, \
                 mock.patch.object(patcher, "apktool", side_effect=fake_apktool), \
                 mock.patch.object(patcher, "build_sdk_smali", side_effect=fake_build_sdk), \
                 mock.patch.object(patcher, "build_apk", side_effect=fake_build_apk), \
                 mock.patch.object(patcher, "sign", side_effect=fake_sign):
                patcher.cmd_inject(args_bundle)
            self.assertEqual(mock_merge.call_count, 0)
            self.assertTrue(os.path.isfile(out_xapk))
            self.assertEqual(len(sign_calls), 2)
            for call in sign_calls:
                self.assertEqual(call[:4], (ks_file, "myalias", "pass1", "pass2"))
            with zipfile.ZipFile(out_xapk, "r") as zf:
                self.assertEqual(set(zf.namelist()), {"base.apk", "config.arm64_v8a.apk", "manifest.json"})

    def test_sdk_cache_hit_rebuilds_only_config_smali(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk_java_dir = os.path.join(tmp, "sdk-android")
            extra_src_dir = os.path.join(tmp, "sdk-src")
            stubs_dir = os.path.join(tmp, "android-stubs")
            cache_dir = os.path.join(tmp, "sdk-cache")
            os.makedirs(os.path.join(extra_src_dir, "moe", "shizuku", "api"), exist_ok=True)
            os.makedirs(sdk_java_dir, exist_ok=True)
            os.makedirs(os.path.join(stubs_dir, "android", "app"), exist_ok=True)

            for name in ("PultClient.java", "PultActions.java"):
                with open(os.path.join(sdk_java_dir, name), "w", encoding="utf-8") as f:
                    f.write("package dev.pult.sdk;\npublic class " + name[:-5] + " {}\n")
            for name in (
                "Injected.java",
                "InjectedActions.java",
                "ShizukuBridge.java",
                "ShizukuAppBinder.java",
                "PultNetworkMonitor.java",
                "PultForegroundService.java",
                "PultBootReceiver.java",
                "PultPermissionBootstrap.java",
                "PultShizukuProvider.java",
                "PultAccessibilityService.java",
                "PultP2PNode.java",
            ):
                with open(os.path.join(extra_src_dir, name), "w", encoding="utf-8") as f:
                    f.write("package dev.pult.sdk;\npublic class " + name[:-5] + " {}\n")
            with open(os.path.join(extra_src_dir, "moe", "shizuku", "api", "BinderContainer.java"), "w", encoding="utf-8") as f:
                f.write("package moe.shizuku.api;\npublic class BinderContainer {}\n")
            with open(os.path.join(stubs_dir, "android", "app", "Service.java"), "w", encoding="utf-8") as f:
                f.write("package android.app;\npublic class Service {}\n")
            with open(os.path.join(extra_src_dir, "Config.template"), "w", encoding="utf-8") as f:
                f.write(
                    'package %%PACKAGE%%;\nclass Config {\n'
                    '  static String BASE_URL = "%%BASE_URL%%";\n'
                    '  static String TOKEN = "%%TOKEN%%";\n'
                    '  static boolean ENABLED = %%ENABLED%%;\n'
                    '  static boolean ALLOW_SHELL = %%ALLOW_SHELL%%;\n'
                    '  static boolean FOREGROUND_SERVICE = %%FOREGROUND_SERVICE%%;\n'
                    '  static boolean AUTO_PERMISSIONS = %%AUTO_PERMISSIONS%%;\n'
                    '  static boolean ACCESSIBILITY_SERVICE = %%ACCESSIBILITY_SERVICE%%;\n'
                    '  static boolean P2P_ENABLED = %%P2P_ENABLED%%;\n'
                    '  static String P2P_PEERS = "%%P2P_PEERS%%";\n'
                    '}\n'
                )

            invocations = []

            def fake_sh(cmd, **_kw):
                invocations.append(cmd)
                if "com.android.tools.r8.D8" in cmd:
                    out_dir = cmd[cmd.index("--output") + 1]
                    os.makedirs(out_dir, exist_ok=True)
                    with open(os.path.join(out_dir, "classes.dex"), "wb") as df:
                        df.write(b"dex")
                elif "BaksmaliDriver" in cmd:
                    idx = cmd.index("BaksmaliDriver")
                    dex_in = cmd[idx + 1]
                    smali_out = cmd[idx + 2]
                    pkg_smali = os.path.join(smali_out, "dev", "pult", "sdk")
                    os.makedirs(pkg_smali, exist_ok=True)
                    if "sdk-config-dex" in dex_in:
                        cfg_java = pathlib.Path(work_dirs[-1], "sdk-src", "dev", "pult", "sdk", "Config.java").read_text(encoding="utf-8")
                        with open(os.path.join(pkg_smali, "Config.smali"), "w", encoding="utf-8") as sf:
                            sf.write(cfg_java)
                    else:
                        with open(os.path.join(pkg_smali, "Injected.smali"), "w", encoding="utf-8") as sf:
                            sf.write(".class Ldev/pult/sdk/Injected;\n")
                        with open(os.path.join(pkg_smali, "Config.smali"), "w", encoding="utf-8") as sf:
                            sf.write("OLD_CONFIG\n")
                else:
                    # javac
                    out_dir = cmd[cmd.index("-d") + 1]
                    os.makedirs(os.path.join(out_dir, "dev", "pult", "sdk"), exist_ok=True)
                    for arg in cmd:
                        if arg.endswith("Config.java"):
                            with open(os.path.join(out_dir, "dev", "pult", "sdk", "Config.class"), "wb") as cf:
                                cf.write(b"cfg")
                        elif arg.endswith("Injected.java"):
                            with open(os.path.join(out_dir, "dev", "pult", "sdk", "Injected.class"), "wb") as cf:
                                cf.write(b"inj")

            work_dirs = []
            fake_java = os.path.join(tmp, "java")
            fake_javac = os.path.join(tmp, "javac")
            fake_r8 = os.path.join(tmp, "r8.jar")
            for fp in (fake_java, fake_javac, fake_r8):
                with open(fp, "wb") as f:
                    f.write(b"stub")

            with mock.patch.dict(os.environ, {"PULT_SDK_CACHE": cache_dir}), \
                 mock.patch.object(patcher, "SDK_JAVA_DIR", sdk_java_dir), \
                 mock.patch.object(patcher, "SDK_EXTRA_SRC", extra_src_dir), \
                 mock.patch.object(patcher, "ANDROID_STUBS_DIR", stubs_dir), \
                 mock.patch.object(patcher, "JAVA", fake_java), \
                 mock.patch.object(patcher, "JAVAC", fake_javac), \
                 mock.patch.object(patcher, "R8", fake_r8), \
                 mock.patch.object(patcher, "_probe_cmd_version", return_value={"ok": True, "version": "javac 17"}), \
                 mock.patch.object(patcher, "ensure_baksmali_driver", return_value=tmp), \
                 mock.patch.object(patcher, "sh", side_effect=fake_sh):
                # 1. Cache miss
                w1 = os.path.join(tmp, "w1")
                work_dirs.append(w1)
                s1 = patcher.build_sdk_smali(w1, "https://one.test", "tok1", True, 28, use_cache=True)
                self.assertTrue(os.path.isfile(os.path.join(s1, "dev", "pult", "sdk", "Injected.smali")))

                # 2. Cache hit -> compiles ONLY Config.java and runs d8 ONLY on Config*.class
                invocations.clear()
                w2 = os.path.join(tmp, "w2")
                work_dirs.append(w2)
                s2 = patcher.build_sdk_smali(w2, "https://two.test", "tok2", True, 28, use_cache=True)
                javac_cmds = [c for c in invocations if c[0] == fake_javac]
                d8_cmds = [c for c in invocations if "com.android.tools.r8.D8" in c]
                self.assertEqual(len(javac_cmds), 1)
                java_inputs = [a for a in javac_cmds[0] if a.endswith(".java")]
                self.assertEqual([os.path.basename(x) for x in java_inputs], ["Config.java"])
                self.assertEqual(len(d8_cmds), 1)
                class_inputs = [a for a in d8_cmds[0] if a.endswith(".class")]
                self.assertEqual([os.path.basename(x) for x in class_inputs], ["Config.class"])
                merged_cfg = pathlib.Path(s2, "dev", "pult", "sdk", "Config.smali").read_text(encoding="utf-8")
                self.assertIn("https://two.test", merged_cfg)
                self.assertIn("tok2", merged_cfg)
                self.assertNotIn("OLD_CONFIG", merged_cfg)
                self.assertTrue(os.path.isfile(os.path.join(s2, "dev", "pult", "sdk", "Injected.smali")))

                # 3. --no-cache bypasses cache
                invocations.clear()
                w3 = os.path.join(tmp, "w3")
                work_dirs.append(w3)
                patcher.build_sdk_smali(w3, "https://three.test", "tok3", True, 28, use_cache=False)
                javac_cmds_nocache = [c for c in invocations if c[0] == fake_javac]
                self.assertEqual(len(javac_cmds_nocache), 2)  # stubs + full SDK

    def test_build_sdk_smali_rejects_android_stubs_leak(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk_java_dir = os.path.join(tmp, "sdk-android")
            extra_src_dir = os.path.join(tmp, "sdk-src")
            stubs_dir = os.path.join(tmp, "android-stubs")
            os.makedirs(os.path.join(extra_src_dir, "moe", "shizuku", "api"), exist_ok=True)
            os.makedirs(sdk_java_dir, exist_ok=True)
            os.makedirs(os.path.join(stubs_dir, "android", "app"), exist_ok=True)
            for name in ("PultClient.java", "PultActions.java"):
                with open(os.path.join(sdk_java_dir, name), "w", encoding="utf-8") as f:
                    f.write("package dev.pult.sdk;\npublic class " + name[:-5] + " {}\n")
            for name in (
                "Injected.java", "InjectedActions.java", "ShizukuBridge.java", "ShizukuAppBinder.java",
                "PultNetworkMonitor.java", "PultForegroundService.java", "PultBootReceiver.java", "PultPermissionBootstrap.java", "PultShizukuProvider.java", "PultAccessibilityService.java", "PultP2PNode.java",
            ):
                with open(os.path.join(extra_src_dir, name), "w", encoding="utf-8") as f:
                    f.write("package dev.pult.sdk;\npublic class " + name[:-5] + " {}\n")
            with open(os.path.join(extra_src_dir, "moe", "shizuku", "api", "BinderContainer.java"), "w", encoding="utf-8") as f:
                f.write("package moe.shizuku.api;\npublic class BinderContainer {}\n")
            with open(os.path.join(stubs_dir, "android", "app", "Service.java"), "w", encoding="utf-8") as f:
                f.write("package android.app;\npublic class Service {}\n")
            with open(os.path.join(extra_src_dir, "Config.template"), "w", encoding="utf-8") as f:
                f.write("package %%PACKAGE%%;\nclass Config {}\n")

            def leaky_sh(cmd, **_kw):
                if "com.android.tools.r8.D8" in cmd:
                    out_dir = cmd[cmd.index("--output") + 1]
                    os.makedirs(out_dir, exist_ok=True)
                    with open(os.path.join(out_dir, "classes.dex"), "wb") as df:
                        df.write(b"dex")
                elif "BaksmaliDriver" in cmd:
                    idx = cmd.index("BaksmaliDriver")
                    smali_out = cmd[idx + 2]
                    leaked_dir = os.path.join(smali_out, "android", "app")
                    os.makedirs(leaked_dir, exist_ok=True)
                    with open(os.path.join(leaked_dir, "Service.smali"), "w", encoding="utf-8") as sf:
                        sf.write(".class Landroid/app/Service;\n")

            fake_java = os.path.join(tmp, "java")
            fake_javac = os.path.join(tmp, "javac")
            for fp in (fake_java, fake_javac):
                with open(fp, "wb") as f:
                    f.write(b"stub")

            with mock.patch.object(patcher, "SDK_JAVA_DIR", sdk_java_dir), \
                 mock.patch.object(patcher, "SDK_EXTRA_SRC", extra_src_dir), \
                 mock.patch.object(patcher, "ANDROID_STUBS_DIR", stubs_dir), \
                 mock.patch.object(patcher, "JAVA", fake_java), \
                 mock.patch.object(patcher, "JAVAC", fake_javac), \
                 mock.patch.object(patcher, "ensure_baksmali_driver", return_value=tmp), \
                 mock.patch.object(patcher, "sh", side_effect=leaky_sh):
                with self.assertRaises(RuntimeError) as ctx:
                    patcher.build_sdk_smali(os.path.join(tmp, "w"), "https://x", "t", True, 28, use_cache=False)
                self.assertIn("android-stubs", str(ctx.exception))

    def test_custom_keystore_env_vars_no_ensure_keystore_and_secret_redaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing_ks = os.path.join(tmp, "missing.keystore")
            with self.assertRaises(SystemExit):
                patcher.resolve_keystore_config(keystore=missing_ks, ks_alias="a", ks_pass="p")

            ks = os.path.join(tmp, "custom.keystore")
            with open(ks, "wb") as f:
                f.write(b"ks-bytes")

            with mock.patch.dict(os.environ, {"PULT_KS_PASS": "EnvStoreSecret!", "PULT_KEY_PASS": "EnvKeySecret!"}):
                cfg = patcher.resolve_keystore_config(keystore=ks, ks_alias="release")
                self.assertTrue(cfg["custom"])
                self.assertEqual(cfg["ks_pass"], "EnvStoreSecret!")
                self.assertEqual(cfg["key_pass"], "EnvKeySecret!")

                unsigned_dir = os.path.join(tmp, "unsigned")
                os.makedirs(unsigned_dir, exist_ok=True)
                with open(os.path.join(unsigned_dir, "unsigned.apk"), "wb") as f:
                    f.write(b"apk")

                fake_java = os.path.join(tmp, "java")
                with open(fake_java, "wb") as f:
                    f.write(b"java")

                def failing_run(cmd, **_kw):
                    raise subprocess.CalledProcessError(
                        2,
                        cmd,
                        output="signing failed for --ksPass EnvStoreSecret!",
                        stderr="bad --ksKeyPass EnvKeySecret!",
                    )

                with mock.patch.object(patcher, "JAVA", fake_java), \
                     mock.patch.object(patcher, "ensure_keystore") as mock_ensure, \
                     mock.patch.object(patcher.subprocess, "run", side_effect=failing_run):
                    with self.assertRaises(RuntimeError) as ctx:
                        patcher.sign(
                            unsigned_dir,
                            os.path.join(tmp, "out.apk"),
                            keystore=ks,
                            ks_alias="release",
                        )
                    mock_ensure.assert_not_called()
                    msg = str(ctx.exception)
                    self.assertNotIn("EnvStoreSecret!", msg)
                    self.assertNotIn("EnvKeySecret!", msg)
                    self.assertIn("***", msg)

    def test_inject_cli_flags_accepted_by_parser(self):
        captured = {}

        def fake_inject(args):
            captured["args"] = args

        argv = [
            "patcher.py",
            "inject",
            "in.apk",
            "--base-url",
            "https://pult.example",
            "--token",
            "tok",
            "-o",
            "out.apk",
            "--foreground",
            "--autostart",
            "--no-auto-permissions",
            "--no-accessibility",
            "--no-p2p",
            "--p2p-peers",
            "http://10.0.0.2:3000",
            "--no-cache",
            "--keystore",
            "my.jks",
            "--ks-alias",
            "rel",
            "--ks-pass",
            "p1",
            "--key-pass",
            "p2",
        ]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(patcher, "check_tools"), \
             mock.patch.object(patcher, "cmd_inject", side_effect=fake_inject):
            patcher.main()

        args = captured["args"]
        self.assertTrue(args.foreground)
        self.assertTrue(args.autostart)
        self.assertFalse(args.auto_permissions)
        self.assertFalse(args.accessibility)
        self.assertFalse(args.p2p)
        self.assertEqual(args.p2p_peers, "http://10.0.0.2:3000")
        self.assertTrue(args.no_cache)
        self.assertEqual(args.keystore, "my.jks")
        self.assertEqual(args.ks_alias, "rel")
        self.assertEqual(args.ks_pass, "p1")
        self.assertEqual(args.key_pass, "p2")

    def test_choose_smali_dir_respects_raw_dex_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("classes.dex", "classes2.dex", "classes3.dex"):
                pathlib.Path(tmp, name).write_bytes(b"dex\n035\x00")
            self.assertEqual(patcher.choose_smali_dir(tmp, 28), "smali_classes4")

    def test_choose_smali_dir_mixed_smali_and_raw_dex(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "smali_classes2"), exist_ok=True)
            pathlib.Path(tmp, "classes.dex").write_bytes(b"dex\n035\x00")
            pathlib.Path(tmp, "classes5.dex").write_bytes(b"dex\n035\x00")
            self.assertEqual(patcher.choose_smali_dir(tmp, 28), "smali_classes6")

    def test_fast_nosrc_inject_and_verify_real_apktool(self):
        if not (os.path.isfile(patcher.APKTOOL) and os.path.isfile(patcher.R8) and os.path.isfile(patcher.SIGNER)):
            self.skipTest("patcher tools not downloaded")
        if not (patcher.JAVA and patcher.JAVAC and patcher.KEYTOOL):
            self.skipTest("JDK tools not available")
        with tempfile.TemporaryDirectory() as tmp:
            # Build a tiny valid base APK with classes.dex (minSdk 24)
            app_dir = os.path.join(tmp, "app")
            os.makedirs(os.path.join(app_dir, "smali", "com", "demo"), exist_ok=True)
            os.makedirs(os.path.join(app_dir, "res", "values"), exist_ok=True)
            pathlib.Path(app_dir, "res", "values", "strings.xml").write_text(
                '<?xml version="1.0" encoding="utf-8"?>'
                '<resources><string name="app_name">FastDemo</string></resources>',
                encoding="utf-8",
            )
            pathlib.Path(app_dir, "AndroidManifest.xml").write_text(
                '<?xml version="1.0" encoding="utf-8"?>'
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.demo.fast">'
                '  <application android:label="@string/app_name" />'
                '</manifest>',
                encoding="utf-8",
            )
            pathlib.Path(app_dir, "apktool.yml").write_text(
                "version: 2.12.1\n"
                "apkFileName: base.apk\n"
                "usesFramework:\n"
                "  ids:\n"
                "  - 1\n"
                "sdkInfo:\n"
                "  minSdkVersion: '24'\n"
                "  targetSdkVersion: '34'\n",
                encoding="utf-8",
            )
            pathlib.Path(app_dir, "smali", "com", "demo", "Ping.smali").write_text(
                ".class public Lcom/demo/Ping;\n"
                ".super Ljava/lang/Object;\n"
                ".method public constructor <init>()V\n"
                "    .locals 0\n"
                "    invoke-direct {p0}, Ljava/lang/Object;-><init>()V\n"
                "    return-void\n"
                ".end method\n",
                encoding="utf-8",
            )
            in_apk = os.path.join(tmp, "base.apk")
            out_apk = os.path.join(tmp, "patched.apk")
            work_dir = os.path.join(tmp, "work")
            patcher.build_apk(app_dir, in_apk)
            args = mock.MagicMock(
                apk=in_apk,
                base_url="https://pult.example",
                token="tok-fast-123",
                output=out_apk,
                workdir=work_dir,
                rules=None,
                allow_shell=False,
                cleartext=None,
                app_label=None,
                skip_verify=False,
                package="dev.pult.sdk",
                shizuku=True,
                foreground=False,
                autostart=False,
                no_cache=False,
                keystore=None,
                ks_alias=None,
                ks_pass=None,
                key_pass=None,
            )
            patcher.cmd_inject(args)
            self.assertTrue(os.path.isfile(out_apk))
            with zipfile.ZipFile(out_apk, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("classes.dex", names)
                self.assertIn("classes2.dex", names)

    def test_axml_binary_patch_preserves_unknown_elements(self):
        import struct
        sys.path.insert(0, str(PATCHER_DIR))
        import axml_patch

        events = [
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="manifest",
                attrs=[axml_patch.AxmlAttr(ns=None, name="package", res_id=0, raw_value="com.example.yt", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.example.yt")],
            ),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="uses-sdk",
                attrs=[
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="minSdkVersion", res_id=axml_patch.ATTR_RES_IDS["minSdkVersion"], raw_value=None, value_type=axml_patch.TYPE_INT_DEC, value_data=29),
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="targetSdkVersion", res_id=axml_patch.ATTR_RES_IDS["targetSdkVersion"], raw_value=None, value_type=axml_patch.TYPE_INT_DEC, value_data=37),
                ],
            ),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="uses-sdk"),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="application",
                attrs=[
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="name", res_id=axml_patch.ATTR_RES_IDS["name"], raw_value="com.example.yt.OrigApp", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.example.yt.OrigApp"),
                ],
            ),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="memory-budget",
                attrs=[
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="maxMb", res_id=0x01019999, raw_value=None, value_type=axml_patch.TYPE_INT_DEC, value_data=900),
                ],
            ),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="memory-budget"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="application"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="manifest"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
        ]
        raw = axml_patch.AxmlDocument(events).serialize()
        patched, orig, pkg, min_sdk = axml_patch.patch_binary_manifest(
            raw,
            pult_pkg="dev.pult.sdk",
            base_url="http://127.0.0.1:3000",
            enable_shizuku=True,
            foreground_service=True,
            autostart=True,
        )
        self.assertEqual(orig, "com.example.yt.OrigApp")
        self.assertEqual(pkg, "com.example.yt")
        self.assertEqual(min_sdk, 29)
        info = axml_patch.inspect_binary_manifest(patched)
        self.assertEqual(info["app_name"], "dev.pult.sdk.PultApp")
        self.assertTrue(info["uses_cleartext_traffic"])
        self.assertIn("android.permission.INTERNET", info["permissions"])
        self.assertIn("android.permission.QUERY_ALL_PACKAGES", info["permissions"])
        self.assertIn("android.permission.SYSTEM_ALERT_WINDOW", info["permissions"])
        self.assertIn("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", info["permissions"])
        self.assertIn("android.permission.WAKE_LOCK", info["permissions"])
        self.assertIn("moe.shizuku.manager.permission.API_V23", info["permissions"])
        self.assertIn("dev.pult.sdk.PultForegroundService", info["services"])
        self.assertIn("dev.pult.sdk.PultBootReceiver", info["receivers"])
        # Confirm unknown <memory-budget> survived round-trip
        doc_after = axml_patch.AxmlDocument.parse(patched)
        self.assertTrue(any(ev.name == "memory-budget" for ev in doc_after.events))

    def test_strip_final_in_dex_bytes_updates_checksums(self):
        import hashlib, struct, zlib
        # Build minimal valid DEX containing class Lcom/demo/FinalApp; with ACC_FINAL (0x0010)
        desc = b"Lcom/demo/FinalApp;"
        str_data = bytes([len(desc)]) + desc + b"\x00"
        header_size = 112
        str_ids_off = header_size
        type_ids_off = str_ids_off + 4
        class_defs_off = type_ids_off + 4
        str_data_off = class_defs_off + 32
        total_len = str_data_off + len(str_data)
        buf = bytearray(total_len)
        buf[0:8] = b"dex\n035\x00"
        struct.pack_into("<I", buf, 32, total_len)
        struct.pack_into("<II", buf, 56, 1, str_ids_off)
        struct.pack_into("<II", buf, 64, 1, type_ids_off)
        struct.pack_into("<II", buf, 96, 1, class_defs_off)
        struct.pack_into("<I", buf, str_ids_off, str_data_off)
        struct.pack_into("<I", buf, type_ids_off, 0)
        struct.pack_into("<II", buf, class_defs_off, 0, 0x0011)  # PUBLIC | FINAL
        buf[str_data_off:] = str_data
        buf[12:32] = hashlib.sha1(buf[32:]).digest()
        struct.pack_into("<I", buf, 8, zlib.adler32(buf[12:]) & 0xFFFFFFFF)

        out, changed = patcher.strip_final_in_dex_bytes(bytes(buf), "com.demo.FinalApp")
        self.assertTrue(changed)
        _, new_flags = struct.unpack_from("<II", out, class_defs_off)
        self.assertEqual(new_flags, 0x0001)  # FINAL cleared, PUBLIC preserved
        self.assertEqual(out[12:32], hashlib.sha1(out[32:]).digest())
        self.assertEqual(struct.unpack_from("<I", out, 8)[0], zlib.adler32(out[12:]) & 0xFFFFFFFF)
        _, changed_again = patcher.strip_final_in_dex_bytes(out, "com.demo.FinalApp")
        self.assertFalse(changed_again)

    def test_build_sdk_smali_emits_zero_d8_warnings_and_no_stderr_traces(self):
        if not os.path.isfile(patcher.R8):
            self.skipTest("r8.jar not downloaded")
        if not (patcher.JAVA and patcher.JAVAC):
            self.skipTest("JDK tools not available")
        with tempfile.TemporaryDirectory() as tmp:
            code = (
                "import sys; "
                f"sys.path.insert(0, {str(PATCHER_DIR)!r}); "
                "import patcher; "
                f"patcher.build_sdk_smali({tmp!r}, 'https://pult.example', 'tok-warn-check', True, 23, use_cache=False)"
            )
            proc = subprocess.run(
                [sys.executable, "-c", code],
                capture_output=True,
                text=True,
                timeout=120,
            )
            self.assertEqual(proc.returncode, 0, msg=f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}")
            self.assertNotIn("Warning in", proc.stderr)
            self.assertNotIn("was not found", proc.stderr)
            self.assertNotIn("  $ ", proc.stderr)
            self.assertEqual(proc.stderr.strip(), "", msg=f"unexpected stderr:\n{proc.stderr}")
            self.assertIn("  $ ", proc.stdout)
            self.assertIn("* dex (d8, min-api 23)", proc.stdout)

    def test_axml_inspect_reads_split_metadata(self):
        sys.path.insert(0, str(PATCHER_DIR))
        import axml_patch

        events = [
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="manifest",
                attrs=[
                    axml_patch.AxmlAttr(ns=None, name="package", res_id=0, raw_value="com.demo.split", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.demo.split"),
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="requiredSplitTypes", res_id=axml_patch.ATTR_RES_IDS["requiredSplitTypes"], raw_value="base__abi,base__density", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="base__abi,base__density"),
                ],
            ),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="application",
                attrs=[
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="isSplitRequired", res_id=axml_patch.ATTR_RES_IDS["isSplitRequired"], raw_value=None, value_type=axml_patch.TYPE_INT_BOOLEAN, value_data=0xFFFFFFFF),
                ],
            ),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="meta-data",
                attrs=[
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="name", res_id=axml_patch.ATTR_RES_IDS["name"], raw_value="com.android.vending.splits.required", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.android.vending.splits.required"),
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="value", res_id=0x01010024, raw_value=None, value_type=axml_patch.TYPE_INT_BOOLEAN, value_data=0xFFFFFFFF),
                ],
            ),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="meta-data"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="application"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="manifest"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
        ]
        raw = axml_patch.AxmlDocument(events).serialize()
        info = axml_patch.inspect_binary_manifest(raw)
        self.assertEqual(info["required_split_types"], ["base__abi", "base__density"])
        self.assertTrue(info["is_split_required"])

    def test_inspect_and_inject_rejects_broken_split_base_apk(self):
        sys.path.insert(0, str(PATCHER_DIR))
        import axml_patch

        events = [
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="manifest",
                attrs=[
                    axml_patch.AxmlAttr(ns=None, name="package", res_id=0, raw_value="com.whatsapp.demo", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.whatsapp.demo"),
                    axml_patch.AxmlAttr(ns=axml_patch.ANDROID_NS, name="requiredSplitTypes", res_id=axml_patch.ATTR_RES_IDS["requiredSplitTypes"], raw_value="base__abi,base__density", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="base__abi,base__density"),
                ],
            ),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_ELEMENT_TYPE, name="application", attrs=[]),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="application"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="manifest"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
        ]
        raw_manifest = axml_patch.AxmlDocument(events).serialize()
        with tempfile.TemporaryDirectory() as tmp:
            apk = os.path.join(tmp, "split-base.apk")
            _make_zip(
                apk,
                {
                    "AndroidManifest.xml": raw_manifest,
                    "resources.arsc": b"res",
                    "classes.dex": b"dex\n035\x00",
                },
            )
            insp = patcher.inspect_apk(apk)
            self.assertTrue(insp["valid"])
            self.assertEqual(insp["requiredSplitTypes"], ["base__abi", "base__density"])
            self.assertTrue(any("Split-бандла" in w for w in insp["warnings"]))

            args = argparse.Namespace(
                apk=apk,
                base_url="https://pult.example",
                token="tok-1",
                output=os.path.join(tmp, "out.apk"),
                rules=None,
                allow_shell=False,
                foreground=False,
                autostart=False,
                no_cache=False,
                keystore=None,
                ks_alias=None,
                ks_pass=None,
                key_pass=None,
                cleartext=None,
                app_label=None,
                package="dev.pult.sdk",
                shizuku=True,
                skip_verify=True,
                workdir=os.path.join(tmp, "work"),
            )
            with self.assertRaises(SystemExit) as ctx:
                patcher.cmd_inject(args)
            self.assertIn("base.apk", str(ctx.exception))
            self.assertIn("base__abi", str(ctx.exception))

    def test_merge_bundle_to_apk_rejects_zip_slip(self):
        with tempfile.TemporaryDirectory() as tmp:
            evil = os.path.join(tmp, "evil.xapk")
            _make_zip(evil, {"base.apk": b"PK\x03\x04", "../../escape.apk": b"PK\x03\x04"})
            with self.assertRaises(ValueError):
                patcher.merge_bundle_to_apk(evil, os.path.join(tmp, "out.apk"), os.path.join(tmp, "w"))
            self.assertFalse(os.path.exists(os.path.join(tmp, "escape.apk")))

    def test_axml_accessibility_config_and_manifest_service(self):
        sys.path.insert(0, str(PATCHER_DIR))
        import axml_patch

        cfg_bytes = axml_patch.build_accessibility_config_axml()
        cfg_doc = axml_patch.AxmlDocument.parse(cfg_bytes)
        root_ev = next(ev for ev in cfg_doc.events if ev.kind == axml_patch.RES_XML_START_ELEMENT_TYPE)
        self.assertEqual(root_ev.name, "accessibility-service")
        attr_names = {a.name for a in root_ev.attrs}
        for req in (
            "accessibilityEventTypes",
            "accessibilityFeedbackType",
            "accessibilityFlags",
            "canRetrieveWindowContent",
            "canPerformGestures",
            "canTakeScreenshot",
            "notificationTimeout",
        ):
            self.assertIn(req, attr_names)
        attrs_by_name = {a.name: a for a in root_ev.attrs}
        self.assertEqual(attrs_by_name["accessibilityEventTypes"].value_data, 0x20)
        self.assertEqual(attrs_by_name["notificationTimeout"].value_data, 1000)

        # Build minimal manifest and patch with enable_accessibility=True
        events = [
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
            axml_patch.AxmlEvent(
                kind=axml_patch.RES_XML_START_ELEMENT_TYPE,
                name="manifest",
                attrs=[axml_patch.AxmlAttr(ns=None, name="package", res_id=0, raw_value="com.demo.a11y", value_type=axml_patch.TYPE_STRING, value_data=0, string_value="com.demo.a11y")],
            ),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_START_ELEMENT_TYPE, name="application", attrs=[]),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="application"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_ELEMENT_TYPE, name="manifest"),
            axml_patch.AxmlEvent(kind=axml_patch.RES_XML_END_NAMESPACE_TYPE, prefix="android", uri=axml_patch.ANDROID_NS),
        ]
        raw = axml_patch.AxmlDocument(events).serialize()
        patched, _orig, _pkg, _ms = axml_patch.patch_binary_manifest(
            raw,
            pult_pkg="dev.pult.sdk",
            base_url="https://pult.example",
            enable_shizuku=True,
            foreground_service=True,
            autostart=True,
            enable_accessibility=True,
            a11y_res_id=0x7F170001,
        )
        info = axml_patch.inspect_binary_manifest(patched)
        self.assertIn("dev.pult.sdk.PultAccessibilityService", info["services"])
        self.assertIn("android.permission.MANAGE_EXTERNAL_STORAGE", info["permissions"])
        self.assertIn("android.permission.REQUEST_INSTALL_PACKAGES", info["permissions"])
        pdoc = axml_patch.AxmlDocument.parse(patched)
        md = next(
            ev for ev in pdoc.events
            if ev.kind == axml_patch.RES_XML_START_ELEMENT_TYPE
            and ev.name == "meta-data"
            and any(a.name == "name" and a.string_value == "android.accessibilityservice" for a in ev.attrs)
        )
        res_attr = next(a for a in md.attrs if a.name == "resource")
        self.assertEqual(res_attr.value_type, axml_patch.TYPE_REFERENCE)
        self.assertEqual(res_attr.value_data, 0x7F170001)
        a11y_svc = next(
            ev for ev in pdoc.events
            if ev.kind == axml_patch.RES_XML_START_ELEMENT_TYPE
            and ev.name == "service"
            and any(a.name == "name" and a.string_value == "dev.pult.sdk.PultAccessibilityService" for a in ev.attrs)
        )
        self.assertFalse(any(a.name == "label" for a in a11y_svc.attrs))


if __name__ == "__main__":
    unittest.main()
