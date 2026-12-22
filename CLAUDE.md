# MIRA

- **Check**: `tools/check.sh` (JS syntax, ruff, pytest in Docker; extra args go to pytest). The pre-commit hook runs it.
- **Deploy**: `cd ~/docker && docker compose up -d --build mira`. The live compose file is `~/docker/docker-compose.yaml`;
  `docker-compose.yml` in this repo is the standalone example. Logs: `docker logs mira`.
- **Release**: write the `addon/CHANGELOG.md` entry, then `tools/release.sh <x.y.z> "<summary>" [trailer lines]`
  (sets both versions, checks, commits as the public identity, tags, pushes).
- **Browser check**: `tools/smoke/smoke.mjs` (read-only; setup notes at its top).
- **Live app is read-only**: probe the running MIRA with GET requests only. Its POST routes act on the home
  (calibrate starts a real calibration, config and layout overwrite files): test those through `mira.web.handle()`
  in `tests/`.
- **Module map**: README.md, "Development". Review rules: `CODING_STANDARDS.md`.
