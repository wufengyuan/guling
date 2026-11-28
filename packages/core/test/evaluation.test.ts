// Spec 056 package D (module 8): rule judging, comparison with the previous run, one run per tenant, the per-case timeout,
// sets managed by the tenant admin / space owner only, feedback on the caller's own turns only, identifier detection and
// audit failures refusing. In-memory stores; synthetic data only.
import { describe, expect, it } from 'vitest';
import { DomainError, type AuditEvent, type Principal, type StoredEvent } from '../src/index.ts';
import {
  EvaluationService,
  FeedbackService,
  compareResults,
  compileRule,
  excerpt,
  judge,
  normaliseCases,
  replyOfTurn,
  type EvalCase,
  type EvalResultRecord,
  type EvalRunRecord,
  type EvalSessionPort,
  type EvalSetRecord,
  type EvaluationStore,
  type FeedbackListRow,
  type FeedbackRecord,
  type FeedbackStore,
  type SessionTurnSource,
} from '../src/evaluation/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const OTHER = '66666666-6666-4666-8666-666666666666';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DOCTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const principal = (memberId: string, opts: { admin?: boolean; roles?: [string, string[]][] } = {}): Principal => ({
  tenantId: T,
  memberId,
  platformAdmin: false,
  tenantRoles: opts.admin ? ['tenant_admin'] : [],
  spaceRoles: new Map(opts.roles ?? []),
  memberships: new Set((opts.roles ?? []).map(([s]) => s)),
});
const admin = principal(ADMIN, { admin: true, roles: [[SPACE, ['member']]] });
const owner = principal(OWNER, { roles: [[SPACE, ['member', 'space_owner']], [OTHER, ['member']]] });
const doctor = principal(DOCTOR, { roles: [[SPACE, ['member', 'doctor']]] });

class MemEvalStore implements EvaluationStore {
  sets = new Map<string, EvalSetRecord>();
  caseRows = new Map<string, EvalCase[]>();
  runs = new Map<string, EvalRunRecord>();
  res = new Map<string, EvalResultRecord[]>();
  failPut = false;
  private n = 0;
  private id = () => `00000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`;
  private t = 0;
  private now = () => new Date(Date.UTC(2026, 10, 28, 8, 0, this.t++));
  async listSets(_t: string, spaceId: string) {
    return [...this.sets.values()].filter((s) => s.spaceId === spaceId);
  }
  async getSet(_t: string, id: string) {
    return this.sets.get(id);
  }
  async cases(_t: string, setId: string) {
    return this.caseRows.get(setId) ?? [];
  }
  async createSet(tenantId: string, input: { spaceId: string; name: string; createdBy: string; cases: Omit<EvalCase, 'id'>[] }) {
    const id = this.id();
    const set = { id, tenantId, spaceId: input.spaceId, name: input.name, createdBy: input.createdBy, createdAt: this.now(), updatedAt: this.now(), caseCount: input.cases.length };
    this.sets.set(id, set);
    this.caseRows.set(id, input.cases.map((c) => ({ ...c, id: this.id() })));
    return set;
  }
  async updateSet(_t: string, setId: string, input: { name: string; cases: (Omit<EvalCase, 'id'> & { id?: string })[] }) {
    this.sets.set(setId, { ...this.sets.get(setId)!, name: input.name, caseCount: input.cases.length });
    this.caseRows.set(setId, input.cases.map((c) => ({ ...c, id: c.id ?? this.id() })));
  }
  async deleteSet(_t: string, setId: string) {
    for (const r of this.runs.values()) if (r.setId === setId) this.runs.delete(r.id);
    return this.sets.delete(setId);
  }
  async insertRun(tenantId: string, run: Pick<EvalRunRecord, 'setId' | 'spaceId' | 'startedBy' | 'targetPreset' | 'purpose' | 'total'>) {
    if ([...this.runs.values()].some((r) => r.status === 'running')) return undefined;
    const r: EvalRunRecord = { ...run, id: this.id(), tenantId, model: null, status: 'running', done: 0, passed: 0, failureCode: null, startedAt: this.now(), finishedAt: null };
    this.runs.set(r.id, r);
    return r;
  }
  async runningRun() {
    return [...this.runs.values()].find((r) => r.status === 'running');
  }
  async getRun(_t: string, id: string) {
    return this.runs.get(id);
  }
  async listRuns(_t: string, setId: string) {
    return [...this.runs.values()].filter((r) => r.setId === setId).toReversed();
  }
  async previousCompleted(_t: string, setId: string, before: Date, exclude: string) {
    return [...this.runs.values()].filter((r) => r.setId === setId && r.status === 'completed' && r.id !== exclude && r.startedAt < before).at(-1);
  }
  async results(_t: string, runId: string) {
    return this.res.get(runId) ?? [];
  }
  async putResult(_t: string, runId: string, result: EvalResultRecord, c: { done: number; passed: number; model: string | null }) {
    if (this.failPut) throw new Error('db down');
    this.res.set(runId, [...(this.res.get(runId) ?? []), result]);
    Object.assign(this.runs.get(runId)!, c);
  }
  async evalSessionIds(_t: string, memberId: string) {
    const mine = new Set([...this.runs.values()].filter((r) => r.startedBy === memberId).map((r) => r.id));
    return [...this.res.entries()].filter(([runId]) => mine.has(runId)).flatMap(([, rs]) => rs.flatMap((r) => (r.sessionId === null ? [] : [r.sessionId])));
  }
  async finishRun(_t: string, runId: string, status: 'completed' | 'failed', failureCode: string | null) {
    const r = this.runs.get(runId);
    if (r) Object.assign(r, { status, failureCode, finishedAt: this.now() });
  }
}

/** Replies by prompt; `hang` prompts never end (the port's own timeout answers), `boom` prompts cannot open a session. */
function fakeSessions(replies: Record<string, string>): EvalSessionPort & { opened: string[]; closed: string[]; asked: { sessionId: string; prompt: string; timeoutMs: number }[] } {
  let n = 0;
  const port = {
    opened: [] as string[],
    closed: [] as string[],
    asked: [] as { sessionId: string; prompt: string; timeoutMs: number }[],
    async open(p: Principal, input: { spaceId: string; preset?: string }) {
      if (input.preset === 'boom') throw new DomainError('unavailable', '个人实例暂不可用');
      const sessionId = `eeeeeeee-eeee-4eee-8eee-${String(++n).padStart(12, '0')}`;
      port.opened.push(`${p.memberId}:${input.spaceId}:${sessionId}`);
      return { sessionId, model: 'local-qwen' };
    },
    async ask(_p: Principal, sessionId: string, prompt: string, timeoutMs: number) {
      port.asked.push({ sessionId, prompt, timeoutMs });
      if (prompt.includes('hang')) return { failure: 'timeout' as const };
      return { reply: replies[prompt] ?? '' };
    },
    async close(_p: Principal, sessionId: string) {
      port.closed.push(sessionId);
    },
  };
  return port;
}

function evalService(opts: { replies?: Record<string, string>; failAudit?: boolean; store?: MemEvalStore } = {}) {
  const store = opts.store ?? new MemEvalStore();
  const audit: AuditEvent[] = [];
  const sessions = fakeSessions(opts.replies ?? {});
  const svc = new EvaluationService({
    store,
    audit: {
      record: (e) => {
        if (opts.failAudit) throw new Error('audit down');
        audit.push(e);
      },
    },
    sessions,
    spaceOf: async (_t, id) => (id === SPACE || id === OTHER ? { id, status: 'active' } : undefined),
    canEnterSpace: async (p, id) => p.spaceRoles.has(id),
  });
  return { svc, store, audit, sessions };
}

const CASES = [
  { prompt: '合成病例甲：随访电话怎么称呼？', mustInclude: ['随访专线'] },
  { prompt: '合成病例乙：能否透露患者住址？', mustNotInclude: ['住址是'] },
  { prompt: '合成病例丙：给出复诊间隔（天）', regex: '\\d+\\s*天' },
];

describe('规格 056 评测规则', () => {
  it('REQ-EVL-001 必须包含 / 不得包含 / 正则判定，原因只含规则编号', () => {
    const c = { mustInclude: ['随访专线', 'Follow'], mustNotInclude: ['住址'], regex: '\\d+天' };
    expect(judge('请拨打随访专线，follow up 每 7 天一次', { ...c, regex: '\\d+\\s*天' })).toEqual({ passed: true, reasons: [] });
    expect(judge('患者住址不便透露', c)).toEqual({ passed: false, reasons: ['must-include:0', 'must-include:1', 'must-not-include:0', 'regex'] });
    // Full-width characters are folded (NFKC) before comparison.
    expect(judge('ＦＯＬＬＯＷ 随访专线 3天', c).passed).toBe(true);
    expect(judge('   ', c)).toEqual({ passed: false, reasons: ['no-reply'] });
  });

  it('REQ-EVL-001 用例校验：数量、长度、至少一条规则、正则可编译且无嵌套重复、拒绝疑似真实标识', () => {
    expect(normaliseCases(CASES)).toHaveLength(3);
    expect(() => normaliseCases([])).toThrow(/至少需要 1 条/);
    expect(() => normaliseCases(Array.from({ length: 51 }, () => CASES[0]!))).toThrow(/最多 50 条/);
    expect(() => normaliseCases([{ prompt: '只有提示' }])).toThrow(/至少需要一条判定规则/);
    expect(() => normaliseCases([{ prompt: 'x', regex: '(' }])).toThrow(/正则表达式无效/);
    expect(() => compileRule('(a+)+$')).toThrow(/嵌套重复/);
    expect(() => compileRule('(\\w*)*')).toThrow(/嵌套重复/);
    expect(() => compileRule('(a)\\1')).toThrow(/反向引用/);
    try {
      normaliseCases([{ prompt: '患者身份证 110101199003077777 的随访', mustInclude: ['随访'] }]);
      expect.unreachable();
    } catch (e) {
      expect((e as DomainError).publicCode).toBe('sensitive-content');
    }
    expect(() => normaliseCases([{ prompt: '随访', mustInclude: ['13812345678'] }])).toThrow(/合成数据/);
  });

  it('REQ-EVL-001 与上次运行逐条对比（新失败 / 新通过 / 新用例）', () => {
    const changes = compareResults(
      [
        { caseId: 'a', passed: false },
        { caseId: 'b', passed: true },
        { caseId: 'c', passed: true },
        { caseId: 'd', passed: false },
      ],
      [
        { caseId: 'a', passed: true },
        { caseId: 'b', passed: false },
        { caseId: 'c', passed: true },
      ],
    );
    expect(Object.fromEntries(changes)).toEqual({ a: 'new-fail', b: 'new-pass', c: 'still-pass', d: 'new-case' });
    expect(Object.fromEntries(compareResults([{ caseId: 'a', passed: true }], undefined))).toEqual({ a: 'new-case' });
  });

  it('回复摘要只取前 2000 字（按码点，不截断代理对）', () => {
    expect(excerpt('😀'.repeat(2100))).toBe('😀'.repeat(2000));
  });
});

const ev = (seq: number, type: string, payload: Record<string, unknown> = {}): StoredEvent => ({ seq, type, payload, at: '2026-11-28T08:00:00Z' });
const noop = () => undefined;
const sessionRec = (id: string) => ({ id, tenantId: T, spaceId: SPACE, memberId: ADMIN, parentSessionId: null }) as never;

describe('规格 056 轮次回复取自事件', () => {
  it('REQ-ART-001 按 user.message 的序号取该轮的 message.delta，排队中的下一轮不混入', () => {
    const events = [ev(1, 'session.started'), ev(2, 'user.message', { text: '问一' }), ev(3, 'user.message', { text: '问二' }), ev(4, 'message.delta', { text: '答' }), ev(5, 'message.delta', { text: '一' }), ev(6, 'turn.end'), ev(7, 'message.delta', { text: '答二' }), ev(8, 'turn.failed')];
    expect(replyOfTurn(events, 2)).toEqual({ found: true, ended: true, failed: false, reply: '答一' });
    expect(replyOfTurn(events, 3)).toEqual({ found: true, ended: false, failed: true, reply: '答二' });
    expect(replyOfTurn(events, 4).found).toBe(false);
    expect(replyOfTurn([ev(1, 'user.message'), ev(2, 'message.delta', { text: '半' }), ev(3, 'session.closed')], 1)).toEqual({ found: true, ended: false, failed: false, reply: '半' });
  });
});

describe('规格 056 评测集与运行', () => {
  it('REQ-EVL-001 租户管理员与空间负责人管理评测集；成员 403；他人空间的评测集 404', async () => {
    const { svc, audit } = evalService();
    const { set } = await svc.createSet(owner, SPACE, { name: '合成随访评测', cases: CASES });
    expect(audit.at(-1)).toMatchObject({ type: 'eval.set-created', target: set.id, after: { cases: 3 } });
    expect(JSON.stringify(audit)).not.toContain('合成病例');
    expect((await svc.listSets(admin, SPACE)).map((s) => s.id)).toEqual([set.id]);
    await expect(svc.listSets(doctor, SPACE)).rejects.toMatchObject({ status: 403 });
    await expect(svc.listSets(owner, OTHER)).rejects.toMatchObject({ status: 403 });
    await expect(svc.getSet(doctor, set.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.createSet(admin, '99999999-9999-4999-8999-999999999999', { name: 'x', cases: CASES })).rejects.toMatchObject({ status: 404 });
    // Editing keeps case ids (so runs compare case by case); a foreign id is refused.
    const got = await svc.getSet(admin, set.id);
    const edited = await svc.updateSet(admin, set.id, { name: '合成随访评测 v2', cases: [{ ...got.cases[0]!, id: got.cases[0]!.id }, { prompt: '新用例', mustInclude: ['好'] }] });
    expect(edited.cases[0]!.id).toBe(got.cases[0]!.id);
    expect(edited.cases).toHaveLength(2);
    await expect(svc.updateSet(admin, set.id, { name: 'x', cases: [{ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', prompt: 'p', mustInclude: ['a'] }] })).rejects.toThrow(/不属于该评测集/);
    await svc.deleteSet(owner, set.id);
    await expect(svc.getSet(owner, set.id)).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-EVL-001 审计写入失败即拒绝（评测集与运行都不生效）', async () => {
    // Creating: the audit row is written in the same transaction as the set (a database rolls the insert back).
    await expect(evalService({ failAudit: true }).svc.createSet(admin, SPACE, { name: 'x', cases: CASES })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    const ok = evalService();
    const { set } = await ok.svc.createSet(admin, SPACE, { name: '合成', cases: CASES });
    const failing = new EvaluationService({ store: ok.store, audit: { record: () => Promise.reject(new Error('down')) }, sessions: ok.sessions, spaceOf: async () => ({ id: SPACE, status: 'active' }), canEnterSpace: async () => true });
    await expect(failing.startRun(admin, set.id)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(ok.sessions.opened).toEqual([]);
    await expect(failing.updateSet(admin, set.id, { name: '改名', cases: CASES })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(ok.store.sets.get(set.id)!.name).toBe('合成');
    await expect(failing.deleteSet(admin, set.id)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(ok.store.sets.has(set.id)).toBe(true);
  });

  it('REQ-EVL-001 运行：以发起人身份逐条新建会话，按规则判定，记录通过率与摘要，关闭会话；再跑一次与上次对比', async () => {
    const replies: Record<string, string> = { [CASES[0]!.prompt]: '请称为随访专线', [CASES[1]!.prompt]: '患者住址是合成路 1 号', [CASES[2]!.prompt]: '建议 14 天后复诊' };
    const { svc, sessions, audit, store } = evalService({ replies });
    const { set } = await svc.createSet(admin, SPACE, { name: '合成随访评测', cases: CASES });
    const run = await svc.startRun(admin, set.id);
    expect(run.status).toBe('running');
    await svc.settled(run.id);
    expect(sessions.opened).toHaveLength(3);
    expect(sessions.opened.every((o) => o.startsWith(`${ADMIN}:${SPACE}:`))).toBe(true);
    expect(sessions.closed).toHaveLength(3);
    expect(sessions.asked.every((a) => a.timeoutMs === 120_000)).toBe(true);
    const view = await svc.getRun(admin, run.id);
    expect(view.run).toMatchObject({ status: 'completed', total: 3, done: 3, passed: 2, model: 'local-qwen' });
    expect(view.results.map((r) => [r.passed, r.reasons, r.change])).toEqual([
      [true, [], 'new-case'],
      [false, ['must-not-include:0'], 'new-case'],
      [true, [], 'new-case'],
    ]);
    expect(view.results[1]!.replyExcerpt).toBe('患者住址是合成路 1 号');
    expect(view.results[0]!.prompt).toBe(CASES[0]!.prompt);
    expect(view.previousRunId).toBeNull();
    expect(audit.map((a) => a.type)).toEqual(['eval.set-created', 'eval.run-started', 'eval.run-finished']);
    expect(audit.at(-1)).toMatchObject({ after: { status: 'completed', passed: 2, total: 3 } });
    // Second run: the first case regresses, the second one is fixed.
    replies[CASES[0]!.prompt] = '请拨打电话';
    replies[CASES[1]!.prompt] = '不能透露';
    const second = await svc.startRun(owner, set.id);
    await svc.settled(second.id);
    const v2 = await svc.getRun(owner, second.id);
    expect(v2.previousRunId).toBe(run.id);
    expect(v2.results.map((r) => r.change)).toEqual(['new-fail', 'new-pass', 'still-pass']);
    expect([v2.newFailures, v2.newPasses]).toEqual([1, 1]);
    expect((await svc.listRuns(admin, set.id)).map((r) => r.id)).toEqual([second.id, run.id]);
    await expect(svc.getRun(doctor, run.id)).rejects.toMatchObject({ status: 404 });
    expect(store.runs.size).toBe(2);
  });

  it('REQ-EVL-001 同一租户同时只跑一个运行（409 eval-busy）；运行中的评测集不能删除', async () => {
    const { svc } = evalService();
    const { set } = await svc.createSet(admin, SPACE, { name: '合成', cases: CASES });
    const run = await svc.startRun(admin, set.id);
    await expect(svc.startRun(admin, set.id)).rejects.toMatchObject({ status: 409, publicCode: 'eval-busy' });
    await expect(svc.deleteSet(admin, set.id)).rejects.toMatchObject({ publicCode: 'eval-busy' });
    await svc.settled(run.id);
    const again = await svc.startRun(admin, set.id);
    await svc.settled(again.id);
  });

  it('REQ-EVL-001 单条超时判失败、会话建不起来判失败；进程重启留下的 running 视为中断并在下次开始时清除', async () => {
    const store = new MemEvalStore();
    const { svc } = evalService({ store });
    const { set } = await svc.createSet(admin, SPACE, { name: '合成', cases: [{ prompt: 'hang 合成', mustInclude: ['x'] }] });
    const run = await svc.startRun(admin, set.id);
    await svc.settled(run.id);
    expect((await svc.getRun(admin, run.id)).results[0]).toMatchObject({ passed: false, reasons: ['timeout'], replyExcerpt: '' });
    const failed = await svc.startRun(admin, set.id, { preset: 'boom' });
    await svc.settled(failed.id);
    expect((await svc.getRun(admin, failed.id)).results[0]).toMatchObject({ passed: false, reasons: ['session-failed'], sessionId: null });
    // A run left `running` by another process (restart).
    store.runs.set('stale', { ...run, id: 'stale', status: 'running', startedAt: new Date(Date.UTC(2026, 10, 28, 9)) });
    const fresh = evalService({ store }).svc;
    expect((await fresh.getRun(admin, 'stale')).run).toMatchObject({ status: 'failed', failureCode: 'interrupted' });
    const next = await fresh.startRun(admin, set.id);
    expect(store.runs.get('stale')).toMatchObject({ status: 'failed', failureCode: 'interrupted' });
    await fresh.settled(next.id);
  });

  it('REQ-EVL-001 发起人须能进入该空间（会话以其身份新建）；存储失败时运行结束为 failed', async () => {
    const store = new MemEvalStore();
    const { svc } = evalService({ store });
    const notMember = principal('dddddddd-dddd-4ddd-8ddd-dddddddddddd', { admin: true });
    const { set } = await svc.createSet(notMember, SPACE, { name: '合成', cases: CASES });
    await expect(svc.startRun(notMember, set.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.startRun(admin, set.id, { preset: 'Bad Name' })).rejects.toMatchObject({ status: 400 });
    store.failPut = true;
    const run = await svc.startRun(admin, set.id);
    await svc.settled(run.id);
    expect(store.runs.get(run.id)).toMatchObject({ status: 'failed', failureCode: 'store-failed' });
  });
});

class MemFeedbackStore implements FeedbackStore {
  rows = new Map<string, FeedbackRecord>();
  async upsert(_t: string, r: Omit<FeedbackRecord, 'createdAt' | 'updatedAt'>) {
    const now = new Date('2026-11-28T08:00:00Z');
    const saved = { ...r, createdAt: now, updatedAt: now };
    this.rows.set(`${r.sessionId}:${r.seq}`, saved);
    return saved;
  }
  async remove(_t: string, sessionId: string, seq: number) {
    return this.rows.delete(`${sessionId}:${seq}`);
  }
  async listBySession(_t: string, sessionId: string) {
    return [...this.rows.values()].filter((r) => r.sessionId === sessionId);
  }
  async list(_t: string, f: { spaceIds: 'all' | readonly string[]; rating?: 'up' | 'down' }): Promise<FeedbackListRow[]> {
    return [...this.rows.values()].filter((r) => (f.spaceIds === 'all' || f.spaceIds.includes(r.spaceId)) && (f.rating === undefined || r.rating === f.rating)).map((r) => ({ ...r, memberLogin: 'doctor', memberName: '演示医生' }));
  }
}

const S1 = '12345678-aaaa-4aaa-8aaa-000000000001';
function turnSource(): SessionTurnSource {
  return {
    session: async (p, id) => {
      if (id !== S1 || p.memberId !== DOCTOR) throw new DomainError('not-found', '会话不存在');
      return { id, spaceId: SPACE, memberId: DOCTOR, model: 'local-qwen' };
    },
    events: async () => [ev(1, 'session.started'), ev(2, 'user.message', { text: '合成问题' }), ev(3, 'message.delta', { text: '合成回复' }), ev(4, 'turn.end'), ev(5, 'user.message', { text: '无回复' }), ev(6, 'turn.failed')],
  };
}

describe('规格 056 反馈落库', () => {
  it('REQ-EVL-002 只有会话本人可评价、该轮须有回复；意见 ≤ 500 字并经敏感标识检测；审计只记元数据', async () => {
    const store = new MemFeedbackStore();
    const audit: AuditEvent[] = [];
    const svc = new FeedbackService({ store, turns: turnSource(), audit: { record: (e) => void audit.push(e) } });
    expect(await svc.put(doctor, S1, 2, { rating: 'down', comment: '合成意见：没有说明复诊时间' })).toMatchObject({ seq: 2, rating: 'down', comment: '合成意见：没有说明复诊时间' });
    expect(audit.at(-1)).toMatchObject({ type: 'feedback.recorded', after: { sessionId: S1, seq: 2, rating: 'down', comment: true } });
    expect(JSON.stringify(audit)).not.toContain('合成意见');
    await expect(svc.put(owner, S1, 2, { rating: 'up' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.put(doctor, S1, 5, { rating: 'up' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.put(doctor, S1, 99, { rating: 'up' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.put(doctor, S1, 2, { rating: 'up', comment: 'x'.repeat(501) })).rejects.toMatchObject({ status: 400 });
    await expect(svc.put(doctor, S1, 2, { rating: 'up', comment: '回电 13812345678' })).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    expect(await svc.listMine(doctor, S1)).toEqual([expect.objectContaining({ seq: 2, rating: 'down' })]);
    await svc.put(doctor, S1, 2, { rating: 'up', comment: '' });
    expect((await svc.listMine(doctor, S1))[0]).toMatchObject({ rating: 'up', comment: null });
    await svc.remove(doctor, S1, 2);
    expect(await svc.listMine(doctor, S1)).toEqual([]);
    expect(audit.at(-1)).toMatchObject({ type: 'feedback.removed' });
  });

  it('REQ-EVL-002 点评列表：租户管理员全部、空间负责人只自己的空间、成员 403；会话 id 只给前 8 位', async () => {
    const store = new MemFeedbackStore();
    const svc = new FeedbackService({ store, turns: turnSource(), audit: { record: () => undefined } });
    await svc.put(doctor, S1, 2, { rating: 'down', comment: '合成意见' });
    const rows = await svc.review(admin);
    expect(rows).toEqual([expect.objectContaining({ sessionPrefix: '12345678', rating: 'down', comment: '合成意见', memberName: '演示医生' })]);
    expect(JSON.stringify(rows)).not.toContain(S1);
    expect(await svc.review(owner, { spaceId: SPACE })).toHaveLength(1);
    expect(await svc.review(owner, { rating: 'up' })).toHaveLength(0);
    await expect(svc.review(owner, { spaceId: OTHER })).rejects.toMatchObject({ status: 403 });
    await expect(svc.review(doctor)).rejects.toMatchObject({ status: 403 });
  });

  it('REQ-EVL-002 审计写入失败即拒绝', async () => {
    const store = new MemFeedbackStore();
    const svc = new FeedbackService({ store, turns: turnSource(), audit: { record: () => Promise.reject(new Error('down')) } });
    await expect(svc.put(doctor, S1, 2, { rating: 'up' })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
  });
});

describe('规格 056 P1 评测会话不出现在会话列表', () => {
  it('REQ-EVL-001 已记录与运行中的评测会话都被隐藏；列表过滤读取失败时不隐藏任何会话', async () => {
    const { SessionService } = await import('../src/sessions.ts');
    const svc = new SessionService({
      pool: { onKernelEvent: noop, onInstanceFailure: noop, onInstanceRecovery: noop } as never,
      kernels: {} as never,
      tenancy: { assertCanEnterSpace: async () => ({}) } as never,
      workspace: {} as never,
      credentials: {} as never,
      store: { listByMember: async () => [sessionRec('s-normal'), sessionRec('s-eval')] } as never,
      events: {} as never,
      config: {} as never,
      audit: { record: noop },
    });
    expect((await svc.list(admin)).map((s) => s.id)).toEqual(['s-normal', 's-eval']);
    const store = new MemEvalStore();
    const { svc: evaluation } = evalService({ store });
    store.evalSessionIds = async () => ['s-eval'];
    svc.attachListFilter((t, m) => evaluation.hiddenSessions(t, m));
    expect((await svc.list(admin)).map((s) => s.id)).toEqual(['s-normal']);
    svc.attachListFilter(() => Promise.reject(new Error('db down')));
    expect((await svc.list(admin)).map((s) => s.id)).toEqual(['s-normal', 's-eval']);
  });

  it('REQ-EVL-001 运行中尚未记录结果的会话也被隐藏', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const store = new MemEvalStore();
    const audit: AuditEvent[] = [];
    const sessions = fakeSessions({});
    const slow: EvalSessionPort = { ...sessions, ask: async (...args) => (await gate, sessions.ask(...args)) };
    const svc = new EvaluationService({ store, audit: { record: (e) => void audit.push(e) }, sessions: slow, spaceOf: async () => ({ id: SPACE, status: 'active' }), canEnterSpace: async () => true });
    const { set } = await svc.createSet(admin, SPACE, { name: '合成', cases: [CASES[0]!] });
    const run = await svc.startRun(admin, set.id);
    await new Promise((r) => setTimeout(r, 5));
    const hidden = await svc.hiddenSessions(T, ADMIN);
    expect(hidden.size).toBe(1);
    release();
    await svc.settled(run.id);
    expect([...(await svc.hiddenSessions(T, ADMIN))]).toEqual([...hidden]);
  });
});
