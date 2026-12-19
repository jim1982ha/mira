import json
import random

from mira.config import API_PRESET, Anchor, DetectorConfig, MqttConfig
from mira.detector import Detector
from mira.mqtt_out import discovery_messages, state_messages
from mira.sources import (Reading, SimulatorSource, parse_iw_station_dump,
                                  parse_mca_dump, parse_stat_sta)

IW = """Station 12:34:56:78:9A:BC (on wlan0)
\tinactive time:\t304 ms
\trx bytes:\t18816
\trx packets:\t173
\tsignal:  \t-47 [-49, -51] dBm
\tsignal avg:\t-46 dBm
Station aa:bb:cc:dd:ee:ff (on wlan1)
\trx packets:\t9
\tsignal:  \t-71 dBm
"""


def test_parse_iw():
    r = parse_iw_station_dump(IW)
    assert r["12:34:56:78:9a:bc"].rssi == -47 and r["12:34:56:78:9a:bc"].counter == 173
    assert r["aa:bb:cc:dd:ee:ff"].rssi == -71


def test_parse_mca_and_stat_sta():
    mca = json.dumps({"vap_table": [{"sta_table": [
        {"mac": "AA:00:00:00:00:01", "signal": -60, "rx_packets": 5},
        {"mac": "aa:00:00:00:00:02", "rssi": 40}]}]})
    r = parse_mca_dump(mca)
    assert r["aa:00:00:00:00:01"].rssi == -60
    assert r["aa:00:00:00:00:02"].rssi == -55
    s = parse_stat_sta({"data": [{"mac": "AA:00:00:00:00:03", "signal": -50, "name": "TV"},
                                 {"mac": "aa:00:00:00:00:04", "is_wired": True}]})
    assert list(s) == ["aa:00:00:00:00:03"] and s["aa:00:00:00:00:03"].name == "TV"


def _run(det, anchors, t0, seconds, moving_zone=None, rng=None, counter=[0]):  # noqa: B006 (one counter shared by all calls, on purpose)
    rng = rng or random.Random(0)
    state = None
    for i in range(int(seconds)):
        t = t0 + i
        counter[0] += 1
        readings = {}
        for k, a in enumerate(anchors):
            v = -55 - 5 * k + rng.gauss(0, 0.5)
            if a.zone == moving_zone:
                v += rng.gauss(-3, 3)
            readings[a.mac] = Reading(round(v), counter[0])
        det.ingest(t, readings)
        state = det.evaluate(t)
    return state


def test_detects_motion_after_calibration(tmp_path):
    anchors = [Anchor("aa:00:00:00:00:01", "TV", "living"),
               Anchor("aa:00:00:00:00:02", "Plug", "bedroom")]
    det = Detector(anchors, DetectorConfig(window_s=20), state_dir=str(tmp_path))
    det.start_calibration(120, now=0)
    s = _run(det, anchors, 0, 60)
    assert s["calibrating"] and (s["calib_from"], s["calib_until"]) == (0, 120)   # the dashboard's countdown
    s = _run(det, anchors, 60, 70)
    assert s["calib_from"] is None
    assert s["calibrated"] and not s["calibrating"]
    assert (tmp_path / "calibration.json").exists()
    s = _run(det, anchors, 130, 60)  # empty
    assert not s["zones"]["living"]["motion"] and not s["zones"]["bedroom"]["motion"]
    s = _run(det, anchors, 190, 40, moving_zone="living")
    assert s["zones"]["living"]["motion"] and s["zones"]["living"]["occupied"]
    assert not s["zones"]["bedroom"]["motion"]
    s = _run(det, anchors, 230, 60)  # left; motion clears, occupancy held
    assert not s["zones"]["living"]["motion"] and s["zones"]["living"]["occupied"]
    # calibration persists across restarts
    det2 = Detector(anchors, DetectorConfig(), state_dir=str(tmp_path))
    assert det2.calibration


def test_calibrate_one_room_keeps_the_others(tmp_path):
    """Calibrating the living room while someone moves in the bedroom: the living room
    learns its baseline, the bedroom keeps the one it had, so it still sees that person."""
    anchors = [Anchor("aa:00:00:00:00:01", "TV", "living"),
               Anchor("aa:00:00:00:00:02", "Plug", "bedroom")]
    det = Detector(anchors, DetectorConfig(window_s=20), state_dir=str(tmp_path))
    det.start_calibration(120, now=0)
    _run(det, anchors, 0, 130)                                      # whole home, empty
    before = dict(det.calibration)
    det.start_calibration(120, now=130, zones=["living"])
    s = _run(det, anchors, 130, 60, moving_zone="bedroom")
    assert s["calibrating"] and s["calib_zones"] == ["living"]
    assert s["zones"]["bedroom"]["motion"] and not s["zones"]["living"]["motion"]   # the bedroom still sees its person
    s = _run(det, anchors, 190, 70, moving_zone="bedroom")
    assert not s["calibrating"] and s["calib_zones"] is None
    key = lambda mac: next(k for k in det.calibration if k.startswith(mac))   # noqa: E731
    assert det.calibration[key("aa:00:00:00:00:02")] == before[key("aa:00:00:00:00:02")]   # bedroom untouched
    assert det.calibration[key("aa:00:00:00:00:01")] != before[key("aa:00:00:00:00:01")]   # living room relearned


def test_calibrate_route_takes_rooms(tmp_path):
    from mira.web import Deps, Request, Shared, handle
    shared = Shared()
    shared.state = {"zones": {"Bedroom": {}, "Office": {}}}         # the rooms MIRA knows
    d = Deps(shared, None, None, None, str(tmp_path / "c.yaml"))
    body = json.dumps({"seconds": 300, "zones": ["Bedroom"]}).encode()
    assert handle(d, Request("POST", "/api/calibrate", {}, "application/json", body)).code == 200
    assert shared.take_requests() == ((300.0, ["Bedroom"]), False)
    for bad in (b'{"zones": "Bedroom"}', b'{"zones": []}', b'{"zones": [3]}', b"{nope", b'{"zones": ["Attic"]}'):
        assert handle(d, Request("POST", "/api/calibrate", {}, "application/json", bad)).code == 400


def test_auto_baseline_and_stale_readings():
    anchors = [Anchor("aa:00:00:00:00:01", "TV", "living")]
    det = Detector(anchors, DetectorConfig(window_s=20), learn_min_s=120)
    s = _run(det, anchors, 0, 60)
    assert not s["zones"]["living"]["ready"]
    s = _run(det, anchors, 60, 300)
    assert s["zones"]["living"]["ready"] and not s["zones"]["living"]["motion"]
    s = _run(det, anchors, 360, 40, moving_zone="living")
    assert s["zones"]["living"]["motion"]
    # stale repeats (same counter) are ignored
    st = det.anchors["aa:00:00:00:00:01"]
    det.ingest(400, {"aa:00:00:00:00:01": Reading(-40, 999999)})
    det.ingest(400.5, {"aa:00:00:00:00:01": Reading(-40, 999999)})
    assert st.samples[-1][0] == 400 and st.samples[-2][0] != 400


def test_phones():
    det = Detector([Anchor("aa:00:00:00:00:01")], DetectorConfig(),
                   phones=[Anchor("bb:00:00:00:00:01", "My phone")], phone_away_s=60)
    det.ingest(0, {"bb:00:00:00:00:01": Reading(-60)})
    assert det.evaluate(10)["phones"]["My phone"] is True
    assert det.evaluate(100)["phones"]["My phone"] is False


def test_simulator_end_to_end():
    anchors = [Anchor("aa:00:00:00:00:01", "TV", "living"),
               Anchor("aa:00:00:00:00:02", "Plug", "bedroom")]
    sim = SimulatorSource(anchors, period_s=120, active_s=40)
    clock = [sim.t0]
    sim.clock = lambda: clock[0]
    det = Detector(anchors, DetectorConfig(window_s=20), learn_min_s=60)
    hits = {"living": 0, "bedroom": 0}
    false_hits = 0
    for i in range(1200):
        clock[0] = sim.t0 + i
        det.ingest(clock[0], sim.poll())
        s = det.evaluate(clock[0])
        active = sim.active_zone(clock[0])
        # zone active within the last window counts as legit (window tail)
        recent = {sim.active_zone(clock[0] - k) for k in range(0, 21)}
        for z, zs in s["zones"].items():
            if zs["motion"]:
                if z == active:
                    hits[z] += 1
                elif z not in recent and i > 200:
                    false_hits += 1
    assert hits["living"] > 100 and hits["bedroom"] > 100
    assert false_hits <= 5


def test_mqtt_messages():
    cfg = MqttConfig()
    d = discovery_messages(cfg, ["Living Room"], ["My phone"])
    topics = [t for t, _ in d]
    assert "homeassistant/binary_sensor/mira_living_room_motion/config" in topics
    assert set(topics) == {"homeassistant/binary_sensor/mira_living_room_motion/config",
                           "homeassistant/binary_sensor/mira_living_room_occupied/config",
                           "homeassistant/sensor/mira_living_room_score/config",
                           "homeassistant/binary_sensor/mira_phone_my_phone/config",
                           "homeassistant/binary_sensor/mira_anyone_home/config"}   # unique ids HA already knows
    occ = dict(d)["homeassistant/binary_sensor/mira_living_room_occupied/config"]
    assert (occ["name"], occ["device_class"], occ["state_topic"], occ["payload_on"]) == (
        "Living Room WiFi occupied", "occupancy", "mira/zone/living_room/occupied", "ON")
    assert "device_class" not in dict(d)["homeassistant/sensor/mira_living_room_score/config"]
    state = {"zones": {"Living Room": {"motion": True, "occupied": True, "score": 4.2}},
             "phones": {"My phone": False}, "anyone_home": True}
    m = dict(state_messages(cfg, state))
    assert m["mira/zone/living_room/motion"] == "ON"
    assert m["mira/phone/my_phone"] == "OFF"


def _feed(det, mac, t0, seconds, noise, rng, step=10, counter=[10**6]):  # noqa: B006 (shared on purpose)
    """A slow source like the UniFi API: one integer reading every `step` seconds."""
    s = None
    for t in range(t0, t0 + seconds, step):
        counter[0] += 1
        det.ingest(t, {mac: Reading(round(-62 + rng.gauss(0, noise)), counter[0])})
        s = det.evaluate(t)
    return s


def test_noisy_anchor_learns_its_own_noise():
    """An anchor whose signal always wanders by ~1.5 dB must not show motion all day,
    but a much bigger disturbance still must."""
    mac = "aa:00:00:00:00:09"
    det = Detector([Anchor(mac, "IR", "guest")], DetectorConfig(**API_PRESET), learn_min_s=1800)
    rng = random.Random(3)
    _feed(det, mac, 0, 3 * 3600, 1.5, rng)                 # three empty hours to learn from
    hot = 0
    for t in range(3 * 3600, 4 * 3600, 10):                # another empty hour
        hot += _feed(det, mac, t, 10, 1.5, rng)["zones"]["guest"]["motion"]
    assert hot <= 0.1 * 360
    s = _feed(det, mac, 4 * 3600, 300, 6.0, rng)           # someone walking through
    assert s["zones"]["guest"]["motion"]


def test_rate_and_flat_anchor():
    mac = "aa:00:00:00:00:0a"
    det = Detector([Anchor(mac, "Proxy", "living")], DetectorConfig(**API_PRESET), learn_min_s=600)
    s = _feed(det, mac, 0, 2 * 3600, 0.0, random.Random(1), step=30)
    a = s["anchors"][mac]
    assert a["rate"] == 2.0 and a["age"] == 0
    assert a["flat"] is True
