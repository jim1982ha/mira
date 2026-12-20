#!/usr/bin/env bash
# Every check in one command: JavaScript syntax, Python style (ruff.toml), tests.
# Runs before each commit (tools/hooks/pre-commit). Extra arguments go to pytest,
# e.g. tools/check.sh -k settings
set -euo pipefail
cd "$(dirname "$0")/.."

echo "· JavaScript syntax"
# files with import/export are ES modules: checked as such (plain --check reads a .js as a
# script and let a module's duplicate declaration through)
for f in mira/static/*.js tools/smoke/*.mjs; do
  if grep -qE '^(import|export) ' "$f"; then node --input-type=module --check < "$f" || { echo "  in $f"; exit 1; }
  else node --check "$f"; fi
done

echo "· Python style and tests"
docker image inspect mira:latest >/dev/null 2>&1 || docker build -q -t mira:latest . >/dev/null
docker build -q -t mira-test -f tools/test.Dockerfile tools >/dev/null
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD":/w -w /w --entrypoint sh mira-test -c 'ruff check --quiet --no-cache . && python -m pytest -q -p no:cacheprovider "$@"' sh "$@"
echo "✓ all checks pass"
