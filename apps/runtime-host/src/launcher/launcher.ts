// The personal host launcher (spec 039 design 3.1–3.4). Runs as uid 0 with the container's 6 capabilities and is the
// only process that mounts tmpfs, runs runsc, writes cgroups and creates instance directories. It accepts only the
// typed requests of `launcher-protocol.ts` from the host process and generates every OCI spec itself
// (`personalOciSpec`). It never creates, chowns, chmods or recursively deletes anything inside a directory the host
// process can write (`up/`), and resolves every path it creates level by level with lstat.
import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { expectedPersonalCgroup, personalOciSpec, type HostForm, type KernelChecks } from '@guling/gvisor';
import { ALLOWED_LAUNCH_DIRS, LauncherError, type CreateParams, type InstanceStat, type LauncherEvent, type LauncherHealth, type LauncherRequest, type LauncherResponse } from '../launcher-protocol.ts';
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
  fsops(op: 'mkdirs' | 'safe-rm' | 'empty', path: string, arg: string | undefined, uid: number): Promise<void>;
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
}

interface Inst {
  params: CreateParams;
  quotaMiB: number;
  mounted: boolean;
  proc?: ChildProcess;
  gen: number;
  dataRetained: boolean;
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
          // N4: a restart with new parameters is stop(keepData) + create with the same id; every create check re-runs.
          if (p.id !== req.id || p.tenantId !== inst.params.tenantId || p.spaceId !== inst.params.spaceId || p.memberId !== inst.params.memberId || p.purpose !== inst.params.purpose) {
            throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
          }
          await this.stop(req.id, true);
          await this.create(p);
          return this.start(req.id, req.rid);
        });
      case 'instructions':
        return this.serial(req.id, async () => {
          const inst = this.instances.get(req.id);
          if (inst === undefined) throw new LauncherError('not-found', 'no such instance');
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
    }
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

  async create(p: CreateParams): Promise<{ quotaMiB: number; dataRetained: boolean }> {
    checkExec(p, this.cfg.policy);
    if (!this.cfg.sandboxOk || this.draining) throw new LauncherError('sandbox-unavailable', 'sandbox unavailable');
    if (this.pinnedTenant === null || p.tenantId !== this.pinnedTenant) throw new LauncherError('host-pinned-elsewhere', 'tenant is not the pinned tenant');
    const existing = this.instances.get(p.id);
    if (existing !== undefined) {
      if (existing.proc !== undefined) throw new LauncherError('exists', 'instance running');
      const e = existing.params;
      if (e.tenantId !== p.tenantId || e.spaceId !== p.spaceId || e.memberId !== p.memberId || e.purpose !== p.purpose) throw new LauncherError('launch-invalid', 'identity of an instance cannot change');
    } else if ([...this.instances.values()].filter((i) => !i.dataRetained).length >= this.cfg.maxInstances) throw new LauncherError('capacity', 'instance limit reached');
    const quotaMiB = this.cfg.form === 'dev' ? Math.min(p.quotaMiB, this.cfg.devQuotaCapMiB) : p.quotaMiB;
    if (existing?.mounted !== true && this.usedMiB() + quotaMiB > this.cfg.budgetMiB) throw new LauncherError('data-budget-exceeded', 'host data budget exceeded');
    const dir = ensureDirChain(this.cfg.root, [p.id], 0o711);
    const data = ensureDirChain(this.cfg.root, [p.id, 'data'], 0o700);
    const inst: Inst = existing ?? { params: p, quotaMiB, mounted: false, gen: 0, dataRetained: false };
    if (!inst.mounted) {
      this.cfg.sys.mountTmpfs(data, quotaMiB);
      inst.mounted = true;
      inst.quotaMiB = quotaMiB;
      this.instances.set(p.id, inst);
      await this.cfg.sys.fsops('mkdirs', data, [...p.dirs, WORKSPACE_DIR].join(','), SANDBOX_UID);
    } else {
      // ADR-0017: only the plan's state directories (and the workspace) survive a restart; the others start empty.
      await this.cfg.sys.fsops('mkdirs', data, [...p.dirs, WORKSPACE_DIR].join(','), SANDBOX_UID);
      for (const d of p.dirs.filter((x) => !p.stateDirs.includes(x))) await this.cfg.sys.fsops('empty', join(data, d), undefined, SANDBOX_UID);
    }
    inst.params = p;
    this.instances.set(p.id, inst);
    // Launcher-owned, read-only in the sandbox: rebuilt on every create.
    for (const sub of ['instr', 'profile']) safeRemove(join(dir, sub));
    ensureDirChain(this.cfg.root, [p.id, 'instr', p.tenantId, p.spaceId, p.memberId, p.purpose]);
    this.writeInstructions(p, p.files);
    const profile = ensureDirChain(this.cfg.root, [p.id, 'profile']);
    for (const f of p.profileFiles) writeFileSync(join(profile, f.name), f.content, { mode: 0o444, flag: 'wx' });
    ensureDirChain(this.cfg.root, [p.id, p.launchDir]);
    this.prepareUp(dir);
    const bundle = ensureDirChain(this.cfg.bundles, [p.id], 0o700);
    const spec = personalOciSpec({
      id: p.id, tenantId: p.tenantId, spaceId: p.spaceId, memberId: p.memberId, purpose: p.purpose, instanceDir: dir, rootfs: this.cfg.rootfs,
      limits: p.limits, env: p.exec.env, secrets: p.instanceSecrets, exec: { entry: p.exec.entry, args: p.exec.args }, dirs: p.dirs, launchDir: p.launchDir,
    });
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
  private prepareUp(dir: string): void {
    const up = join(dir, 'up');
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
    const want = expectedPersonalCgroup(inst.params.limits);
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
    for (const sub of ['instr', 'profile', ...ALLOWED_LAUNCH_DIRS]) safeRemove(join(dir, sub));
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
