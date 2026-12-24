import argparse
import hashlib
import os
import pathlib
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PATCHER_DIR = REPO_ROOT / "sdk" / "patcher"
sys.path.insert(0, str(PATCHER_DIR))

import patcher  # noqa: E402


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

        # Verify patcher.py itself defines --allow-shell with default False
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


if __name__ == "__main__":
    unittest.main()
