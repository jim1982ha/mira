"""What each Wi-Fi device and each sensor is doing, in plain words: the one place that decides.

`annotate(state)` adds a `verdict` {level, label, text} to every anchor and every sensor
of an evaluated state, and `now` (what the sensor says, e.g. "sees someone") to every
sensor. The dashboard only draws them. The reading-rate cut-offs
are shared with device discovery (discover.recommend).
"""
from __future__ import annotations

MIN_RATE = 1.0        # new readings a minute below which a device only shows slow, coarse presence
GOOD_RATE = 2.0       # ... at or above which it is a good anchor


def duration(s: float) -> str:
    m = s / 60
    return f"{round(m, 1):g} min" if m >= 1 else f"{round(s)} s"


def span(s: float) -> str:
    """How long something lasted, as said aloud: "18 min", "2 h 42 min"."""
    m = max(1, round(s / 60))
    return f"{m} min" if m < 60 else f"{m // 60} h" + (f" {m % 60} min" if m % 60 else "")


def _v(level: str, label: str, text: str) -> dict:
    return {"level": level, "label": label, "text": text}


def anchor_verdict(a: dict, det: dict, threshold: float, multi_ap: bool) -> dict:
    """`a` is one anchor of the state; `det` the state's detector timings."""
    window = det.get("window_s") or 0
    stale = max(180.0, window)
    if a.get("age") is not None and a["age"] > stale:
        return _v("bad", "No new readings", f"Not heard for {duration(a['age'])}. Is it on and connected to the Wi-Fi?")
    if a.get("age") is None and not a.get("n"):
        return _v("bad", "Not seen", "The router hasn't reported this device since MIRA started. Check the MAC address.")
    if a.get("flat"):
        return _v("bad", "Signal never changes", "Its signal hasn't moved in over an hour, so nobody walks between it and "
                  "the router: it can't see anyone. Move it so the room is between it and the router, or remove it.")
    if a.get("rate") is not None and a["rate"] < MIN_RATE:
        return _v("warn", "Too few readings", f"Only {a['rate']:g} new readings a minute: it can only show slow, coarse presence.")
    if a.get("std") is None:
        return _v("info", "Collecting readings",
                  f"It needs {det.get('min_samples') or 'a few'} readings in its {duration(window)} window before it can score.")
    if a.get("base_std") is None:
        return _v("info", "Learning", f"No empty-room baseline yet. Calibrate, or wait about {duration(det.get('learn_s') or 600)}.")
    if multi_ap and a.get("roams"):
        return _v("warn", f"Switched access point {a['roams']}×",
                  "Each switch restarts its window. If it keeps switching, lock it to one access point in UniFi.")
    score = a.get("score") or 0.0
    if score >= threshold and not a.get("counts", True):
        why = ("Its signal is weak, so it only backs up a room that something else flagged." if a.get("weak") else
               "One device must change more than that to count by itself, unless another sign in its room agrees.")
        return _v("stir", "Changing", f"Its signal is changing, but not enough to count as movement (score {score:.1f}, "
                  f"threshold {threshold:.1f}). {why}")
    if score >= threshold:
        return _v("hot", "Disturbed now", f"Score {score:.1f} is over the threshold {threshold:.1f}: something is moving in its path.")
    return _v("ok", "Working", f"Score {score:.1f} (threshold {threshold:.1f}).")


def sensor_now(n: dict) -> str:
    """What a sensor says now, as a short phrase ("ESP32 sees someone")."""
    if n.get("missing"):
        return "entity not found in Home Assistant"
    if not n.get("online"):
        return "offline"
    if n.get("waiting") and n.get("chatter"):
        return "keeps firing with nothing else agreeing: counts only with another sign"
    if n.get("waiting"):
        return "a blip, waiting for a second sign"
    if n.get("moving"):
        return "sees movement"
    if n.get("motion"):
        return "sees someone" if n.get("kind") == "radar" else "detects motion"
    return "sees nobody" if n.get("kind") == "radar" else "no motion"


def sensor_verdict(n: dict, stale_s: float) -> dict:
    if n.get("missing"):
        return _v("bad", "Entity not found", f"Home Assistant has no entity {', '.join(n['missing'])}. "
                  "Fix the id in Settings (it suggests the right one).")
    if not n.get("online"):
        return _v("bad", "Offline", f"No update from Home Assistant in the last {round(stale_s)} s.")
    if n.get("wifi_issue") and n.get("kind") != "radar":
        return _v("warn", "Wi-Fi sensing paused", f"It {n['wifi_issue']}: ignored until it recovers.")
    return _v("hot" if n.get("moving") or n.get("motion") else "ok", "Working", f"Now: {sensor_now(n)}.")


def device_verdict(wifi: dict, sensor: dict | None) -> dict:
    """One verdict for one physical device: its Wi-Fi signal's, and its sensor's when it is also
    a sensor board. The same device is never reported twice."""
    if not sensor:
        return wifi
    w, s = wifi["level"] == "bad", sensor["level"] == "bad"
    if w and s:
        return _v("bad", "Offline", "Neither the router nor Home Assistant hears it. Is it plugged in and on the Wi-Fi?")
    if s:
        return _v("bad", f"Sensor: {sensor['label'][0].lower()}{sensor['label'][1:]}", f"{sensor['text']} Its Wi-Fi signal still counts.")
    if w:
        return _v("bad", wifi["label"], f"{wifi['text']} Its sensor still answers.")
    return wifi


def annotate(state: dict) -> dict:
    """Add `verdict` to every anchor and sensor, `now` to every sensor, `device` (the verdict of the
    whole device, sensor included) to every anchor, and `attention` (how many devices need a look)
    to an evaluated state (needs state['detector'], state['threshold'] and state['radios'])."""
    det, thr = state.get("detector") or {}, float(state.get("threshold") or 0)
    multi_ap = len(state.get("radios") or {}) > 1
    for a in state.get("anchors", {}).values():
        a["verdict"] = anchor_verdict(a, det, thr, multi_ap)
    for n in (state.get("csi") or {}).values():
        n["verdict"] = sensor_verdict(n, det.get("sensor_stale_s") or 30)
        n["now"] = sensor_now(n)
    boards = {n.get("mac"): n for n in (state.get("csi") or {}).values() if n.get("on_device")}
    for mac, a in state.get("anchors", {}).items():
        a["device"] = device_verdict(a["verdict"], (boards.get(mac) or {}).get("verdict"))
    state["attention"] = (
        sum(a["device"]["level"] in ("bad", "warn") for a in state.get("anchors", {}).values())
        + sum(n["verdict"]["level"] == "bad" for n in (state.get("csi") or {}).values() if not n.get("on_device")))
    return state
