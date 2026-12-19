"""Publish results to MQTT with Home Assistant discovery."""
from __future__ import annotations

import json
import logging
import re

log = logging.getLogger(__name__)


def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", s.lower()).strip("_")


# Every entity MIRA publishes, in one table: (scope, key, HA component, device_class or
# state_class, name pattern, value). Both the discovery messages and the state messages
# are generated from it, so a new entity is one line here.
onoff = lambda b: "ON" if b else "OFF"  # noqa: E731
ENTITIES = [
    ("zone", "motion", "binary_sensor", "motion", "{} WiFi motion", lambda zs: onoff(zs["motion"])),
    ("zone", "occupied", "binary_sensor", "occupancy", "{} WiFi occupied", lambda zs: onoff(zs["occupied"])),
    ("zone", "score", "sensor", None, "{} WiFi motion score", lambda zs: str(zs["score"])),
    ("phone", "", "binary_sensor", "presence", "{} on WiFi", onoff),
    ("home", "", "binary_sensor", "presence", "Anyone home (WiFi)", onoff),
]


def _topic(base: str, scope: str, key: str, name: str = "") -> str:
    return {"zone": f"{base}/zone/{slug(name)}/{key}", "phone": f"{base}/phone/{slug(name)}",
            "home": f"{base}/anyone_home"}[scope]


def _items(scope: str, zones, phones):
    return {"zone": zones, "phone": phones, "home": [""]}[scope]


def discovery_messages(cfg, zones: list[str], phones: list[str]) -> list[tuple[str, dict]]:
    """(topic, payload) pairs for Home Assistant MQTT discovery."""
    base, pre = cfg.base_topic, cfg.discovery_prefix
    device = {"identifiers": ["mira"], "name": "MIRA",
              "manufacturer": "MIRA", "model": "Motion & Indoor Radio Analytics"}
    msgs = []
    for scope, key, comp, cls, pattern, _ in ENTITIES:
        for name in _items(scope, zones, phones):
            uid = "_".join(x for x in ("mira", scope if scope == "phone" else "", slug(name), key) if x) \
                if scope != "home" else "mira_anyone_home"
            payload = {"name": pattern.format(name), "unique_id": uid, "state_topic": _topic(base, scope, key, name),
                       "device": device, "availability_topic": f"{base}/status"}
            if comp == "binary_sensor":
                payload.update(device_class=cls, payload_on="ON", payload_off="OFF")
            else:
                payload["state_class"] = "measurement"
            msgs.append((f"{pre}/{comp}/{uid}/config", payload))
    return msgs


def state_messages(cfg, state: dict) -> list[tuple[str, str]]:
    """(topic, value) for every entity, from one evaluated state."""
    base, msgs = cfg.base_topic, []
    for scope, key, _c, _d, _p, value in ENTITIES:
        if scope == "zone":
            msgs += [(_topic(base, scope, key, z), value(zs)) for z, zs in state["zones"].items()]
        elif scope == "phone":
            msgs += [(_topic(base, scope, key, p), value(v)) for p, v in state["phones"].items()]
        else:
            msgs.append((_topic(base, scope, key), value(state["anyone_home"])))
    return msgs


class MqttPublisher:
    def __init__(self, cfg, zones: list[str], phones: list[str]):
        import paho.mqtt.client as mqtt

        self.cfg = cfg
        self.zones, self.phones = zones, phones
        self.last: dict[str, str] = {}
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="mira")
        if cfg.username:
            self.client.username_pw_set(cfg.username, cfg.password)
        self.client.will_set(f"{cfg.base_topic}/status", "offline", retain=True)
        self.client.on_connect = self._on_connect
        self.client.connect_async(cfg.host, cfg.port, keepalive=60)
        self.client.loop_start()

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        log.info("MQTT connected (%s)", reason_code)
        for topic, payload in discovery_messages(self.cfg, self.zones, self.phones):
            client.publish(topic, json.dumps(payload), retain=True)
        client.publish(f"{self.cfg.base_topic}/status", "online", retain=True)
        self.last.clear()  # republish all states

    def publish(self, state: dict, force_scores: bool = False):
        for topic, payload in state_messages(self.cfg, state):
            is_score = topic.endswith("/score")
            if self.last.get(topic) != payload or (is_score and force_scores):
                self.client.publish(topic, payload, retain=not is_score)
                self.last[topic] = payload
        self.client.publish(f"{self.cfg.base_topic}/debug", json.dumps(state["anchors"]))

    def publish_event(self, event: dict):
        self.client.publish(f"{self.cfg.base_topic}/event", json.dumps(event))

    def close(self):
        self.client.publish(f"{self.cfg.base_topic}/status", "offline", retain=True)
        self.client.loop_stop()
        self.client.disconnect()
