#!/usr/bin/env bash
# PX gates part B orchestrator (NOT product). From the repo root: bash experiments/px-gates-b/run.sh <step>...
# Steps: build certs up e9 e11 e10 mtls down. Evidence goes to .tmp/px-gates-b/. Only guling-pxb* Docker resources are
# created and removed (compose project `guling-pxb`, images guling-pxb-host:dev and guling-pxb-dphost:dev).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
EXP=$ROOT/experiments/px-gates-b
OUT=$ROOT/.tmp/px-gates-b
mkdir -p "$OUT/certs" "$OUT/archives"
# Synthetic, per-run secrets (never committed; .tmp is ignored).
if [ ! -f "$OUT/secrets.env" ]; then
  { echo "PXB_PG_ADMIN_PASSWORD=$(openssl rand -hex 16)"; echo "PXB_RO_PASSWORD=$(openssl rand -hex 16)"; echo "PXB_FHIR_TOKEN=fhirtok-$(openssl rand -hex 16)"; } > "$OUT/secrets.env"
  chmod 600 "$OUT/secrets.env"
fi
set -a; . "$OUT/secrets.env"; set +a
export PX_CTL=http://127.0.0.1:17800 PX_BRIDGE=17801
wait_up() { until curl -sf -m 5 127.0.0.1:17800/state >/dev/null && curl -sf -m 5 127.0.0.1:17810/state >/dev/null; do sleep 1; done; }
cert() { # name, SAN list, extendedKeyUsage
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$OUT/certs/$1.key" -subj "/CN=$1" -out "$OUT/certs/$1.csr" 2>/dev/null
  printf "subjectAltName=%s\nextendedKeyUsage=%s\n" "$2" "$3" > "$OUT/certs/$1.ext"
  openssl x509 -req -in "$OUT/certs/$1.csr" -CA "$OUT/certs/${4:-ca}.crt" -CAkey "$OUT/certs/${4:-ca}.key" -CAcreateserial -days 30 -extfile "$OUT/certs/$1.ext" -out "$OUT/certs/$1.crt" 2>/dev/null
}
for step in "$@"; do case $step in
build) docker build -q -t guling-pxb-host:dev "$ROOT/experiments/px-gates" && docker build -q -t guling-pxb-dphost:dev "$EXP" ;;
certs) for ca in ca rogue-ca; do openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$OUT/certs/$ca.key" -subj "/CN=pxb-$ca" -days 30 -out "$OUT/certs/$ca.crt" 2>/dev/null; done
       cert fhir "DNS:fhir.synth.example" serverAuth
       cert upstream "DNS:model-gw.pxb.internal" serverAuth
       cert wrongname "DNS:other.pxb.internal" serverAuth
       cert relay-client "DNS:pxb-host-1" clientAuth
       cert rogue-client "DNS:pxb-host-1" clientAuth rogue-ca
       chmod 644 "$OUT"/certs/*; ls "$OUT/certs" | tr '\n' ' '; echo ;;
up) docker compose -f "$EXP/compose.yml" up -d --force-recreate && wait_up ;;
e9|e10|e11|e11i|mtls) (cd "$ROOT/experiments" && perl -e 'alarm 1800; exec @ARGV' node "px-gates-b/$step.ts" > "$OUT/$step.log" 2>&1); echo "$step exit=$?"; tail -5 "$OUT/$step.log" | cut -c1-400 ;;
down) docker compose -f "$EXP/compose.yml" down -v --remove-orphans; docker image rm guling-pxb-dphost:dev guling-pxb-host:dev ;;
*) echo "unknown step $step"; exit 2 ;;
esac; done
