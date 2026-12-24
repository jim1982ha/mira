"""The Home Assistant gateway, room sync, device discovery and the engine, through their interfaces."""
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from fakes import FakeHomeAssistant
from mira import roomsync
from mira.config import Anchor, Config, HomeAssistantConfig
from mira.csi import CsiNode
from mira.discover import Discovery
from mira.history import History
from mira.homeassistant import AuthRefused, EntityMissing, HaError, HomeAssistant, NotConfigured
from mira.layout import LayoutStore
from mira.sources import Radio, Reading
from mira.web import Shared

MACS = ["aa:00:00:00:00:01", "aa:00:00:00:00:02", "aa:00:00:00:00:03"]


# ------------------------------------------------------------------ the HTTP adapter
class FakeHAServer(BaseHTTPRequestHandler):
    calls = 0

    def _out(self, code, obj=None):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if obj is not None:
            self.wfile.write(json.dumps(obj).encode())

    def _auth(self):
        FakeHAServer.calls += 1
        if self.headers.get("Authorization") != "Bearer tok":
            self._out(401)
            return False
        return True

    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/api/states":
            self._out(200, [{"entity_id": "binary_sensor.a", "state": "on", "attributes": {"friendly_name": "A"}},
                            {"entity_id": "light.x", "state": "off"}])
        elif self.path == "/api/states/binary_sensor.a":
            self._out(200, {"state": "on"})
        else:
            self._out(404)

    def do_POST(self):
        if not self._auth():
            return
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._out(200, [{"mac": MACS[0], "name": "Radar", "area": "", "floor": "", "model": "", "maker": "",
                         "binary": [["binary_sensor.a", "occupancy"]]},
                        {"mac": MACS[0], "name": "", "area": "Office", "floor": "Ground", "model": "M", "maker": "",
                         "binary": [["binary_sensor.b", ""]]}])

    def log_message(self, *a):
        pass


@pytest.fixture
def ha_server():
    srv = HTTPServer(("127.0.0.1", 0), FakeHAServer)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}"
    srv.shutdown()


def test_gateway_reads_lists_and_merges(ha_server):
    now = [1000.0]
    ha = HomeAssistant(HomeAssistantConfig(url=ha_server, token="tok"), clock=lambda: now[0])
    assert ha.read("binary_sensor.a") == "on"
    with pytest.raises(EntityMissing):
        ha.read("binary_sensor.gone")
    assert [e["id"] for e in ha.entities()] == ["binary_sensor.a"]          # only sensor-like entities
    d = ha.devices()[MACS[0]]
    assert (d["name"], d["area"], d["floor"], d["model"]) == ("Radar", "Office", "Ground", "M")   # merged
    assert [b[0] for b in d["binary"]] == ["binary_sensor.a", "binary_sensor.b"]
    n = FakeHAServer.calls
    ha.devices()
    assert FakeHAServer.calls == n                                       # cached
    ha.devices(max_age=0)
    assert FakeHAServer.calls == n + 1                                   # forced


def test_gateway_errors(ha_server):
    with pytest.raises(AuthRefused):
        HomeAssistant(HomeAssistantConfig(url=ha_server, token="bad")).entities()
    with pytest.raises(NotConfigured):
        HomeAssistant(HomeAssistantConfig()).devices()
    with pytest.raises(HaError):
        HomeAssistant(HomeAssistantConfig(url="http://127.0.0.1:9", token="tok")).read("x")


# ------------------------------------------------------------------ room sync
def _cfg(tmp_path, rooms=("Master Bedroom", "Master Bedroom", "Office")):
    cfg = Config()
    cfg.state_dir = str(tmp_path)
    cfg.anchors = [Anchor(m, f"dev{i}", z) for i, (m, z) in enumerate(zip(MACS, rooms))]
    cfg.csi_nodes = [CsiNode(name="dev2", zone="Office", mac=MACS[2], kind="radar", motion_entity="binary_sensor.r")]
    return cfg


def test_sync_moves_devices_plan_rooms_pins_and_history(tmp_path):
    cfg = _cfg(tmp_path)
    layouts = LayoutStore(str(tmp_path))
    layouts.save({"rooms": {"Master Bedroom": [0, 0, 10, 10], "Office": [10, 0, 10, 10]},
                  "csi": {"Old radar name": [5, 5]}})
    h = History(str(tmp_path / "h.db"))
    h.record({"t": 6000.0, "zones": {"Master Bedroom": {"motion": True, "occupied": True, "score": 2.0}}})
    h.record({"t": 6100.0, "zones": {"Master Bedroom": {"motion": False, "occupied": False, "score": 0.0}}})
    ha = FakeHomeAssistant({MACS[0]: {"area": "Bedroom", "name": "IR 2"}, MACS[1]: {"area": "Bedroom"},
                            MACS[2]: {"area": "Living Room", "name": "Athom", "floor": "Ground"}})
    s = roomsync.sync(cfg, ha, layouts, h)
    assert s.following and s.renames == {"Master Bedroom": "Bedroom", "Office": "Living Room"}
    assert [(a.name, a.zone) for a in cfg.anchors] == [("IR 2", "Bedroom"), ("dev1", "Bedroom"), ("Athom", "Living Room")]
    assert (cfg.csi_nodes[0].name, cfg.csi_nodes[0].zone) == ("Athom", "Living Room")      # the sensor follows its device
    lay = layouts.current()
    assert set(lay["rooms"]) == {"Bedroom", "Living Room"} and lay["csi"] == {}             # stale pin dropped
    assert set(h.timeline(5900, 6200)) == {"Bedroom"}
    assert s.devices[MACS[2]]["floor"] == "Ground"


def test_sync_keeps_config_rooms_when_ha_is_down_or_off(tmp_path):
    cfg = _cfg(tmp_path)
    s = roomsync.sync(cfg, FakeHomeAssistant(fail=HaError("down")))
    assert not s.following and "down" in s.error and cfg.anchors[0].zone == "Master Bedroom"
    cfg.rooms_from_ha = False
    ha = FakeHomeAssistant({MACS[0]: {"area": "Bedroom"}})
    assert not roomsync.sync(cfg, ha).following and ha.calls == 0


def test_changed_detects_a_move_in_home_assistant(tmp_path):
    cfg = _cfg(tmp_path)
    ha = FakeHomeAssistant({MACS[0]: {"area": "Bedroom"}})
    s = roomsync.sync(cfg, ha)
    assert not roomsync.changed(cfg, ha, s)
    ha._devices[MACS[0]]["area"] = "Study"
    assert roomsync.changed(cfg, ha, s)


# ------------------------------------------------------------------ discovery
class FakeUnifi:
    def __init__(self, cfg):
        pass

    def clients_and_radios(self):
        ap = "e4:00:00:00:00:01"
        from mira.sources import parse_wifi_clients
        return (parse_wifi_clients({"data": [{"mac": MACS[0], "name": "Plug", "ap_mac": ap, "radio": "ng", "signal": -55,
                                              "uptime": 99999}, {"mac": "11:22:33:44:55:66", "is_wired": True}]}),
                {ap: Radio(ap, "UDR", "UDR", "gateway")})


def test_discovery_report_joins_unifi_watch_and_ha(tmp_path):
    cfg = _cfg(tmp_path)
    d = Discovery(unifi_factory=FakeUnifi)
    with pytest.raises(LookupError):
        d.report()
    d.configure(cfg, FakeHomeAssistant({MACS[0]: {"area": "Bedroom", "floor": "First"}}))
    for i in range(20):
        d.watch.add(i * 10.0, {MACS[0]: Reading(-55 + i % 3, counter=i)})
    r = d.report(t=200.0)
    assert r["unifi_ok"] and r["ha_ok"] and r["floors"] == ["First"]
    (c,) = r["clients"]                                     # the wired one is skipped
    assert c["ap_name"] == "UDR" and c["ha"]["area"] == "Bedroom" and c["use"] == "anchor" and c["rate"] == 6.0
    assert r["aps"][0]["clients"] == 1
    d.configure(cfg, FakeHomeAssistant(configured=False))
    r = d.report(t=200.0)
    assert not r["ha_ok"] and "not configured" in r["ha_error"]


# ------------------------------------------------------------------ the engine
class ScriptSource:
    radios = {}

    def __init__(self):
        self.fail = False

    def poll(self):
        if self.fail:
            raise OSError("UDR rebooting")
        return {m: Reading(-60) for m in MACS}


def test_engine_tick_builds_the_dashboard_state(tmp_path):
    from mira.main import Engine
    cfg = _cfg(tmp_path)
    shared = Shared()
    layouts, disc = LayoutStore(str(tmp_path)), Discovery(unifi_factory=FakeUnifi)
    h = History(str(tmp_path / "h.db"))
    ha = FakeHomeAssistant({MACS[0]: {"area": "Bedroom"}, MACS[1]: {"area": "Bedroom"}})
    now = [1000.0]
    src = ScriptSource()
    e = Engine(cfg, shared, h, layouts, disc, source=src, ha=ha, clock=lambda: now[0], io=False)
    assert shared.synced.following and shared.ha is ha
    state = e.tick(now[0], src.poll())
    assert set(state["zones"]) >= {"Bedroom", "Office"}
    assert {"threshold", "detector", "radios", "anchors", "csi"} <= set(state)
    snap = shared.snapshot()
    assert snap["state"] is state and set(snap["scores"]) >= {"Bedroom"}
    assert disc.watch.stats(MACS[0], now[0])["n"] == 1 and disc.report(now[0])["clients"][0]["use"] == "anchor"
    assert state["detector"]["learn_s"] == 600 and state["detector"]["sensor_stale_s"] == 30
    src.fail = True
    e.step()
    assert shared.snapshot()["error"] == ""                    # one failed poll: a gateway hiccup, not shown
    e.step(); e.step()
    assert shared.snapshot()["error"].startswith("Poll failed")
    ha._devices[MACS[0]]["area"] = "Study"
    assert e.check_ha() and shared.take_requests() == (None, True)


# ------------------------------------------------------------------ fusion and verdicts
def test_fuse_sensors_radar_vs_csi():
    from mira.detector import fuse_sensors
    csi = {"r": {"zone": "Office", "online": True, "kind": "radar", "motion": True, "moving": False, "norm": None},
           "c": {"zone": "Hall", "online": True, "kind": "csi", "motion": False, "norm": 1.4},
           "off": {"zone": "Bed", "online": False, "kind": "radar", "motion": True, "norm": None},
           "x": {"zone": "Elsewhere", "online": True, "kind": "csi", "motion": True, "norm": None}}
    f = fuse_sensors(csi, ["Office", "Hall", "Bed"], threshold=2.0)
    assert f["Office"] == {"presence": True, "motion": False, "score": None, "wifi": False, "wifi_issue": ""}  # still person
    assert f["Hall"] == {"presence": False, "motion": False, "score": 2.8, "wifi": True, "wifi_issue": ""}   # CSI: Wi-Fi sensing only
    assert "Bed" not in f and "Elsewhere" not in f


def test_device_verdicts():
    from mira.devicestate import annotate
    det = {"window_s": 180, "min_samples": 3, "learn_s": 600, "sensor_stale_s": 30}
    base = {"age": 5, "n": 9, "flat": False, "rate": 4.0, "std": 0.5, "base_std": 0.4, "roams": 0, "score": 0.2}
    state = {"detector": det, "threshold": 1.5, "radios": {},
             "anchors": {"ok": dict(base), "hot": {**base, "score": 2.0}, "stir": {**base, "score": 2.0, "counts": False},
                         "slow": {**base, "rate": 0.5},
                         "gone": {**base, "age": 900}, "learn": {**base, "base_std": None}, "flat": {**base, "flat": True}},
             "csi": {"r": {"online": True, "kind": "radar", "motion": True, "missing": []},
                     "m": {"online": False, "kind": "radar", "missing": ["binary_sensor.x"]}}}
    annotate(state)
    labels = {k: a["verdict"]["label"] for k, a in state["anchors"].items()}
    assert labels == {"ok": "Working", "hot": "Disturbed now", "stir": "Changing", "slow": "Too few readings", "gone": "No new readings",
                      "learn": "Learning", "flat": "Signal never changes"}
    assert "15 min" in state["anchors"]["gone"]["verdict"]["text"] and "10 min" in state["anchors"]["learn"]["verdict"]["text"]
    assert state["csi"]["r"]["now"] == "sees someone" and state["csi"]["m"]["verdict"]["label"] == "Entity not found"


# ------------------------------------------------------------------ web routes, without a socket
def _deps(tmp_path, ha=None):
    from mira.web import Deps
    shared = Shared()
    shared.set_engine("simulator", ha, roomsync.Synced())
    return Deps(shared, History(str(tmp_path / "h.db")), LayoutStore(str(tmp_path)), Discovery(unifi_factory=FakeUnifi),
                str(tmp_path / "config.yaml"))


def test_routes(tmp_path):
    from mira.web import Request, handle
    d = _deps(tmp_path, FakeHomeAssistant(states={"binary_sensor.a": "on"}))
    r = handle(d, Request("POST", "/api/calibrate", {"x": "1"}, "text/plain", b"120"))
    assert r.code == 200 and d.shared.take_requests() == ((120.0, None), False)  # a query string no longer 404s
    assert json.loads(handle(d, Request("GET", "/api/ha/entities", {})).body)["entities"][0]["id"] == "binary_sensor.a"
    assert handle(d, Request("GET", "/api/discover", {})).code == 503              # engine not configured yet
    r = handle(d, Request("POST", "/api/layout", {}, "text/plain", b"{}"))
    assert r.code == 400                                                            # JSON content type required
    r = handle(d, Request("POST", "/api/layout", {}, "application/json",
                          json.dumps({"rooms": {"Office": [0, 0, 10, 10]}}).encode()))
    assert r.code == 200 and set(d.shared.read("layout")["rooms"]) == {"Office"}
    assert json.loads(handle(d, Request("GET", "/api/timeline", {"hours": "1"})).body)["zones"] == {}
    assert handle(d, Request("GET", "/api/nope", {})).code == 404
    assert handle(d, Request("GET", "/index.html", {})).ctype.startswith("text/html")
    assert handle(d, Request("GET", "/../config.yaml", {})).code == 404


# ------------------------------------------------------------------ the UniFi adapter, with a fake session
class FakeResp:
    def __init__(self, code, body=None, headers=None):
        self.status_code, self._body, self.headers = code, body or {}, headers or {}

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise OSError(f"HTTP {self.status_code}")


class FakeUnifiSession:
    def __init__(self):
        self.headers, self.verify, self.log, self.expire_once = {}, True, [], True

    def post(self, url, **kw):
        self.log.append("login")
        return FakeResp(200, headers={"x-csrf-token": "csrf"})

    def get(self, url, **kw):
        self.log.append(url.rsplit("/", 2)[-2] + "/" + url.rsplit("/", 1)[-1])
        if self.expire_once and len(self.log) == 2:            # the session expires once: 401, then OK after login
            self.expire_once = False
            return FakeResp(401)
        if url.endswith("stat/device"):
            return FakeResp(200, {"data": []})
        return FakeResp(200, {"data": [{"mac": "AA:00:00:00:00:01", "rssi": 40, "rx_packets": 7, "ap_mac": "E4:00:00:00:00:01"}]})


def test_unifi_logs_in_and_retries_after_401():
    from mira.config import UnifiConfig
    from mira.sources import UnifiApiSource
    s = FakeUnifiSession()
    src = UnifiApiSource(UnifiConfig(host="udr", username="u", password="p"), session=s)
    r = src.poll()["aa:00:00:00:00:01"]
    assert (r.rssi, r.counter, r.ap) == (-55.0, 7, "e4:00:00:00:00:01")         # rssi 40 over a -95 dBm floor
    assert s.log[:4] == ["login", "stat/sta", "login", "stat/sta"] and s.headers["x-csrf-token"] == "csrf"
    clients, radios = src.clients_and_radios()
    assert clients[0]["signal"] == -55.0 and clients[0]["mac"] == "aa:00:00:00:00:01"


def test_reload_falls_back_to_the_previous_settings(tmp_path):
    from mira.main import Engine, apply_requests
    cfg = _cfg(tmp_path)
    shared, h = Shared(), History(str(tmp_path / "h.db"))
    make = lambda c: Engine(c, shared, h, source=ScriptSource(), ha=FakeHomeAssistant(), io=False)  # noqa: E731
    e = make(cfg)
    assert apply_requests(e, shared, lambda: 1 / 0, make) is e                 # nothing asked: same engine
    shared.request(reload=True)
    bad = Config()

    def make_or_fail(c):                                                       # new settings that cannot start
        if c is bad:
            raise ValueError("cannot start")
        return make(c)
    e2 = apply_requests(e, shared, lambda: bad, make_or_fail)
    assert e2 is not e and e2.cfg is cfg and shared.read("error").startswith("New settings could not start")
    assert shared.read("config_version") == 1
    assert make(Config()).tick(1.0, {})["zones"] == {}                       # a fresh install has no devices yet and still starts
    shared.request(calibrate=120)
    e3 = apply_requests(e2, shared, lambda: cfg, make)
    assert e3 is e2 and e3.det.calibrating
    zone = cfg.anchors[0].zone
    shared.request(calibrate=120, zones=[zone])                                # one room only
    e4 = apply_requests(e3, shared, lambda: cfg, make)
    assert e4.det._calib_zones == [zone]


def test_settings_follow_home_assistant(tmp_path):
    import yaml
    from mira.settings import read_settings
    p = tmp_path / "config.yaml"
    p.write_text(yaml.safe_dump({"anchors": [{"mac": MACS[0], "name": "plug", "zone": "Master Bedroom"},
                                             {"mac": MACS[1], "name": "fan", "zone": "Office"}]}))
    out = read_settings(str(p), [], {MACS[0]: {"name": "Smart Plug", "area": "Bedroom", "floor": "First"}})
    d0, d1 = out["devices"]
    assert (d0["name"], d0["zone"], d0["from_ha"], d0["ha"]["floor"]) == ("Smart Plug", "Bedroom", True, "First")
    assert (d1["name"], d1["zone"], d1["from_ha"], d1["ha"]) == ("fan", "Office", False, None)


def test_agreement_route_adds_the_current_threshold(tmp_path):
    from mira.web import Request, handle
    d = _deps(tmp_path)
    d.shared.update({"t": 1.0, "zones": {}, "anchors": {}, "threshold": 2.5})
    j = json.loads(handle(d, Request("GET", "/api/agreement", {"hours": "1"})).body)
    assert j["threshold"] == 2.5 and j["thresholds"] == [1.0, 1.5, 2.0, 2.5, 3.0, 4.0]
    j = json.loads(handle(d, Request("GET", "/api/explain", {"zone": "Office", "t": "6000"})).body)
    assert j["state"] == "nodata" and "recorded nothing" in j["why"][0]


def test_offline_copy_version_follows_the_files(tmp_path, monkeypatch):
    from mira import web
    from mira.web import Request, handle
    d = _deps(tmp_path)
    sw = handle(d, Request("GET", "/sw.js", {}))
    assert b"__SHELL_HASH__" not in sw.body and f'"mira-{web.shell_hash()}"'.encode() in sw.body
    assert sw.cache == "no-cache" and handle(d, Request("GET", "/app.js", {})).cache == "no-cache"
    assert handle(d, Request("GET", "/icons/icon-192.png", {})).cache.startswith("public")
    # any changed file gives a new version
    static = tmp_path / "static"
    static.mkdir(); (static / "app.js").write_text("one"); (static / "sw.js").write_text("x")
    monkeypatch.setattr(web, "STATIC", str(static))
    web.shell_hash.cache_clear(); first = web.shell_hash()
    (static / "app.js").write_text("two")
    web.shell_hash.cache_clear()
    assert web.shell_hash() != first
    web.shell_hash.cache_clear()


def test_browser_reads_only_room_fields_the_server_sends(tmp_path):
    """Every `zs.<field>` the dashboard reads (zs = one room's state, live or replayed) must be
    sent by the server: a live zone from Engine.tick, or a recorded minute (roomstate.minute)
    plus the replay flag. Only `zs` is checked: other short names (a, c, n) mean different
    objects in different places."""
    import pathlib
    import re
    from mira import roomstate
    from mira.main import Engine
    cfg, shared = _cfg(tmp_path), Shared()
    src = ScriptSource()
    e = Engine(cfg, shared, History(str(tmp_path / "h.db")), source=src, ha=FakeHomeAssistant(), clock=lambda: 1000.0, io=False)
    live = set().union(*(z.keys() for z in e.tick(1000.0, src.poll())["zones"].values()))
    recorded = set(roomstate.minute(60, 0, 0, 0, wifi_max=0, sens_s=0, sens_on_s=0)) | {"replay"}
    static = pathlib.Path(__file__).parent.parent / "mira" / "static"
    reads = {m for f in ("app.js", "live.js", "live3d.js") for m in re.findall(r"\bzs\.([a-z_]+)", (static / f).read_text())}
    assert reads, "no zs.<field> reads found: the check would pass for nothing"
    assert reads - live - recorded == set(), "the dashboard reads room fields the server never sends"


def test_the_page_asks_for_its_scripts_by_version():
    from mira import web
    page = web.handle(None, web.Request("GET", "/index.html", {}))
    h = web.shell_hash()
    assert f'v/{h}/app.js"'.encode() in page.body and b"__SHELL_HASH__" not in page.body
    js = web.handle(None, web.Request("GET", f"/v/{h}/live3d.js", {}))
    assert js.code == 200 and b"from \"./glb.js\"" in js.body and "immutable" in js.cache


def test_two_devices_home_assistant_names_alike_keep_distinct_names():
    cfg = Config(anchors=[Anchor(MACS[0], "a", "X"), Anchor(MACS[1], "b", "Y")])
    roomsync.apply(cfg, {MACS[0]: {"name": "C220", "area": "Server Room"}, MACS[1]: {"name": "C220", "area": "Storage Room"}})
    assert [a.name for a in cfg.anchors] == ["C220 (Server Room)", "C220 (Storage Room)"]


def test_app_installs_behind_a_password_and_opens_offline():
    """The manifest is asked for with the password a proxy wants (else no browser installs MIRA),
    and every file the service worker keeps for offline use exists, the modules of the 3D view included."""
    import re
    from pathlib import Path

    from mira import web
    static = Path(web.STATIC)
    assert re.search(r'<link rel="manifest"[^>]*crossorigin="use-credentials"', (static / "index.html").read_text())
    shell = json.loads(re.search(r"const SHELL = (\[.*?\]);", (static / "sw.js").read_text(), re.S)[1])
    assert all((static / f).is_file() for f in shell if f != "./")
    used = {m for f in shell if f.endswith(".js")
            for m in re.findall(r'(?:from|import\()\s*"\./([\w./]+)"', (static / f).read_text())}
    assert {m for m in used if not m.startswith("vendor/")} <= set(shell)
