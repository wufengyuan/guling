// Spec 054: tenant model providers at the gateway — always egress, own tenant only, https outside compose-dev, keys by
// version. Synthetic data only.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { modelTokenMessage } from '@guling/crypto';
import { ModelGatewayService, ModelKeySource, compileFormats, parseModelBackends, providerModelName, providerUrlProblem, type AuditEvent, type ModelRoute } from '../src/index.ts';
import { scriptedSupervisor } from './supervisor-fixture.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const KEY = generateKeyPairSync('ed25519');
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
function token(priv: KeyObject, id: string, models: string[]): string {
  const { list, message } = modelTokenMessage(id, models);
  return `glm3_${id}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, priv).toString('base64url')}`;
}
const provider = (url = 'https://api.example.test/v1', keyVersion = 1) => ({ url, kind: 'openai-compatible', keyVersion });

/** Catalog rows per tenant: the route source is tenant-scoped like the RLS query. */
function setup(over: { egressAllowed?: boolean; dev?: boolean; rows?: Record<string, Record<string, ModelRoute>>; keys?: Map<string, string> } = {}) {
  const audits: AuditEvent[] = [];
  const reads: string[] = [];
  const rows: Record<string, Record<string, ModelRoute>> = over.rows ?? {
    [A]: {
      'deepseek.deepseek-chat': { backend: 'tp-deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-deepseek`, provider: provider() },
      // The row claims in-domain; a tp- backend is egress regardless.
      'openai.claims-local': { backend: 'tp-openai', backendModel: 'm', egress: false, keyRef: `openbao:kv/guling/${A}/models/tp-openai`, provider: provider('https://other.example.test/v1') },
      'orphan.m': { backend: 'tp-orphan', backendModel: 'm', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-orphan` },
      'plain.m': { backend: 'tp-plain', backendModel: 'm', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-plain`, provider: provider('http://10.0.0.5/v1') },
      // A row whose key_ref names tenant B (owner-tampered): never read.
      'stolen.m': { backend: 'tp-stolen', backendModel: 'm', egress: true, keyRef: `openbao:kv/guling/${B}/models/tp-deepseek`, provider: provider() },
    },
    [B]: { 'deepseek.deepseek-chat': { backend: 'tp-deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${B}/models/tp-deepseek`, provider: provider('https://b.example.test/v1') } },
  };
  const keys = over.keys ?? new Map([[`guling/${A}/models/tp-deepseek`, 'sk-synthetic-a'], [`guling/${B}/models/tp-deepseek`, 'sk-synthetic-b'], [`guling/${A}/models/tp-openai`, 'sk-synthetic-o']]);
  const modelKeys = new ModelKeySource({ read: async (path) => (reads.push(path), keys.get(path) ?? Promise.reject(new Error('missing'))) });
  let tenant = A;
  const svc = new ModelGatewayService({
    tokenKeys: () => KEY.publicKey,
    modelKeys,
    instances: { lookup: async () => ({ tenantId: tenant, egressAllowed: over.egressAllowed ?? true }) },
    routes: { get: async (t, name) => rows[t]?.[name], list: async (t) => Object.keys(rows[t] ?? {}) },
    usage: { add: async () => undefined },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    // A deployment entry of the same name never applies to a tp- backend (and parseModelBackends refuses one).
    backends: new Map([['sim', { egress: false }], ['tp-deepseek', { egress: false, auth: 'platform' as const }]]),
    platformKeys: new Map([['tp-deepseek', 'platform-key-never-used']]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: scriptedSupervisor().supervisor,
    ...(over.dev === undefined ? {} : { devProviderUrls: over.dev }),
  });
  const all = [...new Set(Object.values(rows).flatMap((r) => Object.keys(r)))];
  const as = async (t: string) => {
    tenant = t;
    return svc.authorize(`Bearer ${token(KEY.privateKey, INSTANCE, all)}`);
  };
  return { svc, audits, reads, as };
}

describe('规格 054 网关：租户模型提供商', () => {
  it('REQ-EGR-001 tp- 后端一律出域：目录行声称域内、部署清单同名条目都不改变，且经 EgressGuard', async () => {
    const { svc, as, audits } = setup();
    const auth = await as(A);
    const r = await svc.route(auth, 'deepseek.deepseek-chat');
    expect(r).toMatchObject({ backend: 'tp-deepseek', egress: true, provider: { url: 'https://api.example.test/v1' } });
    expect((await svc.route(auth, 'openai.claims-local')).egress).toBe(true);
    await expect(svc.checkEgress(auth, r, { messages: [{ role: 'user', content: '病历号 SYN12345678' }] })).rejects.toMatchObject({ code: 'egress_denied' });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied' });
    // The provider key, never the deployment's platform key of the same name.
    expect(await svc.backendKey(auth, r)).toBe('sk-synthetic-a');
  });

  it('REQ-EGR-004 本租户未允许出域时改投域内缺省', async () => {
    const { svc, as } = setup({ egressAllowed: false });
    expect(await svc.route(await as(A), 'deepseek.deepseek-chat')).toMatchObject({ backend: 'sim', rerouted: true, egress: false });
  });

  it('REQ-TEN-002 租户隔离：B 只得到自己的提供商与密钥；指向他租户路径的 key_ref 不读', async () => {
    const { svc, as, reads } = setup();
    const b = await as(B);
    const rb = await svc.route(b, 'deepseek.deepseek-chat');
    expect(rb.provider?.url).toBe('https://b.example.test/v1');
    expect(await svc.backendKey(b, rb)).toBe('sk-synthetic-b');
    const a = await as(A);
    await expect(svc.route(a, 'stolen.m')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    expect(reads.every((p) => !p.includes(`${B}/models/tp-deepseek`) || p === `guling/${B}/models/tp-deepseek`)).toBe(true);
    expect(reads.filter((p) => p.startsWith(`guling/${B}`)).length).toBe(1); // only B's own request read B's key
  });

  it('提供商行缺失或 URL 不合规（生产不接受 http）时 503；compose-dev 接受 http', async () => {
    const { svc, as } = setup();
    const a = await as(A);
    await expect(svc.route(a, 'orphan.m')).rejects.toMatchObject({ status: 503, code: 'backend_unavailable' });
    await expect(svc.route(a, 'plain.m')).rejects.toMatchObject({ status: 503, code: 'backend_unavailable' });
    const dev = setup({ dev: true, keys: new Map([[`guling/${A}/models/tp-plain`, 'sk-synthetic-p']]) });
    expect((await dev.svc.route(await dev.as(A), 'plain.m')).provider?.url).toBe('http://10.0.0.5/v1');
  });

  it('换密钥（版本加一）立即生效：密钥缓存以版本为键', async () => {
    const keys = new Map([[`guling/${A}/models/tp-deepseek`, 'sk-synthetic-v1']]);
    const rows = { [A]: { 'deepseek.deepseek-chat': { backend: 'tp-deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-deepseek`, provider: provider() } as ModelRoute } };
    const { svc, as } = setup({ rows, keys });
    const a = await as(A);
    expect(await svc.backendKey(a, await svc.route(a, 'deepseek.deepseek-chat'))).toBe('sk-synthetic-v1');
    keys.set(`guling/${A}/models/tp-deepseek`, 'sk-synthetic-v2');
    expect(await svc.backendKey(a, await svc.route(a, 'deepseek.deepseek-chat'))).toBe('sk-synthetic-v1'); // cached, same version
    rows[A]['deepseek.deepseek-chat'].provider = provider(undefined, 2);
    expect(await svc.backendKey(a, await svc.route(a, 'deepseek.deepseek-chat'))).toBe('sk-synthetic-v2');
  });

  it('部署后端清单不得声明 tp- 名称；URL 与模型名规则', () => {
    expect(() => parseModelBackends({ 'tp-x': { kind: 'openai-compatible', url: 'https://x.test/v1', egress: false, auth: 'none' } }, { production: true, allowSim: false })).toThrow(/reserved/);
    expect(providerUrlProblem('https://api.deepseek.com/v1', false)).toBeUndefined();
    expect(providerUrlProblem('http://api.deepseek.com/v1', false)).toMatch(/https/);
    expect(providerUrlProblem('http://172.30.10.50:18900/v1', true)).toBeUndefined();
    for (const bad of ['https://user:pw@x.test/v1', 'https://x.test/v1?k=1', 'https://x.test/v1#a', 'ftp://x.test/v1', 'https://x .test']) expect(providerUrlProblem(bad, true)).toBeDefined();
    expect(providerModelName('deepseek', 'deepseek-chat')).toBe('deepseek.deepseek-chat');
    expect(providerModelName('openai', 'Qwen/Qwen2.5-72B-Instruct')).toBe('openai.qwen-qwen2.5-72b-instruct');
  });
});

describe('规格 054（2026-11-27）网关：成员自己的提供商', () => {
  const DOCTOR = '33333333-3333-4333-8333-333333333333';
  const NURSE = '44444444-4444-4444-8444-444444444444';
  const NAME = 'mp-doc00001.m-b';
  function member(facts: Record<string, unknown>, extra: Record<string, ModelRoute> = {}) {
    const reads: string[] = [];
    const route: ModelRoute = { backend: 'mp-doc00001', backendModel: 'm-b', egress: false, keyRef: `openbao:kv/guling/${A}/models/tp-m-doc00001`, provider: provider(), owner: DOCTOR };
    const rows: Record<string, ModelRoute> = { [NAME]: route, ...extra };
    const svc = new ModelGatewayService({
      tokenKeys: () => KEY.publicKey,
      modelKeys: new ModelKeySource({ read: async (path) => (reads.push(path), 'sk-synthetic-own') }),
      instances: { lookup: async () => ({ tenantId: A, egressAllowed: true, ...facts }) },
      routes: { get: async (t, n) => (t === A ? rows[n] : undefined), list: async () => [], memberModels: async (_t, m) => (m === DOCTOR ? [NAME] : []) },
      usage: { add: async () => undefined },
      audit: { record: () => undefined },
      formats: compileFormats([]),
      backends: new Map([['sim', { egress: false }], ['claude-gate', { egress: true, auth: 'tenant' as const }]]),
      defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
      supervisor: scriptedSupervisor().supervisor,
    });
    const auth = () => svc.authorize(`Bearer ${token(KEY.privateKey, INSTANCE, [NAME, ...Object.keys(extra)])}`);
    return { svc, auth, reads };
  }

  it('只有所属成员的个人实例能用；一律出域；成员来自实例事实，缺失即拒绝', async () => {
    const own = member({ instanceClass: 'personal', domainOnly: false, memberId: DOCTOR });
    const a = await own.auth();
    const r = await own.svc.route(a, NAME);
    expect(r).toMatchObject({ backend: 'mp-doc00001', egress: true, provider: { url: 'https://api.example.test/v1' } });
    expect(await own.svc.listModels(a)).toContain(NAME);
    expect(await own.svc.backendKey(a, r)).toBe('sk-synthetic-own');
    for (const facts of [{ instanceClass: 'personal', domainOnly: false, memberId: NURSE }, { instanceClass: 'personal', domainOnly: false }, { instanceClass: 'space', memberId: DOCTOR }, {}]) {
      const other = member(facts);
      await expect(other.svc.route(await other.auth(), NAME)).rejects.toMatchObject({ status: 403, code: 'model_not_allowed' });
      expect(other.reads).toEqual([]);
    }
  });

  it('只限域内的个人实例改投域内缺省；本单位未允许出域同样改投', async () => {
    const d = member({ instanceClass: 'personal', domainOnly: true, memberId: DOCTOR });
    expect(await d.svc.route(await d.auth(), NAME)).toMatchObject({ backend: 'sim', rerouted: true });
    const off = member({ instanceClass: 'personal', domainOnly: false, memberId: DOCTOR, egressAllowed: false });
    expect(await off.svc.route(await off.auth(), NAME)).toMatchObject({ backend: 'sim', rerouted: true });
  });

  it('目录行引用成员个人密钥（tp-m-*）不可用，不读密钥', async () => {
    const t = member({ instanceClass: 'personal', domainOnly: false, memberId: DOCTOR }, { claude: { backend: 'claude-gate', backendModel: 'c', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-m-doc00001` } });
    await expect(t.svc.route(await t.auth(), 'claude')).rejects.toMatchObject({ code: 'key_unavailable' });
    expect(t.reads).toEqual([]);
  });

  it('部署后端清单不得使用 mp- 前缀', () => {
    expect(() => parseModelBackends({ 'mp-x': { kind: 'openai-compatible', url: 'https://x.test/v1', egress: true, auth: 'tenant' } }, { production: false, allowSim: false })).toThrow(/mp- prefix/);
  });
});
