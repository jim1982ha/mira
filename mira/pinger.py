"""Keep quiet anchors talking.

Idle IoT devices (IR blasters, purifiers) may send a packet only every few
seconds, so the UDR rarely gets a fresh signal reading. A steady ping from the
server makes each device answer ~2x/second; every reply is a frame the UDR
receives and measures. Traffic is tiny (~100 bytes per ping).
"""
from __future__ import annotations

import logging
import shutil
import subprocess

log = logging.getLogger(__name__)


class Pinger:
    def __init__(self, interval_s: float = 0.5):
        self.interval_s = max(0.2, interval_s)
        self.procs: dict[str, subprocess.Popen] = {}
        self.ping = shutil.which("ping")
        if not self.ping:
            log.warning("`ping` not found: anchor pinging disabled")

    def ensure(self, ips: set[str]):
        if not self.ping:
            return
        for ip in list(self.procs):
            if ip not in ips:
                self.procs.pop(ip).terminate()
        for ip in ips:
            p = self.procs.get(ip)
            if p is None or p.poll() is not None:
                if p is not None:
                    log.debug("ping to %s exited (%s), restarting", ip, p.returncode)
                self.procs[ip] = subprocess.Popen(
                    [self.ping, "-n", "-q", "-i", str(self.interval_s), ip],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                log.info("Pinging anchor %s every %.1fs", ip, self.interval_s)

    def close(self):
        for p in self.procs.values():
            p.terminate()
        self.procs.clear()
