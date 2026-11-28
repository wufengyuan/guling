#!/usr/bin/env node
// pnpm remote:redeploy [--services a,b,…] [--seed] [--all] [--prune] — incremental redeploy of the committed HEAD to the shared test
// server (docs/07-operations/remote-dev-deploy.md). Several agents may run it at once: the server-side job holds
// `flock /opt/guling/deploy.lock`, so runs queue. The job runs detached on the server (setsid nohup) and is polled through
// its log, so a dropped SSH connection never kills a build. Synthetic data only (GULING_DEPLOYMENT=compose-dev).
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../../..');
const HOST = process.env.GULING_REMOTE_HOST ?? 'root@121.41.217.86';
const CONTROL = process.env.GULING_REMOTE_CONTROL ?? '/tmp/guling-ssh-%r@%h';
const SSH = ['-o', `ControlPath=${CONTROL}`, '-o', 'ControlMaster=no', '-o', 'BatchMode=yes', HOST];

/** Compose services whose `build` produces the stack's images, in build order (the personal image copies gVisor from the plugin runner image). */
export const BUILD_SERVICES = ['migrate', 'data-plane', 'model-gateway', 'connector-synthetic', 'connector-lake', 'sim-model', 'runtime-dsh', 'edge', 'plugin-runner-t1', 'package-source', 'runtime-dsh-p1'] as const;
const ALIASES: Record<string, string> = { server: 'migrate', personal: 'runtime-dsh-p1', 'runtime-personal': 'runtime-dsh-p1', 'plugin-runner': 'plugin-runner-t1', workbench: 'edge' };

/** Changed paths → services to rebuild. Paths outside every image (docs, specs, tools, e2e, compose config) rebuild nothing. */
export function servicesForPaths(paths: string[]): string[] {
  const out = new Set<string>();
  const all = () => BUILD_SERVICES.forEach((s) => out.add(s));
  for (const p of paths) {
    if (/^(packages\/sim-model\/)/.test(p)) out.add('sim-model');
    else if (/^(packages\/|pnpm-lock\.yaml$|package\.json$|pnpm-workspace\.yaml$|tsconfig[^/]*\.json$|deploy\/docker\/node-app\.Dockerfile$)/.test(p)) all();
    else if (/^(apps\/workbench\/|deploy\/docker\/edge\.Dockerfile$|deploy\/compose\/edge\/)/.test(p)) out.add('edge');
    else if (p.startsWith('apps/server/')) out.add('migrate');
    else if (p.startsWith('apps/data-plane/')) out.add('data-plane');
    else if (p.startsWith('apps/model-gateway/')) out.add('model-gateway');
    else if (p.startsWith('apps/connectors/synthetic-clinical/')) out.add('connector-synthetic');
    else if (p.startsWith('apps/connectors/data-lake/')) out.add('connector-lake');
    else if (p.startsWith('apps/package-source/')) out.add('package-source');
    else if (/^(apps\/runtime-host\/|runtime\/)/.test(p)) ['runtime-dsh', 'runtime-dsh-p1'].forEach((s) => out.add(s));
    else if (p.startsWith('apps/plugin-runner/')) ['plugin-runner-t1', 'runtime-dsh-p1'].forEach((s) => out.add(s));
  }
  return BUILD_SERVICES.filter((s) => out.has(s));
}

/** The server-side job (sh). Arguments: commit, comma-separated services, seed (0/1), record (0/1), prune (0/1). */
const JOB = String.raw`#!/bin/sh
# Written by tools/stack/src/remote-redeploy.ts; runs under flock /opt/guling/deploy.lock.
set -u
SHA=$1 SERVICES=$2 SEED=$3 RECORD=$4 PRUNE=$5
fail() { echo "REDEPLOY-FAIL $*"; echo "REDEPLOY-EXIT=1"; exit 1; }
echo "REDEPLOY lock acquired $(date -u +%FT%TZ) commit $SHA services [$SERVICES] seed $SEED"
cd /opt/guling/repo || fail "no /opt/guling/repo"
tar -xzf "/opt/guling/incoming/$SHA.tar.gz" || fail "unpack"
rm -f "/opt/guling/incoming/$SHA.tar.gz"
/opt/guling/mirror-context.sh > /dev/null || fail "mirror-context.sh"
export PATH=/opt/guling/bin:$PATH GULING_COMPOSE_OVERRIDES=docker-compose.remote.yml
export DSH_VERSION=$(node -p "require('./packages/kernel-dsh/support-matrix.json').production")
C="docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.remote.yml --env-file deploy/compose/.env"
# The disk is shared with other teams (2026-11-27: a full disk broke audit writes): a full rebuild needs ~15 GB. Below that,
# drop Guling's build cache first (Guling is the only Docker user on this host); still below, refuse to build.
freegb() { df -BG --output=avail / | tail -1 | tr -dc 0-9; }
if [ "$(freegb)" -lt 15 ]; then echo "REDEPLOY disk low ($(freegb) GB): clearing build cache"; docker buildx prune -af > /dev/null 2>&1; fi
[ "$(freegb)" -lt 15 ] && fail "disk free $(freegb) GB < 15 GB"
for s in $(echo "$SERVICES" | tr ',' ' '); do
  echo "REDEPLOY build $s"
  n=0
  until $C build --progress=plain "$s"; do n=$((n+1)); [ $n -ge 3 ] && fail "build $s"; sleep 15; done
done
echo "REDEPLOY up (no build)"
node tools/stack/src/cli.ts up --no-build || fail "stack up"
if [ "$SEED" = 1 ]; then echo "REDEPLOY seed"; node tools/stack/src/demo-showcase.ts || fail "demo-showcase"; fi
[ "$RECORD" = 1 ] && echo "$SHA" > /opt/guling/deployed-commit
# Housekeeping (Guling is the only Docker user on this host): keep digest-pinned images tagged; with --prune, then drop
# dangling images and cap the build cache.
ok=1
for ref in $(grep -oE '[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' deploy/compose/docker-compose.yml | sed 's/^-//' | sort -u); do
  tag=\${ref%@*}
  if docker image inspect "$ref" > /dev/null 2>&1; then docker tag "$ref" "$tag"; fi
  docker image inspect "$tag" > /dev/null 2>&1 || { ok=0; echo "REDEPLOY warn: pinned image $tag not tagged; prune skipped"; }
done
if [ $ok = 1 ] && { [ "$PRUNE" = 1 ] || [ "$(freegb)" -lt 40 ]; }; then
  docker image prune -f | tail -1
  # --keep-storage / --max-used-space reclaimed nothing here (containerd snapshotter); drop cache older than a day instead.
  docker buildx prune -af --filter until=24h | tail -1
fi
echo "REDEPLOY health"
docker ps -a --filter label=com.docker.compose.project=guling --format '{{.Names}} {{.Status}}' | grep -vE '\(healthy\)|^guling-migrate|Exited \(0\)' | sed 's/^/  not healthy: /'
EDGE=$(grep -E '^EDGE_PORT=' deploy/compose/.env | cut -d= -f2)
echo "  edge http://127.0.0.1:\${EDGE:-18180}/ -> $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:\${EDGE:-18180}/")"
echo "  deployed commit: $(cat /opt/guling/deployed-commit 2>/dev/null)"
df -h / | tail -1 | awk '{print "  disk free: " $4}'
echo "REDEPLOY-EXIT=0"
`.replaceAll('\\${', '${');

function ssh(cmd: string, input?: Buffer | string): { code: number; out: string } {
  const r = spawnSync('ssh', [...SSH, cmd], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (n: string) => args.includes(n);
  const svcArg = args.find((a, i) => args[i - 1] === '--services' || a.startsWith('--services='));
  const master = spawnSync('ssh', ['-O', 'check', '-o', `ControlPath=${CONTROL}`, HOST], { encoding: 'utf8' });
  if (master.status !== 0) {
    console.error(`SSH 主控连接不存在（${CONTROL}）。请先打开：ssh -o ControlMaster=yes -o ControlPersist=24h -o ControlPath=${CONTROL} ${HOST}`);
    process.exit(2);
  }
  const head = git('rev-parse', 'HEAD');
  let services: string[];
  let record = true;
  if (flag('--all')) services = [...BUILD_SERVICES];
  else if (svcArg !== undefined) {
    const list = svcArg.replace(/^--services=/, '').split(',').filter(Boolean).map((s) => ALIASES[s] ?? s);
    const unknown = list.filter((s) => !(BUILD_SERVICES as readonly string[]).includes(s));
    if (unknown.length > 0) {
      console.error(`未知服务：${unknown.join(', ')}（可用：${BUILD_SERVICES.join(', ')}；别名：${Object.keys(ALIASES).join(', ')}）`);
      process.exit(2);
    }
    services = BUILD_SERVICES.filter((s) => list.includes(s));
    record = false; // a hand-picked subset does not move the baseline for automatic detection
  } else {
    const deployed = ssh('cat /opt/guling/deployed-commit 2>/dev/null').out.trim();
    const known = /^[0-9a-f]{40}$/.test(deployed) && spawnSync('git', ['cat-file', '-e', `${deployed}^{commit}`], { cwd: ROOT }).status === 0;
    services = known ? servicesForPaths(git('diff', '--name-only', deployed, head).split('\n').filter(Boolean)) : [...BUILD_SERVICES];
    console.log(known ? `上次部署 ${deployed.slice(0, 8)} → 本次 ${head.slice(0, 8)}` : '服务器没有可用的上次部署记录：全部重建');
  }
  const seed = flag('--seed');
  console.log(`部署 ${head.slice(0, 8)}；重建：${services.length > 0 ? services.join(', ') : '（无）'}${seed ? '；之后运行 demo-showcase' : ''}`);
  if (spawnSync('git', ['diff', '--quiet', 'HEAD'], { cwd: ROOT }).status !== 0) console.log('提示：工作区有未提交的改动，只部署已提交的 HEAD');

  const archive = execFileSync('git', ['archive', '--format=tar.gz', 'HEAD'], { cwd: ROOT, maxBuffer: 512 * 1024 * 1024 });
  if (ssh(`mkdir -p /opt/guling/incoming /opt/guling/redeploy && cat > /opt/guling/incoming/${head}.tar.gz`, archive).code !== 0) throw new Error('上传失败');
  if (ssh('cat > /opt/guling/redeploy-job.sh && chmod 700 /opt/guling/redeploy-job.sh', JOB).code !== 0) throw new Error('写入服务器作业脚本失败');
  const log = `/opt/guling/redeploy/${new Date().toISOString().replace(/[:.]/g, '-')}-${head.slice(0, 8)}.log`;
  const start = ssh(`setsid nohup flock /opt/guling/deploy.lock /opt/guling/redeploy-job.sh ${head} '${services.join(',')}' ${seed ? 1 : 0} ${record ? 1 : 0} ${flag('--prune') ? 1 : 0} > ${log} 2>&1 < /dev/null & echo started`);
  if (!start.out.includes('started')) throw new Error(`启动服务器作业失败：${start.out}`);
  console.log(`服务器作业已启动（排队等锁时会停在这里）；日志：${log}`);

  let seen = 0;
  let misses = 0;
  for (;;) {
    await sleep(15_000);
    const r = ssh(`tail -n +${seen + 1} ${log}`);
    if (r.code !== 0) {
      if (++misses >= 8) {
        console.error(`连续无法读取日志（SSH 主控可能已断开）。作业仍在服务器上运行，日志：${log}`);
        process.exit(3);
      }
      continue;
    }
    misses = 0;
    const lines = r.out.split('\n').filter((l, i, a) => i < a.length - 1 || l !== '');
    seen += lines.length;
    for (const l of lines) if (/^(REDEPLOY|  |启动失败|演示|.*naming to .* done|.*自检)/.test(l)) console.log(l);
    const exit = lines.find((l) => l.startsWith('REDEPLOY-EXIT='));
    if (exit !== undefined) process.exit(Number(exit.slice('REDEPLOY-EXIT='.length)));
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    console.error(`部署失败：${(error as Error).message}`);
    process.exit(1);
  });
}
