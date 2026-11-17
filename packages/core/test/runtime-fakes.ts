// In-memory ports and a controllable fake kernel channel for runtime-pool and session tests.
import type { KernelAdapter, KernelDriver, KernelProfile, LaunchPlan, StdioChannel } from '@guling/kernel-port';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import type { ApprovalRecord, ApprovalStatus, ApprovalStore, ToolWriteRecord, ToolWriteStatus, ToolWriteStore, EventStore, InstanceRecord, InstanceStore, NewApproval, InstructionScope, InstructionStore, HostClass, KernelRegistry, RuntimeLauncher, SessionRecord, SessionStore, StoredEvent, WorkspaceFs } from '../src/index.ts';

/**
 * In-memory kernel channel. With a `disk`, it plays the fake kernel's placeholder process (ADR-0017): it reports the
 * sessions on disk at start and stores every `save` line, so an in-place restart that reuses the disk can resume.
 */
export class TestChannel implements StdioChannel {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  constructor(disk: Record<string, unknown> = {}) {
    this.readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'state', sessions: disk })}\n`));
      },
    });
    let buffer = '';
    this.writable = new WritableStream<Uint8Array>({
      write(chunk) {
        buffer += new TextDecoder().decode(chunk);
        for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
          const message = JSON.parse(buffer.slice(0, i)) as { type: string; session: { id: string } };
          buffer = buffer.slice(i + 1);
          if (message.type === 'save') disk[message.session.id] = structuredClone(message.session);
        }
      },
    });
  }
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
  /** Per-instance state directory contents: kept by relaunch, fresh on launch. */
  disks = new Map<string, Record<string, unknown>>();
  removed: string[] = [];
  failNext = false;
  /** In-place restarts: instance id and the plan's state dirs. */
  relaunches: { id: string; stateDirs: string[] }[] = [];
  failRelaunches = 0;
  failRemoves = 0;
  failList = false;
  async relaunch(_host: string, id: string, plan: LaunchPlan) {
    // Like runtime-host: a still-running process is stopped first.
    await this.channels.get(id)?.kill();
    this.plans.push(plan);
    this.relaunches.push({ id, stateDirs: [...plan.stateDirs] });
    if (this.failRelaunches > 0) {
      this.failRelaunches--;
      throw new Error('relaunch failed');
    }
    const c = new TestChannel(this.disks.get(id) ?? {});
    this.channels.set(id, c);
    return c;
  }
  async list() {
    if (this.failList) throw new Error('runtime-host unreachable');
    return [...this.channels.keys()].filter((id) => !this.removed.includes(id));
  }
  /** Every plan launched or relaunched, in order (spec 013: instance secrets must survive restarts). */
  plans: LaunchPlan[] = [];
  async launch(_host: string, plan: LaunchPlan) {
    this.plans.push(plan);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('runtime-host down');
    }
    const disk = {};
    this.disks.set(plan.instanceId, disk);
    const c = new TestChannel(disk);
    this.channels.set(plan.instanceId, c);
    return c;
  }
  async remove(_host: string, id: string) {
    if (this.failRemoves > 0) {
      this.failRemoves--;
      throw new Error('remove failed');
    }
    this.removed.push(id);
  }
}

/** Fake kernel whose drivers can be made to hang on health checks. */
export class HangableAdapter implements KernelAdapter {
  private readonly inner = new FakeKernelAdapter();
  readonly descriptor = this.inner.descriptor;
  readonly nativeTools = this.inner.nativeTools;
  hang = false;
  /** false: behave like a kernel without in-place recovery (spec 003 path). */
  resumable = true;
  connects = 0;
  get capabilities() {
    return { ...this.inner.capabilities, resume: this.resumable };
  }
  mountedToolName(m: string, t: string) {
    return this.inner.mountedToolName(m, t);
  }
  plan(r: Parameters<KernelAdapter['plan']>[0]) {
    return this.inner.plan(r);
  }
  async connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver> {
    this.connects++;
    const driver = await this.inner.connect(channel, profile);
    const original = driver.healthCheck!.bind(driver);
    driver.healthCheck = (ms: number) => (this.hang ? new Promise<void>(() => undefined) : original(ms));
    return driver;
  }
}

export class MemoryKernels implements KernelRegistry {
  adapter = new HangableAdapter();
  /** Adapter of the nonprod hosts (ADR-0043 trial pool); defaults to `adapter`, set to hang either class alone. */
  nonprodAdapter: HangableAdapter | undefined;
  /** false: no nonprod host is configured (trial sessions are unavailable, never placed on a production host). */
  nonprod = true;
  resolve(v: string, hostClass: HostClass = 'production') {
    if (v !== '1.0.0' && v !== '2.0.0') return undefined;
    if (hostClass === 'production') return { adapter: this.adapter as KernelAdapter, host: `http://rh-${v}` };
    return this.nonprod ? { adapter: (this.nonprodAdapter ?? this.adapter) as KernelAdapter, host: `http://rh-np-${v}`, modelGatewayUrl: 'http://gw-np/v1' } : undefined;
  }
  productionVersion() {
    return '1.0.0';
  }
  versions() {
    return ['1.0.0', '2.0.0'];
  }
  hosts() {
    return this.versions().flatMap((v) => [{ host: `http://rh-${v}`, hostClass: 'production' as const }, ...(this.nonprod ? [{ host: `http://rh-np-${v}`, hostClass: 'nonprod' as const }] : [])]);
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
  async setRestarts(_t: string, id: string, n: number) {
    const r = this.rows.get(id);
    if (r) r.restarts = n;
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
  /** Directory modification times (spec 036 cleanup); defaults to "now" when created. */
  mtimes = new Map<string, number>();
  atomicWrites = 0;
  async ensureDir(p: string) {
    this.dirs.add(p);
    if (!this.mtimes.has(p)) this.mtimes.set(p, Date.now());
  }
  async writeFile(p: string, c: string) {
    this.files.set(p, c);
  }
  async removeFile(p: string) {
    this.files.delete(p);
  }
  async readFile(p: string) {
    return this.files.get(p);
  }
  async writeFileAtomic(p: string, c: string) {
    this.atomicWrites++;
    this.files.set(p, c);
  }
  async listDirs(p: string) {
    const prefix = `${p.replace(/\/+$/, '')}/`;
    const names = new Set([...this.dirs].filter((d) => d.startsWith(prefix)).map((d) => d.slice(prefix.length).split('/')[0]!).filter((n) => n !== ''));
    return [...names].map((name) => ({ name, mtimeMs: this.mtimes.get(`${prefix}${name}`) ?? Date.now() }));
  }
  async removeDir(p: string) {
    for (const d of this.dirs) if (d === p || d.startsWith(`${p}/`)) this.dirs.delete(d);
    for (const f of this.files.keys()) if (f.startsWith(`${p}/`)) this.files.delete(f);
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

/** Tool-bus write records (spec 010); session fields come from the approvals fake, like the database join. */
export class MemoryToolWrites implements ToolWriteStore {
  rows = new Map<string, { tenantId: string; approvalId: string; connector: string; tool: string; args: Record<string, unknown>; status: ToolWriteStatus; result: string | null; updatedAt: number }>();
  private readonly approvals: MemoryApprovals;
  constructor(approvals: MemoryApprovals) {
    this.approvals = approvals;
  }
  async insert(tenantId: string, approvalId: string, w: { connector: string; tool: string; args: Record<string, unknown> }) {
    this.rows.set(approvalId, { tenantId, approvalId, ...w, status: 'awaiting', result: null, updatedAt: Date.now() });
  }
  async get(_t: string, id: string): Promise<ToolWriteRecord | undefined> {
    const r = this.rows.get(id);
    const a = this.approvals.rows.get(id);
    if (r === undefined || a === undefined) return undefined;
    const { updatedAt: _u, ...rest } = r;
    return { ...rest, sessionId: a.sessionId, memberId: a.memberId, spaceId: a.spaceId };
  }
  async transition(_t: string, id: string, from: readonly ToolWriteStatus[], to: ToolWriteStatus, result?: string) {
    const r = this.rows.get(id);
    if (r === undefined || !from.includes(r.status)) return false;
    Object.assign(r, { status: to, updatedAt: Date.now(), ...(result !== undefined ? { result } : {}) });
    return true;
  }
  /** Sweep source: everything in the status, regardless of age (tests set the age by hand). */
  async stale(status: 'approved' | 'executing') {
    return [...this.rows.values()].filter((r) => r.status === status).map((r) => ({ tenantId: r.tenantId, approvalId: r.approvalId }));
  }
}

