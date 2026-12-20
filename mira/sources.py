"""Data sources: where per-client signal readings come from.

Each source returns {mac: Reading}. `counter` is a packet/byte counter used to
tell a fresh reading from a stale repeat (a repeated stale value would fake a
"quiet" room).
"""
from __future__ import annotations

import json
import logging
import os
import math
import random
import re
import time
from dataclasses import dataclass
from typing import Protocol

log = logging.getLogger(__name__)


@dataclass
class Reading:
    rssi: float
    counter: int | None = None
    name: str = ""
    ip: str = ""
    ap: str = ""            # MAC (or SSH host) of the radio that heard the client


@dataclass
class Radio:
    """A WiFi radio clients connect to: an access point or a gateway with WiFi (UDR, UDM...)."""
    mac: str
    name: str = ""
    model: str = ""
    kind: str = "ap"         # "ap" | "gateway"


class Source(Protocol):
    """Every source polls client readings and lists the Wi-Fi radios clients connect to
    (access points / gateways; may stay empty)."""
    radios: dict[str, "Radio"]

    def poll(self) -> dict[str, Reading]: ...


# ---------------------------------------------------------------------------
# Parsers (pure functions, unit-tested)
# ---------------------------------------------------------------------------

_STATION_RE = re.compile(r"^Station\s+([0-9a-fA-F:]{17})", re.M)


def parse_iw_station_dump(text: str) -> dict[str, Reading]:
    """Parse `iw dev <if> station dump` output (any number of interfaces)."""
    out: dict[str, Reading] = {}
    blocks = _STATION_RE.split(text)
    # split gives [pre, mac1, body1, mac2, body2, ...]
    for i in range(1, len(blocks) - 1, 2):
        mac = blocks[i].lower()
        body = blocks[i + 1]
        m = re.search(r"^\s*signal:\s*(-?\d+)", body, re.M)
        if not m:
            continue
        c = re.search(r"^\s*rx packets:\s*(\d+)", body, re.M)
        out[mac] = Reading(rssi=float(m.group(1)), counter=int(c.group(1)) if c else None)
    return out


def parse_mca_dump(text: str) -> dict[str, Reading]:
    """Parse UniFi `mca-dump` JSON (vap_table[].sta_table[])."""
    out: dict[str, Reading] = {}
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return out
    for vap in data.get("vap_table", []) or []:
        for sta in vap.get("sta_table", []) or []:
            mac = str(sta.get("mac", "")).lower()
            if not mac:
                continue
            rssi = _signal_from_unifi(sta)
            if rssi is None:
                continue
            counter = sta.get("rx_packets", sta.get("rx_bytes"))
            out[mac] = Reading(rssi=rssi, counter=int(counter) if counter is not None else None,
                               name=sta.get("hostname", ""))
    return out


def _signal_from_unifi(d: dict) -> float | None:
    if isinstance(d.get("signal"), (int, float)):
        return float(d["signal"])
    # UniFi's "rssi" is a positive number relative to a -95 dBm noise floor.
    if isinstance(d.get("rssi"), (int, float)):
        r = float(d["rssi"])
        return r - 95.0 if r > 0 else r
    return None


BANDS = {"ng": "2.4 GHz", "na": "5 GHz", "6e": "6 GHz"}


def parse_wifi_clients(payload: dict) -> list[dict]:
    """UniFi /stat/sta as one record per Wi-Fi client (wired skipped), signal in dBm:
    {mac, name, hostname, ip, ap, essid, band, signal, uptime_s, oui}. For device discovery."""
    out = []
    for c in payload.get("data", []) or []:
        mac = str(c.get("mac", "")).lower()
        if c.get("is_wired") or not mac:
            continue
        out.append({"mac": mac, "name": c.get("name") or "", "hostname": c.get("hostname") or "", "ip": c.get("ip") or "",
                    "ap": str(c.get("ap_mac") or "").lower(), "essid": c.get("essid") or "",
                    "band": BANDS.get(c.get("radio"), c.get("radio") or ""), "signal": _signal_from_unifi(c),
                    "uptime_s": c.get("uptime"), "oui": c.get("oui") or ""})
    return out


def parse_stat_sta(payload: dict) -> dict[str, Reading]:
    """Parse UniFi Network /stat/sta response."""
    out: dict[str, Reading] = {}
    for c in payload.get("data", []) or []:
        if c.get("is_wired"):
            continue
        mac = str(c.get("mac", "")).lower()
        rssi = _signal_from_unifi(c)
        if not mac or rssi is None:
            continue
        counter = c.get("rx_packets", c.get("rx_bytes"))
        out[mac] = Reading(rssi=rssi, counter=int(counter) if counter is not None else None,
                           name=c.get("name") or c.get("hostname") or "", ip=c.get("ip") or "",
                           ap=str(c.get("ap_mac") or "").lower())
    return out


GATEWAY_TYPES = {"udm", "uxg", "ugw"}


def parse_stat_device(payload: dict) -> dict[str, Radio]:
    """Parse UniFi Network /stat/device: every device with WiFi radios
    (access points, and gateways with built-in WiFi like the UDR / UDM / UX)."""
    out: dict[str, Radio] = {}
    for d in payload.get("data", []) or []:
        mac = str(d.get("mac", "")).lower()
        if not mac or not (d.get("radio_table") or d.get("type") == "uap"):
            continue
        kind = "gateway" if d.get("type") in GATEWAY_TYPES else "ap"
        out[mac] = Radio(mac=mac, name=d.get("name") or d.get("model") or mac,
                         model=str(d.get("model") or ""), kind=kind)
    return out


# ---------------------------------------------------------------------------
# UniFi Network API (works out of the box, slower refresh)
# ---------------------------------------------------------------------------

def parse_ap_links(rogue: dict, devices: dict) -> list[dict]:
    """How the access points hear each other (troubleshooting, to judge them as sensing links):
    each AP's neighbour scan (/stat/rogueap) entries that are one of our own APs' networks, and
    each wireless (mesh) uplink from /stat/device. rssi in dBm; seen = when UniFi last updated it."""
    devs = [d for d in (devices or {}).get("data", []) if d.get("mac")]
    name = {d["mac"].lower(): d.get("name") or d.get("model") or d["mac"] for d in devs}
    owner, mid = {}, {}                                   # BSSID -> the AP that sends it; its middle 4 bytes -> the AP
    for d in devs:
        m = d["mac"].lower()
        mid[m[3:14]] = m
        for v in d.get("vap_table") or []:
            if v.get("bssid"):
                owner[v["bssid"].lower()] = m
                mid[v["bssid"].lower()[3:14]] = m
    out = []
    for e in (rogue or {}).get("data", []):
        b, by = (e.get("bssid") or "").lower(), (e.get("ap_mac") or "").lower()
        # UniFi derives each network's BSSID from the AP's MAC (first and last byte changed):
        # one of ours that the device list doesn't name exactly still has the AP's middle bytes
        src = owner.get(b) or mid.get(b[3:14])
        if src and by in name and src != by:
            owner[b] = src
            rssi = e.get("rssi")
            rssi = (rssi - 95) if isinstance(rssi, (int, float)) and rssi > 0 else rssi   # UniFi gives dB above -95
            out.append({"kind": "scan", "by": name[by], "heard": name[owner[b]], "bssid": b,
                        "band": e.get("band") or e.get("radio"), "channel": e.get("channel"), "rssi": rssi,
                        "signal": e.get("signal"), "seen": e.get("last_seen")})
    for d in devs:
        up = d.get("uplink") or {}
        if up.get("type") == "wireless":
            to = (up.get("uplink_mac") or "").lower()
            out.append({"kind": "mesh", "by": name[d["mac"].lower()], "heard": name.get(to, to),
                        "rssi": up.get("signal") if up.get("signal") is not None else up.get("rssi"), "seen": d.get("last_seen")})
    return out


def ap_scan_summary(rogue: dict, devices: dict) -> dict:
    """What UniFi's neighbour scans hold at all, to tell 'our access points are not in them'
    from 'MIRA did not recognise them': entries, those on one of our network names, wireless uplinks."""
    devs = [d for d in (devices or {}).get("data", []) if d.get("mac")]
    ours = {v.get("essid") for d in devs for v in d.get("vap_table") or [] if v.get("essid")}
    scans = (rogue or {}).get("data", [])
    by_ap: dict[str, int] = {}
    for e in scans:
        by_ap[e.get("ap_mac") or "?"] = by_ap.get(e.get("ap_mac") or "?", 0) + 1
    return {"access_points": len(devs), "scan_entries": len(scans), "scanning_aps": len(by_ap),
            "on_our_network_names": sum(1 for e in scans if e.get("essid") in ours),
            "wireless_uplinks": sum(1 for d in devs if (d.get("uplink") or {}).get("type") == "wireless")}


class UnifiApiSource:
    def __init__(self, cfg, session=None):
        """`session` is a requests.Session-like object; tests pass a fake."""
        self.cfg = cfg
        self.base = f"https://{cfg.host}"
        if session is None:
            import requests
            import urllib3
            session = requests.Session()
            if not cfg.verify_ssl:
                urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
        self.s = session
        self.s.verify = cfg.verify_ssl
        self._logged_in = False
        self.radios: dict[str, Radio] = {}
        self._radios_t = 0.0

    def _get(self, path: str):
        if not self._logged_in:
            self._login()
        url = f"{self.base}/proxy/network/api/s/{self.cfg.site}/{path}"
        r = self.s.get(url, timeout=10, verify=self.cfg.verify_ssl)
        if r.status_code == 401:
            self._logged_in = False
            self._login()
            r = self.s.get(url, timeout=10, verify=self.cfg.verify_ssl)
        r.raise_for_status()
        return r.json()

    def _refresh_radios(self):
        """Access points / WiFi gateways, refreshed every 5 minutes."""
        if time.time() - self._radios_t < 300:
            return
        self._radios_t = time.time()
        try:
            self.radios = parse_stat_device(self._get("stat/device"))
        except Exception as e:  # noqa: BLE001 - radios are optional, readings still work
            log.warning("Could not list UniFi access points: %s", e)

    def _login(self):
        r = self.s.post(f"{self.base}/api/auth/login",
                        json={"username": self.cfg.username, "password": self.cfg.password,
                              "remember": True}, timeout=10, verify=self.cfg.verify_ssl)
        r.raise_for_status()
        token = r.headers.get("x-csrf-token") or r.headers.get("X-CSRF-Token")
        if token:
            self.s.headers["x-csrf-token"] = token
        self._logged_in = True
        log.info("Logged in to UniFi OS at %s", self.cfg.host)

    def poll(self) -> dict[str, Reading]:
        readings = parse_stat_sta(self._get("stat/sta"))
        self._refresh_radios()
        return readings

    def ap_links(self) -> tuple[list[dict], dict]:
        rogue, devices = self._get("stat/rogueap"), self._get("stat/device")
        return parse_ap_links(rogue, devices), ap_scan_summary(rogue, devices)

    def clients_and_radios(self) -> tuple[list[dict], dict[str, Radio]]:
        """Wi-Fi client records (parse_wifi_clients) and the access points, for device discovery."""
        return parse_wifi_clients(self._get("stat/sta")), parse_stat_device(self._get("stat/device"))


# ---------------------------------------------------------------------------
# SSH into the UDR (experimental, much faster refresh if it works)
# ---------------------------------------------------------------------------

IW_CMD = "for i in $(iw dev 2>/dev/null | awk '/Interface/{print $2}'); do iw dev $i station dump; done"


class SshSource:
    """Polls every host in `ssh.hosts` (gateway with WiFi and/or access points)."""

    def __init__(self, cfg):
        hosts = list(getattr(cfg, "hosts", None) or []) or [cfg.host]
        self.hosts = [_SshHost(cfg, h) for h in hosts]
        self.radios: dict[str, Radio] = {h.host: Radio(mac=h.host, name=h.name, kind="ap") for h in self.hosts}

    def run(self, cmd: str, timeout: float = 10) -> str:
        return self.hosts[0].run(cmd, timeout)

    def poll(self) -> dict[str, Reading]:
        out: dict[str, Reading] = {}
        errors = []
        for h in self.hosts:
            try:
                for mac, r in h.poll().items():
                    r.ap = h.host
                    if mac not in out or r.rssi > out[mac].rssi:   # roaming overlap: keep the radio it's on
                        out[mac] = r
            except Exception as e:  # noqa: BLE001
                errors.append(f"{h.host}: {e}")
        if errors and len(errors) == len(self.hosts):
            raise RuntimeError("; ".join(errors))
        for e in errors:
            log.warning("SSH poll failed for %s", e)
        return out


class _SshHost:
    """One SSH target. `host` is an address, or a dict
    {host, name, username, password, key_file} to override the shared settings
    (access points usually use the "Device SSH Authentication" login, not root)."""

    def __init__(self, cfg, host):
        import paramiko

        self.cfg = cfg
        o = host if isinstance(host, dict) else {"host": str(host)}
        self.host = str(o["host"])
        self.name = str(o.get("name") or self.host)
        self.username = o.get("username") or cfg.username
        self.password = o.get("password") or os.environ.get(str(o.get("password_env") or ""), "") or cfg.password
        self.key_file = o.get("key_file") or cfg.key_file
        self.client = paramiko.SSHClient()
        self.client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        self._connected = False
        self._mode: str | None = None if cfg.command == "auto" else "custom"

    def _connect(self):
        kw = dict(hostname=self.host, port=self.cfg.port, username=self.username,
                  timeout=10, allow_agent=False, look_for_keys=False)
        if self.key_file:
            kw["key_filename"] = self.key_file
        else:
            kw["password"] = self.password
        self.client.connect(**kw)
        self._connected = True

    def run(self, cmd: str, timeout: float = 10) -> str:
        if not self._connected:
            self._connect()
        try:
            _, stdout, _ = self.client.exec_command(cmd, timeout=timeout)
            return stdout.read().decode(errors="replace")
        except Exception:
            self._connected = False
            raise

    def _detect(self):
        if self.run("command -v iw").strip():
            readings = parse_iw_station_dump(self.run(IW_CMD))
            if readings:
                self._mode = "iw"
                log.info("SSH source %s: using iw station dump", self.host)
                return
        if self.run("command -v mca-dump").strip():
            self._mode = "mca"
            log.info("SSH source %s: using mca-dump", self.host)
            return
        raise RuntimeError(f"No usable station-stats command found on {self.host} "
                           "(run `mira probe` for details)")

    def poll(self) -> dict[str, Reading]:
        if self._mode is None:
            self._detect()
        if self._mode == "iw":
            return parse_iw_station_dump(self.run(IW_CMD))
        if self._mode == "mca":
            return parse_mca_dump(self.run("mca-dump"))
        text = self.run(self.cfg.command)
        return parse_iw_station_dump(text) or parse_mca_dump(text)


# ---------------------------------------------------------------------------
# Simulator (for testing the pipeline without a UDR)
# ---------------------------------------------------------------------------

class SimulatorSource:
    """Fake anchors: quiet noise, with periodic 'someone walks by' episodes."""

    def __init__(self, anchors, period_s: float = 120.0, active_s: float = 40.0, seed: int = 1):
        self.anchors = anchors
        self.period_s = period_s
        self.active_s = active_s
        self.rng = random.Random(seed)
        self.t0 = time.time()
        self.counter = 0
        self.base = {a.mac: -55.0 - 8 * i for i, a in enumerate(anchors)}
        self.clock = time.time  # overridable in tests
        # MIRA_SIM_APS=3 fakes a gateway without WiFi + 3 access points (multi-AP homes)
        n = int(os.environ.get("MIRA_SIM_APS", "0") or 0)
        self.radios = {f"aa:00:00:00:00:{i:02x}": Radio(mac=f"aa:00:00:00:00:{i:02x}", name=f"U7 Pro {i + 1}", model="U7PRO")
                       for i in range(n)}
        keys = list(self.radios)
        self.ap_of = {a.mac: keys[i % len(keys)] if keys else "" for i, a in enumerate(anchors)}

    def active_zone(self, t: float) -> str | None:
        phase = (t - self.t0) % self.period_s
        if phase >= self.period_s - self.active_s:
            zones = sorted({a.zone for a in self.anchors})
            idx = int((t - self.t0) // self.period_s) % len(zones)
            return zones[idx]
        return None

    def poll(self) -> dict[str, Reading]:
        t = self.clock()
        self.counter += 10
        zone = self.active_zone(t)
        out = {}
        for a in self.anchors:
            v = self.base[a.mac] + self.rng.gauss(0, 0.6)
            if zone == a.zone:
                # body in the path: multipath swings + some attenuation
                v += -3 + 4 * math.sin(t * 1.7) + self.rng.gauss(0, 2.5)
            out[a.mac] = Reading(rssi=float(round(v)), counter=self.counter, name=a.name, ap=self.ap_of[a.mac])
        return out


# every source MIRA can read, with the name the dashboard shows
SOURCES = {
    "api": ("UniFi API", lambda cfg: UnifiApiSource(cfg.unifi)),
    "ssh": ("SSH", lambda cfg: SshSource(cfg.ssh)),
    "simulator": ("Simulator", lambda cfg: SimulatorSource(cfg.anchors)),
}


def make_source(cfg) -> Source:
    if cfg.source not in SOURCES:
        raise ValueError(f"Unknown source: {cfg.source}")
    return SOURCES[cfg.source][1](cfg)
