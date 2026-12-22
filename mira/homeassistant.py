"""The one way MIRA talks to Home Assistant (REST API, long-lived token).

Everything that needs Home Assistant goes through a `HomeAssistant`:
  * `read(entity)`   - one entity's state, for the sensor reader (every second);
  * `entities()`     - binary_sensor / sensor ids, to check ids typed in Settings;
  * `devices()`      - every device with a MAC: name, area, floor, maker, model and
                       its binary sensors and sensors, for room sync and device discovery.
Answers are cached per call kind; errors are raised as `HaError` subclasses so
callers can tell "not configured", "token refused" and "entity missing" apart.
"""
from __future__ import annotations

import threading
import time

ENTITY_TIMEOUT_S = 5
HISTORY_TIMEOUT_S = 10
LIST_TIMEOUT_S = 10
ENTITIES_TTL_S = 60.0
DEVICES_TTL_S = 120.0


class HaError(Exception):
    """Home Assistant could not answer."""


class NotConfigured(HaError):
    def __init__(self):
        super().__init__("Home Assistant is not configured (homeassistant.url / HA_TOKEN)")


class AuthRefused(HaError):
    def __init__(self):
        super().__init__("Home Assistant refused the token (HTTP 401): check HA_TOKEN")


class EntityMissing(HaError):
    def __init__(self, entity: str):
        super().__init__(f"Home Assistant entity not found: {entity}")
        self.entity = entity


# mac -> device; one template call instead of one request per device
DEVICES_TEMPLATE = r"""{%- set ns = namespace(out=[], seen=[]) -%}
{%- for s in states -%}
  {%- set d = device_id(s.entity_id) -%}
  {%- if d and d not in ns.seen -%}
    {%- set ns.seen = ns.seen + [d] -%}
    {%- set macs = (device_attr(d, 'connections') or []) | selectattr(0, 'eq', 'mac') | map(attribute=1) | list -%}
    {%- set name = device_attr(d, 'name_by_user') or device_attr(d, 'name') or '' -%}
    {%- if macs or name -%}
      {%- set bs = namespace(l=[]) -%}
      {%- set ss = namespace(l=[]) -%}
      {%- for e in device_entities(d) if e.startswith('binary_sensor.') -%}
        {%- set bs.l = bs.l + [[e, state_attr(e, 'device_class') or '']] -%}
      {%- endfor -%}
      {%- for e in device_entities(d) if e.startswith('sensor.') -%}
        {%- set ss.l = ss.l + [[e, state_attr(e, 'unit_of_measurement') or '']] -%}
      {%- endfor -%}
      {%- set ea = device_entities(d) | map('area_id') | select | list -%}
      {%- set aid = area_id(d) or (ea | first if ea else none) -%}
      {%- set ns.out = ns.out + [{'mac': (macs[0] | lower) if macs else '', 'name': name,
          'area': (area_name(aid) if aid else '') or '', 'floor': (floor_name(aid) if aid else '') or '',
          'model': device_attr(d, 'model') or '', 'maker': device_attr(d, 'manufacturer') or '',
          'binary': bs.l, 'sensors': ss.l}] -%}
    {%- endif -%}
  {%- endif -%}
{%- endfor -%}
{{ ns.out | tojson }}"""


# every device's entities, to find a MIRA device in a 3D model that places one of them
GROUPS_TEMPLATE = r"""{%- set ns = namespace(out=[], seen=[]) -%}
{%- for s in states -%}
  {%- set d = device_id(s.entity_id) -%}
  {%- if d and d not in ns.seen -%}
    {%- set ns.seen = ns.seen + [d] -%}
    {%- set macs = (device_attr(d, 'connections') or []) | selectattr(0, 'eq', 'mac') | map(attribute=1) | list -%}
    {%- set ns.out = ns.out + [{'mac': (macs[0] | lower) if macs else '', 'e': device_entities(d) | list,
        'name': device_attr(d, 'name_by_user') or device_attr(d, 'name') or ''}] -%}
  {%- endif -%}
{%- endfor -%}
{{ ns.out | tojson }}"""


def sensor_entity_ids(sensor: dict | None) -> list[str]:
    """The entity ids a sensor set-up reads (its *_entity fields and target pairs)."""
    s = sensor or {}
    out = [str(v) for k, v in s.items() if k.endswith("_entity") and v]
    out += str(s.get("target_entities") or "").replace(",", " ").split()
    return out


def device_entities_for(devices: list[dict], sensors: list[dict], groups: list[dict], aps=()) -> dict:
    """For each of MIRA's devices (by MAC) and stand-alone sensors (by name): every entity
    of its Home Assistant device, its own sensor entities first, and under "names" the
    names it goes by (MIRA's, Home Assistant's), for models that place it under its name.
    A Wi-Fi device is its HA device by MAC, plus a MAC-less HA device of the same name (a
    Tuya Local twin, as in merge_devices); a sensor is the HA device holding one of the
    entities it reads."""
    by_mac: dict[str, list[str]] = {}
    names_of_mac: dict[str, list[str]] = {}
    by_ent: dict[str, list[str]] = {}
    name_of_ent: dict[str, str] = {}
    by_name: dict[str, list[str]] = {}
    for g in groups:
        ents = [str(e) for e in g.get("e") or []]
        nm = str(g.get("name") or "")
        if g.get("mac"):
            by_mac.setdefault(str(g["mac"]).lower(), []).extend(ents)
            names_of_mac.setdefault(str(g["mac"]).lower(), []).append(nm)
        elif nm:
            by_name.setdefault(name_key(nm), []).extend(ents)
        for e in ents:
            by_ent.setdefault(e, ents)
            name_of_ent.setdefault(e, nm)

    def merged(own: list[str], more: list[str]) -> list[str]:
        return list(dict.fromkeys([*own, *more]))

    def of_sensor(own: list[str]) -> list[str]:
        return [e for x in own for e in by_ent.get(x, [])]
    out = {"anchors": {}, "sensors": {}, "aps": {}, "names": {"anchors": {}, "sensors": {}}}
    for mac in aps:                                   # access points HA knows (UniFi integration)
        if by_mac.get(str(mac).lower()):
            out["aps"][str(mac).lower()] = list(dict.fromkeys(by_mac[str(mac).lower()]))
    for d in devices:
        mac = str(d.get("mac") or "").lower()
        own = sensor_entity_ids(d.get("sensor"))
        names = list(dict.fromkeys(n for n in [str(d.get("name") or ""), *names_of_mac.get(mac, [])] if n))
        twins = [e for n in names for e in by_name.get(name_key(n), [])]
        ents = merged(own, by_mac.get(mac, []) + of_sensor(own) + twins)
        if mac and ents:
            out["anchors"][mac] = ents
        if mac and names:
            out["names"]["anchors"][mac] = names
    for s in sensors:
        own = sensor_entity_ids(s.get("sensor"))
        ents = merged(own, of_sensor(own))
        if s.get("name") and ents:
            out["sensors"][s["name"]] = ents
        if s.get("name"):
            out["names"]["sensors"][s["name"]] = list(dict.fromkeys(n for n in [s["name"], *(name_of_ent.get(x, "") for x in own)] if n))
    return out


def name_key(name: str) -> str:
    """Key of a Home Assistant device known only by its name (see merge_devices)."""
    return "name:" + " ".join(str(name).lower().split())


def merge_devices(rows: list[dict]) -> dict[str, dict]:
    """mac -> device. Several HA devices can share a MAC (an ESPHome device and its UniFi
    tracker): merged into one, the first non-empty value of each field kept.
    Devices HA knows without a MAC (Tuya Local, many hubs and cloud integrations) are kept
    under name_key(name), when that name is unique, so a Wi-Fi client of the same name
    can still be matched; their area may come from their entities."""
    out: dict[str, dict] = {}
    named: dict[str, dict | None] = {}
    for d in rows:
        if not d.get("mac"):
            k = name_key(d.get("name") or "")
            if k != "name:":
                named[k] = None if k in named else d          # two devices with one name: neither
            continue
        cur = out.get(d["mac"])
        if cur is None:
            out[d["mac"]] = {**d, "binary": list(d.get("binary") or []), "sensors": list(d.get("sensors") or [])}
            continue
        for k in ("name", "area", "floor", "model", "maker"):
            if not cur.get(k) and d.get(k):
                cur[k] = d[k]
        have = {e for e, _ in cur["binary"]}
        cur["binary"] += [b for b in d.get("binary") or [] if b[0] not in have]
        have = {e for e, _ in cur["sensors"]}
        cur["sensors"] += [x for x in d.get("sensors") or [] if x[0] not in have]
    for d in out.values():                                    # a MAC device without a room (a UniFi tracker)
        twin = named.get(name_key(d.get("name") or ""))       # takes it from its MAC-less twin (Tuya Local)
        if twin:
            for k in ("area", "floor", "model", "maker"):
                if not d.get(k) and twin.get(k):
                    d[k] = twin[k]
    known = {name_key(d.get("name") or "") for d in out.values()}
    for k, d in named.items():
        if d is not None and k not in known:
            out[k] = {**d, "binary": list(d.get("binary") or []), "sensors": list(d.get("sensors") or [])}
    return out


class HomeAssistant:
    def __init__(self, cfg, session=None, clock=time.time):
        """`cfg` has url, token, verify_ssl. `session` is a requests.Session-like object
        (tests pass a fake); `clock` is used for the caches."""
        self.url = (cfg.url or "").rstrip("/")
        self.configured = bool(cfg.url and cfg.token)
        self.verify = cfg.verify_ssl
        self.clock = clock
        if session is None:
            import requests
            session = requests.Session()
        self.s = session
        if self.configured:
            self.s.headers["Authorization"] = f"Bearer {cfg.token}"
        self._cache: dict[str, tuple[float, object]] = {}
        self._lock = threading.Lock()

    # ---------------------------------------------------------------- calls
    def _call(self, method: str, path: str, timeout: float, **kw):
        if not self.configured:
            raise NotConfigured()
        try:
            r = self.s.request(method, self.url + path, timeout=timeout, verify=self.verify, **kw)
        except Exception as e:  # noqa: BLE001 - connection refused, timeout, DNS...
            raise HaError(f"Cannot reach Home Assistant at {self.url}: {e}") from e
        if r.status_code == 401:
            raise AuthRefused()
        return r

    def _cached(self, key: str, ttl: float, fetch, max_age: float | None):
        age = ttl if max_age is None else max_age
        with self._lock:
            hit = self._cache.get(key)
        if hit and self.clock() - hit[0] < age:
            return hit[1]
        val = fetch()
        with self._lock:
            self._cache[key] = (self.clock(), val)
        return val

    def read(self, entity: str) -> str | None:
        """The entity's state string. Raises EntityMissing (404), AuthRefused, HaError."""
        r = self._call("GET", f"/api/states/{entity}", ENTITY_TIMEOUT_S)
        if r.status_code == 404:
            raise EntityMissing(entity)
        if r.status_code >= 400:
            raise HaError(f"Home Assistant answered HTTP {r.status_code} for {entity}")
        return r.json().get("state")

    def history(self, entity_ids: list[str], since: float) -> dict[str, list[tuple[float, str]]]:
        """Each entity's recorded states since `since` (epoch s): {entity: [(time, state)]},
        oldest first; the first row is the state at `since`. Raises HaError."""
        from datetime import datetime, timezone
        start = datetime.fromtimestamp(since, timezone.utc).isoformat()
        r = self._call("GET", f"/api/history/period/{start}", HISTORY_TIMEOUT_S,
                       params={"filter_entity_id": ",".join(entity_ids), "minimal_response": "", "no_attributes": ""})
        if r.status_code >= 400:
            raise HaError(f"Home Assistant answered HTTP {r.status_code} for the history")
        out: dict[str, list[tuple[float, str]]] = {}
        for series in r.json() or []:
            if not series:
                continue
            eid = series[0].get("entity_id", "")
            rows = []
            for row in series:
                try:
                    rows.append((datetime.fromisoformat(str(row["last_changed"]).replace("Z", "+00:00")).timestamp(),
                                 str(row.get("state"))))
                except (KeyError, ValueError):
                    continue
            out[eid] = sorted(rows)
        return out

    def entities(self, max_age: float | None = None) -> list[dict]:
        """binary_sensor / sensor / event entities: [{id, name, state}], cached 60 s."""
        def fetch():
            r = self._call("GET", "/api/states", LIST_TIMEOUT_S)
            if r.status_code >= 400:
                raise HaError(f"Home Assistant answered HTTP {r.status_code}")
            return [{"id": e["entity_id"], "name": (e.get("attributes") or {}).get("friendly_name") or "",
                     "state": e.get("state")}
                    for e in r.json() if str(e.get("entity_id", "")).split(".")[0] in ("binary_sensor", "sensor", "event", "weather")]
        return self._cached("entities", ENTITIES_TTL_S, fetch, max_age)

    def devices(self, max_age: float | None = None) -> dict[str, dict]:
        """mac -> {mac, name, area, floor, model, maker, binary: [[entity, device_class]],
        sensors: [[entity, unit]]}, cached 120 s. Devices without a MAC are under
        name_key(name) (merge_devices)."""
        def fetch():
            r = self._call("POST", "/api/template", LIST_TIMEOUT_S, json={"template": DEVICES_TEMPLATE})
            if r.status_code >= 400:
                raise HaError(f"Home Assistant answered HTTP {r.status_code} to the device query")
            return merge_devices(r.json())
        return self._cached("devices", DEVICES_TTL_S, fetch, max_age)

    def entity_groups(self, max_age: float | None = None) -> list[dict]:
        """[{mac, e: [entity ids]}] for every Home Assistant device, cached like devices()."""
        def fetch():
            r = self._call("POST", "/api/template", LIST_TIMEOUT_S, json={"template": GROUPS_TEMPLATE})
            if r.status_code >= 400:
                raise HaError(f"Home Assistant answered HTTP {r.status_code} to the device query")
            return r.json()
        return self._cached("groups", DEVICES_TTL_S, fetch, max_age)
