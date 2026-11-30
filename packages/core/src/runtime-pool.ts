// Runtime pool (ADR-0003, spec 003 AC1–AC3, AC8, AC9b): space-config-keyed DSH instances behind runtime-host.
import { createHash, randomBytes } from 'node:crypto';
import { executorModelRouting, withInstanceSecrets, type CompositionPolicy, type HarnessEvent, type KernelAdapter, type KernelDriver, type KernelProfile, type LaunchPlan, type PluginRowConfig, type StdioChannel } from '@guling/kernel-port';
import type { PluginArchiveRef } from './dsh-plugins/effective-set.ts';
import { PreparationFailed, type PreparationPipeline } from './dsh-plugins/pipeline.ts';
import { pluginSetUnavailable } from './dsh-plugins/effective-set.ts';
import { compatibleWith } from './market/effective.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { DomainError } from './errors.ts';
import type { SupervisorClient } from './supervisor.ts';
import {
  authoringRouteKey, chooseHosts, compositionHash, evictionCandidate, isIdle, PersonalHostError, personalRouteKey,
  type ExecutableContentSource, type InstanceClass, type InstructionFile, type PersonalHosts, type PersonalHostState, type PersonalKey, type PersonalLaunchSpec, type PersonalStore,
} from './personal-instances.ts';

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
  /** Spec 039: absent = 'space' (or 'trial' when `trial`). */
  instanceClass?: InstanceClass;
  /** Spec 024 AC1: the executor form of an executor-pool instance (`executorModelRouting` of its adapter). */
  executorRouting?: 'per-session' | 'shared' | 'none';
  /** Personal instances: the personal host id (also in `host`). */
  hostId?: string;
  personal?: PersonalKey;
  compositionHash?: Buffer;
  domainOnly?: boolean;
  pendingComposition?: boolean;
  dataRetained?: boolean;
  startedAt?: Date;
}

/** Routing dimension (ADR-0043): '' = space instances, 'trial' = the trial pool, 'personal' = personal instances (spec 039). */
export type InstancePool = '' | 'trial' | 'personal' | 'authoring' | `executor:${string}`;

/** Runtime host class (ADR-0043 "非生产运行时宿主"): trial instances run only on non-production hosts; personal instances only on personal hosts. */
export type HostClass = 'production' | 'nonprod' | 'personal' | 'personal-nonprod' | 'executor';

/** `trial` → nonprod; `personal` → personal; `''` and `release:<id>` → production; anything else is refused (never a silent default). */
export function hostClassOf(pool: string): HostClass {
  if (pool === 'trial') return 'nonprod';
  if (pool === 'personal') return 'personal';
  // Spec 043 AC2: authoring instances only on non-production personal hosts; no fallback to any other class.
  if (pool === 'authoring') return 'personal-nonprod';
  // Spec 024 AC21: executor-pool instances only on the dedicated executor host class (runtime-dsh-exec).
  if (pool.startsWith('executor:')) return 'executor';
  if (pool === '' || /^release:[0-9a-z-]{1,64}$/.test(pool)) return 'production';
  throw new DomainError('invalid', '实例池无效');
}

/** Spec 043: personal and authoring instances share the personal pool machinery (sandbox hosts, preparation). */
const personalLike = (c: InstanceClass | undefined): boolean => c === 'personal' || c === 'authoring';
export const authoringUnavailable = () => new DomainError('unavailable', '对话内创作暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
const classOfRecord = (r: Pick<InstanceRecord, 'trial' | 'instanceClass'>): HostClass => (r.instanceClass === 'authoring' ? 'personal-nonprod' : r.instanceClass === 'personal' ? 'personal' : r.instanceClass === 'executor' ? 'executor' : r.trial === true ? 'nonprod' : 'production');
const trialUnavailable = () => new DomainError('unavailable', '试跑实例暂不可用，请稍后再试', { publicCode: 'trial-unavailable' });
export const executorUnavailable = () => new DomainError('unavailable', '执行者暂不可用，请稍后再试', { publicCode: 'executor-unavailable' });
/** Spec 024 AC21: the executor pool key (space and execution model; an evaluation run gets its own instances). */
export const executorPoolKey = (spaceId: string, model: string, evalRunId?: string): `executor:${string}` => `executor:${spaceId}:${model}${evalRunId === undefined ? '' : `:eval:${evalRunId}`}`;
export const personalUnavailable = () => new DomainError('unavailable', '个人实例暂不可用，请稍后再试', { publicCode: 'personal-unavailable' });
export const personalCapacity = () => new DomainError('rate-limited', '个人实例宿主容量不足，请稍后再试', { publicCode: 'personal-capacity' });
export const personalLimit = () => new DomainError('rate-limited', '已达到个人实例名额上限，请关闭不用的会话后再试', { publicCode: 'personal-instance-limit' });
const personalStartTimeout = () => new DomainError('unavailable', '个人实例启动超时，请稍后再试', { publicCode: 'personal-start-timeout' });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
/** Profile files land flat in the personal launcher's profile directory (`patches/00-x.json` → `patches-00-x.json`). */
const flat = (path: string) => path.replaceAll('/', '-');
/** NFR-AVL-001: a nonprod `instance.remove-failed` is raised to an alert only after it persists this long. */
const NONPROD_REMOVE_ALERT_MS = 10 * 60_000;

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
  /**
   * Non-production hosts only (`POST /host/recycle`, spec 038 design 8): the host process exits so its restart policy
   * starts a fresh one. Rejects when the host refuses (409 instances-running, 404 on production hosts) or is unreachable.
   */
  recycle?(host: string): Promise<void>;
  /**
   * Spec 024 AC21 / AC29 / AC31: the executor host's one-shot working directories (`executor-work/<tenant>/<executor>`; the
   * fixed AGENTS.md only). Absent: executors are unavailable.
   */
  executorWork?: {
    prepare(host: string, tenantId: string, executorId: string, input: { instructions: string; rootMarker: string }): Promise<string>;
    remove(host: string, tenantId: string, executorId: string): Promise<void>;
    /** `keepNewerThanMs` (4.10a re-review 4): entries modified within this age before the request (host clock) are kept. */
    purge(host: string, keep: readonly { tenantId: string; executorId: string }[], keepNewerThanMs: number): Promise<number>;
  };
}

export interface KernelBinding {
  adapter: KernelAdapter;
  host: string;
  /**
   * The model gateway address instances on this host use (kernel-np listener for nonprod hosts). Absent: the profile's
   * own address (production). Only the address differs between the two classes (REQ-KER-005).
   */
  modelGatewayUrl?: string;
}

export interface KernelRegistry {
  /** Supported, configured kernel versions only, on a host of the class (default production). Never falls back. */
  resolve(kernelVersion: string, hostClass?: HostClass): KernelBinding | undefined;
  productionVersion(): string;
  versions(): string[];
  /** Every configured runtime host with its class (startup sweep, health lanes). */
  hosts(): { host: string; hostClass: HostClass }[];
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
  /**
   * After a trial instance is given up, its route is not restarted and refuses new sessions this long
   * (NONPROD_CRASH_COOLDOWN_MINUTES, default 5 min).
   */
  trialCooldownMs?: number;
  /** Bound on one remote launch + connect (RUNTIME_LAUNCH_TIMEOUT_MS, default 60 s). */
  launchTimeoutMs?: number;
  /** How long to wait for the supervisor to observe a recycled nonprod host (default 30 s) and how often to ask. */
  recycleTimeoutMs?: number;
  recyclePollMs?: number;
  /** Spec 024 AC21: live executor-pool instances per tenant (EXECUTOR_POOL_MAX_INSTANCES, default 2). */
  executorMaxInstances?: number;
  /** An executor-pool instance without sessions this long is stopped (EXECUTOR_POOL_IDLE_MINUTES, default 10 min). */
  executorIdleMs?: number;
  /** Spec 039: bound on a personal cold start (PERSONAL_START_TIMEOUT_MS, default 30 s). */
  personalStartTimeoutMs?: number;
  /** PERSONAL_TENANT_MAX_DEFAULT (default 8). */
  personalTenantMaxDefault?: number;
  /** PERSONAL_DISK_QUOTA_MIB_DEFAULT (default 2048). */
  personalDiskQuotaDefaultMiB?: number;
  /** PERSONAL_ALLOW_DEV_FORM=1: development-form hosts may be used (dev compose only, AC15). */
  personalAllowDevForm?: boolean;
  /** Instances per personal host (the host's MAX_INSTANCES, default 4). */
  personalHostCapacity?: number;
  /** Per-sandbox limits (design 3.3). */
  personalLimits?: { memoryMiB: number; pids: number; cpus: number };
  /** The model gateway as the sandbox sees it (its loopback forwarder, default http://127.0.0.1:18080/v1; tests override). */
  personalModelGatewayUrl?: string;
  /** Spec 040: bound on the whole preparation pipeline (PERSONAL_PREPARE_TIMEOUT_MS, default 120 s). */
  personalPrepareTimeoutMs?: number;
  /** After a failed preparation the instance is not prepared again for this long (default 5 min). */
  personalPrepareRetryMs?: number;
  /**
   * Spec 040 AC20 (security review M2): whether a non-empty plugin set may be prepared on this placement host (the
   * development fixture source: only on a host whose authenticated health reports `form: dev`). Absent: always allowed.
   */
  personalPluginsOnHost?: (hostId: string) => Promise<boolean>;
}

/** Input of `acquirePersonal` (design 2). */
export interface PersonalAcquire extends PersonalKey {
  kernelVersion: string;
  profile: KernelProfile;
  domainOnly: boolean;
  executableContent: boolean;
  /** Instruction files (HostInstructionFs): sent with `create`, or to a running instance through `instructions`. */
  files: InstructionFile[];
  /** Spec 040: composition policy (default baseline), the effective plugin set, local tools and the preset set. */
  capabilityPolicy?: CompositionPolicy;
  /** Spec 043: `authoring` places the instance by (tenant, member, space) on a non-production personal host only. */
  instanceClass?: 'personal' | 'authoring';
  /** Spec 043 AC9: database facts for the draft rebuild exemption (authoring only). */
  authoringFacts?: (shas: string[]) => Promise<{ market: ReadonlySet<string>; security: ReadonlySet<string> }>;
  /** Spec 043 AC9: an explicit rebuild of the next preparation (`member-reset`). */
  rebuildReasons?: ('member-reset' | 'member-removed')[];
  plugins?: PluginArchiveRef[];
  localTools?: boolean;
  presets?: string[];
  /** Spec 042 AC6: the member's effective row disables (plugin rows only) and the archive of each. */
  memberDisabledRows?: string[];
  rowArchive?: ReadonlyMap<string, string>;
  /** Spec 044 (kernel L1): data rows disabled in the last layer; part of the composition hash. */
  dataDisabledRows?: string[];
  /** Spec 051 revision 2026-11-29: the member's saved plugin settings, written into the last layer; part of the hash. */
  pluginConfigs?: PluginRowConfig[];
  /**
   * Spec 040 AC15: the session's personal preset file. It is sent only when the instance's composition (the running one,
   * or the one being started) holds its hash; `acquirePersonal` reports whether it did (`presetMounted`).
   */
  presetFile?: { hash32: string; file: InstructionFile };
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
  /** Personal instances: the typed launch parameters of the current composition, and of a pending one. */
  personal?: { spec: PersonalLaunchSpec; acquire?: PersonalAcquire; pending?: { spec: PersonalLaunchSpec; plan: LaunchPlan; kernelVersion: string; profile: KernelProfile; hash: Buffer; domainOnly: boolean; executableContent: boolean; acquire: PersonalAcquire } };
}

const MAX_CRASH_STREAK = 3;

/** The pool is part of the key; the default pool keeps the key unchanged (spec 038 design 6). */
export function routeKeyOf(tenantId: string, kernelVersion: string, profile: KernelProfile, pool: InstancePool = ''): string {
  return createHash('sha256').update(JSON.stringify(pool === '' ? [tenantId, kernelVersion, profile] : [tenantId, kernelVersion, profile, pool])).digest('hex');
}

export function instanceIdOf(tenantId: string, routeKey: string): string {
  return `g${tenantId.replace(/-/g, '').slice(0, 8)}-${routeKey.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
}

/** Spec 043: an authoring instance's package registry (its loopback `pkg` forwarder in the sandbox). */
const AUTHORING_REGISTRY_URL = 'http://127.0.0.1:18082/';
const hostClassOfInstance = (c: 'personal' | 'authoring'): 'personal' | 'personal-nonprod' => (c === 'authoring' ? 'personal-nonprod' : 'personal');

const workspaceUnavailable = (cause?: unknown) => new DomainError('unavailable', '工作区操作暂不可用，请稍后再试', { publicCode: 'workspace-unavailable', cause });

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
  /** Removals that failed: retried in their host's health lane. Nonprod failures alert only after 10 minutes. */
  private readonly pendingRemovals = new Map<string, { tenantId: string; host: string; instanceClass: HostClass; since: number; alerted: boolean }>();
  /** Hosts whose startup sweep could not list instances: retried in their host's health lane. */
  private readonly pendingSweeps = new Set<string>();
  /** Instances launched but not yet registered as live: a host sweep must spare them. */
  private readonly launching = new Set<string>();
  /** Per-host single flight (NFR-AVL-001): a hung host's lane never delays another host's health checks. */
  private readonly checkingHosts = new Set<string>();
  private readonly supervisors: ReadonlyMap<string, SupervisorClient>;
  /** R92: the tenant each nonprod host is pinned to, with the supervisor-observed instance id of the host. */
  private readonly pins = new Map<string, { tenantId: string; instance: string }>();
  private readonly launchTimeoutMs: number;
  private readonly recycleTimeoutMs: number;
  private readonly recyclePollMs: number;
  private readonly eventListeners: ((instanceId: string, event: HarnessEvent) => void)[] = [];
  private healthTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly trialMax: number;
  private readonly trialIdleMs: number;
  private readonly trialCooldownMs: number;
  private readonly executorMax: number;
  private readonly executorIdleMs: number;
  /** Trial routes given up: route key → until (ms). */
  private readonly cooldowns = new Map<string, number>();
  private readonly personalHosts: PersonalHosts | undefined;
  private readonly personalModelUrl: string;
  private readonly personalStore: PersonalStore | undefined;
  private readonly personalOpts: Required<Pick<PoolOptions, 'personalStartTimeoutMs' | 'personalTenantMaxDefault' | 'personalDiskQuotaDefaultMiB' | 'personalAllowDevForm' | 'personalHostCapacity' | 'personalLimits'>>;
  /** Personal host pins as registered (host id → tenant and supervisor-observed host instance). */
  private readonly personalPins = new Map<string, { tenantId: string; instance: string }>();
  /** Refusal counters by reason (admin quota summary; no queueing in 9.1). */
  private readonly refusals = new Map<string, Map<string, number>>();
  private readonly preparation: PreparationPipeline | undefined;
  private readonly prepareTimeoutMs: number;
  private readonly prepareRetryMs: number;
  private readonly pluginsOnHost: ((hostId: string) => Promise<boolean>) | undefined;
  /** Spec 040 design 3.4 step 8: instance id → time of the last failed preparation (no new attempt for 5 minutes). */
  private readonly prepareFailedAt = new Map<string, { at: number; error: DomainError }>();
  /** Generation mounted per personal instance (crash recovery keeps it, design 3.4 invariant). */
  private readonly mounted = new Map<string, number>();

  constructor(
    deps: {
      store: InstanceStore;
      launcher: RuntimeLauncher;
      kernels: KernelRegistry;
      clock?: Clock;
      /** Per-instance secrets added to every plan (ADR-0020: the instance-bound model gateway credential). */
      /** Per-instance secrets for the launch plan; may be async (spec 019: Transit-signed credentials). Throwing refuses the start. */
      instanceSecrets?: (instanceId: string, profile: KernelProfile, tenantId: string) => Record<string, string> | Promise<Record<string, string>>;
      /** External supervisor of each nonprod host (spec 038 design 3a). A nonprod host without one hosts no trial. */
      supervisors?: ReadonlyMap<string, SupervisorClient>;
      /** Spec 039: personal hosts and the personal side of the instance store. Absent: no personal instances (503). */
      personalHosts?: PersonalHosts;
      personalStore?: PersonalStore;
      executableContent?: ExecutableContentSource;
      /** Spec 040: profile preparation of personal compositions (absent: 9.1 behaviour, baseline only). */
      preparation?: PreparationPipeline;
    },
    options: PoolOptions = {},
  ) {
    this.supervisors = deps.supervisors ?? new Map();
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
    this.executorMax = options.executorMaxInstances ?? 2;
    this.executorIdleMs = options.executorIdleMs ?? 10 * 60_000;
    this.launchTimeoutMs = options.launchTimeoutMs ?? 60_000;
    this.recycleTimeoutMs = options.recycleTimeoutMs ?? 30_000;
    this.recyclePollMs = options.recyclePollMs ?? 500;
    this.personalHosts = deps.personalHosts;
    this.personalModelUrl = options.personalModelGatewayUrl ?? 'http://127.0.0.1:18080/v1';
    this.personalStore = deps.personalStore;
    this.preparation = deps.preparation;
    this.prepareTimeoutMs = options.personalPrepareTimeoutMs ?? 120_000;
    this.prepareRetryMs = options.personalPrepareRetryMs ?? 5 * 60_000;
    this.pluginsOnHost = options.personalPluginsOnHost;
    this.personalOpts = {
      personalStartTimeoutMs: options.personalStartTimeoutMs ?? 30_000,
      personalTenantMaxDefault: options.personalTenantMaxDefault ?? 8,
      personalDiskQuotaDefaultMiB: options.personalDiskQuotaDefaultMiB ?? 2048,
      personalAllowDevForm: options.personalAllowDevForm ?? false,
      personalHostCapacity: options.personalHostCapacity ?? 4,
      personalLimits: options.personalLimits ?? { memoryMiB: 768, pids: 512, cpus: 2 },
    };
  }

  private isPersonalHost(host: string): boolean {
    return this.personalHosts?.hosts().some((h) => h.hostId === host) ?? false;
  }

  /** Host-side removal for any class (personal hosts keep data only when asked). */
  private async removeOnHost(host: string, instanceId: string, keepData = false): Promise<void> {
    if (this.isPersonalHost(host)) return this.personalHosts!.remove(host, instanceId, keepData);
    return this.launcher.remove(host, instanceId);
  }

  private hostClassOfHost(host: string): HostClass {
    return this.kernels.hosts().find((h) => h.host === host)?.hostClass ?? 'production';
  }

  /**
   * The process may still run (and hold the model key): never silent; retried in the host's lane. Production alerts at
   * once; a nonprod host (trial instances, synthetic data) is warned and raised to an alert after 10 minutes.
   */
  private removeFailed(tenantId: string, instanceId: string, host: string, error: unknown, instanceClass: HostClass = this.hostClassOfHost(host)): void {
    const nonprod = instanceClass === 'nonprod';
    this.log({ level: nonprod ? 'warn' : 'alert', event: 'instance.remove-failed', tenantId, instanceId, instanceClass, error: String(error) });
    if (!this.pendingRemovals.has(instanceId)) this.pendingRemovals.set(instanceId, { tenantId, host, instanceClass, since: this.clock.now().getTime(), alerted: !nonprod });
  }

  private async retryPending(host: string): Promise<void> {
    for (const [instanceId, p] of Array.from(this.pendingRemovals)) {
      if (p.host !== host) continue;
      try {
        await this.removeOnHost(p.host, instanceId);
        this.pendingRemovals.delete(instanceId);
        this.log({ event: 'instance.removed-after-retry', tenantId: p.tenantId, instanceId, instanceClass: p.instanceClass });
      } catch (error) {
        // Stays pending; production alerted on the first failure, nonprod once it has lasted 10 minutes.
        if (!p.alerted && this.clock.now().getTime() - p.since >= NONPROD_REMOVE_ALERT_MS) {
          p.alerted = true;
          this.log({ level: 'alert', event: 'instance.remove-failed', tenantId: p.tenantId, instanceId, instanceClass: p.instanceClass, persistedMs: this.clock.now().getTime() - p.since, error: String(error) });
        }
      }
    }
    if (this.pendingSweeps.has(host) && (await this.sweepHost(host))) this.pendingSweeps.delete(host);
  }

  /** Removes every instance a host runs that this process does not use. False when the host is unreachable. */
  private async sweepHost(host: string): Promise<boolean> {
    if (this.isPersonalHost(host)) return this.sweepPersonalHost(host);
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

  /** Spec 052: the capabilities of a live instance's adapter (callers branch on these, never on the version). */
  capabilitiesOf(instanceId: string): KernelAdapter['capabilities'] | undefined {
    return this.live.get(instanceId)?.adapter.capabilities;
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
    const hostClass = hostClassOf(pool);
    const routeKey = routeKeyOf(tenantId, kernelVersion, profile, pool);
    const trial = hostClass === 'nonprod';
    return this.withRouteLock(routeKey, async () => {
      const candidates = [...this.live.values()]
        .filter((l) => l.record.tenantId === tenantId && l.record.routeKey === routeKey && l.record.status === 'ready' && l.record.activeSessions < this.max && (l.record.trial === true) === trial)
        .toSorted((a, b) => a.record.activeSessions - b.record.activeSessions);
      let chosen = candidates[0];
      if (chosen === undefined && trial) {
        // ADR-0043: trial instances run only on a nonprod host — no host of that class means no trial (never a fallback
        // to a production host or a space instance).
        const binding = this.kernels.resolve(kernelVersion, 'nonprod');
        if (binding === undefined) throw trialUnavailable();
        // One start at a time per nonprod host: the tenant pin (R92) and the capacity check see every instance on it.
        chosen = await this.withRouteLock(`host:${binding.host}`, async () => {
          // Bounded trial pool; a given-up trial route cools down.
          const now = this.clock.now().getTime();
          const until = this.cooldowns.get(routeKey);
          if (until !== undefined && until <= now) this.cooldowns.delete(routeKey);
          const cooling = until !== undefined && until > now;
          const running = [...this.live.values()].filter((l) => l.record.trial === true).length;
          if (cooling || running >= this.trialMax) throw trialUnavailable();
          await this.ensurePinned(binding.host, tenantId, trialUnavailable);
          return this.start(tenantId, kernelVersion, routeKey, profile, 0, 'nonprod');
        });
      }
      chosen ??= await this.start(tenantId, kernelVersion, routeKey, profile, 0, 'production');
      chosen.record.activeSessions++;
      await this.store.setSessions(tenantId, chosen.record.id, chosen.record.activeSessions);
      return { instanceId: chosen.record.id, driver: chosen.driver };
    });
  }

  /**
   * Spec 024 AC21 (ADR-0044, coordinator decisions 5, 7, 8): one session slot on an executor-pool instance keyed by
   * (tenant, space, kernel version, execution model route[, evaluation run]), started on demand on the tenant-pinned
   * executor host only. No room, no executor host, another tenant on it, or the tenant's instance cap: 503
   * `executor-unavailable` (no queueing, 7.1). Never a space, trial or personal instance.
   */
  async acquireExecutor(input: { tenantId: string; spaceId: string; kernelVersion: string; profile: KernelProfile; model: string; evalRunId?: string }): Promise<{ instanceId: string; driver: KernelDriver; routing: 'per-session' | 'shared' | 'none'; host: string }> {
    const { tenantId, kernelVersion, profile } = input;
    const routeKey = routeKeyOf(tenantId, kernelVersion, profile, executorPoolKey(input.spaceId, input.model, input.evalRunId));
    return this.withRouteLock(routeKey, async () => {
      let chosen = [...this.live.values()]
        .filter((l) => l.record.tenantId === tenantId && l.record.routeKey === routeKey && l.record.instanceClass === 'executor' && l.record.status === 'ready' && l.record.activeSessions < this.max && l.recovering === undefined)
        .toSorted((a, b) => a.record.activeSessions - b.record.activeSessions)[0];
      if (chosen === undefined) {
        const binding = this.kernels.resolve(kernelVersion, 'executor');
        if (binding === undefined || this.launcher.executorWork === undefined) throw executorUnavailable();
        chosen = await this.withRouteLock(`host:${binding.host}`, async () => {
          const mine = [...this.live.values()].filter((l) => l.record.instanceClass === 'executor' && l.record.tenantId === tenantId).length;
          if (mine >= this.executorMax) throw executorUnavailable();
          await this.ensurePinned(binding.host, tenantId, executorUnavailable);
          return this.start(tenantId, kernelVersion, routeKey, profile, 0, 'executor');
        });
      }
      chosen.record.activeSessions++;
      await this.store.setSessions(tenantId, chosen.record.id, chosen.record.activeSessions);
      return { instanceId: chosen.record.id, driver: chosen.driver, routing: chosen.record.executorRouting ?? 'none', host: chosen.record.host };
    });
  }

  /** Spec 024 AC21: the executor's working directory on its instance's host (fixed AGENTS.md only). */
  async prepareExecutorWork(instanceId: string, tenantId: string, executorId: string, input: { instructions: string; rootMarker: string }): Promise<string> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId || l.record.instanceClass !== 'executor' || this.launcher.executorWork === undefined) throw executorUnavailable();
    return this.launcher.executorWork.prepare(l.record.host, tenantId, executorId, input);
  }

  /** Removes an executor's working directory (failures are left to the purge job, AC31). */
  async removeExecutorWork(host: string, tenantId: string, executorId: string): Promise<void> {
    await this.launcher.executorWork?.remove(host, tenantId, executorId);
  }

  /**
   * Spec 024 AC31: every executor host drops working directories not in `keep` (the unfinished executors) that were last
   * modified more than `keepNewerThanMs` before the host received the request (security review L8, 4.10a re-review 4: the
   * host's own clock decides; a directory created after `keep` was read is never purged).
   */
  async purgeExecutorWork(keep: readonly { tenantId: string; executorId: string }[], keepNewerThanMs: number): Promise<number> {
    const work = this.launcher.executorWork;
    if (work === undefined) return 0;
    let removed = 0;
    for (const { host } of this.kernels.hosts().filter((h) => h.hostClass === 'executor')) {
      removed += await work.purge(host, keep, keepNewerThanMs).catch((error: unknown) => (this.log({ level: 'warn', event: 'executor.work-purge-failed', host, error: String(error) }), 0));
    }
    return removed;
  }

  // ── Personal instances (spec 039 design 2, 3.6) ──────────────────────────────────────────────────────────────

  /** Refusal counters by reason for a tenant (admin quota summary). */
  personalRefusals(tenantId: string): Record<string, number> {
    return Object.fromEntries(this.refusals.get(tenantId) ?? []);
  }

  private refuse(tenantId: string, error: DomainError): DomainError {
    const m = this.refusals.get(tenantId) ?? new Map<string, number>();
    m.set(error.publicCode, (m.get(error.publicCode) ?? 0) + 1);
    this.refusals.set(tenantId, m);
    this.log({ event: 'instance.refused', tenantId, reason: error.publicCode, instanceClass: 'personal' });
    return error;
  }

  /** Memory and data usage of a tenant's personal instances as their hosts report them (admin and member views). */
  async personalUsage(tenantId: string): Promise<Map<string, { memoryCurrentBytes?: number; dataUsedBytes?: number }>> {
    const out = new Map<string, { memoryCurrentBytes?: number; dataUsedBytes?: number }>();
    if (this.personalHosts === undefined) return out;
    const hosts = [...this.personalPins.entries()].filter(([, p]) => p.tenantId === tenantId).map(([h]) => h);
    for (const h of hosts) {
      const list = await this.withTimeout(this.personalHosts.list(h), this.healthTimeoutMs, 'list timeout').catch(() => []);
      for (const i of list) out.set(i.instanceId, { ...(i.memoryCurrentBytes === undefined ? {} : { memoryCurrentBytes: i.memoryCurrentBytes }), ...(i.dataUsedBytes === undefined ? {} : { dataUsedBytes: i.dataUsedBytes }) });
    }
    return out;
  }

  /** Live personal instances of a tenant (admin and member views). */
  personalLive(tenantId: string): InstanceRecord[] {
    return [...this.live.values()].filter((l) => l.record.tenantId === tenantId && personalLike(l.record.instanceClass)).map((l) => ({ ...l.record }));
  }

  /**
   * One session slot on the personal instance of (tenant, member, space, purpose) (design 2). A running instance of
   * the key is reused (a changed composition is only marked pending); otherwise a stopped instance with retained data
   * is restarted on its host, or a new one is placed under the quota and capacity locks. Never falls back to a shared
   * or trial instance.
   */
  async acquirePersonal(input: PersonalAcquire): Promise<{ instanceId: string; driver: KernelDriver; started: boolean; presetMounted: boolean; rebuilt?: { reason: string; quarantineDir: string | null } }> {
    // Spec 041 AC15: archives incompatible with the instance's kernel version leave the set before anything is hashed or
    // prepared; an undefined list is incompatible, except development fixtures (spec 040 AC20).
    const a = this.normalisedAcquire(input);
    const cls = a.instanceClass ?? 'personal';
    // Spec 043 AC2: an authoring instance only on a non-production personal host (never a fallback to any other class).
    if (this.personalHosts === undefined || this.personalStore === undefined || !this.personalHosts.hosts().some((h) => (h.hostClass ?? 'personal') === hostClassOfInstance(cls))) throw this.refuse(a.tenantId, cls === 'authoring' ? authoringUnavailable() : personalUnavailable());
    const routeKey = cls === 'authoring' ? authoringRouteKey(a) : personalRouteKey(a);
    const hash = this.personalComposition(a);
    return this.withRouteLock(routeKey, async () => {
      const running = [...this.live.values()].find((l) => l.record.tenantId === a.tenantId && l.record.routeKey === routeKey && l.record.instanceClass === cls && l.record.status !== 'failed' && l.record.status !== 'stopped');
      if (running !== undefined) {
        if (running.recovering !== undefined && !(await this.whenRecovered(running.record.id, this.personalOpts.personalStartTimeoutMs))) throw personalStartTimeout();
        if (running.record.kernelVersion !== a.kernelVersion && running.record.activeSessions === 0 && running.recovering === undefined) {
          // Kernel review: another kernel version is never restarted in place. Without sessions the instance stops now,
          // its retained kernel home is dropped (conservative), and the key is placed again on a host of the new version.
          this.log({ event: 'instance.version-replaced', tenantId: a.tenantId, instanceId: running.record.id, from: running.record.kernelVersion, to: a.kernelVersion });
          await this.stop(running, 'stopped', false);
          await this.notifyFailure(a.tenantId, running.record.id);
        } else {
          if (running.record.compositionHash?.equals(hash) === true) {
            // Spec 042 T013: the running composition is current again (e.g. a change was undone): a stale pending one is dropped.
            await this.clearPending(running);
          } else {
            // Design 2.1: never changed in place; restarted with the new composition once idle (another kernel version:
            // stopped with its data dropped and placed again, see restartPersonal).
            running.record.pendingComposition = true;
            const { plan, ...parts } = await this.personalSpecParts(a, running.record.id);
            running.personal!.pending = { spec: { ...running.personal!.spec, ...parts, kernelVersion: a.kernelVersion, presets: [...(a.presets ?? [])] }, plan, kernelVersion: a.kernelVersion, profile: this.personalProfile(a.profile), hash, domainOnly: a.domainOnly, executableContent: a.executableContent, acquire: a };
            await this.personalStore!.setPendingComposition(a.tenantId, running.record.id, true);
            // Spec 042 2026-11-23 (DSH parity): a new session applies the change at once when no turn runs on the instance —
            // what the idle loop would do within a minute (design 2.1) — so the session opens on the new composition.
            if (await this.applyPendingNow(running)) {
              const rebuilt = this.rebuiltAt.get(running.record.id);
              this.rebuiltAt.delete(running.record.id);
              const presetMounted = a.presetFile !== undefined && (running.personal!.spec.presets ?? []).includes(a.presetFile.hash32);
              const files = presetMounted ? [...a.files, a.presetFile!.file] : a.files;
              if (files.length > 0) await this.personalHosts!.instructions(running.record.host, running.record.id, files).catch((e: unknown) => {
                throw new DomainError('unavailable', '个人实例暂不可用，请稍后再试', { publicCode: 'personal-unavailable', cause: e });
              });
              running.record.activeSessions++;
              await this.store.setSessions(a.tenantId, running.record.id, running.record.activeSessions);
              return { instanceId: running.record.id, driver: running.driver, started: true, presetMounted, ...(rebuilt === undefined ? {} : { rebuilt }) };
            }
          }
          // AC15: the preset is usable only when the RUNNING composition holds it (a pending one waits for the idle restart).
          const presetMounted = a.presetFile !== undefined && (running.personal!.spec.presets ?? []).includes(a.presetFile.hash32);
          const files = presetMounted ? [...a.files, a.presetFile!.file] : a.files;
          if (files.length > 0) await this.personalHosts!.instructions(running.record.host, running.record.id, files).catch((e: unknown) => {
            throw new DomainError('unavailable', '个人实例暂不可用，请稍后再试', { publicCode: 'personal-unavailable', cause: e });
          });
          running.record.activeSessions++;
          await this.store.setSessions(a.tenantId, running.record.id, running.record.activeSessions);
          return { instanceId: running.record.id, driver: running.driver, started: false, presetMounted };
        }
      }
      const presetMounted = a.presetFile !== undefined && (a.presets ?? []).includes(a.presetFile.hash32);
      const live = await this.startPersonal(presetMounted ? { ...a, files: [...a.files, a.presetFile!.file] } : a, routeKey, hash);
      live.record.activeSessions++;
      await this.store.setSessions(a.tenantId, live.record.id, live.record.activeSessions);
      const rebuilt = this.rebuiltAt.get(live.record.id);
      this.rebuiltAt.delete(live.record.id);
      return { instanceId: live.record.id, driver: live.driver, started: true, presetMounted, ...(rebuilt === undefined ? {} : { rebuilt }) };
    });
  }

  /**
   * Spec 042 T013 (shared normalisation): the plugin set of an acquire keeps only archives compatible with its kernel
   * version (spec 041 AC15; development fixtures exempt in the development form). Both `acquirePersonal` and
   * `refreshPersonalComposition` hash only a normalised acquire; callers filter with `compatiblePlugins` before
   * `assertPluginsSupported` and the row disables.
   */
  compatiblePlugins<T extends Pick<PluginArchiveRef, 'kernelVersions' | 'fixture'>>(set: readonly T[], kernelVersion: string): T[] {
    return compatibleWith(set, kernelVersion, { fixturesExempt: this.personalOpts.personalAllowDevForm === true });
  }

  private normalisedAcquire(input: PersonalAcquire): PersonalAcquire {
    return input.plugins === undefined ? input : { ...input, plugins: this.compatiblePlugins(input.plugins, input.kernelVersion) };
  }

  /**
   * Spec 042 2026-11-23: restarts a live personal instance with its pending composition when no turn runs on any of its
   * sessions (the idle loop's rule, design 2.1, applied at once for a new session). Another kernel version, a recovering
   * instance or an unknown turn state keep the old behaviour (pending until idle). A failed restart refuses the session
   * (503 personal-unavailable), never falls back to the old composition.
   */
  private async applyPendingNow(l: Live): Promise<boolean> {
    const pending = l.personal?.pending;
    if (pending === undefined || pending.kernelVersion !== l.record.kernelVersion || l.record.status !== 'ready' || l.recovering !== undefined) return false;
    const state = await this.personalStore!.idleState(l.record.tenantId, l.record.id).catch(() => undefined);
    if (state === undefined || state.anyTurnActive) return false;
    this.log({ event: 'instance.apply-pending', tenantId: l.record.tenantId, instanceId: l.record.id });
    await this.restartPersonal(l.record.tenantId, l.record.id, 'composition');
    const after = this.live.get(l.record.id);
    if (after !== l || l.record.status !== 'ready' || l.personal?.pending !== undefined) throw personalUnavailable();
    return true;
  }

  /** Drops a pending composition of a live personal instance (its running one is current). */
  private async clearPending(l: Live): Promise<void> {
    if (l.personal?.pending === undefined && l.record.pendingComposition !== true) return;
    if (l.personal !== undefined) delete l.personal.pending;
    l.record.pendingComposition = false;
    await this.personalStore!.setPendingComposition(l.record.tenantId, l.record.id, false);
  }

  /** Composition hash v2 (spec 040 design 3.2). */
  personalComposition(a: PersonalAcquire): Buffer {
    return compositionHash({ kernelVersion: a.kernelVersion, profile: a.profile, capabilityPolicy: a.capabilityPolicy ?? 'baseline', plugins: (a.plugins ?? []).map((p) => ({ sha256: p.sha256, name: p.root.name, version: p.root.version })), presets: a.presets ?? [], domainOnly: a.domainOnly, executableContent: a.executableContent, memberDisabledRows: a.memberDisabledRows ?? [], dataDisabledRows: a.dataDisabledRows ?? [], pluginConfigs: a.pluginConfigs ?? [], trials: (a.plugins ?? []).filter((p) => p.trial !== undefined).map((p) => ({ trialId: p.trial!.trialId, sha256: p.sha256, origin: p.trial!.origin })) });
  }

  /** Spec 040: a personal composition or any plugin needs the preparation pipeline; the 9.1 baseline without plugins does not. */
  private needsPipeline(a: PersonalAcquire): boolean {
    return (a.capabilityPolicy ?? 'baseline') !== 'baseline' || (a.plugins ?? []).length > 0;
  }

  /** Preparation progress of a personal instance (instance interface `preparation`). */
  preparationOf(instanceId: string): { phase: string; step: number; total: number } | undefined {
    return this.preparation?.progressOf(instanceId);
  }

  /**
   * Runs the preparation pipeline before a `create` (the instance is not running). A failure marks the instance failed
   * for PERSONAL_PREPARE_RETRY (5 min): requests in that window get the same 503 at once.
   */
  /** Spec 040 AC7: the rebuild done by the last start of an instance, reported once to the session that started it. */
  private readonly rebuiltAt = new Map<string, { reason: string; quarantineDir: string | null }>();

  private async preparePersonal(a: PersonalAcquire, instanceId: string, hostId: string, quotaMiB: number, plan: LaunchPlan, profileFiles: { name: string; content: string }[], adapter: KernelAdapter, hash: Buffer): Promise<{ profile: PersonalLaunchSpec['profile']; prepared: boolean }> {
    if (!this.needsPipeline(a)) return { profile: undefined, prepared: false };
    const recent = this.prepareFailedAt.get(instanceId);
    if (recent !== undefined && this.clock.now().getTime() - recent.at < this.prepareRetryMs) throw recent.error;
    if (this.preparation === undefined) throw new PreparationFailed('prepare', 'prepare-failed');
    if ((a.plugins ?? []).length > 0 && this.pluginsOnHost !== undefined && !(await this.pluginsOnHost(hostId).catch(() => false))) {
      this.log({ level: 'alert', event: 'instance.plugins-refused-on-host', tenantId: a.tenantId, instanceId, hostId });
      throw pluginSetUnavailable();
    }
    // Spec 040: the first preparation allocates the instance data, so the host budget applies here first (evict, retry).
    const runOnce = () => this.preparation!.run({
        tenantId: a.tenantId, instanceId, hostId, allocation: { spaceId: a.spaceId, memberId: a.memberId, purpose: a.instanceClass === 'authoring' ? 'authoring' : a.purpose, quotaMiB }, kernelVersion: a.kernelVersion, policy: a.capabilityPolicy ?? 'baseline', set: a.plugins ?? [], localTools: a.localTools ?? true,
        ...(a.instanceClass === 'authoring' && a.authoringFacts !== undefined ? { authoring: { memberId: a.memberId, facts: a.authoringFacts } } : {}),
        ...(a.rebuildReasons === undefined ? {} : { reasons: a.rebuildReasons }),
        compositionHash: hash, adapter, env: { ...plan.env }, profileFiles, deadline: this.clock.now().getTime() + this.prepareTimeoutMs,
        memberDisabledRows: a.memberDisabledRows ?? [], ...(a.rowArchive === undefined ? {} : { rowArchive: a.rowArchive }),
        ...((a.dataDisabledRows ?? []).length > 0 ? { dataDisabledRows: a.dataDisabledRows } : {}),
      });
    try {
      let r;
      try {
        r = await runOnce();
      } catch (error) {
        if (!(error instanceof PersonalHostError) || error.code !== 'budget') throw error;
        await this.evictRetained(a.tenantId, hostId, instanceId);
        try {
          r = await runOnce();
        } catch (again) {
          if (again instanceof PersonalHostError && again.code === 'budget') throw personalCapacity();
          throw again;
        }
      }
      this.prepareFailedAt.delete(instanceId);
      if (r.rebuilt !== undefined) this.rebuiltAt.set(instanceId, { reason: r.rebuilt, quarantineDir: r.quarantine?.dir ?? null });
      return { profile: r.profile, prepared: r.prepared };
    } catch (error) {
      this.preparation.clearPhase(instanceId);
      // Host placement errors keep their own handling (pin lost → re-place; budget; capacity); no retry back-off.
      if (error instanceof PersonalHostError) throw error;
      const e = error instanceof DomainError ? error : new PreparationFailed('prepare', 'host-error', error);
      // Only preparation failures back off for 5 minutes; capacity refusals may be retried at once.
      if (e instanceof PreparationFailed) this.prepareFailedAt.set(instanceId, { at: this.clock.now().getTime(), error: e });
      this.preparation.clearPhase(instanceId);
      throw e;
    }
  }

  /** The profile of a personal instance: the model gateway is the sandbox's loopback forwarder (design 9). */
  private personalProfile(profile: KernelProfile): KernelProfile {
    return { ...profile, modelGateway: { ...profile.modelGateway, baseUrl: this.personalModelUrl } };
  }

  /** Usable personal hosts for a kernel version: healthy, sandbox available, not draining, form accepted (AC15). */
  private async personalHostStates(kernelVersion: string, tenantId: string, cls: 'personal' | 'authoring' = 'personal'): Promise<PersonalHostState[]> {
    const overview = new Map((await this.personalStore!.overview()).map((o) => [o.hostId, o]));
    const hosts = this.personalHosts!.hosts().filter((h) => h.kernelVersion === kernelVersion && (h.hostClass ?? 'personal') === hostClassOfInstance(cls));
    return Promise.all(
      hosts.map(async (h): Promise<PersonalHostState> => {
        const o = overview.get(h.hostId);
        let usable = false;
        try {
          const health = await this.withTimeout(this.personalHosts!.health(h.hostId), this.healthTimeoutMs, 'health timeout');
          const formOk = (health.form === 'production' && health.checks.userns && health.checks.yama && health.checks.nsdelegate) || this.personalOpts.personalAllowDevForm;
          usable = health.sandbox === 'available' && !health.draining && formOk;
        } catch (error) {
          this.log({ level: 'warn', event: 'runtime.personal-host-unavailable', host: h.hostId, tenantId, error: String(error) });
        }
        return { hostId: h.hostId, usable, pinnedTenant: o?.pinnedTenant ?? null, running: o?.running ?? 0, retained: o?.retained ?? 0, capacity: this.personalOpts.personalHostCapacity };
      }),
    );
  }

  private async startPersonal(a: PersonalAcquire, routeKey: string, hash: Buffer): Promise<Live> {
    const binding = this.kernels.resolve(a.kernelVersion, 'personal');
    if (binding === undefined) throw this.refuse(a.tenantId, personalUnavailable());
    const exclude = new Set<string>();
    // Design 3.6 (N5): a lost pin race re-selects once; a second loss is 429 personal-capacity.
    for (let round = 0; round < 2; round++) {
      const cls = a.instanceClass ?? 'personal';
      const states = await this.personalHostStates(a.kernelVersion, a.tenantId, cls);
      if (!states.some((s) => s.usable)) throw this.refuse(a.tenantId, cls === 'authoring' ? authoringUnavailable() : personalUnavailable());
      const request = {
        instanceClass: cls,
        key: { tenantId: a.tenantId, memberId: a.memberId, spaceId: a.spaceId, purpose: a.purpose },
        kernelVersion: a.kernelVersion,
        routeKey,
        dialect: binding.adapter.descriptor.dialect,
        compositionHash: hash,
        domainOnly: a.domainOnly,
        executableContent: a.executableContent,
        hosts: chooseHosts(states, a.tenantId, exclude).map((c) => ({ hostId: c.hostId, capacity: this.personalOpts.personalHostCapacity })),
        versionHosts: this.personalHosts!.hosts().filter((h) => h.kernelVersion === a.kernelVersion && (h.hostClass ?? 'personal') === hostClassOfInstance(cls)).map((h) => h.hostId),
        exclude,
        tenantMaxDefault: this.personalOpts.personalTenantMaxDefault,
        diskQuotaDefaultMiB: this.personalOpts.personalDiskQuotaDefaultMiB,
      };
      let res;
      try {
        res = await this.personalStore!.reserve(request);
        if (res.kind === 'needs-pin') {
          await this.pinPersonalHost(res.hostId, a.tenantId, res.recycle);
          res = await this.personalStore!.reserve(request);
          if (res.kind === 'needs-pin') throw new PersonalHostError('conflict', 'pin lost');
        }
      } catch (error) {
        if (error instanceof PersonalHostError && error.code === 'conflict') {
          this.log({ level: 'warn', event: 'runtime.personal-pin-conflict', tenantId: a.tenantId, round });
          if (res?.kind === 'needs-pin') exclude.add(res.hostId);
          continue;
        }
        if (error instanceof DomainError) throw this.refuse(a.tenantId, error);
        throw error;
      }
      try {
        return await this.launchPersonal(a, routeKey, hash, binding, res.instanceId, res.hostId, res.quotaMiB);
      } catch (error) {
        // Security review M2: only `host-pinned-elsewhere`, and only when the authenticated host state confirms that the
        // host restarted (another or no pinned tenant, or a new supervisor-observed host instance), is the registration
        // dropped (guarded by the expected pin) and the placement repeated. Anything else is refused.
        if (!(error instanceof PersonalHostError && error.reason === 'host-pinned-elsewhere')) throw error instanceof DomainError ? error : this.refuse(a.tenantId, personalUnavailable());
        const reg = (await this.personalStore!.overview()).find((o) => o.hostId === res.hostId);
        const now = await this.personalHosts!.health(res.hostId).catch(() => undefined);
        const sup = await this.verifyPersonal(res.hostId).catch(() => undefined);
        const restarted = now !== undefined && sup !== undefined && (now.pinnedTenant !== a.tenantId || (reg?.supervisorInstance !== null && reg?.supervisorInstance !== undefined && sup.instance !== reg.supervisorInstance));
        if (!restarted || reg === undefined) throw this.refuse(a.tenantId, personalUnavailable());
        this.log({ level: 'warn', event: 'runtime.personal-pin-stale', host: res.hostId, tenantId: a.tenantId, round });
        this.personalPins.delete(res.hostId);
        try {
          await this.personalStore!.unpin(res.hostId, reg.pinnedTenant, reg.supervisorInstance);
        } catch (e) {
          // A concurrent request already dropped (or replaced) the registration: place again on the current state.
          if (!String(e).includes('pin-changed')) {
            this.log({ level: 'alert', event: 'runtime.personal-unpin-failed', host: res.hostId, error: String(e) });
            throw this.refuse(a.tenantId, personalUnavailable());
          }
        }
      }
    }
    throw this.refuse(a.tenantId, personalCapacity());
  }

  /** Exec parts of the typed launch from the adapter's plan (`${INSTANCE_ROOT}/<file>` → `${INSTANCE_ROOT}/profile/<file>`). */
  private async personalSpecParts(a: PersonalAcquire, instanceId: string): Promise<Pick<PersonalLaunchSpec, 'exec' | 'instanceSecrets' | 'profileFiles' | 'files' | 'dirs' | 'stateDirs' | 'launchDir'> & { plan: LaunchPlan }> {
    const binding = this.kernels.resolve(a.kernelVersion, 'personal');
    if (binding === undefined) throw personalUnavailable();
    const profile = this.personalProfile(a.profile);
    const { instanceSecrets: _ignored, ...adapterPlanRaw } = binding.adapter.plan({ instanceId, profile, composition: { policy: a.capabilityPolicy ?? 'baseline', memberDisabledRows: a.memberDisabledRows ?? [], ...((a.dataDisabledRows ?? []).length > 0 ? { dataDisabledRows: a.dataDisabledRows } : {}), ...((a.pluginConfigs ?? []).length > 0 ? { pluginConfigs: a.pluginConfigs } : {}) } }) as LaunchPlan;
    // Spec 043 (kernel review L1): an authoring instance's package manager points at its loopback `pkg` forwarder.
    const authoringEnv = a.instanceClass === 'authoring' ? binding.adapter.authoringEnv?.(AUTHORING_REGISTRY_URL) : undefined;
    if (a.instanceClass === 'authoring' && authoringEnv === undefined) throw authoringUnavailable();
    const adapterPlan = authoringEnv === undefined ? adapterPlanRaw : { ...adapterPlanRaw, env: { ...adapterPlanRaw.env, ...authoringEnv } };
    const plan = withInstanceSecrets(adapterPlan, (await this.instanceSecrets?.(instanceId, profile, a.tenantId)) ?? {});
    if (plan.launchDir !== 'launch') throw new DomainError('invalid', '内核启动计划与个人宿主不兼容');
    const names = new Map(plan.files.map((f) => [`\${INSTANCE_ROOT}/${f.path}`, `\${INSTANCE_ROOT}/profile/${flat(f.path)}`]));
    // Kernel review 3: every plan file is referenced by exactly one argument (the launcher checks the same).
    for (const ref of names.keys()) if (plan.args.filter((x) => x === ref).length !== 1) throw new DomainError('invalid', '内核启动计划与个人宿主不兼容');
    const secrets: Record<string, string> = {};
    for (const name of plan.secretEnv) {
      const v = plan.instanceSecrets?.[name];
      if (v === undefined) throw new DomainError('invalid', '个人实例缺少实例密钥');
      secrets[name] = v;
    }
    return {
      exec: { entry: plan.command, args: plan.args.map((x) => names.get(x) ?? x), env: { ...plan.env } },
      instanceSecrets: secrets,
      profileFiles: plan.files.map((f) => ({ name: flat(f.path), content: f.content })),
      files: a.files,
      dirs: [...(plan.dirs ?? [])],
      stateDirs: [...(plan.stateDirs ?? [])],
      launchDir: plan.launchDir,
      plan,
    };
  }

  private async launchPersonal(a: PersonalAcquire, routeKey: string, hash: Buffer, binding: KernelBinding, id: string, hostId: string, quotaMiB: number): Promise<Live> {
    const profile = this.personalProfile(a.profile);
    const record: InstanceRecord = {
      id, tenantId: a.tenantId, routeKey, kernelVersion: a.kernelVersion, dialect: binding.adapter.descriptor.dialect, host: hostId, status: 'starting', activeSessions: 0, restarts: 0,
      instanceClass: a.instanceClass ?? 'personal', hostId, personal: { tenantId: a.tenantId, memberId: a.memberId, spaceId: a.spaceId, purpose: a.purpose }, compositionHash: hash, domainOnly: a.domainOnly, pendingComposition: false, startedAt: this.clock.now(),
    };
    let spec: PersonalLaunchSpec;
    let livePlan: LaunchPlan;
    let channel: StdioChannel | undefined;
    let driver: KernelDriver;
    this.launching.add(id);
    try {
      const { plan, ...parts } = await this.personalSpecParts(a, id);
      livePlan = plan;
      // Spec 043 AC2: the launcher binds class, policy and the workspace segment (`authoring`) to its host class.
      spec = { instanceId: id, instanceClass: a.instanceClass ?? 'personal', ...(a.capabilityPolicy === undefined ? {} : { capabilityPolicy: a.capabilityPolicy }), kernelVersion: a.kernelVersion, tenantId: a.tenantId, spaceId: a.spaceId, memberId: a.memberId, purpose: a.instanceClass === 'authoring' ? 'authoring' : a.purpose, quotaMiB, limits: { ...this.personalOpts.personalLimits }, ...parts, ...(a.presets !== undefined ? { presets: [...a.presets] } : {}) };
      // Spec 040 design 3.4: rebuild / prepare / verify before `create` (the instance is not running here).
      const prepared = await this.preparePersonal(a, id, hostId, quotaMiB, plan, parts.profileFiles, binding.adapter, hash);
      if (prepared.profile !== undefined) spec = { ...spec, profile: prepared.profile };
      const launchSpec = spec;
      ({ channel, driver } = await this.withTimeout(
        (async () => {
          const ch = await this.launchWithEviction(a.tenantId, hostId, launchSpec);
          try {
            return { channel: ch, driver: await binding.adapter.connect(ch, profile) };
          } catch (error) {
            await ch.kill().catch(() => undefined);
            throw error;
          }
        })(),
        this.personalOpts.personalStartTimeoutMs,
        'personal start timeout',
        (late) => void late.driver.shutdown().catch(() => undefined).then(() => late.channel.kill().catch(() => undefined)),
      ));
    } catch (error) {
      this.launching.delete(id);
      // Spec 040: a failed preparation keeps the member's data (workspace, homes); the instance is retried after 5 min.
      // A plugin set refused on this host (security re-review N1) is not the member's fault either: keep the data.
      const keep = error instanceof PreparationFailed || (error instanceof DomainError && error.publicCode === 'plugin-set-unavailable');
      await this.store.setStatus(a.tenantId, id, keep ? 'stopped' : 'failed').catch(() => undefined);
      await this.personalHosts!.remove(hostId, id, keep).catch((e: unknown) => this.removeFailed(a.tenantId, id, hostId, e, 'personal'));
      await this.personalStore!.markStopped(a.tenantId, id, keep).catch(() => undefined);
      this.log({ event: 'instance.start-failed', tenantId: a.tenantId, instanceId: id, instanceClass: 'personal', error: String(error) });
      if (error instanceof PersonalHostError && error.reason === 'host-pinned-elsewhere') throw error;
      if (error instanceof DomainError) throw this.refuse(a.tenantId, error);
      if (String(error).includes('personal start timeout')) throw this.refuse(a.tenantId, personalStartTimeout());
      throw this.refuse(a.tenantId, personalUnavailable());
    }
    const live: Live = { record, driver, channel, profile, healthFailures: 0, adapter: binding.adapter, plan: livePlan!, generation: 0, unsubscribe: () => undefined, crashStreak: 0, readySince: this.clock.now().getTime(), drainRequested: false, idleSince: this.clock.now().getTime(), personal: { spec, acquire: a } };
    this.preparation?.clearPhase(id);
    if (spec.profile !== undefined) {
      this.mounted.set(id, spec.profile.generation);
      // Old generations go once the new one runs (never the mounted one).
      void this.personalHosts!.dropGenerations?.(hostId, id, spec.profile.generation).catch((e: unknown) => this.log({ level: 'warn', event: 'instance.drop-generations-failed', tenantId: a.tenantId, instanceId: id, error: String(e) }));
    }
    this.live.set(id, live);
    this.launching.delete(id);
    this.attach(live, driver, channel);
    record.status = 'ready';
    await this.store.setStatus(a.tenantId, id, 'ready');
    this.log({ event: 'instance.started', tenantId: a.tenantId, instanceId: id, instanceClass: 'personal', purpose: a.purpose, compositionHash: hash.toString('hex').slice(0, 12), domainOnly: a.domainOnly, hostId });
    return live;
  }

  /**
   * Design 2 "宿主预算驱逐": a 507 evicts the same tenant's least recently used retained instance on the host, then
   * retries once; still short → 429 personal-capacity.
   */
  /** Design 2 "宿主预算驱逐": drop the same tenant's least recently used retained data on the host (none → 429). */
  private async evictRetained(tenantId: string, hostId: string, keep: string): Promise<void> {
    const rows = (await this.personalStore!.retainedOnHost(tenantId, hostId)).filter((r) => r.id !== keep);
    const victim = evictionCandidate(rows.map((r) => ({ ...r, tenantId, hostId, dataRetained: true, status: 'stopped' })), tenantId, hostId);
    if (victim === undefined) throw personalCapacity();
    await this.personalHosts!.remove(hostId, victim.id, false);
    await this.personalStore!.evicted(tenantId, victim.id);
    this.log({ level: 'warn', event: 'instance.data-evicted', tenantId, instanceId: victim.id, hostId, instanceClass: 'personal' });
  }

  private async launchWithEviction(tenantId: string, hostId: string, spec: PersonalLaunchSpec): Promise<StdioChannel> {
    try {
      return await this.personalHosts!.launch(hostId, spec);
    } catch (error) {
      if (!(error instanceof PersonalHostError) || error.code !== 'budget') throw error;
    }
    await this.evictRetained(tenantId, hostId, spec.instanceId);
    try {
      return await this.personalHosts!.launch(hostId, spec);
    } catch (error) {
      if (error instanceof PersonalHostError && error.code === 'budget') throw personalCapacity();
      throw error;
    }
  }

  /**
   * Design 3.6: recycle when needed (after releasing the previous tenant's data on the host), wait for the
   * supervisor to observe a new, clean host instance, pin, then register the pin and the stamp key. A 409 anywhere is
   * a lost race (PersonalHostError conflict); anything unverifiable refuses.
   */
  private pinPersonalHost(hostId: string, tenantId: string, recycle: boolean): Promise<void> {
    // One pin flow per host at a time in this process: concurrent cold starts of one tenant (different keys) must not
    // recycle the host a sibling request has just pinned for the same tenant.
    return this.withRouteLock(`pin:${hostId}`, async () => {
      const pinned = this.personalPins.get(hostId);
      if (pinned?.tenantId === tenantId) {
        const h = await this.personalHosts!.health(hostId).catch(() => undefined);
        if (h?.pinnedTenant === tenantId) return;
      }
      await this.pinPersonalHostLocked(hostId, tenantId, recycle);
    });
  }

  private async pinPersonalHostLocked(hostId: string, tenantId: string, recycle: boolean): Promise<void> {
    const hosts = this.personalHosts!;
    let observed: { instance: string; clean: boolean };
    try {
      observed = await this.withTimeout(hosts.supervisor(hostId), this.healthTimeoutMs, 'supervisor timeout');
    } catch (error) {
      this.log({ level: 'warn', event: 'runtime.supervisor-unavailable', host: hostId, instanceClass: 'personal', error: String(error) });
      throw personalUnavailable();
    }
    let health = await hosts.health(hostId);
    if (recycle || health.pinnedTenant !== null || health.instances > 0) {
      this.personalPins.delete(hostId);
      // Security review H1: the previous tenant's retained data is removed on the host first (never a running instance),
      // the host must confirm it holds nothing, and only then is the registration released (M1: guarded in the database).
      const entries = await hosts.list(hostId);
      if (entries.some((e) => !e.dataRetained)) throw new PersonalHostError('conflict', 'host runs instances');
      const prior = (await this.personalStore!.overview()).find((o) => o.hostId === hostId);
      const wiped: string[] = [];
      // NL1: the host itself refuses to delete an instance that runs (409), so a race with a start never kills it.
      try {
        for (const e of entries) {
          await hosts.removeRetained(hostId, e.instanceId);
          wiped.push(e.instanceId);
        }
        if ((await hosts.list(hostId)).length > 0) throw personalUnavailable();
        await this.personalStore!.release(hostId, prior?.pinnedTenant ?? null, prior?.supervisorInstance ?? null);
      } catch (error) {
        // NL3: data already deleted on the host is no longer retained for the tenant it belonged to (audited, sessions interrupted).
        if (prior?.pinnedTenant != null) for (const id of wiped) await this.personalStore!.evicted(prior.pinnedTenant, id).catch((e: unknown) => this.log({ level: 'alert', event: 'instance.personal-mark-failed', tenantId: prior.pinnedTenant, instanceId: id, error: String(e) }));
        this.log({ level: 'warn', event: 'runtime.personal-release-refused', host: hostId, error: String(error).slice(0, 200) });
        if (error instanceof DomainError) throw error;
        throw new PersonalHostError('conflict', 'release refused');
      }
      const before = observed.instance;
      try {
        await hosts.recycle(hostId);
      } catch (error) {
        if (error instanceof PersonalHostError && error.code === 'conflict') throw error;
        this.log({ level: 'alert', event: 'runtime.personal-recycle-failed', host: hostId, error: String(error) });
        throw personalUnavailable();
      }
      const deadline = Date.now() + this.recycleTimeoutMs;
      for (;;) {
        if (Date.now() > deadline) {
          this.log({ level: 'alert', event: 'runtime.personal-recycle-unobserved', host: hostId });
          throw personalUnavailable();
        }
        await sleep(this.recyclePollMs);
        const v = await this.verifyPersonal(hostId).catch(() => undefined);
        if (v === undefined || v.instance === before || !v.clean) continue;
        const h = await hosts.health(hostId).catch(() => undefined);
        if (h === undefined || h.pinnedTenant !== null || h.instances > 0) continue;
        observed = v;
        health = h;
        break;
      }
    }
    // Security review L1: the stamp key comes from the authenticated pin response.
    const pinned = await hosts.pin(hostId, tenantId); // 409 → PersonalHostError conflict
    try {
      await this.personalStore!.registerPin(hostId, tenantId, pinned.stampPublicKey, pinned.stampKeyId, observed.instance, this.personalHosts!.hosts().find((h) => h.hostId === hostId)?.hostClass ?? 'personal');
    } catch (error) {
      if (String(error).includes('host-pinned-elsewhere') || String(error).includes('host-not-released')) throw new PersonalHostError('conflict', 'pin registered elsewhere');
      throw error;
    }
    this.personalPins.set(hostId, { tenantId, instance: observed.instance });
    this.log({ event: 'runtime.host-pinned', host: hostId, tenantId, instanceClass: 'personal', stampKeyId: pinned.stampKeyId });
  }

  private verifyPersonal(hostId: string): Promise<{ instance: string; clean: boolean }> {
    return this.withTimeout(this.personalHosts!.supervisor(hostId), this.healthTimeoutMs, 'supervisor timeout');
  }

  /** Design 3.6 step 4: a new host instance under a pin means the host restarted — its instances and data are gone. */
  private async checkPersonalPin(host: string): Promise<void> {
    const pin = this.personalPins.get(host);
    if (pin === undefined) return;
    let observed: string;
    try {
      observed = (await this.verifyPersonal(host)).instance;
    } catch (error) {
      this.log({ level: 'warn', event: 'runtime.supervisor-unavailable', host, instanceClass: 'personal', error: String(error) });
      return;
    }
    if (observed === pin.instance) return;
    this.personalPins.delete(host);
    const affected = this.onHost(host);
    this.log({ level: affected.length > 0 ? 'alert' : 'warn', event: 'runtime.personal-host-restarted', host, instances: affected.length });
    await this.personalStore!.unpin(host, pin.tenantId, pin.instance).catch((e: unknown) => this.log({ level: 'alert', event: 'runtime.personal-unpin-failed', host, error: String(e) }));
    for (const l of affected) {
      this.live.delete(l.record.id);
      l.unsubscribe();
      await l.driver.shutdown().catch(() => undefined);
      await this.notifyFailure(l.record.tenantId, l.record.id);
    }
  }

  private async sweepPersonalHost(host: string): Promise<boolean> {
    let ids: { instanceId: string; dataRetained: boolean }[];
    try {
      ids = await this.personalHosts!.list(host);
    } catch (error) {
      return (this.log({ level: 'alert', event: 'instance.host-unreachable', host, error: String(error) }), false);
    }
    // Running sandboxes this process does not drive are stopped with their data kept; retained data stays.
    for (const i of ids) if (!i.dataRetained && !this.live.has(i.instanceId) && !this.launching.has(i.instanceId)) await this.personalHosts!.remove(host, i.instanceId, true).catch((e: unknown) => this.removeFailed('', i.instanceId, host, e, 'personal'));
    return true;
  }

  /**
   * Idle loop (design 2, every 60 s): instances whose sessions have no turn and that have been idle for the tenant's
   * time are stopped with their data kept; a pending composition restarts as soon as no turn runs (design 2.1).
   * Re-checked against the database right before acting.
   */
  async stopIdlePersonal(audit?: (tenantId: string, instanceId: string, event: 'instance.idle-stopped' | 'instance.restarted') => Promise<void>): Promise<number> {
    let n = 0;
    for (const l of Array.from(this.live.values())) {
      // Spec 043 AC2: authoring instances are reclaimed (and restarted with a pending composition) like personal ones.
      if (!personalLike(l.record.instanceClass) || l.record.status !== 'ready' || l.recovering !== undefined) continue;
      const state = await this.personalStore!.idleState(l.record.tenantId, l.record.id).catch(() => undefined);
      if (state === undefined || state.anyTurnActive) continue;
      if (l.personal?.pending !== undefined) {
        await this.restartPersonal(l.record.tenantId, l.record.id, 'composition').catch((e: unknown) => this.log({ level: 'warn', event: 'instance.restart-failed', tenantId: l.record.tenantId, instanceId: l.record.id, error: String(e) }));
        continue;
      }
      if (!isIdle(state, state.idleMinutes, this.clock.now())) continue;
      try {
        await audit?.(l.record.tenantId, l.record.id, 'instance.idle-stopped');
      } catch (error) {
        // Design "审计": a failed idle-stop audit keeps the instance running and alerts.
        this.log({ level: 'alert', event: 'instance.idle-stop-audit-failed', tenantId: l.record.tenantId, instanceId: l.record.id, error: String(error) });
        continue;
      }
      await this.stop(l, 'stopped', true);
      await this.notifyFailure(l.record.tenantId, l.record.id);
      n++;
    }
    return n;
  }

  /** Admin stop (AC11): the sandbox stops, data kept; sessions on it are interrupted by the failure listeners. */
  async stopPersonal(tenantId: string, instanceId: string): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass)) throw new DomainError('not-found', '实例不存在');
    await this.stop(l, 'stopped', true);
    await this.notifyFailure(tenantId, instanceId);
  }

  /**
   * Restart with the current (or pending) composition, data kept (design 2.1, AC11). The host re-runs every `create`
   * check (N4). Sessions are resumed by the recovery listeners (ADR-0017).
   */
  async restartPersonal(tenantId: string, instanceId: string, _by: 'composition' | 'admin' | 'member'): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass) || l.personal === undefined) throw new DomainError('not-found', '实例不存在');
    if (l.recovering !== undefined) return;
    const pending = l.personal.pending;
    if (pending !== undefined && pending.kernelVersion !== l.record.kernelVersion) {
      // Kernel review: another kernel version is never restarted in place. The instance stops with its kernel home
      // dropped (conservative); the next session places the key again on a host of the new version (startPersonal).
      this.log({ event: 'instance.version-replaced', tenantId, instanceId, from: l.record.kernelVersion, to: pending.kernelVersion });
      await this.stop(l, 'stopped', false);
      await this.notifyFailure(tenantId, instanceId);
      return;
    }
    let spec = pending?.spec ?? l.personal.spec;
    const acquire = pending?.acquire ?? l.personal.acquire;
    // Spec 040 design 3.4 invariant: any restart carrying a (possibly unchanged) personal composition goes through the
    // whole pipeline with the instance stopped; crash recovery alone restarts the mounted generation.
    const viaPipeline = acquire !== undefined && this.needsPipeline(acquire) && this.preparation !== undefined;
    l.generation++;
    l.unsubscribe();
    l.unsubscribe = () => undefined;
    const phase = (async () => {
      l.record.status = 'starting';
      await this.store.setStatus(tenantId, instanceId, 'starting').catch(() => undefined);
      await this.notifyRecovery('recovering', l);
      await l.driver.shutdown().catch(() => undefined);
      try {
        let channel: StdioChannel;
        if (viaPipeline) {
          await this.personalHosts!.remove(l.record.host, instanceId, true);
          const plan = pending?.plan ?? l.plan;
          const prepared = await this.preparePersonal(acquire!, instanceId, l.record.host, spec.quotaMiB, plan, spec.profileFiles, l.adapter, pending?.hash ?? l.record.compositionHash!);
          if (prepared.profile !== undefined) spec = { ...spec, profile: prepared.profile };
          channel = await this.withTimeout(this.personalHosts!.launch(l.record.host, spec), this.personalOpts.personalStartTimeoutMs, 'personal start timeout');
          this.preparation?.clearPhase(instanceId);
          if (spec.profile !== undefined) {
            this.mounted.set(instanceId, spec.profile.generation);
            void this.personalHosts!.dropGenerations?.(l.record.host, instanceId, spec.profile.generation).catch(() => undefined);
          }
        } else {
          if (!(await this.admitMounted(l))) throw new Error('mounted generation not admissible (spec 041 AC16)');
          channel = await this.bounded(this.personalHosts!.restart(l.record.host, instanceId, spec));
        }
        const profile = pending?.profile ?? l.profile;
        const driver = await this.bounded(l.adapter.connect(channel, profile));
        this.attach(l, driver, channel);
        l.profile = profile;
        if (pending !== undefined) l.plan = pending.plan;
        l.personal = { spec, ...(acquire !== undefined ? { acquire } : {}) };
        if (pending !== undefined) {
          l.record.compositionHash = pending.hash;
          l.record.domainOnly = pending.domainOnly;
          await this.personalStore!.setComposition(tenantId, instanceId, pending.hash, pending.domainOnly, pending.executableContent);
        }
        l.record.pendingComposition = false;
        l.readySince = this.clock.now().getTime();
        l.record.status = 'ready';
        await this.store.setStatus(tenantId, instanceId, 'ready').catch(() => undefined);
        return true;
      } catch (error) {
        this.log({ level: 'alert', event: 'instance.restart-failed', tenantId, instanceId, instanceClass: 'personal', error: String(error) });
        return false;
      }
    })();
    l.recovering = phase;
    const ok = await phase;
    l.recovering = undefined;
    if (!ok) return this.giveUp(l, 'restart-failed');
    await this.notifyRecovery('recovered', l);
  }

  /**
   * Spec 040 AC8 / AC12: a workspace sandbox operation on a personal instance. `index-skills` runs next to the running
   * instance (read-only); `reset` stops it first (sessions interrupted, data kept) and runs on the stopped instance.
   */
  async personalWorkspace(tenantId: string, instanceId: string, hostId: string, op: 'index-skills' | 'reset', cwd?: string): Promise<Record<string, unknown>> {
    if (this.personalHosts?.workspaceOp === undefined) throw personalUnavailable();
    const l = this.live.get(instanceId);
    if (l !== undefined && (l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass))) throw new DomainError('not-found', '实例不存在');
    if (op === 'reset' && l !== undefined) {
      await this.stop(l, 'stopped', true);
      await this.notifyFailure(tenantId, instanceId);
    }
    try {
      return await this.personalHosts.workspaceOp(hostId, instanceId, op, cwd);
    } catch (error) {
      if (error instanceof PersonalHostError && error.code === 'conflict') throw new DomainError('rate-limited', '工作区操作繁忙，请稍后再试', { publicCode: 'workspace-ops-busy' });
      throw new DomainError('unavailable', '工作区操作失败，请稍后再试', { publicCode: 'workspace-op-failed', cause: error });
    }
  }

  /**
   * Spec 042 AC10: a workspace skill's SKILL.md through the host's `read-skill` (security review L7: the response shape is
   * checked strictly). Host busy → 429 `rate-limited`; any other failure → 503 `workspace-unavailable`.
   */
  async personalReadSkill(tenantId: string, instanceId: string, hostId: string, cwd: string, name: string, maxBytes: number): Promise<{ found: false } | { found: true; content: string; truncated: boolean }> {
    if (this.personalHosts?.readSkill === undefined) throw workspaceUnavailable();
    const l = this.live.get(instanceId);
    if (l !== undefined && (l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass))) throw new DomainError('not-found', '实例不存在');
    let raw: unknown;
    try {
      raw = await this.personalHosts.readSkill(hostId, instanceId, cwd, name);
    } catch (error) {
      if (error instanceof PersonalHostError && (error.reason === 'workspace-ops-busy' || error.code === 'conflict')) throw new DomainError('rate-limited', '工作区操作繁忙，请稍后再试', { publicCode: 'rate-limited', cause: error });
      throw workspaceUnavailable(error);
    }
    const r = raw as Record<string, unknown> | null;
    const keys = r === null || typeof r !== 'object' ? [] : Object.keys(r).toSorted();
    if (r === null || typeof r !== 'object' || typeof r.found !== 'boolean') throw workspaceUnavailable();
    if (!r.found) {
      if (keys.join(',') !== 'found' && keys.join(',') !== 'found,truncated') throw workspaceUnavailable();
      return { found: false };
    }
    if (keys.join(',') !== 'content,found,truncated' || typeof r.content !== 'string' || typeof r.truncated !== 'boolean' || Buffer.byteLength(r.content) > 65536) throw workspaceUnavailable();
    const cut = Buffer.byteLength(r.content) > maxBytes;
    return { found: true, content: cut ? Buffer.from(r.content).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '') : r.content, truncated: r.truncated || cut };
  }

  async personalWorkspaceExport(tenantId: string, instanceId: string, hostId: string): Promise<ReadableStream<Uint8Array>> {
    if (this.personalHosts?.workspaceExport === undefined) throw personalUnavailable();
    const l = this.live.get(instanceId);
    if (l !== undefined && (l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass))) throw new DomainError('not-found', '实例不存在');
    return this.personalHosts.workspaceExport(hostId, instanceId);
  }

  /** Spec 040 AC7: a pending composition would rebuild the instance's homes (instance interface `pendingRebuild`). */
  pendingAcquire(instanceId: string): PersonalAcquire | undefined {
    return this.live.get(instanceId)?.personal?.pending?.acquire;
  }

  /** When a live instance became ready (cache keys of per-instance results: a restart or rebuild starts afresh). */
  readySinceOf(instanceId: string): number | undefined {
    return this.live.get(instanceId)?.readySince;
  }

  /** Spec 040 AC15: the preset set of a live personal instance's running composition (empty when unknown). */
  personalPresetsOf(instanceId: string): readonly string[] {
    return this.live.get(instanceId)?.personal?.spec.presets ?? [];
  }

  /** Instruction files for a running personal instance (session recovery, design 3.4). */
  async pushPersonalInstructions(tenantId: string, instanceId: string, files: InstructionFile[]): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId || !personalLike(l.record.instanceClass)) throw personalUnavailable();
    if (files.length > 0) await this.personalHosts!.instructions(l.record.host, instanceId, files);
  }

  /** Whether personal instances are configured (interactive sessions use them; never a fallback, design 2). */
  personalEnabled(): boolean {
    return this.personalHosts !== undefined && this.personalStore !== undefined && this.personalHosts.hosts().length > 0;
  }

  /** Retention cleanup (REQ-SES-009): an instance without any session row left loses its data and its row. */
  async removePersonalData(tenantId: string, instanceId: string, hostId: string): Promise<void> {
    if (this.live.has(instanceId)) return;
    await this.personalHosts!.remove(hostId, instanceId, false);
  }

  /** R92: the tenant a nonprod host is pinned to and its supervisor-observed instance id (diagnostics, tests). */
  pinOf(host: string): { tenantId: string; instance: string } | undefined {
    const pin = this.pins.get(host);
    return pin === undefined ? undefined : { ...pin };
  }

  /**
   * Spec 042 AC7 (REQ-SES-010 第 5 条): before a member's "立即重启", the composition is recomputed from the current plugin
   * set (installs, disables, row disables) on top of the instance's last acquire, and becomes the pending composition when it
   * differs from the running one — so the restart applies changes made since the last session start.
   */
  async refreshPersonalComposition(tenantId: string, instanceId: string, update: (a: PersonalAcquire) => Promise<PersonalAcquire>): Promise<void> {
    const l = this.live.get(instanceId);
    if (l === undefined || l.record.tenantId !== tenantId || l.personal?.acquire === undefined) return;
    await this.withRouteLock(l.record.routeKey, async () => {
      const base = l.personal!.pending?.acquire ?? l.personal!.acquire!;
      const a = this.normalisedAcquire(await update(base));
      const hash = this.personalComposition(a);
      if (l.record.compositionHash?.equals(hash) === true) {
        // The current set equals the running composition (e.g. an install undone): a stale pending one must not apply.
        await this.clearPending(l);
        return;
      }
      l.record.pendingComposition = true;
      const { plan, ...parts } = await this.personalSpecParts(a, instanceId);
      l.personal!.pending = { spec: { ...l.personal!.spec, ...parts, kernelVersion: a.kernelVersion, presets: [...(a.presets ?? [])] }, plan, kernelVersion: a.kernelVersion, profile: this.personalProfile(a.profile), hash, domainOnly: a.domainOnly, executableContent: a.executableContent, acquire: a };
      await this.personalStore!.setPendingComposition(tenantId, instanceId, true);
    });
  }

  /** Spec 042 AC8: the running composition of a live personal instance (its adapter and the acquire it started with). */
  personalRunning(instanceId: string): { adapter: KernelAdapter; acquire: PersonalAcquire } | undefined {
    const l = this.live.get(instanceId);
    return l?.personal?.acquire === undefined ? undefined : { adapter: l.adapter, acquire: l.personal.acquire };
  }

  /** The class of a live instance's host (tool mounts and profiles are chosen per class). */
  instanceClassOf(instanceId: string): HostClass | undefined {
    const l = this.live.get(instanceId);
    return l === undefined ? undefined : classOfRecord(l.record);
  }

  private onHost(host: string): Live[] {
    return [...this.live.values()].filter((l) => l.record.host === host);
  }

  private async verifyBounded(supervisor: SupervisorClient): Promise<Awaited<ReturnType<SupervisorClient['verify']>>> {
    return this.withTimeout(supervisor.verify(), this.healthTimeoutMs, 'supervisor timeout');
  }

  /**
   * R92 (spec 038 design 8): a nonprod host serves one tenant at a time. Same tenant and the supervisor still sees the
   * pinned host instance → go on. Another tenant (or an unknown pin, e.g. after a server restart) while instances run →
   * 503 trial-unavailable. Host idle → `POST /host/recycle`, then pin only once the supervisor observes a new instance
   * id with nothing but the baseline processes. Anything unverifiable refuses (constitution 4).
   */
  private async ensurePinned(host: string, tenantId: string, unavailable: () => DomainError): Promise<void> {
    const supervisor = this.supervisors.get(host);
    if (supervisor === undefined) {
      this.log({ level: 'alert', event: 'runtime.nonprod-unsupervised', host, instanceClass: this.hostClassOfHost(host) });
      throw unavailable();
    }
    const pin = this.pins.get(host);
    if (pin !== undefined && pin.tenantId === tenantId) {
      let observed: string;
      try {
        observed = (await this.verifyBounded(supervisor)).runnerInstance;
      } catch (error) {
        this.log({ level: 'warn', event: 'runtime.supervisor-unavailable', host, instanceClass: this.hostClassOfHost(host), error: String(error) });
        throw unavailable();
      }
      if (observed === pin.instance) return;
      await this.hostRestarted(host, observed);
    } else if (this.onHost(host).length > 0) {
      throw unavailable();
    }
    await this.recycleAndPin(host, tenantId, supervisor, unavailable);
  }

  private async recycleAndPin(host: string, tenantId: string, supervisor: SupervisorClient, unavailable: () => DomainError): Promise<void> {
    if (this.launcher.recycle === undefined) throw unavailable();
    this.pins.delete(host);
    let before: string;
    try {
      before = (await this.verifyBounded(supervisor)).runnerInstance;
      await this.launcher.recycle(host);
    } catch (error) {
      this.log({ level: 'alert', event: 'runtime.nonprod-recycle-failed', host, instanceClass: this.hostClassOfHost(host), error: String(error) });
      throw unavailable();
    }
    const deadline = Date.now() + this.recycleTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(this.recyclePollMs);
      const v = await this.verifyBounded(supervisor).catch(() => undefined); // the host is restarting: keep asking
      if (v !== undefined && v.runnerInstance !== before && v.clean) {
        // The new process may not be listening yet: pin only once the host answers (the supervisor's clean verdict
        // already proved it runs nothing but the baseline).
        if ((await this.launcher.list(host).then(() => true, () => false)) === false) continue;
        this.pins.set(host, { tenantId, instance: v.runnerInstance });
        this.log({ event: 'runtime.nonprod-pinned', host, tenantId, instanceClass: 'nonprod' });
        return;
      }
    }
    this.log({ level: 'alert', event: 'runtime.nonprod-recycle-unobserved', host, instanceClass: this.hostClassOfHost(host) });
    throw unavailable();
  }

  /** The supervisor saw a new host instance under a pin: every instance on the host is treated as failed. */
  private async hostRestarted(host: string, observed: string): Promise<void> {
    this.pins.delete(host);
    const affected = this.onHost(host);
    this.log({ level: affected.length > 0 ? 'alert' : 'warn', event: 'runtime.nonprod-host-restarted', host, instanceClass: 'nonprod', instances: affected.length, observed });
    for (const l of affected) await this.fail(l, 'host-restarted');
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

  private async start(tenantId: string, kernelVersion: string, routeKey: string, requested: KernelProfile, restarts: number, instanceClass: 'production' | 'nonprod' | 'executor' = 'production'): Promise<Live> {
    const trial = instanceClass === 'nonprod';
    const executor = instanceClass === 'executor';
    const binding = this.kernels.resolve(kernelVersion, instanceClass);
    if (binding === undefined) {
      if (trial) throw trialUnavailable();
      if (executor) throw executorUnavailable();
      throw new DomainError('invalid', `内核版本 ${kernelVersion} 不可用`);
    }
    // REQ-KER-005: the two classes differ only in the model gateway address (kernel-np listener for nonprod).
    const profile: KernelProfile = binding.modelGatewayUrl === undefined ? requested : { ...requested, modelGateway: { ...requested.modelGateway, baseUrl: binding.modelGatewayUrl } };
    const id = instanceIdOf(tenantId, routeKey);
    const record: InstanceRecord = { id, tenantId, routeKey, kernelVersion, dialect: binding.adapter.descriptor.dialect, host: binding.host, status: 'starting', activeSessions: 0, restarts, trial, ...(executor ? { instanceClass: 'executor' as const, executorRouting: executorModelRouting(binding.adapter.capabilities) } : {}) };
    await this.store.insert(record);
    let plan: LaunchPlan;
    let channel: StdioChannel;
    let driver: KernelDriver;
    this.launching.add(id);
    try {
      // Only the platform sets instance secrets (ADR-0020): whatever an adapter put there is dropped.
      const { instanceSecrets: _ignored, ...adapterPlan } = binding.adapter.plan({ instanceId: id, profile }) as LaunchPlan;
      plan = withInstanceSecrets(adapterPlan, (await this.instanceSecrets?.(id, profile, tenantId)) ?? {});
      const launchPlan = plan;
      // RUNTIME_LAUNCH_TIMEOUT_MS bounds launch + connect: a hung host must not hold the route (and the session) forever.
      // A channel that arrives after the deadline is closed; the host-side instance is removed below.
      ({ channel, driver } = await this.withTimeout(
        (async () => {
          const ch = await this.launcher.launch(binding.host, launchPlan);
          try {
            return { channel: ch, driver: await binding.adapter.connect(ch, profile) };
          } catch (error) {
            await ch.kill().catch(() => undefined);
            throw error;
          }
        })(),
        this.launchTimeoutMs,
        'launch timeout',
        (late) => void late.driver.shutdown().catch(() => undefined).then(() => late.channel.kill().catch(() => undefined)),
      ));
    } catch (error) {
      this.launching.delete(id);
      await this.store.setStatus(tenantId, id, 'failed');
      await this.launcher.remove(binding.host, id).catch((e: unknown) => this.removeFailed(tenantId, id, binding.host, e, instanceClass));
      this.log({ event: 'instance.start-failed', tenantId, instanceId: id, instanceClass, error: String(error) });
      if (executor) throw executorUnavailable();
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
    this.log({ event: 'instance.ready', tenantId, instanceId: id, kernelVersion, instanceClass });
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
    // Spec 024 AC10: executor sessions never resume — a crashed executor-pool instance fails and its executors are interrupted.
    if (l.record.instanceClass === 'executor') return false;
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
    this.log({ event: 'instance.crashed', tenantId: l.record.tenantId, instanceId: l.record.id, instanceClass: classOfRecord(l.record), reason, crashStreak: l.crashStreak });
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
        // Spec 041 AC16: crash recovery restarts the mounted generation only while every archive in it is still visible and
        // not revoked; otherwise recovery gives up (the next start goes through the pipeline and rebuilds).
        if (l.personal !== undefined && !(await this.admitMounted(l))) {
          this.log({ level: 'warn', event: 'instance.recovery-not-admissible', tenantId, instanceId: id });
          return false;
        }
        const channel = await this.bounded(l.personal !== undefined ? this.personalHosts!.restart(host, id, undefined) : this.launcher.relaunch(host, id, l.plan));
        const driver = await this.bounded(l.adapter.connect(channel, l.profile));
        if (this.stopped || !this.live.has(id)) {
          // Shut down meanwhile: do not resurrect it (no ready status, no session resume).
          await driver.shutdown().catch(() => undefined);
          await this.removeOnHost(host, id).catch((e: unknown) => this.removeFailed(tenantId, id, host, e, classOfRecord(l.record)));
          return false;
        }
        this.attach(l, driver, channel);
        l.healthFailures = 0;
        l.readySince = this.clock.now().getTime();
        l.record.status = l.drainRequested ? 'draining' : 'ready';
        await this.store.setStatus(tenantId, id, l.record.status).catch(() => undefined);
        this.log({ event: 'instance.recovered', tenantId, instanceId: id, instanceClass: classOfRecord(l.record), attempt: attempt + 1, ms: l.readySince - started });
        return true;
      } catch (error) {
        this.log({ event: 'instance.relaunch-failed', tenantId, instanceId: id, instanceClass: classOfRecord(l.record), attempt: attempt + 1, error: String(error) });
      }
    }
    return false;
  }

  /** Spec 041 AC16: the start-time check of the mounted generation (personal instances with a prepared profile). */
  private async admitMounted(l: Live): Promise<boolean> {
    const generation = l.personal?.spec.profile?.generation ?? this.mounted.get(l.record.id);
    if (generation === undefined || this.preparation === undefined) return true;
    return this.preparation.admit(l.record.tenantId, l.record.id, generation);
  }

  private bounded<T>(work: Promise<T>): Promise<T> {
    return this.withTimeout(work, this.relaunchTimeoutMs, 'relaunch timeout');
  }

  /** Rejects after `ms`; a result that arrives later is handed to `onLate` (to be closed), never used. */
  private async withTimeout<T>(work: Promise<T>, ms: number, message: string, onLate?: (late: T) => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(message));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (timedOut) void work.then((late) => onLate?.(late), () => undefined);
    }
  }

  private async giveUp(l: Live, reason: string): Promise<void> {
    if (!this.live.has(l.record.id)) return; // shutdown already stopped it
    this.log({ level: 'alert', event: 'instance.recover-gave-up', tenantId: l.record.tenantId, instanceId: l.record.id, instanceClass: classOfRecord(l.record), reason });
    // ADR-0043: a given-up trial instance is never restarted on its route (giving up never restarts the route); the
    // route cools down (NONPROD_CRASH_COOLDOWN_MINUTES).
    if (l.record.trial === true) this.cooldowns.set(l.record.routeKey, this.clock.now().getTime() + this.trialCooldownMs);
    await this.stop(l, 'failed');
    await this.notifyFailure(l.record.tenantId, l.record.id);
  }

  private async stop(l: Live, status: 'stopped' | 'failed', keepData = false): Promise<void> {
    this.live.delete(l.record.id);
    l.unsubscribe();
    l.record.status = status;
    await this.store.setStatus(l.record.tenantId, l.record.id, status).catch(() => undefined);
    await l.driver.shutdown().catch(() => undefined);
    if (personalLike(l.record.instanceClass)) {
      // Personal instances keep their data on idle stops (design 2); a failed instance's data is not kept.
      const keep = keepData && status === 'stopped';
      let removed = true;
      await this.personalHosts!.remove(l.record.host, l.record.id, keep).catch((e: unknown) => {
        removed = false;
        this.removeFailed(l.record.tenantId, l.record.id, l.record.host, e, 'personal');
      });
      await this.personalStore!.markStopped(l.record.tenantId, l.record.id, keep && removed).catch((e: unknown) => this.log({ level: 'alert', event: 'instance.personal-mark-failed', tenantId: l.record.tenantId, instanceId: l.record.id, error: String(e) }));
      return;
    }
    await this.launcher.remove(l.record.host, l.record.id).catch((e: unknown) => this.removeFailed(l.record.tenantId, l.record.id, l.record.host, e, classOfRecord(l.record)));
  }

  /** Marks the instance failed, interrupts its sessions, and restarts the route with backoff. */
  private async fail(l: Live, reason: string): Promise<void> {
    if (!this.live.has(l.record.id) || l.record.status === 'failed') return;
    const hadSessions = l.record.activeSessions > 0 || l.record.status === 'ready';
    this.log({ event: 'instance.failed', tenantId: l.record.tenantId, instanceId: l.record.id, instanceClass: classOfRecord(l.record), reason });
    await this.stop(l, 'failed');
    await this.notifyFailure(l.record.tenantId, l.record.id);
    // ADR-0043: a failed trial instance is not restarted; its route cools down.
    if (l.record.trial === true) this.cooldowns.set(l.record.routeKey, this.clock.now().getTime() + this.trialCooldownMs);
    // Personal instances start on demand (the next session cold-starts the key); they are never restarted here.
    // Spec 024: executor-pool instances start on demand (executors never resume, AC10).
    else if (hadSessions && !this.stopped && !personalLike(l.record.instanceClass) && l.record.instanceClass !== 'executor') void this.restartRoute(l, 0);
  }

  private async restartRoute(l: Live, attempt: number): Promise<void> {
    if (attempt >= this.backoffMs.length || this.stopped) {
      this.log({ event: 'instance.restart-gave-up', tenantId: l.record.tenantId, routeKey: l.record.routeKey, instanceClass: classOfRecord(l.record), level: 'alert' });
      return;
    }
    await new Promise((r) => setTimeout(r, this.backoffMs[attempt]).unref());
    try {
      await this.withRouteLock(l.record.routeKey, () => this.start(l.record.tenantId, l.record.kernelVersion, l.record.routeKey, l.profile, attempt + 1));
    } catch {
      await this.restartRoute(l, attempt + 1);
    }
  }

  /**
   * One health round: hung kernels (healthFailuresBeforeKill consecutive failures) are killed. Each host has its own
   * single-flight lane (pending removals and sweeps of that host, the nonprod supervisor check, idle trial stops, then
   * the health checks of its instances): a hung host — typically the nonprod one — only stalls its own lane, never the
   * production health checks (NFR-AVL-001). Lanes still running from an earlier round are skipped, not awaited.
   */
  async checkHealth(): Promise<void> {
    const hosts = new Set<string>([
      ...[...this.live.values()].map((l) => l.record.host),
      ...[...this.pendingRemovals.values()].map((p) => p.host),
      ...this.pendingSweeps,
      ...this.pins.keys(),
      ...this.personalPins.keys(),
    ]);
    await Promise.all([...hosts].map((host) => this.hostLane(host)));
  }

  private async hostLane(host: string): Promise<void> {
    if (this.checkingHosts.has(host)) return;
    this.checkingHosts.add(host);
    try {
      await this.retryPending(host);
      await this.checkPin(host);
      await this.checkPersonalPin(host);
      await this.stopIdleTrials(host);
      await this.checkInstances(host);
    } catch (error) {
      this.log({ level: 'alert', event: 'runtime.health-lane-failed', host, error: String(error) });
    } finally {
      this.checkingHosts.delete(host);
    }
  }

  /** R92: under a pin, the supervisor must still observe the same host instance; otherwise every instance failed. */
  private async checkPin(host: string): Promise<void> {
    const pin = this.pins.get(host);
    const supervisor = this.supervisors.get(host);
    if (pin === undefined || supervisor === undefined) return;
    let observed: string;
    try {
      observed = (await this.verifyBounded(supervisor)).runnerInstance;
    } catch (error) {
      this.log({ level: 'warn', event: 'runtime.supervisor-unavailable', host, instanceClass: 'nonprod', error: String(error) });
      return;
    }
    if (observed !== pin.instance) await this.hostRestarted(host, observed);
  }

  private async checkInstances(host: string): Promise<void> {
    await Promise.all(
      this.onHost(host).map(async (l) => {
        const binding = this.kernels.resolve(l.record.kernelVersion, classOfRecord(l.record));
        if (l.record.status !== 'ready' || !binding?.adapter.capabilities.healthCheck || l.driver.healthCheck === undefined) return;
        try {
          // The pool enforces the timeout itself: a hung driver must not hang the health check.
          await this.withTimeout(l.driver.healthCheck(this.healthTimeoutMs), this.healthTimeoutMs, 'health check timeout');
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
        }
      }),
    );
  }

  /** ADR-0043: trial instances idle for trialIdleMs are stopped; removal deletes the instance directory, state included. */
  async stopIdleTrials(host?: string): Promise<number> {
    const now = this.clock.now().getTime();
    let stopped = 0;
    for (const l of Array.from(this.live.values())) {
      if (host !== undefined && l.record.host !== host) continue;
      const executor = l.record.instanceClass === 'executor';
      if ((l.record.trial !== true && !executor) || l.record.activeSessions > 0 || l.recovering !== undefined || l.record.status !== 'ready' || now - l.idleSince < (executor ? this.executorIdleMs : this.trialIdleMs)) continue;
      this.log({ event: executor ? 'instance.executor-idle-stopped' : 'instance.trial-idle-stopped', tenantId: l.record.tenantId, instanceId: l.record.id, instanceClass: executor ? 'executor' : 'nonprod' });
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
      // Personal and authoring instances are keyed by member (never a space route key): a space change reaches them as a
      // pending composition applied when idle (design 2.1); draining them would keep stale ones serving new sessions.
      const memberKeyed = l.record.instanceClass === 'personal' || l.record.instanceClass === 'authoring';
      if (l.record.tenantId === tenantId && l.record.status === 'ready' && l.record.trial !== true && l.record.instanceClass !== 'executor' && !memberKeyed && !liveRouteKeys.has(l.record.routeKey)) await this.drain(tenantId, l.record.id);
    }
  }

  /**
   * After a server restart the in-process drivers and attach tokens are gone: every instance the database still
   * considers live is an orphan. Remove it and report it failed so its sessions are interrupted.
   */
  async reconcileOnStartup(): Promise<number> {
    const orphans = (await this.store.liveAcrossTenants()).filter((o) => !this.isPersonalHost(o.host));
    // Personal instances: the sandbox is stopped with its data kept (a later session cold-starts the key and resumes),
    // sessions on it are interrupted like any other orphan.
    for (const o of this.personalStore === undefined ? [] : await this.personalStore.liveAcrossTenants()) {
      await this.personalHosts!.remove(o.hostId, o.id, true).catch((e: unknown) => this.removeFailed(o.tenantId, o.id, o.hostId, e, 'personal'));
      await this.personalStore!.markStopped(o.tenantId, o.id, true).catch(() => undefined);
      await this.notifyFailure(o.tenantId, o.id);
    }
    for (const o of orphans) {
      await this.launcher.remove(o.host, o.id).catch((e: unknown) => this.removeFailed(o.tenantId, o.id, o.host, e));
      await this.store.setStatus(o.tenantId, o.id, 'failed');
      await this.notifyFailure(o.tenantId, o.id);
    }
    // No instance survives a server restart (single server, spec 009 AC6): remove whatever the hosts still run,
    // including instances whose earlier removal failed. Unreachable hosts are swept on later health rounds.
    // Both classes; the nonprod pins are unknown after a restart, so its next tenant first recycles the host (R92).
    const hosts = new Set(this.kernels.hosts().map((h) => h.host).filter((h) => !this.isPersonalHost(h)));
    await Promise.all([...hosts].map(async (host) => {
      if (!(await this.sweepHost(host))) this.pendingSweeps.add(host);
    }));
    return orphans.length;
  }

  list(tenantId: string): Promise<InstanceRecord[]> {
    return this.store.list(tenantId);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    for (const l of Array.from(this.live.values())) await this.stop(l, 'stopped'); // copy: stop() mutates the map
    await Promise.all([...new Set([...this.pendingRemovals.values()].map((p) => p.host))].map((host) => this.retryPending(host)));
  }

  /** For tests and diagnostics. */
  now(): Date {
    return this.clock.now();
  }
}
