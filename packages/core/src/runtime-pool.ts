// Runtime pool (ADR-0003, spec 003 AC1–AC3, AC8, AC9b): space-config-keyed DSH instances behind runtime-host.
import { createHash, randomBytes } from 'node:crypto';
import { withInstanceSecrets, type HarnessEvent, type KernelAdapter, type KernelDriver, type KernelProfile, type LaunchPlan, type StdioChannel } from '@guling/kernel-port';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { DomainError } from './errors.ts';

export type InstanceStatus = 'starting' | 'ready' | 'draining' | 'failed' | 'stopped';

export interface InstanceRecord {
  id: string;
  tenantId: string;
  routeKey: string;
  kernelVersion: string;
  dialect: string;
  host: string;
  status: InstanceStatus;
  activeSessions: number;
  restarts: number;
  /** Trial-pool instance (ADR-0043): hosts trial sessions only. Absent = false. */
  trial?: boolean;
}

/** Routing dimension (ADR-0043): '' = space instances, 'trial' = the trial pool. */
export type InstancePool = '' | 'trial';

export interface InstanceStore {
  insert(record: InstanceRecord): Promise<void>;
  setStatus(tenantId: string, id: string, status: InstanceStatus): Promise<void>;
  setSessions(tenantId: string, id: string, activeSessions: number): Promise<void>;
  /** Consecutive restarts of the route's instance (column `restarts`). */
  setRestarts(tenantId: string, id: string, restarts: number): Promise<void>;
  list(tenantId: string): Promise<InstanceRecord[]>;
  /** Cross-tenant live instances (security definer function) for startup reconciliation. */
  liveAcrossTenants(): Promise<{ tenantId: string; id: string; host: string }[]>;
}

export interface RuntimeLauncher {
  launch(host: string, plan: LaunchPlan): Promise<StdioChannel>;
  remove(host: string, instanceId: string): Promise<void>;
  /** In-place restart (ADR-0017): stops a still-running process, keeps the plan's stateDirs, starts again. */
  relaunch(host: string, instanceId: string, plan: LaunchPlan): Promise<StdioChannel>;
  /** Instance ids the host currently knows (startup reconciliation). */
  list(host: string): Promise<string[]>;
}

export interface KernelBinding {
  adapter: KernelAdapter;
  host: string;
}

export interface KernelRegistry {
  /** Supported, configured kernel versions only. */
  resolve(kernelVersion: string): KernelBinding | undefined;
  productionVersion(): string;
  versions(): string[];
}

/** Notified when an instance fails, so sessions on it can be interrupted (credentials revoked). */
export type InstanceFailureListener = (tenantId: string, instanceId: string) => Promise<void> | void;

/** In-place recovery (spec 009): `recovered` gets the new driver; sessions are resumed by the listener. */
export interface InstanceRecoveryListener {
  recovering(tenantId: string, instanceId: string): Promise<void> | void;
  recovered(tenantId: string, instanceId: string, driver: KernelDriver): Promise<void> | void;
}

export interface PoolOptions {
  maxSessionsPerInstance?: number;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  healthFailuresBeforeKill?: number;
  backoffMs?: number[];
  /** Bound on one relaunch + connect attempt. */
  relaunchTimeoutMs?: number;
  /** A crash sooner than this after the instance became ready counts towards the crash streak. */
  stableMs?: number;
  log?: (event: Record<string, unknown>) => void;
  /** ADR-0043 / spec 038: live trial-pool instances at most (TRIAL_MAX_INSTANCES, default 2). */
  trialMaxInstances?: number;
  /** A trial instance without sessions this long is stopped and its directory (state included) removed (default 5 min). */
  trialIdleMs?: number;
  /** After a trial instance is given up, its route is not restarted and refuses new sessions this long (default 5 min). */
  trialCooldownMs?: number;
}

interface Live {
  record: InstanceRecord;
  driver: KernelDriver;
  channel: StdioChannel;
  profile: KernelProfile;
  healthFailures: number;
  /** The binding resolved at start: restarts and connects always use it (spec 009 AC6). */
  adapter: KernelAdapter;
  plan: LaunchPlan;
  /** Events of older drivers are ignored (one crash, one recovery). */
  generation: number;
  unsubscribe: () => void;
  /** Set while the instance itself is being restarted; resolves true when it is ready again. */
  recovering?: Promise<boolean>;
  crashStreak: number;
  readySince: number;
  drainRequested: boolean;
  /** Since when the instance has had no session (trial idle stop). */
  idleSince: number;
}

const MAX_CRASH_STREAK = 3;

/** The pool is part of the key; the default pool keeps the key unchanged (spec 038 design 6). */
export function routeKeyOf(tenantId: string, kernelVersion: string, profile: KernelProfile, pool: InstancePool = ''): string {
  return createHash('sha256').update(JSON.stringify(pool === '' ? [tenantId, kernelVersion, profile] : [tenantId, kernelVersion, profile, pool])).digest('hex');
}

export function instanceIdOf(tenantId: string, routeKey: string): string {
  return `g${tenantId.replace(/-/g, '').slice(0, 8)}-${routeKey.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
}

export class RuntimePool {
  private readonly store: InstanceStore;
  private readonly launcher: RuntimeLauncher;
  private readonly instanceSecrets: ((instanceId: string, profile: KernelProfile, tenantId: string) => Record<string, string> | Promise<Record<string, string>>) | undefined;
  private readonly kernels: KernelRegistry;
  private readonly clock: Clock;
  private readonly max: number;
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly healthFailuresBeforeKill: number;
  private readonly backoffMs: number[];
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly live = new Map<string, Live>();
  private readonly routeLocks = new Map<string, Promise<unknown>>();
  private readonly failureListeners: InstanceFailureListener[] = [];
  private readonly recoveryListeners: InstanceRecoveryListener[] = [];
  private readonly relaunchTimeoutMs: number;
  private readonly stableMs: number;
  /** Removals that failed: retried every health round. */
  private readonly pendingRemovals = new Map<string, { tenantId: string; host: string }>();
  /** Hosts whose startup sweep could not list instances: retried every health round. */
  private readonly pendingSweeps = new Set<string>();
  /** Instances launched but not yet registered as live: a host sweep must spare them. */
  private readonly launching = new Set<string>();
  private checking = false;
  private readonly eventListeners: ((instanceId: string, event: HarnessEvent) => void)[] = [];
  private healthTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly trialMax: number;
  private readonly trialIdleMs: number;
  private readonly trialCooldownMs: number;
  /** Trial routes given up: route key → until (ms). */
  private readonly cooldowns = new Map<string, number>();

  constructor(
    deps: {
      store: InstanceStore;
      launcher: RuntimeLauncher;
      kernels: KernelRegistry;
      clock?: Clock;
      /** Per-instance secrets added to every plan (ADR-0020: the instance-bound model gateway credential). */
      /** Per-instance secrets for the launch plan; may be async (spec 019: Transit-signed credentials). Throwing refuses the start. */
      instanceSecrets?: (instanceId: string, profile: KernelProfile, tenantId: string) => Record<string, string> | Promise<Record<string, string>>;
    },
    options: PoolOptions = {},
  ) {
    this.instanceSecrets = deps.instanceSecrets;
    this.store = deps.store;
    this.launcher = deps.launcher;
    this.kernels = deps.kernels;
    this.clock = deps.clock ?? systemClock;
    this.max = options.maxSessionsPerInstance ?? 28;
    this.healthIntervalMs = options.healthIntervalMs ?? 10_000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
    this.healthFailuresBeforeKill = options.healthFailuresBeforeKill ?? 3;
    this.backoffMs = options.backoffMs ?? [1000, 4000, 16000];
    this.relaunchTimeoutMs = options.relaunchTimeoutMs ?? 20_000;
    this.stableMs = options.stableMs ?? 60_000;
    this.log = options.log ?? (() => undefined);
    this.trialMax = options.trialMaxInstances ?? 2;
    this.trialIdleMs = options.trialIdleMs ?? 5 * 60_000;
    this.trialCooldownMs = options.trialCooldownMs ?? 5 * 60_000;
  }

  /** The process may still run (and hold the model key): never silent; retried on later health rounds. */
  private removeFailed(tenantId: string, instanceId: string, host: string, error: unknown): void {
    this.log({ level: 'alert', event: 'instance.remove-failed', tenantId, instanceId, error: String(error) });
    this.pendingRemovals.set(instanceId, { tenantId, host });
  }

  private async retryPending(): Promise<void> {
    for (const [instanceId, p] of Array.from(this.pendingRemovals)) {
      try {
        await this.launcher.remove(p.host, instanceId);
        this.pendingRemovals.delete(instanceId);
        this.log({ event: 'instance.removed-after-retry', tenantId: p.tenantId, instanceId });
      } catch {
        // stays pending; the first failure already alerted
      }
    }
    for (const host of Array.from(this.pendingSweeps)) if (await this.sweepHost(host)) this.pendingSweeps.delete(host);
  }

  /** Removes every instance a host runs that this process does not use. False when the host is unreachable. */
  private async sweepHost(host: string): Promise<boolean> {
    let ids: string[];
    try {
      ids = await this.launcher.list(host);
    } catch (error) {
      return (this.log({ level: 'alert', event: 'instance.host-unreachable', host, error: String(error) }), false);
    }
    for (const id of ids) {
      if (this.live.has(id) || this.launching.has(id)) continue;
      await this.launcher.remove(host, id).catch((e: unknown) => this.removeFailed('', id, host, e));
    }
    return true;
  }

  private async notifyFailure(tenantId: string, instanceId: string): Promise<void> {
    for (const listener of this.failureListeners) {
      try {
        await listener(tenantId, instanceId); // inside try: synchronous throws are caught too
      } catch (error) {
        this.log({ level: 'alert', event: 'instance.failure-handler-failed', tenantId, instanceId, error: String(error) });
      }
    }
  }

  onInstanceFailure(listener: InstanceFailureListener): void {
    this.failureListeners.push(listener);
  }

  onInstanceRecovery(listener: InstanceRecoveryListener): void {
    this.recoveryListeners.push(listener);
  }

  private async notifyRecovery(phase: 'recovering' | 'recovered', l: Live): Promise<void> {
    for (const listener of this.recoveryListeners) {
      try {
        if (phase === 'recovering') await listener.recovering(l.record.tenantId, l.record.id);
        else await listener.recovered(l.record.tenantId, l.record.id, l.driver);
      } catch (error) {
        this.log({ level: 'alert', event: 'instance.recovery-handler-failed', tenantId: l.record.tenantId, instanceId: l.record.id, phase, error: String(error) });
      }
    }
  }

  /** Kernel events of every instance (the session layer maps kernel session ids to sessions). */
  onKernelEvent(listener: (instanceId: string, event: HarnessEvent) => void): void {
    this.eventListeners.push(listener);
  }

  /** Undefined while the instance is being restarted (its old driver is dead). */
  driverOf(instanceId: string): KernelDriver | undefined {
    const l = this.live.get(instanceId);
    return l === undefined || l.recovering !== undefined ? undefined : l.driver;
  }

  /** Whether the instance itself is being restarted in place. */
  isRecovering(instanceId: string): boolean {
    return this.live.get(instanceId)?.recovering !== undefined;
  }

  /** Instance-level: waits for an in-place restart (true when ready); otherwise whether the instance is usable. */
  async whenRecovered(instanceId: string, timeoutMs: number): Promise<boolean> {
    const l = this.live.get(instanceId);
    if (l === undefined) return false;
    if (l.recovering === undefined) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([l.recovering, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private withRouteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.routeLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.routeLocks.set(key, next);
    return next;
  }

  /**
   * Reserves one session slot on a ready instance for (tenant, kernel version, profile); starts one if none has
   * room. Instances are never shared across tenants (the tenant is part of the route key and of the record).
   */
  async acquire(tenantId: string, kernelVersion: string, profile: KernelProfile, pool: InstancePool = ''): Promise<{ instanceId: string; driver: KernelDriver }> {
    const routeKey = routeKeyOf(tenantId, kernelVersion, profile, pool);
    const trial = pool === 'trial';
    return this.withRouteLock(routeKey, async () => {
      const candidates = [...this.live.values()]
        .filter((l) => l.record.tenantId === tenantId && l.record.routeKey === routeKey && l.record.status === 'ready' && l.record.activeSessions < this.max && (l.record.trial === true) === trial)
        .toSorted((a, b) => a.record.activeSessions - b.record.activeSessions);
      if (candidates[0] === undefined && trial) {
        // ADR-0043: bounded trial pool, no fallback to space instances; a given-up trial route cools down.
        const until = this.cooldowns.get(routeKey);
        const cooling = until !== undefined && until > this.clock.now().getTime();
        const running = [...this.live.values()].filter((l) => l.record.trial === true).length;
        if (cooling || running >= this.trialMax) throw new DomainError('unavailable', '试跑实例暂不可用，请稍后再试', { publicCode: 'trial-unavailable' });
      }
      const chosen = candidates[0] ?? (await this.start(tenantId, kernelVersion, routeKey, profile, 0, trial));
      chosen.record.activeSessions++;
      await this.store.setSessions(tenantId, chosen.record.id, chosen.record.activeSessions);
      return { instanceId: chosen.record.id, driver: chosen.driver };
    });
  }

  /** Returns a slot; a draining instance with no sessions left is stopped. */
  async release(tenantId: string, instanceId: string): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId) return;
    l.record.activeSessions = Math.max(0, l.record.activeSessions - 1);
    if (l.record.activeSessions === 0) l.idleSince = this.clock.now().getTime();
    await this.store.setSessions(tenantId, instanceId, l.record.activeSessions);
    if (l.record.status === 'draining' && l.record.activeSessions === 0 && l.recovering === undefined) await this.stop(l, 'stopped');
  }

  private async start(tenantId: string, kernelVersion: string, routeKey: string, profile: KernelProfile, restarts: number, trial = false): Promise<Live> {
    const binding = this.kernels.resolve(kernelVersion);
    if (binding === undefined) throw new DomainError('invalid', `内核版本 ${kernelVersion} 不可用`);
    const id = instanceIdOf(tenantId, routeKey);
    const record: InstanceRecord = { id, tenantId, routeKey, kernelVersion, dialect: binding.adapter.descriptor.dialect, host: binding.host, status: 'starting', activeSessions: 0, restarts, trial };
    await this.store.insert(record);
    let plan: LaunchPlan;
    let channel: StdioChannel;
    let driver: KernelDriver;
    this.launching.add(id);
    try {
      // Only the platform sets instance secrets (ADR-0020): whatever an adapter put there is dropped.
      const { instanceSecrets: _ignored, ...adapterPlan } = binding.adapter.plan({ instanceId: id, profile }) as LaunchPlan;
      plan = withInstanceSecrets(adapterPlan, (await this.instanceSecrets?.(id, profile, tenantId)) ?? {});
      channel = await this.launcher.launch(binding.host, plan);
      driver = await binding.adapter.connect(channel, profile);
    } catch (error) {
      this.launching.delete(id);
      await this.store.setStatus(tenantId, id, 'failed');
      await this.launcher.remove(binding.host, id).catch((e: unknown) => this.removeFailed(tenantId, id, binding.host, e));
      this.log({ event: 'instance.start-failed', tenantId, instanceId: id, error: String(error) });
      throw new DomainError('unavailable', '内核运行时暂不可用，请稍后再试');
    }
    const live: Live = {
      record,
      driver,
      channel,
      profile,
      healthFailures: 0,
      adapter: binding.adapter,
      plan,
      generation: 0,
      unsubscribe: () => undefined,
      crashStreak: 0,
      readySince: this.clock.now().getTime(),
      drainRequested: false,
      idleSince: this.clock.now().getTime(),
    };
    this.live.set(id, live);
    this.launching.delete(id);
    this.attach(live, driver, channel);
    record.status = 'ready';
    await this.store.setStatus(tenantId, id, 'ready');
    this.log({ event: 'instance.ready', tenantId, instanceId: id, kernelVersion });
    return live;
  }

  /** Makes `driver` the instance's current driver; events of any earlier driver are ignored from now on. */
  private attach(l: Live, driver: KernelDriver, channel: StdioChannel): void {
    l.unsubscribe();
    const generation = ++l.generation;
    l.driver = driver;
    l.channel = channel;
    l.unsubscribe = driver.onEvent((event) => {
      if (generation !== l.generation) return;
      if (event.type === 'instance.exited') void this.crashed(l, 'exited');
      for (const listener of this.eventListeners) listener(l.record.id, event);
    });
  }

  private canRecoverInPlace(l: Live): boolean {
    return l.adapter.capabilities.resume && l.plan.stateDirs.length > 0;
  }

  private async crashed(l: Live, reason: string): Promise<void> {
    if (this.canRecoverInPlace(l)) this.recover(l, reason);
    else await this.fail(l, reason);
  }

  /**
   * In-place recovery (spec 009, ADR-0017). Idempotent per crash: while a restart runs, further triggers return.
   * Up to backoffMs.length attempts; a crash streak of MAX_CRASH_STREAK (crashes sooner than stableMs after
   * becoming ready) gives up without another attempt.
   */
  private recover(l: Live, reason: string): void {
    if (l.recovering !== undefined || !this.live.has(l.record.id) || l.record.status === 'failed') return;
    const now = this.clock.now().getTime();
    l.crashStreak = now - l.readySince < this.stableMs ? l.crashStreak + 1 : 1;
    // Detach from the dead driver at once: its exit, or a 4002 close of the old relay, is not a new crash.
    l.generation++;
    l.unsubscribe();
    l.unsubscribe = () => undefined;
    this.log({ event: 'instance.crashed', tenantId: l.record.tenantId, instanceId: l.record.id, reason, crashStreak: l.crashStreak });
    if (l.crashStreak >= MAX_CRASH_STREAK || this.stopped) {
      void this.giveUp(l, this.stopped ? 'shutdown' : 'crash-loop');
      return;
    }
    const phase = this.relaunchInPlace(l);
    l.recovering = phase;
    void phase.then(async (ok) => {
      // Instance-level recovery ends here: drivers are available before sessions are resumed (spec 009 C1).
      l.recovering = undefined;
      if (!ok) return this.giveUp(l, this.stopped ? 'shutdown' : 'relaunch-failed');
      await this.notifyRecovery('recovered', l);
      if (l.record.status === 'draining' && l.record.activeSessions === 0) await this.stop(l, 'stopped');
    });
  }

  private async relaunchInPlace(l: Live): Promise<boolean> {
    const { tenantId, id, host } = { tenantId: l.record.tenantId, id: l.record.id, host: l.record.host };
    const started = this.clock.now().getTime();
    l.record.status = 'starting';
    l.record.restarts = l.crashStreak;
    await this.store.setStatus(tenantId, id, 'starting').catch(() => undefined);
    await this.store.setRestarts(tenantId, id, l.crashStreak).catch(() => undefined);
    await this.notifyRecovery('recovering', l);
    for (let attempt = 0; attempt < this.backoffMs.length; attempt++) {
      await new Promise((r) => setTimeout(r, this.backoffMs[attempt]).unref());
      if (this.stopped || !this.live.has(id)) return false;
      try {
        const channel = await this.bounded(this.launcher.relaunch(host, id, l.plan));
        const driver = await this.bounded(l.adapter.connect(channel, l.profile));
        if (this.stopped || !this.live.has(id)) {
          // Shut down meanwhile: do not resurrect it (no ready status, no session resume).
          await driver.shutdown().catch(() => undefined);
          await this.launcher.remove(host, id).catch((e: unknown) => this.removeFailed(tenantId, id, host, e));
          return false;
        }
        this.attach(l, driver, channel);
        l.healthFailures = 0;
        l.readySince = this.clock.now().getTime();
        l.record.status = l.drainRequested ? 'draining' : 'ready';
        await this.store.setStatus(tenantId, id, l.record.status).catch(() => undefined);
        this.log({ event: 'instance.recovered', tenantId, instanceId: id, attempt: attempt + 1, ms: l.readySince - started });
        return true;
      } catch (error) {
        this.log({ event: 'instance.relaunch-failed', tenantId, instanceId: id, attempt: attempt + 1, error: String(error) });
      }
    }
    return false;
  }

  private async bounded<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('relaunch timeout')), this.relaunchTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async giveUp(l: Live, reason: string): Promise<void> {
    if (!this.live.has(l.record.id)) return; // shutdown already stopped it
    this.log({ level: 'alert', event: 'instance.recover-gave-up', tenantId: l.record.tenantId, instanceId: l.record.id, reason });
    if (l.record.trial === true) this.cooldowns.set(l.record.routeKey, this.clock.now().getTime() + this.trialCooldownMs);
    await this.stop(l, 'failed');
    await this.notifyFailure(l.record.tenantId, l.record.id);
  }

  private async stop(l: Live, status: 'stopped' | 'failed'): Promise<void> {
    this.live.delete(l.record.id);
    l.unsubscribe();
    l.record.status = status;
    await this.store.setStatus(l.record.tenantId, l.record.id, status).catch(() => undefined);
    await l.driver.shutdown().catch(() => undefined);
    await this.launcher.remove(l.record.host, l.record.id).catch((e: unknown) => this.removeFailed(l.record.tenantId, l.record.id, l.record.host, e));
  }

  /** Marks the instance failed, interrupts its sessions, and restarts the route with backoff. */
  private async fail(l: Live, reason: string): Promise<void> {
    if (!this.live.has(l.record.id) || l.record.status === 'failed') return;
    const hadSessions = l.record.activeSessions > 0 || l.record.status === 'ready';
    this.log({ event: 'instance.failed', tenantId: l.record.tenantId, instanceId: l.record.id, reason });
    await this.stop(l, 'failed');
    await this.notifyFailure(l.record.tenantId, l.record.id);
    // ADR-0043: a failed trial instance is not restarted; its route cools down.
    if (l.record.trial === true) this.cooldowns.set(l.record.routeKey, this.clock.now().getTime() + this.trialCooldownMs);
    else if (hadSessions && !this.stopped) void this.restartRoute(l, 0);
  }

  private async restartRoute(l: Live, attempt: number): Promise<void> {
    if (attempt >= this.backoffMs.length || this.stopped) {
      this.log({ event: 'instance.restart-gave-up', tenantId: l.record.tenantId, routeKey: l.record.routeKey, level: 'alert' });
      return;
    }
    await new Promise((r) => setTimeout(r, this.backoffMs[attempt]).unref());
    try {
      await this.withRouteLock(l.record.routeKey, () => this.start(l.record.tenantId, l.record.kernelVersion, l.record.routeKey, l.profile, attempt + 1));
    } catch {
      await this.restartRoute(l, attempt + 1);
    }
  }

  /** One health round: hung kernels (healthFailuresBeforeKill consecutive failures) are killed. */
  async checkHealth(): Promise<void> {
    if (this.checking) return; // a slow round (hung runtime-host) must not pile up behind itself
    this.checking = true;
    try {
      await this.checkHealthRound();
    } finally {
      this.checking = false;
    }
  }

  private async checkHealthRound(): Promise<void> {
    await this.retryPending();
    await this.stopIdleTrials();
    await Promise.all(
      [...this.live.values()].map(async (l) => {
        const binding = this.kernels.resolve(l.record.kernelVersion);
        if (l.record.status !== 'ready' || !binding?.adapter.capabilities.healthCheck || l.driver.healthCheck === undefined) return;
        let timer: NodeJS.Timeout | undefined;
        try {
          // The pool enforces the timeout itself: a hung driver must not hang the health check.
          await Promise.race([
            l.driver.healthCheck(this.healthTimeoutMs),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('health check timeout')), this.healthTimeoutMs);
            }),
          ]);
          l.healthFailures = 0;
        } catch {
          l.healthFailures++;
          if (l.healthFailures >= this.healthFailuresBeforeKill) {
            // In-place recovery stops the hung process itself (a remote channel's kill() would delete the
            // instance directory); kernels without it keep the spec 003 path.
            if (this.canRecoverInPlace(l)) this.recover(l, 'health-check');
            else {
              await l.channel.kill().catch(() => undefined);
              await this.fail(l, 'health-check');
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  /** ADR-0043: trial instances idle for trialIdleMs are stopped; removal deletes the instance directory, state included. */
  async stopIdleTrials(): Promise<number> {
    const now = this.clock.now().getTime();
    let stopped = 0;
    for (const l of Array.from(this.live.values())) {
      if (l.record.trial !== true || l.record.activeSessions > 0 || l.recovering !== undefined || l.record.status !== 'ready' || now - l.idleSince < this.trialIdleMs) continue;
      this.log({ event: 'instance.trial-idle-stopped', tenantId: l.record.tenantId, instanceId: l.record.id });
      await this.stop(l, 'stopped');
      stopped++;
    }
    return stopped;
  }

  startHealthChecks(): void {
    this.healthTimer ??= setInterval(() => void this.checkHealth(), this.healthIntervalMs);
    this.healthTimer.unref();
  }

  /** Whether a live instance belongs to the tenant (other tenants' instances are indistinguishable from missing). */
  owns(tenantId: string, instanceId: string): boolean {
    return this.live.get(instanceId)?.record.tenantId === tenantId;
  }

  /** New sessions avoid this instance; it stops when its last session ends. */
  async drain(tenantId: string, instanceId: string): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId) throw new DomainError('not-found', '实例不存在');
    l.drainRequested = true;
    if (l.recovering !== undefined) return; // applied when the restart completes
    l.record.status = 'draining';
    await this.store.setStatus(tenantId, instanceId, 'draining');
    if (l.record.activeSessions === 0) await this.stop(l, 'stopped');
  }

  /** Drains ready instances of a tenant whose route key no space maps to any more (config or kernel change). */
  async reconcileRoutes(tenantId: string, liveRouteKeys: ReadonlySet<string>): Promise<void> {
    for (const l of Array.from(this.live.values())) {
      // Trial instances are keyed by draft routes and the pool, not by a space profile: they stop when idle instead.
      if (l.record.tenantId === tenantId && l.record.status === 'ready' && l.record.trial !== true && !liveRouteKeys.has(l.record.routeKey)) await this.drain(tenantId, l.record.id);
    }
  }

  /**
   * After a server restart the in-process drivers and attach tokens are gone: every instance the database still
   * considers live is an orphan. Remove it and report it failed so its sessions are interrupted.
   */
  async reconcileOnStartup(): Promise<number> {
    const orphans = await this.store.liveAcrossTenants();
    for (const o of orphans) {
      await this.launcher.remove(o.host, o.id).catch((e: unknown) => this.removeFailed(o.tenantId, o.id, o.host, e));
      await this.store.setStatus(o.tenantId, o.id, 'failed');
      await this.notifyFailure(o.tenantId, o.id);
    }
    // No instance survives a server restart (single server, spec 009 AC6): remove whatever the hosts still run,
    // including instances whose earlier removal failed. Unreachable hosts are swept on later health rounds.
    const hosts = new Set(this.kernels.versions().map((v) => this.kernels.resolve(v)?.host).filter((h): h is string => h !== undefined));
    for (const host of hosts) if (!(await this.sweepHost(host))) this.pendingSweeps.add(host);
    return orphans.length;
  }

  list(tenantId: string): Promise<InstanceRecord[]> {
    return this.store.list(tenantId);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    for (const l of Array.from(this.live.values())) await this.stop(l, 'stopped'); // copy: stop() mutates the map
    await this.retryPending();
  }

  /** For tests and diagnostics. */
  now(): Date {
    return this.clock.now();
  }
}
