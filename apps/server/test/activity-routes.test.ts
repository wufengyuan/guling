// Spec 057 P0-3: the space activity routes (space-activities.yaml). Built with fastify + registerOpenApi on the documented
// paths; the service is a stub that records what the transport hands it (the principal always from the session; a share
// carries (session, turn) only — a client-supplied body never reaches the service). Response schemas serialise what the
// workbench needs and never the source session id. Synthetic values only.
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type ActivityMessage, type ActivityRecord, type Principal } from '@guling/core';
import { activityHandlers } from '../src/handlers/activities.ts';
import { registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const ME = '00000000-0000-4000-8000-0000000000dd';
const SPACE = '00000000-0000-4000-8000-000000000002';
const ACT = '00000000-0000-4000-8000-000000000010';
const SESSION = '00000000-0000-4000-8000-000000000020';
const principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]), memberships: new Set([SPACE]) } as Principal;

async function authenticate(request: FastifyRequest): Promise<void> {
  if (request.headers.cookie !== 'guling_session=ok') throw new DomainError('unauthenticated', '请先登录');
  request.ctx = { session: { currentSpaceId: null } as never, principal };
}

const at = new Date('2026-11-30T08:00:00Z');
const activity: ActivityRecord = { id: ACT, tenantId: T, spaceId: SPACE, title: '合成 MDT', kind: 'mdt', status: 'open', leadMemberId: ME, secretaryMemberId: ME, createdBy: ME, summarySessionId: SESSION, createdAt: at, updatedAt: at, closedAt: null };
const message: ActivityMessage = { id: '00000000-0000-4000-8000-000000000030', seq: 1, activityId: ACT, authorId: ME, authorName: '演示医生', kind: 'share', body: '合成回复', sourceSessionId: SESSION, sourceSeq: 2, createdAt: at, favorite: false };
const calls: unknown[][] = [];
const svc = {
  list: async (p: Principal, spaceId: string) => (calls.push(['list', p.memberId, spaceId]), [{ ...activity, myRole: 'lead', memberCount: 3, favorite: true }]),
  create: async (p: Principal, spaceId: string, input: unknown) => (calls.push(['create', p.memberId, spaceId, input]), activity),
  share: async (p: Principal, id: string, input: unknown) => (calls.push(['share', p.memberId, id, input]), message),
  postText: async (_p: Principal, _id: string, text: string) => {
    if (text === 'closed') throw new DomainError('conflict', '活动已结束', { publicCode: 'activity-closed' });
    return { ...message, kind: 'text', body: text, sourceSessionId: null, sourceSeq: null };
  },
  messages: async (_p: Principal, id: string, after: number) => (calls.push(['messages', id, after]), [message]),
  get: async () => {
    throw new DomainError('not-found', '活动不存在', { publicCode: 'not-found' });
  },
  summary: async () => ({ state: 'ready', sessionId: SESSION, seq: 2, text: '合成纪要' }),
  requestSummary: async () => ({ sessionId: SESSION }),
};

const app = Fastify();
app.setErrorHandler((error: Error & { statusCode?: number; status?: number; publicCode?: string }, request, reply) =>
  reply.status(error instanceof DomainError ? error.status : (error.statusCode ?? 500)).send({ code: error instanceof DomainError ? error.publicCode : 'internal', message: String(error.message).slice(0, 200), traceId: request.id }),
);
registerOpenApi(app, loadOpenApi('space-activities'), activityHandlers({ activities: svc as never }), authenticate);
const off = Fastify();
off.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => reply.status(error instanceof DomainError ? error.status : (error.statusCode ?? 500)).send({ code: error instanceof DomainError ? error.publicCode : 'internal', message: 'x', traceId: request.id }));
registerOpenApi(off, loadOpenApi('space-activities'), activityHandlers({}), authenticate);
afterAll(async () => Promise.all([app.close(), off.close()]));
const cookie = { cookie: 'guling_session=ok' };

describe('REQ-TEN-001 空间活动接口（规格 057 P0-3）', () => {
  it('REQ-TEN-001 未登录 401；服务未装配 503 activities-unavailable', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/spaces/${SPACE}/activities` })).statusCode).toBe(401);
    const r = await off.inject({ method: 'GET', url: `/api/spaces/${SPACE}/activities`, headers: cookie });
    expect(r.statusCode).toBe(503);
    expect(r.json().code).toBe('activities-unavailable');
  });

  it('REQ-TEN-001 发起活动：主体来自会话，多余字段（如创建者）不会传给服务', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/spaces/${SPACE}/activities`, headers: cookie, payload: { title: '合成 MDT', kind: 'mdt', leadMemberId: ME, secretaryMemberId: ME, memberIds: [], createdBy: SPACE } });
    expect(r.statusCode, r.body).toBe(201);
    expect(calls.at(-1)).toEqual(['create', ME, SPACE, { title: '合成 MDT', kind: 'mdt', leadMemberId: ME, secretaryMemberId: ME, memberIds: [] }]);
    expect(r.json()).toEqual({ id: ACT, spaceId: SPACE, title: '合成 MDT', kind: 'mdt', status: 'open', leadMemberId: ME, secretaryMemberId: ME, createdBy: ME, createdAt: at.toISOString(), closedAt: null });
    const bad = await app.inject({ method: 'POST', url: `/api/spaces/${SPACE}/activities`, headers: cookie, payload: { title: 'x', kind: 'party', leadMemberId: ME, secretaryMemberId: ME } });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-TEN-001 分享只带会话与轮次：客户端的正文被丢弃；响应不含来源会话 id', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/activities/${ACT}/shares`, headers: cookie, payload: { sessionId: SESSION, seq: 2, body: '伪造内容' } });
    expect(r.statusCode, r.body).toBe(201);
    expect(calls.at(-1)).toEqual(['share', ME, ACT, { sessionId: SESSION, seq: 2 }]);
    expect(r.json()).toEqual({ id: message.id, seq: 1, activityId: ACT, authorId: ME, authorName: '演示医生', kind: 'share', body: '合成回复', createdAt: at.toISOString(), favorite: false });
    expect(r.body).not.toContain(SESSION);
  });

  it('REQ-TEN-001 列表带我的角色、人数与收藏；消息轮询带 after；服务拒绝原样返回', async () => {
    const list = await app.inject({ method: 'GET', url: `/api/spaces/${SPACE}/activities`, headers: cookie });
    expect(list.json().activities[0]).toMatchObject({ id: ACT, myRole: 'lead', memberCount: 3, favorite: true });
    const msgs = await app.inject({ method: 'GET', url: `/api/activities/${ACT}/messages?after=5`, headers: cookie });
    expect(msgs.statusCode, msgs.body).toBe(200);
    expect(calls.at(-1)).toEqual(['messages', ACT, 5]);
    expect((await app.inject({ method: 'GET', url: `/api/activities/${ACT}`, headers: cookie })).statusCode).toBe(404);
    const closed = await app.inject({ method: 'POST', url: `/api/activities/${ACT}/messages`, headers: cookie, payload: { text: 'closed' } });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().code).toBe('activity-closed');
  });

  it('REQ-TEN-001 汇总：请求 202 返回本人会话 id；状态带全文', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/activities/${ACT}/summary`, headers: cookie });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual({ sessionId: SESSION });
    const s = await app.inject({ method: 'GET', url: `/api/activities/${ACT}/summary`, headers: cookie });
    expect(s.json()).toEqual({ state: 'ready', sessionId: SESSION, text: '合成纪要' });
  });
});
