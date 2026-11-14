// Spec 013 AC2–AC6: the model gateway's decisions (no HTTP here).
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintModelToken } from '@guling/crypto';
import { DEFAULT_MODEL, GatewayError, ModelGatewayService, compileFormats, type AuditEvent, type ModelRoute, type UsageRow } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = randomBytes(32);
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const MODELS = ['guling-default', 'cloud-a', 'local-a', 'keyed', 'nowhere', 'disguised', 'missing'];

function setup(over: { egressAllowed?: boolean; live?: boolean; auditFails?: boolean; usageFails?: boolean; egressEnabled?: boolean; routes?: Record<string, ModelRoute> } = {}) {
  const audits: AuditEvent[] = [];
  const usage: UsageRow[] = [];
  const logs: Record<string, unknown>[] = [];
  const routes: Record<string, ModelRoute> = over.routes ?? {
    'cloud-a': { backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: null },
    'local-a': { backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null },
    'keyed': { backend: 'openai-compatible', backendModel: 'gpt-y', egress: true, keyRef: 'openbao:kv/guling/x/models/k' },
    'nowhere': { backend: 'deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: null },
    // The tenant says "in domain", but the deployment declares this backend outside: it is egress.
    'disguised': { backend: 'openai-compatible', backendModel: 'gpt-x', egress: false, keyRef: null },
  };
  const svc = new ModelGatewayService({
    tokenKey: KEY,
    instances: { lookup: async (id) => (over.live === false || id !== INSTANCE ? undefined : { tenantId: T, egressAllowed: over.egressAllowed ?? true }) },
    routes: { get: async (_t, name) => routes[name], list: async () => Object.keys(routes) },
    usage: { add: async (row) => (over.usageFails ? Promise.reject(new Error('db down')) : void usage.push(row)) },
    audit: {
      record: (e) => {
        if (over.auditFails) throw new Error('audit down');
        audits.push(e);
      },
    },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map([['sim', { egress: false }], ['ollama', { egress: false }], ['openai-compatible', { egress: true }]]),
    ...(over.egressEnabled !== undefined ? { egressEnabled: over.egressEnabled } : {}),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    log: (e) => void logs.push(e),
  });
  const bearer = `Bearer ${mintModelToken(KEY, INSTANCE, MODELS)}`;
  return { svc, audits, usage, logs, bearer };
}

describe('REQ-MOD-001 实例凭据（规格 013 AC2）', () => {
  it('accepts a live instance\'s token; refuses missing, forged, foreign-key and stopped-instance tokens', async () => {
    const { svc, bearer } = setup();
    expect(await svc.authorize(bearer)).toEqual({ tenantId: T, instanceId: INSTANCE, egressAllowed: true, models: [...MODELS].toSorted() });
    for (const h of [undefined, '', 'Bearer x', `Bearer ${mintModelToken(randomBytes(32), INSTANCE, MODELS)}`, `Basic ${mintModelToken(KEY, INSTANCE, MODELS)}`]) await expect(svc.authorize(h)).rejects.toMatchObject({ status: 401, code: 'invalid_credential' });
    await expect(setup({ live: false }).svc.authorize(bearer)).rejects.toMatchObject({ status: 401 });
  });
});

describe('REQ-MOD-001/002 路由（规格 013 AC3/AC5）', () => {
  it('routes catalog names, the platform default, and refuses unknown, keyed and unconfigured backends', async () => {
    const { svc, bearer } = setup();
    const auth = await svc.authorize(bearer);
    expect(await svc.route(auth, DEFAULT_MODEL)).toEqual({ model: DEFAULT_MODEL, backend: 'sim', backendModel: 'sim-orchestrator', egress: false, rerouted: false });
    expect(await svc.route(auth, 'cloud-a')).toEqual({ model: 'cloud-a', backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, rerouted: false });
    await expect(svc.route(auth, 'missing')).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
    await expect(svc.route(auth, 'keyed')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    await expect(svc.route(auth, 'nowhere')).rejects.toMatchObject({ status: 503, code: 'backend_unavailable' });
    expect((await svc.listModels(auth)).toSorted()).toEqual([DEFAULT_MODEL, 'cloud-a', 'local-a', 'keyed', 'nowhere', 'disguised'].toSorted());
    // A catalog model not routed to this instance's space is refused, whatever it is (security review M2).
    const narrow = await svc.authorize(`Bearer ${mintModelToken(KEY, INSTANCE, ['local-a'])}`);
    await expect(svc.route(narrow, 'cloud-a')).rejects.toMatchObject({ status: 403, code: 'model_not_allowed' });
    expect((await svc.route(narrow, DEFAULT_MODEL)).backend).toBe('sim'); // the platform default stays available
    expect(await svc.listModels(narrow)).toEqual([DEFAULT_MODEL, 'local-a']);
  });

  it('all-in-domain: an egress model is rerouted to the local default when the tenant does not allow egress', async () => {
    const { svc, bearer } = setup({ egressAllowed: false });
    const auth = await svc.authorize(bearer);
    expect(await svc.route(auth, 'cloud-a')).toEqual({ model: 'cloud-a', backend: 'sim', backendModel: 'sim-orchestrator', egress: false, rerouted: true });
    expect((await svc.route(auth, 'disguised')).rerouted).toBe(true);
    expect((await svc.route(auth, 'nowhere')).rerouted).toBe(true); // catalog says egress, backend missing: still local
    const off = setup({ egressEnabled: false });
    expect((await off.svc.route(await off.svc.authorize(off.bearer), 'cloud-a')).rerouted).toBe(true); // all-in-domain deployment
  });

  it('a model the tenant marked in-domain on a backend declared outside is still egress: checked and audited', async () => {
    const { svc, bearer, audits } = setup();
    const auth = await svc.authorize(bearer);
    const route = await svc.route(auth, 'disguised');
    expect(route.egress).toBe(true);
    await expect(svc.checkEgress(auth, route, { text: 'SYN12345678' })).rejects.toMatchObject({ code: 'egress_denied' });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied' });
  });

  it('refuses a default model on an egress or unconfigured backend at construction', () => {
    const base = { tokenKey: KEY, instances: { lookup: async () => undefined }, routes: { get: async () => undefined, list: async () => [] }, usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: [] };
    expect(() => new ModelGatewayService({ ...base, backends: new Map([['sim', { egress: true }]]), defaultLocal: { backend: 'sim', model: 'x' } })).toThrow();
    expect(() => new ModelGatewayService({ ...base, backends: new Map([['openai-compatible', { egress: false }]]), defaultLocal: { backend: 'openai-compatible', model: 'x' } })).toThrow();
  });
});

describe('REQ-EGR-002 出域判定（规格 013 AC4）', () => {
  it('egress requests with identifiers are refused and audited without the matched text; clean ones are audited as allowed', async () => {
    const { svc, bearer, audits } = setup();
    const auth = await svc.authorize(bearer);
    const route = await svc.route(auth, 'cloud-a');
    const err = await svc.checkEgress(auth, route, { messages: [{ role: 'user', content: '病历号 SYN12345678 的血钾' }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ status: 403, code: 'egress_denied', message: '请求包含真实标识，已拒绝出域', rules: ['synth-mrn'] });
    await svc.checkEgress(auth, route, { messages: [{ role: 'user', content: '患者 h_abcdefghijklmnopqrst 的血钾' }] });
    expect(audits.map((a) => a.type)).toEqual(['egress.denied', 'egress.allowed']);
    expect(audits[0]).toMatchObject({ tenantId: T, actor: 'system', target: INSTANCE, after: { model: 'cloud-a', backend: 'openai-compatible', rules: [{ rule: 'synth-mrn', count: 1 }] } });
    expect(JSON.stringify(audits)).not.toContain('SYN12345678');
  });

  it('egress requests with content the rules cannot read (images, audio, files) are refused and audited', async () => {
    const { svc, bearer, audits } = setup();
    const auth = await svc.authorize(bearer);
    const body = { messages: [{ role: 'user', content: [{ type: 'text', text: '看看这张图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] };
    await expect(svc.checkEgress(auth, await svc.route(auth, 'cloud-a'), body)).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['non-text-content'] });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied', after: { rules: [{ rule: 'non-text-content', count: 1 }] } });
  });

  it('local routes are not checked or audited; an audit failure refuses (fail closed)', async () => {
    const { svc, bearer, audits } = setup();
    const auth = await svc.authorize(bearer);
    await svc.checkEgress(auth, await svc.route(auth, 'local-a'), { text: 'SYN12345678' });
    expect(audits).toEqual([]);
    const down = setup({ auditFails: true });
    const a2 = await down.svc.authorize(down.bearer);
    await expect(down.svc.checkEgress(a2, await down.svc.route(a2, 'cloud-a'), { text: '无标识' })).rejects.toMatchObject({ status: 403, code: 'egress_check_failed' });
  });
});

describe('REQ-MOD-003 计量（规格 013 AC6）', () => {
  it('records outcome and tokens per tenant and model; a sink failure is only logged', async () => {
    const { svc, bearer, usage } = setup({ egressAllowed: false });
    const auth = await svc.authorize(bearer);
    await svc.meter(auth, await svc.route(auth, 'cloud-a'), 'ok', { prompt_tokens: 10, completion_tokens: 3 });
    expect(usage).toEqual([{ tenantId: T, model: 'cloud-a', backend: 'sim', egress: false, outcome: 'rerouted', promptTokens: 10, completionTokens: 3 }]);
    const down = setup({ usageFails: true });
    const a2 = await down.svc.authorize(down.bearer);
    await down.svc.meter(a2, await down.svc.route(a2, 'local-a'), 'error');
    expect(down.logs).toContainEqual(expect.objectContaining({ event: 'usage.write-failed' }));
  });
});
