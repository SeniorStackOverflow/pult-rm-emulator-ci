"""Unit tests for companion agents (bridge_agent.py and pult_agent.py)."""

from __future__ import annotations

import base64
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent


def _load_module(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


bridge_agent = _load_module("bridge_agent", "companion/bridge_agent.py")
pult_agent = _load_module("pult_agent", "companion/pult_agent.py")


class BridgeAgentTests(unittest.TestCase):
    def test_parse_ls_la(self):
        sample = "\n".join(
            [
                "total 16",
                "drwxrwx--x 4 root sdcard_rw 4096 2026-12-01 10:00 .",
                "drwxrwx--x 4 root sdcard_rw 4096 2026-12-01 10:00 ..",
                "drwxrwx--x 2 root sdcard_rw 4096 2026-12-01 10:05 Download",
                "-rw-rw---- 1 root sdcard_rw 1234 2026-12-01 10:06 note.txt",
                "lrwxrwxrwx 1 root root        12 2026-12-01 10:06 link -> target.txt",
            ]
        )
        entries = bridge_agent.parse_ls_la(sample)
        self.assertEqual(
            entries,
            [
                {"name": "Download", "dir": True, "size": 4096},
                {"name": "note.txt", "dir": False, "size": 1234},
                {"name": "link", "dir": False, "size": 12},
            ],
        )

    def test_parse_adb_notifications(self):
        dump = "\n".join(
            [
                "  NotificationRecord(0x123: pkg=org.telegram.messenger user=0 id=1)",
                "    extras={",
                "      android.title=String (Alice)",
                "      android.text=String (Hello world)",
                "    }",
                "  NotificationRecord(0x456: pkg=com.android.chrome user=0 id=2)",
                "    extras={",
                "      android.title=String (Download complete)",
                "      android.text=null",
                "    }",
            ]
        )
        items = bridge_agent.parse_adb_notifications(dump)
        self.assertEqual(len(items), 2)
        self.assertEqual(items[0]["packageName"], "org.telegram.messenger")
        self.assertEqual(items[0]["title"], "Alice")
        self.assertEqual(items[0]["text"], "Hello world")
        self.assertEqual(items[1]["text"], "")

    def test_parse_wm_size(self):
        self.assertEqual(bridge_agent.parse_wm_size("Physical size: 1080x2400\n"), (1080, 2400))
        self.assertEqual(
            bridge_agent.parse_wm_size("Physical size: 1080x2400\nOverride size: 720x1600\n"),
            (720, 1600),
        )
        self.assertIsNone(bridge_agent.parse_wm_size("unknown"))

    def test_exec_adb_input_and_validation(self):
        b = bridge_agent.Bridge("http://127.0.0.1:3000", "tok")
        calls = []

        def fake_run(cmd, timeout=25, binary=False, input_bytes=None):
            calls.append(cmd)
            return 0, "ok", ""

        with mock.patch.object(bridge_agent, "run", side_effect=fake_run):
            code, _, _, _ = b.exec_adb("dev1", "emu-1", "input", {"mode": "tap", "x": 120, "y": 340})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1], ["adb", "-s", "emu-1", "shell", "input", "tap", "120", "340"])

            code, _, _, _ = b.exec_adb(
                "dev1", "emu-1", "input", {"mode": "swipe", "x1": 10, "y1": 20, "x2": 300, "y2": 400, "durationMs": 250}
            )
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1], ["adb", "-s", "emu-1", "shell", "input", "swipe", "10", "20", "300", "400", "250"])

            code, _, _, _ = b.exec_adb("dev1", "emu-1", "input", {"mode": "keyevent", "key": "HOME"})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1], ["adb", "-s", "emu-1", "shell", "input", "keyevent", "KEYCODE_HOME"])

            code, _, err, _ = b.exec_adb("dev1", "emu-1", "input", {"mode": "keyevent", "key": "EVIL;rm"})
            self.assertEqual(code, 1)
            self.assertIn("неподдерживаемая", err)

            code, _, _, _ = b.exec_adb("dev1", "emu-1", "input", {"mode": "text", "text": "hi there"})
            self.assertEqual(code, 0)
            self.assertIn("hi%sthere", calls[-1][-1])

    def test_exec_adb_app_ops_and_file_list(self):
        b = bridge_agent.Bridge("http://127.0.0.1:3000", "tok")

        def fake_run(cmd, timeout=25, binary=False, input_bytes=None):
            if cmd[-2:] == ["ls", "-la"]:
                return 0, "", ""
            if "ls" in cmd:
                return 0, "drwxrwx--x 2 root root 4096 2026-12-01 10:00 DCIM\n", ""
            if "dumpsys" in cmd:
                return 0, "NotificationRecord(0x1: pkg=com.demo.app id=1)\nandroid.title=String (Hi)\n", ""
            return 0, "Success", ""

        with mock.patch.object(bridge_agent, "run", side_effect=fake_run):
            code, _, _, payload = b.exec_adb("dev1", "emu-1", "file_list", {"path": "/sdcard"})
            self.assertEqual(code, 0)
            self.assertEqual(payload["entries"], [{"name": "DCIM", "dir": True, "size": 4096}])

            code, _, _, _ = b.exec_adb("dev1", "emu-1", "clear_app_data", {"app": "com.example.app"})
            self.assertEqual(code, 0)
            code, _, _, _ = b.exec_adb("dev1", "emu-1", "clear_app_data", {"app": "bad;pkg"})
            self.assertEqual(code, 1)

            code, _, _, _ = b.exec_adb("dev1", "emu-1", "uninstall_app", {"app": "com.example.app"})
            self.assertEqual(code, 0)

            code, _, _, payload = b.exec_adb("dev1", "emu-1", "notifications_list", {})
            self.assertEqual(code, 0)
            self.assertEqual(payload["count"], 1)

    def test_exec_idb_input_and_uninstall(self):
        b = bridge_agent.Bridge("http://127.0.0.1:3000", "tok")
        calls = []

        def fake_run(cmd, timeout=25, binary=False, input_bytes=None):
            calls.append(cmd)
            return 0, "ok", ""

        with mock.patch.object(bridge_agent, "run", side_effect=fake_run):
            code, _, _, _ = b.exec_idb("ios1", "UDID-1", "input", {"mode": "tap", "x": 50, "y": 80})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1][:4], ["idb", "ui", "tap", "50"])

            code, _, _, _ = b.exec_idb("ios1", "UDID-1", "input", {"mode": "keyevent", "key": "HOME"})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1][:4], ["idb", "ui", "button", "HOME"])

            code, _, _, _ = b.exec_idb("ios1", "UDID-1", "input", {"mode": "text", "text": "hello"})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1][:4], ["idb", "ui", "text", "hello"])

            code, _, _, _ = b.exec_idb("ios1", "UDID-1", "uninstall_app", {"app": "com.example.ios"})
            self.assertEqual(code, 0)
            self.assertEqual(calls[-1][:3], ["idb", "uninstall", "com.example.ios"])


class PultAgentTests(unittest.TestCase):
    def test_parse_meminfo_and_wm_size(self):
        mem = "MemTotal:       8192000 kB\nMemFree:        1024000 kB\nMemAvailable:   4096000 kB\n"
        self.assertEqual(pult_agent.parse_meminfo(mem), (4000, 8000))
        self.assertEqual(pult_agent.parse_meminfo(""), (None, None))
        self.assertEqual(pult_agent.parse_wm_size("Physical size: 1080x2340"), (1080, 2340))

    def test_cmd_input_and_app_ops(self):
        a = pult_agent.Agent("http://127.0.0.1:3000", "tok")
        calls = []

        def fake_run(cmd, timeout=25, shell=False, input_text=None):
            calls.append((cmd, shell))
            return 0, "ok", ""

        with mock.patch.object(pult_agent, "which", side_effect=lambda name: f"/bin/{name}" if name in {"input", "pm"} else None):
            with mock.patch.object(pult_agent, "run", side_effect=fake_run):
                code, _, _, _ = a.cmd_input({"mode": "tap", "x": 100, "y": 200})
                self.assertEqual(code, 0)
                self.assertEqual(calls[-1][0], ["input", "tap", "100", "200"])

                code, _, _, _ = a.cmd_input({"mode": "keyevent", "key": "BACK"})
                self.assertEqual(code, 0)
                self.assertEqual(calls[-1][0], ["input", "keyevent", "KEYCODE_BACK"])

                code, _, _, _ = a.cmd_input({"mode": "keyevent", "key": "INVALID"})
                self.assertEqual(code, 1)

                code, _, _, _ = a.cmd_clear_app_data({"app": "com.example.demo"})
                self.assertEqual(code, 0)
                self.assertEqual(calls[-1][0], ["pm", "clear", "com.example.demo"])

                code, _, _, _ = a.cmd_uninstall_app({"app": "com.example.demo"})
                self.assertEqual(code, 0)
                self.assertEqual(calls[-1][0], ["pm", "uninstall", "com.example.demo"])

    def test_cmd_install_app_file_id(self):
        a = pult_agent.Agent("http://127.0.0.1:3000", "tok")
        fake_apk = base64.b64encode(b"PK\x03\x04demo").decode("ascii")
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(Path, "home", return_value=Path(tmp)):
                with mock.patch.object(a, "request", return_value=(200, {"contentBase64": fake_apk})):
                    with mock.patch.object(pult_agent, "which", side_effect=lambda name: "/bin/pm" if name == "pm" else None):
                        with mock.patch.object(pult_agent, "run", return_value=(0, "Success", "")) as run_mock:
                            code, out, _, _ = a.cmd_install_app({"fileId": "file_123"})
                            self.assertEqual(code, 0)
                            self.assertEqual(out, "Success")
                            self.assertEqual(run_mock.call_args[0][0][:3], ["pm", "install", "-r"])

    def test_resolve_path_blocks_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(pult_agent, "allowed_roots", return_value=[Path(tmp).resolve()]):
                with mock.patch.object(Path, "home", return_value=Path(tmp)):
                    with self.assertRaises(RuntimeError):
                        pult_agent.resolve_path("/etc/passwd")
                    self.assertEqual(pult_agent.resolve_path("notes.txt"), (Path(tmp) / "notes.txt").resolve())


if __name__ == "__main__":
    unittest.main()
