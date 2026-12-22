"""What MIRA learnt live survives a Save in Settings (a new engine is built), and a cold
start reads the sensors' recent past from Home Assistant."""
import copy

from fakes import FakeHomeAssistant
from test_ha_roomsync_engine import MACS, ScriptSource, _cfg

from mira.csi import CsiNode, sensor_key, spells_from_history
from mira.history import History
from mira.main import Engine, apply_requests
from mira.web import Shared


def _make(tmp_path, ha=None, now=None):
    shared, h = Shared(), History(str(tmp_path / "h.db"))
    clock = (lambda: now[0]) if now else (lambda: 1000.0)
    return shared, (lambda c: Engine(c, shared, h, source=ScriptSource(), ha=ha or FakeHomeAssistant(), clock=clock, io=False))


def test_a_save_during_a_calibration_lets_it_carry_on(tmp_path):
    cfg = _cfg(tmp_path)
    shared, make = _make(tmp_path)
    e = make(cfg)
    e.tick(995.0, ScriptSource().poll())
    e.det.start_calibration(3600, now=1000.0)
    e.tick(1000.0, ScriptSource().poll())
    shared.request(reload=True)
    e2 = apply_requests(e, shared, lambda: copy.deepcopy(cfg), make)
    assert e2 is not e and e2.det.calibrating and e2.det._calib_until == 4600.0
    e2.tick(1005.0, ScriptSource().poll())
    details = [ev["detail"] for ev in e2.history.events(limit=100)]
    assert "Calibration started" in details and "Calibration finished" not in details


def test_a_save_keeps_rooms_held_readings_and_sensor_memory(tmp_path):
    cfg = _cfg(tmp_path)
    shared, make = _make(tmp_path)
    e = make(cfg)
    e.det.ingest(990.0, ScriptSource().poll())
    e.det.last_motion["Office"] = 990.0
    e.det._second.lengths["k"] = [30.0] * 5
    e._raining = True
    shared.request(reload=True)
    e2 = apply_requests(e, shared, lambda: copy.deepcopy(cfg), make)
    assert e2.det.last_motion["Office"] == 990.0
    assert e2.det.anchors[MACS[0]].samples and e2.det.anchors[MACS[0]].anchor is e2.cfg.anchors[0]
    assert e2.det._second.lengths["k"] == [30.0] * 5 and e2._raining


def test_a_save_that_removes_the_calibrated_rooms_ends_it(tmp_path):
    cfg = _cfg(tmp_path)
    shared, make = _make(tmp_path)
    e = make(cfg)
    e.det.start_calibration(3600, now=1000.0, zones=["Office"])
    new = copy.deepcopy(cfg)
    new.anchors, new.csi_nodes = new.anchors[:2], []                       # no Office any more
    shared.request(reload=True)
    assert not apply_requests(e, shared, lambda: new, make).det.calibrating


def test_spells_from_recorded_states():
    rows = [(0.0, "off"), (10.0, "on"), (40.0, "off"), (100.0, "on")]
    assert spells_from_history("binary_sensor.m", rows) == [(10.0, 40.0), (100.0, None)]
    ev = [(0.0, "2026-01-01T00:00:00+00:00"), (50.0, "x"), (95.0, "y")]   # first row: state at the start
    assert spells_from_history("event.door", ev) == [(50.0, 60.0), (95.0, 105.0)]


def test_a_cold_start_reads_a_chattering_sensor_from_home_assistant(tmp_path):
    """A camera that fired every 45 s for the half hour before a restart: it doesn't count afresh."""
    t0 = 100_000.0
    ent = "binary_sensor.cam_motion"
    rows = [(t0 - 1800.0, "off")]
    for i in range(40):
        rows += [(t0 - 1800 + i * 45, "on"), (t0 - 1800 + i * 45 + 10, "off")]
    ha = FakeHomeAssistant(states={ent: "off"}, histories={ent: rows})
    cfg = _cfg(tmp_path)
    cam = CsiNode(name="Cam", zone="Office", kind="radar", moving_entity=ent, confirm=True)
    cfg.csi_nodes = [cam]
    now = [t0]
    shared, make = _make(tmp_path, ha=ha, now=now)
    e = make(cfg)
    e.seed_sensors(t0)
    assert e.det._second.spells.get(sensor_key(cam))
    snap = {"Cam": {"zone": "Office", "kind": "radar", "online": True, "motion": None, "moving": True, "norm": None,
                    "confirm": True, "key": sensor_key(cam)}}
    out = e.det.evaluate(t0 + 5, snap)
    assert out["csi"]["Cam"].get("waiting") and out["csi"]["Cam"].get("chatter")


def test_a_cold_start_without_home_assistant_history_still_starts(tmp_path):
    cfg = _cfg(tmp_path)
    cfg.csi_nodes = [CsiNode(name="Cam", zone="Office", kind="radar", moving_entity="binary_sensor.c", confirm=True)]
    from mira.homeassistant import HaError
    shared, make = _make(tmp_path, ha=FakeHomeAssistant(fail=HaError("down")))
    e = make(cfg)
    e.seed_sensors(1000.0)
    assert e._seeded


def test_rain_goes_in_through_tick(tmp_path):
    cfg = _cfg(tmp_path)
    cfg.detector.outdoor_rooms = ("Office",)
    shared, make = _make(tmp_path)
    e = make(cfg)
    assert e.tick(1000.0, ScriptSource().poll(), raining=True)["zones"]["Office"]["rain"]
    assert not e.tick(1005.0, ScriptSource().poll())["zones"]["Office"]["rain"]


def test_each_sensor_says_its_key_and_whether_it_is_on_a_device(tmp_path):
    cfg = _cfg(tmp_path)
    cfg.csi_nodes.append(CsiNode(name="Gate", zone="Office", kind="radar", moving_entity="binary_sensor.g"))
    shared, make = _make(tmp_path)
    csi = make(cfg).hub.snapshot(1000.0)
    assert (csi["dev2"]["key"], csi["dev2"]["on_device"]) == (MACS[2], True)
    assert (csi["Gate"]["key"], csi["Gate"]["on_device"]) == ("Gate", False)
