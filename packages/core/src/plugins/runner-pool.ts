// Spec 038 design 3a / 4 (ADR-0043): plugin runner containers — tenant-pinned assignment, load, recycle only after
// the data plane confirmed the eviction and the external supervisor observed a new, clean instance; trial idle
// recycling, supervisor polling, production reconcile, startup recycle and the enabling preconditions (AC14).
// The runner's own reports (bootNonce, /state) are diagnostics: restarts and pin release are decided on the
// supervisor's Verdict only.
import type { Clock } from '../clock.ts';
import { systemClock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import type { SupervisorClient, Verdict } from '../supervisor.ts';
import type { PluginBundle } from './rules.ts';
import { RunnerLoadError, type AssignmentRecord, type AssignmentStore, type PluginCatalogControl, type PluginManifestTool, type PluginProblem, type RunnerClass, type RunnerConfig, type RunnerControl } from './types.ts';

export interface RunnerPoolOptions {
  runners: readonly RunnerConfig[];
  supervisors: ReadonlyMap<string, SupervisorClient>;
  control: RunnerControl;
  catalog: PluginCatalogControl;
  assignments: AssignmentStore;
  /** `PLUGIN_PRODUCTION_CLASS` (default disabled until T001b): production runners are never assigned. */
  productionClass: 'enabled' | 'disabled';
  /**
   * Security review M2: runners whose own cgroup limits are guarded only by the supervisor (`rootLimits: supervised`,
   * Docker Desktop without nsdelegate) or whose control key is checked for shape only (`keyCheck: shape`) are used only
   * in the accepted development form (GULING_ALLOW_DEV_PLUGIN_HOST=1), and never when a runner reports userns remapped.
   */
  allowSupervisedRootLimits?: boolean;
  /** Production form (`NODE_ENV=production`): host preconditions (userns-remap, Yama ptrace_scope = 1) verified at install. */
  production?: { hostVerified: boolean };
  /** Reads the bundle to load (draft or version) under RLS. */
  bundleOf(tenantId: string, a: { pluginId: string; draftId: string | null; versionId: string | null }): Promise<{ name: string; bundle: PluginBundle } | undefined>;
  clock?: Clock;
  log?: (e: Record<string, unknown>) => void;
  /** Waits (tests shorten them). */
  recycleTimeoutMs?: number;
  pollIntervalMs?: number;
  trialIdleMs?: number;
  /** Suspend after this many production reloads inside `reloadWindowMs` (default 3 in 10 minutes). */
  reloadLimit?: number;
  reloadWindowMs?: number;
  /** Suspends a published plugin (reload limit); audited by the caller. */
  suspend?(tenantId: string, pluginId: string, reason: string): Promise<void>;
  sleep?(ms: number): Promise<void>;
}

export type Availability = { ok: true } | { ok: false; reason: string };

export interface TrialRequest {
  tenantId: string;
  authorId: string;
  pluginId: string;
  draftId: string;
  bundleHash: string;
}

export interface LoadOutcome {
  runnerId: string;
  manifest: PluginManifestTool[];
  manifestHash: string | null;
  problems: PluginProblem[];
}

/** Why a runner is out of the pool until an operator acts (recycle not observed, supervisor anomaly). */
type Quarantine = Map<string, string>;

export class RunnerPool {
  private readonly o: Required<Pick<RunnerPoolOptions, 'recycleTimeoutMs' | 'pollIntervalMs' | 'trialIdleMs' | 'reloadLimit' | 'reloadWindowMs'>> & RunnerPoolOptions;
  private readonly clock: Clock;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly quarantined: Quarantine = new Map();
  /** Per-runner serialisation: one load / recycle at a time. */
  private readonly locks = new Map<string, Promise<unknown>>();
  private timers: NodeJS.Timeout[] = [];
  /** tenant/plugin → reload times inside the window (production reconcile). */
  private readonly reloads = new Map<string, number[]>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: RunnerPoolOptions) {
    this.o = { recycleTimeoutMs: 90_000, pollIntervalMs: 500, trialIdleMs: 5 * 60_000, reloadLimit: 3, reloadWindowMs: 10 * 60_000, ...options };
    this.clock = options.clock ?? systemClock;
    this.log = options.log ?? (() => undefined);
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const ids = new Set<string>();
    for (const r of options.runners) {
      if (ids.has(r.id)) throw new Error(`duplicate plugin runner ${r.id}`);
      ids.add(r.id);
      if (!options.supervisors.has(r.id)) throw new Error(`plugin runner ${r.id} has no supervisor`);
    }
  }

  /** Runners of a class that may be assigned (production class disabled → none). */
  private candidates(cls: RunnerClass): string[] {
    if (cls === 'production' && this.o.productionClass !== 'enabled') return [];
    return this.o.runners.filter((r) => r.class === cls && !this.quarantined.has(r.id)).map((r) => r.id);
  }

  /**
   * AC14: plugins are usable only when the production host preconditions hold (production form) and at least one
   * runner of the class passes its runsc self-check with the configured class and a reachable, clean supervisor.
   */
  async availability(cls: RunnerClass): Promise<Availability> {
    if (this.o.production !== undefined && !this.o.production.hostVerified) return { ok: false, reason: 'host-preconditions' };
    if (cls === 'production' && this.o.productionClass !== 'enabled') return { ok: false, reason: 'production-class-disabled' };
    for (const id of this.candidates(cls)) if ((await this.runnerUsable(id, cls)) === undefined) return { ok: true };
    return { ok: false, reason: 'no-usable-runner' };
  }

  /** undefined = usable; otherwise why not. */
  private async runnerUsable(id: string, cls: RunnerClass): Promise<string | undefined> {
    try {
      const st = await this.o.control.state(id);
      if (st.sandbox !== 'gvisor') return 'sandbox-unavailable';
      if (st.class !== cls) return 'class-mismatch';
      const devForm = this.o.allowSupervisedRootLimits === true;
      if (st.rootLimits !== 'strict' && !(st.rootLimits === 'supervised' && devForm)) return 'root-limits-not-strict';
      // Independent security review M2: shape-only key checks only in the accepted development form, and that form is
      // never accepted on a host with user namespaces (a userns-remapped host is a production host).
      if (st.keyCheck !== 'strict' && !(st.keyCheck === 'shape' && devForm)) return 'key-check-not-strict';
      if (devForm && st.userns === 'remapped') return 'dev-form-on-remapped-host';
    } catch {
      return 'runner-unreachable';
    }
    try {
      await this.o.supervisors.get(id)!.verify();
    } catch {
      return 'supervisor-unreachable';
    }
    return undefined;
  }

  private async exclusive<T>(runnerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(runnerId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(runnerId, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(runnerId) === next) this.locks.delete(runnerId);
    }
  }

  private verify(runnerId: string): Promise<Verdict> {
    const s = this.o.supervisors.get(runnerId);
    if (s === undefined) return Promise.reject(new Error('no supervisor'));
    return s.verify();
  }

  /**
   * A trial runner loaded with the author's draft at `bundleHash` (reused when the same author already has it ready),
   * then the data plane's catalog refresh. Different authors never share a runner; tenants are pinned per assignment.
   */
  async ensureTrial(req: TrialRequest): Promise<LoadOutcome> {
    const avail = await this.availability('trial');
    if (!avail.ok) throw new DomainError('unavailable', '插件功能暂不可用', { publicCode: 'plugins-unavailable' });
    const mine = (await this.o.assignments.list(req.tenantId)).filter((a) => a.class === 'trial' && a.pluginId === req.pluginId);
    for (const a of mine) {
      if (a.status === 'ready' && a.draftId === req.draftId && a.authorId === req.authorId && a.bundleHash === req.bundleHash && (await this.stillSame(a))) {
        await this.o.assignments.update(req.tenantId, a.runnerId, { touch: true });
        const r = await this.o.catalog.refresh(a.runnerId);
        return { runnerId: a.runnerId, manifest: r.manifest, manifestHash: r.manifestHash, problems: r.problems };
      }
      // Stale (old hash, other state): recycle before loading anew.
      await this.recycle(req.tenantId, a.runnerId, 'rebind');
    }
    const runnerId = await this.o.assignments.claim(req.tenantId, 'trial', this.candidates('trial'), { pluginId: req.pluginId, draftId: req.draftId, versionId: null, authorId: req.authorId, bundleHash: req.bundleHash });
    if (runnerId === undefined) throw new DomainError('unavailable', '插件试跑运行容器繁忙，请稍后再试', { publicCode: 'plugin-runner-unavailable' });
    return this.load(req.tenantId, runnerId);
  }

  /** The supervisor still observes the instance the assignment was loaded on, and it is clean. */
  private async stillSame(a: AssignmentRecord): Promise<boolean> {
    try {
      const v = await this.verify(a.runnerId);
      return v.clean && a.runnerInstance !== null && v.runnerInstance === a.runnerInstance;
    } catch {
      return false;
    }
  }

  /** Loads the claimed assignment (status loading). Any failure recycles the runner and releases the assignment. */
  private async load(tenantId: string, runnerId: string): Promise<LoadOutcome> {
    return this.exclusive(runnerId, async () => {
      const a = await this.o.assignments.get(tenantId, runnerId);
      if (a === undefined) throw new DomainError('unavailable', '插件运行容器暂不可用', { publicCode: 'plugin-runner-unavailable' });
      try {
        // Before loading: the supervisor sees a clean instance and the runner is fresh (nothing loaded, gVisor ready).
        let v = await this.verify(runnerId);
        const st = await this.o.control.state(runnerId);
        if ((await this.runnerUsable(runnerId, a.class)) !== undefined) throw new RunnerLoadError('runner-unusable');
        if (!v.clean || st.loaded !== null || st.sandbox !== 'gvisor' || st.class !== a.class) {
          v = await this.restartObserved(runnerId, v.runnerInstance);
        }
        const source = await this.o.bundleOf(tenantId, a);
        if (source === undefined) throw new RunnerLoadError('bundle-missing');
        await this.o.control.load(runnerId, { tenantId, pluginId: a.pluginId, pluginName: source.name, bundle: source.bundle, bundleHash: a.bundleHash });
        // Record the supervisor-observed instance (never the runner's bootNonce): later checks compare against it.
        const after = await this.verify(runnerId);
        if (!after.clean || after.runnerInstance !== v.runnerInstance) throw new RunnerLoadError('instance-changed');
        await this.o.assignments.update(tenantId, runnerId, { status: 'ready', runnerInstance: after.runnerInstance, touch: true });
        const r = await this.o.catalog.refresh(runnerId);
        return { runnerId, manifest: r.manifest, manifestHash: r.manifestHash, problems: r.problems };
      } catch (error) {
        this.log({ level: 'warn', event: 'plugin.load-failed', tenantId, runnerId, reason: error instanceof RunnerLoadError ? error.code : 'error' });
        await this.recycleLocked(tenantId, runnerId, 'load-failed').catch(() => undefined);
        if (error instanceof RunnerLoadError && error.code === 'load-failed') {
          return { runnerId, manifest: [], manifestHash: null, problems: [{ code: 'load-failed', message: '插件在沙箱中加载失败（默认导出须为 defineConnector 的结果，名称一致，且只导入允许的模块）' }] };
        }
        if (error instanceof DomainError) throw error;
        throw new DomainError('unavailable', '插件运行容器暂不可用，请稍后再试', { publicCode: 'plugin-runner-unavailable' });
      }
    });
  }

  /**
   * Recycle (M1): evict from the data plane's catalog and wait for its confirmation, then restart the runner, then
   * wait for the supervisor to observe a NEW instance that is clean; only then is the assignment (tenant pin) released.
   * Without confirmation or observation the runner leaves the pool (quarantine) and an alert is raised.
   */
  async recycle(tenantId: string, runnerId: string, reason: string): Promise<void> {
    await this.exclusive(runnerId, () => this.recycleLocked(tenantId, runnerId, reason));
  }

  private async recycleLocked(tenantId: string, runnerId: string, reason: string): Promise<void> {
    await this.o.assignments.update(tenantId, runnerId, { status: 'evicting' }).catch(() => undefined);
    try {
      await this.o.catalog.evict(runnerId);
    } catch {
      this.quarantine(runnerId, 'evict-unconfirmed', tenantId);
      throw new DomainError('unavailable', '插件运行容器暂不可用', { publicCode: 'plugin-runner-unavailable' });
    }
    // The instance to see replaced: what the supervisor observes now, or — while the runner container is already
    // restarting by itself (residue, crash) and the supervisor cannot observe it — the instance the assignment was
    // loaded on. Without either the recycle cannot be confirmed: quarantine.
    let before: string | undefined;
    const known = (await this.o.assignments.get(tenantId, runnerId).catch(() => undefined))?.runnerInstance ?? undefined;
    const until = this.clock.now().getTime() + this.o.recycleTimeoutMs;
    for (;;) {
      try {
        before = (await this.verify(runnerId)).runnerInstance;
        break;
      } catch {
        if (known !== undefined) {
          before = known;
          break;
        }
        if (this.clock.now().getTime() > until) break;
        await this.sleep(this.o.pollIntervalMs);
      }
    }
    if (before === undefined) {
      this.quarantine(runnerId, 'supervisor-unreachable', tenantId);
      throw new DomainError('unavailable', '插件运行容器暂不可用', { publicCode: 'plugin-runner-unavailable' });
    }
    try {
      await this.restartObserved(runnerId, before);
    } catch {
      this.quarantine(runnerId, 'recycle-unobserved', tenantId);
      throw new DomainError('unavailable', '插件运行容器暂不可用', { publicCode: 'plugin-runner-unavailable' });
    }
    await this.o.assignments.delete(tenantId, runnerId);
    this.log({ event: 'plugin.runner-recycled', tenantId, runnerId, reason });
  }

  /**
   * POST /recycle, then wait until the supervisor observes another instance id with a clean verdict.
   * A refused request is sent again while the supervisor still observes `previous` (E2, `stack:fault`): a runner that
   * already restarted by itself (crash, residue) is observed as `previous` while its control port does not listen yet
   * (startup self-check), so the first request fails and that instance would never be replaced. A delivered request
   * is never repeated: a runner that accepts it and keeps its instance is quarantined on timeout.
   */
  private async restartObserved(runnerId: string, previous: string): Promise<Verdict> {
    const send = () =>
      this.o.control.recycle(runnerId).then(
        () => true,
        () => false, // a dead runner restarts on its own
      );
    let delivered = await send();
    const until = this.clock.now().getTime() + this.o.recycleTimeoutMs;
    for (;;) {
      try {
        const v = await this.verify(runnerId);
        if (v.runnerInstance !== previous && v.clean) {
          // The runner must also be back with a working sandbox before it is handed out.
          const st = await this.o.control.state(runnerId).catch(() => undefined);
          if (st !== undefined && st.sandbox === 'gvisor' && st.loaded === null) return v;
        } else if (v.runnerInstance === previous && !delivered) {
          delivered = await send();
        }
      } catch {
        // supervisor or runner still restarting
      }
      if (this.clock.now().getTime() > until) throw new Error('recycle not observed');
      await this.sleep(this.o.pollIntervalMs);
    }
  }

  private quarantine(runnerId: string, reason: string, tenantId?: string): void {
    this.quarantined.set(runnerId, reason);
    this.log({ level: 'alert', event: 'plugin.runner-anomaly', runnerId, reason, ...(tenantId ? { tenantId } : {}) });
  }

  /** Operators release a quarantined runner after handling the alert (diagnostics only). */
  quarantinedRunners(): ReadonlyMap<string, string> {
    return this.quarantined;
  }

  /** The data plane reports an anomaly after a call (residue / instance-changed): recycle, alerting on failure. */
  async anomaly(tenantId: string, runnerId: string, reason: string): Promise<void> {
    this.log({ level: 'alert', event: 'plugin.runner-anomaly', tenantId, runnerId, reason });
    await this.recycle(tenantId, runnerId, reason).catch(() => undefined);
  }

  /** Recycles every trial assignment of the tenant whose draft / author / plugin matches (retire, role lost, delete). */
  async recycleMatching(tenantId: string, match: (a: AssignmentRecord) => boolean, reason: string): Promise<void> {
    for (const a of await this.o.assignments.list(tenantId)) if (match(a)) await this.recycle(tenantId, a.runnerId, reason).catch(() => undefined);
  }

  /** Whether any assignment of the tenant still loads the plugin (delete waits for none). */
  async holds(tenantId: string, pluginId: string): Promise<boolean> {
    return (await this.o.assignments.list(tenantId)).some((a) => a.pluginId === pluginId);
  }

  /** Server start: every trial assignment is recycled (the server cannot know what happened while it was down). */
  async recycleAllTrial(): Promise<void> {
    for (const tenantId of await this.o.assignments.sweepTenants()) {
      for (const a of await this.o.assignments.list(tenantId)) if (a.class === 'trial') await this.recycle(tenantId, a.runnerId, 'server-start').catch(() => undefined);
    }
  }

  /** Every 60 s: trial assignments without sessions, idle longer than PLUGIN_TRIAL_IDLE_MINUTES. */
  async sweepIdle(): Promise<void> {
    const now = this.clock.now().getTime();
    for (const tenantId of await this.o.assignments.sweepTenants()) {
      for (const a of await this.o.assignments.list(tenantId)) {
        if (a.class !== 'trial' || this.locks.has(a.runnerId)) continue;
        if (now - a.lastUsedAt.getTime() < this.o.trialIdleMs) continue;
        if ((await this.o.assignments.sessionsUsing(tenantId, a.runnerId)) > 0) continue;
        await this.recycle(tenantId, a.runnerId, 'idle').catch(() => undefined);
      }
    }
  }

  /**
   * Every 10 s (supervisor): an instance change, a non-clean verdict or an unreachable runner / supervisor marks a
   * trial assignment `restarted` and recycles it; production assignments are left to the reconcile loop.
   */
  async poll(): Promise<void> {
    for (const tenantId of await this.o.assignments.sweepTenants()) {
      for (const a of await this.o.assignments.list(tenantId)) {
        if (this.locks.has(a.runnerId)) continue;
        // `restarted` is durable (the data plane's post-call verify failed, security review M1): always recycle, even
        // when the runner looks clean again now.
        if (a.status === 'restarted') {
          this.log({ level: 'alert', event: 'plugin.runner-anomaly', tenantId, runnerId: a.runnerId, reason: 'marked' });
          await this.recycle(tenantId, a.runnerId, 'anomaly').catch(() => undefined);
          continue;
        }
        if (a.status !== 'ready') continue;
        if (await this.stillSame(a)) continue;
        this.log({ level: 'warn', event: 'plugin.runner-restarted', tenantId, runnerId: a.runnerId });
        await this.o.assignments.update(tenantId, a.runnerId, { status: 'restarted' }).catch(() => undefined);
        if (a.class === 'trial') await this.recycle(tenantId, a.runnerId, 'restarted').catch(() => undefined);
      }
    }
  }

  /**
   * Every 30 s: each active published plugin needs a ready production assignment with the current hash on the
   * observed instance. Otherwise evict and reload; 3 reloads in 10 minutes suspend the plugin. With the production
   * class disabled nothing is assigned (serving state `pending-capacity`, `production-class-disabled`).
   */
  async reconcile(only?: readonly string[]): Promise<void> {
    if (this.o.productionClass !== 'enabled') return;
    for (const tenantId of only ?? (await this.o.assignments.sweepTenants())) {
      const all = await this.o.assignments.list(tenantId);
      for (const p of await this.o.assignments.publishedPlugins(tenantId)) {
        const current = all.filter((a) => a.class === 'production' && a.pluginId === p.pluginId);
        const good = current.find((a) => a.status === 'ready' && a.versionId === p.versionId && a.bundleHash === p.bundleHash);
        if (good !== undefined && (await this.stillSame(good))) continue;
        for (const a of current) await this.recycle(tenantId, a.runnerId, 'reconcile').catch(() => undefined);
        // Reloads are counted per plugin in this process (an assignment row is deleted on recycle); a server restart
        // starts a new window. The limit-th reload inside the window suspends the plugin instead.
        const now = this.clock.now().getTime();
        const key = `${tenantId}/${p.pluginId}`;
        const history = (this.reloads.get(key) ?? []).filter((t) => now - t < this.o.reloadWindowMs);
        if (current.length > 0 || this.reloads.has(key)) history.push(now);
        this.reloads.set(key, history);
        if (history.length >= this.o.reloadLimit) {
          this.reloads.delete(key);
          await this.o.suspend?.(tenantId, p.pluginId, 'reload-limit');
          this.log({ level: 'alert', event: 'plugin.suspended', tenantId, pluginId: p.pluginId, reason: 'reload-limit' });
          continue;
        }
        const runnerId = await this.o.assignments.claim(tenantId, 'production', this.candidates('production'), { pluginId: p.pluginId, draftId: null, versionId: p.versionId, authorId: null, bundleHash: p.bundleHash });
        if (runnerId === undefined) continue; // pending-capacity
        await this.o.assignments.update(tenantId, runnerId, { reloads: history.length, reloadWindowStart: history.length > 0 ? new Date(history[0]!) : null });
        await this.load(tenantId, runnerId).catch(() => undefined);
      }
    }
  }

  /** Background loops (unref'd). */
  start(): void {
    const loop = (fn: () => Promise<void>, ms: number, name: string) => {
      const t = setInterval(() => void fn().catch((error: unknown) => this.log({ level: 'warn', event: 'plugin.loop-failed', loop: name, error: String(error).slice(0, 200) })), ms);
      t.unref();
      this.timers.push(t);
    };
    loop(() => this.sweepIdle(), 60_000, 'idle');
    loop(() => this.poll(), 10_000, 'poll');
    loop(() => this.reconcile(), 30_000, 'reconcile');
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
