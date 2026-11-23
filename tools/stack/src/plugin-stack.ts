// Spec 038 T010 helpers for stack:up / stack:reset: capacity warning, the runners' runsc self-check, slice cleanup.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PROJECT = 'guling';
/** Slices created by cgroup_parent (deploy/compose/docker-compose.yml); only these names are ever removed. */
export const PROJECT_SLICES = ['guling-plugin-t1.slice', 'guling-plugin-t2.slice', 'guling-plugin-p1.slice', 'guling-plugin-p2.slice', 'guling-runtime-np.slice', 'guling-runtime-exec.slice', 'guling-runtime-p1.slice', 'guling-runtime-p2.slice', 'guling-runtime-pn1.slice', 'guling-runtime-prt.slice', 'guling-data-t2.slice', 'guling-data-t1.slice'];
const SLICE_NAME = /^guling-(plugin-[tp][12]|runtime-(np|exec|p1|p2|prt)|data-t[12])\.slice$/;

/** Memory the stack's limits add up to (runtime hosts, runners, the rest roughly), in bytes. */
export const REQUIRED_BYTES = (3 + 2 + 2 * 0.75 + 4) * 1024 ** 3;

export function capacityWarning(total = Number(spawnSync('docker', ['info', '--format', '{{.MemTotal}}'], { encoding: 'utf8' }).stdout?.trim() ?? '0')): string | undefined {
  if (!Number.isFinite(total) || total <= 0) return '容量检查：读不到 Docker 的内存总量';
  if (total >= REQUIRED_BYTES) return undefined;
  return `容量检查：Docker 可用内存 ${(total / 1024 ** 3).toFixed(1)} GiB，低于本栈各项上限之和约 ${(REQUIRED_BYTES / 1024 ** 3).toFixed(1)} GiB（R93）；高负载时可能触发 OOM`;
}

/**
 * Waits (≤ 120 s) for each trial runner's /state.sandbox; prints why plugins stay disabled when a check fails. Asked
 * from the server container (it is on each runner's network) with the key on stdin: never `docker exec` into a runner,
 * whose process table must hold only init and the runner (design 3 "清场").
 */
export async function waitRunnerSelfChecks(keyDir: string, runners = [{ id: 'plugin-runner-t1', ip: '172.30.110.10' }, { id: 'plugin-runner-t2', ip: '172.30.111.10' }], timeoutMs = 120_000): Promise<string[]> {
  const out: string[] = [];
  for (const { id, ip } of runners) {
    const key = readFileSync(join(keyDir, `${id}.key`), 'utf8').trim();
    const until = Date.now() + timeoutMs;
    let last = '';
    for (;;) {
      const r = spawnSync('docker', ['exec', '-i', `${PROJECT}-server-1`, 'node', '-e', `let k='';process.stdin.on('data',d=>k+=d).on('end',()=>fetch('http://${ip}:7171/state',{headers:{authorization:'Bearer '+k.trim()}}).then(r=>r.json()).then(j=>console.log(j.sandbox)).catch(()=>console.log('unreachable')))`], { encoding: 'utf8', input: key });
      last = r.stdout?.trim() ?? '';
      if (last === 'gvisor' || last === 'unavailable' || Date.now() > until) break;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    if (last === 'gvisor') out.push(`${id}：runsc 自检通过（gVisor 沙箱、每沙箱 cgroup）`);
    else {
      const logs = spawnSync('docker', ['logs', '--tail', '200', `${PROJECT}-${id}-1`], { encoding: 'utf8' }).stdout ?? '';
      const reason = logs.split('\n').toReversed().find((l) => l.includes('unavailable') || l.includes('sandbox')) ?? last;
      out.push(`${id}：runsc 自检未通过，插件功能停用（${reason.slice(0, 300)}）`);
    }
  }
  return out;
}

/** rmdir of this project's empty slices inside the Docker VM (a throw-away container sees the VM's cgroupfs). */
export function cleanupSlices(image = 'guling-plugin-runner:dev'): string[] {
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) return [];
  const names = PROJECT_SLICES.filter((n) => SLICE_NAME.test(n));
  const script = `for d in ${names.map((n) => `/cg/${n}`).join(' ')}; do [ -d "$d" ] && rmdir "$d" 2>/dev/null && echo "removed $(basename "$d")"; done; true`;
  const r = spawnSync('docker', ['run', '--rm', '--name', `${PROJECT}-slice-cleanup`, '--network', 'none', '--user', '0:0', '-v', '/sys/fs/cgroup:/cg', '--entrypoint', 'sh', image, '-c', script], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').filter(Boolean).map((l) => `已清理遗留的 cgroup slice：${l.replace('removed ', '')}`);
}
