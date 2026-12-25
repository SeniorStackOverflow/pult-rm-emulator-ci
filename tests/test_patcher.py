import argparse
import hashlib
import os
import pathlib
import sys
import tempfile
import unittest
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
            self.assertIn("Lcom/acme/agent/Injected;->start()V", hook_text)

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


if __name__ == "__main__":
    unittest.main()
