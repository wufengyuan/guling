// Spec 056 package B: the knowledge base routes (knowledge.yaml) — registered from the document with fastify +
// registerOpenApi (not buildApp: the shared composition is integrated separately), schema-checked before the handler,
// 401 without a session, 403 for members, 404 for space owners outside their spaces, the real core service behind them
// over an in-memory store (serialisation of its output against the response schemas). Synthetic documents only.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type Principal } from '@guling/core';
import { KnowledgeService } from '../../../packages/core/src/knowledge/index.ts';
import { memKnowledgeStore } from '../../../packages/core/test/knowledge-fakes.ts';
import { KB_ROUTE_EXTRAS, knowledgeHandlers, type KnowledgeApi } from '../src/handlers/knowledge.ts';
import { operations, registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const SPACE = '00000000-0000-4000-8000-0000000000bb';
const OTHER = '00000000-0000-4000-8000-0000000000cc';
const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000a2';
const PRINCIPALS: Record<string, Principal> = {
  admin: { tenantId: T, memberId: ADMIN, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map(), memberships: new Set() },
  owner: { tenantId: T, memberId: OWNER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['space_owner']]]), memberships: new Set([SPACE]) },
  doctor: { tenantId: T, memberId: OWNER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['doctor']]]), memberships: new Set([SPACE]) },
};

let app: FastifyInstance | undefined;
afterEach(async () => app?.close());

/** The test principal named by the `x-test-as` header (no header: unauthenticated). */
async function authenticate(req: FastifyRequest): Promise<void> {
  const who = req.headers['x-test-as'];
  const principal = typeof who === 'string' ? PRINCIPALS[who] : undefined;
  if (principal === undefined) throw new DomainError('unauthenticated', '请先登录');
  req.ctx = { principal, session: {} as never };
}

async function build(knowledge: KnowledgeApi | undefined): Promise<FastifyInstance> {
  const a = Fastify({ logger: false, bodyLimit: 1_000_000, ajv: { customOptions: { removeAdditional: false } } });
  // The same error mapping as app.ts.
  a.setErrorHandler((error, _req, reply) => {
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.publicCode, message: error.message, ...(error.details ? { details: error.details } : {}), traceId: 't' });
    const e = error as { validation?: unknown; statusCode?: number };
    if (e.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', traceId: 't' });
    if (e.statusCode !== undefined && e.statusCode < 500) return reply.status(e.statusCode).send({ code: 'invalid', message: '请求无效', traceId: 't' });
    return reply.status(500).send({ code: 'internal', message: String(error), traceId: 't' });
  });
  registerOpenApi(a, loadOpenApi('knowledge'), knowledgeHandlers({ knowledge }), authenticate, KB_ROUTE_EXTRAS);
  await a.ready();
  return a;
}

const GUIDE = ['# 门诊随访规范（合成）', '', '## 随访频率', '', '高血压患者每月随访一次。', '', '## 随访方式', '', '优先电话随访。'].join('\n');

describe('REQ-KB-002 知识库接口（规格 056 包 B）', () => {
  it('REQ-KB-002 按文档注册全部路由；未登录 401；请求体在处理前校验', async () => {
    app = await build(new KnowledgeService({ store: memKnowledgeStore([SPACE, OTHER]).store, audit: { record: () => undefined } }));
    for (const op of operations(loadOpenApi('knowledge'))) expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/admin/spaces/${SPACE}/kb/documents` })).statusCode).toBe(401);
    const as = { 'x-test-as': 'admin' };
    for (const payload of [{ title: '合成', level: 'L1' }, { title: '合成', level: 'L1', content: 'x', extra: 1 }, { title: '', level: 'L1', content: 'x' }, { title: '合成', level: 'L1', content: 'x', format: 'pdf' }]) {
      expect((await app.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/kb/documents`, headers: as, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await app.inject({ method: 'GET', url: '/api/admin/spaces/not-a-uuid/kb/documents', headers: as })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/kb/search`, headers: as, payload: { query: '' } })).statusCode).toBe(400);
  });

  it('REQ-KB-003 入库 → 片段带出处 → 新版本后检索只命中新版本、旧版本仍可查看 → 停用', async () => {
    app = await build(new KnowledgeService({ store: memKnowledgeStore([SPACE, OTHER]).store, audit: { record: () => undefined } }));
    const as = { 'x-test-as': 'owner' };
    const created = await app.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/kb/documents`, headers: as, payload: { title: '门诊随访规范（合成）', level: 'L1', format: 'markdown', content: GUIDE } });
    expect(created.statusCode, created.body).toBe(201);
    const d = created.json() as { document: { id: string; currentVersionId: string; chunkCount: number; createdAt: string }; versions: { id: string }[] };
    expect(d.document.chunkCount).toBe(2);
    expect(d.document.createdAt).toBe(new Date(0).toISOString());
    const chunks = await app.inject({ method: 'GET', url: `/api/admin/kb/versions/${d.versions[0]!.id}/chunks`, headers: as });
    expect(chunks.json()).toMatchObject({ version: { version: 1, current: true }, chunks: [{ seq: 1, heading: '门诊随访规范（合成） › 随访频率', text: '高血压患者每月随访一次。' }, { seq: 2 }] });
    const v2 = await app.inject({ method: 'POST', url: `/api/admin/kb/documents/${d.document.id}/versions`, headers: as, payload: { content: GUIDE.replace('每月', '每两周') } });
    expect(v2.statusCode, v2.body).toBe(201);
    const search = await app.inject({ method: 'POST', url: `/api/admin/spaces/${SPACE}/kb/search`, headers: as, payload: { query: '高血压 随访' } });
    const hits = (search.json() as { hits: { version: number; text: string; heading?: string; start: number; end: number }[] }).hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.version === 2)).toBe(true);
    expect(hits[0]).toMatchObject({ text: '高血压患者每两周随访一次。', heading: '门诊随访规范（合成） › 随访频率' });
    expect((await app.inject({ method: 'GET', url: `/api/admin/kb/versions/${d.versions[0]!.id}/chunks`, headers: as })).json()).toMatchObject({ version: { version: 1, current: false } });
    expect((await app.inject({ method: 'GET', url: `/api/admin/kb/documents/${d.document.id}`, headers: as })).json()).toMatchObject({ versions: [{ version: 2, current: true }, { version: 1, current: false }] });
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/kb/documents/${d.document.id}`, headers: as })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/admin/spaces/${SPACE}/kb/documents`, headers: as })).json()).toMatchObject([{ status: 'retired' }]);
  });

  it('REQ-KB-002 L3、敏感内容与重复版本的错误码；成员 403；空间负责人越权 404；没有服务 503', async () => {
    app = await build(new KnowledgeService({ store: memKnowledgeStore([SPACE, OTHER]).store, audit: { record: () => undefined } }));
    const url = `/api/admin/spaces/${SPACE}/kb/documents`;
    const post = (as: string, payload: Record<string, unknown>, u = url) => app!.inject({ method: 'POST', url: u, headers: { 'x-test-as': as }, payload });
    expect((await post('admin', { title: '合成', level: 'L3', content: '正文' })).json()).toMatchObject({ code: 'level-too-high' });
    // A rule probe shaped like a mobile number (not a real person).
    const sensitive = await post('admin', { title: '合成', level: 'L1', content: '回访电话 13800138000' });
    expect(sensitive.statusCode).toBe(400);
    expect(sensitive.json()).toMatchObject({ code: 'sensitive-content', details: ['手机号'] });
    expect(sensitive.body).not.toContain('13800138000');
    const ok = (await post('admin', { title: '合成', level: 'L2', content: '正文' })).json() as { document: { id: string } };
    expect((await post('admin', { content: '正文' }, `/api/admin/kb/documents/${ok.document.id}/versions`)).json()).toMatchObject({ code: 'kb-unchanged' });
    expect((await app.inject({ method: 'GET', url, headers: { 'x-test-as': 'doctor' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/admin/spaces/${OTHER}/kb/documents`, headers: { 'x-test-as': 'owner' } })).statusCode).toBe(404);
    const other = (await post('admin', { title: '另一空间（合成）', level: 'L1', content: '正文' }, `/api/admin/spaces/${OTHER}/kb/documents`)).json() as { document: { id: string } };
    expect((await app.inject({ method: 'GET', url: `/api/admin/kb/documents/${other.document.id}`, headers: { 'x-test-as': 'owner' } })).statusCode).toBe(404);
    // A document under 1 MB whose JSON body is ~1.8 MB (escaped quotes) passes the route's body limit; above 1 MB the service refuses.
    const big = `${'"'.repeat(900)}\n\n`.repeat(1000);
    expect(JSON.stringify(big).length).toBeGreaterThan(1_000_000);
    expect((await post('admin', { title: '大文档（合成）', level: 'L1', content: big })).statusCode).toBe(201);
    expect((await post('admin', { title: '超大（合成）', level: 'L1', content: '字'.repeat(400_000) })).json()).toMatchObject({ code: 'kb-too-large' });
    await app.close();
    app = await build(undefined);
    expect((await app.inject({ method: 'GET', url, headers: { 'x-test-as': 'admin' } })).json()).toMatchObject({ code: 'knowledge-unavailable' });
  });
});
