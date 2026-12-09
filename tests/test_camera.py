"""Unit tests for DUML packet framing and camera status/format parsers."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from camlink import camera as cam
from camlink.duml import FLAG_REPLY, FLAG_REQUEST, FrameReader, Message


class DumlAndCameraTests(unittest.TestCase):
    def test_duml_roundtrip_with_chunked_stream_and_noise(self) -> None:
        m1 = Message(sender=0x01, receiver=0x02, seq=42, flags=FLAG_REQUEST, cmd_set=0x02, cmd_id=0x01, payload=b"\xAA\xBB")
        m2 = m1.answer(b"\x00\x01\x02")
        self.assertTrue(m1.needs_reply)
        self.assertTrue(m2.is_reply)

        raw = b"\x00\xff\x12" + m1.encode() + b"\x55\x00\x00" + m2.encode()
        reader = FrameReader()
        parsed: list[Message] = []
        for i in range(0, len(raw), 5):
            parsed.extend(reader.feed(raw[i:i + 5]))
        self.assertEqual(parsed, [m1, m2])

    def test_parse_battery(self) -> None:
        payload = bytearray(21)
        payload[1:5] = (3850).to_bytes(4, "little")
        payload[5:9] = (-420).to_bytes(4, "little", signed=True)
        payload[17:19] = (365).to_bytes(2, "little")
        payload[20] = 84
        parsed = cam.parse_battery(bytes(payload))
        self.assertEqual(parsed, {"percent": 84, "voltage": 3850, "current": -420, "temp": 36.5})
        self.assertIsNone(cam.parse_battery(b"\x00" * 10))

    def test_parse_storage(self) -> None:
        payload = bytearray(32)
        payload[6:10] = (64000).to_bytes(4, "little")
        payload[10:14] = (32000).to_bytes(4, "little")
        payload[24:28] = (48000).to_bytes(4, "little")
        payload[28:32] = (12000).to_bytes(4, "little")
        stores = cam.parse_storage(bytes(payload))
        self.assertEqual(stores, {
            "sd": {"total_mb": 64000, "free_mb": 32000},
            "internal": {"total_mb": 48000, "free_mb": 12000},
        })

    def test_labels(self) -> None:
        self.assertEqual(cam.ev_label(0), "0")
        self.assertEqual(cam.ev_label(3), "+1.0")
        self.assertEqual(cam.ev_label(-2), "−0.7")
        self.assertEqual(cam.color_label(0x3D), "D-Log M")
        self.assertEqual(cam.color_label(0x3F), "Normal 10-bit")


if __name__ == "__main__":
    unittest.main()
