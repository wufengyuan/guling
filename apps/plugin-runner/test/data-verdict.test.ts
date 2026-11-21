// Spec 044 design 4.9 (runner unit): the data-mode supervisor's Verdict fields and the server-side mapping.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dataPlugins } from '@guling/core';
import { supervisorConfigFromEnv, verify } from '../src/supervisor.ts';

const LIMITS = { 'memory.max': '805306368', 'memory.swap.max': '0', 'pids.max': '256', 'cpu.max': '100000 100000' };
function slice(o: { sandboxes?: Record<string, number>; extra?: string[]; runner?: number; memory?: string } = {}) {
  const sliceDir = mkdtempSync(join(tmpdir(), 'gd-slice-'));
  const c = join(sliceDir, 'docker-abc.scope');
  mkdirSync(join(c, 'runner'), { recursive: true });
  mkdirSync(join(c, 'guling-data'), { recursive: true });
  writeFileSync(join(c, 'cgroup.procs'), '');
  writeFileSync(join(c, 'guling-data', 'cgroup.procs'), '');
  writeFileSync(join(c, 'runner', 'cgroup.procs'), Array.from({ length: o.runner ?? 2 }, (_, i) => String(i + 1)).join('\n'));
  for (const [name, n] of Object.entries(o.sandboxes ?? {})) {
    mkdirSync(join(c, 'guling-data', name));
    writeFileSync(join(c, 'guling-data', name, 'cgroup.procs'), Array.from({ length: n }, (_, i) => String(100 + i)).join('\n'));
  }
  for (const e of o.extra ?? []) mkdirSync(join(c, e));
  for (const [f, v] of Object.entries({ ...LIMITS, ...(o.memory ? { 'memory.max': o.memory } : {}) })) writeFileSync(join(c, f), v);
  return { mode: 'data' as const, sliceDir, baseline: 2, limits: LIMITS };
}

const map = (v: ReturnType<typeof verify>, known: string[], last?: string) => dataPlugins.dataRunnerVerdict({ ...v, residualCgroups: v.residualCgroups.length, runnerInstance: v.runnerInstance! }, new Set(known), last);

describe('设计 4.9 数据类别的监督判定', () => {
  const a = dataPlugins.dataSandboxIdOf('sb-aaaaaaaaaaaaaaaaaaaa');
  it('REQ-DP-009 长驻沙箱的子 cgroup 被报告，沙箱外进程按基线计，不适用字段恒为真', () => {
    const v = verify(slice({ sandboxes: { [a]: 5 } }));
    expect(v).toMatchObject({ clean: true, processCount: 2, residualCgroups: [], callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, sandboxCgroups: [a] });
    expect(dataPlugins.dataRunnerVerdict({ ...v, residualCgroups: 0, runnerInstance: v.runnerInstance! }, new Set([a]), v.runnerInstance!)).toBe('ok');
    expect(supervisorConfigFromEnv({ SUP_MODE: 'data', SUP_EXPECT_MEMORY_MAX: '1', SUP_EXPECT_SWAP_MAX: '0', SUP_EXPECT_PIDS_MAX: '1', SUP_EXPECT_CPU_MAX: 'max' })).toMatchObject({ mode: 'data', baseline: 2 });
  });

  it('REQ-DP-009 运行器实例变化、未知沙箱子 cgroup、上限不符与多余进程分别映射为 restarted 与 residue，不可达为 unavailable', () => {
    const v = verify(slice({ sandboxes: { [a]: 1 } }));
    expect(map(v, [a], 'other-inode')).toBe('restarted');
    expect(map(v, [], v.runnerInstance!)).toBe('residue');
    expect(map(verify(slice({ memory: '999' })), [], undefined)).toBe('residue');
    expect(map(verify(slice({ runner: 3 })), [], undefined)).toBe('residue');
    // Each running sandbox keeps one `runsc run` controller in the runner's own cgroup (found on the compose stack): one
    // extra process per sandbox cgroup is expected, one more is residue.
    const b = dataPlugins.dataSandboxIdOf('sb-bbbbbbbbbbbbbbbbbbbb');
    const two = verify(slice({ sandboxes: { [a]: 3, [b]: 3 }, runner: 4 }));
    expect([two.clean, map(two, [a, b], two.runnerInstance!)]).toEqual([true, 'ok']);
    expect(map(verify(slice({ sandboxes: { [a]: 3 }, runner: 4 })), [a], undefined)).toBe('residue');
    expect(map(verify(slice({ extra: ['stray'] })), [], undefined)).toBe('residue');
    expect(dataPlugins.dataRunnerVerdict(undefined, new Set(), undefined)).toBe('unavailable');
    expect(dataPlugins.dataRunnerVerdict({ clean: true, processCount: 2, residualCgroups: 0, limitsMatch: true, runnerInstance: '1' }, new Set(), undefined)).toBe('unavailable');
  });
});
