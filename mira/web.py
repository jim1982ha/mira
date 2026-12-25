"""Tiny built-in dashboard (no external dependencies)."""
from __future__ import annotations

import functools
import hashlib
import json
import logging
import os
import re
import threading
import time
from urllib.parse import parse_qs
from collections import deque
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .detector import CALIB_MAX_S
from .layout import MAX_IMAGE_BYTES, MAX_MODEL_BYTES, LayoutStore


class Shared:
    """The hand-off between the engine (main.py) and the web pages: the live snapshot,
    the engine's requests (calibrate, reload) and what the running config produced
    (source name, Home Assistant gateway, room sync result, layout). Every field is
    read and written under `lock`, through the methods below."""

    def __init__(self):
        from .roomsync import Synced
        self.lock = threading.Lock()
        self.state: dict = {}
        self.series: dict[str, deque] = {}      # mac -> (t, rssi)
        self.scores: dict[str, deque] = {}      # zone -> (t, score, wifi_score)
        self.calibrate_request: tuple[float, list[str] | None] | None = None   # (seconds, rooms or None = all)
        self.calibration_end = ""                # "keep" | "discard": end the running calibration now
        self.reload_request = False
        self.install_request: tuple[str, str, str] | None = None   # staged backup: (folder, config path, state dir)
        self.config_version = 0
        self.error = ""
        self.source = ""
        self.layout: dict = {}
        self.ha = None                           # homeassistant.HomeAssistant of the running config
        self.synced = Synced()                   # what Home Assistant said about MIRA's devices

    def set_engine(self, source: str, ha, synced) -> None:
        with self.lock:
            self.source, self.ha, self.synced = source, ha, synced

    def set_error(self, msg: str) -> None:
        with self.lock:
            self.error = msg

    def take_requests(self) -> tuple[float | None, bool]:
        """((calibration seconds, rooms or None) or None, reload?) and clear them."""
        with self.lock:
            cal, rel = self.calibrate_request, self.reload_request
            self.calibrate_request, self.reload_request = None, False
            return cal, rel

    def request(self, calibrate: float | None = None, reload: bool = False, zones: list[str] | None = None) -> int:
        with self.lock:
            if calibrate is not None:
                self.calibrate_request = (calibrate, zones or None)
            if reload:
                self.reload_request = True
            return self.config_version

    def request_calibration_end(self, how: str) -> None:
        with self.lock:
            self.calibration_end = how

    def take_calibration_end(self) -> str:
        with self.lock:
            how, self.calibration_end = self.calibration_end, ""
            return how

    def request_install(self, folder: str, config_path: str, state_dir: str) -> None:
        with self.lock:
            self.install_request = (folder, config_path, state_dir)

    def take_install(self) -> tuple[str, str, str] | None:
        with self.lock:
            r, self.install_request = self.install_request, None
            return r

    def reloaded(self, error: str = "") -> None:
        with self.lock:
            self.config_version += 1
            if error:
                self.error = error

    def set_layout(self, lay: dict) -> None:
        with self.lock:
            self.layout = lay

    def read(self, name: str):
        """One field, read under the lock (state, layout, ha, synced, error...)."""
        with self.lock:
            return getattr(self, name)

    def update(self, state: dict):
        with self.lock:
            self.state = state
            t = state["t"]
            for mac, a in state["anchors"].items():
                if a["rssi"] is not None:
                    self.series.setdefault(mac, deque(maxlen=600)).append((t, a["rssi"]))
            for z, zs in state["zones"].items():
                self.scores.setdefault(z, deque(maxlen=600)).append((t, zs["score"], zs.get("wifi_score")))

    def snapshot(self) -> dict:
        with self.lock:
            from .sources import SOURCES
            return {"state": self.state, "source": self.source, "error": self.error, "layout": self.layout,
                    "source_label": SOURCES[self.source][0] if self.source in SOURCES else self.source,
                    "config_version": self.config_version,
                    "series": {k: list(v) for k, v in self.series.items()},
                    "scores": {k: list(v) for k, v in self.scores.items()}}


STATIC = os.path.join(os.path.dirname(__file__), "static")
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".webmanifest": "application/manifest+json",
         ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml",
         ".ico": "image/x-icon", ".jpg": "image/jpeg", ".webp": "image/webp", ".glb": "model/gltf-binary",
         ".woff2": "font/woff2", ".wasm": "application/wasm"}
# the dashboard's own code and pages are checked on every load; images and vendor/ are kept a week
NO_CACHE_TYPES = (".html", ".js", ".css", ".webmanifest")


def _no_cache(rel: str) -> bool:
    return "/" not in rel and rel.endswith(NO_CACHE_TYPES)


@functools.cache
def shell_hash() -> str:
    """A hash of every dashboard file: the service worker's cache name, so phones drop their
    offline copy whenever any file changes, with no version to bump by hand."""
    h = hashlib.sha256()
    for root, dirs, files in os.walk(STATIC):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(root, name)
            if name == "sw.js" and root == STATIC:
                continue
            h.update(os.path.relpath(full, STATIC).encode() + b"\0")
            with open(full, "rb") as f:
                h.update(f.read())
    return h.hexdigest()[:12]


def static_file(path: str):
    """Resolve a URL path to a file inside STATIC (no directory traversal)."""
    rel = path.split("?", 1)[0].lstrip("/") or "index.html"
    full = os.path.realpath(os.path.join(STATIC, rel))
    if not full.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(full):
        return None, None
    return full, rel


log = logging.getLogger("mira.web")


# ---------------------------------------------------------------- routes
@dataclass
class Deps:
    """What the routes work with: the live hand-off and the pieces fixed for the process."""
    shared: Shared
    history: object
    layouts: LayoutStore
    discovery: object
    config_path: str


@dataclass
class Request:
    method: str
    path: str
    query: dict
    ctype: str = ""
    body: bytes = b""


@dataclass
class Response:
    code: int
    body: bytes
    ctype: str = "application/json"
    cache: str = "no-store"


def ok(obj) -> Response:
    return Response(200, json.dumps(obj).encode())


def fail(code: int, error: str) -> Response:
    return Response(code, json.dumps({"error": error}).encode())


ROUTES: dict[tuple[str, str], tuple] = {}     # (method, path) -> (handler, max body bytes)


def route(method: str, path: str, max_body: int = 0):
    def reg(fn):
        ROUTES[(method, path)] = (fn, max_body)
        return fn
    return reg


def _num(q: dict, k: str, default):
    try:
        return float(q[k]) if k in q else default
    except ValueError:
        return default


def _floor(q: dict) -> int:
    """The ?floor= of a floor-plan picture (0 when absent, -1 when not a number)."""
    v = q.get("floor", "0")
    return int(v) if v.isdigit() and len(v) < 3 else -1


def _need_json(req: Request):
    # not a "simple" content type, so other sites can't post here (CSRF)
    if req.ctype != "application/json":
        raise ValueError("send JSON with Content-Type: application/json")
    return json.loads(req.body.decode() or "{}")


@route("GET", "/api/state")
def _state(d: Deps, req: Request):
    return ok(d.shared.snapshot())


@route("GET", "/api/config")
def _config(d: Deps, req: Request):
    from .settings import read_settings
    try:
        rooms = list((d.shared.read("layout") or {}).get("rooms") or {})
        return ok(read_settings(d.config_path, rooms, d.shared.read("synced").devices))
    except (OSError, ValueError) as e:
        return fail(500, str(e))


@route("POST", "/api/config", max_body=256 * 1024)
def _config_post(d: Deps, req: Request):
    from .settings import apply
    try:
        apply(d.config_path, _need_json(req))
    except PermissionError as e:
        return fail(409, str(e))
    except (ValueError, TypeError, AttributeError, OSError) as e:
        return fail(400, str(e))
    v = d.shared.request(reload=True)
    return ok({"ok": True, "config_version": v + 1})


@route("GET", "/api/discover")
def _discover(d: Deps, req: Request):
    try:
        return ok(d.discovery.report())
    except Exception as e:  # noqa: BLE001
        return fail(503, str(e))


@route("GET", "/api/ha/entities")
def _ha_entities(d: Deps, req: Request):
    ha = d.shared.read("ha")
    try:
        if ha is None:
            raise LookupError("MIRA is still starting")
        return ok({"entities": ha.entities()})
    except Exception as e:  # noqa: BLE001 - not configured, HA down, bad token
        return fail(502, str(e))


@route("GET", "/api/ha/groups")
def _ha_groups(d: Deps, req: Request):
    """Read-only: every entity of each device's Home Assistant device, so the floor plan
    editor can place a device where a 3D model puts one of them."""
    from .homeassistant import device_entities_for
    from .settings import read_settings
    ha = d.shared.read("ha")
    try:
        if ha is None:
            raise LookupError("MIRA is still starting")
        s = read_settings(d.config_path, [], d.shared.read("synced").devices)
        radios = ((d.shared.read("state") or {}).get("radios")) or {}
        return ok(device_entities_for(s.get("devices") or [], s.get("sensors") or [], ha.entity_groups(), radios))
    except Exception as e:  # noqa: BLE001 - not configured, HA down, bad token
        return fail(502, str(e))


@route("GET", "/api/layout/default")
def _layout_default(d: Deps, req: Request):
    lay = LayoutStore.default()
    lay.update(image_url=None, model_url=None)
    return ok(lay)


@route("GET", "/api/model")
def _model(d: Deps, req: Request):
    p = d.layouts.model_file()
    if not p:
        return Response(404, b"no 3D model", "text/plain")
    with open(p, "rb") as f:
        return Response(200, f.read(), "model/gltf-binary", "public, max-age=31536000, immutable")


@route("POST", "/api/loadtime", max_body=1000)
def _loadtime(d: Deps, req: Request):
    """How long a browser took to show the 3D home, in the log: "it was slow" can be looked up."""
    try:
        x = _need_json(req)
        s = {k: min(max(float(x[k]), 0.0), 3600.0) for k in ("total", "wait", "download", "unpack", "draw")}
        size, parts, triangles, pictures, pixels = (
            min(max(float(x.get(k) or 0), 0.0), 1e10) for k in ("size", "parts", "triangles", "pictures", "pixels"))
        done, moved, fps, freeze = (min(max(float(x.get(k) or 0), 0.0), 3600.0) for k in ("complete", "moved", "fps", "freeze"))
        tries, batches = (int(min(max(float(x.get(k) or 0), 0.0), 10000.0)) for k in ("tries", "batches"))
        shaders, batching = (min(max(float(x.get(k) or 0), 0.0), 3600.0) for k in ("shaders", "batching"))
    except (ValueError, KeyError, TypeError, AttributeError):
        return fail(400, "give the times in seconds")
    log.info("3D home shown in %.1f s (%s) on a %s: before the model %.1f, "
             "model %s %.1f (%.1f MB), unpack %.1f, first picture %.1f%s; "
             "%d parts, %.2f million triangles, %d pictures of %.0f megapixels in all; %s%s%s",
             s["total"], f"every detail in {done:.1f}" if done else "details still coming",
             "phone or tablet" if x.get("touch") is True else "computer", s["wait"],
             "from the browser's copy" if x.get("cached") is True else "download",
             s["download"], size / 1e6, s["unpack"], s["draw"],
             f" (shaders {shaders:.1f}, then {batches} batches of parts in {batching:.1f})" if batches else "",
             parts, triangles / 1e6, pictures, pixels / 1e6,
             f"moved for {moved:.1f} s at {fps:.0f} frames a second, longest freeze {freeze:.2f} s" if moved else "not moved",
             "; the page was in the background meanwhile, which slows it" if x.get("hidden") is True else "",
             f"; the model was asked for {tries} times (was MIRA restarting?)" if tries > 1 else "")
    return ok({"ok": True})


@route("GET", "/api/floorplan")
def _floorplan(d: Deps, req: Request):
    p, ctype = d.layouts.image_file(_floor(req.query))
    if not p:
        return Response(404, b"no floor plan image", "text/plain")
    with open(p, "rb") as f:
        return Response(200, f.read(), ctype, "public, max-age=31536000, immutable")


def _layout_change(d: Deps, change) -> Response:
    try:
        out = change()
    except (ValueError, TypeError, AttributeError, OSError) as e:
        return fail(400, str(e))
    if out is None:                                   # image / model saved
        return ok({"ok": True})
    d.shared.set_layout(out)
    return ok({"ok": True, "layout": out})


@route("POST", "/api/floorplan", max_body=MAX_IMAGE_BYTES)
def _floorplan_post(d: Deps, req: Request):
    def change():
        if not req.ctype.startswith("image/"):     # image/* is not a "simple" type: other sites can't post here
            raise ValueError("send the image with an image/* Content-Type")
        d.layouts.save_image(req.body, _floor(req.query))
    return _layout_change(d, change)


@route("POST", "/api/model", max_body=MAX_MODEL_BYTES)
def _model_post(d: Deps, req: Request):
    def change():
        if req.ctype not in ("model/gltf-binary", "application/octet-stream+glb"):
            raise ValueError("send the model with Content-Type: model/gltf-binary")
        if "total" in req.query:                     # in pieces: ?offset=<bytes sent so far>&total=<size>
            off, tot = req.query.get("offset", ""), req.query["total"]
            if not (off.isdigit() and tot.isdigit()):
                raise ValueError("offset and total must be numbers")
            d.layouts.save_model_part(req.body, int(off), int(tot))
        else:
            d.layouts.save_model(req.body)
    return _layout_change(d, change)


@route("POST", "/api/layout", max_body=512 * 1024)
def _layout_post(d: Deps, req: Request):
    return _layout_change(d, lambda: d.layouts.save(_need_json(req)))


@route("POST", "/api/layout/reset")
def _layout_reset(d: Deps, req: Request):
    def change():
        _need_json(req)
        return d.layouts.reset()
    return _layout_change(d, change)


@route("POST", "/api/calibrate", max_body=2048)
def _calibrate(d: Deps, req: Request):
    """Body: seconds as plain text (the whole home), or JSON {"seconds": n, "zones": [room, ...]}
    to calibrate only those rooms."""
    raw, zones = req.body.decode(errors="replace").strip(), None
    if raw.startswith("{"):
        try:
            body = json.loads(raw)
        except ValueError:
            return fail(400, "Not valid JSON")
        raw, zones = str(body.get("seconds", "600")), body.get("zones")
        if zones is not None and (not isinstance(zones, list) or not zones or len(zones) > 50
                                  or not all(isinstance(z, str) and 0 < len(z) <= 60 for z in zones)):
            return fail(400, "zones must be a list of room names")
        known = set(d.shared.snapshot()["state"].get("zones", {}))
        if known and not set(zones or []) <= known:
            return fail(400, f"Unknown room: {', '.join(sorted(set(zones) - known))}")
    try:
        dur = max(60.0, min(CALIB_MAX_S, float(raw or "600")))
    except ValueError:
        dur = 600.0
    d.shared.request(calibrate=dur, zones=zones)
    return ok({"ok": True, "seconds": dur, "zones": zones})


@route("POST", "/api/calibrate/end", max_body=64)
def _calibrate_end(d: Deps, req: Request):
    """End the running calibration now. Body: "keep" (what it learnt so far) or "discard"."""
    how = req.body.decode(errors="replace").strip()
    if how not in ("keep", "discard"):
        return fail(400, "keep or discard")
    if not (d.shared.read("state") or {}).get("calibrating"):
        return fail(409, "No calibration is running")
    d.shared.request_calibration_end(how)
    return ok({"ok": True})


@route("GET", "/api/export")
def _export(d: Deps, req: Request):
    """Everything MIRA was set up with, as one .zip (?history=0 leaves the history out)."""
    from .backup import export
    hist = d.history if req.query.get("history", "1") != "0" else None
    return Response(200, export(d.config_path, d.layouts.dir, hist), "application/zip")


@route("POST", "/api/import", max_body=200 * 1024 * 1024)
def _import(d: Deps, req: Request):
    """A backup made by /api/export. ?apply=1 replaces MIRA's files with it (the engine
    restarts on them); without it, only says what the backup holds."""
    from .backup import check, stage
    from .settings import writable
    try:
        summary, files = check(req.body)
    except ValueError as e:
        return fail(400, str(e))
    if req.query.get("apply") != "1":
        return ok({"ok": True, "summary": summary})
    can, why = writable(d.config_path)
    if not can:
        return fail(409, why)
    folder = stage(files, os.path.join(d.layouts.dir, "import-staging"))
    d.shared.request_install(folder, d.config_path, d.layouts.dir)
    return ok({"ok": True, "summary": summary})


@route("GET", "/api/events")
def _events(d: Deps, req: Request):
    q = req.query
    return ok(d.history.events(int(_num(q, "limit", 100)), _num(q, "before", None), q.get("zone")))


@route("GET", "/api/visits")
def _visits(d: Deps, req: Request):
    """The events told as visits (one entry per stay in a room): the Events list."""
    return ok(d.history.visits(int(_num(req.query, "limit", 60)), req.query.get("zone")))


@route("GET", "/api/timeline")
def _timeline(d: Deps, req: Request):
    end = _num(req.query, "end", time.time())
    start = _num(req.query, "start", end - _num(req.query, "hours", 24) * 3600)
    state = d.shared.read("state") or {}
    return ok({"start": start, "end": end,
               **d.history.story(start, end, state.get("phones"), list(state.get("zones") or {}) or None)})


@route("GET", "/api/explain")
def _explain(d: Deps, req: Request):
    """Why a room showed its state in a past minute (replay)."""
    from .roomstate import explain_minute
    zone, t = req.query.get("zone", ""), _num(req.query, "t", None)
    if not zone or t is None:
        return fail(400, "give zone and t")
    state = d.shared.read("state") or {}
    thr, hold = float(state.get("threshold") or 0), float((state.get("detector") or {}).get("hold_s") or 0)
    rec = d.history.minute(zone, t)
    return ok({"zone": zone, "t": int(t // 60) * 60, "state": rec["state"] if rec else "nodata",
               "why": explain_minute(rec, thr, hold, any(n.get("zone") == zone for n in (state.get("csi") or {}).values()))})


@route("GET", "/api/diag")
def _diag(d: Deps, req: Request):
    """Read-only troubleshooting: each device's calibration and its recent signal windows
    (baseline.json: [t, std, mean] every 10 s, the last 12 h), to see why an empty room
    flagged. No mac: the devices and their calibration. ?mac=&from=&to=&every=: one device's
    windows, every `every` s (default 30), small enough for a proxy with a size cap.
    ?aps=1: how the access points hear each other now (UniFi neighbour scans, mesh uplinks).
    ?layout=1: the saved floor plan's device positions and floors, without the room shapes."""
    def load(name):
        try:
            with open(os.path.join(d.layouts.dir, name), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}
    if req.query.get("layout"):
        lay = d.layouts.current()
        keep = ("source", "size", "floors", "model_url", "model_size", "model_frame", "udr", "anchors", "csi", "aps",
                "dev_floors", "ap_floors", "room_floors", "by_hand", "auto_ids", "heights")
        return ok({k: lay[k] for k in keep if k in lay} | {"rooms": sorted(lay.get("rooms") or {})})
    if req.query.get("rooms"):
        return ok(rooms_now(d.shared.read("state") or {}, req.query.get("room", "")))
    if req.query.get("aps"):
        try:
            links, summary = d.discovery.ap_links()
            return ok({"t": time.time(), "links": links, "summary": summary})
        except Exception as e:  # noqa: BLE001 - UniFi down or not the API source
            return fail(502, f"UniFi: {e}")
    cal, hist = load("calibration.json"), load("baseline.json")
    anchors = ((d.shared.read("state") or {}).get("anchors")) or {}
    mac = req.query.get("mac", "").lower()
    if not mac:
        macs = sorted(set(hist) | {k.split("@")[0] for k in cal} | set(anchors))
        return ok({m: {"name": (anchors.get(m) or {}).get("name", ""), "zone": (anchors.get(m) or {}).get("zone", ""),
                       "calibration": {k.partition("@")[2]: v for k, v in cal.items() if k.split("@")[0] == m},
                       "windows": {ap: len(rows) for ap, rows in (hist.get(m) or {}).items()}} for m in macs})
    t0, t1, every = _num(req.query, "from", 0), _num(req.query, "to", time.time()), max(10.0, _num(req.query, "every", 30))
    out = {}
    for ap, rows in (hist.get(mac) or {}).items():
        keep, last = [], -1e18
        for t, std, mean in rows:
            if t0 <= t <= t1 and t - last >= every:
                keep.append([int(t), round(std, 2), round(mean, 1)])
                last = t
        out[ap] = keep
    return ok({"mac": mac, "name": (anchors.get(mac) or {}).get("name", ""), "zone": (anchors.get(mac) or {}).get("zone", ""),
               "calibration": {k.partition("@")[2]: v for k, v in cal.items() if k.split("@")[0] == mac}, "windows": out})


def rooms_now(state: dict, room: str = "") -> dict:
    """Why each room shows what it shows, small enough for a remote check (api/diag?rooms=1,
    `&room=` for one): each room's state, the rules that decided it and their sentences, and
    each sensor's verdict ("waiting for a second sign", "keeps firing alone")."""
    zones = {z: v for z, v in (state.get("zones") or {}).items() if not room or z == room}
    sens = {name: {k: n.get(k) for k in ("zone", "type", "online", "confirm", "waiting", "chatter", "now") if n.get(k) is not None}
            for name, n in (state.get("csi") or {}).items() if n.get("zone") in zones}
    return {"t": state.get("t"), "calibrating": state.get("calibrating"), "calib_until": state.get("calib_until"),
            "threshold": state.get("threshold"),
            "rooms": {z: {"state": v.get("state"), "rules": v.get("rules") or [], "why": v.get("why") or [],
                          "wifi_score": v.get("wifi_score"), "last_motion": v.get("last_motion"), "rain": v.get("rain")}
                      for z, v in zones.items()},
            "sensors": sens}


AGREEMENT_THRESHOLDS = (1.0, 1.5, 2.0, 3.0, 4.0)   # what the Wi-Fi vs sensor table compares, plus the current one


@route("GET", "/api/agreement")
def _agreement(d: Deps, req: Request):
    end = time.time()
    start = end - _num(req.query, "hours", 24) * 3600
    thr = float((d.shared.read("state") or {}).get("threshold") or 3.0)
    ths = sorted({round(x, 2) for x in (*AGREEMENT_THRESHOLDS, thr)})
    return ok({"start": start, "end": end, "threshold": thr, "thresholds": ths,
               "zones": d.history.agreement(start, end, ths, thr)})


@route("GET", "/api/heatmap")
def _heatmap(d: Deps, req: Request):
    return ok(d.history.heatmap(int(_num(req.query, "days", 7)), tz_offset_min=int(_num(req.query, "tz", 0))))


def handle(d: Deps, req: Request) -> Response:
    """Answer one request: an API route, else a static file of the dashboard."""
    r = ROUTES.get((req.method, req.path))
    if r:
        return r[0](d, req)
    if req.method != "GET" or req.path.startswith("/api/"):
        return Response(404, b"not found", "text/plain")
    path, versioned = req.path, re.match(r"/v/[0-9a-f]{1,64}(/.+)$", req.path)
    if versioned:                      # v/<hash>/app.js: the version in the path, which no cache ignores (a
        path = versioned.group(1)      # Cloudflare in front of Home Assistant served old scripts despite ?v=)
    full, rel = static_file(path)
    if not full:
        return Response(404, b"not found", "text/plain")
    with open(full, "rb") as f:
        body = f.read()
    if rel.endswith((".html", ".js")):  # the page links its files under v/<hash>/; sw.js names its cache after it
        body = body.replace(b"__SHELL_HASH__", shell_hash().encode())
    cache = ("no-store" if rel.endswith(".html") else "public, max-age=31536000, immutable" if versioned
             else "no-cache" if _no_cache(rel) else "public, max-age=604800")
    return Response(200, body, TYPES.get(os.path.splitext(full)[1], "application/octet-stream"), cache)


def serve(shared: Shared, port: int, *, config_path: str, history, layouts, discovery) -> ThreadingHTTPServer:
    """The dashboard over HTTP: a thin adapter from BaseHTTPRequestHandler to `handle`."""
    deps = Deps(shared, history, layouts, discovery, config_path)

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, r: Response):
            self.send_response(r.code)
            self.send_header("Content-Type", r.ctype)
            self.send_header("Cache-Control", r.cache)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(r.body)))
            self.end_headers()
            self.wfile.write(r.body)

        def _request(self, method: str) -> Request | None:
            path, _, qs = self.path.partition("?")
            req = Request(method, path, {k: v[0] for k, v in parse_qs(qs).items()},
                          (self.headers.get("Content-Type") or "").split(";")[0].strip().lower())
            if method == "POST":
                limit = ROUTES.get((method, path), (None, 0))[1]
                n = int(self.headers.get("Content-Length") or 0)
                if n > limit:
                    self._send(Response(413, b"too large", "text/plain"))
                    return None
                req.body = self.rfile.read(n) if n else b""
            return req

        def do_GET(self):
            self._send(handle(deps, self._request("GET")))

        def do_POST(self):
            req = self._request("POST")
            if req is not None:
                self._send(handle(deps, req))

    httpd = ThreadingHTTPServer(("0.0.0.0", port), H)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd
