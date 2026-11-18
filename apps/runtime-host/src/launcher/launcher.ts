// The personal host launcher (spec 039 design 3.1–3.4). Runs as uid 0 with the container's 6 capabilities and is the
// only process that mounts tmpfs, runs runsc, writes cgroups and creates instance directories. It accepts only the
// typed requests of `launcher-protocol.ts` from the host process and generates every OCI spec itself
// (`personalOciSpec`). It never creates, chowns, chmods or recursively deletes anything inside a directory the host
// process can write (`up/`), and resolves every path it creates level by level with lstat.
import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { auxiliaryOciSpec, expectedPersonalCgroup, personalOciSpec, PREP_RUNNER_PATH, SANDBOX_NODE, WSOPS_PATH, workspacePath, type AuxiliaryKind, type HostForm, type KernelChecks } from '@guling/gvisor';
import { ALLOWED_DATA_DIRS, ALLOWED_LAUNCH_DIRS, LauncherError, type CreateParams, type InstanceStat, type LauncherEvent, type LauncherHealth, type LauncherRequest, type LauncherResponse, type PrepAllocation, type PrepExec, type ProfileMountParams } from '../launcher-protocol.ts';
import { safeRemove } from './fsops.ts';
import { ensureDirChain, instructionTarget } from './paths.ts';

export const HOST_UID = 10010;
export const SANDBOX_UID = 65534;
const INSTANCE_ROOT_TOKEN = '${INSTANCE_ROOT}';

export interface LauncherSys {
  mountTmpfs(target: string, sizeMiB: number): void;
  umount(target: string): void;
  /** statfs of a mounted data tmpfs (design 3.1 "磁盘用量": never a tree walk). */
  statfs(path: string): { usedBytes: number };
  /** Opens `path` with O_DIRECTORY | O_NOFOLLOW and changes the directory itself: fchmod, then fchown (T001 order). */
  chownDir(path: string, uid: number, mode: number): void;
  /** Runs `fsops.ts <op> <path> [arg]` as `uid` with an empty environment and no inherited descriptors. */
  fsops(op: 'mkdirs' | 'safe-rm' | 'empty' | 'placeholders' | 'pnpmrc', path: string, arg: string | undefined, uid: number): Promise<void>;
  /** Spec 040: runs an auxiliary sandbox to completion (stdout collected up to `maxStdout`, killed after `timeoutMs`). */
  /** `overflow`: the output exceeded `maxStdout` (the sandbox was killed); counted as a failure by the launcher. */
  runAux(id: string, bundleDir: string, timeoutMs: number, maxStdout: number): Promise<{ code: number | null; stdout: Buffer; timedOut: boolean; overflow?: boolean }>;
  /** `runsc run --bundle=<dir> <id>` with stdin / stdout pipes (socketpairs). */
  spawnSandbox(id: string, bundleDir: string): ChildProcess;
  runsc(args: 'kill' | 'delete', id: string): Promise<void>;
  runscList(): Promise<string[]>;
  memoryCurrent(id: string): number | undefined;
  removeCgroup(id: string): void;
  cgroupExists(id: string): boolean;
  /** `memory.max`, `memory.swap.max`, `pids.max`, `cpu.max` of the sandbox cgroup; undefined while it does not exist. */
  readCgroup(id: string): Record<string, string> | undefined;
}

export interface ExecPolicy {
  allowedCommands: readonly string[];
  allowedEntries: readonly string[];
  allowedFlags: readonly string[];
  allowedEnv: readonly string[];
  allowedInstanceSecrets: readonly string[];
}

export interface LauncherConfig {
  /** `/var/lib/guling/p` */
  root: string;
  /** Launcher-private bundle directory (`/run/rh/runsc/bundles`, 0700). */
  bundles: string;
  /** Sandbox root (`/opt/sbxroot`). */
  rootfs: string;
  maxInstances: number;
  budgetMiB: number;
  devQuotaCapMiB: number;
  form: HostForm;
  checks: KernelChecks;
  /** Startup self-check result (hardening, cgroup delegation, runsc). */
  sandboxOk: boolean;
  policy: ExecPolicy;
  sys: LauncherSys;
  /** Sends an event (with an optional socket handle) to the host process. */
  emit(event: LauncherEvent, handle?: Socket): void;
  log(e: Record<string, unknown>): void;
  hostUid?: number;
  stopWaitMs?: number;
  /** How long a started sandbox's cgroup limits are awaited (default 50 × 100 ms). */
  cgroupWait?: { attempts: number; intervalMs: number };
  /** Spec 040: the fixed shapes of preparation and verify commands (from the dialect, set by the runtime image). */
  prep?: PrepShape;
  /** Kernel review M1: what this image's kernel reads from a workspace (`WSOPS_SHAPE`, from the dialect), handed to wsops. */
  wsopsShape?: string;
  /** Concurrent workspace sandboxes per host (WORKSPACE_OPS_MAX, default 2). */
  workspaceOpsMax?: number;
  /** Verify hard limit (60 s). */
  verifyTimeoutMs?: number;
}

/** Fixed command shapes (spec 040 design 4.2). `{pkg}` is the one variable argument of `add`; `{patches}` the patch pairs. */
export interface PrepShape {
  profileDir: string;
  entries: { name: string; kind: 'file' | 'dir' }[];
  homePatch: string;
  add: string[];
  bootstrap: string[];
  verify: string[];
  patchFlag: string;
  /** Environment keys the preparation sandbox may get (besides the plan's launch env). */
  extraEnv: string[];
}

const PKG_SPEC = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Spec 040 design 4.2: a preparation run is exactly the `add` shape with a package spec, or exactly the bootstrap command. */
export function checkPrepRun(run: PrepExec, shape: PrepShape, policy: ExecPolicy): void {
  if (!policy.allowedEntries.includes(run.entry)) throw bad('preparation entry');
  const a = run.args;
  if (a.length === shape.bootstrap.length && a.every((x, i) => x === shape.bootstrap[i])) return;
  if (a.length !== shape.add.length) throw bad('preparation arguments');
  for (let i = 0; i < a.length; i++) {
    if (shape.add[i] === '{pkg}') {
      if (!PKG_SPEC.test(a[i]!)) throw bad('package spec');
    } else if (a[i] !== shape.add[i]) throw bad('preparation arguments');
  }
}

/** Verify: exactly the verify shape with one `--patch <profile file>` pair per profile file, in order. */
export function checkVerifyExec(exec: PrepExec, shape: PrepShape, profileFiles: readonly { name: string }[], policy: ExecPolicy): void {
  if (!policy.allowedEntries.includes(exec.entry)) throw bad('verify entry');
  const patches = profileFiles.flatMap((f) => [shape.patchFlag, `${INSTANCE_ROOT_TOKEN}/profile/${f.name}`]);
  const want = shape.verify.flatMap((x) => (x === '{patches}' ? patches : [x]));
  if (exec.args.length !== want.length || exec.args.some((x, i) => x !== want[i])) throw bad('verify arguments');
}

interface Inst {
  /** Identity fixed at allocation (first prepare-setup or create); `params` exists after the first create. */
  ident: { tenantId: string; spaceId: string; memberId: string; purpose: string };
  params?: CreateParams;
  /** Environment of the last preparation (the verify sandbox of a not yet created instance uses it). */
  prepEnv?: Record<string, string>;
  quotaMiB: number;
  mounted: boolean;
  proc?: ChildProcess;
  gen: number;
  dataRetained: boolean;
  /** Spec 040: the profile generation mounted by the running (or last) sandbox, and the one just prepared. */
  mountedGen?: number;
  preparedGen?: number;
  /** Prepared (exit 0) but not yet verified: start-eligible only after a verify of it exits 0 (security review L3). */
  unverifiedGen?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const bad = (what: string) => new LauncherError('launch-invalid', `${what} not allowed`);
/** The data tmpfs holds the plan's directories and the workspace. */
const WORKSPACE_DIR = 'ws';

/** Design 3.1 step 7: the typed exec is checked against the launcher's own allowlists (never the host's). */
export function checkExec(p: CreateParams, policy: ExecPolicy): void {
  if (!policy.allowedCommands.includes(p.exec.entry)) throw bad('entry');
  const [script, ...rest] = p.exec.args;
  if (script === undefined || !policy.allowedEntries.includes(script)) throw bad('entry script');
  const profiles = new Set(p.profileFiles.map((f) => `${INSTANCE_ROOT_TOKEN}/profile/${f.name}`));
  // Kernel review 3: every profile file is referenced by exactly one argument.
  for (const ref of profiles) if (rest.filter((a) => a === ref).length !== 1) throw bad('profile file reference');
  for (const a of rest) {
    if (a.startsWith('-') && !policy.allowedFlags.includes(a)) throw bad('flag');
    if (a.includes(INSTANCE_ROOT_TOKEN) && !profiles.has(a)) throw bad('path argument');
  }
  for (const [k, v] of Object.entries(p.exec.env)) {
    if (!policy.allowedEnv.includes(k)) throw bad(`env ${k}`);
    // A path value may only name one of the plan's own directories.
    if (v.includes(INSTANCE_ROOT_TOKEN) && !p.dirs.some((d) => v === `${INSTANCE_ROOT_TOKEN}/${d}`)) throw bad('env path');
  }
  for (const k of Object.keys(p.instanceSecrets)) {
    if (!policy.allowedInstanceSecrets.includes(k)) throw bad(`instance secret ${k}`);
    if (k === 'PATH' || k === 'GULING_EXEC' || Object.hasOwn(p.exec.env, k) || policy.allowedEnv.includes(k)) throw bad('shadowing secret');
  }
}

export class Launcher {
  private readonly cfg: LauncherConfig;
  private readonly instances = new Map<string, Inst>();
  private pinnedTenant: string | null = null;
  private pinUsed = false;
  private draining = false;
  private readonly hostUid: number;
  /** Pending post-start cgroup checks (security review M3), by instance (tests await them). */
  readonly cgroupChecks = new Map<string, Promise<boolean>>();
  /** One operation per instance at a time. */
  private readonly ops = new Map<string, Promise<unknown>>();

  constructor(cfg: LauncherConfig) {
    this.cfg = cfg;
    this.hostUid = cfg.hostUid ?? HOST_UID;
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.ops.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.ops.set(id, tail);
    void tail.then(() => {
      if (this.ops.get(id) === tail) this.ops.delete(id);
    });
    return run;
  }

  /** Handles one already-parsed request; every failure becomes a typed error response. */
  async handle(req: LauncherRequest): Promise<LauncherResponse> {
    try {
      return { rid: req.rid, ok: true, result: await this.dispatch(req) };
    } catch (error) {
      if (error instanceof LauncherError) return { rid: req.rid, ok: false, code: error.code, message: error.message };
      this.cfg.log({ level: 'error', event: 'launcher.op-failed', op: req.op, error: (error as NodeJS.ErrnoException).code ?? String(error).slice(0, 200) });
      return { rid: req.rid, ok: false, code: 'internal', message: 'launcher operation failed' };
    }
  }

  private async dispatch(req: LauncherRequest): Promise<unknown> {
    switch (req.op) {
      case 'create':
        return this.serial(req.params.id, () => this.create(req.params));
      case 'start':
        return this.serial(req.id, async () => this.start(req.id, req.rid));
      case 'stop':
        return this.serial(req.id, () => this.stop(req.id, req.keepData));
      case 'restart':
        return this.serial(req.id, async () => {
          const inst = this.instances.get(req.id);
          if (inst === undefined) throw new LauncherError('not-found', 'no such instance');
          const p = req.params ?? inst.params;
          if (p === undefined) throw new LauncherError('launch-invalid', 'restart of an instance never created needs parameters');
          // N4: a restart with new parameters is stop(keepData) + create with the same id; every create check re-runs.
          if (p.id !== req.id || p.tenantId !== inst.ident.tenantId || p.spaceId !== inst.ident.spaceId || p.memberId !== inst.ident.memberId || p.purpose !== inst.ident.purpose) {
            throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
          }
          await this.stop(req.id, true);
          await this.create(p);
          return this.start(req.id, req.rid);
        });
      case 'instructions':
        return this.serial(req.id, async () => {
          const inst = this.instances.get(req.id);
          if (inst?.params === undefined) throw new LauncherError('not-found', 'no such instance');
          this.writeInstructions(inst.params, req.files);
          return undefined;
        });
      case 'pin':
        return this.pin(req.tenantId);
      case 'health':
        return this.health();
      case 'stats':
      case 'list':
        return this.stats();
      case 'residue':
        return this.residue();
      case 'prepare-setup':
        return this.serial(req.id, () => this.prepareSetup(req.id, req.generation, req.pnpmRc, req.allocation));
      case 'prepare':
        return this.serial(req.id, () => this.prepare(req.id, req.generation, req.runs, req.env));
      case 'verify':
        return this.serial(req.id, () => this.verify(req.id, req.generation, req.exec, req.profileFiles, req.profile));
      case 'rebuild':
        return this.serial(req.id, () => this.rebuild(req.id));
      case 'workspace':
        // index-skills and export run next to a running instance (read-only); the others are serialised with it.
        return req.wsop === 'index-skills' || req.wsop === 'export' ? this.workspace(req.id, req.wsop, req.cwd) : this.serial(req.id, () => this.workspace(req.id, req.wsop, req.cwd));
      case 'drop-generations':
        return this.serial(req.id, () => this.dropGenerations(req.id, req.keep));
    }
  }

  // ── Spec 040: profile preparation, verification, rebuild and workspace operations ────────────────────────────────

  private stoppedInstance(id: string): Inst {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if (inst.proc !== undefined) throw new LauncherError('instance-running', 'instance running');
    return inst;
  }

  private shape(): PrepShape {
    if (this.cfg.prep === undefined) throw new LauncherError('sandbox-unavailable', 'profile preparation not configured');
    return this.cfg.prep;
  }

  private auxId(id: string, kind: AuxiliaryKind): string {
    const aux = `${id}-${kind[0]}x`;
    if (aux.length > 63) throw new LauncherError('launch-invalid', 'instance id too long for auxiliary sandboxes');
    return aux;
  }

  private async runAuxSandbox(id: string, kind: AuxiliaryKind, spec: Record<string, unknown>, timeoutMs: number, maxStdout: number) {
    const aux = this.auxId(id, kind);
    const bundle = ensureDirChain(this.cfg.bundles, [aux], 0o700);
    const config = join(bundle, 'config.json');
    if (exists(config)) unlinkSync(config);
    writeFileSync(config, JSON.stringify(spec), { mode: 0o400, flag: 'wx' });
    try {
      const r = await this.cfg.sys.runAux(aux, bundle, timeoutMs, maxStdout);
      // Security review L2: truncated output never passes as a result (a cut-off row list or tar is a failure).
      return r.overflow === true ? { ...r, code: r.code === 0 || r.code === null ? 1 : r.code } : r;
    } finally {
      await this.cfg.sys.runsc('kill', aux).catch(() => undefined);
      await this.cfg.sys.runsc('delete', aux).catch(() => undefined);
      try {
        this.cfg.sys.removeCgroup(aux);
      } catch {
        // absent
      }
      safeRemove(bundle);
    }
  }

  /** Launcher-owned read-only sources of empty placeholders and of the empty home patch (`[]`). */
  private fixedDir(id: string): string {
    const fixed = ensureDirChain(this.cfg.root, [id, 'fixed']);
    const f = join(fixed, 'empty-file');
    if (!exists(f)) writeFileSync(f, '', { mode: 0o444, flag: 'wx' });
    const p = join(fixed, 'empty-patch.yml');
    if (!exists(p)) writeFileSync(p, '[]\n', { mode: 0o444, flag: 'wx' });
    ensureDirChain(this.cfg.root, [id, 'fixed', 'empty-dir'], 0o555);
    return fixed;
  }

  /** The source of each profile entry of a generation: lstat level by level; a link or a wrong type is a mismatch. */
  private profileSources(id: string, profile: ProfileMountParams): { name: string; source: string }[] {
    const data = join(this.dir(id), 'data');
    const genDir = join(data, 'prep', `g${profile.generation}`, 'dsh-home', ...profile.profileDir.split('/'));
    const fixed = this.fixedDir(id);
    const realChain = (() => {
      let cur = join(data, 'prep', `g${profile.generation}`);
      const st = (() => {
        try {
          return lstatSync(cur);
        } catch {
          return undefined;
        }
      })();
      if (st === undefined) throw new LauncherError('generation-missing', 'profile generation missing');
      if (st.isSymbolicLink() || !st.isDirectory()) throw new LauncherError('mount-type-mismatch', 'generation directory');
      for (const s of ['dsh-home', ...profile.profileDir.split('/')]) {
        cur = join(cur, s);
        let x;
        try {
          x = lstatSync(cur);
        } catch {
          return false;
        }
        if (x.isSymbolicLink() || !x.isDirectory()) throw new LauncherError('mount-type-mismatch', 'profile directory');
      }
      return true;
    })();
    return profile.entries.map((e) => {
      let st;
      try {
        st = realChain ? lstatSync(join(genDir, e.name)) : undefined;
      } catch {
        st = undefined;
      }
      if (st === undefined) {
        if (profile.present.includes(e.name)) throw new LauncherError('mount-type-mismatch', `profile entry ${e.name} missing`);
        return { name: e.name, source: e.kind === 'dir' ? join(fixed, 'empty-dir') : join(fixed, 'empty-file') };
      }
      if (st.isSymbolicLink() || (e.kind === 'dir' ? !st.isDirectory() : !st.isFile())) throw new LauncherError('mount-type-mismatch', `profile entry ${e.name}`);
      return { name: e.name, source: join(genDir, e.name) };
    });
  }

  private checkPrepEnv(env: Record<string, string>): void {
    const shape = this.shape();
    for (const [k, v] of Object.entries(env)) {
      if (!this.cfg.policy.allowedEnv.includes(k) && !shape.extraEnv.includes(k)) throw bad(`env ${k}`);
      if (v.includes(INSTANCE_ROOT_TOKEN) && !ALLOWED_DATA_DIRS.some((d) => v === `${INSTANCE_ROOT_TOKEN}/${d}`)) throw bad('env path');
    }
  }

  async prepareSetup(id: string, generation: number, pnpmRc: Record<string, number>, allocation: PrepAllocation): Promise<undefined> {
    // First start prepares before it creates: allocate the instance data under the same rules as create.
    if (this.instances.get(id)?.mounted !== true) this.allocate(id, allocation);
    const inst = this.stoppedInstance(id);
    const n = inst.ident;
    if (n.tenantId !== allocation.tenantId || n.spaceId !== allocation.spaceId || n.memberId !== allocation.memberId || n.purpose !== allocation.purpose) throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
    if (generation === inst.mountedGen) throw new LauncherError('generation-mounted', 'generation is mounted');
    this.shape();
    const data = join(this.dir(id), 'data');
    // A fresh generation every time (design 5.3 premise 1): new homes, a new pnpm store, a new profile.
    await this.cfg.sys.fsops('mkdirs', data, 'prep', SANDBOX_UID);
    await this.cfg.sys.fsops('safe-rm', join(data, 'prep', `g${generation}`), undefined, SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', join(data, 'prep'), `g${generation}`, SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', join(data, 'prep', `g${generation}`), 'dsh-home,home,agents-home', SANDBOX_UID);
    await this.cfg.sys.fsops('pnpmrc', join(data, 'prep', `g${generation}`, 'home'), JSON.stringify(pnpmRc), SANDBOX_UID);
    // The host process opens pkg.sock here (its own `upp/`, same rules as `up/`).
    this.prepareUp(this.dir(id), 'upp');
    if (inst.preparedGen === generation) inst.preparedGen = undefined;
    if (inst.unverifiedGen === generation) inst.unverifiedGen = undefined;
    return undefined;
  }

  async prepare(id: string, generation: number, runs: PrepExec[], env: Record<string, string>): Promise<{ exit: number; ms: number; present: string[]; report: string }> {
    const inst = this.stoppedInstance(id);
    if (generation === inst.mountedGen) throw new LauncherError('generation-mounted', 'generation is mounted');
    const shape = this.shape();
    for (const r of runs) checkPrepRun(r, shape, this.cfg.policy);
    inst.prepEnv = undefined;
    this.checkPrepEnv(env);
    inst.prepEnv = { ...env };
    const dir = this.dir(id);
    const gen = join(dir, 'data', 'prep', `g${generation}`);
    if (!exists(gen)) throw new LauncherError('generation-missing', 'prepare-setup first');
    const node = this.cfg.policy.allowedCommands[0] ?? SANDBOX_NODE;
    const spec = auxiliaryOciSpec({
      id: this.auxId(id, 'prepare'), kind: 'prepare', rootfs: this.cfg.rootfs,
      homes: (['dsh-home', 'home', 'agents-home'] as const).map((name) => ({ name, source: join(gen, name) })),
      readOnly: [{ source: join(dir, 'launch'), destination: '/inst/launch' }],
      upDir: join(dir, 'upp'),
      env: { ...env, GULING_PREP: JSON.stringify({ runs: runs.map((r) => ({ entry: node, args: [r.entry, ...r.args].map((a) => a.split(INSTANCE_ROOT_TOKEN).join('/inst')) })) }) },
      args: [SANDBOX_NODE, PREP_RUNNER_PATH], cwd: '/inst/launch',
    });
    ensureDirChain(this.cfg.root, [id, 'launch']);
    const t0 = Date.now();
    const r = await this.runAuxSandbox(id, 'prepare', spec, runs.length * 120_000 + 30_000, 64 * 1024);
    const ms = Date.now() - t0;
    // Host-side facts: exit status and which entries exist (lstat only, nothing is read).
    let present: string[] = [];
    try {
      present = this.profileSources(id, { generation, profileDir: shape.profileDir, entries: shape.entries, present: [], homePatch: shape.homePatch }).filter((e) => !e.source.includes(`${join(dir, 'fixed')}`)).map((e) => e.name);
    } catch {
      present = [];
    }
    const exit = r.timedOut ? 124 : (r.code ?? 1);
    if (exit === 0) inst.unverifiedGen = generation;
    this.cfg.log({ event: 'launcher.prepared', inst: id, generation, exit, ms });
    return { exit, ms, present, report: r.stdout.toString('utf8').slice(-4096) };
  }

  async verify(id: string, generation: number, exec: PrepExec, profileFiles: { name: string; content: string }[], profile: ProfileMountParams): Promise<{ code: number; stdout: string; ms: number }> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if (profile.generation !== generation) throw bad('profile generation');
    const shape = this.shape();
    checkVerifyExec(exec, shape, profileFiles, this.cfg.policy);
    const dir = this.dir(id);
    const data = join(dir, 'data');
    const sources = this.profileSources(id, profile);
    // A throwaway DSH_HOME / HOME with the generation mounted entry by entry, read-only; no socket, no secret.
    const vroot = join(data, 'prep', `g${generation}`, 'verify');
    await this.cfg.sys.fsops('safe-rm', vroot, undefined, SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', join(data, 'prep', `g${generation}`), 'verify', SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', vroot, 'dsh-home,home,agents-home', SANDBOX_UID);
    await this.cfg.sys.fsops('placeholders', join(vroot, 'dsh-home'), JSON.stringify({ profileDir: profile.profileDir, entries: profile.entries, homePatch: profile.homePatch }), SANDBOX_UID);
    safeRemove(join(dir, 'vprofile'));
    const vprofile = ensureDirChain(this.cfg.root, [id, 'vprofile']);
    for (const f of profileFiles) writeFileSync(join(vprofile, f.name), f.content, { mode: 0o444, flag: 'wx' });
    ensureDirChain(this.cfg.root, [id, 'launch']);
    const fixed = this.fixedDir(id);
    const pd = `/inst/dsh-home/${profile.profileDir}`;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(inst.params?.exec.env ?? inst.prepEnv ?? {})) env[k] = v;
    const spec = auxiliaryOciSpec({
      id: this.auxId(id, 'verify'), kind: 'verify', rootfs: this.cfg.rootfs,
      homes: (['dsh-home', 'home', 'agents-home'] as const).map((name) => ({ name, source: join(vroot, name) })),
      readOnly: [
        ...sources.map((s) => ({ source: s.source, destination: `${pd}/${s.name}` })),
        { source: join(fixed, 'empty-patch.yml'), destination: `/inst/dsh-home/${profile.homePatch}` },
        { source: vprofile, destination: '/inst/profile' },
        { source: join(dir, 'launch'), destination: '/inst/launch' },
      ],
      env, args: [SANDBOX_NODE, exec.entry, ...exec.args.map((a) => a.split(INSTANCE_ROOT_TOKEN).join('/inst'))], cwd: '/inst/launch',
    });
    const t0 = Date.now();
    try {
      const r = await this.runAuxSandbox(id, 'verify', spec, this.cfg.verifyTimeoutMs ?? 60_000, 1024 * 1024);
      if (r.timedOut) throw new LauncherError('verify-timeout', 'verify exceeded its time limit');
      // Security review L3: a freshly prepared generation becomes start-eligible only through a verify that exited 0.
      if (r.code === 0 && inst.unverifiedGen === generation) {
        inst.preparedGen = generation;
        inst.unverifiedGen = undefined;
      }
      return { code: r.code ?? 1, stdout: r.stdout.toString('utf8'), ms: Date.now() - t0 };
    } finally {
      await this.cfg.sys.fsops('safe-rm', vroot, undefined, SANDBOX_UID).catch(() => undefined);
      safeRemove(vprofile);
    }
  }

  async rebuild(id: string): Promise<undefined> {
    this.stoppedInstance(id);
    const data = join(this.dir(id), 'data');
    for (const d of ['dsh-home', 'home', 'agents-home']) await this.cfg.sys.fsops('safe-rm', join(data, d), undefined, SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', data, 'dsh-home,home,agents-home', SANDBOX_UID);
    this.cfg.log({ event: 'launcher.rebuilt', inst: id });
    return undefined;
  }

  private workspaceRunning = 0;
  private readonly workspaceBusy = new Set<string>();

  async workspace(id: string, op: 'quarantine' | 'index-skills' | 'export' | 'reset', cwd?: string): Promise<Record<string, unknown> | { tarBase64: string }> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if ((op === 'quarantine' || op === 'reset') && inst.proc !== undefined) throw new LauncherError('instance-running', 'instance running');
    if (this.workspaceBusy.has(id) || this.workspaceRunning >= (this.cfg.workspaceOpsMax ?? 2)) throw new LauncherError('workspace-ops-busy', 'workspace operations busy');
    this.workspaceBusy.add(id);
    this.workspaceRunning++;
    try {
      const dir = this.dir(id);
      const data = join(dir, 'data');
      await this.cfg.sys.fsops('mkdirs', data, 'ws,presets', SANDBOX_UID);
      const ro = op === 'index-skills' || op === 'export';
      const roots = op === 'index-skills' ? [{ source: join(data, 'dsh-home'), destination: '/roots/dsh-home' }, { source: join(data, 'agents-home'), destination: '/roots/agents-home' }] : [];
      const spaces = [{ source: join(data, 'ws'), destination: '/ws' }, { source: join(data, 'presets'), destination: '/presets' }];
      const spec = auxiliaryOciSpec({
        id: this.auxId(id, 'workspace'), kind: 'workspace', rootfs: this.cfg.rootfs,
        readOnly: [...(ro ? spaces : []), ...roots], readWrite: ro ? [] : spaces,
        env: this.cfg.wsopsShape === undefined ? {} : { WSOPS_SHAPE: this.cfg.wsopsShape }, args: [SANDBOX_NODE, WSOPS_PATH, op, ...(cwd === undefined ? [] : [cwd])], cwd: '/',
      });
      const r = await this.runAuxSandbox(id, 'workspace', spec, 120_000, op === 'export' ? 64 * 1024 * 1024 : 1024 * 1024);
      if (r.timedOut || r.code !== 0) throw new LauncherError('workspace-op-failed', `workspace ${op} failed`);
      if (op === 'export') return { tarBase64: r.stdout.toString('base64') };
      try {
        const parsed = JSON.parse(r.stdout.toString('utf8')) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
        return parsed as Record<string, unknown>;
      } catch {
        throw new LauncherError('workspace-op-failed', 'unparsable workspace result');
      }
    } finally {
      this.workspaceBusy.delete(id);
      this.workspaceRunning--;
    }
  }

  async dropGenerations(id: string, keep: number): Promise<undefined> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if (inst.proc !== undefined && inst.mountedGen !== keep) throw new LauncherError('generation-mounted', 'keep must be the mounted generation');
    const prep = join(this.dir(id), 'data', 'prep');
    if (!exists(prep)) return undefined;
    for (const name of readdirSync(prep)) {
      if (!/^g\d+$/.test(name) || name === `g${keep}` || name === `g${inst.mountedGen ?? -1}`) continue;
      await this.cfg.sys.fsops('safe-rm', join(prep, name), undefined, SANDBOX_UID);
    }
    return undefined;
  }

  health(): LauncherHealth {
    return {
      sandbox: this.cfg.sandboxOk ? 'available' : 'unavailable',
      form: this.cfg.form,
      checks: { ...this.cfg.checks },
      draining: this.draining,
      pinnedTenant: this.pinnedTenant,
      dataBudget: { usedMiB: this.usedMiB(), totalMiB: this.cfg.budgetMiB },
      instances: this.instances.size,
    };
  }

  private usedMiB(): number {
    return [...this.instances.values()].filter((i) => i.mounted).reduce((s, i) => s + i.quotaMiB, 0);
  }

  /** Design 3.1 "固定": once per start, only while no instance directory exists. */
  pin(tenantId: string): { tenantId: string } {
    if (this.pinUsed) throw new LauncherError('already-pinned', 'host already pinned');
    if (this.instances.size > 0 || readdirSync(this.cfg.root).length > 0) throw new LauncherError('host-not-empty', 'host not empty');
    this.pinUsed = true;
    this.pinnedTenant = tenantId;
    this.cfg.log({ event: 'launcher.pinned' });
    return { tenantId };
  }

  private dir(id: string): string {
    return join(this.cfg.root, id);
  }

  /**
   * Allocate (or re-mount) an instance's data tmpfs: sandbox health, pinned tenant, instance limit, data budget and the
   * development quota cap — the checks of create, shared with the first preparation (spec 040: prepare before create).
   */
  private allocate(id: string, a: PrepAllocation): Inst {
    if (!this.cfg.sandboxOk || this.draining) throw new LauncherError('sandbox-unavailable', 'sandbox unavailable');
    if (this.pinnedTenant === null || a.tenantId !== this.pinnedTenant) throw new LauncherError('host-pinned-elsewhere', 'tenant is not the pinned tenant');
    const existing = this.instances.get(id);
    if (existing !== undefined) {
      const e = existing.ident;
      if (e.tenantId !== a.tenantId || e.spaceId !== a.spaceId || e.memberId !== a.memberId || e.purpose !== a.purpose) throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
    } else if ([...this.instances.values()].filter((i) => !i.dataRetained).length >= this.cfg.maxInstances) throw new LauncherError('capacity', 'instance limit reached');
    const quotaMiB = this.cfg.form === 'dev' ? Math.min(a.quotaMiB, this.cfg.devQuotaCapMiB) : a.quotaMiB;
    if (this.usedMiB() + quotaMiB > this.cfg.budgetMiB) throw new LauncherError('data-budget-exceeded', 'host data budget exceeded');
    ensureDirChain(this.cfg.root, [id], 0o711);
    const data = ensureDirChain(this.cfg.root, [id, 'data'], 0o700);
    const inst: Inst = existing ?? { ident: { tenantId: a.tenantId, spaceId: a.spaceId, memberId: a.memberId, purpose: a.purpose }, quotaMiB, mounted: false, gen: 0, dataRetained: false };
    this.cfg.sys.mountTmpfs(data, quotaMiB);
    inst.mounted = true;
    inst.quotaMiB = quotaMiB;
    this.instances.set(id, inst);
    return inst;
  }

  async create(p: CreateParams): Promise<{ quotaMiB: number; dataRetained: boolean }> {
    checkExec(p, this.cfg.policy);
    if (!this.cfg.sandboxOk || this.draining) throw new LauncherError('sandbox-unavailable', 'sandbox unavailable');
    if (this.pinnedTenant === null || p.tenantId !== this.pinnedTenant) throw new LauncherError('host-pinned-elsewhere', 'tenant is not the pinned tenant');
    const existing = this.instances.get(p.id);
    if (existing?.proc !== undefined) throw new LauncherError('exists', 'instance running');
    const fresh = existing?.mounted !== true;
    const inst = fresh ? this.allocate(p.id, p) : existing;
    const e = inst.ident;
    if (e.tenantId !== p.tenantId || e.spaceId !== p.spaceId || e.memberId !== p.memberId || e.purpose !== p.purpose) throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
    const dir = ensureDirChain(this.cfg.root, [p.id], 0o711);
    const data = join(dir, 'data');
    if (inst.params === undefined) {
      // First create (possibly after the first preparation allocated the data).
      await this.cfg.sys.fsops('mkdirs', data, [...p.dirs, WORKSPACE_DIR].join(','), SANDBOX_UID);
    } else {
      // ADR-0017: only the plan's state directories (and the workspace) survive a restart; the others start empty.
      await this.cfg.sys.fsops('mkdirs', data, [...p.dirs, WORKSPACE_DIR].join(','), SANDBOX_UID);
      for (const d of p.dirs.filter((x) => !p.stateDirs.includes(x))) await this.cfg.sys.fsops('empty', join(data, d), undefined, SANDBOX_UID);
    }
    // Spec 040 design 3.4 invariant: only the mounted generation or the one this instance just prepared may start.
    let profileMounts: { source: string; destination: string }[] = [];
    if (p.profile !== undefined) {
      if (p.profile.generation !== inst.mountedGen && p.profile.generation !== inst.preparedGen) throw new LauncherError('generation-not-prepared', 'generation not prepared');
      const sources = this.profileSources(p.id, p.profile);
      // Every start rebuilds profiles/acp: empty mount points only, nothing read (CLAUDE.md exception, AC6).
      try {
        await this.cfg.sys.fsops('placeholders', join(data, 'dsh-home'), JSON.stringify({ profileDir: p.profile.profileDir, entries: p.profile.entries, homePatch: p.profile.homePatch }), SANDBOX_UID);
      } catch {
        throw new LauncherError('mount-type-mismatch', 'profile mount points');
      }
      const fixed = this.fixedDir(p.id);
      profileMounts = [...sources.map((s) => ({ source: s.source, destination: `/inst/dsh-home/${p.profile!.profileDir}/${s.name}` })), { source: join(fixed, 'empty-patch.yml'), destination: `/inst/dsh-home/${p.profile.homePatch}` }];
    }
    inst.params = p;
    this.instances.set(p.id, inst);
    // Launcher-owned, read-only in the sandbox: rebuilt on every create.
    for (const sub of ['instr', 'profile']) safeRemove(join(dir, sub));
    ensureDirChain(this.cfg.root, [p.id, 'instr', p.tenantId, p.spaceId, p.memberId, p.purpose]);
    // Spec 040 AC15: read-only preset instruction directories with a pre-built `work` mount point per preset in the composition.
    const presetMounts: { source: string; destination: string }[] = [];
    for (const h of p.presets ?? []) {
      ensureDirChain(this.cfg.root, [p.id, 'instr', p.tenantId, p.spaceId, p.memberId, '.guling-presets', `${p.purpose}-${h}`, 'work']);
      await this.cfg.sys.fsops('mkdirs', data, 'presets', SANDBOX_UID);
      await this.cfg.sys.fsops('mkdirs', join(data, 'presets'), h, SANDBOX_UID);
      presetMounts.push({ source: join(data, 'presets', h), destination: `${workspacePath(p).replace(/\/[^/]+$/, '')}/.guling-presets/${p.purpose}-${h}/work` });
    }
    this.writeInstructions(p, p.files);
    const profile = ensureDirChain(this.cfg.root, [p.id, 'profile']);
    for (const f of p.profileFiles) writeFileSync(join(profile, f.name), f.content, { mode: 0o444, flag: 'wx' });
    ensureDirChain(this.cfg.root, [p.id, p.launchDir]);
    this.prepareUp(dir);
    const bundle = ensureDirChain(this.cfg.bundles, [p.id], 0o700);
    const spec = personalOciSpec({
      id: p.id, tenantId: p.tenantId, spaceId: p.spaceId, memberId: p.memberId, purpose: p.purpose, instanceDir: dir, rootfs: this.cfg.rootfs,
      limits: p.limits, env: p.exec.env, secrets: p.instanceSecrets, exec: { entry: p.exec.entry, args: p.exec.args }, dirs: p.dirs, launchDir: p.launchDir,
      profileMounts, presetMounts,
    });
    if (p.profile !== undefined) {
      inst.mountedGen = p.profile.generation;
      inst.preparedGen = undefined;
      inst.unverifiedGen = undefined;
    }
    const config = join(bundle, 'config.json');
    if (exists(config)) unlinkSync(config);
    writeFileSync(config, JSON.stringify(spec), { mode: 0o400, flag: 'wx' });
    inst.dataRetained = false;
    this.cfg.log({ event: 'launcher.created', inst: p.id, quotaMiB: inst.quotaMiB, reused: existing !== undefined });
    return { quotaMiB: inst.quotaMiB, dataRetained: existing !== undefined };
  }

  /**
   * N1: `up/` is created in the launcher-owned instance directory and only that directory is handed to the host uid
   * (fchmod 0711, then fchown, through an O_NOFOLLOW descriptor). An existing `up/` (retained data) is left alone; a
   * link planted there is removed (unlink never follows it) and replaced.
   */
  private prepareUp(dir: string, name: 'up' | 'upp' = 'up'): void {
    const up = join(dir, name);
    let st;
    try {
      st = lstatSync(up);
    } catch {
      st = undefined;
    }
    if (st !== undefined && st.isDirectory() && !st.isSymbolicLink()) return;
    if (st !== undefined) unlinkSync(up);
    mkdirSync(up, { mode: 0o700 });
    this.cfg.sys.chownDir(up, this.hostUid, 0o711);
  }

  private writeInstructions(p: CreateParams, files: readonly { path: string; content: string }[]): void {
    const instr = join(this.dir(p.id), 'instr');
    // All paths are checked before anything is written.
    const targets = files.map((f) => {
      if (Buffer.byteLength(f.content, 'utf8') > 65_536) throw new LauncherError('instruction-path-invalid', 'instruction file too large');
      return { ...instructionTarget(f.path, p), content: f.content };
    });
    for (const t of targets) {
      const d = ensureDirChain(instr, t.dirs);
      const target = join(d, t.name);
      if (t.name === 'AGENTS.md' && t.content === '') {
        if (exists(target)) unlinkSync(target);
        continue;
      }
      const tmp = join(d, `.${t.name}.tmp`);
      if (exists(tmp)) unlinkSync(tmp);
      writeFileSync(tmp, t.content, { mode: 0o444, flag: 'wx' });
      renameSync(tmp, target);
    }
  }

  async start(id: string, rid: number): Promise<{ gen: number }> {
    const inst = this.instances.get(id);
    if (inst === undefined) throw new LauncherError('not-found', 'no such instance');
    if (inst.proc !== undefined) throw new LauncherError('exists', 'instance running');
    if (!this.cfg.sandboxOk || this.draining) throw new LauncherError('sandbox-unavailable', 'sandbox unavailable');
    const proc = this.cfg.sys.spawnSandbox(id, join(this.cfg.bundles, id));
    const gen = ++inst.gen;
    inst.proc = proc;
    inst.dataRetained = false;
    // stderr stays in the launcher and is never logged (it may carry instance data).
    proc.stderr?.resume();
    proc.on('error', () => undefined);
    proc.once('exit', (code, signal) => {
      if (inst.proc === proc) inst.proc = undefined;
      this.cfg.emit({ ev: 'exited', id, gen, code, signal });
    });
    const check = this.verifyCgroup(id, inst, proc, this.cfg.cgroupWait?.attempts, this.cfg.cgroupWait?.intervalMs);
    this.cgroupChecks.set(id, check);
    // Security re-review NL2: the host process gets the sandbox's stdio only after its limits are confirmed.
    if (!(await check) || inst.proc !== proc) throw new LauncherError('sandbox-unavailable', 'sandbox limits not confirmed');
    // N1: both ends go to the host process as descriptors (SCM_RIGHTS); no stdio path exists on the filesystem.
    this.cfg.emit({ ev: 'stdio', rid, id, which: 'stdin' }, proc.stdin as unknown as Socket);
    this.cfg.emit({ ev: 'stdio', rid, id, which: 'stdout' }, proc.stdout as unknown as Socket);
    return { gen };
  }

  /**
   * Security review M3: runsc must have applied the limits the launcher wrote. Once the sandbox cgroup exists its values
   * are compared with the requested limits; a mismatch (or no cgroup within the wait) kills the sandbox and drains the
   * host (no new instance until it is recycled).
   */
  private async verifyCgroup(id: string, inst: Inst, proc: ChildProcess, attempts = 50, intervalMs = 100): Promise<boolean> {
    const want = expectedPersonalCgroup(inst.params!.limits);
    let got: Record<string, string> | undefined;
    const matches = () => got !== undefined && Object.entries(want).every(([k, v]) => got![k]?.trim() === v);
    // runsc creates the cgroup first and writes its limits a moment later: wait for them, bounded.
    for (let i = 0; i < attempts && inst.proc === proc; i++) {
      got = this.cfg.sys.readCgroup(id);
      if (matches()) return true;
      await sleep(intervalMs);
    }
    if (inst.proc !== proc) return false; // stopped meanwhile: nothing to hand over
    this.draining = true;
    this.cfg.log({ level: 'alert', event: 'launcher.cgroup-mismatch', inst: id, observed: got ?? null, expected: want });
    await this.cfg.sys.runsc('kill', id).catch(() => undefined);
    return false;
  }

  private async stopSandbox(id: string, inst: Inst | undefined): Promise<void> {
    const proc = inst?.proc;
    await this.cfg.sys.runsc('kill', id).catch(() => undefined);
    if (proc !== undefined) {
      const exited = new Promise<void>((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once('exit', () => r())));
      await Promise.race([exited, sleep(this.cfg.stopWaitMs ?? 5_000)]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
    await this.cfg.sys.runsc('delete', id).catch(() => undefined);
    try {
      this.cfg.sys.removeCgroup(id);
    } catch {
      // absent
    }
    safeRemove(join(this.cfg.bundles, id));
    if (inst !== undefined) inst.proc = undefined;
  }

  async stop(id: string, keepData: boolean): Promise<{ dataRetained: boolean }> {
    const inst = this.instances.get(id);
    if (inst === undefined && !exists(this.dir(id))) throw new LauncherError('not-found', 'no such instance');
    await this.stopSandbox(id, inst);
    if (keepData && inst !== undefined && inst.mounted) {
      inst.dataRetained = true;
      await this.checkResidue(id);
      this.cfg.log({ event: 'launcher.stopped', inst: id, dataRetained: true });
      return { dataRetained: true };
    }
    await this.removeInstanceDir(id, inst);
    this.instances.delete(id);
    await this.checkResidue(id);
    this.cfg.log({ event: 'launcher.stopped', inst: id, dataRetained: false });
    return { dataRetained: false };
  }

  /**
   * Removal without following links: instance data is emptied by fsops as uid 65534 before the unmount; `up/` (host
   * owned) gets a non-recursive rmdir, and when not empty its entries are removed by fsops as the host uid first.
   */
  private async removeInstanceDir(id: string, inst: Inst | undefined): Promise<void> {
    const dir = this.dir(id);
    const data = join(dir, 'data');
    if (inst?.mounted === true) {
      await this.cfg.sys.fsops('empty', data, undefined, SANDBOX_UID);
      this.cfg.sys.umount(data);
      inst.mounted = false;
    }
    for (const sub of ['instr', 'profile', 'fixed', 'vprofile', ...ALLOWED_LAUNCH_DIRS]) safeRemove(join(dir, sub));
    for (const hostDir of ['upp']) {
      const u = join(dir, hostDir);
      let hs;
      try {
        hs = lstatSync(u);
      } catch {
        hs = undefined;
      }
      if (hs !== undefined && (hs.isSymbolicLink() || !hs.isDirectory())) unlinkSync(u);
      else if (hs !== undefined) {
        try {
          rmdirSync(u);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
          await this.cfg.sys.fsops('empty', u, undefined, this.hostUid);
          rmdirSync(u);
        }
      }
    }
    const up = join(dir, 'up');
    let st;
    try {
      st = lstatSync(up);
    } catch {
      st = undefined;
    }
    if (st !== undefined && (st.isSymbolicLink() || !st.isDirectory())) unlinkSync(up);
    else if (st !== undefined) {
      try {
        rmdirSync(up);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
        await this.cfg.sys.fsops('empty', up, undefined, this.hostUid);
        rmdirSync(up);
      }
    }
    try {
      const d = lstatSync(data);
      if (d.isDirectory() && !d.isSymbolicLink()) rmdirSync(data);
    } catch {
      // absent
    }
    rmdirSync(dir);
  }

  private async checkResidue(id: string): Promise<void> {
    let left = false;
    try {
      left = (await this.cfg.sys.runscList()).includes(id) || this.cfg.sys.cgroupExists(id);
    } catch {
      left = true;
    }
    if (left) {
      this.draining = true;
      this.cfg.log({ level: 'alert', event: 'launcher.residue', inst: id });
    }
  }

  stats(): InstanceStat[] {
    return [...this.instances.entries()].map(([id, i]) => {
      const mem = i.proc !== undefined ? this.cfg.sys.memoryCurrent(id) : undefined;
      let used: number | undefined;
      if (i.mounted) {
        try {
          used = this.cfg.sys.statfs(join(this.dir(id), 'data')).usedBytes;
        } catch {
          used = undefined;
        }
      }
      return { id, running: i.proc !== undefined, dataRetained: i.dataRetained, ...(mem === undefined ? {} : { memoryCurrentBytes: mem }), ...(used === undefined ? {} : { dataUsedBytes: used }) };
    });
  }

  async residue(): Promise<{ clean: boolean; sandboxes: string[] }> {
    const known = new Set([...this.instances.entries()].filter(([, i]) => i.proc !== undefined).map(([id]) => id));
    let ids: string[];
    try {
      ids = await this.cfg.sys.runscList();
    } catch {
      return { clean: false, sandboxes: ['<runsc list failed>'] };
    }
    const unknown = ids.filter((x) => !known.has(x));
    return { clean: unknown.length === 0, sandboxes: unknown };
  }

  /** Host process exited: stop every sandbox, unmount every data tmpfs, remove cgroups (design 3.1). */
  async shutdownAll(): Promise<void> {
    for (const [id, inst] of this.instances) {
      await this.stopSandbox(id, inst).catch(() => undefined);
      if (inst.mounted) {
        try {
          this.cfg.sys.umount(join(this.dir(id), 'data'));
          inst.mounted = false;
        } catch {
          // the container restart clears its tmpfs anyway
        }
      }
    }
    this.instances.clear();
  }
}
