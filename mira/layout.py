"""Floor-plan layout for the Live view, editable from the dashboard.

Precedence: layout saved from the UI (/data/layout.json) > `layout:` in
config.yaml > an empty plan (the editor's "Sample plan" loads default_layout.json).

A layout is, in plan units (the plan is `size` = [width, height]):
  image   – "user" (uploaded, kept in /data) or None
  model   – 3D model (GLB) for the 3D view: "user" or None
  model_frame – [minX, minZ, width, minY] in model units: the model area the
            plan covers (plan x 0..size[0] = model X minX..minX+width)
  rooms   – {name: [x, y, w, h]} or [x, y, w, h, [[u, v], ...]] where the
            optional polygon is relative to the box (0..1); names matching a zone get live status,
            other names (Kitchen, Bathroom...) are drawn as plain labels
  udr     – [x, y]
  anchors – {mac: [x, y]}   pinned device positions (others are auto-placed)
  csi     – {name: [x, y]}  pinned sensor positions
  aps     – {radio mac: [x, y]} pinned access point / gateway positions
  radars  – {sensor name: [facing, mirror]} for radars that report positions: the
            direction the radar looks (degrees clockwise from plan up) and 1 if its
            left/right must be swapped
  meters_wide – optional, the plan's width in metres; without it the 3D model's
            size gives the scale, and without either, people can't be placed
  floors  – optional, for a home on several floors: [{"name", "y"}] from the lowest up,
            `y` the floor's height in model units (where the 3D view puts its rooms).
            All floors share the plan's coordinates; each has its own picture
            (floor 0: floorplan.<ext>, floor i: floorplan-<i>.<ext>)
  room_floors – {room name: floor index} (missing: floor 0)
  ap_floors   – {radio mac or "udr": floor index} (missing: floor 0)
  dev_floors  – {device mac or sensor name: floor index} (missing: its room's floor)
  by_hand – ["anchors:<mac>", "csi:<name>", "aps:<mac>"]: markers placed by hand in the
            editor; placing devices from the 3D model leaves them where they are
  auto_ids – the same kind of ids: markers left where MIRA places them although the 3D
            model has a position for them
  heights – {"anchors:<mac>" | "csi:<name>" | "aps:<mac>": metres above its floor}, set by
            hand: where the 3D view draws it (missing: a default height for its kind)
"""
from __future__ import annotations

import json
import logging
import math
import os
import threading

log = logging.getLogger(__name__)

HERE = os.path.dirname(__file__)
DEFAULT_LAYOUT = os.path.join(HERE, "default_layout.json")
MAX_MODEL_BYTES = 80 * 1024 * 1024
IMAGE_TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_ROOMS = 60
MAX_FLOORS = 10


def image_name(floor: int, ext: str) -> str:
    """File name of a floor's picture: floorplan.<ext> for the first floor, floorplan-<i>.<ext> above."""
    return f"floorplan.{ext}" if floor == 0 else f"floorplan-{floor}.{ext}"


def sniff_image(data: bytes) -> str | None:
    """Return the file extension for PNG / JPEG / WebP data, else None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if len(data) > 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def _num(v, lo=-1e4, hi=1e4) -> float:
    f = float(v)
    if not math.isfinite(f) or f < lo or f > hi:
        raise ValueError("number out of range")
    return round(f, 3)


def _pt(v) -> list[float]:
    if not isinstance(v, (list, tuple)) or len(v) != 2:
        raise ValueError("point must be [x, y]")
    return [_num(v[0]), _num(v[1])]


DEFAULT_SIZE = (100, 62)     # plan units when no size is saved (the browser's PLAN_SIZE too)


def _name(k) -> str:
    k = str(k).strip()
    if not k or len(k) > 60:
        raise ValueError("bad name")
    return k


def validate(raw: dict) -> dict:
    """Clean a layout sent by the browser. Raises ValueError if malformed."""
    if not isinstance(raw, dict):
        raise ValueError("layout must be an object")
    out: dict = {}
    img = raw.get("image")
    img = None if img == "default" else img            # older layouts: the bundled picture is gone
    if img not in (None, "user"):
        raise ValueError("image must be 'user' or null")
    out["image"] = img
    model = raw.get("model")
    model = None if model == "default" else model
    if model not in (None, "user"):
        raise ValueError("model must be 'user' or null")
    out["model"] = model
    if model:
        mf = raw.get("model_frame")
        if not isinstance(mf, (list, tuple)) or len(mf) != 4:
            raise ValueError("model_frame must be [minX, minZ, width, minY]")
        out["model_frame"] = [_num(mf[0], -1e7, 1e7), _num(mf[1], -1e7, 1e7), _num(mf[2], 1e-6, 1e7), _num(mf[3], -1e7, 1e7)]
    size = raw.get("size") or list(DEFAULT_SIZE)
    out["size"] = [_num(size[0], 1, 1e4), _num(size[1], 1, 1e4)]
    rooms = raw.get("rooms") or {}
    if not isinstance(rooms, dict) or len(rooms) > MAX_ROOMS:
        raise ValueError("rooms must be an object with at most %d entries" % MAX_ROOMS)
    out["rooms"] = {}
    for k, r in rooms.items():
        if not isinstance(r, (list, tuple)) or len(r) not in (4, 5):
            raise ValueError("room must be [x, y, w, h] or [x, y, w, h, polygon]")
        x, y, w, h = (_num(v) for v in r[:4])
        if w <= 0 or h <= 0:
            raise ValueError("room width/height must be positive")
        room = [x, y, w, h]
        if len(r) == 5:
            poly = r[4]
            if not isinstance(poly, (list, tuple)) or not 3 <= len(poly) <= 300:
                raise ValueError("room polygon needs 3 to 300 points")
            room.append([[_num(u, -0.05, 1.05), _num(v, -0.05, 1.05)] for u, v in (_pt(q) for q in poly)])
        out["rooms"][_name(k)] = room
    if raw.get("udr") is not None:
        out["udr"] = _pt(raw["udr"])
    for key in ("anchors", "csi", "aps"):
        d = raw.get(key) or {}
        if not isinstance(d, dict) or len(d) > 200:
            raise ValueError(f"{key} must be an object")
        out[key] = {_name(k): _pt(v) for k, v in d.items()}
    hand = raw.get("by_hand") or []
    if not isinstance(hand, list) or len(hand) > 600:
        raise ValueError("by_hand must be a list")
    if hand:
        out["by_hand"] = sorted({_name(h) for h in hand if str(h).split(":")[0] in ("anchors", "csi", "aps")})
    auto = raw.get("auto_ids") or []
    if not isinstance(auto, list) or len(auto) > 600:
        raise ValueError("auto_ids must be a list")
    if auto:
        out["auto_ids"] = sorted({_name(h) for h in auto if str(h).split(":")[0] in ("anchors", "csi", "aps")})
    heights = raw.get("heights") or {}
    if not isinstance(heights, dict) or len(heights) > 600:
        raise ValueError("heights must be an object")
    hs = {_name(k): _num(v, 0, 50) for k, v in heights.items() if str(k).split(":")[0] in ("anchors", "csi", "aps")}
    if hs:
        out["heights"] = hs
    radars = raw.get("radars") or {}
    if not isinstance(radars, dict) or len(radars) > 50:
        raise ValueError("radars must be an object")
    out["radars"] = {}
    for k, v in radars.items():
        if not isinstance(v, (list, tuple)) or len(v) != 2:
            raise ValueError("radar must be [facing, mirror]")
        out["radars"][_name(k)] = [_num(v[0], -360, 720) % 360, 1 if v[1] else 0]
    if raw.get("meters_wide") not in (None, ""):
        out["meters_wide"] = _num(raw["meters_wide"], 1, 1000)
    floors = raw.get("floors") or []
    if not isinstance(floors, list) or len(floors) > MAX_FLOORS:
        raise ValueError("floors must be a list of at most %d floors" % MAX_FLOORS)
    if len(floors) >= 2:                                 # one floor is the same as none
        out["floors"] = []
        for f in floors:
            if not isinstance(f, dict):
                raise ValueError("floor must be {name, y}")
            out["floors"].append({"name": _name(f.get("name")), "y": _num(f.get("y", 0), -1e7, 1e7)})

        def index_map(key: str, keep, zero: bool = False) -> dict:
            d = raw.get(key) or {}
            if not isinstance(d, dict) or len(d) > 200:
                raise ValueError(f"{key} must be an object")
            m = {}
            for k, v in d.items():
                i = int(v)
                if not 0 <= i < len(floors):
                    raise ValueError(f"{key}: no floor {i}")
                if keep(_name(k)) and (i or zero):
                    m[_name(k)] = i
            return m
        out["room_floors"] = index_map("room_floors", lambda k: k in out["rooms"])
        out["ap_floors"] = index_map("ap_floors", lambda k: True)
        # a device placed on a floor by hand (floor 0 kept: it may differ from its room's floor)
        out["dev_floors"] = index_map("dev_floors", lambda k: True, zero=True)
    return out


class LayoutStore:
    def __init__(self, state_dir: str, config_layout: dict | None = None):
        self.dir = state_dir
        self.path = os.path.join(state_dir, "layout.json")
        self.config_layout = config_layout or {}
        self.lock = threading.Lock()

    # ---- image ----
    def image_file(self, floor: int = 0) -> tuple[str, str] | tuple[None, None]:
        for ext, ctype in IMAGE_TYPES.items():
            p = os.path.join(self.dir, image_name(floor, ext))
            if os.path.isfile(p):
                return p, ctype
        return None, None

    def save_image(self, data: bytes, floor: int = 0) -> str:
        if len(data) > MAX_IMAGE_BYTES:
            raise ValueError("image larger than 10 MB")
        ext = sniff_image(data)
        if not ext:
            raise ValueError("image must be PNG, JPEG or WebP")
        if not 0 <= floor < MAX_FLOORS:
            raise ValueError("no such floor")
        with self.lock:
            self._remove_images(floor, floor + 1)
            tmp = os.path.join(self.dir, "floorplan.tmp")
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, os.path.join(self.dir, image_name(floor, ext)))
        return ext

    # ---- 3D model ----
    def model_file(self) -> str | None:
        p = os.path.join(self.dir, "model.glb")
        return p if os.path.isfile(p) else None

    def save_model(self, data: bytes):
        if len(data) > MAX_MODEL_BYTES:
            raise ValueError("model larger than 80 MB")
        if not data.startswith(b"glTF"):
            raise ValueError("model must be a binary glTF (.glb) file")
        with self.lock:
            tmp = os.path.join(self.dir, "model.tmp")
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, os.path.join(self.dir, "model.glb"))

    def save_model_part(self, data: bytes, offset: int, total: int) -> bool:
        """One piece of a model sent in pieces (a proxy in front of MIRA, such as Home
        Assistant's add-on proxy refuses one request above ~16 MB). Pieces come in order,
        a piece sent twice (a retry) is accepted once;
        the model is checked and put in place with the last one. True when complete."""
        if not 0 < total <= MAX_MODEL_BYTES:
            raise ValueError("model larger than 80 MB")
        part = os.path.join(self.dir, "model.part")
        with self.lock:
            have = os.path.getsize(part) if offset and os.path.exists(part) else 0
            if offset and offset + len(data) == have and have < total:
                return False                           # the same piece again (a retry after a stall): already here
            if offset != have or offset + len(data) > total:
                raise ValueError("model pieces out of order: send it again")
            if offset == 0 and not data.startswith(b"glTF"):
                raise ValueError("model must be a binary glTF (.glb) file")
            with open(part, "ab" if offset else "wb") as f:
                f.write(data)
            if offset + len(data) < total:
                return False
            os.replace(part, os.path.join(self.dir, "model.glb"))
            return True

    def _remove_model(self):
        p = os.path.join(self.dir, "model.glb")
        if os.path.exists(p):
            os.remove(p)

    def _remove_images(self, first: int = 0, last: int = MAX_FLOORS):
        """Remove the pictures of floors first..last-1."""
        for i in range(first, last):
            for ext in IMAGE_TYPES:
                p = os.path.join(self.dir, image_name(i, ext))
                if os.path.exists(p):
                    os.remove(p)

    # ---- layout ----
    def _base(self) -> dict:
        if os.path.isfile(self.path):
            try:
                with open(self.path) as f:
                    return validate(json.load(f))
            except (OSError, ValueError) as e:
                log.warning("Ignoring bad %s: %s", self.path, e)
        if self.config_layout:
            return dict(self.config_layout)
        return validate({})          # nothing drawn yet: rooms show as a grid; the editor offers the sample plan

    @staticmethod
    def default() -> dict:
        with open(DEFAULT_LAYOUT) as f:
            return validate(json.load(f))

    def current(self) -> dict:
        """Layout as sent to the browser (adds `image_url` and `source`)."""
        with self.lock:
            lay = self._base()
            src = "ui" if os.path.isfile(self.path) else ("config" if self.config_layout else "default")
        lay["source"] = src
        img = lay.get("image")
        if img == "user":
            p, _ = self.image_file()
            lay["image_url"] = f"api/floorplan?v={int(os.path.getmtime(p))}" if p else None
            for i, f in enumerate(lay.get("floors") or []):
                p = self.image_file(i)[0] if i else None
                f["image_url"] = lay["image_url"] if i == 0 else (f"api/floorplan?floor={i}&v={int(os.path.getmtime(p))}" if p else None)
        else:
            lay["image_url"] = None
        model = lay.get("model")
        if model == "user":
            p = self.model_file()
            lay["model_url"] = f"api/model?v={int(os.path.getmtime(p))}" if p else None
            if p:
                lay["model_size"] = os.path.getsize(p)      # for the progress: Home Assistant's proxy drops the length
        else:
            lay["model_url"] = None
        return lay

    def save(self, raw: dict) -> dict:
        lay = validate(raw)
        with self.lock:
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(lay, f, indent=1)
            os.replace(tmp, self.path)
            if lay.get("image") != "user":
                self._remove_images()
            else:                                    # pictures of floors the plan no longer has
                self._remove_images(max(1, len(lay.get("floors") or [])))
            if lay.get("model") != "user":
                self._remove_model()
        return self.current()

    def follow_rooms(self, renames: dict[str, str], keep_pins: set[str] | None = None) -> list[str]:
        """Rooms renamed elsewhere (Home Assistant): rename them on the saved plan, and drop
        sensor pins not in `keep_pins` (sensors now drawn on their Wi-Fi device).
        Only a plan saved from the UI is changed. Returns what changed, for the log."""
        with self.lock:
            if not os.path.isfile(self.path):
                return []
            lay = self._base()
        rooms, pins, done = dict(lay.get("rooms") or {}), dict(lay.get("csi") or {}), []
        for old, new in renames.items():
            if old in rooms and new not in rooms:
                rooms[new] = rooms.pop(old)
                done.append(f"room {old} → {new}")
        if keep_pins is not None:
            for name in [n for n in pins if n not in keep_pins]:
                del pins[name]
                done.append(f"old pin {name} removed")
        if done:
            self.save({**lay, "rooms": rooms, "csi": pins})
        return done

    def reset(self) -> dict:
        with self.lock:
            if os.path.exists(self.path):
                os.remove(self.path)
            self._remove_images()
            self._remove_model()
        return self.current()
