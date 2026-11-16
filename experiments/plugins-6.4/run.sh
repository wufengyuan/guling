#!/usr/bin/env bash
# Spec 038 T001 / E1 orchestrator (NOT product). From the repo root: bash experiments/plugins-6.4/run.sh <step>...
# Steps: verify-gvisor build caps seccomp-log secrets misc stack matrix cleanup. Results go to .tmp/plugins-probe/. Only project-named
# Docker resources (guling-plugins-probe*) are created and removed.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
EXP=$ROOT/experiments/plugins-6.4
OUT=$ROOT/.tmp/plugins-probe
IMG=guling-plugins-probe-runner:dev
MOBY=$OUT/dl/moby-default-seccomp.json
mkdir -p "$OUT"

selfcheck() { # name profile caps...
  local name=$1 prof=$2; shift 2
  local capargs=(--cap-drop ALL); for c in "$@"; do capargs+=(--cap-add "$c"); done
  docker run --rm --name "guling-plugins-probe-$name" "${capargs[@]}" \
    --security-opt no-new-privileges:true --security-opt "seccomp=$prof" --read-only --cgroupns private \
    --tmpfs /run/plugin:size=32m,mode=0755 --tmpfs /run/plugin-calls:size=32m,mode=0700 \
    --tmpfs /run/plugin-runsc:size=32m,mode=0700 --tmpfs /tmp:size=4m,noexec,nosuid,nodev \
    --network none -e SECRET_ENFORCE=0 "$IMG" node /opt/exp/runner.ts selfcheck 2>/dev/null | tail -1
}
summ() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s);console.log(JSON.stringify({ok:v.ok,code:v.code,cg:v.cg?.ok,cgErr:v.cg?.error,seccomp:v.proc?.Seccomp,CapEff:v.proc?.CapEff,uid:v.out?.uid,kernel:v.out?.kernel,stderr:v.ok?undefined:v.stderr?.slice(-300)}))}catch{console.log(JSON.stringify({ok:false,raw:s.slice(-300)}))}})'; }

for step in "$@"; do case $step in
verify-gvisor)
  # Reuse spec 034's download only if its SHA-512 equals the value recorded in spec 034 design section 3
  # and the extracted binaries are byte-identical to a fresh extraction.
  want=574b5775b4417618f63c8506e6bb237e370df85722832a5d0c3831382155e55e59d4cfa993a1e9bbe1b1cf04346ffd48b20aaa879c6ed9a52c680f762fd19980
  got=$(shasum -a 512 "$ROOT/.tmp/sbx-probe/dl/gvisor.tar.bz2" | cut -d' ' -f1)
  rm -rf "$OUT/gv-check" && mkdir -p "$OUT/gv-check" && tar -xjf "$ROOT/.tmp/sbx-probe/dl/gvisor.tar.bz2" -C "$OUT/gv-check"
  same=$(diff -r "$OUT/gv-check" "$ROOT/.tmp/sbx-probe/bin" >/dev/null && echo identical || echo DIFFERENT)
  echo "{\"sha512Match\": $([ "$got" = "$want" ] && echo true || echo false), \"binaries\": \"$same\"}" | tee "$OUT/gvisor-verify.json" ;;
misc)
  {
    echo "dockerInfo: $(docker info --format '{{.ServerVersion}} {{.KernelVersion}} cgroup{{.CgroupVersion}} {{.CgroupDriver}} {{json .SecurityOptions}}')"
    echo "userns-remap detected: $(docker info --format '{{json .SecurityOptions}}' | grep -q 'name=userns' && echo yes || echo no)"
    echo "default container seccomp: $(docker run --rm --name guling-plugins-probe-misc1 alpine:3.22 grep Seccomp: /proc/self/status | tr -s '\t' ' ')"
    echo "yama ptrace_scope: $(docker run --rm --name guling-plugins-probe-misc2 alpine:3.22 cat /proc/sys/kernel/yama/ptrace_scope 2>&1)"
    echo "non-root raises own/child oom_score_adj: $(docker run --rm --name guling-plugins-probe-misc3 --user 1000:1000 --cap-drop ALL alpine:3.22 sh -c 'echo 500 > /proc/self/oom_score_adj && sh -c "echo 900 > /proc/self/oom_score_adj; cat /proc/self/oom_score_adj"' 2>&1)"
    echo "non-root lowers oom_score_adj: $(docker run --rm --name guling-plugins-probe-misc4 --user 1000:1000 --cap-drop ALL alpine:3.22 sh -c 'echo 500 > /proc/self/oom_score_adj; echo 100 > /proc/self/oom_score_adj && echo allowed' 2>&1 | tail -1)"
  } | tee "$OUT/misc.txt" ;;
matrix)
  export SECCOMP_PROFILE=$OUT/seccomp-errno.json CONTROL_KEY_FILE=$OUT/key-0400
  docker compose -f "$EXP/compose.yml" up -d --wait runner sup >/dev/null 2>&1
  docker compose -f "$EXP/compose.yml" run --rm driver node /opt/exp/drive.ts matrix 30 | tail -1 > "$OUT/matrix.json"
  docker compose -f "$EXP/compose.yml" down -v >/dev/null 2>&1
  node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1]));for(const[k,x] of Object.entries(v))console.log(k,JSON.stringify({n:x.n,fails:x.fails?.length,run:x.run,total:x.total}))' "$OUT/matrix.json" ;;
build)
  # pivot_root and ptrace (systrap) were found by iterating on EPERM in runsc debug logs; the ptrace request set
  # was bisected from 16 candidates: ATTACH, DETACH, CONT, SETOPTIONS, GETREGSET, SETREGSET, SETSIGMASK.
  export PTRACE_REQS=16,17,7,16896,16900,16901,16907
  node "$EXP/gen-seccomp.ts" "$MOBY" "$OUT/seccomp-errno.json" errno pivot_root,ptrace
  node "$EXP/gen-seccomp.ts" "$MOBY" "$OUT/seccomp-log.json" log pivot_root,ptrace
  node "$EXP/gen-seccomp.ts" "$MOBY" "$OUT/seccomp-neg-mount.json" errno pivot_root,ptrace mount
  PTRACE_REQS= node "$EXP/gen-seccomp.ts" "$MOBY" "$OUT/seccomp-neg-ptrace.json" errno pivot_root
  docker build -q -t "$IMG" --build-context gv="$ROOT/.tmp/sbx-probe/bin" "$EXP" ;;
caps)
  CAPS=(SYS_ADMIN SETUID SETGID SYS_CHROOT SETPCAP SETFCAP)
  { echo "{"
    printf '"all6_custom_seccomp": %s,\n' "$(selfcheck caps-all "$OUT/seccomp-errno.json" "${CAPS[@]}" | summ)"
    printf '"all6_unconfined": %s,\n' "$(selfcheck caps-unc unconfined "${CAPS[@]}" | summ)"
    printf '"all6_negctl_deny_mount": %s,\n' "$(selfcheck caps-neg "$OUT/seccomp-neg-mount.json" "${CAPS[@]}" | summ)"
    printf '"all6_negctl_deny_ptrace": %s,\n' "$(selfcheck caps-negpt "$OUT/seccomp-neg-ptrace.json" "${CAPS[@]}" | summ)"
    for drop in "${CAPS[@]}"; do
      keep=(); for c in "${CAPS[@]}"; do [ "$c" != "$drop" ] && keep+=("$c"); done
      printf '"without_%s": %s,\n' "$drop" "$(selfcheck "caps-no-$drop" "$OUT/seccomp-errno.json" "${keep[@]}" | summ)"
    done
    printf '"min4_SYS_ADMIN_SETUID_SETGID_SYS_CHROOT": %s,\n' "$(selfcheck caps-min4 "$OUT/seccomp-errno.json" SYS_ADMIN SETUID SETGID SYS_CHROOT | summ)"
    printf '"_": null }\n'; } > "$OUT/caps.json"
  cat "$OUT/caps.json" ;;
seccomp-log)
  dm() { docker run --rm --name guling-plugins-probe-dmesg --cap-add SYSLOG alpine:3.22 dmesg; }
  before=$(dm | wc -l)
  selfcheck seclog "$OUT/seccomp-log.json" SYS_ADMIN SETUID SETGID SYS_CHROOT SETPCAP SETFCAP | summ
  SECCOMP_PROFILE=$OUT/seccomp-log.json CONTROL_KEY_FILE=$OUT/key-0400 docker compose -f "$EXP/compose.yml" up -d --wait runner sup >/dev/null 2>&1
  SECCOMP_PROFILE=$OUT/seccomp-log.json CONTROL_KEY_FILE=$OUT/key-0400 docker compose -f "$EXP/compose.yml" run --rm driver node /opt/exp/drive.ts bench 10 | tail -1 > "$OUT/seccomp-log-bench.json"
  SECCOMP_PROFILE=$OUT/seccomp-log.json CONTROL_KEY_FILE=$OUT/key-0400 docker compose -f "$EXP/compose.yml" down -v >/dev/null 2>&1
  dm | tail -n +"$((before + 1))" | grep -E 'type=1326|audit' > "$OUT/seccomp-log-dmesg.txt"
  wc -l "$OUT/seccomp-log-dmesg.txt"
  grep -oE 'comm="[^"]+" exe="[^"]+".* syscall=[0-9]+' "$OUT/seccomp-log-dmesg.txt" | sed -E 's/.*comm="([^"]+)" exe="([^"]+)".* syscall=([0-9]+)/\3 \1 \2/' | sort | uniq -c ;;
secrets)
  export KEY_0400=$OUT/key-0400 KEY_0644=$OUT/key-0644 PROBE_SYNTHETIC_KEY=synthetic-not-a-secret
  { echo "{"
    for s in short-0400 short-0644 long-0644-mode0400 long-0400-mode0400 env-mode0400 nonroot-read runner-refuses-0644; do
      o=$(docker compose -f "$EXP/secrets.yml" run --rm "$s" 2>&1 | tail -2 | tr '\n' ' ' | sed 's/"/\\"/g'); rc=${PIPESTATUS[0]}
      printf '"%s": {"exit": %s, "out": "%s"},\n' "$s" "$rc" "$o"
    done
    # Docker Desktop file sharing: does the owner seen in the container depend on which uid accessed the file last?
    ( umask 077; head -c 32 /dev/urandom | base64 > "$OUT/key-fresh"; chmod 0400 "$OUT/key-fresh" )
    st() { docker run --rm --name guling-plugins-probe-st --user "$1" --network none --read-only -e SECRET_FILE=/run/secrets/k \
      -v "$OUT/key-fresh:/run/secrets/k:ro" "$IMG" node /opt/exp/runner.ts secret-only 2>&1 | tail -1; }
    printf '"fresh_0400_root_first": %s,\n' "$(st 0:0)"
    printf '"fresh_0400_then_65534": %s,\n' "$(st 65534:65534)"
    printf '"fresh_0400_then_root_again": %s,\n' "$(st 0:0)"
    printf '"_": null }\n'; } > "$OUT/secrets.json"
  docker compose -f "$EXP/secrets.yml" down -v >/dev/null 2>&1
  cat "$OUT/secrets.json" ;;
stack)
  export SECCOMP_PROFILE=$OUT/seccomp-errno.json CONTROL_KEY_FILE=$OUT/key-0400
  docker compose -f "$EXP/compose.yml" up -d --wait runner sup
  docker compose -f "$EXP/compose.yml" run --rm driver | tail -1 > "$OUT/stack.json"
  docker compose -f "$EXP/compose.yml" logs --no-color > "$OUT/stack-logs.txt" 2>&1
  docker inspect guling-plugins-probe-runner-1 --format '{{json .HostConfig.CapAdd}} {{json .HostConfig.SecurityOpt}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CgroupParent}} {{.HostConfig.CgroupnsMode}}' > "$OUT/stack-inspect.txt" 2>&1
  docker compose -f "$EXP/compose.yml" down -v
  wc -c "$OUT/stack.json" ;;
cleanup)
  for f in "$EXP/compose.yml"; do SECCOMP_PROFILE=x CONTROL_KEY_FILE=x docker compose -f "$f" down -v --remove-orphans; done
  KEY_0400=x KEY_0644=x docker compose -f "$EXP/secrets.yml" down -v --remove-orphans
  docker ps -a --filter name=guling-plugins-probe --format '{{.Names}}' | xargs -r docker rm -f
  # Empty per-runner slices left in the Docker Desktop VM by --cgroup-parent.
  docker run --rm --name guling-plugins-probe-cgclean -v /sys/fs/cgroup:/cg alpine:3.22 sh -c 'for d in /cg/guling-plugins-probe-*.slice; do [ -d "$d" ] && rmdir "$d" && echo "removed $d"; done; true'
  docker image rm "$IMG" ;;
*) echo "unknown step $step"; exit 2 ;;
esac; done
