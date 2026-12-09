"""Scan mounted DJI Osmo USB volumes (e.g. /Volumes/Osmo Nano) and copy media safely to the computer."""

from __future__ import annotations

import contextlib
import os
import queue
import shutil
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

from camlink.util import log

MEDIA_EXTS = {".MP4", ".MOV", ".JPG", ".JPEG", ".DNG"}
VIDEO_EXTS = {".MP4", ".MOV"}


def _is_valid_dcim_root(root: Path) -> bool:
    try:
        resolved = root.resolve()
        return resolved.is_dir() and (resolved / "DCIM").is_dir()
    except OSError:
        return False


def is_allowed_media_path(file_path: Path) -> bool:
    """Only allow reading media/proxy files inside a mounted volume's DCIM folder."""
    try:
        resolved = file_path.resolve()
        if not resolved.is_file():
            return False
        for vol in scan_volumes():
            dcim = Path(vol["dcim"]).resolve()
            if resolved.is_relative_to(dcim):
                return True
    except OSError:
        pass
    return False


def scan_volumes() -> list[dict]:
    """Return mounted volumes that contain a DCIM folder."""
    candidates: list[Path] = []
    if sys.platform == "darwin":
        volumes_dir = Path("/Volumes")
        if volumes_dir.is_dir():
            with contextlib.suppress(OSError):
                for entry in sorted(volumes_dir.iterdir()):
                    if entry.name.startswith(".") or entry.is_symlink():
                        continue
                    candidates.append(entry)
    elif sys.platform.startswith("linux"):
        for base in (Path("/media"), Path("/run/media"), Path("/mnt")):
            if not base.is_dir():
                continue
            with contextlib.suppress(OSError):
                for entry in sorted(base.rglob("DCIM")):
                    candidates.append(entry.parent)
    else:
        for letter in "DEFGHIJKLMNOPQRSTUVWXYZ":
            drive = Path(f"{letter}:/")
            if drive.exists():
                candidates.append(drive)

    seen: set[Path] = set()
    found: list[dict] = []
    for root in candidates:
        if not _is_valid_dcim_root(root):
            continue
        resolved = root.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        dcim = resolved / "DCIM"
        is_osmo = "osmo" in resolved.name.lower() or "dji" in resolved.name.lower()
        if not is_osmo:
            with contextlib.suppress(OSError):
                is_osmo = any("dji" in p.name.lower() for p in dcim.iterdir() if p.is_dir())
        free_mb = total_mb = None
        with contextlib.suppress(OSError):
            usage = shutil.disk_usage(resolved)
            total_mb = round(usage.total / (1024 * 1024))
            free_mb = round(usage.free / (1024 * 1024))
        found.append({
            "name": root.name,
            "path": str(resolved),
            "dcim": str(dcim),
            "is_osmo": is_osmo,
            "free_mb": free_mb,
            "total_mb": total_mb,
        })
    found.sort(key=lambda v: (not v["is_osmo"], v["name"].lower()))
    return found


def list_dcim_files(volume_path: str, dest_base: Path) -> dict:
    """List media files under <volume_path>/DCIM, pairing .LRF/.THM proxies and checking destination."""
    root = Path(volume_path)
    if not _is_valid_dcim_root(root):
        return {"ok": False, "error": "Selected volume has no DCIM folder"}
    dcim = root.resolve() / "DCIM"

    all_files: dict[Path, Path] = {}
    media_entries: list[Path] = []
    for dirpath, _dirnames, filenames in os.walk(dcim):
        dp = Path(dirpath)
        for fname in filenames:
            if fname.startswith("."):
                continue
            fp = dp / fname
            all_files[fp.with_suffix(fp.suffix.upper())] = fp
            if fp.suffix.upper() in MEDIA_EXTS:
                media_entries.append(fp)

    items: list[dict] = []
    for fp in media_entries:
        try:
            st = fp.stat()
        except OSError:
            continue
        ext = fp.suffix.upper()
        is_video = ext in VIDEO_EXTS
        dt = datetime.fromtimestamp(st.st_mtime)
        stamp = dt.strftime("%Y-%m-%d %H:%M:%S")
        day = dt.strftime("%Y-%m-%d")
        stem_upper = fp.with_suffix("").with_name(fp.stem)
        lrf = all_files.get(Path(str(stem_upper) + ".LRF"))
        thm = all_files.get(Path(str(stem_upper) + ".THM"))
        preview_path = str(lrf) if lrf else (None if is_video else str(fp))
        thumb_path = str(thm) if thm else (None if is_video else str(fp))

        imported = False
        for candidate in (dest_base / day / fp.name, dest_base / fp.name):
            with contextlib.suppress(OSError):
                if candidate.is_file() and candidate.stat().st_size == st.st_size:
                    imported = True
                    break

        items.append({
            "name": fp.name,
            "path": str(fp),
            "rel": str(fp.relative_to(dcim)),
            "ext": ext.lstrip("."),
            "type": "video" if is_video else "photo",
            "size": st.st_size,
            "stamp": stamp,
            "day": day,
            "preview_path": preview_path,
            "thumb_path": thumb_path,
            "has_lrf": lrf is not None,
            "imported": imported,
        })

    items.sort(key=lambda x: x["stamp"], reverse=True)
    return {"ok": True, "volume": str(root.resolve()), "destination": str(dest_base), "files": items}


class UsbImporter:
    """Copies selected files from mounted USB storage to local destination with progress and cancel."""

    def __init__(self, base: Path) -> None:
        self.base = base
        self.items: dict[int, dict] = {}
        self._lock = threading.Lock()
        self._queue: queue.Queue[int] = queue.Queue()
        self._next_id = 1
        threading.Thread(target=self._worker, daemon=True, name="usb-import").start()

    def add(self, src_path: str, day: str, size: int, organize_by_date: bool = True) -> dict:
        src = Path(src_path)
        if not is_allowed_media_path(src):
            raise ValueError("File is outside mounted DCIM volume")
        dest_folder = (self.base / day) if (organize_by_date and day) else self.base
        with self._lock:
            for item in self.items.values():
                if item["src"] == str(src) and item["state"] in ("queued", "copying"):
                    return item
            item = {
                "id": self._next_id,
                "src": str(src),
                "name": src.name,
                "day": day,
                "size": size,
                "done": 0,
                "speed": 0,
                "state": "queued",
                "error": None,
                "cancel": False,
                "folder": str(dest_folder),
            }
            self.items[item["id"]] = item
            self._next_id += 1
        self._queue.put(item["id"])
        return item

    def cancel(self, item_id: int) -> None:
        with self._lock:
            item = self.items.get(item_id)
            if item and item["state"] in ("queued", "copying"):
                item["cancel"] = True
                if item["state"] == "queued":
                    item["state"] = "cancelled"

    def clear_finished(self) -> None:
        with self._lock:
            for k in [k for k, v in self.items.items() if v["state"] in ("done", "cancelled", "error")]:
                del self.items[k]

    def snapshot(self) -> list[dict]:
        with self._lock:
            return [{k: v for k, v in item.items() if k != "cancel"} for item in self.items.values()]

    def _worker(self) -> None:
        while True:
            item_id = self._queue.get()
            with self._lock:
                item = self.items.get(item_id)
                if item is None or item["state"] != "queued":
                    continue
                item["state"] = "copying"
            try:
                self._copy(item)
            except Exception as error:  # noqa: BLE001
                item["state"], item["error"] = "error", str(error)
                log(f"USB import failed: {item['name']}: {error}")

    def _copy(self, item: dict) -> None:
        src = Path(item["src"])
        folder = Path(item["folder"])
        folder.mkdir(parents=True, exist_ok=True)
        final = folder / item["name"]
        size = src.stat().st_size
        item["size"] = size
        if final.exists() and final.stat().st_size == size:
            item["done"], item["state"] = size, "done"
            return
        part = final.with_name(final.name + ".part")
        started = time.monotonic()
        copied = 0
        with open(src, "rb") as fin, open(part, "wb") as fout:
            while True:
                if item["cancel"]:
                    fout.close()
                    with contextlib.suppress(OSError):
                        part.unlink()
                    item["state"] = "cancelled"
                    return
                chunk = fin.read(1 << 20)
                if not chunk:
                    break
                fout.write(chunk)
                copied += len(chunk)
                item["done"] = copied
                elapsed = time.monotonic() - started
                if elapsed > 0.2:
                    item["speed"] = int(copied / elapsed)
        shutil.copystat(src, part)
        os.replace(part, final)
        item["state"], item["error"] = "done", None
        log(f"USB imported {item['name']} ({size / 1e6:.1f} MB) -> {final}")
