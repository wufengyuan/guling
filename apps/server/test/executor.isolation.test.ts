// Spec 024 AC17 groups 1–8, 10 and 12 (NFR-SEC-001, REQ-DP-002, REQ-KER-003) against the compose PostgreSQL: the
// server, an in-process data plane, the fake kernel on a parent (space) instance and on the executor host stand-in
// (tenant-pinned, own working directories), the scripted model and the recording connector `rec`. The scripted model
// follows the `[[call:…]]` / `[[say:…]]` directives of the executor's first user message (the task). Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '@guling/crypto';
import { Database, PgToolContextSource } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { accessStack, type AccessStack } from './access-stack.ts';

const dataPlaneDb = new Database(localDbConfig('guling_dataplane'));
const NAME = '合成姓名甲'; // what `rec_l3` returns in its L3 field (access-stack)
let s: AccessStack;
let x: string;

beforeAll(async () => {
  s = await accessStack('exe', { executor: { recDomain: 'in-domain' } });
  x = s.cookies.x!;
  // An in-domain execution model (backend `sim`, declared egress: false to the data plane) routed as the space's executor.
  expect((await s.req('PUT', '/api/admin/models/local-exec', s.cookies.admin!, { backend: 'sim', backendModel: 'sim-executor', egress: false, keyRef: null })).statusCode).toBeLessThan(300);
  expect((await s.req('PUT', '/api/admin/models/cloud-exec', s.cookies.admin!, { backend: 'cloud-sim', backendModel: 'sim-executor', egress: true, keyRef: null, confirmEgress: true })).statusCode).toBeLessThan(300);
  expect((await s.setConfig(s.A, { modelRoute: { executor: 'local-exec' }, toolAllowlist: { member: ['rec_rows', 'rec_l3', 'rec_note_save', 'rec_stats'] } })).statusCode).toBe(200);
});
afterAll(async () => {
  await dataPlaneDb.close();
  await s?.close();
});

/** Delegates `task` from the parent and waits for the executor to end; returns its record, events and the delivered result. */
async function delegate(parentId: string, task: string, tools?: string[]) {
  const before = (await s.eventsOf(parentId)).filter((e) => e.type === 'executor.ended').length;
  const out = await s.call(x, parentId, 'delegate_executor', { task, ...(tools === undefined ? {} : { tools }) });
  await expect.poll(async () => (await s.eventsOf(parentId)).filter((e) => e.type === 'executor.ended').length, { timeout: 30_000 }).toBeGreaterThan(before);
  const events = await s.eventsOf(parentId);
  const ended = events.filter((e) => e.type === 'executor.ended').at(-1)!;
  const row = (await s.owner.withOwner((tx) => tx.query<{ id: string; child_session_id: string; status: string; end_reason: string; l3_served_at: Date | null; seal_mode: string | null }>('select id, child_session_id, status, end_reason, l3_served_at, seal_mode from executor_tasks where id = $1', [ended.executorId]))).rows[0]!;
  const result = events.filter((e) => e.type === 'user.message' && e.origin === 'executor' && e.executorId === ended.executorId).at(-1);
  return { out, ended, row, result: result?.text as string | undefined, events };
}

// oxlint-disable-next-line unicorn/consistent-function-scoping
const childAudits = async (childId: string) => s.toolAudits(childId);

describe('NFR-SEC-001 执行者隔离', () => {
  describe('第 1 组 不能放宽', () => {
    it('NFR-SEC-001 执行者调用写工具、ask_user、delegate_executor、委派子集外的工具一律拒绝；父会话紧急访问不提升执行者范围', async () => {
      const p = await s.session(x, s.A);
      const r = await delegate(p.id, '[[call:mcp__guling__rec_note_save {"text":"合成"}]] [[call:mcp__guling__ask_user {"question":"x"}]] [[call:mcp__guling__delegate_executor {"task":"再委派"}]] [[call:mcp__guling__rec_rows {}]] [[say:完成]]', ['rec_l3']);
      // Denied tools are not even listed to the executor's model (tools/list applies the same rules); nothing reached `rec`.
      const first = s.sim.requests.find((q) => JSON.stringify(q.body).includes('rec_note_save {'))!;
      const offered = (first.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name);
      expect(offered).toContain('mcp__guling__rec_l3');
      for (const hidden of ['rec_note_save', 'rec_rows', 'ask_user', 'delegate_executor', 'kb_search']) expect(offered).not.toContain(`mcp__guling__${hidden}`);
      expect(s.seen.filter((c) => c.context.sessionId === r.row.child_session_id)).toEqual([]);
      // Break-glass on the parent: the executor's connector scope stays the space default.
      const started = await s.req('POST', `/api/sessions/${p.id}/break-glass`, x, { reason: '合成紧急访问理由（执行者范围测试）', minutes: 30 });
      expect(started.statusCode, started.body).toBe(201);
      await delegate(p.id, '[[call:mcp__guling__rec_rows {}]] [[say:完成]]');
      const rows = s.seen.filter((c) => c.tool === 'rows').at(-1)!;
      expect(rows.context.scope).toBe('own');
    });

    it('NFR-SEC-001 伪造 parentSessionId 的内部请求被拒（server 读库判定根会话）', async () => {
      const p = await s.session(x, s.A);
      const r = await delegate(p.id, '[[say:完成]]');
      // The executor's own context (a child session) asks for another executor: refused as nested, whatever it claims.
      await expect(s.deps.executors!.start({ tenantId: s.tenantId, memberId: s.ids.x!, spaceId: s.A, sessionId: r.row.child_session_id, instanceId: 'any' }, { executorId: crypto.randomUUID(), task: 'x' })).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('第 2 组 看不到兄弟', () => {
    it('NFR-SEC-001 同一父会话的两个执行者各自的凭据只解析为自己的上下文', async () => {
      const p = await s.session(x, s.A);
      const a = await delegate(p.id, '[[call:mcp__guling__rec_rows {}]] [[say:甲]]');
      const b = await delegate(p.id, '[[call:mcp__guling__rec_rows {}]] [[say:乙]]');
      expect(a.row.child_session_id).not.toBe(b.row.child_session_id);
      const seenA = s.seen.filter((c) => c.context.sessionId === a.row.child_session_id);
      const seenB = s.seen.filter((c) => c.context.sessionId === b.row.child_session_id);
      expect(seenA.length).toBeGreaterThan(0);
      expect(seenB.length).toBeGreaterThan(0);
      // Decisions in the parent's stream are attributed to the right executor.
      const decisions = (await s.eventsOf(p.id)).filter((e) => e.type === 'pep.decision' && e.executorId !== undefined);
      expect(new Set(decisions.map((d) => d.executorId))).toEqual(new Set([a.ended.executorId, b.ended.executorId]));
    });
  });

  describe('第 3 组 不能比父会话活得久', () => {
    it('NFR-SEC-001 执行者不能比父会话活得久', async () => {
      const p = await s.session(x, s.A);
      const r = await delegate(p.id, '[[say:完成]]');
      // Every executor credential of an ended executor resolves to nothing (status, deadline and parent gates).
      const creds = (await s.owner.withOwner((tx) => tx.query<{ credential_hash: string }>('select credential_hash from kernel_credentials where session_id = $1', [r.row.child_session_id]))).rows;
      for (const c of creds) expect(await new PgToolContextSource(dataPlaneDb).lookup(c.credential_hash)).toBeUndefined();
      // Closing the parent ends a running executor (parent-ended) and revokes its credential even if revocation failed.
      const q = await s.session(x, s.A);
      await s.call(x, q.id, 'delegate_executor', { task: '[[wait:5000]] [[say:慢]]' });
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query("select 1 from executor_tasks where parent_session_id = $1 and status = 'running'", [q.id]))).rowCount, { timeout: 10_000 }).toBe(1);
      expect((await s.req('DELETE', `/api/sessions/${q.id}`, x)).statusCode).toBeLessThan(300);
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query<{ status: string; end_reason: string }>('select status, end_reason from executor_tasks where parent_session_id = $1', [q.id]))).rows[0], { timeout: 10_000 }).toMatchObject({ status: 'cancelled', end_reason: 'parent-ended' });
    });
  });

  describe('第 4 组 云端执行者拿不到 L3', () => {
    it('NFR-SEC-001 执行模型可能出域时 L3 字段被裁剪，目录项改为出域即结束执行者', async () => {
      const p = await s.session(x, s.A);
      const inDomain = await delegate(p.id, `[[call:mcp__guling__rec_l3 {}]] [[say:看到 ${NAME}]]`);
      expect(inDomain.row.l3_served_at).not.toBeNull();
      expect((await childAudits(inDomain.row.child_session_id)).find((a) => a.tool === 'rec_l3')).toMatchObject({ l3: true, allowedLevel: 'L3' });
      // The parent route is all in the domain: mode B, the name replaced, the text wrapped in markers.
      expect(inDomain.row.seal_mode).toBe('B');
      expect(inDomain.result).not.toContain(NAME);
      expect(inDomain.result).toContain('〔已隐去〕');
      // A maybe-egress execution model: L3 redacted, nothing served. (The parent above received mode B, so this route
      // change ends it — the route lock, security review M3; a fresh parent continues.)
      const q = await s.session(x, s.A);
      expect((await s.setConfig(s.A, { modelRoute: { executor: 'cloud-exec' } })).statusCode).toBe(200);
      const cloud = await delegate(q.id, '[[call:mcp__guling__rec_l3 {}]] [[say:完成]]');
      expect(cloud.row.l3_served_at).toBeNull();
      expect((await childAudits(cloud.row.child_session_id)).find((a) => a.tool === 'rec_l3')).toMatchObject({ allowedLevel: 'L2' });
      expect((await s.setConfig(s.A, { modelRoute: { executor: 'local-exec' } })).statusCode).toBe(200);
      // A running executor is ended when its catalog entry changes (route-changed).
      await s.call(x, q.id, 'delegate_executor', { task: '[[wait:5000]] [[say:慢]]' });
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query("select 1 from executor_tasks where parent_session_id = $1 and status = 'running'", [q.id]))).rowCount, { timeout: 10_000 }).toBe(1);
      expect((await s.req('PUT', '/api/admin/models/local-exec', s.cookies.admin!, { backend: 'sim', backendModel: 'sim-executor-2', egress: false, keyRef: null })).statusCode).toBeLessThan(300);
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query<{ end_reason: string }>("select end_reason from executor_tasks where parent_session_id = $1 order by created_at desc limit 1", [q.id]))).rows[0]?.end_reason, { timeout: 10_000 }).toBe('route-changed');
      expect((await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [p.id]))).rows[0]!.status).toBe('closed');
    });
  });

  describe('第 5 组 封装', () => {
    it('NFR-SEC-001 方式 B 的结果包在标记中，父会话此后的模型请求逐字带标记（出域路由被网关拒绝，见网关隔离测试）', async () => {
      const p = await s.session(x, s.A);
      const r = await delegate(p.id, `[[call:mcp__guling__rec_l3 {}]] [[say:${NAME} 已出院]]`);
      expect(r.result!.includes('⟦L3⟧') && r.result!.includes('⟦/L3⟧')).toBe(true);
      expect(r.result).not.toContain(NAME);
      // Security review M3: the delivery is recorded on the parent; a route that is no longer all in the domain ends it.
      const wrapped = async () => (await s.owner.withOwner((tx) => tx.query<{ l3_wrapped_at: Date | null; status: string }>('select l3_wrapped_at, status from sessions where id = $1', [p.id]))).rows[0]!;
      expect((await wrapped()).l3_wrapped_at).not.toBeNull();
      const other = await s.session(x, s.A); // never received mode B: untouched
      try {
        expect((await s.setConfig(s.A, { modelRoute: { executor: 'cloud-exec' } })).statusCode).toBe(200);
        await expect.poll(async () => (await wrapped()).status, { timeout: 10_000 }).toBe('closed');
        expect((await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [other.id]))).rows[0]!.status).toBe('active');
        expect((await s.audits('session.closed')).find((a) => a.target === p.id)?.after).toMatchObject({ code: 'l3-route-locked' });
      } finally {
        expect((await s.setConfig(s.A, { modelRoute: { executor: 'local-exec' } })).statusCode).toBe(200);
      }
    });
  });

  describe('第 6 组 台账纪元', () => {
    it('NFR-SEC-001 数据平面不认识的纪元即拒绝并标记不可核验', async () => {
      const p = await s.session(x, s.A);
      await s.call(x, p.id, 'delegate_executor', { task: `[[call:mcp__guling__rec_l3 {}]] [[wait:3000]] [[call:mcp__guling__rec_l3 {}]] [[say:完成]]` });
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query<{ l3_served_at: Date | null }>('select l3_served_at from executor_tasks where parent_session_id = $1', [p.id]))).rows[0]?.l3_served_at ?? null, { timeout: 10_000 }).not.toBeNull();
      // Another data plane process (or replica) wrote the epoch: the next call is refused and the executor unverifiable.
      await s.owner.withOwner((tx) => tx.query("update executor_tasks set ledger_epoch = $2 where parent_session_id = $1", [p.id, 'f'.repeat(32)]));
      await expect.poll(async () => (await s.owner.withOwner((tx) => tx.query<{ unverifiable_at: Date | null; status: string }>('select unverifiable_at, status from executor_tasks where parent_session_id = $1', [p.id]))).rows[0], { timeout: 20_000 }).toMatchObject({ status: 'failed' });
      const row = (await s.owner.withOwner((tx) => tx.query<{ unverifiable_at: Date | null; end_reason: string }>('select unverifiable_at, end_reason from executor_tasks where parent_session_id = $1', [p.id]))).rows[0]!;
      expect(row.unverifiable_at).not.toBeNull();
      expect(row.end_reason).toBe('seal-refused:unverifiable');
    });
  });

  describe('第 7 组 伪造标记', () => {
    it('NFR-SEC-001 连接器返回的 ⟦ ⟧ 被中和，模型只看到 [ ]', async () => {
      const p = await s.session(x, s.A);
      const out = await s.call(x, p.id, 'rec_stats', { patient: undefined });
      expect(out ?? '').not.toContain('⟦');
      // The connector's own strings never carry markers to the kernel (any session).
      expect(JSON.stringify(s.sim.requests.map((r) => r.body))).not.toMatch(/⟦(?!L3⟧)/u);
    });
  });

  describe('第 8 组 参数与连接器', () => {
    it('NFR-SEC-001 交出 L3 后调用未声明在域内的连接器即拒绝（rec 在本栈声明为域内：以台账值作参数调用时审计 l3Args）', async () => {
      const p = await s.session(x, s.A);
      const r = await delegate(p.id, `[[call:mcp__guling__rec_l3 {}]] [[call:mcp__guling__rec_rows {"q":"${NAME}"}]] [[say:完成]]`);
      expect((await childAudits(r.row.child_session_id)).find((a) => a.tool === 'rec_rows')).toMatchObject({ l3Args: true });
    });
  });

  describe('第 10 组 限额并发', () => {
    it('NFR-SEC-001 同一成员的两个父会话并发委派，运行中的执行者不超过 4 个', async () => {
      const p1 = await s.session(x, s.A);
      const p2 = await s.session(x, s.A);
      const task = '[[wait:4000]] [[say:慢]]';
      await Promise.all([p1, p2, p1, p2, p1, p2].map((p) => s.call(x, p.id, 'delegate_executor', { task })));
      const running = (await s.owner.withOwner((tx) => tx.query<{ n: number }>("select count(*)::int as n from executor_tasks where member_id = $1 and status in ('starting', 'running', 'sealing')", [s.ids.x]))).rows[0]!.n;
      expect(running).toBeLessThanOrEqual(4);
    });
  });

  it('REQ-SES-006 执行者回合中需要审批的操作被拒绝（共享实例父会话，经真实 auth_tool_context）', async () => {
    const p = await s.session(x, s.A);
    const ends = async () => (await s.eventsOf(p.id)).filter((e) => e.type === 'turn.end').length;
    const before = await ends();
    // A result delivered as an executor turn whose text makes the scripted model call a write tool (needs approval).
    expect(await s.deps.sessions.deliver(s.tenantId, p.id, '[古灵执行者 #1] 结果：[[call:mcp__guling__rec_note_save {"text":"合成"}]]', 'executor', { executorId: crypto.randomUUID(), mode: 'A' })).toBe(true);
    await expect.poll(ends, { timeout: 15_000 }).toBe(before + 1);
    // The data plane read the turn's source from auth_tool_context (the marker the server wrote): refused, nothing created.
    const decision = (await s.eventsOf(p.id)).filter((e) => e.type === 'pep.decision').at(-1);
    expect(decision).toMatchObject({ tool: 'rec_note_save', decision: 'deny', reason: '执行者回合中不能再委派或发起需要审批的操作' });
    const approvals = (await s.owner.withOwner((tx) => tx.query<{ n: number }>('select count(*)::int as n from approvals where session_id = $1', [p.id]))).rows[0]!.n;
    expect(approvals).toBe(0);
    expect(s.seen.filter((c) => c.context.sessionId === p.id && c.tool === 'note_save')).toEqual([]);
    // The marker is cleared with the turn; a human turn asks for the approval as before.
    expect((await s.owner.withOwner((tx) => tx.query<{ turn_id: string | null; turn_origin: string | null }>('select turn_id, turn_origin from sessions where id = $1', [p.id]))).rows[0]).toEqual({ turn_id: null, turn_origin: null });
    await s.call(x, p.id, 'rec_note_save', { text: '合成' });
    expect((await s.owner.withOwner((tx) => tx.query<{ n: number }>('select count(*)::int as n from approvals where session_id = $1', [p.id]))).rows[0]!.n).toBe(1);
  });

  it('REQ-KER-003 执行者 AGENTS.md 不含 L3 标记字符（执行者宿主一侧）', () => {
    for (const w of s.executorWork!) expect(w.instructions).not.toMatch(/[⟦⟧]/u);
  });

  it('REQ-KER-003 执行者 AGENTS.md 只含固定文本（执行者宿主一侧）', () => {
    expect(s.executorWork!.length).toBeGreaterThan(0);
    for (const w of s.executorWork!) {
      expect(w.instructions.startsWith('# 古灵执行者')).toBe(true);
      expect(w.instructions).not.toContain('[[');
    }
  });

  it('REQ-DP-004 执行者结果中的句柄在父会话为 not-disclosed', async () => {
    const p = await s.session(x, s.A);
    await delegate(p.id, '[[call:mcp__guling__rec_rows {}]] [[say:完成]]');
    const disclosed = (await s.owner.withOwner((tx) => tx.query<{ n: number }>('select count(*)::int as n from handle_disclosures where session_id = $1', [p.id]))).rows[0]!.n;
    expect(disclosed).toBe(0);
  });
});

describe('NFR-SEC-001 第 12 组 "全域内"退化', () => {
  let d: AccessStack;
  beforeAll(async () => {
    d = await accessStack('exd', { executor: { perSessionModel: false, recDomain: 'in-domain' } });
    expect((await d.req('PUT', '/api/admin/models/local-exec', d.cookies.admin!, { backend: 'sim', backendModel: 'sim-executor', egress: false, keyRef: null })).statusCode).toBeLessThan(300);
    expect((await d.setConfig(d.A, { modelRoute: { executor: 'local-exec' } })).statusCode).toBe(200);
  });
  afterAll(async () => d?.close());

  it('NFR-SEC-001 perSessionModel 为假：执行者以池实例缺省模型运行，模型端只收到该模型名', async () => {
    const p = await d.session(d.cookies.x!, d.A);
    const from = d.sim.requests.length;
    await d.call(d.cookies.x!, p.id, 'delegate_executor', { task: '[[say:executor-shared-check]]' });
    await expect.poll(async () => (await d.owner.withOwner((tx) => tx.query<{ routing: string; status: string }>('select routing, status from executor_tasks where parent_session_id = $1', [p.id]))).rows[0], { timeout: 30_000 }).toMatchObject({ routing: 'shared', status: 'completed' });
    const models = d.sim.requests.slice(from).filter((r) => JSON.stringify(r.body).includes('executor-shared-check')).map((r) => r.body.model);
    expect(models.length).toBeGreaterThan(0);
    expect(new Set(models)).toEqual(new Set(['local-exec']));
    void sha256Hex;
  });
});
