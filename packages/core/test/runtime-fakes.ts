// In-memory ports and a controllable fake kernel channel for runtime-pool and session tests.
import type { KernelAdapter, KernelDriver, KernelProfile, LaunchPlan, StdioChannel } from '@guling/kernel-port';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import type { ApprovalRecord, ApprovalStatus, ApprovalStore, EventStore, InstanceRecord, InstanceStore, NewApproval, InstructionScope, InstructionStore, KernelRegistry, RuntimeLauncher, SessionRecord, SessionStore, StoredEvent, WorkspaceFs } from '../src/index.ts';

export class TestChannel implements StdioChannel {
  readable = new ReadableStream<Uint8Array>();
  writable = new WritableStream<Uint8Array>();
  private resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  exited = new Promise<{ code: number | null; signal: string | null }>((r) => (this.resolveExit = r));
  crash(code = 1) {
    this.resolveExit({ code, signal: null });
  }
  async kill() {
    this.resolveExit({ code: null, signal: 'SIGTERM' });
  }
}

export class MemoryLauncher implements RuntimeLauncher {
  channels = new Map<string, TestChannel>();
  removed: string[] = [];
  failNext = false;
  async launch(_host: string, plan: LaunchPlan) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('runtime-host down');
    }
    const c = new TestChannel();
    this.channels.set(plan.instanceId, c);
    return c;
  }
  async remove(_host: string, id: string) {
    this.removed.push(id);
  }
}

/** Fake kernel whose drivers can be made to hang on health checks. */
export class HangableAdapter implements KernelAdapter {
  private readonly inner = new FakeKernelAdapter();
  readonly descriptor = this.inner.descriptor;
  readonly capabilities = this.inner.capabilities;
  readonly nativeTools = this.inner.nativeTools;
  hang = false;
  mountedToolName(m: string, t: string) {
    return this.inner.mountedToolName(m, t);
  }
  plan(r: Parameters<KernelAdapter['plan']>[0]) {
    return this.inner.plan(r);
  }
  async connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver> {
    const driver = await this.inner.connect(channel, profile);
    const original = driver.healthCheck!.bind(driver);
    driver.healthCheck = (ms: number) => (this.hang ? new Promise<void>(() => undefined) : original(ms));
    return driver;
  }
}

export class MemoryKernels implements KernelRegistry {
  adapter = new HangableAdapter();
  resolve(v: string) {
    return v === '1.0.0' || v === '2.0.0' ? { adapter: this.adapter as KernelAdapter, host: `http://rh-${v}` } : undefined;
  }
  productionVersion() {
    return '1.0.0';
  }
  versions() {
    return ['1.0.0', '2.0.0'];
  }
}

export class MemoryInstances implements InstanceStore {
  rows = new Map<string, InstanceRecord>();
  async insert(r: InstanceRecord) {
    this.rows.set(r.id, { ...r });
  }
  async setStatus(_t: string, id: string, status: InstanceRecord['status']) {
    const r = this.rows.get(id);
    if (r) r.status = status;
  }
  async setSessions(_t: string, id: string, n: number) {
    const r = this.rows.get(id);
    if (r) r.activeSessions = n;
  }
  async list(t: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === t);
  }
  async liveAcrossTenants() {
    return [...this.rows.values()].filter((r) => ['starting', 'ready', 'draining'].includes(r.status)).map((r) => ({ tenantId: r.tenantId, id: r.id, host: r.host }));
  }
}

export class MemorySessions implements SessionStore {
  rows = new Map<string, SessionRecord>();
  async insert(r: Omit<SessionRecord, 'createdAt' | 'expiresAt' | 'kernelSessionId' | 'status' | 'title'>) {
    const rec: SessionRecord = { ...r, kernelSessionId: null, status: 'starting', title: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 7 * 86400_000) };
    this.rows.set(r.id, rec);
    return rec;
  }
  async activate(_t: string, id: string, k: string) {
    const row = this.rows.get(id)!;
    if (row.status !== 'starting') return false;
    Object.assign(row, { kernelSessionId: k, status: 'active' });
    return true;
  }
  async setStatus(_t: string, id: string, status: SessionRecord['status'], from?: SessionRecord['status'][]) {
    const row = this.rows.get(id)!;
    if (from !== undefined && !from.includes(row.status)) return false;
    row.status = status;
    return true;
  }
  async setTitle(_t: string, id: string, title: string) {
    this.rows.get(id)!.title = title;
  }
  async get(t: string, id: string) {
    const r = this.rows.get(id);
    return r && r.tenantId === t ? { ...r } : undefined;
  }
  async listByMember(t: string, m: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === t && r.memberId === m);
  }
  async activeOnInstance(t: string, i: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === t && r.instanceId === i && r.status === 'active');
  }
}

export class MemoryEvents implements EventStore {
  rows: (StoredEvent & { sessionId: string })[] = [];
  async append(_t: string, sessionId: string, type: string, payload: Record<string, unknown>) {
    const seq = this.rows.filter((r) => r.sessionId === sessionId).length + 1;
    const e = { seq, type, payload, at: new Date().toISOString(), sessionId };
    this.rows.push(e);
    return e;
  }
  async after(_t: string, sessionId: string, seq: number, limit: number) {
    return this.rows.filter((r) => r.sessionId === sessionId && r.seq > seq).slice(0, limit);
  }
}

export class MemoryInstructions implements InstructionStore {
  rows = new Map<string, string>();
  async get(t: string, s: InstructionScope, id: string) {
    return this.rows.get(`${t}/${s}/${id}`);
  }
  async put(t: string, s: InstructionScope, id: string, c: string) {
    this.rows.set(`${t}/${s}/${id}`, c);
  }
}

export class MemoryFs implements WorkspaceFs {
  dirs = new Set<string>();
  files = new Map<string, string>();
  async ensureDir(p: string) {
    this.dirs.add(p);
  }
  async writeFile(p: string, c: string) {
    this.files.set(p, c);
  }
  async removeFile(p: string) {
    this.files.delete(p);
  }
}

export class MemoryApprovals implements ApprovalStore {
  rows = new Map<string, ApprovalRecord>();
  failInsert = false;
  /** Session ids treated as ended (the database checks the sessions table). */
  ended = new Set<string>();
  async insert(a: NewApproval, maxPending: number) {
    if (this.failInsert) throw new Error('db down');
    if (this.ended.has(a.sessionId)) return 'session-ended' as const;
    if ([...this.rows.values()].filter((r) => r.sessionId === a.sessionId && r.status === 'pending').length >= maxPending) return 'limit' as const;
    const r: ApprovalRecord = { ...a, status: 'pending', answer: null, decidedBy: null, createdAt: new Date(), decidedAt: null };
    this.rows.set(a.id, r);
    return { ...r };
  }
  async get(_t: string, id: string) {
    const r = this.rows.get(id);
    return r && { ...r };
  }
  async listByMember(_t: string, memberId: string, status: ApprovalStatus, limit: number) {
    return [...this.rows.values()].filter((r) => r.memberId === memberId && r.status === status).slice(0, limit);
  }
  async resolve(_t: string, id: string, status: ApprovalStatus, decidedBy: string | null, answer: string | null, beforeDeadline = false) {
    const r = this.rows.get(id);
    if (r === undefined || r.status !== 'pending') return undefined;
    if (beforeDeadline && r.expiresAt <= new Date()) return undefined;
    Object.assign(r, { status, decidedBy, answer, decidedAt: new Date() });
    return { ...r };
  }
  async reopen(_t: string, id: string, from: ApprovalStatus) {
    const r = this.rows.get(id);
    if (r === undefined || r.status !== from) return false;
    Object.assign(r, { status: 'pending', decidedBy: null, answer: null, decidedAt: null });
    return true;
  }
  async cancelForSession(_t: string, sessionId: string) {
    const out: ApprovalRecord[] = [];
    for (const r of this.rows.values()) {
      if (r.sessionId === sessionId && r.status === 'pending') {
        Object.assign(r, { status: 'cancelled', decidedAt: new Date() });
        out.push({ ...r });
      }
    }
    return out;
  }
}
