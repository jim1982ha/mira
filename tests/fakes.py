"""In-memory stand-ins for the outside world, used across tests."""
from mira.homeassistant import EntityMissing, NotConfigured


class FakeHomeAssistant:
    """Same interface as mira.homeassistant.HomeAssistant, from dicts."""

    def __init__(self, devices=None, states=None, configured=True, fail=None, histories=None):
        self._devices = devices or {}
        self.histories = histories or {}   # entity -> [(time, state)]
        self.states = states or {}
        self.configured = configured
        self.fail = fail               # an exception to raise from every call (HA down)
        self.calls = 0

    def _check(self):
        self.calls += 1
        if not self.configured:
            raise NotConfigured()
        if self.fail:
            raise self.fail

    def read(self, entity):
        self._check()
        if entity not in self.states:
            raise EntityMissing(entity)
        return self.states[entity]

    def history(self, entity_ids, since):
        self._check()
        return {e: [r for r in self.histories.get(e, []) if r[0] >= since] for e in entity_ids if e in self.histories}

    def entities(self, max_age=None):
        self._check()
        return [{"id": e, "name": "", "state": v} for e, v in self.states.items()]

    def devices(self, max_age=None):
        self._check()
        return {m: {"mac": m, "name": "", "area": "", "floor": "", "model": "", "maker": "", "binary": [], **d}
                for m, d in self._devices.items()}
