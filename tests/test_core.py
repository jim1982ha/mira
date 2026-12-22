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


def test_an_empty_home_after_calibration_shows_no_motion(tmp_path):
    """After a 30 min calibration of an empty home, the same empty home shows no motion: the
    calibration covers the empty home's own peaks, on each access point a device used. Nothing is
    flagged while it calibrates. Someone walking through still shows."""
    macs = [f"aa:00:00:00:00:{i:02x}" for i in range(1, 9)]
    anchors = [Anchor(m, f"D{i}", f"room{i}") for i, m in enumerate(macs)]
    det = Detector(anchors, DetectorConfig(**API_PRESET), state_dir=str(tmp_path), learn_min_s=300)
    rng, counter = random.Random(5), [0]
    jump = lambda: rng.choice((-6, 6)) if rng.random() < 0.04 else 0   # noqa: E731 (real signals jump now and then)

    def feed(t0, seconds, noise, walk=None):
        flagged = set()
        for t in range(t0, t0 + seconds, 10):
            counter[0] += 1
            ap = "ap2" if (t // 600) % 2 else "ap1"                     # the first device roams between two radios
            # someone walking through: big swings, and their body takes a few dB off the level
            det.ingest(t, {m: Reading(round(-62 + (rng.gauss(-4, 6.0) if m == walk else rng.gauss(0, noise)) + jump()), counter[0],
                                      ap=ap if m == macs[0] else "ap1") for m in macs})
            s = det.evaluate(t)
            flagged |= {z for z, v in s["zones"].items() if v["motion"] or v["occupied"]}
        return flagged

    feed(0, 1200, 0.3)                                   # before: a quiet evening, a short auto baseline
    det.start_calibration(1800, now=1200)
    during = feed(1200, 1800, 1.5)
    after = feed(3000, 2 * 3600, 1.5)
    assert during == set()                               # nothing flagged while it calibrates
    assert after == set()                                # two empty hours: no false positive
    assert {k.split("@")[1] for k in det.calibration if k.startswith(macs[0])} == {"ap1", "ap2"}
    assert "room3" in feed(3000 + 2 * 3600, 300, 1.5, walk=macs[3])


def test_a_steady_device_with_rare_bursts_is_calibrated_on_its_bursts(tmp_path):
    """A device whose signal is steady but now and then jumps (the UniFi API's usual picture):
    the empty home's bursts seen during the calibration are noise, not motion, afterwards."""
    mac = "aa:00:00:00:00:21"
    det = Detector([Anchor(mac, "Plug", "patio")], DetectorConfig(**API_PRESET), state_dir=str(tmp_path))
    rng, counter = random.Random(11), [0]

    def feed(t0, seconds):
        hits = 0
        for t in range(t0, t0 + seconds, 10):
            counter[0] += 1
            v = -62 + rng.gauss(0, 0.3) + (rng.choice((-4, 4)) if rng.random() < 0.02 else 0)
            det.ingest(t, {mac: Reading(round(v), counter[0])})
            hits += det.evaluate(t)["zones"]["patio"]["motion"]
        return hits

    det.start_calibration(1800, now=0)
    feed(0, 1800)
    assert feed(1800, 4 * 3600) == 0                     # four empty hours


def test_diag_route_gives_a_devices_windows(tmp_path):
    from mira.layout import LayoutStore
    from mira.web import Deps, Request, Shared, handle
    mac = "aa:00:00:00:00:31"
    (tmp_path / "calibration.json").write_text(json.dumps({f"{mac}@ap1": {"std": 0.4, "mean": -60, "std_noise": 0.2, "mean_noise": 0.5}}))
    (tmp_path / "baseline.json").write_text(json.dumps({mac: {"ap1": [[t, 0.41234, -60.04] for t in range(1000, 2000, 10)]}}))
    shared = Shared()
    shared.state = {"anchors": {mac: {"name": "Plug", "zone": "Patio"}}}
    d = Deps(shared, None, LayoutStore(str(tmp_path)), None, str(tmp_path / "c.yaml"))
    devs = json.loads(handle(d, Request("GET", "/api/diag", {})).body)
    assert devs[mac]["zone"] == "Patio" and devs[mac]["calibration"]["ap1"]["std"] == 0.4 and devs[mac]["windows"] == {"ap1": 100}
    one = json.loads(handle(d, Request("GET", "/api/diag", {"mac": mac.upper(), "from": "1200", "to": "1500", "every": "60"})).body)
    assert one["windows"]["ap1"][0] == [1200, 0.41, -60.0] and len(one["windows"]["ap1"]) == 6
    d.layouts.save({"size": [100, 50], "rooms": {"Patio": [0, 0, 10, 10]}, "anchors": {mac: [5, 5]}, "by_hand": [f"anchors:{mac}"]})
    lay = json.loads(handle(d, Request("GET", "/api/diag", {"layout": "1"})).body)
    assert lay["anchors"] == {mac: [5, 5]} and lay["by_hand"] == [f"anchors:{mac}"] and lay["rooms"] == ["Patio"]


def _unifi(det, mac, zone, t0, seconds, level, rng, counter, odd=None, spread=0.4, step=30):
    """UniFi API readings: whole dB, one every `step` s (the LYS House devices: ~6 in a window).
    `odd`: {t: dB} readings that are off on their own."""
    flagged = False
    for t in range(t0, t0 + seconds, 10):
        if t % step == 0:
            counter[0] += 1
            v = (level(t) if callable(level) else level) + rng.gauss(0, spread) + (odd or {}).get(t, 0)
            det.ingest(t, {mac: Reading(round(v), counter[0])})
        flagged |= det.evaluate(t)["zones"][zone]["motion"]
    return flagged


def test_one_stray_reading_flags_nothing(tmp_path):
    """Seen at LYS House: one reading ~6 dB off sits in the 3 min window and lifted the score over
    the threshold for exactly 3 min. One reading is not someone moving."""
    mac, rng, n = "aa:00:00:00:00:41", random.Random(2), [0]
    det = Detector([Anchor(mac, "Pump", "onsen")], DetectorConfig(**API_PRESET), state_dir=str(tmp_path))
    det.start_calibration(1800, now=0)
    _unifi(det, mac, "onsen", 0, 1800, -55, rng, n)
    assert not _unifi(det, mac, "onsen", 1800, 3600, -55, rng, n, odd={3000: -6, 4200: +6, 4800: -7})
    # someone walking by: many readings off, not one
    walk = {t: rng.choice((-6, -4, 4, 6)) for t in range(5400, 5700, 30)}
    assert _unifi(det, mac, "onsen", 5400, 300, -55, rng, n, odd=walk)


def test_one_stray_reading_from_a_slow_device_flags_nothing(tmp_path):
    """Seen at LYS House (Onsen pump, 18:26): a plug heard ~every minute, so 3 readings in the 3 min
    window; one of them 7 dB low (-55, -55, -62) gave a score of ~5 on its own. A window of 3 or 4
    must not score from one reading either."""
    mac, rng, n = "aa:00:00:00:00:43", random.Random(3), [0]
    det = Detector([Anchor(mac, "Pump", "onsen")], DetectorConfig(**API_PRESET), state_dir=str(tmp_path))
    det.start_calibration(1800, now=0)
    _unifi(det, mac, "onsen", 0, 1800, -55, rng, n, spread=0.2, step=60)
    assert not _unifi(det, mac, "onsen", 1800, 3600, -55, rng, n, spread=0.2, step=60, odd={3000: -7, 4200: +6})
    # someone walking by: the readings around them are off, not one
    walk = {t: rng.choice((-6, -5, 5, 6)) for t in range(5400, 5640, 60)}
    assert _unifi(det, mac, "onsen", 5400, 300, -55, rng, n, spread=0.2, step=60, odd=walk)


def test_a_relay_switching_its_pump_on_settles(tmp_path):
    """A relay's own signal drops a few dB when its pump turns on (LYS House: -3 dB at 07:00, the
    pool pump's schedule) and stays there. A steady new level is taken as normal after 5 min (a
    sudden step may flag those few minutes; the real one slid down and did not)."""
    mac, rng, n = "aa:00:00:00:00:42", random.Random(4), [0]
    det = Detector([Anchor(mac, "Relay", "terrace")], DetectorConfig(**API_PRESET), state_dir=str(tmp_path))
    det.start_calibration(1800, now=0)
    _unifi(det, mac, "terrace", 0, 1800, -79, rng, n)
    _unifi(det, mac, "terrace", 1800, 1800, lambda t: -79 if t < 2400 else -82, rng, n)   # pump on at 2400
    assert not _unifi(det, mac, "terrace", 3600, 3 * 3600, -82, rng, n)                 # then hours of steady -82


def test_ap_links_from_neighbour_scans_and_mesh():
    from mira.sources import parse_ap_links
    devices = {"data": [
        {"mac": "aa:00:00:00:01:00", "name": "AP Living", "vap_table": [{"bssid": "aa:00:00:00:01:01"}], "uplink": {"type": "wire"}},
        {"mac": "aa:00:00:00:02:00", "name": "AP Pool", "vap_table": [{"bssid": "aa:00:00:00:02:01"}],
         "uplink": {"type": "wireless", "uplink_mac": "aa:00:00:00:01:00", "signal": -61}, "last_seen": 100}]}
    rogue = {"data": [
        {"ap_mac": "aa:00:00:00:01:00", "bssid": "aa:00:00:00:02:01", "rssi": 30, "channel": 36, "last_seen": 90},
        {"ap_mac": "aa:00:00:00:01:00", "bssid": "ff:00:00:00:00:01", "rssi": 20},                 # a neighbour's network
        {"ap_mac": "aa:00:00:00:02:00", "bssid": "aa:00:00:00:02:01", "rssi": 80}]}               # itself
    links = parse_ap_links(rogue, devices)
    assert links == [{"kind": "scan", "by": "AP Living", "heard": "AP Pool", "bssid": "aa:00:00:00:02:01", "band": None,
                      "channel": 36, "rssi": -65, "signal": None, "seen": 90},
                     {"kind": "mesh", "by": "AP Pool", "heard": "AP Living", "rssi": -61, "seen": 100}]


def test_ap_links_find_a_network_the_device_list_does_not_name():
    from mira.sources import ap_scan_summary, parse_ap_links
    devices = {"data": [{"mac": "aa:00:00:00:01:00", "name": "AP Living", "vap_table": [{"bssid": "aa:00:00:00:01:01", "essid": "Home"}]},
                        {"mac": "aa:00:00:00:02:00", "name": "AP Pool", "vap_table": [{"bssid": "aa:00:00:00:02:01", "essid": "Home"}]}]}
    rogue = {"data": [{"ap_mac": "aa:00:00:00:01:00", "bssid": "ae:00:00:00:02:07", "essid": "Home", "rssi": 25},    # its 5 GHz guest
                      {"ap_mac": "aa:00:00:00:01:00", "bssid": "ff:11:22:33:44:55", "essid": "Next door", "rssi": 10}]}
    assert [(x["by"], x["heard"], x["rssi"]) for x in parse_ap_links(rogue, devices)] == [("AP Living", "AP Pool", -70)]
    assert ap_scan_summary(rogue, devices) == {"access_points": 2, "scan_entries": 2, "scanning_aps": 1,
                                               "on_our_network_names": 1, "wireless_uplinks": 0}


def test_a_devices_entities_found_by_mac_and_by_a_sensors_entity():
    from mira.homeassistant import device_entities_for
    groups = [{"mac": "aa:bb:cc:00:00:01", "e": ["light.desk_lamp", "sensor.desk_lamp_rssi"], "name": "Desk lamp"},
              {"mac": "", "e": ["camera.porch", "binary_sensor.porch_motion"], "name": "Porch"},
              {"mac": "", "e": ["light.desk_lamp_2"], "name": "Desk Lamp"},          # its MAC-less twin
              {"mac": "", "e": ["switch.unrelated"], "name": "Other"}]
    devices = [{"mac": "AA:BB:CC:00:00:01", "sensor": None}, {"mac": "aa:bb:cc:00:00:09", "sensor": None}]
    sensors = [{"name": "Porch camera", "sensor": {"kind": "radar", "moving_entity": "binary_sensor.porch_motion"}}]
    out = device_entities_for(devices, sensors, groups)
    assert out["anchors"] == {"aa:bb:cc:00:00:01": ["light.desk_lamp", "sensor.desk_lamp_rssi", "light.desk_lamp_2"]}
    assert out["sensors"]["Porch camera"] == ["binary_sensor.porch_motion", "camera.porch"]   # its own first
    assert out["names"]["sensors"]["Porch camera"] == ["Porch camera", "Porch"]


def test_a_calibration_can_be_long_and_end_early(tmp_path):
    from mira.web import Deps, Request, Shared, handle
    shared = Shared()
    d = Deps(shared, None, None, None, str(tmp_path / "c.yaml"))
    post = lambda path, body: handle(d, Request("POST", path, {}, "text/plain", body)).code   # noqa: E731
    assert post("/api/calibrate", b"25200") == 200 and shared.take_requests()[0] == (25200.0, None)      # 7 hours
    assert post("/api/calibrate", b"999999") == 200 and shared.take_requests()[0] == (43200.0, None)
    assert post("/api/calibrate/end", b"keep") == 409                                         # none running
    shared.state = {"calibrating": True}
    assert post("/api/calibrate/end", b"maybe") == 400
    assert post("/api/calibrate/end", b"keep") == 200 and shared.take_calibration_end() == "keep"
    assert shared.take_calibration_end() == ""


def test_ending_a_calibration_early_keeps_or_discards(tmp_path):
    mac = "aa:00:00:00:00:01"
    for minutes, keep, kept in ((60, True, True), (60, False, False), (2, True, False)):
        det = Detector([Anchor(mac, "D", "Den")], DetectorConfig(**API_PRESET), state_dir=str(tmp_path / f"{minutes}{keep}"))
        det.calibration = {mac: {"std": 9.0, "mean": -30.0}}
        det.start_calibration(7 * 3600, now=0)
        for i in range(minutes * 6):
            det.ingest(i * 10, {mac: Reading(-60 + i % 2, i + 1)})
            det.evaluate(i * 10)
        assert det.end_calibration(keep, minutes * 60) is kept
        s = det.evaluate(minutes * 60 + 5)
        assert not s["calibrating"] and s["calib_discarded"] is not kept
        assert (det._baseline(det.anchors[mac], 0)[1] < -55) is kept
        assert det.end_calibration(True, 9999) is False                                       # nothing running any more
