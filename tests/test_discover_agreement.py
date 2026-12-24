import sqlite3

from mira.config import Anchor, Config, DetectorConfig
from mira.detector import Detector
from mira.discover import ClientWatch, build, recommend, sensor_suggestion
from mira.history import History
from mira.sources import Radio, Reading, parse_wifi_clients


def _zone(motion=False, occupied=False, score=0.0, wifi_motion=False, wifi_score=0.0, sensor_online=False, sensor_presence=None):
    return {"motion": motion, "occupied": occupied, "score": score, "wifi_motion": wifi_motion, "wifi_score": wifi_score,
            "sensor_online": sensor_online, "sensor_presence": sensor_presence}


def test_agreement_counts_wifi_against_the_sensor(tmp_path):
    h = History(str(tmp_path / "h.db"))
    t = 6_000_000.0
    # 3 minutes radar present + Wi-Fi motion, 2 minutes radar empty with a Wi-Fi false alarm in one
    script = [(True, True, 2.5)] * 3 + [(False, True, 2.2), (False, False, 0.4)]
    for present, wifi, score in script:
        for _ in range(12):                      # one state every 5 s
            h.record({"t": t, "zones": {"Office": _zone(motion=wifi, occupied=present or wifi, score=score, wifi_motion=wifi,
                                                       wifi_score=score, sensor_online=True, sensor_presence=present)}})
            t += 5
    h.record({"t": t + 60, "zones": {"Office": _zone()}})
    a = h.agreement(t - 400, t + 120, [1.0, 1.5, 3.0], current=1.5)["Office"]
    assert a["present"] == 3 and a["hit_present"] == 3
    assert a["empty"] == 2 and a["hit_empty"] == 1
    r1, r15, r3 = a["rows"]
    assert (r15["threshold"], r15["hits_present"], r15["hits_empty"], r15["current"]) == (1.0 + 0.5, 3, 1, True)
    assert r15["caught"] == 1.0 and r15["false_alarms"] == 0.5 and (r3["hits_present"], r3["hits_empty"]) == (0, 0)
    assert not a["enough"] and a["suggested"] is None          # 5 minutes: too few to judge


def test_advice_picks_the_lowest_threshold_with_few_false_alarms():
    from mira.history import advise
    a = {"present": 20, "empty": 100, "hit_present": 15, "hit_empty": 10, "at": [[18, 30], [15, 4], [8, 0]]}
    out = advise(a, [1.0, 1.5, 2.0], current=2.0)
    assert out["enough"] and out["suggested"] == 1.5 and out["rows"][2]["current"]
    a["empty"] = 50
    assert advise(a, [1.0, 1.5, 2.0], 2.0)["suggested"] is None    # not enough empty minutes yet


def test_old_database_gets_new_columns(tmp_path):
    p = str(tmp_path / "old.db")
    db = sqlite3.connect(p)
    db.executescript("CREATE TABLE activity (minute INTEGER NOT NULL, zone TEXT NOT NULL, motion_s REAL NOT NULL, "
                     "occ_s REAL NOT NULL, max_score REAL NOT NULL, PRIMARY KEY (minute, zone));"
                     "INSERT INTO activity VALUES (100, 'Office', 10, 20, 2.0);")
    db.commit(); db.close()
    h = History(p)
    rows = h.timeline(100 * 60, 101 * 60)["Office"]
    assert rows == [{"t": 6000, "state": "movement", "motion": True, "occupied": True, "motion_s": 10.0, "occupied_s": 20.0, "score": 2.0,
                     "wifi_score": None, "wifi_motion": None, "sensor_online": None, "sensor_presence": None, "seen_by": None}]


def test_zone_reports_wifi_and_sensor_separately():
    det = Detector([Anchor("aa:00:00:00:00:01", "TV", "Office")], DetectorConfig(), extra_zones=["Office"])
    csi = {"Radar": {"zone": "Office", "kind": "radar", "online": True, "motion": True, "moving": False, "norm": None}}
    z = det.evaluate(100.0, csi)["zones"]["Office"]
    assert z["occupied"] and not z["motion"]
    assert z["sensor_online"] and z["sensor_presence"] is True and z["sensor_moving"] is False
    assert z["wifi_motion"] is False and z["wifi_score"] == 0.0
    z = det.evaluate(101.0, {})["zones"]["Office"]
    assert z["sensor_online"] is False and z["sensor_presence"] is None


def test_sensor_suggestion_picks_presence_and_moving():
    binary = [["binary_sensor.office_x_zone_1_occupied", "occupancy"], ["binary_sensor.office_x_presence_moving", ""],
              ["binary_sensor.office_x_presence_detected", "occupancy"], ["binary_sensor.office_x_status", "connectivity"]]
    assert sensor_suggestion(binary) == {"kind": "radar", "motion_entity": "binary_sensor.office_x_presence_detected",
                                         "moving_entity": "binary_sensor.office_x_presence_moving"}
    assert sensor_suggestion([["binary_sensor.curtain_calibration", ""]]) is None


def test_recommendations():
    good = {"mac": "10:20:30:00:00:36", "name": "Smart Plug", "rate": 4.0, "uptime_s": 900000, "signal": -55, "std": 0.4, "n": 40}
    assert recommend(good)[0] == "recommended"
    assert recommend({**good, "mac": "02:00:00:00:00:0f"})[0] == "phone"            # private address
    assert recommend({**good, "name": "Alex's iPhone"})[0] == "phone"
    assert recommend({**good, "name": "androidtv"})[0] == "recommended"              # a TV is not a phone
    assert recommend({**good, "rate": 0.5})[0] == "not_suitable"
    assert recommend({**good, "signal": -12})[0] == "possible"


def test_build_merges_unifi_watch_and_ha():
    w = ClientWatch()
    for i in range(30):
        w.add(i * 10.0, {"10:20:30:00:00:36": Reading(-55 + (i % 2), counter=i)})
    raw = [{"mac": "10:20:30:00:00:36", "signal": -55, "ap_mac": "aa:00:00:00:00:01", "radio": "ng", "uptime": 90000, "essid": "IOT"},
           {"mac": "11:22:33:44:55:66", "is_wired": True}]
    radios = {"aa:00:00:00:00:01": Radio(mac="aa:00:00:00:00:01", name="Office AP")}
    ha = {"10:20:30:00:00:36": {"name": "Smart Plug 1", "area": "office", "model": "SP1", "maker": "Tasmota", "binary": []}}
    out = build(parse_wifi_clients({"data": raw}), radios, w, ha, {}, set(), ["Office", "Bedroom"], t=300.0)
    assert len(out) == 1
    c = out[0]
    assert c["ap_name"] == "Office AP" and c["band"] == "2.4 GHz" and c["rate"] == 6.0
    assert c["room"] == "Office"                                                  # HA area, matched to the MIRA room
    assert c["ha"]["name"] == "Smart Plug 1" and c["verdict"] == "recommended"


def test_rooms_and_names_follow_home_assistant():
    from mira.config import Config
    from mira.csi import CsiNode
    from mira.roomsync import apply as apply_ha
    cfg = Config()
    cfg.anchors = [Anchor("aa:00:00:00:00:01", "IR 2", "Master Bedroom"), Anchor("aa:00:00:00:00:02", "Purifier", "Master Bedroom"),
                   Anchor("aa:00:00:00:00:03", "Radar", "Office"), Anchor("aa:00:00:00:00:04", "Echo", "Office"),
                   Anchor("aa:00:00:00:00:05", "Unknown to HA", "Garage")]
    cfg.csi_nodes = [CsiNode(name="Radar", zone="Office", mac="aa:00:00:00:00:03", kind="radar", motion_entity="binary_sensor.x")]
    ha = {"aa:00:00:00:00:01": {"area": "Bedroom", "name": "IR Controller 2"}, "aa:00:00:00:00:02": {"area": "Bedroom", "name": ""},
          "aa:00:00:00:00:03": {"area": "Living Room", "name": "Athom"}, "aa:00:00:00:00:04": {"area": "Office", "name": ""}}
    renames = apply_ha(cfg, ha)
    z = {a.mac[-1]: (a.name, a.zone, a.from_ha) for a in cfg.anchors}
    assert z["1"] == ("IR Controller 2", "Bedroom", True) and z["2"] == ("Purifier", "Bedroom", True)
    assert z["3"] == ("Athom", "Living Room", True) and z["5"] == ("Unknown to HA", "Garage", False)
    assert cfg.csi_nodes[0].zone == "Living Room" and cfg.csi_nodes[0].name == "Athom"      # the sensor follows its device
    assert renames == {"Master Bedroom": "Bedroom"}          # Office split between two areas: not renamed


def test_rename_zone_moves_history(tmp_path):
    h = History(str(tmp_path / "h.db"))
    for k in range(3):
        h.record({"t": 6000.0 + k * 30, "zones": {"Master Bedroom": _zone(motion=True, occupied=True, score=2.0)}})
    h.record({"t": 6200.0, "zones": {"Master Bedroom": _zone()}})
    h.rename_zone("Master Bedroom", "Bedroom")
    tlz = h.timeline(5900, 6300)
    assert "Master Bedroom" not in tlz and tlz["Bedroom"][0]["motion_s"] > 0
    assert all(e["zone"] == "Bedroom" and "Master" not in e["detail"] for e in h.events())


def test_room_state_live_and_recorded_agree():
    from mira import roomstate
    assert roomstate.state_of({"ready": False, "motion": True}) == "learning"
    assert roomstate.state_of({"ready": True, "motion": True, "occupied": True}) == "movement"
    assert roomstate.state_of({"ready": True, "occupied": True}) == "occupied"
    m = roomstate.minute(60, 3, 0, 1.0, wifi_s=3, wifi_max=1.6, sens_s=0, sens_on_s=60)
    assert m["state"] == "empty" and m["wifi_motion"] and m["sensor_online"] and m["sensor_presence"] is False
    assert roomstate.minute(60, 6, 10, 2.0)["state"] == "movement"
    assert roomstate.minute(60, 0, 25, 2.0)["state"] == "occupied"
    assert roomstate.minute(60, 0, 0, 0)["wifi_score"] == 0.0                   # a quiet minute is known, not unknown
    assert roomstate.minute(60, 0, 0, 0, split=False)["wifi_score"] is None
    m = roomstate.minute(60, 0, 0, 0, sens_s=40, sens_on_s=20)                    # sensor offline part of the minute
    assert m["sensor_online"] is False and m["sensor_presence"] is None
    assert roomstate.sensor_verdict(10, 60) is None and roomstate.sensor_verdict(0, 60) is False


def test_room_explanations_live_and_recorded():
    from mira import roomstate
    state = {"t": 1000.0, "threshold": 1.5, "detector": {"hold_s": 300, "learn_s": 600},
             "zones": {"Office": {"state": "occupied", "last_motion": 880.0, "wifi_score": 0.4},
                       "Hall": {"state": "movement", "wifi_motion": True, "wifi_score": 2.2},
                       "Bed": {"state": "learning"}},
             "anchors": {"a": {"zone": "Hall", "name": "Plug", "score": 2.2}},
             "csi": {"Radar": {"zone": "Office", "online": True, "kind": "radar", "motion": False, "now": "sees nobody"}}}
    roomstate.annotate(state)
    z = state["zones"]
    assert z["Office"]["why"] == ["Last movement 2 min ago. A room stays occupied for 5 min after the last movement."]
    assert z["Hall"]["why"] == ["The Wi-Fi in this room is disturbed, most of all around Plug."]
    assert "wait about 10 min" in z["Bed"]["why"][0]
    rec = roomstate.minute(6000, 0, 30, 0.5, wifi_max=0.5, sens_s=40, sens_on_s=60)
    assert roomstate.explain_minute(rec, 1.5, 300) == ["Replay: room state as recorded for this minute.",
                                                     "A sensor saw someone during this minute."]


def test_rate_of_a_device_that_just_joined_counts_from_when_it_appeared():
    w = ClientWatch()
    for i in range(121):                                   # an old device: one reading every 10 s for 20 min
        w.add(i * 10.0, {"aa:00:00:00:00:01": Reading(-50, counter=i)})
    for i in range(19):                                    # a device back for the last 3 min, same pace
        w.add(1020.0 + i * 10, {"aa:00:00:00:00:02": Reading(-54, counter=i)})
    assert w.stats("aa:00:00:00:00:01", 1200.0)["rate"] == 6.1      # 91 readings in the 15-min window
    new = w.stats("aa:00:00:00:00:02", 1200.0)
    assert new["rate"] == 6.3 and new["watched_s"] == 180     # not 19 readings spread over 15 min
    assert w.stats("aa:00:00:00:00:02", 1100.0)["rate"] is None   # under 2 min: not measured yet


def test_devices_without_a_mac_match_by_name():
    from mira.homeassistant import merge_devices, name_key
    from mira.roomsync import _subset
    rows = [{"mac": "", "name": "LED Strip", "area": "Living Room", "floor": "", "model": "", "maker": "Tuya"},   # Tuya Local: no MAC
            {"mac": "", "name": "Lamp", "area": "Office"}, {"mac": "", "name": "lamp", "area": "Bedroom"},     # same name twice: neither
            {"mac": "aa:00:00:00:00:01", "name": "Plug", "area": "Kitchen"}]
    ha = merge_devices(rows)
    assert ha[name_key("led  strip")]["area"] == "Living Room" and name_key("Lamp") not in ha
    w = ClientWatch()
    clients = [{"mac": "10:20:30:00:00:99", "name": "LED Strip", "hostname": "", "ap": "", "signal": -60, "uptime": 99999,
                "oui": "Tuya", "essid": "", "radio": "ng", "is_guest": False}]
    e = build(clients, {}, w, ha, {}, set(), ["Living Room"])[0]
    assert e["ha"]["area"] == "Living Room" and e["room"] == "Living Room"
    cfg = Config()
    cfg.anchors = [Anchor("10:20:30:00:00:99", "LED Strip", "Office")]
    assert _subset(cfg, ha)["10:20:30:00:00:99"]["area"] == "Living Room"    # its room follows HA too


def test_a_mac_device_takes_its_room_from_its_mac_less_twin():
    from mira.homeassistant import merge_devices
    ha = merge_devices([{"mac": "10:20:30:00:00:98", "name": "LED Strip", "area": ""},            # UniFi tracker
                        {"mac": "", "name": "LED Strip", "area": "Living Room", "maker": "Tuya"}])  # Tuya Local
    assert ha["10:20:30:00:00:98"]["area"] == "Living Room"
