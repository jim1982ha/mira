import json
import os
import threading
import time
import urllib.request

import pytest
import yaml

from mira import settings
from mira.config import load_config

LEGACY = """
source: simulator
anchors:
  - {mac: "10:20:30:AB:CD:EF", name: "Athom presence sensor", zone: "Office"}   # comment
  - {mac: "10:20:30:44:55:66", name: "ESP32-C6", zone: "Office"}
  - {mac: "10:20:30:00:00:60", name: "Bluetooth proxy", zone: "Living Room", ip: "192.168.1.50"}
phones:
  - {mac: "02:00:00:00:00:0f", name: "My phone"}
detector:
  hold_s: 300
mqtt: {enabled: false, host: 192.168.1.11}
homeassistant: {url: "http://192.168.1.10:8123"}
csi_nodes:
  - {name: "Office C6", zone: "Office", kind: radar,
     motion_entity: binary_sensor.esphome_web_445566_presence_detected,
     moving_entity: binary_sensor.esphome_web_445566_presence_moving}
  - {name: "Athom radar", zone: "Living Room", kind: radar,
     motion_entity: binary_sensor.athom_presence_sensor_abcdef_occupancy}
  - {name: "Hall radar", zone: "Hall", kind: radar, motion_entity: binary_sensor.hall_occupancy}
"""


@pytest.fixture
def cfgfile(tmp_path):
    p = tmp_path / "config.yaml"
    p.write_text(LEGACY)
    return str(p)


def test_legacy_sensors_link_to_their_device(cfgfile):
    c = load_config(cfgfile)
    by = {n.name: n for n in c.csi_nodes}
    assert set(by) == {"Athom presence sensor", "ESP32-C6", "Hall radar"}
    assert by["Athom presence sensor"].zone == "Office"          # device room wins over the old csi_nodes room
    assert by["ESP32-C6"].mac == "10:20:30:44:55:66"
    assert by["Hall radar"].mac == ""


def test_roundtrip_writes_one_entry_per_device(cfgfile):
    s = settings.read_settings(cfgfile)
    assert [d["name"] for d in s["devices"] if d["sensor"]] == ["Athom presence sensor", "ESP32-C6"]
    assert [x["name"] for x in s["sensors"]] == ["Hall radar"]
    s["devices"][0]["zone"] = "Living Room"
    settings.apply(cfgfile, s)
    raw = yaml.safe_load(open(cfgfile))
    assert [n["name"] for n in raw["csi_nodes"]] == ["Hall radar"]
    by = {a["mac"]: a for a in raw["anchors"]}
    athom = by["10:20:30:ab:cd:ef"]
    assert athom["zone"] == "Living Room" and athom["sensor"]["motion_entity"].endswith("abcdef_occupancy")
    assert by["10:20:30:00:00:60"]["ip"] == "192.168.1.50"
    assert [a["zone"] for a in raw["anchors"]] == ["Living Room", "Living Room", "Office"]
    assert raw["mqtt"]["host"] == "192.168.1.11" and raw["detector"] == {"hold_s": 300, "weak_dbm": -67}
    assert os.path.exists(cfgfile + ".bak")
    c = load_config(cfgfile)
    assert {n.name: n.zone for n in c.csi_nodes}["Athom presence sensor"] == "Living Room"
    # and again: stable
    before = open(cfgfile).read()
    settings.apply(cfgfile, settings.read_settings(cfgfile))
    assert open(cfgfile).read() == before


def test_validation(cfgfile):
    s = settings.read_settings(cfgfile)
    bad = json.loads(json.dumps(s)); bad["devices"][1]["mac"] = bad["devices"][0]["mac"]
    with pytest.raises(ValueError, match="twice"):
        settings.apply(cfgfile, bad)
    bad = json.loads(json.dumps(s)); bad["devices"][0]["sensor"]["motion_entity"] = "http://evil"
    with pytest.raises(ValueError, match="entity id"):
        settings.apply(cfgfile, bad)
    bad = json.loads(json.dumps(s)); bad["devices"] = []
    with pytest.raises(ValueError, match="at least one"):
        settings.apply(cfgfile, bad)
    bad = json.loads(json.dumps(s)); bad["values"]["motion_threshold"] = 99
    with pytest.raises(ValueError, match="between"):
        settings.apply(cfgfile, bad)
    # connection settings can't be changed from the UI
    s["connections"]["ha_url"] = "http://attacker:8123"
    settings.apply(cfgfile, s)
    assert load_config(cfgfile).homeassistant.url == "http://192.168.1.10:8123"


def test_read_only(cfgfile):
    os.chmod(cfgfile, 0o444)
    try:
        if os.access(cfgfile, os.W_OK):
            pytest.skip("running as root")
        assert settings.read_settings(cfgfile)["writable"] is False
        with pytest.raises(PermissionError):
            settings.apply(cfgfile, settings.read_settings(cfgfile))
    finally:
        os.chmod(cfgfile, 0o644)


def test_api_saves_and_reloads(cfgfile, tmp_path):
    from mira.main import cmd_run
    raw = yaml.safe_load(open(cfgfile))
    raw.update(state_dir=str(tmp_path / "data"), web_port=18931, poll_interval_s=0.5, ping_anchors=False)
    open(cfgfile, "w").write(yaml.safe_dump(raw))
    cfg = load_config(cfgfile)
    import signal
    old = signal.signal
    signal.signal = lambda *a: None                       # cmd_run runs in a thread here
    threading.Thread(target=cmd_run, args=(cfg, cfgfile), daemon=True).start()
    base = "http://127.0.0.1:18931"
    try:
        for _ in range(50):
            try:
                s = json.load(urllib.request.urlopen(base + "/api/config"))
                break
            except OSError:
                time.sleep(0.1)
        s["devices"][0]["zone"] = "Living Room"
        s["devices"][1]["name"] = "Office C6"
        req = urllib.request.Request(base + "/api/config", json.dumps(s).encode(),
                                     {"Content-Type": "application/json"})
        v = json.load(urllib.request.urlopen(req))["config_version"]
        for _ in range(60):
            st = json.load(urllib.request.urlopen(base + "/api/state"))
            if st["config_version"] >= v and "Office C6" in (st["state"].get("csi") or {}):
                break
            time.sleep(0.1)
        assert st["state"]["csi"]["Athom presence sensor"]["zone"] == "Living Room"
        assert st["state"]["csi"]["Office C6"]["mac"] == "10:20:30:44:55:66"
        # text/plain (a "simple" cross-site request) is refused
        req = urllib.request.Request(base + "/api/config", json.dumps(s).encode(), {"Content-Type": "text/plain"})
        with pytest.raises(urllib.error.HTTPError):
            urllib.request.urlopen(req)
    finally:
        signal.signal = old


def test_one_table_drives_loading_checking_writing_and_the_screen(cfgfile, caplog):
    from mira.options import BY_KEY, OPTIONS
    from mira.sources import SOURCES
    assert [c for c, _ in BY_KEY["source"].choices] == list(SOURCES)      # every source can be picked
    s = settings.read_settings(cfgfile)
    assert [o["key"] for o in s["options"]] == [o.key for o in OPTIONS]
    hold = next(o for o in s["options"] if o["key"] == "hold_s")
    assert (hold["min"], hold["max"], hold["unit"], hold["scale"]) == (0, 120, "min", 60)   # shown in minutes
    assert s["values"]["motion_threshold"] is None                         # automatic: not in the file
    assert s["in_use"]["motion_threshold"] == load_config(cfgfile).detector.motion_threshold
    # change through the screen's shape, read back through config loading
    s["values"].update(hold_s=600, history_days=7, motion_threshold=2.5, rooms_from_ha=False, source="simulator")
    settings.apply(cfgfile, s)
    c = load_config(cfgfile)
    assert (c.detector.hold_s, c.history_days, c.detector.motion_threshold, c.rooms_from_ha, c.source) == \
        (600, 7, 2.5, False, "simulator")
    # back to automatic: the key leaves the file
    s = settings.read_settings(cfgfile); s["values"]["motion_threshold"] = None
    settings.apply(cfgfile, s)
    assert "motion_threshold" not in yaml.safe_load(open(cfgfile))["detector"]
    # the same limits for the screen and for a hand-edited file
    for key, v, msg in (("history_days", 1000, "between 1 and 365 days"), ("hold_s", 9000, "between 0 and 120 min"),
                        ("ping_anchors", "yes please", "on or off"), ("poll_interval_s", None, "empty")):
        bad = settings.read_settings(cfgfile); bad["values"][key] = v
        with pytest.raises(ValueError, match=msg):
            settings.apply(cfgfile, bad)
    raw = yaml.safe_load(open(cfgfile)); raw["history_days"] = 1000; raw["detector"]["hold_s"] = -5
    open(cfgfile, "w").write(yaml.safe_dump(raw))
    c = load_config(cfgfile)
    assert c.history_days == 30.0 and c.detector.hold_s == 300.0          # refused values keep the default
    assert "History days" not in caplog.text and "Keep history for must be between" in caplog.text


def test_input_patterns_are_shared():
    from mira.options import matches
    assert matches("mac", "AA-bb-CC-dd-EE-ff") and not matches("mac", "aa:bb:cc")
    assert matches("entity", "binary_sensor.office_presence") and not matches("entity", "http://evil")


def test_addon_reaches_home_assistant_through_the_supervisor(tmp_path, monkeypatch):
    monkeypatch.setenv("SUPERVISOR_TOKEN", "sup")
    monkeypatch.delenv("HA_TOKEN", raising=False)
    p = tmp_path / "c.yaml"
    p.write_text("anchors: []\n")
    ha = load_config(str(p)).homeassistant
    assert (ha.url, ha.token) == ("http://supervisor/core", "sup")
    p.write_text("homeassistant: {url: 'http://192.168.1.10:8123'}\n")     # an address set by hand wins
    assert load_config(str(p)).homeassistant.url == "http://192.168.1.10:8123"
    monkeypatch.setenv("UNIFI_HOST", "10.0.0.1")                          # the add-on's unifi_host option
    assert load_config(str(p)).unifi.host == "10.0.0.1"


def test_two_devices_with_the_same_name_are_told_apart_by_room():
    """Home Assistant often names two identical devices the same (two "C220" cameras)."""
    from mira.config import unique_names
    from mira.settings import validate
    out = validate({"devices": [
        {"mac": "aa:00:00:00:00:01", "name": "C220", "zone": "Server Room"},
        {"mac": "aa:00:00:00:00:02", "name": "C220", "zone": "Storage Room"},
        {"mac": "aa:00:00:00:00:03", "name": "Relay", "zone": "Garden"}], "values": {}})
    assert [d["name"] for d in out["devices"]] == ["C220 (Server Room)", "C220 (Storage Room)", "Relay"]
    assert unique_names([("Cam", "Hall", "aa:00:00:00:00:0a"), ("cam", "Hall", "aa:00:00:00:00:0b")]) == \
        ["Cam (Hall)", "cam (Hall 00000b)"]


def test_a_sensor_named_like_a_device_is_still_refused_clearly():
    import pytest

    from mira.settings import validate
    with pytest.raises(ValueError, match="rename this sensor"):
        validate({"devices": [{"mac": "aa:00:00:00:00:01", "name": "Gate", "zone": "Garden"}],
                  "sensors": [{"name": "Gate", "zone": "Garden", "sensor": {"kind": "radar", "moving_entity": "binary_sensor.gate"}}],
                  "values": {}})
