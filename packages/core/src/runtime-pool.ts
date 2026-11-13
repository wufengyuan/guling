// Runtime pool (ADR-0003, spec 003 AC1–AC3, AC8, AC9b): space-config-keyed DSH instances behind runtime-host.
import { createHash, randomBytes } from 'node:crypto';
import type { HarnessEvent, KernelAdapter, KernelDriver, KernelProfile, LaunchPlan, StdioChannel } from '@guling/kernel-port';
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
}

export interface InstanceStore {
  insert(record: InstanceRecord): Promise<void>;
  setStatus(tenantId: string, id: string, status: InstanceStatus): Promise<void>;
  setSessions(tenantId: string, id: string, activeSessions: number): Promise<void>;
  list(tenantId: string): Promise<InstanceRecord[]>;
  /** Cross-tenant live instances (security definer function) for startup reconciliation. */
  liveAcrossTenants(): Promise<{ tenantId: string; id: string; host: string }[]>;
}

export interface RuntimeLauncher {
  launch(host: string, plan: LaunchPlan): Promise<StdioChannel>;
  remove(host: string, instanceId: string): Promise<void>;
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

export interface PoolOptions {
  maxSessionsPerInstance?: number;
  healthIntervalMs?: number;
  healthTimeoutMs?: number;
  healthFailuresBeforeKill?: number;
  backoffMs?: number[];
  log?: (event: Record<string, unknown>) => void;
}

interface Live {
  record: InstanceRecord;
  driver: KernelDriver;
  channel: StdioChannel;
  profile: KernelProfile;
  healthFailures: number;
}

export function routeKeyOf(tenantId: string, kernelVersion: string, profile: KernelProfile): string {
  return createHash('sha256').update(JSON.stringify([tenantId, kernelVersion, profile])).digest('hex');
}

export function instanceIdOf(tenantId: string, routeKey: string): string {
  return `g${tenantId.replace(/-/g, '').slice(0, 8)}-${routeKey.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
}

export class RuntimePool {
  private readonly store: InstanceStore;
  private readonly launcher: RuntimeLauncher;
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
  private readonly eventListeners: ((instanceId: string, event: HarnessEvent) => void)[] = [];
  private healthTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(deps: { store: InstanceStore; launcher: RuntimeLauncher; kernels: KernelRegistry; clock?: Clock }, options: PoolOptions = {}) {
    this.store = deps.store;
    this.launcher = deps.launcher;
    this.kernels = deps.kernels;
    this.clock = deps.clock ?? systemClock;
    this.max = options.maxSessionsPerInstance ?? 28;
    this.healthIntervalMs = options.healthIntervalMs ?? 10_000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5_000;
    this.healthFailuresBeforeKill = options.healthFailuresBeforeKill ?? 3;
    this.backoffMs = options.backoffMs ?? [1000, 4000, 16000];
    this.log = options.log ?? (() => undefined);
  }

  /** The process may still run (and hold the model key): never silent. */
  private removeFailed(tenantId: string, instanceId: string, error: unknown): void {
    this.log({ level: 'alert', event: 'instance.remove-failed', tenantId, instanceId, error: String(error) });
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

  /** Kernel events of every instance (the session layer maps kernel session ids to sessions). */
  onKernelEvent(listener: (instanceId: string, event: HarnessEvent) => void): void {
    this.eventListeners.push(listener);
  }

  driverOf(instanceId: string): KernelDriver | undefined {
    return this.live.get(instanceId)?.driver;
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
  async acquire(tenantId: string, kernelVersion: string, profile: KernelProfile): Promise<{ instanceId: string; driver: KernelDriver }> {
    const routeKey = routeKeyOf(tenantId, kernelVersion, profile);
    return this.withRouteLock(routeKey, async () => {
      const candidates = [...this.live.values()]
        .filter((l) => l.record.tenantId === tenantId && l.record.routeKey === routeKey && l.record.status === 'ready' && l.record.activeSessions < this.max)
        .toSorted((a, b) => a.record.activeSessions - b.record.activeSessions);
      const chosen = candidates[0] ?? (await this.start(tenantId, kernelVersion, routeKey, profile, 0));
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
    await this.store.setSessions(tenantId, instanceId, l.record.activeSessions);
    if (l.record.status === 'draining' && l.record.activeSessions === 0) await this.stop(l, 'stopped');
  }

  private async start(tenantId: string, kernelVersion: string, routeKey: string, profile: KernelProfile, restarts: number): Promise<Live> {
    const binding = this.kernels.resolve(kernelVersion);
    if (binding === undefined) throw new DomainError('invalid', `内核版本 ${kernelVersion} 不可用`);
    const id = instanceIdOf(tenantId, routeKey);
    const record: InstanceRecord = { id, tenantId, routeKey, kernelVersion, dialect: binding.adapter.descriptor.dialect, host: binding.host, status: 'starting', activeSessions: 0, restarts };
    await this.store.insert(record);
    let channel: StdioChannel;
    let driver: KernelDriver;
    try {
      channel = await this.launcher.launch(binding.host, binding.adapter.plan({ instanceId: id, profile }));
      driver = await binding.adapter.connect(channel, profile);
    } catch (error) {
      await this.store.setStatus(tenantId, id, 'failed');
      await this.launcher.remove(binding.host, id).catch((e: unknown) => this.removeFailed(tenantId, id, e));
      this.log({ event: 'instance.start-failed', tenantId, instanceId: id, error: String(error) });
      throw new DomainError('unavailable', '内核运行时暂不可用，请稍后再试');
    }
    const live: Live = { record, driver, channel, profile, healthFailures: 0 };
    this.live.set(id, live);
    driver.onEvent((event) => {
      if (event.type === 'instance.exited') void this.fail(live, 'exited');
      for (const listener of this.eventListeners) listener(id, event);
    });
    record.status = 'ready';
    await this.store.setStatus(tenantId, id, 'ready');
    this.log({ event: 'instance.ready', tenantId, instanceId: id, kernelVersion });
    return live;
  }

  private async stop(l: Live, status: 'stopped' | 'failed'): Promise<void> {
    this.live.delete(l.record.id);
    l.record.status = status;
    await this.store.setStatus(l.record.tenantId, l.record.id, status).catch(() => undefined);
    await l.driver.shutdown().catch(() => undefined);
    await this.launcher.remove(l.record.host, l.record.id).catch((e: unknown) => this.removeFailed(l.record.tenantId, l.record.id, e));
  }

  /** Marks the instance failed, interrupts its sessions, and restarts the route with backoff. */
  private async fail(l: Live, reason: string): Promise<void> {
    if (!this.live.has(l.record.id) || l.record.status === 'failed') return;
    const hadSessions = l.record.activeSessions > 0 || l.record.status === 'ready';
    this.log({ event: 'instance.failed', tenantId: l.record.tenantId, instanceId: l.record.id, reason });
    await this.stop(l, 'failed');
    await this.notifyFailure(l.record.tenantId, l.record.id);
    if (hadSessions && !this.stopped) void this.restartRoute(l, 0);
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
            await l.channel.kill().catch(() => undefined);
            await this.fail(l, 'health-check');
          }
        } finally {
          clearTimeout(timer);
        }
      }),
    );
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
    l.record.status = 'draining';
    await this.store.setStatus(tenantId, instanceId, 'draining');
    if (l.record.activeSessions === 0) await this.stop(l, 'stopped');
  }

  /** Drains ready instances of a tenant whose route key no space maps to any more (config or kernel change). */
  async reconcileRoutes(tenantId: string, liveRouteKeys: ReadonlySet<string>): Promise<void> {
    for (const l of Array.from(this.live.values())) {
      if (l.record.tenantId === tenantId && l.record.status === 'ready' && !liveRouteKeys.has(l.record.routeKey)) await this.drain(tenantId, l.record.id);
    }
  }

  /**
   * After a server restart the in-process drivers and attach tokens are gone: every instance the database still
   * considers live is an orphan. Remove it and report it failed so its sessions are interrupted.
   */
  async reconcileOnStartup(): Promise<number> {
    const orphans = await this.store.liveAcrossTenants();
    for (const o of orphans) {
      await this.launcher.remove(o.host, o.id).catch((e: unknown) => this.removeFailed(o.tenantId, o.id, e));
      await this.store.setStatus(o.tenantId, o.id, 'failed');
      await this.notifyFailure(o.tenantId, o.id);
    }
    return orphans.length;
  }

  list(tenantId: string): Promise<InstanceRecord[]> {
    return this.store.list(tenantId);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    for (const l of Array.from(this.live.values())) await this.stop(l, 'stopped'); // copy: stop() mutates the map
  }

  /** For tests and diagnostics. */
  now(): Date {
    return this.clock.now();
  }
}
