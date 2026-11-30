// Session proxy (spec 003 AC4–AC7): ownership, per-session queue, credentials, kernel event persistence.
import type { CompositionPolicy, HarnessEvent, InstallTarget, KernelAdapter, KernelDriver, KernelPermissionRequest, KernelProfile, PluginRowConfig, PromptImage, ToolMount } from '@guling/kernel-port';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { authorize, holdsPresetAuthor, type Principal } from './authz.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialService } from './credentials.ts';
import { DomainError } from './errors.ts';
import { checkImages, imageRef, type CheckedImage, type ImageInput, type SessionImageStore } from './session-images.ts';
import type { TenantHmac } from './envelope/ports.ts';
import { EVENT_PAYLOAD_LIMIT } from './envelope/columns.ts';
import { assertPresetSupported } from './presets/capabilities.ts';
import type { PresetRoutes, PresetSessionPlan, PresetSessionResolver } from './presets/types.ts';
import type { KernelRegistry, PersonalAcquire, RuntimePool } from './runtime-pool.ts';
import type { PluginDraftBinding, PluginSessionResolver } from './plugins/types.ts';
import type { TenancyService } from './tenancy.ts';
import { sensitiveFindings, type WorkspaceService } from './workspace.ts';
import { turnFailureMessage } from './turn-failure.ts';
import type { HostInstructionFs } from './host-instruction-fs.ts';
import { AUTHORING_WORKSPACE_SEGMENT, type ExecutableContentSource, type InstructionFile } from './personal-instances.ts';
import type { EffectivePluginSetSource, PluginArchiveRef } from './dsh-plugins/effective-set.ts';
import { assertPluginsSupported, compositionPolicyFor } from './dsh-plugins/preparation.ts';
import { memberDisabledRows } from './market/effective.ts';
import { dataDisabledRowsOf, dataMountsOf, mountUrlOf, type CompositionArchive, type DataMount, type MountDeclaration } from './data-plugins/mounts.ts';
import { toolSource, type ToolSource } from './workbench/tool-source.ts';
import { pluginConfigsFor, type PluginSettingsRecord } from './plugin-settings.ts';

/** Spec 039 design 9: interactive sessions on personal instances. */
/** Spec 021 T024 (A5): domain separation of the skill-read audit's name HMAC. */
export const AUDIT_NAME_MAC_DOMAIN = 'audit-name:';

export interface PersonalSessionConfig {
  /** A WorkspaceService over a fresh HostInstructionFs rooted at /data/ws (collects the instruction files). */
  workspace(): { workspace: WorkspaceService; fs: HostInstructionFs };
  executable: ExecutableContentSource;
  /** `GET /internal/v1/spaces/{id}/data-profile` (asked only with executable content); any failure counts as involved. */
  involvesPatientData?(tenantId: string, spaceId: string): Promise<boolean>;
  /** `begin` may return the turn id it wrote; `origin` (spec 024 AC23) marks a turn opened by an executor's result. */
  turns: { begin(tenantId: string, sessionId: string, origin?: 'human' | 'executor'): Promise<string | void>; end(tenantId: string, sessionId: string, instanceId: string): Promise<void>; seen?(tenantId: string, sessionId: string): Promise<void> };
  /** Spec 040: the effective plugin set (production default: none), the space's "本地工具" switch, the permission service. */
  plugins?: EffectivePluginSetSource;
  localTools?(tenantId: string, spaceId: string): Promise<boolean>;
  /**
   * Spec 055: the member's built-in row disables in effect for the space (their own and their default mode's; member-
   * toggleable rows the policy keeps on only). Joined into `memberDisabledRows`; a read failure throws (no start).
   */
  builtinRows?(tenantId: string, memberId: string, spaceId: string, adapter: KernelAdapter, policy: CompositionPolicy): Promise<string[]>;
  /**
   * Spec 051 revision 2026-11-29: the member's saved plugin settings (rows of these packages). A read failure throws (no
   * start with settings silently dropped).
   */
  pluginSettings?(tenantId: string, memberId: string, packageNames: readonly string[]): Promise<PluginSettingsRecord[]>;
  /** `KernelPermissionService` (kernel-permissions.ts), structurally: no import cycle through approvals. */
  kernelPermissions?: {
    handle(target: { tenantId: string; sessionId: string; spaceId: string; memberId: string; instanceClass: 'personal' | 'authoring'; turnDeadline?: Date; workspaceRoot?: string }, request: KernelPermissionRequest, tools: KernelPermissionTools, signal: AbortSignal): Promise<'allow-once' | 'reject'>;
  };
  /** Spec 043: authoring instances (absent: 503 `authoring-unavailable`). */
  authoring?: AuthoringSessionConfig;
  /** server refreshes turn_seen_at this often during a turn (60 s; tests shorten it). */
  turnSeenIntervalMs?: number;
  /** 30 minutes (design 9). */
  turnTimeoutMs?: number;
  /** Delay between attempts to clear a turn marker (tests shorten it). */
  turnRetryMs?: number;
  /** The sandbox's loopback forwarder to the data plane: `http://127.0.0.1:18081/mcp`. */
  toolBusUrl: string;
  /** Spec 042 AC10: archives of an instance's current generation (its last successful preparation), undefined: none. */
  currentArchives?(tenantId: string, instanceId: string): Promise<{ sha256: string; name: string }[] | undefined>;
  /**
   * Spec 021 T024 (A5): the tenant HMAC for the `workspace.skill-read` audit's `nameMac` (absent or unavailable: the read
   * is refused — never a keyless digest).
   */
  hmac?: TenantHmac;
  /** Spec 042 AC10: `market_skill_body` (visibility, opening, block, state and revocation checked in the database). */
  skillBody?(tenantId: string, sha256: string, name: string): Promise<string | null>;
  /**
   * Spec 044 AC10: the session data mounts. `record` writes `session_data_mounts` (immutable; a resume reuses them);
   * `recorded` reads them back; `publish` hands the instance's exact mount path list to its host's relay (security L6).
   * Absent: no data mounts at all.
   */
  dataMounts?: {
    record(tenantId: string, sessionId: string, mounts: readonly DataMount[], kernelVersion: string): Promise<void>;
    recorded(tenantId: string, sessionId: string): Promise<DataMount[]>;
    publish(tenantId: string, instanceId: string, paths: readonly string[]): Promise<void>;
    /** Every recorded mount path of the instance's live sessions (the full list for `publish`). */
    instancePaths(tenantId: string, instanceId: string): Promise<string[]>;
    conflicts?(tenantId: string, instanceId: string, conflicts: { installId: string; reason: string; servers: string[] }[]): Promise<void>;
  };
}

/** Spec 043: the authoring composition sources (AuthoringPluginSet and the database facts of the draft exemption). */
export interface AuthoringSessionConfig {
  plugins: { resolve(tenantId: string, memberId: string, spaceId: string, purpose: Purpose, instanceId: string | undefined, kernelVersion?: string): Promise<{ set: PluginArchiveRef[] }>; rowDisables(tenantId: string, memberId: string): Promise<{ id: string; packageName: string; rowId: string }[]> };
  facts(tenantId: string, memberId: string): (shas: string[]) => Promise<{ market: ReadonlySet<string>; security: ReadonlySet<string> }>;
  /** The space's default purpose (members do not choose one for an authoring session). */
  defaultPurpose(tenantId: string, spaceId: string): Promise<Purpose>;
}
type KernelPermissionTools = { pluginManager: readonly string[]; parseInstallTarget?(input: unknown): InstallTarget };

/** Spec 043: authoring instances (non-production personal hosts) behave as personal ones for mounts, turns and restarts. */
const personalHostClass = (c: string | undefined): boolean => c === 'personal' || c === 'personal-nonprod';

/** Spec 042 AC10: skill names as listed (the only form a skill name is accepted in). */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
export const SKILL_CONTENT_MAX_BYTES = 65536;
const skillNotFound = () => new DomainError('not-found', 'skill 不存在或没有记录内容', { publicCode: 'skill-not-found' });

export type Purpose = 'clinical' | 'qc_audit' | 'research';
export type SessionStatus = 'starting' | 'active' | 'interrupted' | 'closed';

/** Spec 042 (kernel review L5): the name of Guling's own tool mount; tool sources recognise it by the same constant. */
export const GULING_MOUNT = 'guling';

export interface SessionRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  memberId: string;
  instanceId: string;
  kernelSessionId: string | null;
  purpose: Purpose;
  preset: string | null;
  status: SessionStatus;
  title: string | null;
  createdAt: Date;
  expiresAt: Date;
  /** Break-glass access in progress (spec 017 AC15); filled by stores that know it. */
  breakGlass?: { id: string; expiresAt: Date } | null;
  /** The session ever used break-glass access. */
  breakGlassUsed?: boolean;
  /**
   * Spec 042 T013 (security review M3), filled by stores that know it: the class of the session's instance (persisted
   * instance row) and whether a `session.domain-only` event was recorded. Neither depends on the instance being live.
   */
  instanceClass?: 'space' | 'trial' | 'personal' | 'executor' | 'authoring' | null;
  domainOnly?: boolean;
  /** Spec 043: `authoring` sessions run on the member's authoring instance only (immutable, database-guarded). */
  kind?: 'standard' | 'authoring';
  /** Spec 036 snapshot (immutable after insert): null for default sessions. */
  presetKind?: 'published' | 'draft' | null;
  presetRevisionId?: string | null;
  presetDraftId?: string | null;
  presetHash?: Buffer | null;
  presetTools?: string[] | null;
  presetRoutes?: PresetRoutes | null;
  /** Joined at read: the revision's title, or the author's draft title (sessions are readable by their owner only). */
  presetTitle?: string | null;
  /** Spec 054: the model the session was opened with (preset orchestrator, member default or space default). */
  model?: string | null;
  presetRevision?: number | null;
  /** Spec 038 snapshot (immutable after insert): the bound plugin drafts; non-null = plugin trial session. */
  pluginDrafts?: PluginDraftBinding[] | null;
  /** Spec 024: an executor's child session names its parent (immutable). Children are never addressable through this service. */
  parentSessionId?: string | null;
}

/** Why the platform closes a session on its own (closeSessions); the code reaches the audit row. */
export type SystemCloseReason = 'grant-ended' | 'preset-retired' | 'trial-author-lost' | 'draft-deleted' | 'plugin-retired' | 'l3-route-locked';
const SYSTEM_CLOSE_TEXT: Record<SystemCloseReason, string> = {
  'grant-ended': '临时授权已结束，会话已关闭',
  'preset-retired': '该 agent（preset）已被停用，本会话已结束',
  'trial-author-lost': '你已不是本空间的开发者或负责人，试跑会话已结束',
  'draft-deleted': '草稿已删除，试跑会话已结束',
  'plugin-retired': '插件已停用，试跑会话已结束',
  // Spec 024 security review M3: the session holds marked L3 values (an executor's mode-B result) and its route changed.
  'l3-route-locked': '模型路由已包含可能出域的模型，本会话含有执行者交回的高敏结果，已结束；请新建会话',
};

/** Break-glass hooks of session closing (spec 017 AC14), attached after construction (no construction cycle). */
export interface SessionBreakGlass {
  /** Inside the close transaction (ADR-0016 exception path): ends the open record; returns its id. */
  endForSession(tenantId: string, sessionId: string): Promise<{ id: string; reason: string } | undefined>;
  /** After commit, before the session's terminal event. */
  ended(tenantId: string, sessionId: string, ended: { id: string; reason: string }): Promise<void>;
}

export interface SessionStore {
  /** `expiresAt` overrides the default lifetime (trial sessions, ADR-0043 TRIAL_SESSION_TTL_HOURS). */
  insert(r: Omit<SessionRecord, 'createdAt' | 'expiresAt' | 'kernelSessionId' | 'status' | 'title'> & { expiresAt?: Date }): Promise<SessionRecord>;
  /** starting → active only; false when the session left starting meanwhile (e.g. interrupted). */
  activate(tenantId: string, id: string, kernelSessionId: string): Promise<boolean>;
  /** Sets the status; with `from`, only when the current status is one of them. Returns whether a row changed. */
  setStatus(tenantId: string, id: string, status: SessionStatus, from?: SessionStatus[]): Promise<boolean>;
  setTitle(tenantId: string, id: string, title: string): Promise<void>;
  get(tenantId: string, id: string): Promise<SessionRecord | undefined>;
  listByMember(tenantId: string, memberId: string): Promise<SessionRecord[]>;
  activeOnInstance(tenantId: string, instanceId: string): Promise<SessionRecord[]>;
}

/**
 * Cross-tenant list of starting or active sessions that must close (expired; member, space or tenant no longer active;
 * or the member can no longer enter the space: no membership and no valid grant, spec 017).
 */
export interface SessionSweepSource {
  toClose(limit: number): Promise<{ tenantId: string; id: string; reason: 'expired' | 'access-ended' }[]>;
}

export interface StoredEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  at: string;
}

export interface EventStore {
  append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent>;
  after(tenantId: string, sessionId: string, seq: number, limit: number): Promise<StoredEvent[]>;
}

/** 64 KiB of the serialised payload is kept when a payload exceeds 1 MiB (spec 020 L9). */
const TRUNCATED_PREFIX_BYTES = 65_536;

/**
 * Payloads over 1 MiB (UTF-8 bytes of JSON.stringify) are stored as `{ truncated, bytes, prefix }`, the prefix cut at a
 * code point boundary (spec 020 L9, EVENT_PAYLOAD_LIMIT).
 */
export function boundedPayload(payload: Record<string, unknown>): { payload: Record<string, unknown>; truncatedFrom?: number } {
  const json = JSON.stringify(payload);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= EVENT_PAYLOAD_LIMIT) return { payload };
  let prefix = Buffer.from(json, 'utf8').subarray(0, TRUNCATED_PREFIX_BYTES).toString('utf8');
  if (prefix.endsWith('\uFFFD')) prefix = prefix.slice(0, -1);
  return { payload: { truncated: true, bytes, prefix }, truncatedFrom: bytes };
}

/** Persist-then-publish event log with in-process subscribers (single server replica, spec 003). */
export class EventLog {
  private readonly store: EventStore;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly subscribers = new Map<string, Set<(e: StoredEvent) => void>>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(store: EventStore, log: (e: Record<string, unknown>) => void = () => undefined) {
    this.store = store;
    this.log = log;
  }

  /** Appends serially per session so sequence numbers stay gap-free and ordered. */
  append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const bounded = boundedPayload(payload);
        if (bounded.truncatedFrom !== undefined) {
          // Session, type and size only — never content.
          this.log({ level: type.startsWith('tool.') ? 'alert' : 'warn', event: 'session.event-truncated', sessionId, type, bytes: bounded.truncatedFrom });
        }
        const event = await this.store.append(tenantId, sessionId, type, bounded.payload);
        for (const fn of this.subscribers.get(sessionId) ?? []) fn(event);
        return event;
      });
    this.chains.set(sessionId, next);
    return next;
  }

  /** An event for the live subscribers only, never stored (spec 020 M6: the error after an event could not be stored). */
  publishTransient(sessionId: string, event: StoredEvent): void {
    for (const fn of this.subscribers.get(sessionId) ?? []) fn(event);
  }

  subscribe(sessionId: string, fn: (e: StoredEvent) => void): () => void {
    const set = this.subscribers.get(sessionId) ?? new Set();
    set.add(fn);
    this.subscribers.set(sessionId, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.subscribers.delete(sessionId);
    };
  }

  /** Drops per-session bookkeeping once the session is finished (subscribers stay until they disconnect). */
  forget(sessionId: string): void {
    const tail = this.chains.get(sessionId);
    // A failed last append is already handled by its caller; this derived promise must not reject unhandled.
    void tail
      ?.finally(() => {
        if (this.chains.get(sessionId) === tail) this.chains.delete(sessionId);
      })
      .catch(() => undefined);
  }

  after(tenantId: string, sessionId: string, seq: number, limit = 500): Promise<StoredEvent[]> {
    return this.store.after(tenantId, sessionId, seq, limit);
  }
}

export interface SessionConfig {
  /**
   * Builds the kernel profile for a space (model gateway, models…): the space routes ∪ the routes of the space's active
   * presets, plus `extraRoutes` (a trial draft's routes, spec 036 4.4).
   */
  /**
   * `memberId` (spec 054, 2026-11-27): the member's own provider models are added — only for that member's personal
   * instance (never a shared or trial instance).
   */
  profileFor(tenantId: string, spaceId: string, extraRoutes?: readonly string[], memberId?: string): Promise<KernelProfile>;
  /** Space kernel version (defaults to the support matrix production version). */
  kernelVersionFor(tenantId: string, spaceId: string): Promise<string>;
  /** The data plane's tool bus endpoint mounted into every session (spec 010); none in core unit tests. */
  toolBusUrl?: string;
  /** Spec 038 design 8: the data plane's kernel-np listener, mounted for sessions on nonprod (trial) instances. */
  toolBusUrlNonprod?: string;
  credentialHeader: string;
  maxQueuedPrompts?: number;
  /** ADR-0043 TRIAL_SESSION_TTL_HOURS (default 24): lifetime of a draft trial session. */
  trialSessionTtlHours?: number;
  /**
   * Spec 039: interactive (non-trial) sessions run on personal instances. 'unavailable': none configured — 503
   * personal-unavailable, never a shared instance. Absent (test runner only): the shared space instances.
   */
  personal?: PersonalSessionConfig | 'unavailable';
  /**
   * Spec 024 security review M1: turn markers of sessions on shared instances (the same columns as personal ones), so
   * `auth_tool_context` returns the turn's source to the data plane. Absent (core unit tests): the source stays in memory.
   */
  sharedTurns?: { begin(tenantId: string, sessionId: string, origin?: 'human' | 'executor'): Promise<string | void>; end(tenantId: string, sessionId: string, instanceId: string): Promise<void> };
  /**
   * Prototype period (GULING_DEV_DOMAIN_ONLY_EGRESS=1, compose-dev only): the model gateway lets domain-only instances use
   * egress catalog models, so the "only domain models" label would be false — it is not shown (no `session.domain-only`
   * notice, `domainOnly: false` in the session view). The instance's composition and the gateway's audit are unchanged.
   */
  devDomainOnlyEgress?: boolean;
  /**
   * Spec 054: the member's own default model when `ids` (the session profile's models) holds it, else undefined. A new
   * session without a preset orchestrator uses it when the kernel takes a per-session model.
   */
  memberDefaultModel?(tenantId: string, memberId: string, ids: readonly string[]): Promise<string | undefined>;
  /** Spec 055: the published space preset the member chose as default (a new session naming no preset or draft uses it). */
  memberDefaultPreset?(tenantId: string, memberId: string, spaceId: string): Promise<string | undefined>;
}

const PURPOSES: Purpose[] = ['clinical', 'qc_audit', 'research'];
const mapKey = (instanceId: string, kernelSessionId: string) => `${instanceId}\u0000${kernelSessionId}`;
/** Titles come from the first message; one that looks like it names a person is replaced (spec 003 AC4). */
const titleFrom = (text: string) => (sensitiveFindings(text).length > 0 ? '新会话' : text.slice(0, 40));
const EARLY_TTL_MS = 30_000;
/** Longer than the worst in-place recovery (backoff 1+4+16 s plus 3 × 20 s attempts). */
export const RECOVERY_DEADLINE_MS = 120_000;
const PERMISSION_AUDIT_WINDOW_MS = 60_000;
/** Skill names and descriptions as the member sees them (spec 040 AC12): control, bidi and zero-width characters removed. */
// eslint-disable-next-line no-control-regex -- the control characters are what this removes
const cleanText = (t: unknown, max: number) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').slice(0, max);
const EARLY_MAX_EVENTS = 64;
const EARLY_MAX_SESSIONS = 256;

export class SessionService {
  private readonly pool: RuntimePool;
  private readonly kernels: KernelRegistry;
  private readonly tenancy: TenancyService;
  private readonly workspace: WorkspaceService;
  private readonly credentials: CredentialService;
  private readonly store: SessionStore;
  readonly events: EventLog;
  private readonly config: SessionConfig;
  private readonly clock: Clock;
  /**
   * (instance, kernel session id) → Guling session. Keyed by instance too: an instance may only ever address the
   * sessions it hosts, so a compromised instance cannot inject events into another instance's sessions.
   */
  private readonly byKernelSession = new Map<string, { tenantId: string; sessionId: string }>();
  private readonly queues = new Map<string, { tail: Promise<unknown>; depth: number }>();
  /** Events that arrive before openSession returns (the mapping is not known yet); bounded, short-lived. */
  private readonly early = new Map<string, { at: number; events: HarnessEvent[] }>();
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly sweepSource: SessionSweepSource | undefined;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private readonly permissionWindows = new Map<string, { since: number; suppressed: number }>();
  /** Spec 040 AC10: the end of each running personal turn (permission waits never outlive it). */
  private readonly turnDeadlines = new Map<string, Date>();
  private readonly endedListeners: ((tenantId: string, sessionId: string) => Promise<void> | void)[] = [];
  private readonly cancelListeners: ((tenantId: string, sessionId: string) => Promise<void> | void)[] = [];
  /** Spec 024 AC23: the running turn of each session (id and source); a personal turn's id is its turn marker. */
  private readonly currentTurns = new Map<string, { id: string; origin: 'human' | 'executor' }>();
  private breakGlass: SessionBreakGlass | undefined;
  private presets: PresetSessionResolver | undefined;
  private plugins: PluginSessionResolver | undefined;
  private listFilter: ((tenantId: string, memberId: string) => Promise<ReadonlySet<string>>) | undefined;
  /** Sessions being resumed after an in-place instance restart (spec 009); `done` resolves with the outcome. */
  private readonly recovering = new Map<string, { instanceId: string; done: Promise<boolean>; settle: (ok: boolean) => void }>();

  /** Spec 020 M6: before a session starts or a message reaches the kernel, the tenant's column keys must be usable. */
  private readonly cryptoGate: ((tenantId: string) => Promise<void>) | undefined;
  private readonly images: SessionImageStore | undefined;

  constructor(deps: {
    pool: RuntimePool;
    kernels: KernelRegistry;
    tenancy: TenancyService;
    workspace: WorkspaceService;
    credentials: CredentialService;
    store: SessionStore;
    events: EventLog;
    config: SessionConfig;
    clock?: Clock;
    log?: (event: Record<string, unknown>) => void;
    sweepSource?: SessionSweepSource;
    audit: AuditSink;
    tx?: Transactor;
    /** `keyring.prepare(tenant, 64)`: throws 503 crypto-unavailable when the column DEK cannot be used. */
    cryptoGate?: (tenantId: string) => Promise<void>;
    /** Spec 052: message images (encrypted, tenant RLS). Absent: messages with images are refused (503). */
    images?: SessionImageStore;
  }) {
    this.images = deps.images;
    this.cryptoGate = deps.cryptoGate;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.sweepSource = deps.sweepSource;
    this.log = deps.log ?? (() => undefined);
    this.pool = deps.pool;
    this.kernels = deps.kernels;
    this.tenancy = deps.tenancy;
    this.workspace = deps.workspace;
    this.credentials = deps.credentials;
    this.store = deps.store;
    this.events = deps.events;
    this.config = deps.config;
    this.clock = deps.clock ?? systemClock;
    this.pool.onKernelEvent((instanceId, event) => void this.onKernelEvent(instanceId, event));
    this.pool.onInstanceFailure((tenantId, instanceId) => this.interruptInstance(tenantId, instanceId));
    this.pool.onInstanceRecovery({
      recovering: (tenantId, instanceId) => this.onRecovering(tenantId, instanceId),
      recovered: (tenantId, instanceId, driver) => this.onRecovered(tenantId, instanceId, driver),
    });
  }

  /** Spec 017: closing a session ends its break-glass access in the same transaction. */
  attachBreakGlass(hooks: SessionBreakGlass): void {
    this.breakGlass = hooks;
  }

  /** Spec 036: preset resolution for new sessions and recovery (the preset service closes sessions through this one). */
  attachPresets(resolver: PresetSessionResolver): void {
    this.presets = resolver;
  }

  /** Spec 056 P1: session ids the member's list leaves out (evaluation sessions; attached after construction, no cycle). */
  attachListFilter(filter: (tenantId: string, memberId: string) => Promise<ReadonlySet<string>>): void {
    this.listFilter = filter;
  }

  /** Spec 038: plugin drafts for trial sessions (attached after construction, no cycle). */
  attachPlugins(resolver: PluginSessionResolver): void {
    this.plugins = resolver;
  }

  /** Whether the session is being resumed after an in-place instance restart. */
  isRecovering(sessionId: string): boolean {
    return this.recovering.has(sessionId);
  }

  /** Also true in the short window after a crash before the session is registered as recovering. */
  async recoveryPending(tenantId: string, sessionId: string): Promise<boolean> {
    if (this.recovering.has(sessionId)) return true;
    const s = await this.store.get(tenantId, sessionId).catch(() => undefined);
    return s !== undefined && s.status === 'active' && this.pool.isRecovering(s.instanceId);
  }

  /** Session-level: waits for its resume (true when resumed); outside a recovery, whether it can take messages. */
  async whenSessionRecovered(tenantId: string, sessionId: string, timeoutMs: number): Promise<boolean> {
    let entry = this.recovering.get(sessionId);
    if (entry === undefined) {
      const s = await this.store.get(tenantId, sessionId);
      if (s === undefined || s.status !== 'active') return false;
      // Crash window before registration: wait for the instance, then for the session's own resume.
      if (this.pool.isRecovering(s.instanceId)) await this.pool.whenRecovered(s.instanceId, timeoutMs);
      entry = this.recovering.get(sessionId);
      if (entry === undefined) return this.pool.driverOf(s.instanceId) !== undefined && (await this.store.get(tenantId, sessionId))?.status === 'active';
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([entry.done, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private settleRecovery(sessionId: string, ok: boolean): void {
    const entry = this.recovering.get(sessionId);
    if (entry === undefined) return;
    this.recovering.delete(sessionId);
    entry.settle(ok);
  }

  private async onRecovering(tenantId: string, instanceId: string): Promise<void> {
    for (const s of (await this.store.activeOnInstance(tenantId, instanceId)).filter((x) => (x.parentSessionId ?? null) === null)) {
      if (!this.recovering.has(s.id)) {
        let settle!: (ok: boolean) => void;
        const done = new Promise<boolean>((r) => (settle = r));
        this.recovering.set(s.id, { instanceId, done, settle });
        // Never "recovering" forever (spec 009 review M3): past the longest possible recovery, give up on it.
        setTimeout(() => {
          if (this.recovering.has(s.id)) void this.abandonRecovery(tenantId, s.id, 'deadline');
        }, RECOVERY_DEADLINE_MS).unref();
      }
      await this.events.append(tenantId, s.id, 'session.recovering', { reason: '内核实例异常，正在恢复会话' }).catch(() => undefined);
    }
  }

  /**
   * A recovery that cannot be completed: the session must not stay usable with its old credential. Revoke it
   * (the database gate then refuses the kernel) and interrupt it. Fail-closed: the lookup is metadata only (never the
   * full row, whose title decryption fails exactly when crypto is down), and the interrupt runs even when the lookup
   * fails — its `starting` / `active` guard makes it safe to repeat.
   */
  private async abandonRecovery(tenantId: string, sessionId: string, reason: string): Promise<void> {
    this.log({ level: 'alert', event: 'session.recovery-abandoned', tenantId, sessionId, reason });
    await this.credentials.revokeSession(tenantId, sessionId).catch((error: unknown) => {
      this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId, sessionId, error: String(error) });
    });
    const instanceId = this.recovering.get(sessionId)?.instanceId;
    if (instanceId !== undefined) {
      const found = (await this.store.activeOnInstance(tenantId, instanceId).catch(() => [])).find((x) => x.id === sessionId);
      await this.interruptSession(tenantId, instanceId, found ?? { id: sessionId, kernelSessionId: null }, this.pool.driverOf(instanceId) !== undefined);
    }
    this.settleRecovery(sessionId, false);
  }

  /** Resumes every active session of a restarted instance; one failure interrupts that session only. */
  private async onRecovered(tenantId: string, instanceId: string, driver: KernelDriver): Promise<void> {
    const cfg = this.config.personal;
    const live = typeof cfg === 'object' ? this.pool.personalLive(tenantId).find((r) => r.id === instanceId) : undefined;
    // The restarted instance's own class (an authoring instance keeps the authoring handler; the handler is attached once
    // per driver, so a wrong class here would reject every later permission request of the instance).
    if (typeof cfg === 'object' && live !== undefined) this.attachPermissionHandler(cfg, instanceId, driver, live.kernelVersion, live.instanceClass === 'authoring' ? 'authoring' : 'personal');
    try {
      await this.resumeAll(tenantId, instanceId, driver);
    } catch (error) {
      // The listing itself failed (e.g. the database is briefly down): abandon every session of this instance.
      this.log({ level: 'alert', event: 'session.recovery-failed', tenantId, instanceId, error: String(error) });
      for (const [sessionId, entry] of Array.from(this.recovering)) if (entry.instanceId === instanceId) await this.abandonRecovery(tenantId, sessionId, 'listing-failed');
    }
  }

  private async resumeAll(tenantId: string, instanceId: string, driver: KernelDriver): Promise<void> {
    // Spec 024 AC10: executor children never resume (the executor service interrupts them).
    for (const s of (await this.store.activeOnInstance(tenantId, instanceId)).filter((x) => (x.parentSessionId ?? null) === null)) {
      let ok: boolean | SystemCloseReason = false;
      try {
        ok = await this.resumeOne(s, driver);
      } catch (error) {
        this.log({ level: 'warn', event: 'session.resume-failed', tenantId, sessionId: s.id, error: String(error) });
      }
      if (typeof ok === 'string') {
        await this.closeSessions(tenantId, [s.id], ok);
        this.settleRecovery(s.id, false);
        continue;
      }
      if (!ok) await this.interruptSession(tenantId, instanceId, s, true);
      this.settleRecovery(s.id, ok);
    }
    // Sessions closed while the instance restarted: nothing to resume; make sure no credential survives.
    for (const [sessionId, entry] of Array.from(this.recovering)) {
      if (entry.instanceId !== instanceId) continue;
      await this.credentials.revokeSession(tenantId, sessionId).catch(() => undefined);
      this.settleRecovery(sessionId, false);
    }
  }

  /**
   * Spec 009 AC2: re-check the principal → revoke the old credential → issue a new one → resume with it → audit
   * together with the "still active" check (granting access: no ADR-0016 exception, an audit failure throws).
   */
  private async resumeOne(s: SessionRecord, driver: KernelDriver): Promise<boolean | SystemCloseReason> {
    if (s.kernelSessionId === null) return false;
    const p = await this.tenancy.principal(s.tenantId, s.memberId);
    await this.tenancy.assertCanEnterSpace(p, s.spaceId);
    // Security review L7: never resume a trial session whose author lost the role, nor a session of a preset retired
    // with endSessions — close it instead (the sweeper would close it anyway; resuming would reissue a credential first).
    if ((s.presetKind === 'draft' || (s.pluginDrafts ?? null) !== null) && !holdsPresetAuthor(p, s.spaceId)) return 'trial-author-lost';
    if (s.presetKind === 'published' && s.presetRevisionId && this.presets !== undefined && (await this.presets.endRequested(s.tenantId, s.presetRevisionId))) return 'preset-retired';
    await this.credentials.revokeSession(s.tenantId, s.id);
    const personalCfg = typeof this.config.personal === 'object' && personalHostClass(this.pool.instanceClassOf(s.instanceId)) ? this.config.personal : undefined;
    // Spec 054 (2026-11-27, security review L3): a personal session's profile holds its member's own models, as at creation.
    const profile = await this.config.profileFor(s.tenantId, s.spaceId, [], personalCfg !== undefined && s.kind !== 'authoring' ? s.memberId : undefined);
    let workingDirectory: string;
    const personalWs = personalCfg?.workspace();
    const workspaceSvc = personalWs?.workspace ?? this.workspace;
    let personalExtra: InstructionFile[] = [];
    if (s.presetKind !== null && s.presetKind !== undefined) {
      // Spec 036 AC5: the merged file under (member, preset_hash) must match; a missing one is re-rendered only when it
      // yields the same hash. Otherwise "preset 或空间说明已变化": the session is interrupted.
      const presets = this.presets;
      // Spec 040 AC15: a personal preset session whose preset the running composition holds recovers from its own file.
      const personalRecovered = personalCfg !== undefined && s.presetHash && presets !== undefined && this.pool.personalPresetsOf(s.instanceId).includes(s.presetHash.toString('hex').slice(0, 32))
        ? await workspaceSvc.recoverPersonalPresetSession(s.tenantId, s.spaceId, s.memberId, s.purpose, s.presetHash, () => presets.layerFor({ tenantId: s.tenantId, memberId: s.memberId, presetRevisionId: s.presetRevisionId ?? null, presetDraftId: s.presetDraftId ?? null }), profile.instructionRootMarker)
        : undefined;
      if (personalRecovered !== undefined) personalExtra = [personalRecovered.file];
      const dir = personalRecovered !== undefined ? personalRecovered.workingDirectory : s.presetHash && presets ? await workspaceSvc.recoverPresetSession(s.tenantId, s.spaceId, s.memberId, s.presetHash, () => presets.layerFor({ tenantId: s.tenantId, memberId: s.memberId, presetRevisionId: s.presetRevisionId ?? null, presetDraftId: s.presetDraftId ?? null }), profile.instructionRootMarker) : undefined;
      if (dir === undefined) {
        this.log({ level: 'warn', event: 'preset.recover-mismatch', tenantId: s.tenantId, sessionId: s.id });
        return false;
      }
      workingDirectory = dir;
    } else {
      const guide = s.kind === 'authoring' && personalCfg !== undefined ? this.authoringGuide(await this.config.kernelVersionFor(s.tenantId, s.spaceId)) : '';
      workingDirectory = await workspaceSvc.prepare(s.tenantId, s.spaceId, s.memberId, profile.instructionRootMarker, guide).catch((error: unknown) => {
        if (error instanceof DomainError && error.code === 'invalid') this.log({ level: 'alert', event: 'instructions.render-refused', tenantId: s.tenantId, spaceId: s.spaceId });
        throw error;
      });
      // Spec 053: an authoring session's working directory is `<member>/authoring` (as created), whatever its purpose.
      if (personalCfg !== undefined) workingDirectory = `${workingDirectory}/${s.kind === 'authoring' ? AUTHORING_WORKSPACE_SEGMENT : s.purpose}`;
      if (s.kind === 'authoring') this.authoringRoots.set(s.instanceId, workingDirectory);
    }
    if (personalWs !== undefined) await this.pool.pushPersonalInstructions(s.tenantId, s.instanceId, [...personalWs.fs.files(), ...personalExtra]);
    const credential = await this.credentials.issue({ tenantId: s.tenantId, memberId: s.memberId, spaceId: s.spaceId, sessionId: s.id, instanceId: s.instanceId, parentSessionId: null });
    // Spec 044 AC10: a resume reuses the recorded data mounts only (never adds; E2: the kernel would honour an added one).
    const resumeMounts = this.mountsFor(s.instanceId, credential);
    if (personalCfg?.dataMounts !== undefined) {
      // Kernel review L1: intersected with the running composition's mounts (drops, never adds).
      const recorded = resumeDataMountsOf(await personalCfg.dataMounts.recorded(s.tenantId, s.id), this.pool.personalRunning(s.instanceId)?.acquire);
      if (recorded.length > 0) {
        await personalCfg.dataMounts.publish(s.tenantId, s.instanceId, await personalCfg.dataMounts.instancePaths(s.tenantId, s.instanceId));
        resumeMounts.push(...this.dataToolMounts(personalCfg, s.instanceId, credential, recorded));
        this.sessionDataServers.set(s.id, recorded.map((m) => m.server));
      }
    }
    await driver.resumeSession(s.kernelSessionId, { workingDirectory, toolMounts: resumeMounts });
    await this.tx.inTenant(s.tenantId, async () => {
      const current = await this.store.get(s.tenantId, s.id);
      if (current?.status !== 'active') throw new DomainError('conflict', '会话已结束');
      await this.audit.record({ type: 'session.recovered', tenantId: s.tenantId, actor: 'system', target: s.id, after: { instanceId: s.instanceId } });
    });
    await this.events.append(s.tenantId, s.id, 'session.recovered', { reason: '会话已恢复；中断时进行中的一轮未完成，如需请重新发送' }).catch(() => undefined);
    // Spec 053: an authoring instance restarted with new trials (the agent's install_bundle) — the agent checks them now.
    if (s.kind === 'authoring') this.announceTrials(s.tenantId, s.id, s.instanceId, this.pool.personalRunning(s.instanceId)?.acquire.plugins ?? []);
    return true;
  }

  /** Spec 044: the session-level data mounts (name = declared server, URL from the same base as `guling`, kernel L5). */
  private dataToolMounts(cfg: PersonalSessionConfig, instanceId: string, credential: string, mounts: readonly DataMount[]): ToolMount[] {
    const headers = { [this.config.credentialHeader]: credential };
    return mounts.map((m) => ({ name: m.server, url: mountUrlOf(cfg.toolBusUrl, instanceId, m.mountId), headers }));
  }

  /** Tool mounts carrying the session credential (the instance id in the URL is ours, never the model's). */
  private mountsFor(instanceId: string, credential: string): ToolMount[] {
    const headers = { [this.config.credentialHeader]: credential };
    // Spec 038 design 8: an instance on a nonprod host reaches only the data plane's kernel-np listener (whose listener
    // class check refuses space instances, and vice versa). Without that address, a trial session gets no tools.
    const instanceClass = this.pool.instanceClassOf(instanceId);
    const personal = typeof this.config.personal === 'object' ? this.config.personal : undefined;
    // Spec 039 design 9: a personal instance reaches the data plane only through its sandbox's loopback forwarder.
    const base = instanceClass === 'nonprod' ? this.config.toolBusUrlNonprod : personalHostClass(instanceClass) ? personal?.toolBusUrl : this.config.toolBusUrl;
    // The data plane's tool bus (spec 010): `${TOOL_BUS_URL}/i/<instance>`; the instance id is ours, never the model's.
    return base ? [{ name: GULING_MOUNT, url: `${base.replace(/\/+$/, '')}/i/${instanceId}`, headers }] : [];
  }

  /**
   * Re-check of a context the data plane derived from a session credential (spec 010 internal API): the session
   * belongs to the tenant, member and space, runs on that instance, and is starting or active.
   */
  /** Whether the session exists in the tenant and is active (data-plane decision events, spec 010). */
  async isActive(tenantId: string, sessionId: string): Promise<boolean> {
    return (await this.store.get(tenantId, sessionId))?.status === 'active';
  }

  async isLiveContext(ctx: { tenantId: string; memberId: string; spaceId: string; sessionId: string; instanceId: string }): Promise<boolean> {
    const s = await this.store.get(ctx.tenantId, ctx.sessionId);
    return s !== undefined && (s.status === 'active' || s.status === 'starting') && s.memberId === ctx.memberId && s.spaceId === ctx.spaceId && s.instanceId === ctx.instanceId;
  }

  private async onKernelEvent(instanceId: string, event: HarnessEvent): Promise<void> {
    if (event.sessionId === '*') return;
    // Spec 024 AC11: executor-pool sessions are the executor service's (their content is never stored).
    if (this.pool.instanceClassOf(instanceId) === 'executor') return;
    const key = mapKey(instanceId, event.sessionId);
    const target = this.byKernelSession.get(key);
    if (target === undefined) {
      this.holdEarly(key, event);
      return;
    }
    await this.persistKernelEvent(target, event, instanceId);
  }

  private holdEarly(key: string, event: HarnessEvent): void {
    const now = this.clock.now().getTime();
    for (const [id, entry] of this.early) if (now - entry.at > EARLY_TTL_MS) this.early.delete(id);
    const entry = this.early.get(key) ?? { at: now, events: [] };
    if (entry.events.length >= EARLY_MAX_EVENTS || (!this.early.has(key) && this.early.size >= EARLY_MAX_SESSIONS)) {
      // A dropped permission decision also misses its audit row: make it loud.
      this.log({ ...(event.type === 'permission.requested' ? { level: 'alert' } : {}), event: 'session.event-dropped', type: event.type, reason: 'unmapped' });
      return;
    }
    entry.events.push(event);
    this.early.set(key, entry);
  }

  /**
   * A permission decision (always reject, spec 001) is audited; the decision already happened, so a failed audit
   * write alerts (ADR-0016 exception). Only the session id and decision, never the kernel's title. The model
   * controls how often this fires: at most one row per session per minute, carrying the number suppressed.
   */
  private async auditPermission(target: { tenantId: string; sessionId: string }, decision: string): Promise<void> {
    const now = this.clock.now().getTime();
    const w = this.permissionWindows.get(target.sessionId);
    if (w !== undefined && now - w.since < PERMISSION_AUDIT_WINDOW_MS) {
      w.suppressed++;
      return;
    }
    this.permissionWindows.set(target.sessionId, { since: now, suppressed: 0 });
    await auditOrAlert(this.audit, { type: 'kernel.permission-rejected', tenantId: target.tenantId, actor: 'system', target: target.sessionId, after: { decision, suppressedBefore: w?.suppressed ?? 0 } }, this.log);
  }

  private async persistKernelEvent(target: { tenantId: string; sessionId: string }, event: HarnessEvent, instanceId: string): Promise<void> {
    // An allowed native request is audited by KernelPermissionService (`kernel.permission-decided`); only refusals here.
    if (event.type === 'permission.requested' && event.decision !== 'allowed') await this.auditPermission(target, event.decision);
    const { type, sessionId: kernelSessionId, ...payload } = event;
    // Spec 042 AC8: a personal instance's tool calls carry the inferred source and are marked as reported by the instance.
    if (event.type === 'tool.call' && personalHostClass(this.pool.instanceClassOf(instanceId))) Object.assign(payload, { reportedBy: 'instance', source: this.sourceOf(instanceId, target.sessionId, event) });
    await this.events.append(target.tenantId, target.sessionId, type, payload as Record<string, unknown>).catch((error: unknown) => this.eventLost(target, { instanceId, kernelSessionId }, type, error));
  }

  /**
   * Spec 020 M6: an event of the turn could not be encrypted or stored (after the store's retries). It is never dropped
   * silently: the turn is cancelled, the session interrupted (reason crypto-unavailable), the client gets an error event
   * (in memory only — it cannot be stored either), and `session.event-lost` alerts with session and type only.
   *
   * Fail-closed: everything needed comes from the in-memory kernel mapping, never from a lookup of the session row —
   * reading the row decrypts its title, which fails for the very reason this runs. The kernel turn is cancelled first,
   * unconditionally; the status guard of the interrupt (`starting` or `active` only) keeps it idempotent.
   */
  private async eventLost(target: { tenantId: string; sessionId: string }, kernel: { instanceId: string; kernelSessionId: string }, type: string, error: unknown): Promise<void> {
    const reason = error instanceof DomainError && error.publicCode === 'crypto-integrity' ? 'crypto-integrity' : 'crypto-unavailable';
    this.log({ level: 'alert', event: 'session.event-lost', tenantId: target.tenantId, sessionId: target.sessionId, type, reason });
    const driver = this.pool.driverOf(kernel.instanceId);
    if (driver) await driver.cancel(kernel.kernelSessionId).catch(() => undefined);
    this.events.publishTransient(target.sessionId, { seq: 0, type: 'session.interrupted', payload: { reason: '加密服务暂不可用，本轮已中断，请稍后新建会话', code: reason }, at: this.clock.now().toISOString() });
    await this.interruptSession(target.tenantId, kernel.instanceId, { id: target.sessionId, kernelSessionId: kernel.kernelSessionId }, driver !== undefined, reason);
  }

  private mapKernelSession(instanceId: string, kernelSessionId: string, target: { tenantId: string; sessionId: string }): Promise<void> {
    const key = mapKey(instanceId, kernelSessionId);
    this.byKernelSession.set(key, target);
    const held = this.early.get(key);
    this.early.delete(key);
    return (held?.events ?? []).reduce((chain, e) => chain.then(() => this.persistKernelEvent(target, e, instanceId)), Promise.resolve());
  }

  private async interruptInstance(tenantId: string, instanceId: string): Promise<void> {
    for (const s of (await this.store.activeOnInstance(tenantId, instanceId)).filter((x) => (x.parentSessionId ?? null) === null)) await this.interruptSession(tenantId, instanceId, s, false);
    for (const [sessionId, entry] of Array.from(this.recovering)) if (entry.instanceId === instanceId) this.settleRecovery(sessionId, false);
  }

  /**
   * Interrupts one session (spec 003). When its instance still runs (spec 009: only this session failed to
   * resume), the kernel session is closed and the slot released as well.
   */
  private async interruptSession(tenantId: string, instanceId: string, s: Pick<SessionRecord, 'id' | 'kernelSessionId'>, instanceAlive: boolean, reason?: 'crypto-unavailable' | 'crypto-integrity'): Promise<void> {
    // Revoke first: a credential must never outlive the session it was issued for. One failure must not stop
    // the others; the database gate (session must be active) still blocks a credential whose revoke failed.
    try {
      // Revoke first, in its own transaction: it must survive any failure of the status write below. Then
      // status + audit (ADR-0016 exception: the audit rides in a savepoint, failures alert).
      await this.credentials.revokeSession(tenantId, s.id);
      const transitioned = await this.tx.inTenant(tenantId, async () => {
        if (!(await this.store.setStatus(tenantId, s.id, 'interrupted', ['starting', 'active']))) return false;
        await auditOrAlert(this.audit, { type: 'session.interrupted', tenantId, actor: 'system', target: s.id, after: reason === undefined ? { instanceId } : { instanceId, reason } }, this.log);
        return true;
      });
      if (instanceAlive && transitioned) {
        const driver = this.pool.driverOf(instanceId);
        if (driver && s.kernelSessionId) await driver.closeSession(s.kernelSessionId).catch(() => undefined);
        await this.pool.release(tenantId, instanceId);
      }
      if (s.kernelSessionId) this.byKernelSession.delete(mapKey(instanceId, s.kernelSessionId));
      this.queues.delete(s.id);
      await this.events.append(tenantId, s.id, 'session.interrupted', { reason: '内核实例异常，会话已中断，请新建会话' }).catch(() => undefined);
      this.events.forget(s.id);
      await this.notifyEnded(tenantId, s.id);
    } catch (error) {
      this.log({ level: 'alert', event: 'session.interrupt-failed', tenantId, sessionId: s.id, error: String(error) });
    }
  }

  /**
   * Spec 057 P0-3 (`spaceDefaults`): the session uses the space's default model and preset only — never the member's own
   * default preset or model (which may be a personal provider); used for activity summaries, whose input is other members'
   * messages.
   */
  async create(p: Principal, input: { spaceId: string; purpose: Purpose; preset?: string; presetDraftId?: string; pluginDraftIds?: string[]; spaceDefaults?: boolean }): Promise<SessionRecord> {
    if (!PURPOSES.includes(input.purpose)) throw new DomainError('invalid', '用途不正确');
    if (input.presetDraftId !== undefined && input.preset !== undefined && input.preset !== 'default') throw new DomainError('invalid', 'preset 与草稿只能选其一');
    // Spec 038: plugin drafts make a trial session; never combined with a published preset (trial pool only).
    const pluginTrial = input.pluginDraftIds !== undefined && input.pluginDraftIds.length > 0;
    if (pluginTrial && input.preset !== undefined && input.preset !== 'default') throw new DomainError('invalid', '草稿插件只能与默认或草稿 preset 一起试跑');
    await this.tenancy.assertCanEnterSpace(p, input.spaceId);
    await this.cryptoGate?.(p.tenantId);
    // Spec 055: no preset and no draft named — the member's default space preset, resolved once; when it no longer resolves
    // (retired, unavailable, blocked) the session starts with the plain default and the fallback is logged.
    let defaultPlan: { plan: PresetSessionPlan | undefined } | undefined;
    if (input.preset === undefined && input.presetDraftId === undefined && !pluginTrial && input.spaceDefaults !== true && this.presets !== undefined && this.config.memberDefaultPreset !== undefined) {
      const chosen = await this.config.memberDefaultPreset(p.tenantId, p.memberId, input.spaceId).catch(() => undefined);
      if (chosen !== undefined) {
        try {
          defaultPlan = { plan: await this.presets.resolveForSession(p, input.spaceId, { preset: chosen }) };
          input = { ...input, preset: chosen };
        } catch {
          this.log({ level: 'info', event: 'preset.default-fallback', tenantId: p.tenantId, spaceId: input.spaceId });
        }
      }
    }
    if (input.presetDraftId !== undefined && this.presets === undefined) throw new DomainError('not-found', 'preset 不存在', { publicCode: 'preset-not-found' });
    if (pluginTrial && this.plugins === undefined) throw new DomainError('unavailable', '插件功能暂不可用', { publicCode: 'plugins-unavailable' });
    // Spec 036 AC11 / AC6: a published preset binds its current revision, a draft its content (author only, trial pool).
    const plan: PresetSessionPlan | undefined = defaultPlan !== undefined ? defaultPlan.plan : this.presets === undefined ? undefined : await this.presets.resolveForSession(p, input.spaceId, input);
    // Spec 038 design 6: the author's checked drafts, each loaded on its own trial runner (author only).
    const pluginDrafts: PluginDraftBinding[] | null = pluginTrial ? await this.plugins!.resolveTrial(p, input.spaceId, input.pluginDraftIds!) : null;
    const trial = plan?.kind === 'draft' || pluginDrafts !== null;
    const kernelVersion = await this.config.kernelVersionFor(p.tenantId, input.spaceId);
    const draftRoutes = plan?.kind === 'draft' ? [plan.content.routes.orchestrator, plan.content.routes.executor].filter((r): r is string => r !== undefined) : [];
    const personalCfg = trial ? undefined : this.config.personal;
    const profile = await this.config.profileFor(p.tenantId, input.spaceId, draftRoutes, typeof personalCfg === 'object' ? p.memberId : undefined);
    let workingDirectory: string;
    let presetHash: Buffer | undefined;
    let model: string | undefined;
    if (personalCfg === 'unavailable') throw new DomainError('unavailable', '个人实例暂不可用，请稍后再试', { publicCode: 'personal-unavailable' });
    // Spec 039 design 3.4: personal instances get their instruction files through the host (no shared volume).
    const personalWs = personalCfg?.workspace();
    const workspace = personalWs?.workspace ?? this.workspace;
    // Spec 040 AC15: the space's active presets are part of a personal instance's composition; the session's own preset
    // file goes to the instance only when its RUNNING composition holds it (otherwise the 9.1 read-only directory).
    let personalPresets: string[] | undefined;
    let personalPreset: Awaited<ReturnType<WorkspaceService['preparePersonalPresetSession']>> | undefined;
    if (personalCfg !== undefined && this.presets?.activeLayers !== undefined) {
      personalPresets = await workspace.personalPresetHashes(p.tenantId, input.spaceId, p.memberId, await this.presets.activeLayers(p.tenantId, input.spaceId));
    }
    if (plan !== undefined) {
      // Capabilities only, never a kernel version (NFR-UPG-001): instruction budget and per-session model.
      const caps = this.kernels.resolve(kernelVersion)?.adapter.capabilities;
      if (caps === undefined) throw new DomainError('unavailable', '内核运行时暂不可用，请稍后再试');
      assertPresetSupported(caps, profile.modelGateway.defaultModel, plan.content.routes);
      const prepared = await workspace.preparePresetSession(p.tenantId, input.spaceId, p.memberId, plan.layer, caps.instructionBudgetBytes, profile.instructionRootMarker).catch((error: unknown) => {
        if (error instanceof DomainError && error.code === 'invalid') this.log({ level: 'alert', event: 'instructions.render-refused', tenantId: p.tenantId, spaceId: input.spaceId });
        throw error;
      });
      workingDirectory = prepared.workingDirectory;
      presetHash = prepared.hash;
      if (personalCfg !== undefined && plan.kind === 'published') personalPreset = await workspace.preparePersonalPresetSession(p.tenantId, input.spaceId, p.memberId, input.purpose, plan.layer, caps.instructionBudgetBytes, profile.instructionRootMarker);
      const orchestrator = plan.content.routes.orchestrator;
      if (orchestrator !== undefined && orchestrator !== profile.modelGateway.defaultModel) model = orchestrator;
    } else {
      workingDirectory = await workspace.prepare(p.tenantId, input.spaceId, p.memberId, profile.instructionRootMarker).catch((error: unknown) => {
        // A tenant or space text that now trips a rule blocks every member of that scope: make it visible to ops.
        if (error instanceof DomainError && error.code === 'invalid') this.log({ level: 'alert', event: 'instructions.render-refused', tenantId: p.tenantId, spaceId: input.spaceId });
        throw error;
      });
      // A personal instance's workspace is per purpose (design 3.4): /data/ws/T/S/M/<purpose>.
      if (personalCfg !== undefined) workingDirectory = `${workingDirectory}/${input.purpose}`;
    }
    // Spec 054: the member's default model (capabilities only: a kernel without per-session models keeps the space default).
    if (model === undefined && plan?.content.routes.orchestrator === undefined && input.spaceDefaults !== true && this.config.memberDefaultModel !== undefined && this.kernels.resolve(kernelVersion)?.adapter.capabilities.perSessionModel === true) {
      const chosen = await this.config.memberDefaultModel(p.tenantId, p.memberId, profile.modelGateway.models.map((m) => m.id)).catch(() => undefined);
      if (chosen !== undefined && chosen !== profile.modelGateway.defaultModel) model = chosen;
    }
    // ADR-0043: draft trial sessions run on trial-pool instances only; spec 039: every other session on a personal one.
    const acquired = personalCfg !== undefined
      ? await this.acquirePersonal(personalCfg, p, input.spaceId, input.purpose, kernelVersion, profile, personalWs!.fs.files(), personalPresets, personalPreset === undefined ? undefined : { hash32: personalPreset.hash32, file: personalPreset.file })
      : await this.pool.acquire(p.tenantId, kernelVersion, profile, trial ? 'trial' : '');
    const { instanceId, driver } = acquired;
    if (personalPreset !== undefined && 'presetMounted' in acquired && acquired.presetMounted === true) {
      workingDirectory = personalPreset.workingDirectory;
      presetHash = personalPreset.hash;
    }
    let record: SessionRecord | undefined;
    let kernelSessionId: string | undefined;
    try {
      const trialExpiry = trial ? { expiresAt: new Date(this.clock.now().getTime() + (this.config.trialSessionTtlHours ?? 24) * 3_600_000) } : {};
      const snapshot =
        plan === undefined
          ? { preset: this.presets === undefined ? (input.preset ?? null) : null, presetKind: null, ...trialExpiry }
          : {
              preset: plan.kind === 'published' ? plan.name! : null,
              presetKind: plan.kind,
              presetRevisionId: plan.revisionId ?? null,
              presetDraftId: plan.draftId ?? null,
              presetHash: presetHash!,
              presetTools: plan.content.tools,
              presetRoutes: plan.content.routes,
              ...trialExpiry,
            };
      const row = { id: crypto.randomUUID(), tenantId: p.tenantId, spaceId: input.spaceId, memberId: p.memberId, instanceId, purpose: input.purpose, model: model ?? profile.modelGateway.defaultModel, ...snapshot, ...(pluginDrafts !== null ? { pluginDrafts } : {}) };
      // A trial session's limit check and its insert are serialised per member (security review L5).
      // Security review L3: the per-member trial limit is never skipped (it lives in the preset service).
      if (trial && this.presets === undefined) throw new DomainError('unavailable', '试跑实例暂不可用，请稍后再试', { publicCode: 'trial-unavailable' });
      record = trial ? await this.tx.inTenant(p.tenantId, async () => (await this.presets!.assertTrialCapacity(p.tenantId, p.memberId), this.store.insert(row))) : await this.store.insert(row);
      const credential = await this.credentials.issue({ tenantId: p.tenantId, memberId: p.memberId, spaceId: input.spaceId, sessionId: record.id, instanceId, parentSessionId: null });
      // The instance id in the URL is written here, never chosen by the model; the tool service checks it against
      // the instance the credential is bound to.
      const toolMounts = this.mountsFor(instanceId, credential);
      // Spec 044 AC10: one same-named session mount per data server, recorded first (immutable; a resume reuses it) and
      // the instance's exact path list handed to its relay before the kernel can call it.
      const dataMounts = 'dataMounts' in acquired ? (acquired.dataMounts as DataMount[]) : [];
      if (personalCfg?.dataMounts !== undefined && dataMounts.length > 0) {
        await personalCfg.dataMounts.record(p.tenantId, record.id, dataMounts, 'dataMountsKernel' in acquired ? (acquired.dataMountsKernel as string) : kernelVersion);
        await personalCfg.dataMounts.publish(p.tenantId, instanceId, await personalCfg.dataMounts.instancePaths(p.tenantId, instanceId));
        toolMounts.push(...this.dataToolMounts(personalCfg, instanceId, credential, dataMounts));
        this.sessionDataServers.set(record.id, dataMounts.map((m) => m.server));
      }
      kernelSessionId = (await driver.openSession({ workingDirectory, toolMounts, ...(model !== undefined ? { model } : {}) })).sessionId;
      const sessionId = record.id;
      const openedKernelSession = kernelSessionId;
      const presetAudit = plan === undefined ? {} : { preset: { kind: plan.kind, ...(plan.name ? { name: plan.name } : {}), ...(plan.revision ? { revision: plan.revision } : {}), ...(plan.draftId ? { draftId: plan.draftId } : {}), hash: presetHash!.toString('hex') } };
      // Activation and its audit commit together (spec 005 AC4): no audit, no session (cleanup below).
      await this.tx.inTenant(p.tenantId, async () => {
        if (!(await this.store.activate(p.tenantId, sessionId, openedKernelSession))) throw new DomainError('unavailable', '内核实例异常，会话创建失败，请稍后再试');
        // Spec 036 AC10: serialised with retirement (for share vs for update): a retired preset never activates a session.
        if (plan?.kind === 'published') await this.presets!.assertActiveForShare(p.tenantId, plan.presetId!);
        // Spec 038 design 6 step 5: each bound draft still has the bound hash (`for share`).
        if (pluginDrafts !== null) await this.plugins!.assertDraftsForShare(p.tenantId, pluginDrafts);
        const pluginAudit = pluginDrafts === null ? {} : { pluginDrafts: pluginDrafts.map((b) => ({ pluginId: b.pluginId, draftId: b.draftId, bundleHash: b.bundleHash, runnerId: b.runnerId })) };
        await this.audit.record({ type: 'session.created', tenantId: p.tenantId, actor: p.memberId, target: sessionId, after: { spaceId: input.spaceId, purpose: input.purpose, ...presetAudit, ...pluginAudit } });
      });
      await this.events.append(p.tenantId, record.id, 'session.started', { purpose: input.purpose });
      // Spec 040 AC7 / AC8: the start of this session rebuilt the instance — the member is told here (sessions that were
      // open at the time get the same event through the pipeline's interruption).
      if ('rebuilt' in acquired && acquired.rebuilt) await this.events.append(p.tenantId, record.id, 'instance.rebuilt', { reason: (acquired.rebuilt as { reason: string }).reason, quarantineDir: (acquired.rebuilt as { quarantineDir: string | null }).quarantineDir, message: '已隔离可能被插件改写的项目配置，请检查后自行恢复' });
      // Spec 039 AC7: the member sees that this session only uses in-domain models.
      if (personalCfg !== undefined && this.config.devDomainOnlyEgress !== true && this.pool.personalLive(p.tenantId).find((r) => r.id === instanceId)?.domainOnly === true) await this.events.append(p.tenantId, record.id, 'session.domain-only', { domainOnly: true });
      await this.mapKernelSession(instanceId, kernelSessionId, { tenantId: p.tenantId, sessionId: record.id });
      return { ...record, kernelSessionId, status: 'active', ...(plan === undefined ? {} : { presetTitle: plan.content.title, presetRevision: plan.revision ?? null }) };
    } catch (error) {
      // Leave nothing half-created: close the kernel session, revoke the credential, free the slot.
      if (kernelSessionId) await driver.closeSession(kernelSessionId).catch(() => undefined);
      if (record) {
        const failedId = record.id;
        await this.credentials.revokeSession(p.tenantId, failedId).catch((e: unknown) => {
          this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId: p.tenantId, sessionId: failedId, error: String(e) });
        });
        await this.store.setStatus(p.tenantId, failedId, 'closed').catch(() => undefined);
      }
      await this.pool.release(p.tenantId, instanceId);
      // An unexpected failure is otherwise invisible behind the generic 503 (test server 2026-11-26: a missing column grant).
      if (!(error instanceof DomainError)) this.log({ level: 'warn', event: 'session.create-failed', tenantId: p.tenantId, instanceId, error: String(error).slice(0, 300) });
      throw error instanceof DomainError ? error : new DomainError('unavailable', '会话创建失败，请稍后再试');
    }
  }

  // ── spec 043: authoring sessions ──

  /** Members whose authoring instance was reset: the next start rebuilds its kernel home (`member-reset`). */
  private readonly authoringResets = new Set<string>();

  private authoringCfg(): { cfg: PersonalSessionConfig; authoring: AuthoringSessionConfig } {
    const cfg = this.config.personal;
    if (typeof cfg !== 'object' || cfg.authoring === undefined) throw new DomainError('unavailable', '创作实例暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
    return { cfg, authoring: cfg.authoring };
  }

  /** The kernel's authoring guide for an authoring instance's instructions ('' when the kernel gives none). */
  private authoringGuide(kernelVersion: string): string {
    const adapter = this.kernels.resolve(kernelVersion, 'personal')?.adapter ?? this.kernels.resolve(kernelVersion)?.adapter;
    return adapter?.authoringInstructions ?? '';
  }

  /** The member's authoring instance in the space (live or retained), if any. */
  async authoringInstanceOf(tenantId: string, memberId: string, spaceId: string): Promise<string | undefined> {
    const live = this.pool.personalLive(tenantId).find((r) => r.instanceClass === 'authoring' && r.personal?.memberId === memberId && r.personal.spaceId === spaceId);
    return live?.id;
  }

  /**
   * Spec 043 design 2.4: the composition inputs of an authoring instance — policy `authoring` (the kernel must support
   * it, otherwise 503 `authoring-unavailable`), local tools required (409), always domain-only, the authoring plugin set
   * (installed archives without builds and data plugins, plus the trial rows of this instance), the member's row disables.
   */
  private async authoringCompositionInputs(authoring: AuthoringSessionConfig, cfg: PersonalSessionConfig, tenantId: string, memberId: string, spaceId: string, purpose: Purpose, kernelVersion: string, instanceId: string | undefined): Promise<Pick<PersonalAcquire, 'domainOnly' | 'executableContent' | 'capabilityPolicy' | 'plugins' | 'localTools' | 'memberDisabledRows' | 'rowArchive' | 'instanceClass' | 'authoringFacts'>> {
    const adapter = this.kernels.resolve(kernelVersion, 'personal')?.adapter ?? this.kernels.resolve(kernelVersion)?.adapter;
    if (adapter === undefined || !adapter.capabilities.authoringComposition) throw new DomainError('unavailable', '当前内核版本不支持创作，请联系管理员', { publicCode: 'authoring-unavailable' });
    const localTools = (await cfg.localTools?.(tenantId, spaceId)) ?? true;
    if (!localTools) throw new DomainError('conflict', '该空间关闭了本地工具，不能创作插件', { publicCode: 'authoring-needs-local-tools' });
    const plugins = this.pool.compatiblePlugins((await authoring.plugins.resolve(tenantId, memberId, spaceId, purpose, instanceId, kernelVersion)).set, kernelVersion);
    assertPluginsSupported(adapter.capabilities, plugins);
    let rows: { rows: string[]; rowArchive: Map<string, string> } = { rows: [], rowArchive: new Map() };
    if (plugins.length > 0 && adapter.profilePreparation !== undefined) {
      const stored = await authoring.plugins.rowDisables(tenantId, memberId);
      const base = new Set(adapter.profilePreparation.baseRows('authoring').map((r) => r.id));
      rows = memberDisabledRows(plugins, stored, kernelVersion, 'authoring', base);
    }
    return { domainOnly: true, executableContent: true, capabilityPolicy: 'authoring', plugins, localTools, instanceClass: 'authoring', authoringFacts: authoring.facts(tenantId, memberId), ...(rows.rows.length > 0 ? { memberDisabledRows: rows.rows, rowArchive: rows.rowArchive } : {}) };
  }

  /**
   * Spec 043: a member's authoring session in a space — on their authoring instance (non-production personal host), with
   * the space's default purpose, working directory `<workspace>/authoring`. Never a fallback to any other instance class.
   */
  async createAuthoring(p: Principal, spaceId: string): Promise<SessionRecord & { kind: 'authoring' }> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    await this.cryptoGate?.(p.tenantId);
    const { cfg, authoring } = this.authoringCfg();
    const purpose = await authoring.defaultPurpose(p.tenantId, spaceId);
    const kernelVersion = await this.config.kernelVersionFor(p.tenantId, spaceId);
    const profile = await this.config.profileFor(p.tenantId, spaceId, []);
    const ws = cfg.workspace();
    const base = await ws.workspace.prepare(p.tenantId, spaceId, p.memberId, profile.instructionRootMarker, this.authoringGuide(kernelVersion));
    const workingDirectory = `${base}/${AUTHORING_WORKSPACE_SEGMENT}`;
    const existing = await this.authoringInstanceOf(p.tenantId, p.memberId, spaceId);
    const inputs = await this.authoringCompositionInputs(authoring, cfg, p.tenantId, p.memberId, spaceId, purpose, kernelVersion, existing);
    const resetKey = `${p.tenantId}|${p.memberId}|${spaceId}`;
    const reset = this.authoringResets.has(resetKey);
    const acquired = await this.pool.acquirePersonal({ tenantId: p.tenantId, memberId: p.memberId, spaceId, purpose, kernelVersion, profile, files: ws.fs.files(), ...inputs, ...(reset ? { rebuildReasons: ['member-reset' as const] } : {}) });
    if (reset && acquired.started) this.authoringResets.delete(resetKey);
    const { instanceId, driver } = acquired;
    this.authoringRoots.set(instanceId, workingDirectory);
    this.attachPermissionHandler(cfg, instanceId, driver, kernelVersion, 'authoring');
    let record: SessionRecord | undefined;
    let kernelSessionId: string | undefined;
    try {
      record = await this.store.insert({ id: crypto.randomUUID(), tenantId: p.tenantId, spaceId, memberId: p.memberId, instanceId, purpose, preset: null, presetKind: null, kind: 'authoring' });
      const credential = await this.credentials.issue({ tenantId: p.tenantId, memberId: p.memberId, spaceId, sessionId: record.id, instanceId, parentSessionId: null });
      kernelSessionId = (await driver.openSession({ workingDirectory, toolMounts: this.mountsFor(instanceId, credential) })).sessionId;
      const sessionId = record.id;
      const opened = kernelSessionId;
      // Grant: activation and its audit commit together (no audit, no session).
      await this.tx.inTenant(p.tenantId, async () => {
        if (!(await this.store.activate(p.tenantId, sessionId, opened))) throw new DomainError('unavailable', '内核实例异常，会话创建失败，请稍后再试');
        await this.audit.record({ type: 'authoring.session-created', tenantId: p.tenantId, actor: p.memberId, target: sessionId, after: { spaceId, purpose, instanceId, kind: 'authoring' } });
      });
      await this.events.append(p.tenantId, record.id, 'session.started', { purpose, kind: 'authoring' });
      if (acquired.rebuilt) await this.events.append(p.tenantId, record.id, 'instance.rebuilt', { reason: acquired.rebuilt.reason, quarantineDir: acquired.rebuilt.quarantineDir, message: '已隔离可能被插件改写的项目配置，请检查后自行恢复' });
      if (this.config.devDomainOnlyEgress !== true) await this.events.append(p.tenantId, record.id, 'session.domain-only', { domainOnly: true });
      await this.mapKernelSession(instanceId, kernelSessionId, { tenantId: p.tenantId, sessionId: record.id });
      this.announceTrials(p.tenantId, record.id, instanceId, inputs.plugins ?? []);
      return { ...record, kernelSessionId, status: 'active', kind: 'authoring' };
    } catch (error) {
      if (kernelSessionId) await driver.closeSession(kernelSessionId).catch(() => undefined);
      if (record) {
        const failedId = record.id;
        await this.credentials.revokeSession(p.tenantId, failedId).catch((e: unknown) => this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId: p.tenantId, sessionId: failedId, error: String(e) }));
        await this.store.setStatus(p.tenantId, failedId, 'closed').catch(() => undefined);
      }
      await this.pool.release(p.tenantId, instanceId);
      // An unexpected failure is otherwise invisible behind the generic 503 (test server 2026-11-26: a missing column grant).
      if (!(error instanceof DomainError)) this.log({ level: 'warn', event: 'session.create-failed', tenantId: p.tenantId, instanceId, error: String(error).slice(0, 300) });
      throw error instanceof DomainError ? error : new DomainError('unavailable', '会话创建失败，请稍后再试');
    }
  }

  /** Spec 043: the trial set changed — the running authoring instance gets a pending composition (restart when idle). */
  async recomposeAuthoring(tenantId: string, memberId: string, spaceId: string, instanceId: string): Promise<void> {
    const { cfg, authoring } = this.authoringCfg();
    await this.pool.refreshPersonalComposition(tenantId, instanceId, async (a) => {
      const { memberDisabledRows: _old, rowArchive: _oldMap, ...rest } = a;
      return { ...rest, ...(await this.authoringCompositionInputs(authoring, cfg, tenantId, memberId, spaceId, a.purpose, a.kernelVersion, instanceId)) };
    });
  }

  /**
   * Spec 043 reset: the authoring instance stops (its sessions are interrupted and cannot be resumed); its next start
   * rebuilds the kernel home and HOME from empty and isolates the workspace's project configuration (`member-reset`).
   */
  async resetAuthoring(tenantId: string, memberId: string, spaceId: string, instanceId: string): Promise<void> {
    this.authoringResets.add(`${tenantId}|${memberId}|${spaceId}`);
    const live = this.pool.personalLive(tenantId).find((r) => r.id === instanceId);
    if (live !== undefined) await this.pool.stopPersonal(tenantId, instanceId);
  }

  /** Spec 039 design 2 / 8: the domain-only flag (patient data ∧ executable content), then the personal pool. */
  private async acquirePersonal(cfg: PersonalSessionConfig, p: Principal, spaceId: string, purpose: Purpose, kernelVersion: string, profile: KernelProfile, files: InstructionFile[], presets?: string[], presetFile?: { hash32: string; file: InstructionFile }) {
    const c = await this.personalCompositionInputs(cfg, p.tenantId, p.memberId, spaceId, purpose, kernelVersion);
    const acquired = await this.pool.acquirePersonal({ tenantId: p.tenantId, memberId: p.memberId, spaceId, purpose, kernelVersion, profile, files, ...c, ...(presets !== undefined ? { presets } : {}), ...(presetFile !== undefined ? { presetFile } : {}) });
    this.attachPermissionHandler(cfg, acquired.instanceId, acquired.driver, kernelVersion);
    // Spec 044 AC10: the data mounts of the RUNNING composition (kernel review M1; like the preset above, a pending
    // composition is not what the kernel runs). Conflicts are never mounted.
    let dataMounts: DataMount[] = [];
    const running = this.pool.personalRunning(acquired.instanceId)?.acquire;
    if (cfg.dataMounts !== undefined) {
      const r = runningDataMountsOf(running);
      dataMounts = r.mounts;
      if (r.conflicts.length > 0) await cfg.dataMounts.conflicts?.(p.tenantId, acquired.instanceId, r.conflicts).catch(() => undefined);
    }
    return { ...acquired, dataMounts, dataMountsKernel: running?.kernelVersion ?? kernelVersion };
  }

  /**
   * Spec 039 design 2 / 8, spec 040 AC1 / AC2 / AC13, spec 041 AC15, spec 042 AC6 — the one normalisation of a personal
   * composition, shared by a session start and a member's "立即重启" (T013): domain-only flag (patient data ∧ executable
   * content), local tools and composition policy, the effective set filtered to the kernel version (`compatibleWith`),
   * `assertPluginsSupported` on that filtered set, then the row disables in effect. The pool hashes the result.
   */
  private async personalCompositionInputs(cfg: PersonalSessionConfig, tenantId: string, memberId: string, spaceId: string, purpose: Purpose, kernelVersion: string): Promise<Pick<PersonalAcquire, 'domainOnly' | 'executableContent' | 'capabilityPolicy' | 'plugins' | 'localTools' | 'memberDisabledRows' | 'rowArchive' | 'dataDisabledRows' | 'pluginConfigs'>> {
    let executableContent = true;
    try {
      executableContent = await cfg.executable.executable(tenantId, memberId, spaceId, purpose);
    } catch {
      executableContent = true;
    }
    let involved = true;
    if (executableContent) involved = (await cfg.involvesPatientData?.(tenantId, spaceId).catch(() => true)) ?? true;
    const domainOnly = executableContent && involved;
    const adapter = this.kernels.resolve(kernelVersion, 'personal')?.adapter ?? this.kernels.resolve(kernelVersion)?.adapter;
    const localTools = (await cfg.localTools?.(tenantId, spaceId)) ?? true;
    // A source error refuses (never an empty set); incompatible archives leave before the support check and the rows.
    const plugins = this.pool.compatiblePlugins((await cfg.plugins?.resolve(tenantId, memberId, spaceId, purpose)) ?? [], kernelVersion);
    if (adapter !== undefined) assertPluginsSupported(adapter.capabilities, plugins);
    const capabilityPolicy = adapter === undefined ? 'baseline' : compositionPolicyFor(adapter.capabilities, localTools);
    let rows: { rows: string[]; rowArchive: Map<string, string> } = { rows: [], rowArchive: new Map() };
    if (cfg.plugins !== undefined && plugins.length > 0 && capabilityPolicy !== 'baseline' && adapter?.profilePreparation !== undefined) {
      const stored = await cfg.plugins.rowDisables(tenantId, memberId);
      const base = new Set(adapter.profilePreparation.baseRows(capabilityPolicy).map((r) => r.id));
      rows = memberDisabledRows(plugins, stored, kernelVersion, capabilityPolicy, base);
    }
    // Spec 055: the member's built-in row disables (member-toggleable base rows only; the dialect refuses any other).
    if (cfg.builtinRows !== undefined && adapter !== undefined && capabilityPolicy !== 'baseline') {
      const builtin = await cfg.builtinRows(tenantId, memberId, spaceId, adapter, capabilityPolicy);
      if (builtin.length > 0) rows = { rows: [...new Set([...rows.rows, ...builtin])].toSorted(), rowArchive: rows.rowArchive };
    }
    // Spec 044 (kernel L1): every data plugin's data rows are disabled in the last layer (mounted or not).
    const dataRows = capabilityPolicy === 'baseline' ? [] : dataDisabledRowsOf(compositionArchivesOf(plugins));
    // Security L14: data mounts count as executable third-party content (domain-only in a patient-data space).
    const withData = dataRows.length > 0 && !executableContent ? { executableContent: true, domainOnly: (await cfg.involvesPatientData?.(tenantId, spaceId).catch(() => true)) ?? true } : {};
    // Spec 051 revision 2026-11-29: the member's saved plugin settings of plugins in this set (plugin rows only).
    let pluginConfigs: PluginRowConfig[] = [];
    const facet = adapter?.capabilities.pluginSettings === true ? adapter.profilePreparation?.pluginSettings : undefined;
    if (cfg.pluginSettings !== undefined && facet !== undefined && plugins.length > 0 && capabilityPolicy !== 'baseline' && adapter?.profilePreparation !== undefined) {
      const records = await cfg.pluginSettings(tenantId, memberId, [...new Set(plugins.map((x) => x.root.name))]);
      const base = new Set(adapter.profilePreparation.baseRows(capabilityPolicy).map((r) => r.id));
      pluginConfigs = pluginConfigsFor(records, plugins, kernelVersion, capabilityPolicy, base, (c) => facet.admissible(c));
    }
    return { domainOnly, executableContent, capabilityPolicy, plugins, localTools, ...withData, ...(rows.rows.length > 0 ? { memberDisabledRows: rows.rows, rowArchive: rows.rowArchive } : {}), ...(dataRows.length > 0 ? { dataDisabledRows: dataRows } : {}), ...(pluginConfigs.length > 0 ? { pluginConfigs } : {}) };
  }

  /** Spec 040 AC10: native permission requests of a personal instance go to the session's member (once per driver). */
  private readonly permissionDrivers = new WeakSet<KernelDriver>();
  /** Spec 043: an authoring instance's workspace root as the instance sees it (install targets resolve against it). */
  private readonly authoringRoots = new Map<string, string>();
  /** Spec 053: the working directory (workspace root) of a live authoring instance, as the instance sees it. */
  authoringRoot(instanceId: string): string | undefined {
    return this.authoringRoots.get(instanceId);
  }
  private attachPermissionHandler(cfg: PersonalSessionConfig, instanceId: string, driver: KernelDriver, kernelVersion: string, instanceClass: 'personal' | 'authoring' = 'personal'): void {
    const svc = cfg.kernelPermissions;
    const adapter = this.kernels.resolve(kernelVersion, 'personal')?.adapter ?? this.kernels.resolve(kernelVersion)?.adapter;
    if (svc === undefined || adapter === undefined || !adapter.capabilities.permissionForwarding || driver.setPermissionHandler === undefined || this.permissionDrivers.has(driver)) return;
    this.permissionDrivers.add(driver);
    driver.setPermissionHandler(async (request, signal) => {
      const target = this.byKernelSession.get(mapKey(instanceId, request.sessionId));
      if (target === undefined) return 'reject';
      const s = await this.store.get(target.tenantId, target.sessionId).catch(() => undefined);
      if (s === undefined || s.status !== 'active') return 'reject';
      // Spec 024 AC23 (review H1): nothing needing an approval in a turn opened by an executor's result.
      if (this.currentTurns.get(s.id)?.origin === 'executor') {
        await auditOrAlert(this.audit, { type: 'tool.denied', tenantId: s.tenantId, actor: 'system', target: s.id, after: { tool: 'kernel-permission', decision: 'deny', reason: 'executor-turn-restricted' } }, this.log);
        return 'reject';
      }
      const turnDeadline = this.turnDeadlines.get(s.id);
      // The class comes from the session row (database-guarded to match the instance), never from the driver alone.
      const cls = s.kind === 'authoring' ? 'authoring' : 'personal';
      if (cls !== instanceClass) return 'reject';
      const workspaceRoot = cls === 'authoring' ? this.authoringRoots.get(instanceId) : undefined;
      if (cls === 'authoring' && workspaceRoot === undefined) return 'reject';
      return svc.handle({ tenantId: s.tenantId, sessionId: s.id, spaceId: s.spaceId, memberId: s.memberId, instanceClass: cls, ...(turnDeadline ? { turnDeadline } : {}), ...(workspaceRoot === undefined ? {} : { workspaceRoot }) }, request, adapter.permissionTools, signal);
    });
  }

  /** The skill-list cache key each session last used (tool sources read that session's own list). Bounded. */
  private readonly sessionSkillKeys = new Map<string, string>();
  private readonly skillCache = new Map<string, { at: number; value: { skills: { name: string; description: string; source: 'plugin' | 'workspace' | 'personal'; plugin?: string }[]; partial: boolean } }>();

  /**
   * Spec 040 AC12: skills of the caller's own personal-instance session (others: 404 like every session interface).
   * Plugin skills from the archives' reference metadata (never the profile); workspace and personal skills from the
   * read-only index in the workspace sandbox. Cleaned and truncated; cached per instance for SKILL_INDEX_CACHE_S.
   */
  /** Authoring instance id → trial archive digests already announced to a session of that instance. */
  private readonly announcedTrials = new Map<string, Set<string>>();

  /**
   * Prototype period: the first authoring session on an instance that now loads new trial plugins is asked, in a platform
   * message (like an approval result), to check them the kernel's native way — `plugin_manager list_plugins` (load phase and
   * startup diagnostic, allowed read-only in authoring) — and to tell the member; tools run only after the member asks. In DSH an
   * installed bundle is applied live and checked in the same conversation; here the trial needs a rebuild, which ends it.
   */
  private announceTrials(tenantId: string, sessionId: string, instanceId: string, plugins: readonly { sha256: string; root: { name: string; version: string }; trial?: unknown }[]): void {
    // Only once the running instance has applied its composition (a pending one does not load the trials yet).
    if (this.pool.personalLive(tenantId).find((r) => r.id === instanceId)?.pendingComposition !== false) return;
    const seen = this.announcedTrials.get(instanceId) ?? new Set<string>();
    const fresh = plugins.filter((x) => x.trial !== undefined && !seen.has(x.sha256));
    if (fresh.length === 0) return;
    for (const x of fresh) seen.add(x.sha256);
    if (this.announcedTrials.size >= 1024 && !this.announcedTrials.has(instanceId)) this.announcedTrials.delete(this.announcedTrials.keys().next().value!);
    this.announcedTrials.set(instanceId, seen);
    const names = fresh.slice(0, 8).map((x) => `${x.root.name}@${x.root.version}`).join('、');
    const text = `[古灵试用] 创作实例已重建并加载试用插件：${names}。请只用插件管理工具的只读插件列表（list_plugins）查看这些插件的加载状态（fiberPhase 应为 active，且没有 diagnostic），并确认它们的工具出现在你的工具列表中；不要自行调用这些工具。用中文简短告诉用户结果：加载成功时列出可用的工具并询问用户是否要试用；加载失败时说明 diagnostic，并提出修改方案。之后每次修改插件文件，都再用同样的安装操作安装同一目录，古灵会自动重新打包、扫描并重建试用（右侧"开始"页的磁贴随之更新）；安装请求显示为被拒绝是预期的，用户不需要在界面上批准任何请求，不要让用户去批准。`;
    void this.deliver(tenantId, sessionId, text, 'approval').catch(() => undefined);
  }

  /**
   * Spec 042 AC12: the session's instance class and domain-only flag for the workbench (Session.instanceClass /
   * domainOnly). Persisted first (security review M3): the instance row's class and the session's own `session.domain-only`
   * event, so the labels survive a stopped instance; the live instance only fills in for stores that do not join them.
   */
  instanceView(s: Pick<SessionRecord, 'tenantId' | 'instanceId' | 'instanceClass' | 'domainOnly'>): { instanceClass: 'space' | 'trial' | 'personal' | null; domainOnly: boolean } {
    let instanceClass: 'space' | 'trial' | 'personal' | null;
    if (s.instanceClass !== undefined) {
      instanceClass = s.instanceClass === 'personal' || s.instanceClass === 'trial' || s.instanceClass === 'space' ? s.instanceClass : null;
    } else {
      const c = this.pool.instanceClassOf(s.instanceId);
      instanceClass = c === 'personal' ? 'personal' : c === 'nonprod' ? 'trial' : c === 'production' ? 'space' : null;
    }
    const domainOnly = this.config.devDomainOnlyEgress !== true && instanceClass === 'personal' && (s.domainOnly ?? this.pool.personalLive(s.tenantId).find((r) => r.id === s.instanceId)?.domainOnly === true);
    return { instanceClass, domainOnly };
  }

  /** Spec 042 AC8 (design 3.4): display-only source of a tool call, from the running composition; never throws. */
  /** Spec 044 (kernel L4): the session's data mount server names count as Guling mounts in tool sources. */
  private readonly sessionDataServers = new Map<string, string[]>();

  private sourceOf(instanceId: string, sessionId: string, call: { title: string; toolName?: string; category?: 'skill' | 'subagent' | 'other'; skillName?: string }): ToolSource {
    try {
      const running = this.pool.personalRunning(instanceId);
      if (running === undefined) return { kind: 'unknown' };
      const plugins = running.acquire.plugins ?? [];
      // Kernel review L5: only the session's OWN skill list (its cache key: instance start and preset), never another
      // session's on the same instance; without one, the archives' reference metadata.
      const key = this.sessionSkillKeys.get(sessionId);
      const skills: { name: string; source: 'plugin' | 'workspace' | 'personal'; plugin?: string }[] =
        (key !== undefined && key.startsWith(`${instanceId}\u0000${this.pool.readySinceOf(instanceId) ?? 0}\u0000`) ? this.skillCache.get(key)?.value.skills : undefined) ??
        plugins.flatMap((r) => r.skills.map((s) => ({ name: s.name, source: 'plugin' as const, plugin: r.root.name })));
      const name = call.toolName ?? call.title;
      const origin = running.adapter.toolOrigin(name, running.acquire.capabilityPolicy ?? 'baseline');
      const source = toolSource(call, {
        origin,
        gulingMounts: [GULING_MOUNT, ...(this.sessionDataServers.get(sessionId) ?? [])],
        skills,
        archives: plugins.map((r) => ({ packageName: r.root.name, contentKinds: r.executableStatic ? ['host-code'] : [] })),
      });
      if (origin.kind !== 'mcp') return source;
      // Spec 044 (kernel M3): the server, and the tool within it when the adapter's own mounted name confirms it — the
      // workbench matches decisions on these and never parses kernel-style names itself.
      const prefix = running.adapter.mountedToolName(origin.server, '');
      const tool = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
      return { ...source, server: origin.server, ...(tool !== undefined && tool !== '' && running.adapter.mountedToolName(origin.server, tool) === name ? { tool } : {}) };
    } catch {
      return { kind: 'unknown' };
    }
  }

  /** Spec 042 AC10 (security review M2): per-member limits per minute, plugin 60 and workspace 10. */
  private readonly skillReads = new Map<string, number[]>();
  private readonly skillContentCache = new Map<string, { at: number; value: { found: false } | { found: true; content: string; truncated: boolean } }>();
  private skillRate(memberId: string, source: 'plugin' | 'workspace', limits: { plugin: number; workspace: number }): void {
    const now = this.clock.now().getTime();
    const key = `${memberId}\u0000${source}`;
    const recent = (this.skillReads.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limits[source]) throw new DomainError('rate-limited', '读取 skill 内容过于频繁，请稍后再试', { publicCode: 'rate-limited' });
    recent.push(now);
    this.skillReads.set(key, recent);
    if (this.skillReads.size > 10_000) this.skillReads.delete(this.skillReads.keys().next().value!);
  }

  /**
   * Spec 042 AC10: a skill's SKILL.md for the workbench's right panel. Authorised like reading the session (owner and still
   * able to enter the space, security review M1). Plugin skills come from the reviewed archive of the instance's current
   * generation (database definer function); workspace skills through `read-skill` in the workspace sandbox (audited);
   * personal skills are never read (CLAUDE.md exception: front matter only).
   */
  async skillContent(
    p: Principal,
    sessionId: string,
    q: { source: 'plugin' | 'workspace' | 'personal'; name: string; plugin?: string },
    opts: { maxBytes?: number; cacheMs?: number; limits?: { plugin: number; workspace: number }; hostOf?: (tenantId: string, instanceId: string) => Promise<string | undefined> } = {},
  ): Promise<{ source: 'plugin' | 'workspace'; name: string; plugin?: string; content: string; truncated: boolean; origin: 'archive' | 'workspace' }> {
    // Security review M1: owner and still able to enter the space; a member who left it sees 404 like anyone else.
    const s = await this.get(p, sessionId).catch((error: unknown) => {
      throw error instanceof DomainError && error.code === 'forbidden' ? new DomainError('not-found', '会话不存在') : error;
    });
    if (!SKILL_NAME_RE.test(q.name)) throw new DomainError('invalid', 'skill 名称无效', { publicCode: 'skill-name-invalid' });
    const cfg = this.config.personal;
    if (typeof cfg !== 'object' || this.pool.instanceClassOf(s.instanceId) !== 'personal') throw skillNotFound();
    if (q.source === 'personal') throw new DomainError('conflict', '个人 skill 的内容保存在你的个人实例中，古灵不读取', { publicCode: 'skill-content-unavailable' });
    const max = Math.min(opts.maxBytes ?? SKILL_CONTENT_MAX_BYTES, SKILL_CONTENT_MAX_BYTES);
    const limits = opts.limits ?? { plugin: 60, workspace: 10 };
    const cut = (text: string) => (Buffer.byteLength(text) > max ? { content: Buffer.from(text).subarray(0, max).toString('utf8').replace(/\uFFFD$/, ''), truncated: true } : { content: text, truncated: false });
    if (q.source === 'plugin') {
      if (q.plugin === undefined || !PACKAGE_NAME_RE.test(q.plugin)) throw new DomainError('invalid', '请指定插件', { publicCode: 'skill-name-invalid' });
      this.skillRate(p.memberId, 'plugin', limits);
      const archives = await cfg.currentArchives?.(s.tenantId, s.instanceId);
      const a = archives?.find((x) => x.name === q.plugin);
      if (a === undefined || cfg.skillBody === undefined) throw skillNotFound();
      const body = await cfg.skillBody(s.tenantId, a.sha256, q.name);
      if (body === null) throw skillNotFound();
      return { source: 'plugin', name: q.name, plugin: q.plugin, ...cut(body), origin: 'archive' };
    }
    this.skillRate(p.memberId, 'workspace', limits);
    const cwd = s.presetHash ? `/presets/${s.presetHash.toString('hex').slice(0, 32)}` : `/data/ws/${s.tenantId}/${s.spaceId}/${s.memberId}/${s.purpose}`;
    const key = `${s.instanceId}\u0000${this.pool.readySinceOf(s.instanceId) ?? 0}\u0000${cwd}\u0000${q.name}`;
    const hit = this.skillContentCache.get(key);
    let value = hit !== undefined && this.clock.now().getTime() - hit.at < (opts.cacheMs ?? 30_000) ? hit.value : undefined;
    if (value === undefined) {
      const host = (await opts.hostOf?.(s.tenantId, s.instanceId)) ?? this.pool.personalLive(s.tenantId).find((r) => r.id === s.instanceId)?.hostId ?? undefined;
      // Spec 021 T024 (A5): the name only as a tenant HMAC; no HMAC → refused before the sandbox is asked, nothing audited.
      let name: { mac: Buffer; kekVersion: number };
      try {
        if (cfg.hmac === undefined) throw new Error('tenant HMAC not configured');
        name = await cfg.hmac.hmac(s.tenantId, Buffer.from(`${AUDIT_NAME_MAC_DOMAIN}${q.name}`, 'utf8'));
      } catch (error) {
        throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable', cause: error });
      }
      const nameMac = name.mac.toString('hex');
      const record = (result: string, bytes: number) =>
        this.audit.record({ type: 'workspace.skill-read', tenantId: s.tenantId, actor: p.memberId, target: s.id, after: { memberId: p.memberId, sessionId: s.id, nameMac, macVersion: name.kekVersion, bytes, result } });
      try {
        if (host === undefined) throw new DomainError('unavailable', '工作区操作暂不可用，请稍后再试', { publicCode: 'workspace-unavailable' });
        value = await this.pool.personalReadSkill(s.tenantId, s.instanceId, host, cwd, q.name, max);
      } catch (error) {
        const result = error instanceof DomainError && error.publicCode === 'rate-limited' ? 'busy' : 'failed';
        // Fail closed: an unrecorded read is refused like a failed one.
        await Promise.resolve(record(result, 0)).catch(() => undefined);
        throw error;
      }
      try {
        await record(value.found ? 'ok' : 'not-found', value.found ? Buffer.byteLength(value.content) : 0);
      } catch (error) {
        throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable', cause: error });
      }
      this.skillContentCache.set(key, { at: this.clock.now().getTime(), value });
      if (this.skillContentCache.size > 2_000) this.skillContentCache.delete(this.skillContentCache.keys().next().value!);
    }
    if (!value.found) throw skillNotFound();
    return { source: 'workspace', name: q.name, content: value.content, truncated: value.truncated, origin: 'workspace' };
  }

  async skills(p: Principal, sessionId: string, opts: { cacheMs?: number; hostOf?: (tenantId: string, instanceId: string) => Promise<string | undefined> } = {}): Promise<{ skills: { name: string; description: string; source: 'plugin' | 'workspace' | 'personal'; plugin?: string }[]; partial: boolean }> {
    const s = await this.get(p, sessionId);
    const cfg = this.config.personal;
    if (typeof cfg !== 'object' || this.pool.instanceClassOf(s.instanceId) !== 'personal') return { skills: [], partial: false };
    // Per instance START: a restart (and a rebuild, which clears the homes and quarantines project configuration) never
    // serves the previous start's list.
    const key = `${s.instanceId}\u0000${this.pool.readySinceOf(s.instanceId) ?? 0}\u0000${s.presetHash?.toString('hex') ?? s.purpose}`;
    this.sessionSkillKeys.delete(s.id);
    this.sessionSkillKeys.set(s.id, key);
    if (this.sessionSkillKeys.size > 10_000) this.sessionSkillKeys.delete(this.sessionSkillKeys.keys().next().value!);
    const hit = this.skillCache.get(key);
    if (hit && this.clock.now().getTime() - hit.at < (opts.cacheMs ?? 30_000)) return hit.value;
    const out: { name: string; description: string; source: 'plugin' | 'workspace' | 'personal'; plugin?: string }[] = [];
    const set = (await cfg.plugins?.resolve(s.tenantId, s.memberId, s.spaceId, s.purpose)) ?? [];
    for (const ref of set) for (const k of ref.skills) out.push({ name: cleanText(k.name, 128), description: cleanText(k.description, 1024), source: 'plugin', plugin: ref.root.name });
    let partial = false;
    try {
      const host = (await opts.hostOf?.(s.tenantId, s.instanceId)) ?? this.pool.personalLive(s.tenantId).find((r) => r.id === s.instanceId)?.hostId ?? undefined;
      if (host === undefined) throw new Error('host unknown');
      const cwd = s.presetHash ? `/presets/${s.presetHash.toString('hex').slice(0, 32)}` : `/data/ws/${s.tenantId}/${s.spaceId}/${s.memberId}/${s.purpose}`;
      const r = await this.pool.personalWorkspace(s.tenantId, s.instanceId, host, 'index-skills', cwd);
      for (const k of Array.isArray(r.skills) ? r.skills.slice(0, 200) : []) {
        const src = (k as { source?: unknown }).source === 'personal' ? 'personal' : 'workspace';
        out.push({ name: cleanText((k as { name?: unknown }).name, 128), description: cleanText((k as { description?: unknown }).description, 1024), source: src });
      }
      partial = r.partial === true;
    } catch (error) {
      this.log({ level: 'warn', event: 'session.skill-index-failed', tenantId: s.tenantId, sessionId: s.id, error: String(error) });
      partial = true;
    }
    const value = { skills: out.filter((k) => k.name !== ''), partial };
    this.skillCache.set(key, { at: this.clock.now().getTime(), value });
    return value;
  }

  /**
   * Owned, non-expired session in a space the member can still enter, or 404/403. Others' sessions are
   * indistinguishable from missing ones; leaving a space (or its suspension) ends access to its history.
   */
  async get(p: Principal, sessionId: string): Promise<SessionRecord> {
    const s = await this.owned(p, sessionId);
    await this.tenancy.assertCanEnterSpace(p, s.spaceId);
    return s;
  }

  /** Ownership only: closing must stay possible after access to the space ended. */
  private async owned(p: Principal, sessionId: string): Promise<SessionRecord> {
    const s = await this.store.get(p.tenantId, sessionId);
    // Spec 024 AC3: an executor's child session is not addressable (404 for its owner too).
    if (s === undefined || s.memberId !== p.memberId || (s.parentSessionId ?? null) !== null) throw new DomainError('not-found', '会话不存在');
    if (s.status === 'active' && s.expiresAt <= this.clock.now()) {
      await this.closeRecord(s, '会话已到期，请新建会话', 'system');
      return { ...s, status: 'closed' };
    }
    return s;
  }

  async list(p: Principal): Promise<SessionRecord[]> {
    const all = await this.store.listByMember(p.tenantId, p.memberId);
    const allowed = new Set<string>();
    for (const spaceId of new Set(all.map((s) => s.spaceId))) {
      if (await this.tenancy.assertCanEnterSpace(p, spaceId).then(() => true, () => false)) allowed.add(spaceId);
    }
    // Spec 056 P1: sessions opened by an evaluation run are not listed (a failed lookup hides nothing: display only).
    const hidden = this.listFilter === undefined ? new Set<string>() : await this.listFilter(p.tenantId, p.memberId).catch(() => new Set<string>());
    return all.filter((s) => allowed.has(s.spaceId) && (s.parentSessionId ?? null) === null && !hidden.has(s.id));
  }

  /** Whether an open event stream may keep running (re-checked on every heartbeat). */
  async canStillRead(p: Principal, sessionId: string): Promise<boolean> {
    return this.get(p, sessionId).then(() => true, () => false);
  }

  private driverFor(s: SessionRecord) {
    if (s.status === 'active' && (this.recovering.has(s.id) || this.pool.isRecovering(s.instanceId))) throw new DomainError('unavailable', '内核实例正在恢复，请稍后再试');
    const driver = this.pool.driverOf(s.instanceId);
    if (s.status !== 'active' || driver === undefined || s.kernelSessionId === null) throw new DomainError('conflict', s.status === 'interrupted' ? '会话已中断，请新建会话' : '会话已结束');
    return driver;
  }

  /**
   * Queues a message (serial per session, bounded). Resolves when the kernel finished the turn. Spec 052: `images` (≤ 5,
   * each ≤ 5 MiB, PNG / JPEG / WebP / GIF) go to the kernel only when its adapter declares `promptImages` and the running
   * instance accepts them (its model declares image input); they are stored encrypted before the turn is queued.
   */
  async prompt(p: Principal, sessionId: string, text: string, images: readonly ImageInput[] = []): Promise<{ queued: number }> {
    const s = await this.get(p, sessionId);
    if (text.trim() === '' && images.length === 0) throw new DomainError('invalid', '消息不能为空');
    const checked = checkImages(images);
    if (checked.length > 0) {
      const driver = this.driverFor(s);
      if (this.pool.capabilitiesOf(s.instanceId)?.promptImages !== true || driver.acceptsImages?.() !== true) throw new DomainError('invalid', '当前会话的模型不支持图片输入，请换用支持图片的模型或去掉图片', { publicCode: 'images-unsupported' });
      if (this.images === undefined) throw new DomainError('unavailable', '图片暂不可用');
    }
    const queued = await this.enqueue(s, text, undefined, {}, checked);
    if (queued === undefined) throw new DomainError('rate-limited', '消息排队已满，请稍后再发');
    return { queued };
  }

  /** Spec 052: one image of a session the caller may read (404 otherwise). */
  async image(p: Principal, sessionId: string, imageId: string): Promise<{ mimeType: string; bytes: Buffer }> {
    const s = await this.get(p, sessionId);
    const img = this.images === undefined ? undefined : await this.images.get(s.tenantId, s.id, imageId);
    if (img === undefined) throw new DomainError('not-found', '图片不存在');
    return img;
  }

  /**
   * Internal entry without a principal (spec 004: approval results). Queues the text like a user message when
   * the session is active; returns false when it is not, or when the queue is full.
   */
  async deliver(tenantId: string, sessionId: string, text: string, origin: 'approval' | 'executor', extra: { executorId?: string; mode?: string } = {}): Promise<boolean> {
    const s = await this.store.get(tenantId, sessionId);
    if (s === undefined || (s.parentSessionId ?? null) !== null || s.status !== 'active' || s.expiresAt <= this.clock.now() || this.recovering.has(s.id) || this.pool.driverOf(s.instanceId) === undefined) return false;
    return (await this.enqueue(s, text, origin, extra)) !== undefined;
  }

  /** Spec 024 AC23: the running turn of a session (id and source), undefined outside a turn. */
  turnOf(sessionId: string): { id: string; origin: 'human' | 'executor' } | undefined {
    return this.currentTurns.get(sessionId);
  }

  /** Serial per-session queue (bounded). Returns the queue depth, or undefined when full. */
  private async enqueue(s: SessionRecord, text: string, origin: 'approval' | 'executor' | undefined, extra: { executorId?: string; mode?: string } = {}, images: readonly CheckedImage[] = []): Promise<number | undefined> {
    const driver = this.driverFor(s);
    // Spec 020 M6: no message reaches the kernel unless its events can be encrypted (503 crypto-unavailable).
    await this.cryptoGate?.(s.tenantId);
    const q = this.queues.get(s.id) ?? { tail: Promise.resolve(), depth: 0 };
    if (q.depth >= (this.config.maxQueuedPrompts ?? 4)) return undefined;
    q.depth++;
    this.queues.set(s.id, q);
    try {
      // Spec 052: the images are stored (encrypted) before the event that references them.
      if (images.length > 0) await this.images!.put(s.tenantId, s.id, images);
      await this.events.append(s.tenantId, s.id, 'user.message', origin === undefined ? { text, ...(images.length === 0 ? {} : { images: images.map(imageRef) }) } : { text, origin, ...(extra.executorId === undefined ? {} : { executorId: extra.executorId }), ...(extra.mode === undefined ? {} : { mode: extra.mode }) });
    } catch (error) {
      q.depth--; // the slot was never used: do not leak it
      throw error;
    }
    if (s.title === null && origin === undefined && text.trim() !== '') await this.store.setTitle(s.tenantId, s.id, titleFrom(text)).catch(() => undefined);
    q.tail = q.tail
      .catch(() => undefined)
      // Security review L2: base64 only when the turn runs (a queued message holds the decoded bytes only).
      .then(() => this.runTurn(s, driver, text, origin === 'executor' ? 'executor' : 'human', images.map((i): PromptImage => ({ mimeType: i.mimeType, data: i.bytes.toString('base64') }))))
      // The reason is a recognised gateway refusal or a fixed kernel text, never the kernel's raw error detail.
      .catch(async (error: unknown) => {
        await this.events.append(s.tenantId, s.id, 'turn.failed', { message: turnFailureMessage(error) }).catch(() => undefined);
      })
      .finally(() => {
        q.depth--;
      });
    return q.depth;
  }

  /**
   * One kernel turn. On a personal instance (spec 039 design 9) the session's turn marker is written first (a failed
   * write does not start the turn), the turn is bounded to 30 minutes (cancelled, audited `session.turn-timeout`) and the
   * marker is cleared at the end together with the instance's `last_turn_ended_at`.
   */
  private async runTurn(s: SessionRecord, driver: KernelDriver, text: string, origin: 'human' | 'executor' = 'human', images: readonly PromptImage[] = []): Promise<void> {
    // Spec 052: the driver gets images only when there are any.
    const send = () => (images.length === 0 ? driver.prompt(s.kernelSessionId!, text) : driver.prompt(s.kernelSessionId!, text, images));
    const cfg = typeof this.config.personal === 'object' && personalHostClass(this.pool.instanceClassOf(s.instanceId)) ? this.config.personal : undefined;
    if (cfg === undefined) {
      // Spec 024 AC23 / security review M1: the turn (id, source) is kept in memory and, when configured, written as the
      // session's turn marker (a failed write does not start the turn), so the data plane sees an executor-opened turn.
      const shared = this.config.sharedTurns;
      let turnId: string | void = undefined;
      if (shared !== undefined) {
        try {
          turnId = await shared.begin(s.tenantId, s.id, origin);
        } catch (error) {
          this.log({ level: 'alert', event: 'session.turn-marker-failed', tenantId: s.tenantId, sessionId: s.id });
          throw error;
        }
      }
      this.currentTurns.set(s.id, { id: typeof turnId === 'string' ? turnId : crypto.randomUUID(), origin });
      try {
        await send();
      } finally {
        this.currentTurns.delete(s.id);
        if (shared !== undefined) await this.endTurn({ turns: shared }, s);
      }
      return;
    }
    try {
      const turnId = await cfg.turns.begin(s.tenantId, s.id, origin);
      this.currentTurns.set(s.id, { id: typeof turnId === 'string' ? turnId : crypto.randomUUID(), origin });
    } catch (error) {
      this.log({ level: 'alert', event: 'session.turn-marker-failed', tenantId: s.tenantId, sessionId: s.id });
      throw error;
    }
    const turnMs = cfg.turnTimeoutMs ?? 30 * 60_000;
    const timer = setTimeout(() => {
      void driver.cancel(s.kernelSessionId!).catch(() => undefined);
      void auditOrAlert(this.audit, { type: 'session.turn-timeout', tenantId: s.tenantId, actor: 'system', target: s.id, after: { sessionId: s.id } }, this.log);
    }, turnMs);
    timer.unref?.();
    this.turnDeadlines.set(s.id, new Date(this.clock.now().getTime() + turnMs));
    // Spec 040 AC14: the turn marker stays alive only while this server keeps refreshing it (turn_seen_at, 120 s window).
    const seen = cfg.turns.seen === undefined ? undefined : setInterval(() => void cfg.turns.seen!(s.tenantId, s.id).catch(() => this.log({ level: 'warn', event: 'session.turn-seen-failed', tenantId: s.tenantId, sessionId: s.id })), cfg.turnSeenIntervalMs ?? 60_000);
    seen?.unref?.();
    try {
      await send();
    } finally {
      clearTimeout(timer);
      if (seen !== undefined) clearInterval(seen);
      this.turnDeadlines.delete(s.id);
      this.currentTurns.delete(s.id);
      await this.endTurn(cfg, s);
    }
  }

  /**
   * Security review L4: the marker is cleared with retries; if it still cannot be cleared the session fails closed — its
   * credential is revoked and it is interrupted, so a stale marker can never open the tool gate for a later turn (the
   * database also bounds a marker to 30 minutes). Note: `clear_all_turn_markers` at start assumes one server process;
   * running several server replicas requires revisiting it (markers per process, roadmap 7.1).
   */
  private async endTurn(cfg: Pick<PersonalSessionConfig, 'turns' | 'turnRetryMs'>, s: SessionRecord): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await cfg.turns.end(s.tenantId, s.id, s.instanceId);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, cfg.turnRetryMs ?? 200 * (attempt + 1)));
      }
    }
    this.log({ level: 'alert', event: 'session.turn-marker-clear-failed', tenantId: s.tenantId, sessionId: s.id });
    await this.credentials.revokeSession(s.tenantId, s.id).catch(() => undefined);
    await this.store.setStatus(s.tenantId, s.id, 'interrupted').catch(() => undefined);
    await this.events.append(s.tenantId, s.id, 'session.interrupted', { reason: '会话状态无法保存，已中断，请新建会话' }).catch(() => undefined);
  }

  /** Called after a session closed (incl. sweep) or was interrupted; its terminal event is already written. */
  onSessionEnded(listener: (tenantId: string, sessionId: string) => Promise<void> | void): void {
    this.endedListeners.push(listener);
  }

  private async notifyEnded(tenantId: string, sessionId: string): Promise<void> {
    for (const listener of this.endedListeners) {
      try {
        await listener(tenantId, sessionId); // inside try: synchronous throws are caught too
      } catch (error) {
        this.log({ level: 'alert', event: 'session.ended-listener-failed', tenantId, sessionId, error: String(error) });
      }
    }
  }

  async cancel(p: Principal, sessionId: string): Promise<void> {
    const s = await this.get(p, sessionId);
    await this.driverFor(s).cancel(s.kernelSessionId!);
    // Spec 024 AC10: "停止" in the parent cascades to its running executors.
    for (const listener of this.cancelListeners) await Promise.resolve(listener(s.tenantId, s.id)).catch((error: unknown) => this.log({ level: 'alert', event: 'session.cancel-listener-failed', tenantId: s.tenantId, sessionId: s.id, error: String(error) }));
  }

  /** Called after the user cancelled a session's turn (spec 024: the executors of the session are cancelled too). */
  onSessionCancelled(listener: (tenantId: string, sessionId: string) => Promise<void> | void): void {
    this.cancelListeners.push(listener);
  }

  async close(p: Principal, sessionId: string): Promise<void> {
    const s = await this.owned(p, sessionId);
    if (s.status === 'closed') return;
    await this.closeRecord(s, '会话已关闭', p.memberId);
  }

  private async closeRecord(s: SessionRecord, reason: string, actor: string, code?: SystemCloseReason): Promise<void> {
    // Always takes effect (ADR-0016 exception): revoke + status commit; the audit rides in a savepoint.
    // Only the caller that actually moves the row to closed releases the slot (concurrent closes, expiry).
    // Revoke first, in its own transaction (it must not be rolled back with a failed status write).
    await this.credentials.revokeSession(s.tenantId, s.id);
    let breakGlassEnded: { id: string; reason: string } | undefined;
    const transitioned = await this.tx.inTenant(s.tenantId, async () => {
      if (!(await this.store.setStatus(s.tenantId, s.id, 'closed', [s.status]))) return false;
      await auditOrAlert(this.audit, { type: 'session.closed', tenantId: s.tenantId, actor, target: s.id, after: code === undefined ? { reason } : { reason, code } }, this.log);
      // Spec 017 AC14: break-glass ends with the session (exception path). A failure here must not keep the session
      // open: it is alerted and the sweep ends the record (the session is no longer active).
      if (this.breakGlass !== undefined) {
        try {
          breakGlassEnded = await this.breakGlass.endForSession(s.tenantId, s.id);
        } catch (error) {
          this.log({ level: 'alert', event: 'break-glass.end-failed', tenantId: s.tenantId, sessionId: s.id, error: String(error) });
        }
      }
      return true;
    });
    if (!transitioned) return;
    if (breakGlassEnded !== undefined) await this.breakGlass?.ended(s.tenantId, s.id, breakGlassEnded).catch(() => undefined);
    const driver = this.pool.driverOf(s.instanceId);
    if (driver && s.kernelSessionId && s.status === 'active') await driver.closeSession(s.kernelSessionId).catch(() => undefined);
    if (s.kernelSessionId) this.byKernelSession.delete(mapKey(s.instanceId, s.kernelSessionId));
    this.queues.delete(s.id);
    if (s.status === 'active') await this.pool.release(s.tenantId, s.instanceId);
    await this.events.append(s.tenantId, s.id, 'session.closed', { reason }).catch(() => undefined);
    this.events.forget(s.id);
    this.permissionWindows.delete(s.id);
    await this.notifyEnded(s.tenantId, s.id);
  }

  /**
   * Closes exactly these sessions (spec 017: the ones whose credentials a grant's end just revoked); later sessions are
   * untouched. Each close takes effect on its own; failures are alerted. Returns how many were closed.
   */
  async closeSessions(tenantId: string, sessionIds: readonly string[], reason: SystemCloseReason): Promise<number> {
    const text = SYSTEM_CLOSE_TEXT[reason];
    let closed = 0;
    for (const id of new Set(sessionIds)) {
      try {
        const s = await this.store.get(tenantId, id);
        if (s === undefined || (s.status !== 'active' && s.status !== 'starting') || (s.parentSessionId ?? null) !== null) continue;
        await this.closeRecord(s, text, 'system', reason === 'grant-ended' ? undefined : reason);
        closed++;
      } catch (error) {
        this.log({ level: 'alert', event: 'session.close-failed', tenantId, sessionId: id, error: String(error) });
      }
    }
    return closed;
  }

  /**
   * Closes active sessions that expired or whose member, space or tenant is no longer active (spec 003 AC4b):
   * frees their instance slots so drained instances can stop. Returns how many were closed.
   */
  async sweep(limit = 200): Promise<number> {
    if (this.sweepSource === undefined) return 0;
    let closed = 0;
    for (const item of await this.sweepSource.toClose(limit)) {
      try {
        const s = await this.store.get(item.tenantId, item.id);
        // Starting sessions too (spec 017 review L4): a member who lost access must not keep a session being opened.
        // Spec 024: an executor's child session is ended by the executor service only (it writes no events).
        if (s === undefined || (s.status !== 'active' && s.status !== 'starting') || (s.parentSessionId ?? null) !== null) continue;
        await this.closeRecord(s, item.reason === 'expired' ? '会话已到期，请新建会话' : '账号或空间已停用、或已无权进入该空间，会话已关闭', 'system');
        closed++;
      } catch (error) {
        this.log({ level: 'alert', event: 'session.sweep-failed', tenantId: item.tenantId, sessionId: item.id, error: String(error) });
      }
    }
    return closed;
  }

  startSweeper(intervalMs = 60_000): void {
    this.sweeper ??= setInterval(() => {
      this.sweep().catch((error: unknown) => this.log({ level: 'alert', event: 'session.sweep-failed', error: String(error) }));
    }, intervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /**
   * Admin: restart = drain (spec 003 AC9). The audit commits on its own first (spec 005 AC4): no audit, no drain.
   * Draining (process state, runtime-host calls) runs after the commit, never inside a transaction.
   */
  async restartInstance(p: Principal, instanceId: string): Promise<void> {
    authorize(p, 'instance.restart');
    if (!this.pool.owns(p.tenantId, instanceId)) throw new DomainError('not-found', '实例不存在');
    // Spec 039 AC11: a personal instance restarts with the current composition, data kept (audit first, fail closed).
    if (personalHostClass(this.pool.instanceClassOf(instanceId))) return this.restartPersonal(p, instanceId, 'admin');
    await this.audit.record({ type: 'instance.restart-requested', tenantId: p.tenantId, actor: p.memberId, target: instanceId });
    await this.pool.drain(p.tenantId, instanceId);
  }

  /** Spec 039 AC11: an administrator stops a personal instance of the tenant (data kept; audit first, fail closed). */
  async stopPersonalInstance(p: Principal, instanceId: string): Promise<void> {
    authorize(p, 'instance.restart');
    if (!this.pool.owns(p.tenantId, instanceId) || !personalHostClass(this.pool.instanceClassOf(instanceId))) throw new DomainError('not-found', '实例不存在');
    try {
      await this.audit.record({ type: 'instance.stopped', tenantId: p.tenantId, actor: p.memberId, target: instanceId, after: { instanceId, class: 'personal', by: 'admin' } });
    } catch {
      throw new DomainError('unavailable', '审计暂不可用，实例未停止');
    }
    await this.pool.stopPersonal(p.tenantId, instanceId);
  }

  /** Spec 039 AC11: a member restarts their own personal instance; an administrator any of the tenant's. */
  async restartPersonal(p: Principal, instanceId: string, by: 'admin' | 'member'): Promise<void> {
    // Spec 048 AC9: authorisation before the lookup (the same 403 for another tenant's and for a missing instance).
    if (by === 'admin') authorize(p, 'instance.restart');
    const own = this.pool.personalLive(p.tenantId).find((r) => r.id === instanceId);
    if (own === undefined || (by === 'member' && own.personal?.memberId !== p.memberId)) throw new DomainError('not-found', '实例不存在');
    try {
      await this.audit.record({ type: 'instance.restarted', tenantId: p.tenantId, actor: p.memberId, target: instanceId, after: { instanceId, class: 'personal', purpose: own.personal?.purpose, compositionHash: own.compositionHash?.toString('hex').slice(0, 12), domainOnly: own.domainOnly === true, hostId: own.hostId, by } });
    } catch {
      throw new DomainError('unavailable', '审计暂不可用，实例未重启');
    }
    // Spec 042 AC7: a member's restart applies plugin changes made since the last session start (installs, disables,
    // row disables). Reading the plugin set fails closed (no restart with a guessed composition).
    const cfg = this.config.personal;
    if (own.instanceClass === 'authoring') {
      // Spec 043: an authoring instance recomputes its own composition (trial set included); failures refuse.
      if (by === 'member') await this.recomposeAuthoring(p.tenantId, own.personal!.memberId, own.personal!.spaceId, instanceId);
    } else if (by === 'member' && typeof cfg === 'object' && cfg.plugins !== undefined) {
      await this.pool.refreshPersonalComposition(p.tenantId, instanceId, async (a) => {
        const { memberDisabledRows: _old, rowArchive: _oldMap, pluginConfigs: _oldConfigs, ...rest } = a;
        return { ...rest, ...(await this.personalCompositionInputs(cfg, a.tenantId, a.memberId, a.spaceId, a.purpose, a.kernelVersion)) };
      });
    }
    await this.pool.restartPersonal(p.tenantId, instanceId, by);
  }

  /** Admin: kernel version per space (gray upgrade entry, spec 003 AC8). */
  assertKernelVersion(p: Principal, version: string): void {
    authorize(p, 'space.kernel');
    if (this.kernels.resolve(version) === undefined) throw new DomainError('invalid', `内核版本 ${version} 不在支持矩阵中或未配置运行时`);
  }
}


type RunningComposition = Pick<PersonalAcquire, 'plugins' | 'kernelVersion' | 'dataDisabledRows'>;

/**
 * Spec 044 AC10 (kernel review M1): the data mounts of a new session come from the instance's RUNNING composition (its
 * plugins, kernel version and disabled data rows), never the requested one — a pending composition is not what the kernel
 * runs. No running composition: no mounts.
 */
export function runningDataMountsOf(running: RunningComposition | undefined): ReturnType<typeof dataMountsOf> {
  if (running === undefined || (running.dataDisabledRows ?? []).length === 0) return { mounts: [], conflicts: [] };
  return dataMountsOf(compositionArchivesOf(running.plugins ?? []), running.kernelVersion);
}

/** Kernel review L1: a resume keeps the recorded mounts the running composition still yields (drops, never adds). */
export function resumeDataMountsOf(recorded: readonly DataMount[], running: RunningComposition | undefined): DataMount[] {
  const now = runningDataMountsOf(running).mounts;
  return recorded.filter((r) => now.some((m) => m.mountId === r.mountId && m.archiveSha256 === r.archiveSha256 && m.server === r.server && m.installId === r.installId));
}

/** Spec 044: the composition's archives as `dataMountsOf` / `dataDisabledRowsOf` read them (market origin required). */
export function compositionArchivesOf(plugins: readonly PluginArchiveRef[]): CompositionArchive[] {
  return plugins.filter((p) => p.origin?.installId !== undefined).map((p) => ({
    installId: p.origin!.installId!, kind: p.kind ?? 'dsh', rootName: p.root.name, versionSource: p.origin!.source, versionId: p.origin!.versionId, archiveSha256: p.sha256,
    mcpServers: p.mcpServers ?? {}, ...(p.kind === 'data' ? { declaration: (p.dataDeclaration ?? null) as MountDeclaration | null, admittedKernels: p.dataAdmittedKernels ?? [] } : {}),
  }));
}
