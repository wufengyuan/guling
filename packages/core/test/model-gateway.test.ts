// Spec 013 AC2–AC6: the model gateway's decisions (no HTTP here).
import { createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { modelTokenMessage } from '@guling/crypto';
import { DEFAULT_MODEL, GatewayError, ModelGatewayService, ModelKeySource, compileFormats, type AuditEvent, type InstanceFacts, type ModelRoute, type UsageRow } from '../src/index.ts';
import { scriptedSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = generateKeyPairSync('ed25519');
const KEYS = new Map([[1, KEY.publicKey]]);
/** A v3 credential signed with `priv` as key version `version` (what Transit would return). */
function mintModelToken(priv: KeyObject, id: string, models: string[], version = 1): string {
  const { list, message } = modelTokenMessage(id, models);
  return `glm3_${id}.${Buffer.from(list).toString('base64url')}.${version}.${sign(null, message, priv).toString('base64url')}`;
}
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const MODELS = ['guling-default', 'cloud-a', 'local-a', 'keyed', 'nowhere', 'disguised', 'missing', 'exec-m'];

function setup(over: { egressAllowed?: boolean; live?: boolean; auditFails?: boolean; usageFails?: boolean; egressEnabled?: boolean; routes?: Record<string, ModelRoute>; modelKeys?: ModelKeySource; facts?: Partial<InstanceFacts>; backends?: [string, { egress: boolean; auth?: 'none' | 'tenant' | 'platform' }][]; override?: boolean } = {}) {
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
    tokenKeys: (v) => KEYS.get(v),
    ...(over.modelKeys ? { modelKeys: over.modelKeys } : {}),
    instances: { lookup: async (id) => (over.live === false || id !== INSTANCE ? undefined : { tenantId: T, egressAllowed: over.egressAllowed ?? true, ...over.facts }) },
    routes: { get: async (_t, name) => routes[name], list: async () => Object.keys(routes) },
    usage: { add: async (row) => (over.usageFails ? Promise.reject(new Error('db down')) : void usage.push(row)) },
    audit: {
      record: (e) => {
        if (over.auditFails) throw new Error('audit down');
        audits.push(e);
      },
    },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map([['sim', { egress: false }], ['ollama', { egress: false }], ['openai-compatible', { egress: true }], ...(over.backends ?? [])]),
    ...(over.egressEnabled !== undefined ? { egressEnabled: over.egressEnabled } : {}),
    ...(over.override === undefined ? {} : { domainOnlyEgressOverride: over.override }),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: scriptedSupervisor().supervisor,
    log: (e) => void logs.push(e),
  });
  const bearer = `Bearer ${mintModelToken(KEY.privateKey, INSTANCE, MODELS)}`;
  return { svc, audits, usage, logs, bearer };
}

describe('REQ-MOD-001 实例凭据（规格 013 AC2）', () => {
  it('accepts a live instance\'s token; refuses missing, forged, foreign-key and stopped-instance tokens', async () => {
    const { svc, bearer } = setup();
    expect(await svc.authorize(bearer)).toEqual({ tenantId: T, instanceId: INSTANCE, egressAllowed: true, models: [...MODELS].toSorted(), instanceClass: 'space', domainOnly: false, hostId: null });
    for (const h of [undefined, '', 'Bearer x', `Bearer ${mintModelToken(generateKeyPairSync('ed25519').privateKey, INSTANCE, MODELS)}`, `Basic ${mintModelToken(KEY.privateKey, INSTANCE, MODELS)}`]) await expect(svc.authorize(h)).rejects.toMatchObject({ status: 401, code: 'invalid_credential' });
    await expect(setup({ live: false }).svc.authorize(bearer)).rejects.toMatchObject({ status: 401 });
  });
});

describe('REQ-MOD-001/002 路由（规格 013 AC3/AC5）', () => {
  it('2026-11-29 路由带模型的回复上限：设置的值、按模型名族的缺省；改投本地缺省时用平台缺省模型的上限', async () => {
    const routes: Record<string, ModelRoute> = {
      'cloud-a': { backend: 'openai-compatible', backendModel: 'claude-haiku-4-5', egress: true, keyRef: null },
      'local-a': { backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null, maxOutputTokens: 4096 },
      'nowhere': { backend: 'openai-compatible', backendModel: 'deepseek-chat', egress: true, keyRef: null, maxOutputTokens: 7 },
    };
    const { svc, bearer } = setup({ routes });
    const auth = await svc.authorize(bearer);
    expect((await svc.route(auth, 'cloud-a')).maxOutputTokens).toBe(64_000);
    expect((await svc.route(auth, 'local-a')).maxOutputTokens).toBe(4096);
    // An out-of-range stored value (never written by the server) counts as unset.
    expect((await svc.route(auth, 'nowhere')).maxOutputTokens).toBe(8192);
    expect((await svc.route(auth, DEFAULT_MODEL)).maxOutputTokens).toBe(32_768);
    const off = setup({ routes, egressAllowed: false });
    expect(await off.svc.route(await off.svc.authorize(off.bearer), 'cloud-a')).toMatchObject({ rerouted: true, backend: 'sim', maxOutputTokens: 32_768 });
  });

  it('routes catalog names, the platform default, and refuses unknown, keyed and unconfigured backends', async () => {
    const { svc, bearer } = setup();
    const auth = await svc.authorize(bearer);
    expect(await svc.route(auth, DEFAULT_MODEL)).toEqual({ model: DEFAULT_MODEL, backend: 'sim', backendModel: 'sim-orchestrator', egress: false, rerouted: false, keyRef: null, maxOutputTokens: 32768 });
    expect(await svc.route(auth, 'cloud-a')).toEqual({ model: 'cloud-a', backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, rerouted: false, keyRef: null, maxOutputTokens: 8192 });
    await expect(svc.route(auth, 'missing')).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
    await expect(svc.route(auth, 'keyed')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    await expect(svc.route(auth, 'nowhere')).rejects.toMatchObject({ status: 503, code: 'backend_unavailable' });
    expect((await svc.listModels(auth)).toSorted()).toEqual([DEFAULT_MODEL, 'cloud-a', 'local-a', 'keyed', 'nowhere', 'disguised'].toSorted());
    // A catalog model not routed to this instance's space is refused, whatever it is (security review M2).
    const narrow = await svc.authorize(`Bearer ${mintModelToken(KEY.privateKey, INSTANCE, ['local-a'])}`);
    await expect(svc.route(narrow, 'cloud-a')).rejects.toMatchObject({ status: 403, code: 'model_not_allowed' });
    expect((await svc.route(narrow, DEFAULT_MODEL)).backend).toBe('sim'); // the platform default stays available
    expect(await svc.listModels(narrow)).toEqual([DEFAULT_MODEL, 'local-a']);
  });

  it('all-in-domain: an egress model is rerouted to the local default when the tenant does not allow egress', async () => {
    const { svc, bearer } = setup({ egressAllowed: false });
    const auth = await svc.authorize(bearer);
    expect(await svc.route(auth, 'cloud-a')).toEqual({ model: 'cloud-a', backend: 'sim', backendModel: 'sim-orchestrator', egress: false, rerouted: true, keyRef: null, maxOutputTokens: 32768 });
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
    const base = { tokenKeys: (v: number) => KEYS.get(v), instances: { lookup: async () => undefined }, routes: { get: async () => undefined, list: async () => [] }, usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: [] };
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
    expect(err).toMatchObject({ status: 403, code: 'egress_denied', message: '出域网关拒绝：内容含疑似真实标识（租户自定义标识）', rules: ['synth-mrn'] });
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

describe('REQ-MOD-001 v3 凭据与退役格式（规格 019 AC6）', () => {
  it('a legacy glm_ credential — even with a valid v2 MAC — is 401 with reason legacy-token', async () => {
    const { svc, logs } = setup();
    const k = randomBytes(32);
    const list = MODELS.toSorted().join(',');
    const legacy = `glm_${INSTANCE}.${Buffer.from(list).toString('base64url')}.${createHmac('sha256', k).update(`guling-model-token-v2\0${INSTANCE}\0${list}`).digest('base64url')}`;
    await expect(svc.authorize(`Bearer ${legacy}`)).rejects.toMatchObject({ status: 401, code: 'invalid_credential', reason: 'legacy-token' });
    expect(logs).toContainEqual(expect.objectContaining({ event: 'model.auth-refused', reason: 'legacy-token' }));
  });

  it('a version rotated in since the last refresh is accepted after one early refresh', async () => {
    const v2 = generateKeyPairSync('ed25519');
    let refreshed = 0;
    const { svc } = setup();
    (svc as unknown as { deps: { tokenKeys: (v: number) => KeyObject | undefined; refreshTokenKeys: () => Promise<boolean> } }).deps.refreshTokenKeys = async () => {
      refreshed++;
      KEYS.set(2, v2.publicKey);
      return true;
    };
    await expect(svc.authorize(`Bearer ${mintModelToken(v2.privateKey, INSTANCE, MODELS, 2)}`)).resolves.toMatchObject({ instanceId: INSTANCE });
    expect(refreshed).toBe(1);
    KEYS.delete(2);
  });

  it('an unknown key version is 401 (no reason exposed)', async () => {
    const { svc } = setup();
    const err = await svc.authorize(`Bearer ${mintModelToken(KEY.privateKey, INSTANCE, MODELS, 2)}`).catch((e: GatewayError) => e);
    expect(err).toMatchObject({ status: 401, code: 'invalid_credential', reason: undefined });
  });
});

const routesWith = (keyRef: string) => ({ keyed: { backend: 'openai-compatible', backendModel: 'gpt-y', egress: true, keyRef } });

describe('REQ-MOD-002 key_ref 只取自本租户目录行、前缀校验、缓存键、失败 503（规格 019 AC5）', () => {
  const own = `openbao:kv/guling/${T}/models/vendor-a`;
  const other = 'openbao:kv/guling/22222222-2222-4222-8222-222222222222/models/vendor-a';

  it('reads the key of the tenant\'s own catalog row, caches it per (tenant, path) for 5 minutes', async () => {
    let t = 0;
    const reads: string[] = [];
    const keys = new ModelKeySource({ read: async (p) => (reads.push(p), 'synthetic-provider-key') }, { now: () => t });
    const { svc, bearer } = setup({ routes: routesWith(own), modelKeys: keys });
    const auth = await svc.authorize(bearer);
    const route = await svc.route(auth, 'keyed');
    expect(route.keyRef).toBe(own);
    expect(await svc.backendKey(auth, route)).toBe('synthetic-provider-key');
    t = 4 * 60_000;
    await svc.backendKey(auth, route);
    expect(reads).toEqual([`guling/${T}/models/vendor-a`]);
    t = 5 * 60_000 + 1;
    await svc.backendKey(auth, route);
    expect(reads).toHaveLength(2);
  });

  it('a key_ref naming another tenant (owner-tampered row) is 503 key_unavailable before any read', async () => {
    const reads: string[] = [];
    const { svc, bearer, logs } = setup({ routes: routesWith(other), modelKeys: new ModelKeySource({ read: async (p) => (reads.push(p), 'x') }) });
    const auth = await svc.authorize(bearer);
    await expect(svc.route(auth, 'keyed')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    expect(reads).toEqual([]);
    expect(logs).toContainEqual({ level: 'alert', event: 'model.key-unavailable', tenantId: T, model: 'keyed' });
    expect(ModelKeySource.pathFor(T, `openbao:kv/guling/${T}/models/../x`)).toBeUndefined();
    await expect(new ModelKeySource({ read: async () => 'x' }).get(T, other)).rejects.toThrow();
  });

  it('a failing read (missing path, missing field, refused, unreachable) is 503 and logs tenant and catalog name only', async () => {
    const { svc, bearer, logs } = setup({ routes: routesWith(own), modelKeys: new ModelKeySource({ read: async () => Promise.reject(new Error('secret guling/x: missing')) }) });
    const auth = await svc.authorize(bearer);
    const route = await svc.route(auth, 'keyed');
    await expect(svc.backendKey(auth, route)).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    expect(logs.filter((l) => l.event === 'model.key-unavailable')).toEqual([{ level: 'alert', event: 'model.key-unavailable', tenantId: T, model: 'keyed' }]);
  });

  it('without a key source a key_ref route is unavailable; routes without key_ref are unaffected', async () => {
    const { svc, bearer } = setup({ routes: { ...routesWith(own), 'local-a': { backend: 'ollama', backendModel: 'q', egress: false, keyRef: null } } });
    const auth = await svc.authorize(bearer);
    await expect(svc.route(auth, 'keyed')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    const local = await svc.route(auth, 'local-a');
    expect(await svc.backendKey(auth, local)).toBeUndefined();
  });
});


describe('NFR-SEC-009 个人与创作实例的模型请求审计（规格 044 AC14）', () => {
  const route = { model: 'local-a', backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, rerouted: false, keyRef: null };
  const personal = { tenantId: T, instanceId: INSTANCE, egressAllowed: true, models: MODELS, instanceClass: 'personal', domainOnly: true, hostId: 'p1', kernelVersion: '0.2.2-rc.1', compositionHash: 'a'.repeat(64), memberId: '22222222-2222-4222-8222-222222222222', spaceId: '33333333-3333-4333-8333-333333333333' };

  it('NFR-SEC-009 数据网关与模型网关对个人实例的每次调用都有审计且字段齐全', async () => {
    const { svc, audits } = setup();
    await svc.recordModelRequest(personal, route, { model: 'local-a', messages: [{ role: 'user', content: '病历号 SYN12345678' }] }, 'f'.repeat(64), 'clinical');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ type: 'model.requested', actor: personal.memberId, after: { instanceId: INSTANCE, memberId: personal.memberId, spaceId: personal.spaceId, purpose: 'clinical', instanceClass: 'personal', kernelVersion: '0.2.2-rc.1', compositionHash: 'a'.repeat(64), domainOnly: true, model: 'local-a', route: 'domain', requestSha256: 'f'.repeat(64), origin: 'personal-instance', findings: [{ rule: 'synth-mrn', count: 1 }] } });
    // Never the request content or the matched text.
    expect(JSON.stringify(audits[0])).not.toContain('SYN12345678');
    // Shared instances are unchanged (no row).
    await svc.recordModelRequest({ ...personal, instanceClass: 'space' }, route, {}, 'f'.repeat(64));
    expect(audits).toHaveLength(1);
    // Security re-review 6: the origin follows the instance class.
    await svc.recordModelRequest({ ...personal, instanceClass: 'authoring' }, route, {}, 'f'.repeat(64));
    expect(audits[1]).toMatchObject({ after: { instanceClass: 'authoring', origin: 'authoring-instance' } });
  });

  it('NFR-SEC-009 审计写入失败时数据调用与模型请求均被拒绝', async () => {
    const { svc } = setup({ auditFails: true });
    await expect(svc.recordModelRequest({ ...personal, instanceClass: 'authoring' }, route, {}, 'f'.repeat(64))).rejects.toMatchObject({ status: 503, code: 'audit_unavailable' });
  });
});

describe('NFR-PRIV-002 方式 B 父会话所在实例的出域请求被拒（4.10a 复审修订 2，纵深防御）', () => {
  it('NFR-PRIV-002 实例上有收到过方式 B 的活动会话时，目标可能出域的请求被拒并审计；域内与改道本地的请求不受影响', async () => {
    const { svc, bearer, audits } = setup({ facts: { l3Wrapped: true } });
    const auth = await svc.authorize(bearer);
    expect(auth.l3Wrapped).toBe(true);
    for (const model of ['cloud-a', 'disguised']) {
      await expect(svc.route(auth, model)).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['l3-wrapped-session'] });
      expect(audits.at(-1)).toMatchObject({ type: 'egress.denied', target: INSTANCE, after: { model, rules: [{ rule: 'l3-wrapped-session', count: 1 }] } });
    }
    expect((await svc.route(auth, 'local-a')).egress).toBe(false);
    expect((await svc.route(auth, DEFAULT_MODEL)).egress).toBe(false);
    // Egress off for the tenant: rerouted to the local default as before.
    const off = setup({ egressAllowed: false, facts: { l3Wrapped: true } });
    expect((await off.svc.route(await off.svc.authorize(off.bearer), 'cloud-a')).rerouted).toBe(true);
    // The audit of the refusal fails: still refused (503).
    const down = setup({ facts: { l3Wrapped: true }, auditFails: true });
    await expect(down.svc.route(await down.svc.authorize(down.bearer), 'cloud-a')).rejects.toMatchObject({ status: 503 });
    // Without the flag the egress route is unchanged.
    const plain = setup();
    expect((await plain.svc.route(await plain.svc.authorize(plain.bearer), 'cloud-a')).egress).toBe(true);
  });
});

describe('REQ-DP-002 已交出 L3 的执行者所在池实例的出域请求被拒（规格 024 AC27，审查修订 M6）', () => {
  it('REQ-DP-002 执行者会话中途路由改为出域后端即拒绝 L3 数据工具与网关请求（网关一侧，逐次按后端 egress 标志）', async () => {
    const routes: Record<string, ModelRoute> = { 'exec-m': { backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null } };
    const g = setup({ facts: { instanceClass: 'executor', executorL3Served: true }, routes });
    const auth = await g.svc.authorize(g.bearer);
    expect(auth.executorL3Served).toBe(true);
    expect((await g.svc.route(auth, 'exec-m')).egress).toBe(false);
    // Mid-session the catalog row names a backend declared egress: refused on the next request (never cached).
    routes['exec-m'] = { backend: 'openai-compatible', backendModel: 'gpt-x', egress: false, keyRef: null };
    await expect(g.svc.route(auth, 'exec-m')).rejects.toMatchObject({ status: 403, code: 'egress_denied', rules: ['executor-l3-served'] });
    expect(g.audits.at(-1)).toMatchObject({ type: 'egress.denied', after: { rules: [{ rule: 'executor-l3-served', count: 1 }] } });
    // A backend missing from MODEL_BACKENDS_FILE: unavailable, never forwarded.
    routes['exec-m'] = { backend: 'deepseek', backendModel: 'x', egress: false, keyRef: null };
    await expect(g.svc.route(auth, 'exec-m')).rejects.toMatchObject({ status: 503 });
    // Without L3 handed out, an executor instance's egress route is unchanged (the PEP then withholds L3).
    const plain = setup({ facts: { instanceClass: 'executor' }, routes: { 'exec-m': { backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: null } } });
    expect((await plain.svc.route(await plain.svc.authorize(plain.bearer), 'exec-m')).egress).toBe(true);
  });
});

describe('REQ-MOD-002 只限域内的实例使用两层都在域内的目录模型（规格 043 修订 2026-11-23）', () => {
  it('REQ-MOD-002 创作与只限域内的个人实例：域内目录模型照路由使用；出域与伪装的模型仍改投本地缺省', async () => {
    for (const facts of [{ instanceClass: 'authoring' as const }, { instanceClass: 'personal' as const, domainOnly: true }]) {
      const { svc, bearer, audits } = setup({ facts });
      const auth = await svc.authorize(bearer);
      expect(await svc.route(auth, 'local-a')).toMatchObject({ backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, rerouted: false, keyRef: null });
      expect(audits.filter((a) => a.type === 'egress.rerouted')).toHaveLength(0);
      for (const model of ['cloud-a', 'disguised', 'keyed', 'nowhere']) {
        expect(await svc.route(auth, model)).toMatchObject({ backend: 'sim', backendModel: 'sim-orchestrator', egress: false, rerouted: true });
      }
      expect(audits.filter((a) => a.type === 'egress.rerouted')).toHaveLength(4);
    }
  });
});

describe('REQ-MOD-002 只限域内的实例使用带密钥的域内后端（规格 043 修订 2026-11-23）', () => {
  it('REQ-MOD-002 域内 OpenAI 兼容后端（auth=tenant）按本租户 key_ref 使用；缺 key_ref 或他租户路径 503，不改投', async () => {
    const own = `openbao:kv/guling/${T}/models/qwen`;
    const keyed = { backend: 'qwen-domain', backendModel: 'qwen-max', egress: false, keyRef: own };
    const keys = new ModelKeySource({ read: async () => 'synthetic-provider-key' });
    const { svc, bearer, audits } = setup({ facts: { instanceClass: 'authoring' }, backends: [['qwen-domain', { egress: false, auth: 'tenant' }]], routes: { 'local-a': keyed }, modelKeys: keys });
    const auth = await svc.authorize(bearer);
    const route = await svc.route(auth, 'local-a');
    expect(route).toMatchObject({ backend: 'qwen-domain', backendModel: 'qwen-max', egress: false, rerouted: false, keyRef: own });
    expect(await svc.backendKey(auth, route)).toBe('synthetic-provider-key');
    expect(audits.filter((a) => a.type === 'egress.rerouted')).toHaveLength(0);
    const missing = setup({ facts: { instanceClass: 'authoring' }, backends: [['qwen-domain', { egress: false, auth: 'tenant' }]], routes: { 'local-a': { ...keyed, keyRef: null } }, modelKeys: keys });
    await expect(missing.svc.route(await missing.svc.authorize(missing.bearer), 'local-a')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
    const foreign = setup({ facts: { instanceClass: 'authoring' }, backends: [['qwen-domain', { egress: false, auth: 'tenant' }]], routes: { 'local-a': { ...keyed, keyRef: 'openbao:kv/guling/22222222-2222-4222-8222-222222222222/models/qwen' } }, modelKeys: keys });
    await expect(foreign.svc.route(await foreign.svc.authorize(foreign.bearer), 'local-a')).rejects.toMatchObject({ status: 503, code: 'key_unavailable' });
  });
});

describe('原型期开发开关：只限域内的实例使用出域目录模型（GULING_DEV_DOMAIN_ONLY_EGRESS，仅 compose-dev）', () => {
  const clean = { model: 'cloud-a', messages: [{ role: 'user', content: '帮我做一个插件：输入一段文字，返回字数统计' }] };
  it('开关打开：创作与只限域内的个人实例照路由使用出域模型，先审计 egress.domain-only-override，仍经规则与监督复核', async () => {
    for (const facts of [{ instanceClass: 'authoring' as const }, { instanceClass: 'personal' as const, domainOnly: true }]) {
      const { svc, bearer, audits } = setup({ facts, override: true });
      const auth = await svc.authorize(bearer);
      const route = await svc.route(auth, 'cloud-a');
      expect(route).toMatchObject({ backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, rerouted: false, override: 'domain-only-override' });
      expect(route.reroutedReason).toBeUndefined();
      expect(audits.filter((a) => a.type === 'egress.domain-only-override')).toHaveLength(1);
      expect(audits.find((a) => a.type === 'egress.domain-only-override')).toMatchObject({ target: INSTANCE, after: { model: 'cloud-a', backend: 'openai-compatible', reason: 'domain-only-override', instanceClass: facts.instanceClass } });
      expect(audits.filter((a) => a.type === 'egress.rerouted')).toHaveLength(0);
      // EgressGuard rules and the supervisor still decide.
      await expect(svc.checkEgress(auth, route, { ...clean, messages: [{ role: 'user', content: '患者 SYN12345678' }] })).rejects.toMatchObject({ status: 403, code: 'egress_denied' });
      await expect(svc.checkEgress(auth, route, { ...clean, messages: [{ role: 'user', content: '标识 [[sv:pii]]' }] })).rejects.toMatchObject({ status: 403, rules: ['supervisor-identifier'] });
      const ok = await svc.checkEgress(auth, route, clean);
      expect(ok.forward).toBeDefined();
      expect(audits.filter((a) => a.type === 'egress.allowed')).toHaveLength(1);
      // The per-request audit carries the override.
      await svc.recordModelRequest({ ...auth, instanceClass: auth.instanceClass === 'authoring' ? 'authoring' : 'personal' }, route, clean, 'f'.repeat(64));
      expect(audits.at(-1)).toMatchObject({ type: 'model.requested', after: { route: 'egress', override: 'domain-only-override' } });
    }
  });
  it('开关打开：租户关闭出域时仍改投本地；目录中没有的模型仍改投；后端未配置 503；L3 会话仍拒绝；审计失败 503', async () => {
    const off = setup({ facts: { instanceClass: 'authoring' }, override: true, egressAllowed: false });
    expect(await off.svc.route(await off.svc.authorize(off.bearer), 'cloud-a')).toMatchObject({ backend: 'sim', egress: false, rerouted: true, reroutedReason: 'domain-only' });
    expect(off.audits.filter((a) => a.type === 'egress.domain-only-override')).toHaveLength(0);
    expect(off.audits.filter((a) => a.type === 'egress.rerouted')).toHaveLength(1);
    const g = setup({ facts: { instanceClass: 'authoring' }, override: true });
    const auth = await g.svc.authorize(g.bearer);
    expect(await g.svc.route(auth, 'missing')).toMatchObject({ backend: 'sim', rerouted: true, reroutedReason: 'domain-only' });
    await expect(g.svc.route(auth, 'nowhere')).rejects.toMatchObject({ status: 503, code: 'backend_unavailable' });
    const l3 = setup({ facts: { instanceClass: 'personal', domainOnly: true, l3Wrapped: true }, override: true });
    await expect(l3.svc.route(await l3.svc.authorize(l3.bearer), 'cloud-a')).rejects.toMatchObject({ status: 403, rules: ['l3-wrapped-session'] });
    expect(l3.audits.filter((a) => a.type === 'egress.domain-only-override')).toHaveLength(0);
    const broken = setup({ facts: { instanceClass: 'authoring' }, override: true });
    const bauth = await broken.svc.authorize(broken.bearer);
    const failing = setup({ facts: { instanceClass: 'authoring' }, override: true, auditFails: true });
    await expect(failing.svc.route({ ...bauth }, 'cloud-a')).rejects.toMatchObject({ status: 503, code: 'audit_unavailable' });
  });
  it('开关关闭（缺省）：行为不变——出域模型改投本地缺省', async () => {
    const { svc, bearer, audits } = setup({ facts: { instanceClass: 'authoring' }, override: false });
    expect(await svc.route(await svc.authorize(bearer), 'cloud-a')).toMatchObject({ backend: 'sim', rerouted: true, reroutedReason: 'domain-only' });
    expect(audits.filter((a) => a.type === 'egress.domain-only-override')).toHaveLength(0);
  });
});
