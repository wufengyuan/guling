// Spec 023 AC3–AC6, AC8, AC15, AC16 (REQ-DP-004, REQ-APR-001, REQ-TEN-005/006/007, REQ-AUD-001, NFR-SEC-001/003): the reveal
// service in the data plane, with in-memory stand-ins for the context, disclosures, mappings, writes and audit. The real
// HandleService (handles DEK series, HMAC check) and the real RevealLimiter are used. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HandleKeyring, testSuite } from '@guling/crypto';
import {
  dataPlugins, HandleService, RevealError, RevealLimiter, RevealService, rulePdp, TenantKeyring,
  type AuditEvent, type DisclosureRow, type DisclosureWrite, type HandleRow, type HandleStore, type Pdp, type RevealContext, type RevealDataToolSource, type ToolDescriptor,
} from '../src/index.ts';
import { MemoryDekStore, MemoryDekWrapper } from './envelope-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const S = '55555555-5555-4555-8555-555555555555';
const S2 = '66666666-6666-4666-8666-666666666666';
const APPROVAL = '77777777-7777-4777-8777-777777777777';
const GRANT = '88888888-8888-4888-8888-888888888888';
const BG = '99999999-9999-4999-8999-999999999999';
const HOUR = 3_600_000;

const TOOLS: ToolDescriptor[] = [
  { name: 'his_patient_find', connector: 'his', tool: 'patient_find', title: '患者', kind: 'read', level: 'L3', fieldLevels: { 'items[].bed': 'L2' }, identifiers: { 'items[].mrn': 'patient' }, handleParams: { query: 'patient' } },
  { name: 'his_order_create', connector: 'his', tool: 'order_create', title: '医嘱', kind: 'write', level: 'L2', handleParams: { patient: 'patient' } },
  { name: 'lis_sample_find', connector: 'lis', tool: 'sample_find', title: '标本', kind: 'read', level: 'L2', identifiers: { 'items[].sample': 'sample' } },
];

class Store implements HandleStore {
  rows = new Map<string, HandleRow>();
  disc: (DisclosureRow & { sessionId: string; lastAt: number })[] = [];
  loads = 0;
  failDisclosures = false;
  failLoad = false;
  private readonly clock: { t: number };
  constructor(clock: { t: number }) {
    this.clock = clock;
  }
  async scheme() {
    return testSuite().handleScheme;
  }
  async disclose(_t: string, d: DisclosureWrite) {
    for (const h of d.handles) {
      const key = (x: DisclosureRow & { sessionId: string }) => x.sessionId === d.sessionId && x.handle === h && x.connector === d.connector && x.tool === d.tool && x.scope === d.scope && x.identifyingArgs === d.identifyingArgs;
      const found = this.disc.find(key);
      if (found) found.lastAt = this.clock.t;
      else this.disc.push({ sessionId: d.sessionId, handle: h, connector: d.connector, tool: d.tool, scope: d.scope, identifyingArgs: d.identifyingArgs, grantId: d.grantId ?? null, breakGlassId: d.breakGlassId ?? null, lastAt: this.clock.t });
    }
  }
  async save(_t: string, rows: HandleRow[]) {
    const inserted: string[] = [];
    const existing: HandleRow[] = [];
    for (const r of rows) {
      const f = this.rows.get(r.handle);
      if (f) existing.push(f);
      else {
        this.rows.set(r.handle, r);
        inserted.push(r.handle);
      }
    }
    return { existing, inserted };
  }
  async load(_t: string, handles: string[]) {
    this.loads++;
    if (this.failLoad) throw new Error('db down');
    return handles.flatMap((h) => (this.rows.has(h) ? [this.rows.get(h)!] : []));
  }
  async disclosures(_t: string, sessionId: string, handles: string[]) {
    if (this.failDisclosures) throw new Error('db down');
    return this.disc.filter((d) => d.sessionId === sessionId && handles.includes(d.handle) && d.lastAt > this.clock.t - 24 * HOUR).map(({ sessionId: _s, lastAt: _l, ...r }) => r);
  }
}

function ctxOf(over: Partial<RevealContext> = {}): RevealContext {
  return {
    sessionMemberId: M, spaceId: 'sp', active: true, parentSessionId: null, rootEvidence: true, sessionKind: 'standard', presetKind: null, instanceClass: 'personal', instanceTrial: false, evaluation: false,
    purpose: 'clinical', roles: ['doctor'], config: { toolAllowlist: { doctor: ['his_patient_find', 'his_order_create', 'lis_sample_find'] }, defaultScope: 'own', breakGlassMaxMinutes: 60 }, presetTools: null,
    regularMember: true, grantId: null, breakGlass: null, turnStartedAt: null, ...over,
  };
}

async function setup(o: { ctx?: Partial<RevealContext>; pdp?: Pdp; dataTools?: RevealDataToolSource } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const store = new Store(clock);
  const deks = new TenantKeyring({ purpose: 'handles', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('handles'), canCreate: true, checkTenantStatus: true });
  const handles = new HandleService({ keyring: new HandleKeyring(randomBytes(32)), deks, store });
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const state = {
    ctx: ctxOf(o.ctx) as RevealContext | undefined,
    tools: [...TOOLS],
    write: { sessionId: S, createdAt: clock.t, connector: 'his', tool: 'order_create', args: {} as Record<string, unknown> } as unknown,
    lastUserMessage: clock.t as number | undefined,
    failAudit: new Set<string>(),
    failContext: false,
  };
  const budget = { rows: [] as unknown[], async record() {}, async snapshot() { return []; }, async purge() { return 0; } };
  const limiter = new RevealLimiter({ store: budget, clock: { now: () => new Date(clock.t) } });
  const svc = new RevealService({
    contexts: { load: async (_t, _m, sessionId) => {
      if (state.failContext) throw new Error('db down');
      return sessionId === S || sessionId === S2 ? state.ctx : undefined;
    } },
    writes: { load: async (_t, member, id) => (id !== APPROVAL || member !== M ? 'not-found' : (state.write as never)) },
    store,
    handles,
    tools: (_t, _s, connector, tool) => state.tools.find((x) => x.connector === connector && x.tool === tool),
    ...(o.dataTools ? { dataTools: o.dataTools } : {}),
    humanTurns: { lastUserMessageAt: async () => state.lastUserMessage },
    limiter,
    audit: { record: (e) => {
      if (state.failAudit.has(e.type)) throw new Error('audit down');
      audits.push(e);
    } },
    ...(o.pdp ? { pdp: o.pdp } : {}),
    log: (e) => void logs.push(e),
    clock: { now: () => new Date(clock.t) },
  });
  /** Mints a mapping for `raw` and (optionally) discloses it to `session` like the tool bus would. */
  const mint = async (raw: string, d: Partial<DisclosureWrite> & { disclose?: boolean } = {}) => {
    const connector = d.connector ?? 'his';
    const c = await handles.collector(T, connector, d.disclose === false ? undefined : { sessionId: d.sessionId ?? S, tool: d.tool ?? 'patient_find', scope: d.scope ?? 'own', identifyingArgs: d.identifyingArgs ?? false, ...(d.breakGlassId ? { breakGlassId: d.breakGlassId } : {}), ...(d.grantId ? { grantId: d.grantId } : {}) });
    const h = c.handle(d.handles?.[0] ?? 'patient', raw);
    await handles.disclose(T, await c.flush([h]));
    return h;
  };
  const reveal = (hs: string[], sessionId = S, memberId = M) => svc.inSession({ tenantId: T, memberId, sessionId, handles: hs });
  const forApproval = (memberId = M) => svc.forApproval({ tenantId: T, memberId, approvalId: APPROVAL });
  const ofType = (type: string) => audits.filter((a) => a.type === type).map((a) => a.after as Record<string, unknown>);
  return { svc, store, handles, audits, logs, state, clock, mint, reveal, forApproval, ofType, limiter };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof RevealError ? e.code : `other:${String(e)}`;
  }
};

describe('REQ-DP-004 会话内显示（规格 023 AC3）', () => {
  it('REQ-DP-004 会话内显示授权：第 1–6 条逐条失败即不显示、原因码、未知与未披露同码、多条披露任一通过、24 小时边界严格（23:59 可显示、24:00 不可）、按原调用 identifyingArgs 重判、工具已变为写工具即 not-permitted', async () => {
    const s = await setup();
    const a = await s.mint('SYN00000001');
    const r = await s.reveal([a]);
    expect(r).toEqual({ results: [{ handle: a, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }], hideAfterSeconds: 120 });

    // 1. Another member's session, an unknown session → not-found (same code); audited as denied.
    expect(await code(s.reveal([a], S, OTHER))).toBe('not-found');
    expect(await code(s.reveal([a], '00000000-0000-4000-8000-000000000000'))).toBe('not-found');
    // 2. Cannot enter the space now → reveal-forbidden.
    s.state.ctx = ctxOf({ active: false });
    expect(await code(s.reveal([a]))).toBe('reveal-forbidden');
    s.state.ctx = ctxOf();

    // 4. Unknown and undisclosed handles share not-disclosed; disclosed to another session is undisclosed here.
    const elsewhere = await s.mint('SYN00000002', { sessionId: S2 });
    const unknown = `h_${'a'.repeat(20)}`;
    const r4 = await s.reveal([elsewhere, unknown]);
    expect(r4.results.map((x) => x.reason)).toEqual(['not-disclosed', 'not-disclosed']);
    expect(JSON.stringify(r4)).not.toContain('SYN00000002');

    // Window: strictly within 24 hours of the last disclosure.
    s.clock.t += 24 * HOUR - 60_000;
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    s.clock.t += 60_000;
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-disclosed');

    // A fresh disclosure moves last_at forward again.
    await s.mint('SYN00000001');
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');

    // 5. Tool removed from the allowlist → not-permitted; tool now a write → not-permitted; tool gone → not-permitted.
    s.state.ctx = ctxOf({ config: { toolAllowlist: { doctor: [] }, defaultScope: 'own' } });
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    s.state.ctx = ctxOf();
    s.state.tools = TOOLS.map((t) => (t.name === 'his_patient_find' ? { ...t, kind: 'write' } : t));
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    s.state.tools = TOOLS.filter((t) => t.name !== 'his_patient_find');
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    s.state.tools = TOOLS.map((t) => (t.name === 'his_patient_find' ? { ...t, identifiers: {} } : t));
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    s.state.tools = [...TOOLS];

    // Re-judged with the original call's identifyingArgs (L3).
    const seen: boolean[] = [];
    const p = await setup({ pdp: (i) => (seen.push(i.identifyingArgs), rulePdp(i)) });
    const b = await p.mint('SYN00000003', { identifyingArgs: true });
    await p.reveal([b]);
    expect(seen).toEqual([true]);

    // Several disclosures of one handle: any passing row suffices.
    const q = await setup();
    const c = await q.mint('SYN00000004', { tool: 'gone_tool' });
    expect((await q.reveal([c])).results[0]!.reason).toBe('not-permitted');
    await q.mint('SYN00000004', { tool: 'patient_find' });
    expect((await q.reveal([c])).results[0]!.status).toBe('revealed');

    // The namespace's type must be one the passing tool declares (a mapping of another type → not-permitted).
    const w = await q.mint('SYN00000005', { handles: ['order'] });
    expect((await q.reveal([w])).results[0]!.reason).toBe('not-permitted');

    // 6. Mapping not re-encrypted → unavailable.
    const u = await q.mint('SYN00000006');
    q.store.rows.set(u, { ...q.store.rows.get(u)!, sealedEnc: null });
    expect((await q.reveal([u])).results[0]!.reason).toBe('unavailable');

    // Malformed requests.
    expect(await code(s.reveal([]))).toBe('invalid');
    expect(await code(s.reveal([a, a]))).toBe('invalid');
    expect(await code(s.reveal(['h_bad']))).toBe('invalid');
    expect(await code(s.reveal(Array.from({ length: 21 }, (_, i) => `h_${String.fromCharCode(97 + (i % 26)).repeat(20)}`)))).toBe('invalid');
  });

  it('NFR-SEC-003 显示失败即拒绝：上下文、披露、映射、解密各端口异常与 PDP 输出不合法时 unavailable 且不返回值', async () => {
    const s = await setup();
    const a = await s.mint('SYN00000011');
    s.state.failContext = true;
    expect(await code(s.reveal([a]))).toBe('unavailable');
    s.state.failContext = false;
    s.store.failDisclosures = true;
    expect(await code(s.reveal([a]))).toBe('unavailable');
    s.store.failDisclosures = false;
    s.store.failLoad = true;
    expect(await code(s.reveal([a]))).toBe('unavailable');
    s.store.failLoad = false;
    const bad = await setup({ pdp: (i) => ({ ...rulePdp(i), policy: 1 }) });
    const b = await bad.mint('SYN00000012');
    expect(await code(bad.reveal([b]))).toBe('unavailable');
    expect(bad.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.reveal-pdp-invalid' }));
    expect(JSON.stringify([...s.logs, ...bad.logs, ...s.audits, ...bad.audits])).not.toContain('SYN0000001');
  });
});

describe('REQ-APR-001 写操作待办的显示（规格 023 AC4）', () => {
  it('REQ-APR-001 写操作待办显示：按当前声明取参数、命名空间与执行一致、窗口为 now − 24 小时而非待办创建时间、写工具复核不通过即 not-permitted', async () => {
    const s = await setup();
    const a = await s.mint('SYN00000021');
    s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: a, note: a, drug: '药' } };
    expect(await s.forApproval()).toEqual({ results: [{ param: 'patient', handle: a, status: 'revealed', entityType: 'patient', value: 'SYN00000021' }], hideAfterSeconds: 120 });
    // The declaration changed: the current one decides (no declared parameter → nothing).
    s.state.tools = TOOLS.map((t) => (t.name === 'his_order_create' ? { ...t, handleParams: { note: 'patient' } } : t));
    expect((await s.forApproval()).results.map((x) => x.param)).toEqual(['note']);
    s.state.tools = [...TOOLS];
    // Window from now, not from the to-do's creation.
    s.clock.t += 24 * HOUR;
    expect((await s.forApproval()).results[0]!.reason).toBe('not-disclosed');
    await s.mint('SYN00000021');
    // The write tool's own re-check: removed from the allowlist → every handle not-permitted.
    s.state.ctx = ctxOf({ config: { toolAllowlist: { doctor: ['his_patient_find'] }, defaultScope: 'own' } });
    expect((await s.forApproval()).results[0]!.reason).toBe('not-permitted');
    s.state.ctx = ctxOf();
    expect((await s.forApproval()).results[0]!.status).toBe('revealed');
    // Another member's to-do → not-found; not pending → approval-not-pending.
    expect(await code(s.forApproval(OTHER))).toBe('not-found');
    s.state.write = 'not-pending';
    expect(await code(s.forApproval())).toBe('approval-not-pending');
    expect(s.ofType('handle.reveal-denied').map((x) => x.reason)).toEqual(['not-found', 'approval-not-pending']);
  });

  it('REQ-DP-004 待办路径先查披露：未披露时不调用映射与解密端口，未披露与命名空间不符同为 not-disclosed', async () => {
    const s = await setup();
    const undisclosed = await s.mint('SYN00000031', { disclose: false });
    s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: undisclosed } };
    const loads = s.store.loads;
    expect((await s.forApproval()).results[0]).toEqual({ param: 'patient', handle: undisclosed, status: 'withheld', reason: 'not-disclosed' });
    expect(s.store.loads).toBe(loads);
    // Disclosed by another connector (lis): the write connector's rows only → not-disclosed, no mapping read.
    const lis = await s.mint('SYN00000032', { connector: 'lis', tool: 'sample_find', handles: ['sample'] });
    s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: lis } };
    expect((await s.forApproval()).results[0]!.reason).toBe('not-disclosed');
    expect(s.store.loads).toBe(loads);
    // Disclosed by the write connector but a mapping of another type: namespace mismatch → not-disclosed (same code).
    const order = await s.mint('SYN00000033', { handles: ['order'] });
    s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: order } };
    expect((await s.forApproval()).results[0]!.reason).toBe('not-disclosed');
  });
});

describe('REQ-TEN-006 / REQ-TEN-007 紧急访问与临时授权（规格 023 AC5）', () => {
  it('REQ-TEN-007 紧急访问结束后 space 披露为 scope-narrowed、同时有 own 披露仍可显示、显示审计带 breakGlassId', async () => {
    const bg = { id: BG, minutes: 30, elapsedSeconds: 10 };
    const s = await setup({ ctx: { breakGlass: bg } });
    const a = await s.mint('SYN00000041', { scope: 'space', breakGlassId: BG });
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    expect(s.ofType('handle.revealed').at(-1)).toMatchObject({ scope: 'space', breakGlassId: BG });
    s.state.ctx = ctxOf();
    expect((await s.reveal([a])).results[0]!.reason).toBe('scope-narrowed');
    await s.mint('SYN00000041', { scope: 'own' });
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    expect(s.ofType('handle.revealed').at(-1)).not.toHaveProperty('breakGlassId');
  });

  it('REQ-TEN-006 授权结束后不能显示、授权期间审计带 grantId', async () => {
    const s = await setup({ ctx: { grantId: GRANT, regularMember: false } });
    const a = await s.mint('SYN00000051', { grantId: GRANT });
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    expect(s.ofType('handle.revealed').at(-1)).toMatchObject({ grantId: GRANT });
    s.state.ctx = ctxOf({ grantId: null, regularMember: false, active: false });
    expect(await code(s.reveal([a]))).toBe('reveal-forbidden');
  });
});

describe('REQ-TEN-005 research 与 qc_audit 不解析（规格 023 AC6）', () => {
  it('REQ-TEN-005 research 与 qc_audit 在会话与待办两个接口上均 reveal-purpose、不调用映射与解密端口、qc_audit 有披露记录仍拒绝', async () => {
    for (const purpose of ['research', 'qc_audit']) {
      const s = await setup({ ctx: { purpose } });
      const a = await s.mint('SYN00000061');
      s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: a } };
      const loads = s.store.loads;
      expect(await code(s.reveal([a]))).toBe('reveal-purpose');
      expect(await code(s.forApproval())).toBe('reveal-purpose');
      expect(s.store.loads).toBe(loads);
      expect(s.ofType('handle.reveal-denied').map((x) => x.reason)).toEqual(['reveal-purpose', 'reveal-purpose']);
    }
  });
});

describe('REQ-AUD-001 显示审计（规格 023 AC8）', () => {
  it('REQ-AUD-001 显示审计：一请求一条、全部 withheld 也写、载荷字段、不含原值、审计失败 503 且不返回值', async () => {
    const s = await setup();
    const a = await s.mint('SYN00000071');
    const unknown = `h_${'b'.repeat(20)}`;
    await s.reveal([a, unknown]);
    await s.reveal([unknown]);
    const rows = s.ofType('handle.revealed');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ path: 'session', purpose: 'clinical', policy: 3, scope: 'own', revealed: [a], withheld: [{ handle: unknown, reason: 'not-disclosed' }] });
    expect(rows[1]).toMatchObject({ revealed: [], withheld: [{ handle: unknown, reason: 'not-disclosed' }] });
    expect(s.audits.every((e) => e.actor === M && e.target === S)).toBe(true);
    expect(JSON.stringify(s.audits)).not.toContain('SYN00000071');
    s.state.failAudit.add('handle.revealed');
    expect(await code(s.reveal([a]))).toBe('unavailable');
  });
});

describe('REQ-DP-004 显示限流与告警接入（规格 023 AC9）', () => {
  it('REQ-DP-004 rate limited requests are refused with Retry-After and a limit-hit audit at most every 10 minutes; anomalies are audited', async () => {
    const s = await setup();
    const a = await s.mint('SYN00000081');
    for (let i = 0; i < 20; i++) await s.reveal([a]);
    const e = await s.reveal([a]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RevealError);
    expect(e).toMatchObject({ code: 'rate-limited', retryAfter: 3 });
    await s.reveal([a]).catch(() => undefined);
    expect(s.ofType('handle.reveal-limit-hit')).toEqual([{ budget: 'request-rate', window: 'rate' }]);
    // A full per-tenant bucket map: refused with its own alert name (design "限流").
    const fresh = await setup();
    (fresh.limiter as unknown as { maxPerTenant: number }).maxPerTenant = 0;
    const b0 = await fresh.mint('SYN00000083');
    expect(await code(fresh.reveal([b0]))).toBe('rate-limited');
    expect(fresh.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'handle.reveal-bucket-full' }));
    // no-human-turn: no user message in the last 30 minutes → signal only (the value is still shown).
    const q = await setup();
    q.state.lastUserMessage = q.clock.t - 31 * 60_000;
    const b = await q.mint('SYN00000082');
    expect((await q.reveal([b])).results[0]!.status).toBe('revealed');
    expect(q.ofType('handle.reveal-anomaly')).toEqual([{ kind: 'no-human-turn', window: '30m' }]);
  });
});

describe('NFR-SEC-001 实例类别允许清单（规格 023 AC16）', () => {
  const cases: [string, Partial<RevealContext>][] = [
    ['instance_class 为空', { instanceClass: null }],
    ['未知类别', { instanceClass: 'future-kind' }],
    ['评测实例', { instanceClass: 'space', evaluation: true }],
    ['评测标记未知', { instanceClass: 'space', evaluation: null }],
    ['带 parent_session_id 的会话', { parentSessionId: S2 }],
    ['preset 草稿试跑会话', { presetKind: 'draft' }],
    ['session_kind 不是 standard', { sessionKind: 'authoring' }],
    ['个人实例试跑标记未知', { instanceClass: 'personal', instanceTrial: null }],
  ];
  it('NFR-SEC-001 未知实例类别与评测会话拒绝显示', async () => {
    for (const [label, over] of cases) {
      const s = await setup({ ctx: over });
      const a = await s.mint('SYN00000091');
      s.state.write = { sessionId: S, createdAt: s.clock.t, connector: 'his', tool: 'order_create', args: { patient: a } };
      expect(await code(s.reveal([a])), label).toBe('reveal-forbidden');
      expect(await code(s.forApproval()), label).toBe('reveal-forbidden');
      expect(s.ofType('handle.reveal-denied').map((x) => x.reason), label).toEqual(['instance-not-allowed', 'instance-not-allowed']);
    }
  });

  it('NFR-SEC-001 没有任何凭据的会话不按根会话处理', async () => {
    const s = await setup({ ctx: { rootEvidence: false } });
    const a = await s.mint('SYN00000096');
    expect(await code(s.reveal([a]))).toBe('reveal-forbidden');
    expect(s.ofType('handle.reveal-denied').map((x) => x.reason)).toEqual(['instance-not-allowed']);
  });

  it('NFR-SEC-001 创作、试跑与执行者会话的显示请求整体拒绝', async () => {
    for (const over of [{ instanceClass: 'authoring' }, { instanceClass: 'trial', instanceTrial: true }, { instanceClass: 'executor' }, { instanceClass: 'space', instanceTrial: true }] as Partial<RevealContext>[]) {
      const s = await setup({ ctx: over });
      const a = await s.mint('SYN00000092');
      expect(await code(s.reveal([a]))).toBe('reveal-forbidden');
    }
  });

  it('NFR-SEC-001 只有个人与生产空间的根会话可以显示', async () => {
    for (const over of [{ instanceClass: 'personal' }, { instanceClass: 'space', instanceTrial: false, evaluation: false }] as Partial<RevealContext>[]) {
      const s = await setup({ ctx: over });
      const a = await s.mint('SYN00000093');
      expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    }
  });

  it('REQ-DP-004 个人实例会话以回合记录判定 no-human-turn', async () => {
    const s = await setup({ ctx: { instanceClass: 'personal', turnStartedAt: null } });
    s.state.lastUserMessage = undefined; // the session-events source is not consulted for personal sessions
    const a = await s.mint('SYN00000094');
    s.state.ctx = ctxOf({ turnStartedAt: s.clock.t - 5 * 60_000 });
    await s.reveal([a]);
    expect(s.ofType('handle.reveal-anomaly')).toEqual([]);
    s.state.ctx = ctxOf({ turnStartedAt: s.clock.t - 31 * 60_000 });
    await s.reveal([a]);
    expect(s.ofType('handle.reveal-anomaly')).toEqual([{ kind: 'no-human-turn', window: '30m' }]);
    // To-do path: a turn start within 30 minutes before the to-do was created.
    const q = await setup({ ctx: { turnStartedAt: 1_800_000_000_000 - 10 * 60_000 } });
    const b = await q.mint('SYN00000095');
    q.state.write = { sessionId: S, createdAt: q.clock.t, connector: 'his', tool: 'order_create', args: { patient: b } };
    await q.forApproval();
    expect(q.ofType('handle.reveal-anomaly')).toEqual([]);
  });
});

const conf = (over: Partial<dataPlugins.Confirmation> = {}) => ({ level: 'L2', purposes: ['clinical'], scopeSupport: 'none', identifiers: { 'rows[].patient_id': 'patient' }, ...over }) as dataPlugins.Confirmation;

describe('REQ-DP-004 数据插件句柄的显示复判（规格 023 AC15）', () => {
  const INSTALL = '12121212-1212-4121-8121-121212121212';
  const MOUNT = dataPlugins.mountIdOf(INSTALL, 'synth');
  const decl: dataPlugins.DataToolDecl = { name: 'list_ward_patients', kind: 'read', level: 'L2', purposes: ['clinical'], identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' };
  const descriptor = (c = conf(), toolRoles: string[] | null = null) => dataPlugins.toolDescriptorOf(decl, c, { installId: INSTALL, archiveSha256: 'a'.repeat(64), server: 'synth', mountId: MOUNT, sandboxKey: 'k', runnerId: 'r', observed: { name: decl.name }, signature: 'b'.repeat(64), toolRoles });

  it('REQ-DP-004 数据插件工具撤回、签名变化、绑定失效或角色收窄后不再显示', async () => {
    const now = { value: { descriptor: descriptor(), ceilingRoles: null, roles: null, refusal: null } as Awaited<ReturnType<RevealDataToolSource['now']>> };
    const s = await setup({ ctx: { config: { toolAllowlist: { doctor: [] }, defaultScope: 'space' } }, dataTools: { now: async (_t, _s, mount, tool) => (mount === MOUNT && tool === decl.name ? now.value : undefined) } });
    const t = descriptor();
    const a = await s.mint('P0001', { connector: t.connector!, tool: t.name, scope: 'space' });
    expect((await s.reveal([a])).results[0]).toMatchObject({ status: 'revealed', value: 'P0001', entityType: 'patient' });
    // Revoked install or a retired version / a binding whose source is disabled (the definer function's refusal).
    now.value = { descriptor: descriptor(), ceilingRoles: null, roles: null, refusal: 'data-plugin-unavailable' };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    // Signature changed: the row is no longer confirmed-and-matching → the function returns no tool.
    now.value = undefined;
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    // Role narrowed for the space.
    now.value = { descriptor: descriptor(), ceilingRoles: null, roles: ['nurse'], refusal: null };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    // Spec 056 P1: the tool's role rule leaves out the caller's role (or denies every role).
    now.value = { descriptor: descriptor(conf(), ['nurse']), ceilingRoles: null, roles: null, refusal: null };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    now.value = { descriptor: descriptor(conf(), []), ceilingRoles: null, roles: null, refusal: null };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    // The confirmation no longer declares the identifier, or the purpose was removed.
    now.value = { descriptor: descriptor(conf({ identifiers: {} })), ceilingRoles: null, roles: null, refusal: null };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    now.value = { descriptor: descriptor(conf({ purposes: ['research'] })), ceilingRoles: null, roles: null, refusal: null };
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    // A preset that does not enable the tool.
    now.value = { descriptor: descriptor(), ceilingRoles: null, roles: null, refusal: null };
    s.state.ctx = ctxOf({ config: { toolAllowlist: { doctor: [] }, defaultScope: 'space' }, presetTools: ['dp.other.tool'] });
    expect((await s.reveal([a])).results[0]!.reason).toBe('not-permitted');
    s.state.ctx = ctxOf({ config: { toolAllowlist: { doctor: [] }, defaultScope: 'space' } });
    expect((await s.reveal([a])).results[0]!.status).toBe('revealed');
    // Without a data tool source (fail closed).
    const q = await setup();
    const b = await q.mint('P0002', { connector: t.connector!, tool: t.name, scope: 'space' });
    expect((await q.reveal([b])).results[0]!.reason).toBe('not-permitted');
  });
});

describe('NFR-CMP-001 原语清单（规格 021 / 规格 023 AC7）', () => {
  it('NFR-CMP-001 原语清单：句柄列表杂凑 hs', async () => {
    const { INTL, SM } = await import('@guling/crypto');
    const { createHash } = await import('node:crypto');
    const { handleListDigest } = await import('../src/index.ts');
    const a = `h_${'a'.repeat(20)}`;
    const b = `h_${'b'.repeat(20)}`;
    expect(handleListDigest(INTL.hash, [b, a])).toBe(createHash('sha256').update(`${a}\n${b}`).digest('hex'));
    expect(handleListDigest(SM.hash, [b, a])).toBe(SM.hash.hex(`${a}\n${b}`));
    expect(handleListDigest(SM.hash, [a, b])).not.toBe(handleListDigest(INTL.hash, [a, b]));
  });
});
