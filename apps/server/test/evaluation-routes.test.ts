// Spec 056 package D: the evaluation, feedback and artifact routes (evaluation.yaml, artifacts.yaml) registered from their
// documents on a bare Fastify app (not buildApp: the shared composition is integrated separately) — 401 before the body,
// schema checks before the handler (a client-sent artifact `content` never reaches the service), the principal from the
// authentication hook, status codes and 503 without the services; and the eval runner's adapter over the session service
// (subscribe, prompt, reply from the stored events, timeout → cancel). Synthetic values only.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, EventLog, type EventStore, type Principal, type SessionRecord, type StoredEvent } from '@guling/core';
import { ArtifactService, type ArtifactRecord, type ArtifactStore } from '../../../packages/core/src/artifacts/index.ts';
import { EvaluationService, FeedbackService, type EvalSessionPort, type SessionTurnSource } from '../../../packages/core/src/evaluation/index.ts';
import { sessionEvalPort } from '../src/eval-runner.ts';
import { artifactHandlers } from '../src/handlers/artifacts.ts';
import { evaluationHandlers } from '../src/handlers/evaluation.ts';
import { operations, registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const SPACE = '00000000-0000-4000-8000-0000000000bb';
const SET = '00000000-0000-4000-8000-0000000000cc';
const SESSION = '00000000-0000-4000-8000-0000000000dd';
const ART = '00000000-0000-4000-8000-0000000000ee';
const ME = '00000000-0000-4000-8000-000000000001';
const principal: Principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map([[SPACE, ['member']]]), memberships: new Set([SPACE]) };

type Calls = { op: string; args: unknown[] }[];
function recorder<T extends object>(calls: Calls, results: Record<string, unknown>, fail: Record<string, DomainError> = {}): T {
  return new Proxy({} as T, {
    get: (_t, op: string) => async (...args: unknown[]) => {
      calls.push({ op, args });
      if (fail[op] !== undefined) throw fail[op];
      return results[op];
    },
  });
}

const NOW = new Date('2026-11-28T08:00:00Z');
const SET_REC = { id: SET, tenantId: T, spaceId: SPACE, name: '合成评测', createdBy: ME, createdAt: NOW, updatedAt: NOW, caseCount: 1 };
const CASE = { id: '00000000-0000-4000-8000-0000000000c1', position: 0, prompt: '合成提示', mustInclude: ['随访'], mustNotInclude: [], regex: null };
const RUN = { id: '00000000-0000-4000-8000-0000000000f1', tenantId: T, setId: SET, spaceId: SPACE, startedBy: ME, targetPreset: null, purpose: 'clinical', model: null, status: 'running', total: 1, done: 0, passed: 0, failureCode: null, startedAt: NOW, finishedAt: null };
const ARTIFACT: ArtifactRecord & { canReview: boolean } = {
  id: ART,
  tenantId: T,
  spaceId: SPACE,
  authorId: ME,
  authorLogin: 'doctor',
  authorName: '演示医生',
  title: '合成要点',
  scope: 'space',
  status: 'draft',
  content: '合成回复',
  sourceSessionId: SESSION,
  sourceSeq: 2,
  model: 'local-qwen',
  reviewerId: null,
  reviewNote: null,
  createdAt: NOW,
  updatedAt: NOW,
  submittedAt: null,
  decidedAt: null,
  canReview: false,
};

async function authenticate(req: FastifyRequest): Promise<void> {
  if (req.headers['x-test-auth'] !== 'yes') throw new DomainError('unauthenticated', '请先登录');
  req.ctx = { session: {} as never, principal };
}

async function app(deps: { evaluation?: EvaluationService; feedback?: FeedbackService; artifacts?: ArtifactService }): Promise<FastifyInstance> {
  const a = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  a.setErrorHandler((error, _req, reply) => {
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.publicCode, message: error.message, traceId: 't' });
    const e = error as { validation?: unknown; statusCode?: number };
    if (e.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', traceId: 't' });
    return reply.status(e.statusCode ?? 500).send({ code: 'internal', message: String(error), traceId: 't' });
  });
  registerOpenApi(a, loadOpenApi('evaluation'), evaluationHandlers(deps), authenticate);
  registerOpenApi(a, loadOpenApi('artifacts'), artifactHandlers(deps), authenticate);
  await a.ready();
  return a;
}
const auth = { 'x-test-auth': 'yes' };

describe('规格 056 评测与反馈接口', () => {
  it('REQ-EVL-001 按文档注册、未登录 401、请求体在处理前校验、身份取自认证、状态码', async () => {
    const calls: Calls = [];
    const evaluation = recorder<EvaluationService>(calls, {
      listSets: [SET_REC],
      createSet: { set: SET_REC, cases: [CASE] },
      getSet: { set: SET_REC, cases: [CASE] },
      startRun: RUN,
      listRuns: [RUN],
      getRun: { run: { ...RUN, status: 'completed', done: 1, passed: 1 }, results: [{ caseId: CASE.id, position: 0, prompt: '合成提示', passed: true, reasons: [], replyExcerpt: '随访专线', sessionId: SESSION, durationMs: 1200, change: 'new-case' }], previousRunId: null, newFailures: 0, newPasses: 0 },
    }, { deleteSet: new DomainError('conflict', '该评测集正在运行', { publicCode: 'eval-busy' }) });
    const a = await app({ evaluation, feedback: recorder<FeedbackService>(calls, {}) });
    for (const op of operations(loadOpenApi('evaluation'))) expect(a.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    // 401 comes before body validation.
    expect((await a.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/eval-sets`, payload: { bad: true } })).statusCode).toBe(401);
    const listed = await a.inject({ method: 'GET', url: `/api/admin/spaces/${SPACE}/eval-sets`, headers: auth });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ sets: [{ id: SET, spaceId: SPACE, name: '合成评测', createdBy: ME, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), caseCount: 1 }] });
    expect(JSON.stringify(listed.json())).not.toContain(T);
    const created = await a.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/eval-sets`, headers: auth, payload: { name: '合成评测', cases: [{ prompt: '合成提示', mustInclude: ['随访'] }] } });
    expect(created.statusCode).toBe(201);
    expect(calls.at(-1)).toMatchObject({ op: 'createSet', args: [principal, SPACE, { name: '合成评测' }] });
    for (const payload of [{ name: 'x', cases: [] }, { name: '', cases: [{ prompt: 'p' }] }, { name: 'x', cases: [{ prompt: 'p', extra: 1 }] }, { name: 'x', cases: Array.from({ length: 51 }, () => ({ prompt: 'p' })) }]) {
      expect((await a.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/eval-sets`, headers: auth, payload })).statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    }
    expect((await a.inject({ method: 'GET', url: '/api/admin/spaces/not-a-uuid/eval-sets', headers: auth })).statusCode).toBe(400);
    const started = await a.inject({ method: 'POST', url: `/api/admin/eval-sets/${SET}/runs`, headers: auth, payload: { preset: 'ward-notes' } });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ id: RUN.id, status: 'running', finishedAt: null });
    expect((await a.inject({ method: 'POST', url: `/api/admin/eval-sets/${SET}/runs`, headers: auth, payload: { preset: 'Bad Name' } })).statusCode).toBe(400);
    const run = await a.inject({ method: 'GET', url: `/api/admin/eval-runs/${RUN.id}`, headers: auth });
    expect(run.json()).toMatchObject({ run: { status: 'completed', passed: 1 }, results: [{ change: 'new-case', replyExcerpt: '随访专线' }] });
    const busy = await a.inject({ method: 'DELETE', url: `/api/admin/eval-sets/${SET}`, headers: auth });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ code: 'eval-busy' });
    await a.close();
  });

  it('REQ-EVL-002 反馈：只把评分与意见交给服务，seq 为正整数，删除 204，点评列表', async () => {
    const calls: Calls = [];
    const feedback = recorder<FeedbackService>(calls, {
      put: { seq: 2, rating: 'down', comment: '合成意见', updatedAt: NOW },
      listMine: [{ seq: 2, rating: 'down', comment: null, updatedAt: NOW }],
      review: [{ sessionPrefix: '00000000', seq: 2, spaceId: SPACE, memberId: ME, memberLogin: 'doctor', memberName: '演示医生', rating: 'down', comment: '合成意见', updatedAt: NOW }],
    });
    const a = await app({ feedback });
    const put = await a.inject({ method: 'PUT', url: `/api/sessions/${SESSION}/feedback/2`, headers: auth, payload: { rating: 'down', comment: '合成意见' } });
    expect(put.statusCode).toBe(200);
    expect(calls.at(-1)).toMatchObject({ op: 'put', args: [principal, SESSION, 2, { rating: 'down', comment: '合成意见' }] });
    for (const [url, payload] of [
      [`/api/sessions/${SESSION}/feedback/0`, { rating: 'up' }],
      [`/api/sessions/${SESSION}/feedback/2`, { rating: 'meh' }],
      [`/api/sessions/${SESSION}/feedback/2`, { rating: 'up', comment: 'x'.repeat(501) }],
      [`/api/sessions/${SESSION}/feedback/2`, { rating: 'up', memberId: ME }],
    ] as const) {
      expect((await a.inject({ method: 'PUT', url, headers: auth, payload })).statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
    }
    expect((await a.inject({ method: 'GET', url: `/api/sessions/${SESSION}/feedback`, headers: auth })).json()).toEqual({ feedback: [{ seq: 2, rating: 'down', comment: null, updatedAt: NOW.toISOString() }] });
    expect((await a.inject({ method: 'DELETE', url: `/api/sessions/${SESSION}/feedback/2`, headers: auth })).statusCode).toBe(204);
    const review = await a.inject({ method: 'GET', url: `/api/admin/feedback?spaceId=${SPACE}&rating=down`, headers: auth });
    expect(review.json().feedback[0]).toMatchObject({ sessionPrefix: '00000000', memberName: '演示医生' });
    expect(calls.at(-1)).toMatchObject({ op: 'review', args: [principal, { spaceId: SPACE, rating: 'down' }] });
    await a.close();
  });

  it('没有服务时 503', async () => {
    const a = await app({});
    expect((await a.inject({ method: 'GET', url: `/api/admin/spaces/${SPACE}/eval-sets`, headers: auth })).json()).toMatchObject({ code: 'evaluation-unavailable' });
    expect((await a.inject({ method: 'GET', url: `/api/sessions/${SESSION}/feedback`, headers: auth })).statusCode).toBe(503);
    expect((await a.inject({ method: 'GET', url: '/api/artifacts', headers: auth })).json()).toMatchObject({ code: 'artifacts-unavailable' });
    await a.close();
  });
});

describe('规格 056 产物接口', () => {
  it('REQ-ART-001 沉淀只接受会话、轮次、标题与范围（客户端内容被拒绝）；审核接口与状态码；列表不含内容', async () => {
    const calls: Calls = [];
    const { content: _c, ...summary } = ARTIFACT;
    const artifacts = recorder<ArtifactService>(calls, { create: ARTIFACT, get: ARTIFACT, submit: { ...ARTIFACT, status: 'pending' }, list: [summary], review: [{ ...summary, canReview: true }] }, { approve: new DomainError('forbidden', '不能审核自己的产物', { publicCode: 'self-review' }) });
    const a = await app({ artifacts });
    for (const op of operations(loadOpenApi('artifacts'))) expect(a.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    expect((await a.inject({ method: 'POST', url: '/api/artifacts', payload: {} })).statusCode).toBe(401);
    const body = { sessionId: SESSION, seq: 2, title: '合成要点', scope: 'space' };
    const created = await a.inject({ method: 'POST', url: '/api/artifacts', headers: auth, payload: body });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: ART, content: '合成回复', status: 'draft' });
    expect(calls.at(-1)).toEqual({ op: 'create', args: [principal, body] });
    const n = calls.length;
    for (const payload of [{ ...body, content: '伪造内容' }, { ...body, scope: 'world' }, { ...body, seq: 0 }, { ...body, title: '' }]) {
      expect((await a.inject({ method: 'POST', url: '/api/artifacts', headers: auth, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(calls.length).toBe(n);
    const listed = await a.inject({ method: 'GET', url: '/api/artifacts?view=mine', headers: auth });
    expect(listed.json().artifacts[0]).not.toHaveProperty('content');
    expect(calls.at(-1)).toMatchObject({ op: 'list', args: [principal, 'mine'] });
    expect((await a.inject({ method: 'GET', url: '/api/artifacts?view=all', headers: auth })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: `/api/artifacts/${ART}/submit`, headers: auth })).json()).toMatchObject({ status: 'pending' });
    const self = await a.inject({ method: 'POST', url: `/api/artifacts/${ART}/approve`, headers: auth });
    expect(self.statusCode).toBe(403);
    expect(self.json()).toMatchObject({ code: 'self-review' });
    expect((await a.inject({ method: 'POST', url: `/api/artifacts/${ART}/reject`, headers: auth, payload: { note: 'x'.repeat(201) } })).statusCode).toBe(400);
    await a.inject({ method: 'POST', url: `/api/artifacts/${ART}/reject`, headers: auth });
    expect(calls.at(-1)).toMatchObject({ op: 'reject', args: [principal, ART, undefined] });
    const review = await a.inject({ method: 'GET', url: `/api/admin/artifacts?status=pending`, headers: auth });
    expect(review.json().artifacts[0]).toMatchObject({ canReview: true, authorName: '演示医生' });
    expect(review.json().artifacts[0]).not.toHaveProperty('content');
    await a.close();
  });

  it('REQ-ART-001 端到端（内存仓储）：内容来自会话事件', async () => {
    const rows = new Map<string, ArtifactRecord>();
    const store: ArtifactStore = {
      insert: async (tenantId, r) => {
        const rec = { ...r, id: ART, tenantId, reviewerId: null, reviewNote: null, createdAt: NOW, updatedAt: NOW, submittedAt: null, decidedAt: null };
        rows.set(ART, rec);
        return rec;
      },
      get: async (_t, id) => rows.get(id),
      transition: async () => undefined,
      list: async () => [],
    };
    const turns: SessionTurnSource = {
      session: async () => ({ id: SESSION, spaceId: SPACE, memberId: ME, model: 'local-qwen' }),
      events: async () => [ev(1, 'user.message', { text: '合成问题' }), ev(2, 'message.delta', { text: '来自事件的合成回复' }), ev(3, 'turn.end')],
    };
    const a = await app({ artifacts: new ArtifactService({ store, turns, audit: { record: () => undefined } }) });
    const r = await a.inject({ method: 'POST', url: '/api/artifacts', headers: auth, payload: { sessionId: SESSION, seq: 1, title: '合成', scope: 'private' } });
    expect(r.json()).toMatchObject({ content: '来自事件的合成回复', status: 'published' });
    await a.close();
  });
});

const ev = (seq: number, type: string, payload: Record<string, unknown> = {}): StoredEvent => ({ seq, type, payload, at: NOW.toISOString() });

class MemEvents implements EventStore {
  rows = new Map<string, StoredEvent[]>();
  async append(_t: string, sessionId: string, type: string, payload: Record<string, unknown>) {
    const list = this.rows.get(sessionId) ?? [];
    const e = { seq: list.length + 1, type, payload, at: NOW.toISOString() };
    list.push(e);
    this.rows.set(sessionId, list);
    return e;
  }
  async after(_t: string, sessionId: string, seq: number, limit: number) {
    return (this.rows.get(sessionId) ?? []).filter((e) => e.seq > seq).slice(0, limit);
  }
}

/** A stand-in for SessionService: its turn writes the events a kernel turn would (`reply` undefined: the turn never ends). */
function fakeSessions(reply: string | undefined) {
  const events = new EventLog(new MemEvents());
  const log: string[] = [];
  const sessions = {
    events,
    async create(p: Principal, input: { spaceId: string; purpose: string; preset?: string }) {
      log.push(`create:${p.memberId}:${input.spaceId}:${input.preset ?? 'default'}`);
      await events.append(T, SESSION, 'session.started', {});
      return { id: SESSION, model: 'local-qwen' } as SessionRecord;
    },
    async prompt(_p: Principal, id: string, text: string) {
      log.push(`prompt:${text}`);
      await events.append(T, id, 'user.message', { text });
      if (reply !== undefined) {
        setTimeout(() => {
          void (async () => {
            await events.append(T, id, 'message.delta', { text: reply.slice(0, 3) });
            await events.append(T, id, 'message.delta', { text: reply.slice(3) });
            await events.append(T, id, 'turn.end', { stopReason: 'end_turn' });
          })();
        }, 5);
      }
      return { queued: 1 };
    },
    async cancel() {
      log.push('cancel');
    },
    async close() {
      log.push('close');
    },
    async get() {
      return { id: SESSION, spaceId: SPACE, memberId: ME, model: 'local-qwen' } as SessionRecord;
    },
  };
  return { sessions, log };
}

describe('规格 056 评测执行器（会话服务适配）', () => {
  it('REQ-EVL-001 以发起人身份新建会话、先订阅再发送、回复取自已存事件；超时取消该轮', async () => {
    const ok = fakeSessions('合成回复：请拨打随访专线');
    const port: EvalSessionPort = sessionEvalPort(ok.sessions as never);
    const opened = await port.open(principal, { spaceId: SPACE, purpose: 'clinical', preset: 'ward-notes' });
    expect(opened).toEqual({ sessionId: SESSION, model: 'local-qwen' });
    expect(await port.ask(principal, SESSION, '合成提示', 5_000)).toEqual({ reply: '合成回复：请拨打随访专线' });
    await port.close(principal, SESSION);
    expect(ok.log).toEqual([`create:${ME}:${SPACE}:ward-notes`, 'prompt:合成提示', 'close']);
    const hang = fakeSessions(undefined);
    expect(await sessionEvalPort(hang.sessions as never).ask(principal, SESSION, '合成提示', 30)).toEqual({ failure: 'timeout' });
    expect(hang.log).toContain('cancel');
  });

  it('REQ-EVL-001 与评测服务连起来：一条用例跑完并判定', async () => {
    const ok = fakeSessions('请拨打随访专线');
    const results: unknown[] = [];
    let run: Record<string, unknown> | undefined;
    const svc = new EvaluationService({
      store: {
        getSet: async () => SET_REC,
        cases: async () => [CASE],
        runningRun: async () => undefined,
        insertRun: async () => (run = { ...RUN }) as never,
        putResult: async (_t: string, _r: string, result: unknown) => void results.push(result),
        finishRun: async (_t: string, _r: string, status: string) => void Object.assign(run!, { status }),
      } as never,
      audit: { record: () => undefined },
      sessions: sessionEvalPort(ok.sessions as never),
      spaceOf: async () => ({ id: SPACE, status: 'active' }),
      canEnterSpace: async () => true,
    });
    const started = await svc.startRun(principal, SET);
    await svc.settled(started.id);
    expect(results).toEqual([expect.objectContaining({ caseId: CASE.id, passed: true, replyExcerpt: '请拨打随访专线', sessionId: SESSION })]);
    expect(run).toMatchObject({ status: 'completed' });
    expect(ok.log.at(-1)).toBe('close');
  });
});
