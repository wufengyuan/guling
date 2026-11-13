// Session proxy (spec 003 AC4–AC7): ownership, per-session queue, credentials, kernel event persistence.
import type { HarnessEvent, KernelProfile, ToolMount } from '@guling/kernel-port';
import { authorize, type Principal } from './authz.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialService } from './credentials.ts';
import { DomainError } from './errors.ts';
import type { KernelRegistry, RuntimePool } from './runtime-pool.ts';
import type { TenancyService } from './tenancy.ts';
import type { WorkspaceService } from './workspace.ts';

export type Purpose = 'clinical' | 'qc_audit' | 'research';
export type SessionStatus = 'starting' | 'active' | 'interrupted' | 'closed';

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
}

export interface SessionStore {
  insert(r: Omit<SessionRecord, 'createdAt' | 'expiresAt' | 'kernelSessionId' | 'status' | 'title'>): Promise<SessionRecord>;
  activate(tenantId: string, id: string, kernelSessionId: string): Promise<void>;
  setStatus(tenantId: string, id: string, status: SessionStatus): Promise<void>;
  setTitle(tenantId: string, id: string, title: string): Promise<void>;
  get(tenantId: string, id: string): Promise<SessionRecord | undefined>;
  listByMember(tenantId: string, memberId: string): Promise<SessionRecord[]>;
  activeOnInstance(tenantId: string, instanceId: string): Promise<SessionRecord[]>;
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

/** Persist-then-publish event log with in-process subscribers (single server replica, spec 003). */
export class EventLog {
  private readonly store: EventStore;
  private readonly subscribers = new Map<string, Set<(e: StoredEvent) => void>>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(store: EventStore) {
    this.store = store;
  }

  /** Appends serially per session so sequence numbers stay gap-free and ordered. */
  append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const event = await this.store.append(tenantId, sessionId, type, payload);
        for (const fn of this.subscribers.get(sessionId) ?? []) fn(event);
        return event;
      });
    this.chains.set(sessionId, next);
    return next;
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

  after(tenantId: string, sessionId: string, seq: number, limit = 500): Promise<StoredEvent[]> {
    return this.store.after(tenantId, sessionId, seq, limit);
  }
}

export interface SessionConfig {
  /** Builds the kernel profile for a space (model gateway, models…). */
  profileFor(tenantId: string, spaceId: string): Promise<KernelProfile>;
  /** Space kernel version (defaults to the support matrix production version). */
  kernelVersionFor(tenantId: string, spaceId: string): Promise<string>;
  /** Tool bus mounted into every session (undefined until step 3.1). */
  toolBusUrl?: string;
  credentialHeader: string;
  maxQueuedPrompts?: number;
}

const PURPOSES: Purpose[] = ['clinical', 'qc_audit', 'research'];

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
  /** kernel session id → Guling session (kernel events carry only the kernel id). */
  private readonly byKernelSession = new Map<string, { tenantId: string; sessionId: string }>();
  private readonly queues = new Map<string, { tail: Promise<unknown>; depth: number }>();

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
  }) {
    this.pool = deps.pool;
    this.kernels = deps.kernels;
    this.tenancy = deps.tenancy;
    this.workspace = deps.workspace;
    this.credentials = deps.credentials;
    this.store = deps.store;
    this.events = deps.events;
    this.config = deps.config;
    this.clock = deps.clock ?? systemClock;
    this.pool.onKernelEvent((_instanceId, event) => void this.onKernelEvent(event));
    this.pool.onInstanceFailure((tenantId, instanceId) => this.interruptInstance(tenantId, instanceId));
  }

  private async onKernelEvent(event: HarnessEvent): Promise<void> {
    if (event.sessionId === '*') return;
    const target = this.byKernelSession.get(event.sessionId);
    if (target === undefined) return;
    const { type, sessionId: _kernelId, ...payload } = event;
    await this.events.append(target.tenantId, target.sessionId, type, payload as Record<string, unknown>).catch(() => undefined);
  }

  private async interruptInstance(tenantId: string, instanceId: string): Promise<void> {
    for (const s of await this.store.activeOnInstance(tenantId, instanceId)) {
      await this.store.setStatus(tenantId, s.id, 'interrupted');
      await this.credentials.revokeSession(tenantId, s.id);
      if (s.kernelSessionId) this.byKernelSession.delete(s.kernelSessionId);
      await this.events.append(tenantId, s.id, 'session.interrupted', { reason: '内核实例异常，会话已中断，请新建会话' }).catch(() => undefined);
    }
  }

  async create(p: Principal, input: { spaceId: string; purpose: Purpose; preset?: string }): Promise<SessionRecord> {
    if (!PURPOSES.includes(input.purpose)) throw new DomainError('invalid', '用途不正确');
    await this.tenancy.assertCanEnterSpace(p, input.spaceId);
    const workingDirectory = await this.workspace.prepare(p.tenantId, input.spaceId, p.memberId);
    const kernelVersion = await this.config.kernelVersionFor(p.tenantId, input.spaceId);
    const profile = await this.config.profileFor(p.tenantId, input.spaceId);
    const { instanceId, driver } = await this.pool.acquire(p.tenantId, kernelVersion, profile);
    let record: SessionRecord | undefined;
    let kernelSessionId: string | undefined;
    try {
      record = await this.store.insert({ id: crypto.randomUUID(), tenantId: p.tenantId, spaceId: input.spaceId, memberId: p.memberId, instanceId, purpose: input.purpose, preset: input.preset ?? null });
      const credential = await this.credentials.issue({ tenantId: p.tenantId, memberId: p.memberId, spaceId: input.spaceId, sessionId: record.id, instanceId, parentSessionId: null });
      const toolMounts: ToolMount[] = this.config.toolBusUrl ? [{ name: 'guling', url: this.config.toolBusUrl, headers: { [this.config.credentialHeader]: credential } }] : [];
      kernelSessionId = (await driver.openSession({ workingDirectory, toolMounts })).sessionId;
      this.byKernelSession.set(kernelSessionId, { tenantId: p.tenantId, sessionId: record.id });
      await this.store.activate(p.tenantId, record.id, kernelSessionId);
      await this.events.append(p.tenantId, record.id, 'session.started', { purpose: input.purpose, kernelVersion });
      return { ...record, kernelSessionId, status: 'active' };
    } catch (error) {
      // Leave nothing half-created: close the kernel session, revoke the credential, free the slot.
      if (kernelSessionId) await driver.closeSession(kernelSessionId).catch(() => undefined);
      if (record) {
        await this.credentials.revokeSession(p.tenantId, record.id).catch(() => undefined);
        await this.store.setStatus(p.tenantId, record.id, 'closed').catch(() => undefined);
      }
      await this.pool.release(p.tenantId, instanceId);
      throw error instanceof DomainError ? error : new DomainError('unavailable', '会话创建失败，请稍后再试');
    }
  }

  /** Owned, non-expired session or 404 (others' sessions are indistinguishable from missing ones). */
  async get(p: Principal, sessionId: string): Promise<SessionRecord> {
    const s = await this.store.get(p.tenantId, sessionId);
    if (s === undefined || s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在');
    if (s.status === 'active' && s.expiresAt <= this.clock.now()) {
      await this.closeRecord(s, '会话已到期，请新建会话');
      return { ...s, status: 'closed' };
    }
    return s;
  }

  list(p: Principal): Promise<SessionRecord[]> {
    return this.store.listByMember(p.tenantId, p.memberId);
  }

  private driverFor(s: SessionRecord) {
    const driver = this.pool.driverOf(s.instanceId);
    if (s.status !== 'active' || driver === undefined || s.kernelSessionId === null) throw new DomainError('conflict', s.status === 'interrupted' ? '会话已中断，请新建会话' : '会话已结束');
    return driver;
  }

  /** Queues a message (serial per session, bounded). Resolves when the kernel finished the turn. */
  async prompt(p: Principal, sessionId: string, text: string): Promise<{ queued: number }> {
    const s = await this.get(p, sessionId);
    await this.tenancy.assertCanEnterSpace(p, s.spaceId);
    const driver = this.driverFor(s);
    const q = this.queues.get(sessionId) ?? { tail: Promise.resolve(), depth: 0 };
    if (q.depth >= (this.config.maxQueuedPrompts ?? 4)) throw new DomainError('rate-limited', '消息排队已满，请稍后再发');
    q.depth++;
    this.queues.set(sessionId, q);
    await this.events.append(p.tenantId, sessionId, 'user.message', { text });
    if (s.title === null) await this.store.setTitle(p.tenantId, sessionId, text.slice(0, 40)).catch(() => undefined);
    q.tail = q.tail
      .catch(() => undefined)
      .then(() => driver.prompt(s.kernelSessionId!, text))
      .catch(async () => {
        await this.events.append(p.tenantId, sessionId, 'turn.failed', { message: '本轮处理失败' }).catch(() => undefined);
      })
      .finally(() => {
        q.depth--;
      });
    return { queued: q.depth };
  }

  async cancel(p: Principal, sessionId: string): Promise<void> {
    const s = await this.get(p, sessionId);
    await this.driverFor(s).cancel(s.kernelSessionId!);
  }

  async close(p: Principal, sessionId: string): Promise<void> {
    const s = await this.get(p, sessionId);
    if (s.status === 'closed') return;
    await this.closeRecord(s, '会话已关闭');
  }

  private async closeRecord(s: SessionRecord, reason: string): Promise<void> {
    await this.credentials.revokeSession(s.tenantId, s.id);
    const driver = this.pool.driverOf(s.instanceId);
    if (driver && s.kernelSessionId && s.status === 'active') await driver.closeSession(s.kernelSessionId).catch(() => undefined);
    if (s.kernelSessionId) this.byKernelSession.delete(s.kernelSessionId);
    await this.store.setStatus(s.tenantId, s.id, 'closed');
    if (s.status === 'active') await this.pool.release(s.tenantId, s.instanceId);
    await this.events.append(s.tenantId, s.id, 'session.closed', { reason }).catch(() => undefined);
  }

  /** Admin: kernel version per space (gray upgrade entry, spec 003 AC8). */
  assertKernelVersion(p: Principal, version: string): void {
    authorize(p, 'space.kernel');
    if (this.kernels.resolve(version) === undefined) throw new DomainError('invalid', `内核版本 ${version} 不在支持矩阵中或未配置运行时`);
  }
}
