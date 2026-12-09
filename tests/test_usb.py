"""Unit tests for USB DCIM offload, cross-folder Saved indexing, and SHA-256 delete safety."""

from __future__ import annotations

import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import client.usb as usb
from client.downloads import index_saved_files, index_saved_files_map


class UsbOffloadTests(unittest.TestCase):
    def test_sanitize_project_name(self) -> None:
        self.assertEqual(usb.sanitize_project_name("  Trip/ChiangMai..2026  "), "Trip-ChiangMai-2026")
        self.assertEqual(usb.sanitize_project_name(".."), "")
        self.assertEqual(usb.sanitize_project_name("///"), "")
        self.assertEqual(usb.sanitize_project_name("Shoot 01"), "Shoot 01")

    def test_index_saved_files_ignores_part_and_hidden(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            (base / "OsmoNano-A17B").mkdir()
            (base / "2026-12-10").mkdir()
            (base / ".hidden").mkdir()
            (base / "OsmoNano-A17B" / "clip1.MP4").write_bytes(b"12345")
            (base / "2026-12-10" / "clip2.MP4").write_bytes(b"123456")
            (base / "2026-12-10" / "clip3.MP4.part").write_bytes(b"partial")
            (base / ".hidden" / "secret.MP4").write_bytes(b"hidden")
            (base / ".DS_Store").write_bytes(b"ds")

            saved = index_saved_files(base)
            self.assertEqual(saved, {("clip1.MP4", 5), ("clip2.MP4", 6)})
            saved_map = index_saved_files_map(base)
            self.assertEqual(saved_map[("clip1.MP4", 5)].name, "clip1.MP4")

    def test_list_dcim_collapses_burst_and_marks_saved(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vol = root / "OsmoNano"
            dcim = vol / "DCIM" / "DJI_001"
            dest = root / "Dest"
            dcim.mkdir(parents=True)
            (dest / "OsmoNano-A17B").mkdir(parents=True)

            for i in range(1, 6):
                (dcim / f"DJI_20261026223838_0027_D_00{i}.JPG").write_bytes(f"frame-{i}".encode())
            (dcim / "DJI_20261026223802_0026_D.JPG").write_bytes(b"single-photo")
            # Simulate frame 1 downloaded previously via Wi-Fi
            (dest / "OsmoNano-A17B" / "DJI_20261026223838_0027_D_001.JPG").write_bytes(b"frame-1")

            res = usb.list_dcim_files(str(vol), dest)
            self.assertTrue(res["ok"])
            self.assertEqual(len(res["files"]), 2)
            burst = next(f for f in res["files"] if f.get("burst_count") == 5)
            self.assertTrue(burst["imported"])
            self.assertEqual(len(burst["burst_files"]), 5)
            single = next(f for f in res["files"] if f["name"] == "DJI_20261026223802_0026_D.JPG")
            self.assertFalse(single["imported"])

    def test_free_disk_bytes_walks_up_nonexistent_dirs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            free = usb.free_disk_bytes(Path(td) / "Does" / "Not" / "Exist")
            self.assertIsNotNone(free)
            self.assertGreater(free, 0)

    def test_delete_saved_files_verifies_presence_and_sha256(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vol = root / "Cam"
            dcim = vol / "DCIM" / "DJI_001"
            dest = root / "Dest"
            dcim.mkdir(parents=True)
            dest.mkdir(parents=True)

            f_saved = dcim / "DJI_001.MP4"
            f_proxy = dcim / "DJI_001.LRF"
            f_corrupt = dcim / "DJI_002.MP4"
            f_unsaved = dcim / "DJI_003.MP4"
            f_saved.write_bytes(b"10bit-hevc-ok")
            f_proxy.write_bytes(b"lrf-proxy")
            f_corrupt.write_bytes(b"same-size-aa")
            f_unsaved.write_bytes(b"not-on-mac")

            (dest / "DJI_001.MP4").write_bytes(b"10bit-hevc-ok")
            (dest / "DJI_002.MP4").write_bytes(b"same-size-bb")

            res = usb.delete_saved_files(
                str(vol),
                [str(f_saved), str(f_corrupt), str(f_unsaved), "/etc/passwd"],
                dest,
                verify=True,
            )
            self.assertFalse(res["ok"])
            self.assertEqual(res["deleted"], 1)
            self.assertEqual(res["freed_bytes"], len(b"10bit-hevc-ok") + len(b"lrf-proxy"))
            self.assertFalse(f_saved.exists())
            self.assertFalse(f_proxy.exists())
            self.assertTrue(f_corrupt.exists())
            self.assertTrue(f_unsaved.exists())

    def test_usb_importer_project_lrf_and_verify(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vol = root / "Cam"
            dcim = vol / "DCIM" / "DJI_001"
            dest = root / "Dest"
            dcim.mkdir(parents=True)
            dest.mkdir(parents=True)

            mp4 = dcim / "DJI_010.MP4"
            lrf = dcim / "DJI_010.LRF"
            mp4.write_bytes(b"original-10bit-stream")
            lrf.write_bytes(b"proxy-720p")

            orig_guard = usb.is_allowed_media_path
            usb.is_allowed_media_path = lambda p: p.resolve().is_relative_to(vol.resolve())
            try:
                imp = usb.UsbImporter(dest)
                imp.add(str(mp4), "2026-12-10", mp4.stat().st_size, True, "Trip/Phuket", True, verify=True)
                for _ in range(40):
                    snap = imp.snapshot()
                    if len(snap) == 2 and all(x["state"] == "done" for x in snap):
                        break
                    time.sleep(0.05)
                snap = imp.snapshot()
                self.assertEqual(len(snap), 2)
                self.assertTrue(all(x["state"] == "done" and x["verified"] for x in snap))
                self.assertTrue((dest / "Trip-Phuket" / "2026-12-10" / "DJI_010.MP4").is_file())
                self.assertTrue((dest / "Trip-Phuket" / "2026-12-10" / "DJI_010.LRF").is_file())
            finally:
                usb.is_allowed_media_path = orig_guard


if __name__ == "__main__":
    unittest.main()
