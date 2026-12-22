#!/usr/bin/env bash
# Release the add-on: tools/release.sh <version> "<summary>" [trailer lines...]
#
#   tools/release.sh 0.1.54 "weak devices support only" \
#     "Co-Authored-By: ..." "Claude-Session: ..."
#
# Write the CHANGELOG entry first (addon/CHANGELOG.md, "## <version>" at the top): the
# script refuses without it. It then sets the version in mira/__init__.py and
# addon/config.yaml, runs tools/check.sh, commits every change of the working tree as the
# public identity (jim1982ha, GitHub no-reply address: never a private email), tags
# v<version> and pushes main and the tag. Nothing is pushed if a step fails.
set -euo pipefail
cd "$(dirname "$0")/.."

ver="${1:-}"; summary="${2:-}"
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: tools/release.sh <x.y.z> \"<summary>\" [trailer...]" >&2; exit 2; }
[[ -n "$summary" ]] || { echo "give a one-line summary" >&2; exit 2; }
shift 2

top=$(grep -m1 '^## ' addon/CHANGELOG.md | sed 's/^## //')
[[ "$top" == "$ver" ]] || { echo "addon/CHANGELOG.md starts with '## $top', not '## $ver': write the entry first" >&2; exit 1; }
[[ "$(git rev-parse --abbrev-ref HEAD)" == "main" ]] || { echo "not on main" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/v$ver" >/dev/null && { echo "tag v$ver exists already" >&2; exit 1; }

sed -i -E "s/^__version__ = \"[^\"]+\"/__version__ = \"$ver\"/" mira/__init__.py
sed -i -E "s/^version: \"[^\"]+\"/version: \"$ver\"/" addon/config.yaml
grep -q "__version__ = \"$ver\"" mira/__init__.py && grep -q "^version: \"$ver\"" addon/config.yaml \
  || { echo "could not set the version in mira/__init__.py or addon/config.yaml" >&2; exit 1; }

tools/check.sh -q

msg="Add-on $ver: $summary"
if (( $# )); then msg+=$'\n'; for t in "$@"; do msg+=$'\n'"$t"; done; fi
git add -A
git -c user.name=jim1982ha -c user.email=92262516+jim1982ha@users.noreply.github.com commit -q -m "$msg"
git tag "v$ver"
git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push -q origin main "v$ver"
git log --oneline -1
