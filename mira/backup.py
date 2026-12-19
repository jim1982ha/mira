"""Export everything MIRA was set up with into one .zip, and bring it back.

The archive holds config.yaml (devices, rooms, sensors, phones, detection settings,
UniFi / Home Assistant / MQTT addresses), the floor plan (layout.json, an uploaded
image or 3D model), the empty-room baselines (calibration.json, baseline.json) and,
if asked, the history. Passwords and tokens are not in it: they live in the
environment (~/docker/.env), so the manifest only says which ones were set.

Import is two steps: `check()` reads an archive and says what is in it (nothing is
written), `stage()` puts its files in a folder; the engine loop then stops the
running engine, calls `install()` and starts again on the restored files, so the
old engine can't write its baselines over the imported ones.
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import sqlite3
import tempfile
import time
import zipfile

import yaml

from .layout import IMAGE_TYPES, MAX_FLOORS, MAX_IMAGE_BYTES, MAX_MODEL_BYTES, image_name, sniff_image
from .layout import validate as validate_layout
from .settings import SECRETS

FORMAT = 1
MAX_ARCHIVE_BYTES = 200 * 1024 * 1024        # what the import route accepts
MAX_UNPACKED_BYTES = 400 * 1024 * 1024       # all files together, once unpacked
STATE_FILES = ("layout.json", "calibration.json", "baseline.json", "model.glb") + tuple(
    image_name(i, e) for i in range(MAX_FLOORS) for e in IMAGE_TYPES)          # a picture per floor
ALLOWED = {"manifest.json", "config.yaml", "history.db", *STATE_FILES}
SECRET_KEY = re.compile(r"^(.*_)?(password|passwd|token|secret|api_key)$", re.I)   # key names, not words inside them


def _scrub(v):
    """config.yaml without any password / token a hand edit may have left in it."""
    if isinstance(v, dict):
        return {k: _scrub(x) for k, x in v.items() if not (isinstance(k, str) and SECRET_KEY.search(k))}
    if isinstance(v, list):
        return [_scrub(x) for x in v]
    return v


def _history_bytes(history) -> bytes | None:
    """A consistent copy of the live history database (sqlite's own backup)."""
    if history is None:
        return None
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "h.db")
        dst = sqlite3.connect(p)
        try:
            with history.lock:
                history.db.backup(dst)
        finally:
            dst.close()
        with open(p, "rb") as f:
            return f.read()


def export(config_path: str, state_dir: str, history=None, now: float | None = None) -> bytes:
    """The .zip as bytes. `history`: the History to include, or None to leave it out."""
    buf = io.BytesIO()
    files = []
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        if os.path.isfile(config_path):
            with open(config_path, encoding="utf-8") as f:
                raw = yaml.safe_load(f) or {}
            z.writestr("config.yaml", yaml.safe_dump(_scrub(raw), sort_keys=False, allow_unicode=True))
            files.append("config.yaml")
        for name in STATE_FILES:
            p = os.path.join(state_dir, name)
            if os.path.isfile(p):
                z.write(p, name, zipfile.ZIP_STORED if name.endswith(".glb") or name.startswith("floorplan") else zipfile.ZIP_DEFLATED)
                files.append(name)
        h = _history_bytes(history)
        if h:
            z.writestr("history.db", h)
            files.append("history.db")
        z.writestr("manifest.json", json.dumps({
            "app": "MIRA", "format": FORMAT, "exported_at": time.time() if now is None else now,
            "files": files, "secrets_set": {k: bool(os.environ.get(k)) for k in SECRETS},
        }, indent=1))
    return buf.getvalue()


def _read(data: bytes) -> dict[str, bytes]:
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ValueError("This is not a MIRA backup (.zip) file") from None
    with z:
        infos = z.infolist()
        bad = [i.filename for i in infos if i.filename not in ALLOWED]
        if bad:
            raise ValueError(f"Unexpected file in the backup: {bad[0]}")
        if sum(i.file_size for i in infos) > MAX_UNPACKED_BYTES:
            raise ValueError("The backup is too large once unpacked")
        return {i.filename: z.read(i) for i in infos}


def check(data: bytes) -> tuple[dict, dict[str, bytes]]:
    """(what the backup holds, for the screen; its files). ValueError with a sentence
    when it can't be imported. Writes nothing."""
    files = _read(data)
    try:
        man = json.loads(files.get("manifest.json", b"{}"))
    except ValueError:
        man = {}
    if man.get("app") != "MIRA":
        raise ValueError("This is not a MIRA backup: no MIRA manifest in it")
    if man.get("format", 0) > FORMAT:
        raise ValueError("This backup comes from a newer MIRA: update MIRA first")
    if "config.yaml" not in files:
        raise ValueError("The backup has no config.yaml")
    try:
        raw = yaml.safe_load(files["config.yaml"]) or {}
    except yaml.YAMLError as e:
        raise ValueError(f"config.yaml in the backup can't be read: {e}") from None
    if not isinstance(raw, dict):
        raise ValueError("config.yaml in the backup is not a settings file")
    from .config import load_config                     # the same reader MIRA starts with
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "config.yaml")
        with open(p, "wb") as f:
            f.write(files["config.yaml"])
        try:
            cfg = load_config(p)
        except (Exception, SystemExit) as e:
            raise ValueError(f"config.yaml in the backup is not valid: {e}") from None
    lay = None
    if "layout.json" in files:
        try:
            lay = validate_layout(json.loads(files["layout.json"]))
        except ValueError as e:
            raise ValueError(f"The floor plan in the backup is not valid: {e}") from None
    images = [n for n in files if n.startswith("floorplan")]
    if len({n.rsplit(".", 1)[0] for n in images}) < len(images):
        raise ValueError("The backup has two pictures for the same floor")
    for n in images:
        if len(files[n]) > MAX_IMAGE_BYTES or sniff_image(files[n]) != n.rsplit(".", 1)[1]:
            raise ValueError(f"{n} in the backup is not a valid image")
    if "model.glb" in files and (len(files["model.glb"]) > MAX_MODEL_BYTES or not files["model.glb"].startswith(b"glTF")):
        raise ValueError("model.glb in the backup is not a valid 3D model")
    calib = {}
    for n in ("calibration.json", "baseline.json"):
        if n in files:
            try:
                v = json.loads(files[n])
            except ValueError:
                v = None
            if not isinstance(v, dict):
                raise ValueError(f"{n} in the backup is not valid")
            if n == "calibration.json":
                calib = v
    hist = None
    if "history.db" in files:
        hist = _history_span(files["history.db"])
    zones = sorted({a.zone for a in cfg.anchors} | {n.zone for n in cfg.csi_nodes})
    summary = {
        "exported_at": man.get("exported_at"),
        "devices": len(cfg.anchors), "sensors": len(cfg.csi_nodes), "phones": len(cfg.phones), "rooms": zones,
        "home_assistant": cfg.homeassistant.url or "", "unifi": cfg.unifi.host,
        "floor_plan": ((f"own pictures, {len(images)} floors" if len(images) > 1 else "own image") if images
                       else ("rooms only" if lay else "empty")),
        "floors": len((lay or {}).get("floors") or []) or 1,
        "model": "own 3D model" if "model.glb" in files else "none",
        "plan_rooms": len((lay or {}).get("rooms") or {}),
        "calibrated_devices": len(calib),
        "history": hist,
        "secrets_needed": [k for k, v in (man.get("secrets_set") or {}).items() if v],
        "secrets_here": {k: bool(os.environ.get(k)) for k in SECRETS},
    }
    return summary, files


def _history_span(data: bytes) -> dict:
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "h.db")
        with open(p, "wb") as f:
            f.write(data)
        try:
            db = sqlite3.connect(p)
            try:
                lo, hi = db.execute("SELECT min(minute), max(minute) FROM activity").fetchone()
                n = db.execute("SELECT count(*) FROM events").fetchone()[0]
            finally:
                db.close()
        except sqlite3.DatabaseError:
            raise ValueError("history.db in the backup is not a valid history") from None
    return {"from": lo * 60 if lo else None, "to": hi * 60 if hi else None, "events": n}


def stage(files: dict[str, bytes], folder: str) -> str:
    """Write the checked files to `folder` (emptied first), ready for install()."""
    shutil.rmtree(folder, ignore_errors=True)
    os.makedirs(folder)
    for n, b in files.items():
        with open(os.path.join(folder, n), "wb") as f:
            f.write(b)
    return folder


def install(folder: str, config_path: str, state_dir: str, history=None, now: float | None = None) -> str:
    """Replace MIRA's files with the staged backup, with the engine stopped. The current
    files are first copied to <state_dir>/backup-before-import-<time>/. State files the
    backup doesn't have are removed (so the result matches it); the history is only
    replaced when the backup has one. Returns the folder holding the previous files."""
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(time.time() if now is None else now))
    keep = os.path.join(state_dir, f"backup-before-import-{stamp}")
    os.makedirs(keep, exist_ok=True)
    if os.path.isfile(config_path):
        shutil.copy2(config_path, os.path.join(keep, "config.yaml"))
    for n in STATE_FILES:
        p = os.path.join(state_dir, n)
        if os.path.isfile(p):
            shutil.copy2(p, os.path.join(keep, n))
    staged = set(os.listdir(folder))
    if history is not None and "history.db" in staged:
        dst = sqlite3.connect(os.path.join(keep, "history.db"))
        try:
            with history.lock:
                history.db.backup(dst)
        finally:
            dst.close()
    # config.yaml: written in place (a single bind-mounted file can't be replaced)
    with open(os.path.join(folder, "config.yaml"), "rb") as f:
        text = f.read()
    with open(config_path, "wb") as f:
        f.write(text)
    for n in STATE_FILES:
        p = os.path.join(state_dir, n)
        if n in staged:
            tmp = p + ".tmp"
            shutil.copyfile(os.path.join(folder, n), tmp)
            os.replace(tmp, p)
        elif os.path.isfile(p):
            os.remove(p)
    if history is not None and "history.db" in staged:
        src = sqlite3.connect(os.path.join(folder, "history.db"))
        try:
            with history.lock:
                src.backup(history.db)
        finally:
            src.close()
    shutil.rmtree(folder, ignore_errors=True)
    return keep
