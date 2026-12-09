"""Scan mounted DJI Osmo USB volumes (e.g. /Volumes/Osmo Nano) and copy media safely to the computer."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import av
from PIL import Image, ImageOps

from camlink.util import data_dir, log
from .downloads import index_saved_files, index_saved_files_map

MEDIA_EXTS = {".MP4", ".MOV", ".JPG", ".JPEG", ".DNG"}
VIDEO_EXTS = {".MP4", ".MOV"}
BURST_RE = re.compile(r"^(DJI_\d{14}_\d{4}_[A-Z])_(\d+)(\.[A-Za-z0-9]+)$", re.IGNORECASE)
THUMB_MAX_SIZE = (480, 480)
_META_LOCK = threading.Lock()
_THUMB_LOCKS: dict[str, threading.Lock] = {}
_THUMB_LOCKS_GUARD = threading.Lock()


def _usb_cache_dir() -> Path:
    return data_dir() / "usb-cache"


def _meta_cache_path() -> Path:
    return _usb_cache_dir() / "meta.json"


def _load_meta_cache() -> dict[str, dict]:
    path = _meta_cache_path()
    with contextlib.suppress(OSError, ValueError):
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    return {}


def _save_meta_cache(cache: dict[str, dict]) -> None:
    path = _meta_cache_path()
    with contextlib.suppress(OSError):
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(cache), encoding="utf-8")
        os.replace(tmp, path)


def _probe_video(fp: Path) -> dict:
    """Read codec, resolution, fps, duration, and bit depth from a video header."""
    try:
        with av.open(str(fp)) as container:
            stream = next((s for s in container.streams if s.type == "video"), None)
            if stream is None:
                return {}
            fps = round(float(stream.average_rate), 2) if stream.average_rate else None
            duration = round(container.duration / 1_000_000, 2) if container.duration else None
            fmt = stream.format
            bit_depth = max((c.bits for c in fmt.components), default=8) if fmt and fmt.components else None
            codec = (stream.codec_context.name or "").upper() or None
            res = f"{stream.width}×{stream.height}" if stream.width and stream.height else None
            return {
                "res": res,
                "fps": fps,
                "duration": duration,
                "codec": codec,
                "bit_depth": bit_depth,
            }
    except Exception:  # noqa: BLE001
        return {}


def _thumb_lock(key: str) -> threading.Lock:
    with _THUMB_LOCKS_GUARD:
        lock = _THUMB_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _THUMB_LOCKS[key] = lock
        return lock


def extract_usb_thumbnail(raw_path: str) -> bytes | None:
    """Return a cached JPEG thumbnail for an image or video inside a mounted DCIM volume."""
    fp = Path(raw_path)
    if not is_allowed_media_path(fp):
        return None
    try:
        resolved = fp.resolve()
        st = resolved.stat()
    except OSError:
        return None

    key = hashlib.sha256(f"{resolved}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:24]
    cache_file = _usb_cache_dir() / "thumbs" / f"{key}.jpg"
    if cache_file.is_file():
        with contextlib.suppress(OSError):
            return cache_file.read_bytes()

    with _thumb_lock(key):
        if cache_file.is_file():
            with contextlib.suppress(OSError):
                return cache_file.read_bytes()
        ext = resolved.suffix.upper()
        img: Image.Image | None = None
        try:
            if ext in {".JPG", ".JPEG", ".THM"}:
                with Image.open(resolved) as opened:
                    img = ImageOps.exif_transpose(opened).convert("RGB")
            elif ext in VIDEO_EXTS or ext == ".LRF":
                with av.open(str(resolved)) as container:
                    for frame in container.decode(video=0):
                        img = frame.to_image().convert("RGB")
                        break
            elif ext == ".DNG":
                with contextlib.suppress(Exception), Image.open(resolved) as opened:
                    img = ImageOps.exif_transpose(opened).convert("RGB")
        except Exception:  # noqa: BLE001
            return None
        if img is None:
            return None
        img.thumbnail(THUMB_MAX_SIZE)
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=82)
        data = buf.getvalue()
        with contextlib.suppress(OSError):
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = cache_file.with_suffix(".tmp")
            tmp.write_bytes(data)
            os.replace(tmp, cache_file)
        return data


def _is_valid_dcim_root(root: Path) -> bool:
    try:
        resolved = root.resolve()
        return resolved.is_dir() and (resolved / "DCIM").is_dir()
    except OSError:
        return False


_DCIM_ROOTS_CACHE: tuple[float, list[Path]] = (0.0, [])
_DCIM_ROOTS_LOCK = threading.Lock()


def _dcim_roots() -> list[Path]:
    """Return resolved mounted DCIM folders, cached briefly so parallel thumb requests don't re-stat volumes."""
    now = time.monotonic()
    with _DCIM_ROOTS_LOCK:
        ts, roots = _DCIM_ROOTS_CACHE
        if now - ts < 2.0:
            return roots
    found: list[Path] = []
    if sys.platform == "darwin":
        volumes_dir = Path("/Volumes")
        if volumes_dir.is_dir():
            with contextlib.suppress(OSError):
                for entry in volumes_dir.iterdir():
                    if not entry.name.startswith(".") and not entry.is_symlink() and _is_valid_dcim_root(entry):
                        found.append((entry.resolve() / "DCIM").resolve())
    else:
        found = [Path(v["dcim"]).resolve() for v in scan_volumes()]
    with _DCIM_ROOTS_LOCK:
        globals()["_DCIM_ROOTS_CACHE"] = (time.monotonic(), found)
    return found


def is_allowed_media_path(file_path: Path) -> bool:
    """Only allow reading media/proxy files inside a mounted volume's DCIM folder."""
    try:
        resolved = file_path.resolve()
        if not resolved.is_file():
            return False
        return any(resolved.is_relative_to(dcim) for dcim in _dcim_roots())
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

    with _META_LOCK:
        meta_cache = _load_meta_cache()

    entries_with_stat: list[tuple[Path, os.stat_result, str]] = []
    to_probe: list[tuple[str, Path]] = []
    for fp in media_entries:
        try:
            st = fp.stat()
        except OSError:
            continue
        mkey = f"{fp.resolve()}|{st.st_size}|{st.st_mtime_ns}"
        entries_with_stat.append((fp, st, mkey))
        if fp.suffix.upper() in VIDEO_EXTS and mkey not in meta_cache:
            to_probe.append((mkey, fp))

    if to_probe:
        with ThreadPoolExecutor(max_workers=4) as pool:
            probed = list(pool.map(lambda item: (item[0], _probe_video(item[1])), to_probe))
        with _META_LOCK:
            meta_cache = _load_meta_cache()
            for mkey, info in probed:
                meta_cache[mkey] = info
            _save_meta_cache(meta_cache)

    saved = index_saved_files(dest_base)
    raw_items: list[dict] = []
    for fp, st, mkey in entries_with_stat:
        ext = fp.suffix.upper()
        is_video = ext in VIDEO_EXTS
        dt = datetime.fromtimestamp(st.st_mtime)
        stamp = dt.strftime("%Y-%m-%d %H:%M:%S")
        day = dt.strftime("%Y-%m-%d")
        stem_upper = fp.with_suffix("").with_name(fp.stem)
        lrf = all_files.get(Path(str(stem_upper) + ".LRF"))
        thm = all_files.get(Path(str(stem_upper) + ".THM"))
        preview_path = str(lrf) if lrf else str(fp)
        thumb_path = str(thm or lrf or fp) if is_video else str(fp)
        vmeta = meta_cache.get(mkey, {}) if is_video else {}
        imported = (fp.name, st.st_size) in saved

        lrf_size = 0
        if lrf is not None:
            with contextlib.suppress(OSError):
                lrf_size = lrf.stat().st_size

        raw_items.append({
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
            "lrf_size": lrf_size,
            "imported": imported,
            "res": vmeta.get("res"),
            "fps": vmeta.get("fps"),
            "duration": vmeta.get("duration"),
            "codec": vmeta.get("codec"),
            "bit_depth": vmeta.get("bit_depth"),
            "_parent": str(fp.parent),
        })

    # Collapse multi-frame burst photos (e.g. DJI_..._0027_D_001.JPG .. _005.JPG) into one card.
    bursts: dict[tuple[str, str, str], list[tuple[int, dict]]] = {}
    items: list[dict] = []
    for item in raw_items:
        m = BURST_RE.match(item["name"]) if item["type"] == "photo" else None
        if m:
            bkey = (item.pop("_parent"), m.group(1).upper(), m.group(3).upper())
            bursts.setdefault(bkey, []).append((int(m.group(2)), item))
        else:
            item.pop("_parent", None)
            items.append(item)

    for group in bursts.values():
        group.sort(key=lambda x: x[0])
        if len(group) == 1:
            items.append(group[0][1])
            continue
        rep = dict(group[0][1])
        rep["imported"] = any(it["imported"] for _, it in group)
        rep["burst_count"] = len(group)
        rep["burst_files"] = [
            {"name": it["name"], "path": it["path"], "size": it["size"], "day": it["day"], "imported": it["imported"]}
            for _, it in group
        ]
        items.append(rep)

    items.sort(key=lambda x: (x["stamp"], x["name"]), reverse=True)
    return {"ok": True, "volume": str(root.resolve()), "destination": str(dest_base),
            "dest_free_bytes": free_disk_bytes(dest_base), "files": items}


def free_disk_bytes(path: Path) -> int | None:
    """Return available bytes on the filesystem containing `path` (walking up if not created yet)."""
    cur = path
    while not cur.exists() and cur != cur.parent:
        cur = cur.parent
    with contextlib.suppress(OSError):
        return shutil.disk_usage(cur).free
    return None


def sha256_file(fp: Path) -> str:
    h = hashlib.sha256()
    with open(fp, "rb") as fh:
        while chunk := fh.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def _invalidate_dcim_cache() -> None:
    with _DCIM_ROOTS_LOCK:
        globals()["_DCIM_ROOTS_CACHE"] = (0.0, [])


def sanitize_project_name(name: str) -> str:
    """Turn a user-entered project/shoot name into a single safe folder segment."""
    cleaned = re.sub(r'[\\/:*?"<>|\x00]+', "-", (name or "").strip())
    cleaned = cleaned.replace("..", "-").strip(" .-")
    return cleaned[:80]


def _find_sibling_proxy(src: Path, ext_upper: str) -> Path | None:
    for candidate in (src.with_suffix(ext_upper), src.with_suffix(ext_upper.lower())):
        if candidate.is_file():
            return candidate
    with contextlib.suppress(OSError):
        for entry in src.parent.iterdir():
            if entry.is_file() and entry.stem == src.stem and entry.suffix.upper() == ext_upper:
                return entry
    return None


def eject_volume(volume_path: str) -> dict:
    """Safely eject a mounted DCIM USB volume."""
    root = Path(volume_path)
    if not _is_valid_dcim_root(root):
        return {"ok": False, "error": "Selected volume is not a mounted DCIM drive"}
    resolved = root.resolve()
    if resolved in (Path("/"), Path.home()):
        return {"ok": False, "error": "Refusing to eject system directory"}
    _invalidate_dcim_cache()
    try:
        if sys.platform == "darwin":
            proc = subprocess.run(["/usr/sbin/diskutil", "eject", str(resolved)], capture_output=True, text=True, timeout=15)
        elif sys.platform.startswith("linux"):
            proc = subprocess.run(["umount", str(resolved)], capture_output=True, text=True, timeout=15)
        else:
            return {"ok": False, "error": "Eject is only supported on macOS and Linux"}
    except (OSError, subprocess.TimeoutExpired) as error:
        return {"ok": False, "error": str(error)}
    if proc.returncode != 0:
        msg = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        return {"ok": False, "error": msg}
    log(f"Ejected USB volume {resolved}")
    return {"ok": True}


def delete_saved_files(volume_path: str, paths: list[str], dest_base: Path, verify: bool = False) -> dict:
    """Delete DCIM files from the camera volume ONLY if an identical copy exists under `dest_base`."""
    root = Path(volume_path)
    if not _is_valid_dcim_root(root):
        return {"ok": False, "error": "Selected volume has no DCIM folder", "deleted": 0, "freed_bytes": 0}
    dcim = (root.resolve() / "DCIM").resolve()
    saved_map = index_saved_files_map(dest_base)
    deleted = 0
    freed = 0
    errors: list[str] = []
    for raw_p in paths:
        try:
            fp = Path(raw_p).resolve()
            if not fp.is_file() or not fp.is_relative_to(dcim):
                errors.append(f"{Path(raw_p).name}: outside DCIM")
                continue
            st = fp.stat()
            local_copy = saved_map.get((fp.name, st.st_size))
            if local_copy is None:
                errors.append(f"{fp.name}: not saved on computer yet")
                continue
            if verify and sha256_file(fp) != sha256_file(local_copy):
                errors.append(f"{fp.name}: SHA-256 checksum mismatch")
                continue
            fp.unlink()
            deleted += 1
            freed += st.st_size
            for ext in (".LRF", ".THM"):
                proxy = _find_sibling_proxy(fp, ext)
                if proxy is not None and proxy.resolve().is_relative_to(dcim):
                    with contextlib.suppress(OSError):
                        psize = proxy.stat().st_size
                        proxy.unlink()
                        freed += psize
        except OSError as error:
            errors.append(f"{Path(raw_p).name}: {error}")
    if deleted:
        log(f"Deleted {deleted} saved file(s) from {dcim} ({freed / 1e6:.1f} MB freed)")
    return {"ok": len(errors) == 0, "deleted": deleted, "freed_bytes": freed, "errors": errors,
            "error": "; ".join(errors[:3]) if errors else None}


class UsbImporter:
    """Copies selected files from mounted USB storage to local destination with progress and cancel."""

    def __init__(self, base: Path) -> None:
        self.base = base
        self.items: dict[int, dict] = {}
        self._lock = threading.Lock()
        self._queue: queue.Queue[int] = queue.Queue()
        self._next_id = 1
        threading.Thread(target=self._worker, daemon=True, name="usb-import").start()

    def _enqueue(self, src: Path, day: str, size: int, dest_folder: Path, verify: bool = False) -> dict:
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
                "verify": verify,
                "verified": False,
                "folder": str(dest_folder),
            }
            self.items[item["id"]] = item
            self._next_id += 1
        self._queue.put(item["id"])
        return item

    def add(self, src_path: str, day: str, size: int, organize_by_date: bool = True,
            project: str = "", include_lrf: bool = False, verify: bool = False) -> dict:
        src = Path(src_path)
        if not is_allowed_media_path(src):
            raise ValueError("File is outside mounted DCIM volume")
        safe_project = sanitize_project_name(project)
        root = (self.base / safe_project) if safe_project else self.base
        dest_folder = (root / day) if (organize_by_date and day) else root
        main_item = self._enqueue(src, day, size, dest_folder, verify=verify)
        if include_lrf and src.suffix.upper() in VIDEO_EXTS:
            lrf = _find_sibling_proxy(src, ".LRF")
            if lrf is not None and is_allowed_media_path(lrf):
                with contextlib.suppress(OSError):
                    self._enqueue(lrf, day, lrf.stat().st_size, dest_folder, verify=verify)
        return main_item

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
        verify = bool(item.get("verify"))
        if final.exists() and final.stat().st_size == size:
            if verify and sha256_file(src) != sha256_file(final):
                raise ValueError("Existing file SHA-256 checksum mismatch")
            item["done"], item["state"], item["verified"] = size, "done", verify
            return
        part = final.with_name(final.name + ".part")
        started = time.monotonic()
        copied = 0
        src_hash = hashlib.sha256() if verify else None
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
                if src_hash is not None:
                    src_hash.update(chunk)
                copied += len(chunk)
                item["done"] = copied
                elapsed = time.monotonic() - started
                if elapsed > 0.2:
                    item["speed"] = int(copied / elapsed)
        if src_hash is not None and sha256_file(part) != src_hash.hexdigest():
            with contextlib.suppress(OSError):
                part.unlink()
            raise ValueError("SHA-256 checksum mismatch")
        shutil.copystat(src, part)
        os.replace(part, final)
        item["state"], item["error"], item["verified"] = "done", None, verify
        log(f"USB imported {item['name']} ({size / 1e6:.1f} MB) -> {final}")
