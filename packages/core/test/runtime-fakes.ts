// In-memory ports and a controllable fake kernel channel for runtime-pool and session tests.
import type { KernelAdapter, KernelDriver, KernelProfile, LaunchPlan, StdioChannel } from '@guling/kernel-port';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { personalLimit, PersonalHostError, type PersonalHostHealth, type PersonalHosts, type PersonalLaunchSpec, type PersonalStore, type ReserveRequest, type ReserveResult, type InstructionFile } from '../src/index.ts';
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
  readonly permissionTools = this.inner.permissionTools;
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
  toolOrigin(name: string, policy: Parameters<KernelAdapter['toolOrigin']>[1]) {
    return this.inner.toolOrigin(name, policy);
  }
  /** Pool tests of personal compositions: plan them like a baseline one (the fake has no personal layer). */
  acceptPersonal = false;
  plan(r: Parameters<KernelAdapter['plan']>[0]) {
    return this.inner.plan(this.acceptPersonal ? { instanceId: r.instanceId, profile: r.profile } : r);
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
  /** Spec 024: a tenant-pinned executor host per version (runtime-dsh-exec); off by default. */
  executor = false;
  resolve(v: string, hostClass: HostClass = 'production') {
    if (v !== '1.0.0' && v !== '2.0.0') return undefined;
    if (hostClass === 'personal') return { adapter: this.adapter as KernelAdapter, host: 'personal' };
    if (hostClass === 'executor') return this.executor ? { adapter: this.adapter as KernelAdapter, host: `http://rh-exec-${v}` } : undefined;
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
    return this.versions().flatMap((v) => [{ host: `http://rh-${v}`, hostClass: 'production' as const }, ...(this.nonprod ? [{ host: `http://rh-np-${v}`, hostClass: 'nonprod' as const }] : []), ...(this.executor ? [{ host: `http://rh-exec-${v}`, hostClass: 'executor' as const }] : [])]);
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


/** In-memory personal hosts (spec 039): pin / recycle / launch with a data budget, observed by a fake supervisor. */
export class MemoryPersonalHosts implements PersonalHosts {
  state = new Map<string, { kernelVersion: string; pinned: string | null; instance: number; keyId: string; running: Map<string, TestChannel>; retained: Set<string>; budgetMiB: number; usedMiB: Map<string, number>; down: boolean; form: 'dev' | 'production' }>();
  launches: PersonalLaunchSpec[] = [];
  restarts: { id: string; spec: PersonalLaunchSpec | undefined }[] = [];
  removals: { id: string; keepData: boolean }[] = [];
  instructionWrites: { id: string; files: InstructionFile[] }[] = [];
  disks = new Map<string, Record<string, unknown>>();
  /** Every pin request that should lose a race (409). */
  pinConflicts = 0;
  hang = false;
  constructor(hosts: Record<string, string> = { 'runtime-dsh-p1': '1.0.0', 'runtime-dsh-p2': '1.0.0' }, budgetMiB = 4096) {
    for (const [id, v] of Object.entries(hosts)) this.state.set(id, { kernelVersion: v, pinned: null, instance: 1, keyId: `kid-${id}-1`, running: new Map(), retained: new Set(), budgetMiB, usedMiB: new Map(), down: false, form: 'dev' });
  }
  private h(id: string) {
    const h = this.state.get(id);
    if (h === undefined || h.down) throw new PersonalHostError('unavailable', 'host down');
    return h;
  }
  hosts() {
    return [...this.state].map(([hostId, h]) => ({ hostId, kernelVersion: h.kernelVersion }));
  }
  async health(id: string): Promise<PersonalHostHealth> {
    const h = this.h(id);
    return { sandbox: 'available', form: h.form, checks: { userns: h.form === 'production', yama: h.form === 'production', nsdelegate: h.form === 'production' }, draining: false, pinnedTenant: h.pinned, stampKeyId: h.keyId, stampPublicKey: `pem-${h.keyId}`, instances: h.running.size + h.retained.size };
  }
  async pin(id: string, tenantId: string) {
    const h = this.h(id);
    if (this.pinConflicts > 0) {
      this.pinConflicts--;
      throw new PersonalHostError('conflict', '409 already-pinned', 'already-pinned');
    }
    if (h.pinned !== null) throw new PersonalHostError('conflict', '409 already-pinned', 'already-pinned');
    if (h.running.size + h.retained.size > 0) throw new PersonalHostError('conflict', '409 host-not-empty', 'host-not-empty');
    h.pinned = tenantId;
    return { stampKeyId: h.keyId, stampPublicKey: `pem-${h.keyId}` };
  }
  async recycle(id: string) {
    const h = this.h(id);
    // Like the real host: refused while anything runs or any data is kept (the pool wipes retained data first).
    if (h.running.size + h.retained.size > 0) throw new PersonalHostError('conflict', '409 instances-running', 'instances-running');
    h.usedMiB.clear();
    h.pinned = null;
    h.instance++;
    h.keyId = `kid-${id}-${h.instance}`;
  }
  async launch(id: string, spec: PersonalLaunchSpec) {
    const h = this.h(id);
    if (this.hang) return new Promise<never>(() => undefined);
    if (h.pinned !== spec.tenantId) throw new PersonalHostError('conflict', '409 host-pinned-elsewhere', 'host-pinned-elsewhere');
    this.launches.push(spec);
    const already = h.usedMiB.get(spec.instanceId) ?? 0;
    const used = [...h.usedMiB.values()].reduce((a, b) => a + b, 0) - already;
    if (used + spec.quotaMiB > h.budgetMiB) throw new PersonalHostError('budget', '507 data-budget-exceeded');
    h.usedMiB.set(spec.instanceId, spec.quotaMiB);
    h.retained.delete(spec.instanceId);
    const disk = this.disks.get(spec.instanceId) ?? {};
    this.disks.set(spec.instanceId, disk);
    const c = new TestChannel(disk);
    h.running.set(spec.instanceId, c);
    return c;
  }
  async restart(id: string, instanceId: string, spec: PersonalLaunchSpec | undefined) {
    const h = this.h(id);
    this.restarts.push({ id: instanceId, spec });
    await h.running.get(instanceId)?.kill();
    const c = new TestChannel(this.disks.get(instanceId) ?? {});
    h.running.set(instanceId, c);
    return c;
  }
  async remove(id: string, instanceId: string, keepData: boolean) {
    const h = this.h(id);
    this.removals.push({ id: instanceId, keepData });
    await h.running.get(instanceId)?.kill();
    h.running.delete(instanceId);
    if (keepData) h.retained.add(instanceId);
    else {
      h.retained.delete(instanceId);
      h.usedMiB.delete(instanceId);
      this.disks.delete(instanceId);
    }
  }
  async removeRetained(id: string, instanceId: string) {
    if (this.h(id).running.has(instanceId)) throw new PersonalHostError('conflict', '409 instance-running', 'instance-running');
    await this.remove(id, instanceId, false);
  }
  async instructions(_id: string, instanceId: string, files: InstructionFile[]) {
    this.instructionWrites.push({ id: instanceId, files });
  }
  async supervisor(id: string) {
    return { instance: String(this.h(id).instance), clean: true };
  }
  async list(id: string) {
    const h = this.h(id);
    return [...[...h.running.keys()].map((instanceId) => ({ instanceId, dataRetained: false })), ...[...h.retained].map((instanceId) => ({ instanceId, dataRetained: true }))];
  }
}

interface PRow { id: string; tenantId: string; memberId: string; spaceId: string; purpose: string; hostId: string; status: string; dataRetained: boolean; updatedAt: Date; hash: Buffer; pending: boolean; startedAt: Date; lastTurnEndedAt: Date | null }

/** In-memory stand-in for the PostgreSQL personal store (quota, reuse of stopped rows, pins). */
export class MemoryPersonalStore implements PersonalStore {
  rows = new Map<string, PRow>();
  pins = new Map<string, { tenantId: string; supervisorInstance: string; keyId: string }>();
  settings = { tenantMax: 8, memberMax: 3, idleMinutes: 30, diskQuotaMiB: 512 };
  turns = new Set<string>();
  events: string[] = [];
  seq = 0;
  private readonly instances: MemoryInstances;
  constructor(instances: MemoryInstances) {
    this.instances = instances;
  }
  private live = (r: PRow) => ['starting', 'ready', 'draining'].includes(this.instances.rows.get(r.id)?.status ?? r.status);
  async reserve(q: ReserveRequest): Promise<ReserveResult> {
    const k = q.key;
    const same = [...this.rows.values()].filter((r) => r.tenantId === k.tenantId && r.memberId === k.memberId && r.spaceId === k.spaceId && r.purpose === k.purpose);
    const retained = same.find((r) => !this.live(r) && r.dataRetained && this.pins.get(r.hostId)?.tenantId === k.tenantId && this.instances.rows.get(r.id)?.kernelVersion === q.kernelVersion && q.versionHosts.includes(r.hostId));
    const settings = { ...this.settings };
    if (retained) {
      retained.status = 'starting';
      this.instances.rows.set(retained.id, { id: retained.id, tenantId: k.tenantId, routeKey: q.routeKey, kernelVersion: q.kernelVersion, dialect: q.dialect, host: retained.hostId, status: 'starting', activeSessions: 0, restarts: 0 });
      return { kind: 'reserved', instanceId: retained.id, hostId: retained.hostId, reused: true, quotaMiB: settings.diskQuotaMiB, settings };
    }
    const running = [...this.rows.values()].filter((r) => r.tenantId === k.tenantId && this.live(r));
    if (running.filter((r) => r.memberId === k.memberId).length >= settings.memberMax || running.length >= settings.tenantMax) throw personalLimit();
    const hosts = q.hosts.filter((h) => !q.exclude.has(h.hostId));
    const host = hosts[0];
    if (host === undefined) throw new PersonalHostError('conflict', 'no host');
    if (this.pins.get(host.hostId)?.tenantId !== k.tenantId) return { kind: 'needs-pin', hostId: host.hostId, recycle: this.pins.has(host.hostId) };
    const id = `pi-${(++this.seq).toString().padStart(4, '0')}`;
    this.rows.set(id, { id, tenantId: k.tenantId, memberId: k.memberId, spaceId: k.spaceId, purpose: k.purpose, hostId: host.hostId, status: 'starting', dataRetained: false, updatedAt: new Date(), hash: q.compositionHash, pending: false, startedAt: new Date(), lastTurnEndedAt: null });
    this.instances.rows.set(id, { id, tenantId: k.tenantId, routeKey: q.routeKey, kernelVersion: q.kernelVersion, dialect: q.dialect, host: host.hostId, status: 'starting', activeSessions: 0, restarts: 0 });
    return { kind: 'reserved', instanceId: id, hostId: host.hostId, reused: false, quotaMiB: settings.diskQuotaMiB, settings };
  }
  async overview() {
    const hosts = new Set([...this.pins.keys(), ...[...this.rows.values()].map((r) => r.hostId)]);
    return [...hosts].map((hostId) => ({ hostId, pinnedTenant: this.pins.get(hostId)?.tenantId ?? null, supervisorInstance: this.pins.get(hostId)?.supervisorInstance ?? null, running: [...this.rows.values()].filter((r) => r.hostId === hostId && this.live(r)).length, retained: [...this.rows.values()].filter((r) => r.hostId === hostId && !this.live(r) && r.dataRetained).length }));
  }
  async registerPin(hostId: string, tenantId: string, _pem: string, keyId: string, supervisorInstance: string) {
    const cur = this.pins.get(hostId);
    if (cur && cur.tenantId !== tenantId && cur.supervisorInstance === supervisorInstance) throw new Error('host-pinned-elsewhere');
    this.pins.set(hostId, { tenantId, supervisorInstance, keyId });
    this.events.push(`pinned:${hostId}:${tenantId}`);
  }
  private drop(hostId: string) {
    let n = 0;
    for (const r of this.rows.values()) if (r.hostId === hostId && (this.live(r) || r.dataRetained)) {
      r.status = 'stopped';
      r.dataRetained = false;
      this.instances.rows.get(r.id)!.status = 'stopped';
      n++;
    }
    this.pins.delete(hostId);
    return n;
  }
  private expect(hostId: string, tenant: string | null, sup: string | null) {
    const cur = this.pins.get(hostId);
    if ((cur?.tenantId ?? null) !== tenant || (cur?.supervisorInstance ?? null) !== sup) throw new Error('pin-changed');
  }
  async release(hostId: string, tenant: string | null, sup: string | null) {
    this.expect(hostId, tenant, sup);
    if ([...this.rows.values()].some((r) => r.hostId === hostId && this.live(r))) throw new Error('host-busy');
    this.events.push(`released:${hostId}`);
    return this.drop(hostId);
  }
  async unpin(hostId: string, tenant: string | null, sup: string | null) {
    this.expect(hostId, tenant, sup);
    this.events.push(`unpinned:${hostId}`);
    return this.drop(hostId);
  }
  async markStopped(_t: string, id: string, retained: boolean) {
    const r = this.rows.get(id);
    if (r) {
      r.status = 'stopped';
      r.dataRetained = retained;
      r.updatedAt = new Date();
    }
    const i = this.instances.rows.get(id);
    if (i) i.status = 'stopped';
  }
  async setPendingComposition(_t: string, id: string, pending: boolean) {
    this.rows.get(id)!.pending = pending;
  }
  async setComposition(_t: string, id: string, hash: Buffer) {
    const r = this.rows.get(id)!;
    r.hash = hash;
    r.pending = false;
  }
  async idleState(_t: string, id: string) {
    const r = this.rows.get(id);
    if (!r) return undefined;
    return { idleMinutes: this.settings.idleMinutes, lastTurnEndedAt: r.lastTurnEndedAt, startedAt: r.startedAt, anyTurnActive: this.turns.has(id) };
  }
  async retainedOnHost(t: string, hostId: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === t && r.hostId === hostId && r.dataRetained && !this.live(r)).toSorted((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime()).map((r) => ({ id: r.id, updatedAt: r.updatedAt }));
  }
  async evicted(_t: string, id: string) {
    this.rows.get(id)!.dataRetained = false;
    this.events.push(`evicted:${id}`);
  }
  async liveAcrossTenants() {
    return [...this.rows.values()].filter((r) => this.live(r)).map((r) => ({ tenantId: r.tenantId, id: r.id, hostId: r.hostId }));
  }
}
