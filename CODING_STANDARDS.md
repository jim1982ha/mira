# Coding standards

Read when reviewing a change. Mechanical rules live in `ruff.toml` and the tests; these are the judgement calls.

## The server decides, the browser draws

Room states, device and sensor verdicts, explanations, wording, thresholds and comparison rules (such as whether
two room names are the same room) are computed in Python and sent to the dashboard. The JavaScript renders what it
receives. In a diff, flag JavaScript that derives a state, a sentence, a cut-off or a rule from raw numbers when the
server already holds the inputs: move it to the module that owns the concept (`roomstate.py`, `devicestate.py`,
`roomsync.py`, `history.advise`). Comparing unsaved form input in the browser is fine; use the shared helper
(`sameRoom` in `common.js`) that mirrors the Python rule.

## One home per concept

- Settings the dashboard edits: one `Option` in `mira/options.py`. Defaults come from it (`opt(...)`).
- Home Assistant access: `mira/homeassistant.py` only.
- Input patterns (MAC, entity id): `options.PATTERNS`, sent to the screen.
- A new route: `@route` in `mira/web.py`, tested through `handle()`.

## One look for lists

Every list on every screen is groups of rows, with no lines between them: distance divides. A group's title is a quiet
heading (`.grp`) in the side panels and the plan editor, or the title inside its glass card (`.band` on a `.blk`) in
Settings. A row is a name, its detail in small under it, and its state or control on the right; the whole row answers the
pointer. A detail that repeats from row to row (what a device is, how it was placed, that it works) is an icon (`devIcon` in
`common.js`), explained in the title's (i). An explanation that isn't needed at every visit goes behind an (i) beside the name (`helpTip` in `common.js`).
What is chosen, or asks to be pressed, is `--solid`. A change to that look is made in the shared classes and checked on
every Settings page, every side panel and the plan editor, dark, light and on a phone.

## Secrets

Passwords and tokens come from the environment (`.env`). They are reported as set / not set, and never written to
`config.yaml`, logs or API responses.

## Tests through the interface

New behaviour is tested through the module's interface (`Engine.tick`, `web.handle`, `History`, `settings.apply`),
with the fakes in `tests/fakes.py`, rather than through private helpers.
