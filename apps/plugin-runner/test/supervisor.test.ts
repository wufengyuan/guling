import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countProcesses, runscStateClean, supervisorConfigFromEnv, verify, type CgroupLimits, type SupervisorConfig } from '../src/supervisor.ts';

const ROOT = join(import.meta.dirname, '../../../.tmp');
const LIMITS: CgroupLimits = { 'memory.max': '805306368', 'memory.swap.max': '0', 'pids.max': '256', 'cpu.max': '100000 100000' };

let base: string;
let slice: string;
let container: string;
let calls: string;
let runsc: string;

const write = (path: string, content: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
};

/** A clean, idle plugin runner: init + runner in `runner/`, empty `guling-plugin/`, empty volumes. */
function cleanRunner(): void {
  mkdirSync(container, { recursive: true });
  write(join(container, 'cgroup.procs'), '');
  for (const [f, v] of Object.entries(LIMITS)) write(join(container, f), `${v}\n`);
  write(join(container, 'runner/cgroup.procs'), '1\n7\n');
  write(join(container, 'guling-plugin/cgroup.procs'), '');
  mkdirSync(calls, { recursive: true });
  mkdirSync(runsc, { recursive: true });
}

const config = (over: Partial<SupervisorConfig> = {}): SupervisorConfig => ({ mode: 'plugin', sliceDir: slice, callsDir: calls, runscDir: runsc, baseline: 2, limits: LIMITS, ...over });

beforeEach(() => {
  mkdirSync(ROOT, { recursive: true });
  base = mkdtempSync(join(ROOT, 'plugin-sup-'));
  slice = join(base, 'slice');
  container = join(slice, 'abc123');
  calls = join(base, 'calls');
  runsc = join(base, 'runsc');
  cleanRunner();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('supervisor Verdict (spec 038 design 3a)', () => {
  it('NFR-SEC-001 Verdict 以 cgroup inode、进程数、残留 cgroup 与卷判定', () => {
    const v = verify(config(), new Date('2026-11-16T00:00:00Z'));
    expect(v).toEqual({ clean: true, processCount: 2, residualCgroups: [], callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(statSync(container).ino), observedAt: '2026-11-16T00:00:00.000Z' });

    // A container restart recreates the cgroup directory: a new inode.
    rmSync(container, { recursive: true });
    cleanRunner();
    expect(verify(config()).runnerInstance).toBe(String(statSync(container).ino));

    // Residual per-call cgroup.
    write(join(container, 'guling-plugin/c0123456789abcdef/cgroup.procs'), '');
    expect(verify(config())).toMatchObject({ clean: false, residualCgroups: ['guling-plugin/c0123456789abcdef'] });
    rmSync(join(container, 'guling-plugin/c0123456789abcdef'), { recursive: true });
    // Any unexpected child cgroup counts too.
    write(join(container, 'elsewhere/cgroup.procs'), '');
    expect(verify(config())).toMatchObject({ clean: false, residualCgroups: ['elsewhere'] });
    rmSync(join(container, 'elsewhere'), { recursive: true });

    // Call volume not empty.
    mkdirSync(join(calls, 'c0123456789abcdef'));
    expect(verify(config())).toMatchObject({ clean: false, callsDirEmpty: false });
    rmSync(join(calls, 'c0123456789abcdef'), { recursive: true });

    // Unreadable volume = not clean (cannot judge).
    expect(verify(config({ callsDir: join(base, 'missing') }))).toMatchObject({ clean: false, callsDirEmpty: false });

    // Zero or two container cgroups below the slice cannot be judged.
    mkdirSync(join(slice, 'other'));
    expect(verify(config())).toMatchObject({ clean: false, runnerInstance: null });
    rmSync(join(slice, 'other'), { recursive: true });
    expect(verify(config()).clean).toBe(true);

    // Host mode (runtime-dsh-np-sup): no volumes, and any child cgroup is residue.
    const host = config({ mode: 'host', callsDir: undefined, runscDir: undefined, baseline: 2 });
    expect(verify(host)).toMatchObject({ clean: false, residualCgroups: ['guling-plugin', 'runner'] });
  });

  it('NFR-SEC-001 进程数按子树递归计数，基线为 2', () => {
    expect(countProcesses(container)).toBe(2);
    // A stray process anywhere in the subtree (here: a sandbox's Sentry still alive) is counted.
    write(join(container, 'runner/cgroup.procs'), '1\n7\n99\n');
    expect(verify(config())).toMatchObject({ clean: false, processCount: 3 });
    write(join(container, 'runner/cgroup.procs'), '1\n7\n');
    write(join(container, 'guling-plugin/cgroup.procs'), '55\n');
    expect(verify(config())).toMatchObject({ clean: false, processCount: 3 });
    write(join(container, 'guling-plugin/cgroup.procs'), '');
    // Fewer than the baseline (runner gone) is not clean either.
    write(join(container, 'runner/cgroup.procs'), '1\n');
    expect(verify(config())).toMatchObject({ clean: false, processCount: 1 });
    expect(supervisorConfigFromEnv({ SUP_EXPECT_MEMORY_MAX: '1', SUP_EXPECT_SWAP_MAX: '0', SUP_EXPECT_PIDS_MAX: '1', SUP_EXPECT_CPU_MAX: 'max 100000' }).baseline).toBe(2);
  });

  it('NFR-SEC-001 runsc 状态卷只放过顶层 0 字节普通文件 null-netns', () => {
    writeFileSync(join(runsc, 'null-netns'), '');
    expect(runscStateClean(runsc)).toBe(true);
    expect(verify(config())).toMatchObject({ clean: true, runscStateEmpty: true });
  });

  it('NFR-SEC-001 null-netns 非 0 字节、为符号链接、为目录、位于子目录或名称不同都算残留', () => {
    const reset = () => {
      rmSync(runsc, { recursive: true, force: true });
      mkdirSync(runsc);
    };
    writeFileSync(join(runsc, 'null-netns'), 'x');
    expect(verify(config())).toMatchObject({ clean: false, runscStateEmpty: false });
    reset();
    writeFileSync(join(base, 'empty'), '');
    symlinkSync(join(base, 'empty'), join(runsc, 'null-netns'));
    expect(verify(config())).toMatchObject({ clean: false, runscStateEmpty: false });
    reset();
    mkdirSync(join(runsc, 'null-netns'));
    expect(verify(config())).toMatchObject({ clean: false, runscStateEmpty: false });
    reset();
    mkdirSync(join(runsc, 'sub'));
    writeFileSync(join(runsc, 'sub/null-netns'), '');
    expect(verify(config())).toMatchObject({ clean: false, runscStateEmpty: false });
    reset();
    writeFileSync(join(runsc, 'null-netns2'), '');
    expect(verify(config())).toMatchObject({ clean: false, runscStateEmpty: false });
    reset();
    expect(verify(config()).clean).toBe(true);
  });

  it('NFR-SEC-001 运行容器 cgroup 上限与配置不符即不 clean', () => {
    for (const [file, relaxed] of [['memory.max', 'max'], ['memory.swap.max', 'max'], ['pids.max', 'max'], ['cpu.max', 'max 100000']] as const) {
      write(join(container, file), `${relaxed}\n`);
      expect(verify(config()), file).toMatchObject({ clean: false, limitsMatch: false });
      write(join(container, file), `${LIMITS[file]}\n`);
    }
    rmSync(join(container, 'pids.max'));
    expect(verify(config())).toMatchObject({ clean: false, limitsMatch: false });
    // Missing configured limits are a configuration error, never "no check".
    expect(() => supervisorConfigFromEnv({ SUP_EXPECT_MEMORY_MAX: '1', SUP_EXPECT_SWAP_MAX: '0', SUP_EXPECT_PIDS_MAX: '1' })).toThrow();
    expect(() => supervisorConfigFromEnv({ SUP_MODE: 'other' })).toThrow();
  });
});
