// Spec 054 end to end without Docker: the server API (real routes, real ModelProviderService over in-memory stores) → the
// write-only key vault → the real gateway (ModelGatewayService + HTTP listener + EgressGuard + provider probe) → a local
// fake HTTPS provider that records the Authorization header and the model of every request. Shows that a key update is
// used by the very next request (no restart; tenant providers and the platform row's tenant key alike), that a wrong key
// turns the test red and gives a clear Chinese error, and that a new default model is what the next session requests.
// Synthetic keys only.
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, ModelKeySource, ModelProviderService, compileFormats, isProviderBackend, memberBackend, memberKeyRef, memberModelName, memberProviderIdOf, type AuditEvent, type MemberProviderRecord, type MemberProviderStore, type ModelCatalogStore, type ModelEntry, type ModelProviderStore, type ModelRoute, type ProviderRecord, type ProviderStatusRecord } from '@guling/core';
import { buildApp } from '../../server/src/app.ts';
import { stubDeps } from '../../server/test/stubs.ts';
import { testPki } from '../../../packages/secrets/test/test-pki.ts';
import { listenGateway, providerNetwork, type Listening } from '../src/http.ts';
import { providerProbe } from '../src/providers.ts';
import { testSupervisor } from './supervisor-fixture.ts';
import { mintTestToken, testTokenKey } from './token.ts';

const T = '00000000-0000-4000-8000-0000000000aa'; // the stub server's tenant
const ADMIN = '00000000-0000-4000-8000-000000000001';
const SPACE = '00000000-0000-4000-8000-0000000000bb';
const INSTANCE = 'g00000000-abcdef01-a1b2c3';
/** 2026-11-27: the doctor's personal instance, and another member's personal instance of the same tenant. */
const PERSONAL = 'g00000000-abcdef01-p1p1p1';
const OTHER_PERSONAL = 'g00000000-abcdef01-p2p2p2';
const OTHER = '00000000-0000-4000-8000-000000000002';
const OWN = 'sk-synthetic-own-key-0001';
const K1 = 'sk-synthetic-first-0001';
const K2 = 'sk-synthetic-second-0002';
const WRONG = 'sk-synthetic-wrong-0000';
const PLATFORM = 'sk-synthetic-platform-01';
const TENANT_OWN = 'sk-synthetic-tenant-own-1';

const seen: { host: string; path: string; auth: string; model?: string }[] = [];
let upstream: Server;
let port = 0;
let gw: Listening;
let app: Awaited<ReturnType<typeof buildApp>>;
let cookie = '';
let as: 'admin' | 'doctor' = 'admin';
const audits: AuditEvent[] = [];
const vault = new Map<string, string>([[`guling/${T}/models/claude`, PLATFORM]]);
let providers: ModelProviderService;
let probeRef: ReturnType<typeof providerProbe>;
const tokenKey = testTokenKey();

beforeAll(async () => {
  // ── fake HTTPS provider ───────────────────────────────────────────────────────────────────────────────────────
  const pki = testPki('provider-test-ca');
  const leaf = pki.leaf({ dns: ['api.provider.test'], ips: ['127.0.0.1'] });
  upstream = createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const auth = String(req.headers.authorization ?? '');
      const model = raw === '' ? undefined : (JSON.parse(raw) as { model?: string }).model;
      seen.push({ host: String(req.headers.host), path: req.url ?? '', auth, ...(model === undefined ? {} : { model }) });
      if (auth === `Bearer ${WRONG}`) return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"invalid key"}}');
      if (req.url?.endsWith('/models')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm-a' }, { id: 'm-b' }, { id: 'm-c' }] }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `我是 ${model}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  port = (upstream.address() as AddressInfo).port;
  // Tenant providers: public-only by default; here the test host name resolves to loopback, trusted through the test CA.
  providerNetwork.allowPrivate = true;
  providerNetwork.resolve = async () => [{ address: '127.0.0.1', family: 4 }];
  providerNetwork.ca = pki.ca.certPem;

  // ── in-memory tables (what migration 0051 + model_catalog hold) ──────────────────────────────────────────────
  let seq = 0;
  const rows = { providers: new Map<string, ProviderRecord>(), status: new Map<string, ProviderStatusRecord>(), defaults: new Map<string, string>(), overrides: new Map<string, number>(), catalog: new Map<string, ModelEntry>(), platform: new Set<string>(), members: new Map<string, MemberProviderRecord>() };
  rows.catalog.set('claude', { name: 'claude', backend: 'claude-gate', backendModel: 'claude-sonnet', egress: true, keyRef: `openbao:kv/guling/${T}/models/claude`, updatedAt: new Date() });
  const store: ModelProviderStore = {
    list: async () => [...rows.providers.values()],
    lock: async (_t, id) => rows.providers.get(id),
    insert: async (_t, r) => {
      const rec = { ...r, keyVersion: ++seq, updatedAt: new Date() };
      rows.providers.set(r.id, rec);
      return rec;
    },
    update: async (_t, id, p) => {
      const cur = rows.providers.get(id)!;
      const next = { ...cur, ...(p.displayName ? { displayName: p.displayName } : {}), ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), keyVersion: p.bumpKey ? ++seq : cur.keyVersion };
      rows.providers.set(id, next);
      return next;
    },
    remove: async (_t, id) => void rows.providers.delete(id),
    statuses: async () => [...rows.status.values()],
    setStatus: async (_t, s) => {
      const rec = { ...s, testedAt: new Date() };
      rows.status.set(s.provider, rec);
      return rec;
    },
    removeStatus: async (_t, p) => void rows.status.delete(p),
    defaultModel: async (_t, m) => rows.defaults.get(m),
    setDefaultModel: async (_t, m, model) => void (model === null ? rows.defaults.delete(m) : rows.defaults.set(m, model)),
    backendKeys: async () => [...rows.overrides.keys()],
    setBackendKey: async (_t, b) => void rows.overrides.set(b, ++seq),
    platformModels: async () => [...rows.platform],
    addPlatformModel: async (_t, n) => void rows.platform.add(n),
    removePlatformModel: async (_t, n) => void rows.platform.delete(n),
  };
  // Migration 0054's member_model_providers, scoped by (tenant, member) like PgMemberProviderStore.
  const members: MemberProviderStore = {
    list: async (_t, m) => [...rows.members.values()].filter((r) => r.memberId === m),
    lock: async (_t, m, id) => (rows.members.get(id)?.memberId === m ? rows.members.get(id) : undefined),
    insert: async (_t, m, r) => {
      const rec = { ...r, memberId: m, keyVersion: ++seq, updatedAt: new Date() };
      rows.members.set(r.id, rec);
      return rec;
    },
    update: async (_t, m, id, p) => {
      const cur = rows.members.get(id)!;
      if (cur.memberId !== m) throw new Error('not mine');
      const next = { ...cur, ...(p.displayName ? { displayName: p.displayName } : {}), ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}), ...(p.models ? { models: p.models } : {}), keyVersion: p.bumpKey ? ++seq : cur.keyVersion };
      rows.members.set(id, next);
      return next;
    },
    remove: async (_t, m, id) => void (rows.members.get(id)?.memberId === m && rows.members.delete(id)),
  };
  const catalog: ModelCatalogStore = {
    list: async () => [...rows.catalog.values()],
    upsert: async (_t, e) => {
      const rec = { ...e, updatedAt: new Date() };
      rows.catalog.set(e.name, rec);
      return rec;
    },
    lockShared: async () => [],
    lockForDelete: async (_t, n) => rows.catalog.get(n),
    referencedBy: async () => [],
    remove: async (_t, n) => void rows.catalog.delete(n),
    getEgress: async () => true,
    setEgress: async () => true,
  };
  // PgModelRouteSource's join, over the same rows (tenant-scoped: only T has rows).
  const routes = {
    get: async (t: string, name: string): Promise<ModelRoute | undefined> => {
      if (name.startsWith('mp-')) {
        const id = memberProviderIdOf(name);
        const p = t === T && id !== undefined ? rows.members.get(id) : undefined;
        const bm = p?.models.find((m) => memberModelName(id!, m) === name);
        return p === undefined || bm === undefined ? undefined : { backend: memberBackend(id!), backendModel: bm, egress: true, keyRef: memberKeyRef(t, id!), provider: { url: p.baseUrl, kind: p.kind, keyVersion: p.keyVersion }, owner: p.memberId };
      }
      const c = t === T ? rows.catalog.get(name) : undefined;
      if (c === undefined) return undefined;
      const p = isProviderBackend(c.backend) ? rows.providers.get(c.backend.slice(3)) : undefined;
      const ov = rows.overrides.get(c.backend);
      return { backend: c.backend, backendModel: c.backendModel, egress: c.egress, keyRef: ov === undefined ? c.keyRef : `openbao:kv/guling/${t}/models/tp-o-${c.backend}`, ...(ov === undefined ? {} : { keyVersion: ov }), ...(p === undefined ? {} : { provider: { url: p.baseUrl, kind: p.kind, keyVersion: p.keyVersion } }) };
    },
    list: async (t: string) => (t === T ? [...rows.catalog.keys()] : []),
    provider: async (t: string, id: string) => {
      const p = t === T ? rows.providers.get(id) : undefined;
      return p && { url: p.baseUrl, kind: p.kind, keyVersion: p.keyVersion };
    },
    memberProvider: async (t: string, id: string) => {
      const p = t === T ? rows.members.get(id) : undefined;
      return p && { memberId: p.memberId, url: p.baseUrl, kind: p.kind, keyVersion: p.keyVersion };
    },
    memberModels: async (t: string, m: string) => (t === T ? [...rows.members.values()].filter((r) => r.memberId === m).flatMap((r) => r.models.map((bm) => memberModelName(r.id, bm))) : []),
  };
  // One key source for the gateway and the probe, like the gateway process (5-minute cache, keyed by version).
  const modelKeys = new ModelKeySource({ read: async (path) => vault.get(path) ?? Promise.reject(new Error('missing')) });
  const platformUrl = `https://127.0.0.1:${port}/v1`;
  const backends = { 'claude-gate': { url: platformUrl, ca: pki.ca.certPem } };
  const meta = new Map([['claude-gate', { egress: true, auth: 'tenant' }]]);
  const probe = providerProbe({ routes, keys: modelKeys, platformKeys: new Map(), backends, meta, egressEnabled: true, dev: false, log: () => undefined });
  probeRef = probe;

  // ── server: real routes and service; the vault is the OpenBao stand-in (write-only from the server's side) ───
  providers = new ModelProviderService({
    store,
    catalog,
    audit: { record: (e) => void audits.push(e) },
    keys: { write: async (t, name, key) => void vault.set(`guling/${t}/models/${name}`, key), remove: async (t, name) => void vault.delete(`guling/${t}/models/${name}`) },
    probe: { models: (t, id) => probe.models(t, id), test: (t, m, member) => probe.test(t, m, member), backendModels: (t, m) => probe.backendModels(t, m), memberModels: (t, id, member) => probe.memberModels(t, id, member) },
    members,
    tenancy: { assertCanEnterSpace: async () => undefined, spacesOf: async () => [{ id: SPACE, name: '门诊' }] },
    available: async () => ({ ids: [...rows.catalog.keys()], spaceDefault: 'claude' }),
    newId: () => 'doc00001',
    backends: new Map([['claude-gate', { egress: true, auth: 'tenant' }]]),
    dev: false,
  });
  const deps = stubDeps();
  const principal = deps.tenancy.principal.bind(deps.tenancy);
  deps.tenancy = { ...deps.tenancy, principal: async (...a: Parameters<typeof principal>) => ({ ...(await principal(...a)), ...(as === 'admin' ? { tenantRoles: ['tenant_admin'] } : { tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) }) }) } as never;
  app = await buildApp({ ...deps, modelProviders: providers }, { cookieSecure: false, logLevel: 'silent' });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
  cookie = `guling_session=${login.cookies.find((c) => c.name === 'guling_session')!.value}`;

  // ── gateway ──────────────────────────────────────────────────────────────────────────────────────────────────
  const svc = new ModelGatewayService({
    tokenKeys: tokenKey.keyFor,
    modelKeys,
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true } : id === PERSONAL || id === OTHER_PERSONAL ? { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: false, memberId: id === PERSONAL ? ADMIN : OTHER, spaceId: SPACE } : undefined) },
    routes,
    usage: { add: async () => undefined },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map([['sim', { egress: false }], ['claude-gate', { egress: true, auth: 'tenant' as const, kind: 'openai-compatible' as const }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, backends, 0, '127.0.0.1');
});

afterAll(async () => {
  providerNetwork.allowPrivate = false;
  delete providerNetwork.resolve;
  delete providerNetwork.ca;
  await gw?.close();
  await app?.close();
  await new Promise<void>((r) => upstream.close(() => r()));
});

const api = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) => {
  const r = await app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() as Record<string, unknown> };
};
/** What a session's kernel sends: one chat request for `model` with the instance credential. */
const chat = async (model: string, instance = INSTANCE, models = ['claude', 'claude-opus-4-1', 'openai.m-a', 'openai.m-b', 'openai.m-c']) => {
  const r = await fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(tokenKey, instance, models)}` }, body: JSON.stringify({ model, messages: [{ role: 'user', content: '你好' }] }) });
  return { status: r.status, body: (await r.json()) as { choices?: { message: { content: string } }[]; error?: { code: string; message: string } }, upstream: seen.at(-1)! };
};

describe('规格 054 换密钥 / 换模型端到端（server 接口 → 网关 → 本地 HTTPS 提供商）', () => {
  it('REQ-MOD-002 添加提供商、发现模型、测试为绿，会话请求带 K1 与所选模型', async () => {
    as = 'admin';
    const created = await api('POST', '/api/model-providers', { kind: 'openai-compatible', displayName: '测试提供商', baseUrl: `https://api.provider.test:${port}/v1`, apiKey: K1 });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain(K1);
    expect((await api('POST', '/api/model-providers/tp-openai/discover')).body).toMatchObject({ ok: true, models: ['m-a', 'm-b', 'm-c'] });
    expect((await api('PATCH', '/api/model-providers/tp-openai', { models: ['m-a', 'm-b', 'm-c'], confirmEgress: true })).status).toBe(200);
    expect((await api('POST', '/api/model-providers/tp-openai/test', {})).body).toMatchObject({ state: 'ok' });
    expect(seen.at(-1)).toMatchObject({ host: `api.provider.test:${port}`, auth: `Bearer ${K1}`, model: 'm-a' });
    const r = await chat('openai.m-a');
    expect(r.status).toBe(200);
    expect(r.upstream).toMatchObject({ path: '/v1/chat/completions', auth: `Bearer ${K1}`, model: 'm-a' });
  });

  it('REQ-MOD-002 错误密钥：测试为红，会话请求得到明确的中文错误（不挂起）；改回正确密钥后下一次请求即用新密钥', async () => {
    as = 'admin';
    expect((await api('PATCH', '/api/model-providers/tp-openai', { apiKey: WRONG })).status).toBe(200);
    expect((await api('POST', '/api/model-providers/tp-openai/test', {})).body).toMatchObject({ state: 'failed', code: 'auth-failed' });
    const bad = await chat('openai.m-a');
    expect(bad.upstream.auth).toBe(`Bearer ${WRONG}`); // the very next request, no restart (the key cache is versioned)
    expect(bad.status).toBe(502);
    expect(bad.body.error).toMatchObject({ code: 'backend_auth_failed' });
    expect(bad.body.error!.message).toContain('设置 › 模型');
    expect((await api('PATCH', '/api/model-providers/tp-openai', { apiKey: K2 })).status).toBe(200);
    expect((await api('POST', '/api/model-providers/tp-openai/test', {})).body).toMatchObject({ state: 'ok' });
    const ok = await chat('openai.m-a');
    expect(ok.status).toBe(200);
    expect(ok.upstream.auth).toBe(`Bearer ${K2}`);
    const view = (await api('GET', '/api/model-providers')).body as { providers: { key: string; status: { state: string } }[] };
    expect(view.providers.find((p) => p.key === 'tp-openai')!.status.state).toBe('ok');
  });

  it('REQ-MOD-002 平台行：本单位自己的密钥取代平台配置的密钥引用，下一次请求即生效', async () => {
    as = 'admin';
    const before = await chat('claude');
    expect(before.upstream).toMatchObject({ host: `127.0.0.1:${port}`, auth: `Bearer ${PLATFORM}`, model: 'claude-sonnet' });
    expect((await api('PATCH', '/api/model-providers/claude-gate', { apiKey: TENANT_OWN })).status).toBe(200);
    const after = await chat('claude');
    expect(after.status).toBe(200);
    expect(after.upstream.auth).toBe(`Bearer ${TENANT_OWN}`);
    expect((await api('POST', '/api/model-providers/claude-gate/test', {})).body).toMatchObject({ state: 'ok' });
    expect(JSON.stringify(audits)).not.toMatch(/sk-synthetic/);
  });

  it('REQ-MOD-002 成员换默认模型：下一个新会话请求的就是新模型', async () => {
    as = 'doctor';
    expect((await api('PUT', '/api/me/default-model', { spaceId: SPACE, model: 'openai.m-b' })).body).toEqual({ defaultModel: 'openai.m-b' });
    // The session start path (SessionConfig.memberDefaultModel → driver.openSession({ model })).
    const first = await providers.defaultFor(T, ADMIN, ['claude', 'openai.m-a', 'openai.m-b', 'openai.m-c']);
    expect(first).toBe('openai.m-b');
    expect((await chat(first!)).upstream).toMatchObject({ auth: `Bearer ${K2}`, model: 'm-b' });
    expect((await api('PUT', '/api/me/default-model', { spaceId: SPACE, model: 'openai.m-c' })).status).toBe(200);
    const next = await providers.defaultFor(T, ADMIN, ['claude', 'openai.m-a', 'openai.m-b', 'openai.m-c']);
    const r = await chat(next!);
    expect(r.upstream.model).toBe('m-c');
    expect(r.body.choices?.[0]?.message.content).toBe('我是 m-c');
  });

  it('2026-11-27 平台行添加模型：同一后端、同一密钥（本单位密钥），经网关发现模型；会话请求带所加的模型名', async () => {
    as = 'admin';
    expect((await api('POST', '/api/model-providers/claude-gate/discover')).body).toMatchObject({ ok: true, models: ['m-a', 'm-b', 'm-c'] });
    expect((await api('PATCH', '/api/model-providers/claude-gate', { models: ['claude-opus-4-1'] })).body).toMatchObject({ code: 'egress-confirmation-required' });
    const v = await api('PATCH', '/api/model-providers/claude-gate', { models: ['claude-opus-4-1'], confirmEgress: true });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ key: 'claude-gate', source: 'platform', models: [{ name: 'claude' }, { name: 'claude-opus-4-1', backendModel: 'claude-opus-4-1', custom: true }] });
    const r = await chat('claude-opus-4-1');
    expect(r.status).toBe(200);
    expect(r.upstream).toMatchObject({ host: `127.0.0.1:${port}`, auth: `Bearer ${TENANT_OWN}`, model: 'claude-opus-4-1' });
    // Base URL and auth stay the platform's.
    expect((await api('PATCH', '/api/model-providers/claude-gate', { baseUrl: 'https://evil.example.test/v1' })).body).toMatchObject({ code: 'provider-managed' });
  });

  it('2026-11-27 成员自己的提供商：只本人可见可用；本人个人实例得到回复，其他成员的个人实例与共享实例被拒', async () => {
    as = 'doctor';
    const created = await api('POST', '/api/model-providers', { scope: 'personal', kind: 'openai-compatible', displayName: '我的提供商', baseUrl: `https://api.provider.test:${port}/v1`, apiKey: OWN });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ key: 'mp-doc00001', source: 'personal' });
    expect(JSON.stringify(created.body)).not.toContain(OWN);
    expect(vault.get(`guling/${T}/models/tp-m-doc00001`)).toBe(OWN);
    expect((await api('POST', '/api/model-providers/mp-doc00001/discover')).body).toMatchObject({ ok: true, models: ['m-a', 'm-b', 'm-c'] });
    expect((await api('PATCH', '/api/model-providers/mp-doc00001', { models: ['m-b'] })).status).toBe(200);
    expect((await api('POST', '/api/model-providers/mp-doc00001/test', {})).body).toMatchObject({ state: 'ok' });
    expect(seen.at(-1)).toMatchObject({ auth: `Bearer ${OWN}`, model: 'm-b' });
    expect((await api('PUT', '/api/me/default-model', { spaceId: SPACE, model: 'mp-doc00001.m-b' })).body).toEqual({ defaultModel: 'mp-doc00001.m-b' });
    const view = (await api('GET', `/api/model-providers?spaceId=${SPACE}`)).body as { canManage: boolean; canAddPersonal: boolean; providers: { key: string; source: string }[] };
    expect(view).toMatchObject({ canManage: false, canAddPersonal: true });
    expect(view.providers.filter((p) => p.source === 'personal').map((p) => p.key)).toEqual(['mp-doc00001']);
    // The doctor's personal instance (profile holds the model) gets a reply with the doctor's own key.
    const mine = await chat('mp-doc00001.m-b', PERSONAL, ['claude', 'mp-doc00001.m-b']);
    expect(mine.status).toBe(200);
    expect(mine.upstream).toMatchObject({ auth: `Bearer ${OWN}`, model: 'm-b' });
    const listed = await fetch(`${gw.url}/v1/models`, { headers: { authorization: `Bearer ${mintTestToken(tokenKey, PERSONAL, ['claude', 'mp-doc00001.m-b'])}` } });
    expect(((await listed.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toContain('mp-doc00001.m-b');
    // Another member's personal instance — even with the name in its credential — and a shared instance are refused.
    const n = seen.length;
    for (const instance of [OTHER_PERSONAL, INSTANCE]) {
      const r = await chat('mp-doc00001.m-b', instance, ['claude', 'mp-doc00001.m-b']);
      expect(r.status).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'model_not_allowed' });
    }
    expect(seen.length).toBe(n);
    // The probe checks the owner too: a test in another member's name finds nothing, nothing is sent.
    expect(await probeRef.test(T, 'mp-doc00001.m-b', OTHER)).toMatchObject({ ok: false, code: 'not-found' });
    expect(await probeRef.memberModels(T, 'doc00001', OTHER)).toMatchObject({ ok: false, code: 'not-found' });
    expect(seen.length).toBe(n);
    expect(JSON.stringify(audits)).not.toMatch(/sk-synthetic/);
    expect(audits.filter((a) => a.target === 'mp-doc00001').every((a) => (a.after as { scope?: string }).scope === 'member')).toBe(true);
  });
});
