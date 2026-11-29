// The personal host launcher (spec 039 design 3.1–3.4). Runs as uid 0 with the container's 6 capabilities and is the
// only process that mounts tmpfs, runs runsc, writes cgroups and creates instance directories. It accepts only the
// typed requests of `launcher-protocol.ts` from the host process and generates every OCI spec itself
// (`personalOciSpec`). It never creates, chowns, chmods or recursively deletes anything inside a directory the host
// process can write (`up/`), and resolves every path it creates level by level with lstat.
import type { ChildProcess } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { AUX_SUFFIX, auxiliaryOciSpec, expectedPersonalCgroup, INTAKE_CORE_DIR, INTAKE_PATH, PACK_DRAFT_PATH, personalOciSpec, PREP_RUNNER_PATH, READ_FILE_PATH, SANDBOX_NODE, TRIVY_PATH, VIEW_REGISTRY_PATH, WSOPS_PATH, workspacePath, type AuxiliaryKind, type HostForm, type KernelChecks } from '@guling/gvisor';
import { ALLOWED_DATA_DIRS, ALLOWED_LAUNCH_DIRS, LauncherError, type BuildPackage, type CreateParams, type InstanceStat, type IntakeVerify, type LauncherEvent, type LauncherHealth, type LauncherRequest, type LauncherResponse, type PrepAllocation, type PrepExec, type ProfileMountParams } from '../launcher-protocol.ts';
import { safeRemove } from './fsops.ts';
import { ensureDirChain, instructionTarget, isRealDirChain } from './paths.ts';

export const HOST_UID = 10010;
export const SANDBOX_UID = 65534;
const INSTANCE_ROOT_TOKEN = '${INSTANCE_ROOT}';

export interface LauncherSys {
  mountTmpfs(target: string, sizeMiB: number): void;
  umount(target: string): void;
  /**
   * Spec 051 revision (2026-11-26): kernel overlayfs `lower` (the pristine generation entry, never written) +
   * `upper` / `work` (instance data) at `target`, so plugins can write into their own package directories.
   */
  mountOverlay(lower: string, upper: string, work: string, target: string): void;
  /** Workspace persistence (2026-11-29): `mount --bind source target`, then remounted nosuid,nodev. */
  bindMount(source: string, target: string): void;
  /** statfs of a mounted data tmpfs (design 3.1 "磁盘用量": never a tree walk); `freeBytes` for the workspace keep root. */
  statfs(path: string): { usedBytes: number; freeBytes?: number };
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
  /** Spec 021 table A A10: the suite's HMAC hash for the intake report's redacted-path HMACs (default sha256, intl). */
  intakeHmacAlg?: 'sha256' | 'sm3';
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
  /**
   * Spec 041: `intake` hosts accept only intake jobs (never instances); `personal` (default) the reverse. Spec 043 AC2:
   * `personal-nonprod` hosts accept only authoring instances, `personal` hosts never.
   */
  hostClass?: 'personal' | 'personal-nonprod' | 'intake';
  /** Spec 043 AC7: the dialect's packing shape (`PACK_SHAPE`, set by the runtime image), handed to the packing and indexing scripts. */
  packShape?: string;
  /** AUTHORING_PACK_TIMEOUT_MS (30–300 s, default 120 s). */
  packTimeoutMs?: number;
  /** Spec 043: the dialect's registry variables (AUTHORING_ENV); in an authoring instance their value is the loopback relay only. */
  authoringEnv?: readonly string[];
  /** Spec 041: the read-only vulnerability database directory of an intake host (INTAKE_VULNDB_DIR). */
  vulndbDir?: string;
  /** Spec 041: concurrent intake jobs per host (2). */
  intakeJobsMax?: number;
  /** Spec 041: the intake archive limit (MARKET_ARCHIVE_MAX_BYTES, only lower than 64 MiB). */
  archiveMaxBytes?: number;
  /**
   * Workspace persistence (2026-11-29, prototype period; compose-dev only): a launcher-owned directory on a persistent
   * volume (`WORKSPACE_KEEP_DIR`). Each instance's workspace `data/ws` is a bind mount of `<keep>/<T>/<S>/<M>/<P>`, so a
   * member's workspace (drafts included) survives instance rebuilds, host container restarts and redeploys; homes, the
   * profile and everything else stay in the instance data tmpfs. Absent: the workspace lives in the tmpfs (spec 039).
   */
  workspaceKeep?: string;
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
  /**
   * Spec 041 T001 E2: the approved-build command — the package manager entry, its fixed first argument and the flag that
   * carries the per-package allowlist (from the dialect through the image's PREP_SHAPE; the launcher spells none of it).
   */
  build?: { entry: string; command: string; allowFlag: string };
}

/**
 * Spec 041 AC13: the build argv is exactly `<command> <names…> <allowFlag><{"name@version": true, …}>` for the approved
 * packages (names and keys sorted and unique); anything else is refused.
 */
/**
 * Spec 050 design §5: the reference sandbox's view-registry record of served packages, checked for shape and size (at
 * most `SERVED_MAX` entries — the intake report's package limit, so a whole archive fits; npm names, short versions;
 * anything malformed → none) and kept only for the candidate archive's own packages.
 */
export const SERVED_MAX = 2_000;
export function servedOf(raw: unknown, candidate: ReadonlySet<string>): { name: string; version: string }[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > SERVED_MAX) return [];
  const out: { name: string; version: string }[] = [];
  for (const x of raw) {
    const name = (x as { name?: unknown } | null)?.name;
    const version = (x as { version?: unknown } | null)?.version;
    if (typeof name !== 'string' || typeof version !== 'string' || name.length > 214 || version.length > 64 || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name) || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) return [];
    if (candidate.has(`${name}@${version}`) && !out.some((o) => o.name === name && o.version === version)) out.push({ name, version });
  }
  return out;
}

export function checkBuildExec(exec: PrepExec, shape: PrepShape, packages: readonly BuildPackage[]): void {
  const b = shape.build;
  if (b === undefined) throw bad('build');
  if (exec.entry !== b.entry) throw bad('build entry');
  const specs = [...new Set(packages.map((p) => `${p.name}@${p.version}`))].toSorted();
  if (specs.some((s) => !PKG_SPEC.test(s))) throw bad('build package');
  const names = [...new Set(packages.map((p) => p.name))].toSorted();
  const want = [b.command, ...names, `${b.allowFlag}${JSON.stringify(Object.fromEntries(specs.map((s) => [s, true])))}`];
  if (exec.args.length !== want.length || exec.args.some((x, i) => x !== want[i])) throw bad('build arguments');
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
  /** Spec 051 revision: mounted package overlays (`pw/e<n>`), unmounted when the sandbox stops. */
  overlays?: string[];
  /** Security review L2: the overlays were mounted (upper emptied) by the last create and not yet used by a run. */
  overlaysFresh?: boolean;
  /** The last create's bundle mounts package overlays (a start then needs them fresh). */
  usesOverlays?: boolean;
  /** Prepared (exit 0) but not yet verified: start-eligible only after a verify of it exits 0 (security review L3). */
  unverifiedGen?: number;
  /** Spec 041: the pnpm settings the generation was set up with (rewritten as constants after a build). */
  pnpmRc?: Record<string, number>;
  /** Workspace persistence: `data/ws` is a bind mount of this persistent workspace (`T/S/M/P` below the keep root). */
  wsKeep?: string;
}

const INTAKE_REASON = /^[a-z][a-z0-9-]{1,48}$/;
/** Workspace persistence: the keep volume must have at least this much free space for a binding (prototype mitigation). */
const KEEP_MIN_FREE_BYTES = 1024 * 1024 * 1024;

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
/** Spec 043: the only registry an authoring instance's package manager may name (its loopback `pkg` forwarder). */
const AUTHORING_REGISTRY = 'http://127.0.0.1:18082/';
/** The data tmpfs holds the plan's directories and the workspace. */
const WORKSPACE_DIR = 'ws';
/** Spec 051 revision: upper / work layers of the package overlays, in the instance data tmpfs (never in the sandbox). */
const PKG_RW_DIR = 'pkg-rw';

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
    const intakeOp = req.op.startsWith('intake-');
    // Spec 041 AC5: an intake host runs no instance, a personal host no intake job.
    if ((this.cfg.hostClass ?? 'personal') === 'intake' && !intakeOp && !['health', 'stats', 'list', 'residue'].includes(req.op)) throw new LauncherError('intake-host', 'intake host: no instance operations');
    if ((this.cfg.hostClass ?? 'personal') !== 'intake' && intakeOp) throw new LauncherError('not-found', 'not an intake host');
    switch (req.op) {
      case 'build':
        return this.serial(req.id, () => this.build(req.id, req.generation, req.exec, req.packages));
      case 'intake-scan':
        return this.intakeScan(req.job, Buffer.from(req.archiveBase64, 'base64'), req.formats, Buffer.from(req.pathHmacKeyBase64, 'base64'));
      case 'intake-vuln':
        return this.intakeVuln(req.job, req.sbom);
      case 'intake-reference':
        return this.intakeReference(req.job, req.runs, req.env, req.verify);
      case 'intake-read-file':
        return this.intakeReadFile(req.job, Buffer.from(req.archiveBase64, 'base64'), req.package, req.path);
      case 'intake-done':
        return this.intakeDone(req.job);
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
        return req.wsop === 'index-skills' || req.wsop === 'export' || req.wsop === 'read-skill' || req.wsop === 'index-plugins' ? this.workspace(req.id, req.wsop, req.cwd, req.name) : this.serial(req.id, () => this.workspace(req.id, req.wsop, req.cwd));
      case 'authoring-pack':
        // Spec 043 AC7: next to a running instance (read-only shared mount); one per instance.
        return this.authoringPack(req.id, req.dir, req.limits);
      case 'workspace-seed':
        // Spec 053: next to a running instance (it writes only a directory that did not exist).
        return this.workspaceSeed(req.id, req.target, req.files);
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
    const aux = `${id}-${AUX_SUFFIX[kind]}`;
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
    inst.pnpmRc = { ...pnpmRc };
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

  /**
   * Spec 041 AC13: approved dependency builds of a freshly prepared, not yet verified generation. A new sandbox with only
   * the generation's homes (no `upp/`, no socket, no network, no secret), the exact build shape, 300 s. Afterwards the
   * launcher rewrites its own pnpm settings of the generation with constants (never reading what is there).
   */
  async build(id: string, generation: number, exec: PrepExec, packages: BuildPackage[]): Promise<{ ms: number }> {
    const inst = this.stoppedInstance(id);
    // Spec 043 AC9 (coordinator decision 5): an authoring instance's generations never build.
    if (inst.ident.purpose === 'authoring') throw new LauncherError('instance-class', 'authoring instances never build');
    if (generation === inst.mountedGen) throw new LauncherError('generation-mounted', 'generation is mounted');
    if (generation !== inst.unverifiedGen) throw new LauncherError('generation-not-prepared', 'build only between prepare and verify');
    const shape = this.shape();
    checkBuildExec(exec, shape, packages);
    const gen = join(this.dir(id), 'data', 'prep', `g${generation}`);
    if (!exists(gen)) throw new LauncherError('generation-missing', 'prepare first');
    const env: Record<string, string> = { ...inst.prepEnv };
    const spec = auxiliaryOciSpec({
      id: this.auxId(id, 'build'), kind: 'build', rootfs: this.cfg.rootfs,
      homes: (['dsh-home', 'home', 'agents-home'] as const).map((name) => ({ name, source: join(gen, name) })),
      env, args: [exec.entry, ...exec.args], cwd: `/inst/dsh-home/${shape.profileDir}`,
    });
    const t0 = Date.now();
    let ok = false;
    try {
      const r = await this.runAuxSandbox(id, 'build', spec, 300_000, 64 * 1024);
      ok = !r.timedOut && r.code === 0;
    } finally {
      // The launcher's own file of the generation, rewritten from constants whatever the build did to it.
      await this.cfg.sys.fsops('safe-rm', join(gen, 'home', '.config'), undefined, SANDBOX_UID);
      await this.cfg.sys.fsops('pnpmrc', join(gen, 'home'), JSON.stringify(inst.pnpmRc ?? {}), SANDBOX_UID);
    }
    const ms = Date.now() - t0;
    this.cfg.log({ event: 'launcher.built', inst: id, generation, ok, ms, packages: packages.length });
    if (!ok) {
      inst.unverifiedGen = undefined;
      throw new LauncherError('build-failed', 'build failed');
    }
    return { ms };
  }

  // ── Spec 041: intake jobs (HOST_CLASS=intake) ─────────────────────────────────────────────────────────────────────

  private readonly jobs = new Set<string>();
  /** Spec 050: each open job's candidate archive packages (`name@version`, from its scan report) — the served filter. */
  private readonly jobPackages = new Map<string, Set<string>>();

  private jobsRoot(): string {
    return ensureDirChain(this.cfg.root, ['i'], 0o711);
  }

  /** A new job directory with its read-only inputs (archive, formats, key); at most `intakeJobsMax` jobs at a time. */
  private openJob(job: string, inputs: Record<string, Buffer | string>): string {
    if (this.jobs.has(job)) throw new LauncherError('exists', 'job exists');
    if (this.jobs.size >= (this.cfg.intakeJobsMax ?? 2)) throw new LauncherError('intake-busy', 'intake host busy');
    this.jobs.add(job);
    const root = this.jobsRoot();
    safeRemove(join(root, job));
    const input = ensureDirChain(root, [job, 'in'], 0o755);
    for (const [name, data] of Object.entries(inputs)) writeFileSync(join(input, name), data, { mode: 0o444, flag: 'wx' });
    return join(root, job);
  }

  private jobDir(job: string): string {
    const d = join(this.jobsRoot(), job);
    if (!this.jobs.has(job) || !exists(d)) throw new LauncherError('not-found', 'no such job');
    return d;
  }

  /** Only a reason code ever leaves an intake sandbox's failure (no output text). */
  private intakeFailure(r: { code: number | null; stdout: Buffer; timedOut: boolean; overflow?: boolean }): LauncherError {
    if (r.timedOut) return new LauncherError('intake-failed', 'intake-timeout');
    if (r.overflow === true) return new LauncherError('intake-failed', 'intake-report-invalid');
    const line = r.stdout.toString('utf8').trim();
    return new LauncherError('intake-failed', INTAKE_REASON.test(line) && line.length < 50 ? line : 'intake-crash');
  }

  async intakeScan(job: string, archive: Buffer, formats: unknown[], key: Buffer): Promise<{ report: unknown }> {
    if (archive.length > (this.cfg.archiveMaxBytes ?? 67_108_864)) throw new LauncherError('intake-failed', 'archive-too-large');
    if (key.length < 32) throw bad('path key');
    const dir = this.openJob(job, { archive, 'formats.json': JSON.stringify(formats), 'path-hmac.key': key });
    const spec = auxiliaryOciSpec({
      id: this.auxId(job, 'intake-scan'), kind: 'intake-scan', rootfs: this.cfg.rootfs,
      readOnly: [{ source: join(dir, 'in'), destination: '/in' }],
      env: { GULING_INTAKE_DIR: '/in', GULING_INTAKE_HMAC_ALG: this.cfg.intakeHmacAlg ?? 'sha256', GULING_CORE_DIR: INTAKE_CORE_DIR, MARKET_ARCHIVE_MAX_BYTES: String(this.cfg.archiveMaxBytes ?? 67_108_864) },
      args: [SANDBOX_NODE, INTAKE_PATH], cwd: '/',
    });
    const r = await this.runAuxSandbox(job, 'intake-scan', spec, 120_000, 8 * 1024 * 1024);
    if (r.timedOut || r.code !== 0 || r.overflow === true) throw this.intakeFailure(r);
    let report: unknown;
    try {
      report = JSON.parse(r.stdout.toString('utf8')) as unknown;
    } catch {
      throw new LauncherError('intake-failed', 'intake-report-invalid');
    }
    // Spec 050: the candidate's package list (the server re-checks every package against the archive) filters `served`.
    const pkgs = (report as { packages?: unknown })?.packages;
    this.jobPackages.set(job, new Set(Array.isArray(pkgs) ? pkgs.flatMap((p) => (typeof p?.name === 'string' && typeof p?.version === 'string' ? [`${p.name}@${p.version}`] : [])) : []));
    return { report };
  }

  private vulndbDigest: { key: string; sha256: string } | undefined;
  /**
   * Security review L1: SHA-256 of the mounted trivy.db, computed inside a no-network sandbox over the read-only database
   * (the launcher never reads file contents) and cached by size and mtime (lstat). The server compares it with the import
   * record of the database the intake is meant to use.
   */
  private async vulndbSha256(job: string): Promise<string> {
    const st = lstatSync(join(this.cfg.vulndbDir!, 'db', 'trivy.db'));
    const key = `${st.size}:${st.mtimeMs}`;
    if (this.vulndbDigest?.key === key) return this.vulndbDigest.sha256;
    const spec = auxiliaryOciSpec({
      id: this.auxId(job, 'intake-vuln'), kind: 'intake-vuln', rootfs: this.cfg.rootfs,
      readOnly: [{ source: this.cfg.vulndbDir!, destination: '/vulndb' }],
      env: { HOME: '/tmp', TMPDIR: '/tmp' },
      args: [SANDBOX_NODE, '-e', "const h=require('crypto').createHash('sha256');require('fs')['createRead'+'Stream']('/vulndb/db/trivy.db').on('data',(c)=>h.update(c)).on('end',()=>process.stdout.write(h.digest('hex'))).on('error',()=>process.exit(1))"], cwd: '/tmp',
    });
    const r = await this.runAuxSandbox(job, 'intake-vuln', spec, 120_000, 1024);
    const out = r.stdout.toString('utf8').trim();
    if (r.timedOut || r.code !== 0 || !/^[0-9a-f]{64}$/.test(out)) throw new LauncherError('intake-failed', 'vulndb-unavailable');
    this.vulndbDigest = { key, sha256: out };
    return out;
  }

  /** Trivy on the SBOM only: the archive is not mounted; the database read-only; no network. */
  async intakeVuln(job: string, sbom: Record<string, unknown>): Promise<{ result: unknown; vulndbSha256: string }> {
    const dir = this.jobDir(job);
    if (this.cfg.vulndbDir === undefined) throw new LauncherError('intake-failed', 'vulndb-unavailable');
    // A directory of its own holding only the SBOM (the archive's `in/` is never mounted here).
    safeRemove(join(dir, 'vin'));
    const vulndbSha256 = await this.vulndbSha256(job);
    const vin = ensureDirChain(dir, ['vin'], 0o755);
    writeFileSync(join(vin, 'sbom.json'), JSON.stringify(sbom), { mode: 0o444, flag: 'wx' });
    const spec = auxiliaryOciSpec({
      id: this.auxId(job, 'intake-vuln'), kind: 'intake-vuln', rootfs: this.cfg.rootfs,
      readOnly: [{ source: vin, destination: '/in' }, { source: this.cfg.vulndbDir, destination: '/vulndb' }],
      env: { HOME: '/tmp', TMPDIR: '/tmp' },
      args: [TRIVY_PATH, 'sbom', '--offline-scan', '--skip-db-update', '--cache-dir', '/vulndb', '--format', 'json', '--quiet', '/in/sbom.json'], cwd: '/tmp',
    });
    const r = await this.runAuxSandbox(job, 'intake-vuln', spec, 120_000, 8 * 1024 * 1024);
    if (r.timedOut || r.code !== 0 || r.overflow === true) throw new LauncherError('intake-failed', r.timedOut ? 'intake-timeout' : 'vuln-scan-failed');
    try {
      return { result: JSON.parse(r.stdout.toString('utf8')) as unknown, vulndbSha256 };
    } catch {
      throw new LauncherError('intake-failed', 'vuln-scan-failed');
    }
  }

  /**
   * Reference preparation (AC11): a job-local profile, the loopback view registry over this archive only (no network,
   * no socket), the exact bootstrap / add shapes; then one verify sandbox per policy over the read-only profile entries.
   * The add's output tail is returned only for the dialect's engine-incompatibility check (never a decision basis).
   */
  async intakeReference(job: string, runs: PrepExec[], env: Record<string, string>, verify: IntakeVerify[]): Promise<{ code: number; tail: string; verify: { policy: string; code: number; stdout: string }[]; served: { name: string; version: string }[] }> {
    const dir = this.jobDir(job);
    const shape = this.shape();
    for (const r of runs) checkPrepRun(r, shape, this.cfg.policy);
    this.checkPrepEnv(env);
    // The job's profile directory belongs to the sandbox user (like an instance's data); the inputs in `in/` stay root's.
    safeRemove(join(dir, 'prep'));
    const prep = ensureDirChain(dir, ['prep'], 0o700);
    this.cfg.sys.chownDir(prep, SANDBOX_UID, 0o700);
    await this.cfg.sys.fsops('mkdirs', prep, 'dsh-home,home,agents-home', SANDBOX_UID);
    await this.cfg.sys.fsops('pnpmrc', join(prep, 'home'), JSON.stringify({ fetchRetries: 0, fetchTimeout: 30_000 }), SANDBOX_UID);
    const node = this.cfg.policy.allowedCommands[0] ?? SANDBOX_NODE;
    // Security review L3: an input directory of its own with only the archive (no path HMAC key, no formats).
    safeRemove(join(dir, 'rin'));
    const rin = ensureDirChain(dir, ['rin'], 0o755);
    linkSync(join(dir, 'in', 'archive'), join(rin, 'archive'));
    const spec = auxiliaryOciSpec({
      id: this.auxId(job, 'intake-reference'), kind: 'intake-reference', rootfs: this.cfg.rootfs,
      homes: (['dsh-home', 'home', 'agents-home'] as const).map((name) => ({ name, source: join(prep, name) })),
      readOnly: [{ source: rin, destination: '/in' }],
      env: { ...env, GULING_VIEW_REGISTRY: VIEW_REGISTRY_PATH, GULING_INTAKE_DIR: '/in', GULING_CORE_DIR: INTAKE_CORE_DIR, GULING_PREP: JSON.stringify({ runs: runs.map((r) => ({ entry: node, args: [r.entry, ...r.args].map((a) => a.split(INSTANCE_ROOT_TOKEN).join('/inst')) })) }) },
      args: [SANDBOX_NODE, PREP_RUNNER_PATH], cwd: '/inst/home',
    });
    // Spec 050 (security review L3): room for the served list of a whole archive (≤ 2,000 entries of ≤ ~300 bytes) and the
    // run tails; an overflow leaves `served` empty (own-package rows then count as restricted — fail closed).
    const r = await this.runAuxSandbox(job, 'intake-reference', spec, runs.length * 120_000 + 30_000, 1024 * 1024);
    const code = r.timedOut ? 124 : (r.code ?? 1);
    let tail = '';
    let served: { name: string; version: string }[] = [];
    try {
      const rep = JSON.parse(r.stdout.toString('utf8')) as { report?: { tail?: unknown }[]; served?: unknown };
      tail = rep.report?.map((x) => String(x.tail ?? '')).join('\n').slice(-4096) ?? '';
      served = servedOf(rep.served, this.jobPackages.get(job) ?? new Set());
    } catch {
      tail = '';
      served = [];
    }
    const results: { policy: string; code: number; stdout: string }[] = [];
    if (code === 0) {
      for (const [n, v] of verify.entries()) {
        checkVerifyExec(v.exec, shape, v.profileFiles, this.cfg.policy);
        results.push({ policy: v.policy, ...(await this.intakeVerify(job, dir, n, v, env)) });
      }
    }
    return { code, tail, verify: results, served };
  }

  private async intakeVerify(job: string, dir: string, n: number, v: IntakeVerify, env: Record<string, string>): Promise<{ code: number; stdout: string }> {
    const shape = this.shape();
    const pd = join(dir, 'prep', 'dsh-home', ...shape.profileDir.split('/'));
    const fixed = ensureDirChain(dir, ['fixed'], 0o755);
    if (!exists(join(fixed, 'empty-file'))) writeFileSync(join(fixed, 'empty-file'), '', { mode: 0o444, flag: 'wx' });
    if (!exists(join(fixed, 'empty-patch.yml'))) writeFileSync(join(fixed, 'empty-patch.yml'), '[]\n', { mode: 0o444, flag: 'wx' });
    ensureDirChain(dir, ['fixed', 'empty-dir'], 0o555);
    const sources = v.profile.entries.map((e) => {
      let st;
      try {
        st = lstatSync(join(pd, e.name));
      } catch {
        st = undefined;
      }
      if (st === undefined) return { name: e.name, source: e.kind === 'dir' ? join(fixed, 'empty-dir') : join(fixed, 'empty-file') };
      if (st.isSymbolicLink() || (e.kind === 'dir' ? !st.isDirectory() : !st.isFile())) throw new LauncherError('intake-failed', 'reference-failed');
      return { name: e.name, source: join(pd, e.name) };
    });
    safeRemove(join(dir, `v${n}`));
    const vroot = ensureDirChain(dir, [`v${n}`], 0o700);
    this.cfg.sys.chownDir(vroot, SANDBOX_UID, 0o700);
    await this.cfg.sys.fsops('mkdirs', vroot, 'dsh-home,home,agents-home', SANDBOX_UID);
    await this.cfg.sys.fsops('placeholders', join(vroot, 'dsh-home'), JSON.stringify({ profileDir: shape.profileDir, entries: shape.entries, homePatch: shape.homePatch }), SANDBOX_UID);
    const files = ensureDirChain(dir, [`p${n}`], 0o755);
    for (const f of v.profileFiles) writeFileSync(join(files, f.name), f.content, { mode: 0o444, flag: 'wx' });
    const launch = ensureDirChain(dir, ['launch'], 0o755);
    const target = `/inst/dsh-home/${shape.profileDir}`;
    const spec = auxiliaryOciSpec({
      id: this.auxId(job, 'intake-reference'), kind: 'intake-reference', rootfs: this.cfg.rootfs,
      homes: (['dsh-home', 'home', 'agents-home'] as const).map((name) => ({ name, source: join(vroot, name) })),
      readOnly: [...sources.map((s) => ({ source: s.source, destination: `${target}/${s.name}` })), { source: join(fixed, 'empty-patch.yml'), destination: `/inst/dsh-home/${shape.homePatch}` }, { source: files, destination: '/inst/profile' }, { source: launch, destination: '/inst/launch' }],
      env, args: [SANDBOX_NODE, v.exec.entry, ...v.exec.args.map((a) => a.split(INSTANCE_ROOT_TOKEN).join('/inst'))], cwd: '/inst/launch',
    });
    const r = await this.runAuxSandbox(job, 'intake-reference', spec, this.cfg.verifyTimeoutMs ?? 60_000, 1024 * 1024);
    return { code: r.timedOut ? 124 : (r.code ?? 1), stdout: r.code === 0 ? r.stdout.toString('utf8') : '' };
  }

  /** One file of an archive for review (≤ 1 MiB); a job of its own, deleted afterwards. */
  async intakeReadFile(job: string, archive: Buffer, pkg: { name: string; version: string }, path: string): Promise<{ base64: string }> {
    if (archive.length > (this.cfg.archiveMaxBytes ?? 67_108_864)) throw new LauncherError('intake-failed', 'archive-too-large');
    const dir = this.openJob(job, { archive });
    try {
      const spec = auxiliaryOciSpec({
        id: this.auxId(job, 'intake-read-file'), kind: 'intake-read-file', rootfs: this.cfg.rootfs,
        readOnly: [{ source: join(dir, 'in'), destination: '/in' }],
        env: { GULING_INTAKE_DIR: '/in', GULING_CORE_DIR: INTAKE_CORE_DIR, GULING_READ: JSON.stringify({ name: pkg.name, version: pkg.version, path }) },
        args: [SANDBOX_NODE, READ_FILE_PATH], cwd: '/',
      });
      const r = await this.runAuxSandbox(job, 'intake-read-file', spec, 60_000, 1_500_000);
      if (r.timedOut || r.code !== 0 || r.overflow === true) throw this.intakeFailure(r);
      const b64 = r.stdout.toString('utf8').trim();
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || Buffer.from(b64, 'base64').length > 1024 * 1024) throw new LauncherError('intake-failed', 'intake-report-invalid');
      return { base64: b64 };
    } finally {
      this.intakeDone(job);
    }
  }

  /** The job directory goes, whole (never following links). */
  intakeDone(job: string): undefined {
    safeRemove(join(this.jobsRoot(), job));
    this.jobs.delete(job);
    this.jobPackages.delete(job);
    return undefined;
  }

  /** Startup of an intake host: no job survives a restart. */
  clearIntakeJobs(): void {
    const root = this.jobsRoot();
    for (const name of readdirSync(root)) safeRemove(join(root, name));
    this.jobs.clear();
    this.jobPackages.clear();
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
  private readSkillRunning = 0;
  private readonly workspaceBusy = new Set<string>();
  private readonly packBusy = new Set<string>();

  async workspace(id: string, op: 'quarantine' | 'index-skills' | 'export' | 'reset' | 'read-skill' | 'index-plugins', cwd?: string, name?: string): Promise<Record<string, unknown> | { tarBase64: string }> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if ((op === 'quarantine' || op === 'reset') && inst.proc !== undefined) throw new LauncherError('instance-running', 'instance running');
    if (op === 'read-skill' && (cwd === undefined || name === undefined)) throw new LauncherError('launch-invalid', 'read-skill needs cwd and name');
    this.ensureBound(id, inst);
    const max = this.cfg.workspaceOpsMax ?? 2;
    if (this.workspaceBusy.has(id) || this.workspaceRunning >= max) throw new LauncherError('workspace-ops-busy', 'workspace operations busy');
    // Spec 042 (security review M2): `read-skill` holds at most one slot and never the last free one, so quarantine,
    // reset and export always find a slot.
    if (op === 'read-skill' && (this.readSkillRunning >= 1 || this.workspaceRunning >= max - 1)) throw new LauncherError('workspace-ops-busy', 'workspace operations busy');
    this.workspaceBusy.add(id);
    this.workspaceRunning++;
    if (op === 'read-skill') this.readSkillRunning++;
    try {
      const dir = this.dir(id);
      const data = join(dir, 'data');
      await this.cfg.sys.fsops('mkdirs', data, 'ws,presets', SANDBOX_UID);
      const ro = op === 'index-skills' || op === 'export' || op === 'read-skill';
      // Personal skill roots only for `index-skills` (front matter); `read-skill` reads workspace skills only (spec 042).
      const roots = op === 'index-skills' ? [{ source: join(data, 'dsh-home'), destination: '/roots/dsh-home' }, { source: join(data, 'agents-home'), destination: '/roots/agents-home' }] : [];
      const spaces = [{ source: join(data, 'ws'), destination: '/ws' }, { source: join(data, 'presets'), destination: '/presets' }];
      // Spec 043 AC13 (kernel review L4): `index-plugins` mounts ONLY the workspace, ro,nosuid,nodev,noexec.
      const plugins = op === 'index-plugins';
      const spec = auxiliaryOciSpec({
        id: this.auxId(id, 'workspace'), kind: 'workspace', rootfs: this.cfg.rootfs,
        readOnly: plugins ? [] : [...(ro ? spaces : []), ...roots], readWrite: ro || plugins ? [] : spaces,
        ...(plugins ? { readOnlyNoExec: [{ source: join(data, 'ws'), destination: '/ws' }] } : {}),
        env: { ...(this.cfg.wsopsShape === undefined ? {} : { WSOPS_SHAPE: this.cfg.wsopsShape }), ...(plugins && this.cfg.packShape !== undefined ? { PACK_SHAPE: this.cfg.packShape } : {}) },
        args: [SANDBOX_NODE, WSOPS_PATH, op, ...(cwd === undefined ? [] : [cwd]), ...(op === 'read-skill' ? [name!] : [])], cwd: '/',
      });
      const r = await this.runAuxSandbox(id, 'workspace', spec, op === 'read-skill' ? 10_000 : 120_000, op === 'export' ? 64 * 1024 * 1024 : 1024 * 1024);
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
      if (op === 'read-skill') this.readSkillRunning--;
    }
  }

  /**
   * Spec 043 AC7: packs one workspace directory of an authoring instance in a one-shot sandbox — the workspace shared
   * read-only (ro,nosuid,nodev,noexec; the instance may run), `/run/up` holding only the author-view relay the host process
   * opened in `upk/`, no kernel home, home, agents home, preset, model or data upstream, no credential, only PACK_SHAPE in
   * the environment. Shares the per-host workspace slots; one per instance. Exit 0: the archive (base64, ≤ 64 MiB);
   * exit 2: the script's `{ code, items }`; anything else `pack-failed` / `pack-timeout`. Nothing is read here.
   */
  async authoringPack(id: string, dir: string, limits: { files: number; bytes: number }): Promise<{ archiveBase64: string } | { failure: { code: string; items: string[] } }> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if (inst.ident.purpose !== 'authoring' || this.cfg.hostClass !== 'personal-nonprod') throw new LauncherError('instance-class', 'not an authoring instance');
    if (this.cfg.packShape === undefined) throw new LauncherError('sandbox-unavailable', 'packing not configured');
    this.ensureBound(id, inst);
    const max = this.cfg.workspaceOpsMax ?? 2;
    if (this.packBusy.has(id) || this.workspaceRunning >= max) throw new LauncherError('workspace-ops-busy', 'workspace operations busy');
    this.packBusy.add(id);
    this.workspaceRunning++;
    try {
      const d = this.dir(id);
      const data = join(d, 'data');
      await this.cfg.sys.fsops('mkdirs', data, 'ws', SANDBOX_UID);
      this.prepareUp(d, 'upk');
      const spec = auxiliaryOciSpec({
        id: this.auxId(id, 'pack'), kind: 'pack', rootfs: this.cfg.rootfs,
        readOnlyNoExec: [{ source: join(data, 'ws'), destination: '/ws' }],
        upDir: join(d, 'upk'),
        env: { PACK_SHAPE: this.cfg.packShape, GULING_CORE_DIR: INTAKE_CORE_DIR },
        args: [SANDBOX_NODE, PACK_DRAFT_PATH, dir, String(limits.files), String(limits.bytes)], cwd: '/',
      });
      const r = await this.runAuxSandbox(id, 'pack', spec, this.cfg.packTimeoutMs ?? 120_000, 64 * 1024 * 1024 + 1);
      if (r.timedOut) return { failure: { code: 'pack-timeout', items: [] } };
      if (r.code === 0 && r.overflow !== true) return { archiveBase64: r.stdout.toString('base64') };
      if (r.code === 2 && r.stdout.length <= 128 * 1024) {
        try {
          const f = JSON.parse(r.stdout.toString('utf8')) as { code?: unknown; items?: unknown };
          const code = typeof f.code === 'string' && /^pack-[a-z-]{1,40}$/.test(f.code) ? f.code : 'pack-failed';
          const items = Array.isArray(f.items) ? f.items.filter((x): x is string => typeof x === 'string').slice(0, 200).map((x) => x.slice(0, 512)) : [];
          return { failure: { code, items } };
        } catch {
          // unparsable: pack-failed below
        }
      }
      return { failure: { code: 'pack-failed', items: [] } };
    } finally {
      this.packBusy.delete(id);
      this.workspaceRunning--;
    }
  }

  /**
   * Spec 053 ("修改此插件"): the files of an installed plugin version (read from its archive in the intake host's read-file
   * sandbox and checked against the stored file list by the server) are staged in a launcher-owned directory and written
   * into a NEW workspace directory by the workspace sandbox (`wsops seed`: never following links). Authoring instances on
   * non-production hosts only; shares the per-host workspace slots.
   */
  async workspaceSeed(id: string, target: string, files: { path: string; base64: string }[]): Promise<Record<string, unknown>> {
    const inst = this.instances.get(id);
    if (inst === undefined || !inst.mounted) throw new LauncherError('not-found', 'no such instance');
    if (inst.ident.purpose !== 'authoring' || this.cfg.hostClass !== 'personal-nonprod') throw new LauncherError('instance-class', 'not an authoring instance');
    const max = this.cfg.workspaceOpsMax ?? 2;
    if (this.workspaceBusy.has(id) || this.workspaceRunning >= max) throw new LauncherError('workspace-ops-busy', 'workspace operations busy');
    this.ensureBound(id, inst);
    this.workspaceBusy.add(id);
    this.workspaceRunning++;
    const d = this.dir(id);
    const stage = join(d, 'seed-in');
    try {
      const data = join(d, 'data');
      await this.cfg.sys.fsops('mkdirs', data, 'ws', SANDBOX_UID);
      safeRemove(stage);
      ensureDirChain(d, ['seed-in'], 0o755);
      writeFileSync(join(stage, 'payload.json'), JSON.stringify(files), { mode: 0o444, flag: 'wx' });
      const spec = auxiliaryOciSpec({
        id: this.auxId(id, 'workspace'), kind: 'workspace', rootfs: this.cfg.rootfs,
        readOnly: [{ source: stage, destination: '/seed' }], readWrite: [{ source: join(data, 'ws'), destination: '/ws' }],
        env: {}, args: [SANDBOX_NODE, WSOPS_PATH, 'seed', target], cwd: '/',
      });
      const r = await this.runAuxSandbox(id, 'workspace', spec, 60_000, 64 * 1024);
      if (r.timedOut || r.code !== 0) throw new LauncherError('workspace-op-failed', 'workspace seed failed');
      try {
        const parsed = JSON.parse(r.stdout.toString('utf8')) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
        return parsed as Record<string, unknown>;
      } catch {
        throw new LauncherError('workspace-op-failed', 'unparsable workspace result');
      }
    } finally {
      safeRemove(stage);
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
    // Spec 043 AC2: a non-production personal host holds only authoring instances, a personal host never one.
    if ((a.purpose === 'authoring') !== (this.cfg.hostClass === 'personal-nonprod')) throw new LauncherError('launch-invalid', 'instance class does not match the host class');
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
    try {
      this.bindWorkspace(id, inst);
    } catch (error) {
      // Nothing half-mounted stays behind: the tmpfs goes again (it holds nothing yet).
      try {
        this.cfg.sys.umount(data);
        inst.mounted = false;
      } catch {
        // left mounted: removed with the instance
      }
      if (existing === undefined) this.instances.delete(id);
      throw error;
    }
    return inst;
  }

  /**
   * Workspace persistence (2026-11-29): binds `<keep>/<T>/<S>/<M>/<P>` over the instance's `data/ws`. Both the mount point
   * and the keep levels are created by the launcher, every level lstat-checked (never a link): root-owned 0711 down to the
   * leaf, which is handed to the sandbox user 0700 (like the data tmpfs). One instance per workspace: a retained (stopped)
   * instance of the same identity gives its binding up; a running one refuses (`exists`). A no-op without a keep root.
   */
  private bindWorkspace(id: string, inst: Inst): void {
    const keep = this.cfg.workspaceKeep;
    if (keep === undefined || inst.wsKeep !== undefined) return;
    const e = inst.ident;
    const key = [e.tenantId, e.spaceId, e.memberId, e.purpose];
    const keyText = key.join('/');
    for (const [otherId, other] of this.instances) {
      if (otherId === id || other.wsKeep !== keyText) continue;
      // Security review L: neither a running sandbox nor a running workspace / packing sandbox loses the workspace.
      if (other.proc !== undefined || this.workspaceBusy.has(otherId) || this.packBusy.has(otherId)) throw new LauncherError('exists', 'workspace in use by another instance');
      this.unbindWorkspace(otherId, other);
    }
    // Security review M (prototype mitigation): the keep volume has no per-workspace quota; a nearly full disk refuses.
    const free = this.cfg.sys.statfs(keep).freeBytes;
    if (free !== undefined && free < KEEP_MIN_FREE_BYTES) {
      this.cfg.log({ level: 'alert', event: 'launcher.workspace-keep-full', freeMiB: Math.floor(free / 1024 / 1024) });
      throw new LauncherError('data-budget-exceeded', 'workspace volume nearly full');
    }
    // The mount point in the freshly mounted (empty) data tmpfs, created and handed over like the launcher's own levels.
    const ws = ensureDirChain(this.cfg.root, [id, 'data', WORKSPACE_DIR], 0o700);
    this.cfg.sys.chownDir(ws, SANDBOX_UID, 0o700);
    const leaf = ensureDirChain(keep, key, 0o711);
    this.cfg.sys.chownDir(leaf, SANDBOX_UID, 0o700);
    this.cfg.sys.bindMount(leaf, ws);
    inst.wsKeep = keyText;
    this.cfg.log({ event: 'launcher.workspace-bound', inst: id });
  }

  /** Releases the persistent workspace binding before anything empties or unmounts the instance data. Throws when it cannot. */
  private unbindWorkspace(id: string, inst: Inst | undefined): void {
    if (inst?.wsKeep === undefined) return;
    // Security review L: the mount point is a real directory (no link anywhere on the way) before umount resolves it.
    if (!isRealDirChain(this.cfg.root, [id, 'data', WORKSPACE_DIR])) throw new LauncherError('internal', 'workspace mount point missing');
    this.cfg.sys.umount(join(this.dir(id), 'data', WORKSPACE_DIR));
    inst.wsKeep = undefined;
  }

  /**
   * Security review L: an instance that gave its workspace binding up (a newer instance of the same identity took it) binds
   * it again before it uses its workspace — never silently the empty tmpfs directory. Refuses while another holds it.
   */
  private ensureBound(id: string, inst: Inst): void {
    if (this.cfg.workspaceKeep !== undefined && inst.mounted && inst.wsKeep === undefined) this.bindWorkspace(id, inst);
  }

  async create(p: CreateParams): Promise<{ quotaMiB: number; dataRetained: boolean }> {
    checkExec(p, this.cfg.policy);
    // Spec 043 AC2 (kernel review L6): class ↔ host class, policy ↔ class (the protocol already ties purpose ↔ class).
    if ((p.instanceClass === 'authoring') !== (this.cfg.hostClass === 'personal-nonprod') || (p.instanceClass === 'authoring') !== (p.capabilityPolicy === 'authoring')) throw new LauncherError('launch-invalid', 'instance class does not match the host class');
    for (const k of this.cfg.authoringEnv ?? []) if (Object.hasOwn(p.exec.env, k) && (p.instanceClass !== 'authoring' || p.exec.env[k] !== AUTHORING_REGISTRY)) throw bad(`env ${k}`);
    if (!this.cfg.sandboxOk || this.draining) throw new LauncherError('sandbox-unavailable', 'sandbox unavailable');
    if (this.pinnedTenant === null || p.tenantId !== this.pinnedTenant) throw new LauncherError('host-pinned-elsewhere', 'tenant is not the pinned tenant');
    const existing = this.instances.get(p.id);
    if (existing?.proc !== undefined) throw new LauncherError('exists', 'instance running');
    const fresh = existing?.mounted !== true;
    const inst = fresh ? this.allocate(p.id, p) : existing;
    if (!fresh) this.ensureBound(p.id, inst);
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
      const writable = await this.mountPackageOverlays(p.id, inst, p.profile, sources);
      profileMounts = [
        ...sources.map((s) => ({ source: writable.get(s.name) ?? s.source, destination: `/inst/dsh-home/${p.profile!.profileDir}/${s.name}`, ...(writable.has(s.name) ? { rw: true } : {}) })),
        { source: join(fixed, 'empty-patch.yml'), destination: `/inst/dsh-home/${p.profile.homePatch}` },
      ];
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
    // Spec 043 AC7: an authoring instance's packing relay directory (host-owned, like `up/`).
    if (p.instanceClass === 'authoring') this.prepareUp(dir, 'upk');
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
   * Spec 051 revision (2026-11-26): DSH plugins may write into their own package directory (e.g. `<plugin>/output/`).
   * Each directory entry of the generation (`node_modules`) is mounted read-write in the sandbox through a kernel
   * overlayfs whose lower layer is the pristine generation entry (never written: verify and `--dump-config` keep
   * running against it) and whose upper layer lives in the instance data tmpfs (quota-bound). The upper layer is
   * emptied before every start, so nothing a plugin wrote survives a restart or a new generation. The launcher only
   * lstat-checks the entry (profileSources) and never opens it.
   */
  private async mountPackageOverlays(id: string, inst: Inst, profile: ProfileMountParams, sources: readonly { name: string; source: string }[]): Promise<Map<string, string>> {
    if (!this.unmountPackageOverlays(inst)) throw new LauncherError('sandbox-unavailable', 'package overlay still mounted');
    const out = new Map<string, string>();
    const dirEntries = profile.entries.map((e, i) => ({ ...e, i })).filter((e) => e.kind === 'dir');
    const genDir = join(this.dir(id), 'data', 'prep', `g${profile.generation}`);
    const data = join(this.dir(id), 'data');
    const chosen = dirEntries.flatMap((e) => {
      const s = sources.find((x) => x.name === e.name);
      return s !== undefined && s.source.startsWith(`${genDir}/`) ? [{ name: e.name, lower: s.source, n: `e${e.i}` }] : [];
    });
    inst.usesOverlays = false;
    if (chosen.length === 0) return out;
    await this.cfg.sys.fsops('mkdirs', data, PKG_RW_DIR, SANDBOX_UID);
    this.clearOverlayWork(data);
    await this.cfg.sys.fsops('empty', join(data, PKG_RW_DIR), undefined, SANDBOX_UID);
    await this.cfg.sys.fsops('mkdirs', join(data, PKG_RW_DIR), chosen.flatMap((c) => [`${c.n}-u`, `${c.n}-w`]).join(','), SANDBOX_UID);
    safeRemove(join(this.dir(id), 'pw'));
    for (const c of chosen) {
      const target = ensureDirChain(this.cfg.root, [id, 'pw', c.n]);
      const upper = join(data, PKG_RW_DIR, `${c.n}-u`);
      const work = join(data, PKG_RW_DIR, `${c.n}-w`);
      // overlayfs option syntax: a path holding `,`, `:` or `\\` would change the meaning of the option string.
      if ([c.lower, upper, work].some((x) => /[,:\\\s]/.test(x))) throw new LauncherError('mount-type-mismatch', 'overlay path');
      this.cfg.sys.mountOverlay(c.lower, upper, work, target);
      (inst.overlays ??= []).push(target);
      out.set(c.name, target);
    }
    inst.overlaysFresh = true;
    inst.usesOverlays = true;
    return out;
  }

  /**
   * The kernel creates `<n>-w/work` (and `index`) inside each overlay work directory as root with mode 000: fsops as uid
   * 65534 cannot empty it, so every later start, stop or removal of the instance failed with `fsops empty failed`
   * (test server 2026-11-27). Called only with every overlay unmounted and no sandbox running; the launcher (root)
   * removes those entries itself, never following a link (lstat, then chmod of a real directory, then safeRemove).
   */
  private clearOverlayWork(data: string): void {
    const rw = join(data, PKG_RW_DIR);
    let names: string[];
    try {
      const st = lstatSync(rw);
      if (!st.isDirectory()) return;
      names = readdirSync(rw);
    } catch {
      return;
    }
    for (const n of names.filter((x) => x.endsWith('-w'))) {
      const w = join(rw, n);
      const st = lstatSync(w);
      if (!st.isDirectory()) continue;
      for (const k of readdirSync(w)) {
        const e = join(w, k);
        const es = lstatSync(e);
        if (es.isDirectory()) chmodSync(e, 0o700);
        safeRemove(e);
      }
    }
  }

  /** Security review L1: a target that fails to unmount stays recorded (false), so nothing is emptied under it. */
  private unmountPackageOverlays(inst: Inst | undefined): boolean {
    if (inst === undefined) return true;
    inst.overlaysFresh = false;
    const left: string[] = [];
    for (const t of inst.overlays ?? []) {
      try {
        this.cfg.sys.umount(t);
      } catch {
        left.push(t);
      }
    }
    inst.overlays = left;
    return left.length === 0;
  }

  /**
   * N1: `up/` is created in the launcher-owned instance directory and only that directory is handed to the host uid
   * (fchmod 0711, then fchown, through an O_NOFOLLOW descriptor). An existing `up/` (retained data) is left alone; a
   * link planted there is removed (unlink never follows it) and replaced.
   */
  private prepareUp(dir: string, name: 'up' | 'upp' | 'upk' = 'up'): void {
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
    // Security review L2: package overlays are used by exactly one run after the create that emptied them.
    if (inst.usesOverlays === true && inst.overlaysFresh !== true) throw new LauncherError('generation-not-prepared', 'package overlays not fresh: create first');
    inst.overlaysFresh = false;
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
    this.unmountPackageOverlays(inst);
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
    if (!this.unmountPackageOverlays(inst)) throw new LauncherError('sandbox-unavailable', 'package overlay still mounted');
    if (inst?.mounted === true) {
      this.clearOverlayWork(data);
      // The persistent workspace is never emptied with the instance data: unbound first (a failure stops the removal).
      this.unbindWorkspace(id, inst);
      await this.cfg.sys.fsops('empty', data, undefined, SANDBOX_UID);
      this.cfg.sys.umount(data);
      inst.mounted = false;
    }
    for (const sub of ['instr', 'profile', 'fixed', 'vprofile', 'pw', ...ALLOWED_LAUNCH_DIRS]) safeRemove(join(dir, sub));
    // Spec 043: an authoring instance's packing relay directory `upk/` (host owned) goes the same way as `upp/`.
    for (const hostDir of ['upp', 'upk']) {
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
      try {
        this.unbindWorkspace(id, inst);
      } catch {
        // the container restart drops the binding anyway (the persistent workspace itself is untouched)
      }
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
