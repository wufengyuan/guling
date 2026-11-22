// Spec 024 AC33 (review M3, R161) on the running stack: only runtime-dsh-exec mounts the executor-work volume, it never
// mounts workspaces, it reports class `executor`, and the server refuses a second tenant while the first has instances
// (pin checked through the pool's unit tests; here the live container facts). Needs `pnpm stack:up`.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
const mounts = (container: string): { Type: string; Name?: string; Destination: string }[] => {
  const r = docker(['inspect', container, '--format', '{{json .Mounts}}']);
  if (r.status !== 0) throw new Error(`no container ${container}: start the stack (pnpm stack:up)`);
  return JSON.parse(r.stdout) as { Type: string; Name?: string; Destination: string }[];
};
const volumeNames = (container: string) => mounts(container).filter((m) => m.Type === 'volume').map((m) => m.Name ?? '');

describe('REQ-KER-003 执行者宿主（栈上，规格 024 AC33）', () => {
  it('REQ-KER-003 执行者宿主按租户固定且只有它挂载执行者工作卷', () => {
    const exec = volumeNames('guling-runtime-dsh-exec-1');
    expect(exec.some((n) => n.endsWith('_executor-work'))).toBe(true);
    expect(exec.some((n) => n.endsWith('_workspaces'))).toBe(false);
    for (const c of ['guling-runtime-dsh-1', 'guling-runtime-dsh-np-1', 'guling-runtime-dsh-p1-1', 'guling-runtime-dsh-p2-1', 'guling-server-1', 'guling-data-plane-1']) {
      const names = docker(['inspect', c, '--format', '{{.State.Running}}']).stdout.trim() === 'true' ? volumeNames(c) : [];
      expect(names.some((n) => n.endsWith('_executor-work')), c).toBe(false);
    }
    const health = docker(['exec', 'guling-runtime-dsh-exec-1', 'node', '-e', "fetch('http://127.0.0.1:7070/healthz').then(r=>r.json()).then(j=>console.log(j.class))"]);
    expect(health.stdout.trim()).toBe('executor');
  });
});
