"""Shared state for the local adb/idb/Termux CLI harnesses."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

def _png(width: int = 120, height: int = 200) -> bytes:
    import struct
    import zlib

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes([15, 110, 98]) * width for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


PNG = _png()


def state_path() -> Path:
    root = Path(os.environ.get("PULT_HARNESS_DIR", "/tmp/pult-harness"))
    root.mkdir(parents=True, exist_ok=True)
    return root / "state.json"


def load() -> dict:
    path = state_path()
    if not path.exists():
        return {"adb": {}, "ios": {}, "termux": {}}
    return json.loads(path.read_text())


def save(data: dict) -> None:
    path = state_path()
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    tmp.replace(path)


def maybe_delay(device: dict) -> None:
    delay = int(device.get("delayMs") or 0)
    if delay > 0:
        time.sleep(delay / 1000)
