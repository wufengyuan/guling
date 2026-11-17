#!/usr/bin/env bash
# PX gates orchestrator (NOT product). From the repo root: bash experiments/px-gates/run.sh <step>...
# Steps: build up e1 e1b e2 e3 e4 e5to8 e12 e13 e14 e15 down. Evidence goes to .tmp/px-gates/. Only guling-px* Docker
# resources are created and removed (compose project `guling-px`, image guling-px-host:dev).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
EXP=$ROOT/experiments/px-gates
OUT=$ROOT/.tmp/px-gates
mkdir -p "$OUT"
wait_up() { until curl -sf -m 5 127.0.0.1:17700/state >/dev/null; do sleep 1; done; }
for step in "$@"; do case $step in
build) docker build -t guling-px-host:dev "$EXP" ;;
pack) mkdir -p "$OUT/pkgs"; for d in "$EXP/fixtures/build-script-bundle" "$EXP/fixtures/redteam-bundle" "$ROOT/experiments/dsh-plugins/fixtures/probe-bundle"; do (cd "$d" && npm pack --silent --cache "$OUT/npm-cache" --pack-destination "$OUT/pkgs"); done ;;
up) docker compose -f "$EXP/compose.yml" up -d --force-recreate && wait_up ;;
e1|e1b|e2|e3|e4|e5to8|e5b|e5c|e12|e13|e14|e15|compat) (cd "$ROOT/experiments" && perl -e 'alarm 1800; exec @ARGV' node "px-gates/$step.ts" > "$OUT/$step.log" 2>&1); echo "$step exit=$?"; tail -3 "$OUT/$step.log" | cut -c1-300 ;;
down) docker compose -f "$EXP/compose.yml" down -v --remove-orphans
      # empty per-sandbox cgroups are inside the container's private cgroup namespace and go with it
      docker image rm guling-px-host:dev ;;
*) echo "unknown step $step"; exit 2 ;;
esac; done
