// Test fixture of the personal host launcher: a real directory tree under .tmp, fake privileged operations (mount,
// chown, runsc) that record what they were asked to do, and an echo process standing in for a sandbox.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import type { KernelChecks } from '@guling/gvisor';
import type { CreateParams, LauncherEvent } from '../src/launcher-protocol.ts';
import { emptyDir, mkdirs, placeholders, pnpmrc, safeRemove } from '../src/launcher/fsops.ts';
import { Launcher, type LauncherConfig, type LauncherSys, type PrepShape } from '../src/launcher/launcher.ts';
import { TMP_ROOT } from './relay-fixture.ts';

export const T = '11111111-1111-4111-8111-111111111111';
export const T2 = '22222222-2222-4222-8222-222222222222';
export const S = '33333333-3333-4333-8333-333333333333';
export const M = '44444444-4444-4444-8444-444444444444';
export const M2 = '55555555-5555-4555-8555-555555555555';
/** A synthetic kernel entry: the launcher is kernel-agnostic (kernel review 4). */
export const ENTRY = '/opt/kernel/bin/entry.js';

export const params = (o: Partial<CreateParams> = {}): CreateParams => ({
  id: 'pi-abc123',
  instanceClass: 'personal',
  tenantId: T,
  spaceId: S,
  memberId: M,
  purpose: 'clinical',
  quotaMiB: 2048,
  limits: { memoryMiB: 768, pids: 512, cpus: 2 },
  exec: { entry: 'node', args: [ENTRY, '--profile', 'synthetic', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'], env: { HOME: '${INSTANCE_ROOT}/home', KERNEL_HOME: '${INSTANCE_ROOT}/dsh-home', KERNEL_QUIET: '1' } },
  dirs: ['home', 'dsh-home', 'agents-home'],
  stateDirs: ['dsh-home'],
  launchDir: 'launch',
  instanceSecrets: { GULING_MODEL_KEY: 'glm_synthetic-key' },
  files: [{ path: `${T}/.guling-root`, content: '' }, { path: `${T}/AGENTS.md`, content: '租户说明（合成）' }],
  profileFiles: [{ name: 'patch-1.yml', content: 'synthetic: true\n' }],
  ...o,
});

export interface Calls {
  mounts: string[];
  umounts: string[];
  overlays: { lower: string; upper: string; work: string; target: string }[];
  chown: { path: string; uid: number; mode: number }[];
  fsops: { op: string; path: string; uid: number }[];
  runsc: string[];
  statfs: string[];
  cgroupsRemoved: string[];
  /** Workspace persistence: bind mounts, and the order of binds, unmounts and empties. */
  binds: { source: string; target: string }[];
  order: string[];
}

export interface Rig {
  dir: string;
  root: string;
  bundles: string;
  launcher: Launcher;
  calls: Calls;
  events: { event: LauncherEvent; handle?: Socket }[];
  procs: Map<string, ChildProcess>;
  residue: { list: string[]; cgroups: Set<string> };
  cgroupValues: Map<string, Record<string, string>>;
  /** Spec 040: what auxiliary sandboxes do (the OCI spec they were given is passed in). */
  aux: { run: (id: string, spec: Record<string, unknown>) => Promise<{ code: number | null; stdout: Buffer; timedOut: boolean; overflow?: boolean }>; specs: { id: string; spec: Record<string, unknown> }[] };
}

/** Spec 040: the fixed shapes of a synthetic kernel's preparation commands (the launcher is kernel-agnostic). */
export const SHAPE: PrepShape = {
  profileDir: 'profiles/acp',
  entries: [{ name: 'package.json', kind: 'file' }, { name: 'cordis.patch.yml', kind: 'file' }, { name: 'pnpm-lock.yaml', kind: 'file' }, { name: 'pnpm-workspace.yaml', kind: 'file' }, { name: 'node_modules', kind: 'dir' }],
  homePatch: 'cordis.patch.yml',
  add: ['plugin', '--profile', 'acp', 'add', '{pkg}', '--registry=http://127.0.0.1:18082/', '--ignore-scripts'],
  bootstrap: ['--profile', 'acp', '--dump-config'],
  verify: ['--profile', 'acp', '{patches}', '--dump-config'],
  patchFlag: '--patch',
  extraEnv: ['npm_config_update_notifier'],
};

export function launcherRig(o: Partial<Omit<LauncherConfig, 'sys' | 'emit' | 'log'>> & { emit?: LauncherConfig['emit'] } = {}): Rig {
  mkdirSync(TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TMP_ROOT, 'launcher-'));
  const root = join(dir, 'p');
  const bundles = join(dir, 'bundles');
  mkdirSync(root, { mode: 0o711 });
  mkdirSync(bundles, { mode: 0o700 });
  const calls: Calls = { mounts: [], umounts: [], overlays: [], chown: [], fsops: [], runsc: [], statfs: [], cgroupsRemoved: [], binds: [], order: [] };
  const procs = new Map<string, ChildProcess>();
  const residue = { list: [] as string[], cgroups: new Set<string>() };
  const cgroupValues = new Map<string, Record<string, string>>();
  const events: Rig['events'] = [];
  const aux: Rig['aux'] = { run: async () => ({ code: 0, stdout: Buffer.from('{}'), timedOut: false }), specs: [] };
  const sys: LauncherSys = {
    mountTmpfs: (target) => void calls.mounts.push(target),
    umount: (target) => {
      calls.umounts.push(target);
      calls.order.push(`umount ${target}`);
    },
    bindMount: (source, target) => {
      calls.binds.push({ source, target });
      calls.order.push(`bind ${target}`);
    },
    mountOverlay: (lower, upper, work, target) => {
      calls.overlays.push({ lower, upper, work, target });
      // like the kernel: overlayfs leaves `<work>/work` behind with mode 000 (root-owned on a real host)
      mkdirSync(join(work, 'work'), { mode: 0o000 });
    },
    statfs: (path) => (calls.statfs.push(path), { usedBytes: 12_288 }),
    chownDir: (path, uid, mode) => {
      calls.chown.push({ path, uid, mode });
      chmodSync(path, 0o755);
    },
    fsops: async (op, path, arg, uid) => {
      calls.fsops.push({ op, path, uid });
      if (op === 'empty') calls.order.push(`empty ${path}`);
      if (op === 'mkdirs') mkdirs(path, (arg ?? '').split(','));
      else if (op === 'empty') emptyDir(path);
      else if (op === 'placeholders') placeholders(path, JSON.parse(arg ?? '{}'));
      else if (op === 'pnpmrc') pnpmrc(path, JSON.parse(arg ?? '{}'));
      else safeRemove(path);
    },
    runAux: async (id, bundleDir) => {
      const spec = JSON.parse(readFileSync(join(bundleDir, 'config.json'), 'utf8')) as Record<string, unknown>;
      aux.specs.push({ id, spec });
      return aux.run(id, spec);
    },
    spawnSandbox: (id) => {
      const p = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { stdio: ['pipe', 'pipe', 'pipe'] });
      procs.set(id, p);
      return p;
    },
    runsc: async (op, id) => {
      calls.runsc.push(`${op} ${id}`);
      if (op === 'kill') procs.get(id)?.kill('SIGKILL');
    },
    runscList: async () => residue.list,
    memoryCurrent: () => 1234,
    removeCgroup: (id) => void calls.cgroupsRemoved.push(id),
    cgroupExists: (id) => residue.cgroups.has(id),
    readCgroup: (id) => cgroupValues.get(id) ?? { 'memory.max': '805306368', 'memory.swap.max': '0', 'pids.max': '512', 'cpu.max': '200000 100000' },
  };
  const checks: KernelChecks = { userns: false, yama: false, nsdelegate: false };
  const launcher = new Launcher({
    root, bundles, rootfs: '/opt/sbxroot', maxInstances: 4, budgetMiB: 2048, devQuotaCapMiB: 512, form: 'dev', checks, sandboxOk: true,
    policy: { allowedCommands: ['node'], allowedEntries: [ENTRY], allowedFlags: ['--profile', '--patch'], allowedEnv: ['HOME', 'TMPDIR', 'LANG', 'TZ', 'KERNEL_HOME', 'KERNEL_QUIET'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] },
    sys,
    log: () => undefined,
    emit: o.emit ?? ((event, handle) => void events.push({ event, ...(handle === undefined ? {} : { handle }) })),
    stopWaitMs: 1_000,
    cgroupWait: { attempts: 5, intervalMs: 10 },
    prep: SHAPE,
    ...o,
  });
  return { dir, root, bundles, launcher, calls, events, procs, residue, cgroupValues, aux };
}
