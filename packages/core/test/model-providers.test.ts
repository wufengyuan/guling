// Spec 054: ModelProviderService — who may manage, write-only keys, audit fail-closed, https, managed catalog rows,
// tests and the member's default model. In-memory adapters; synthetic data only (the "keys" are made-up strings).
import { describe, expect, it } from 'vitest';
import { ConsoleService, DomainError, ModelProviderService, type AuditEvent, type MemberProviderRecord, type MemberProviderStore, type ModelCatalogStore, type ModelEntry, type ModelProviderStore, type Principal, type ProviderRecord, type ProviderStatusRecord } from '../src/index.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SPACE = '33333333-3333-4333-8333-333333333333';
const SECRET = 'sk-synthetic-0123456789';
const admin = (tenantId = A): Principal => ({ tenantId, memberId: '44444444-4444-4444-8444-444444444444', tenantRoles: ['tenant_admin'], spaceRoles: new Map() }) as unknown as Principal;
const member = (tenantId = A, memberId = '55555555-5555-4555-8555-555555555555'): Principal => ({ tenantId, memberId, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) }) as unknown as Principal;
const nurse = () => member(A, '66666666-6666-4666-8666-666666666666');

const of = <T>(m: Map<string, T>, t: string) => [...m].filter(([k]) => k.startsWith(`${t}/`)).map(([, v]) => v);

function setup(over: { platformAuth?: 'tenant' | 'platform'; auditFails?: (type: string) => boolean; keyFails?: boolean; noKeys?: boolean; dev?: boolean; probe?: { ok: boolean; code: string; models?: string[] }; egress?: boolean; routed?: string[] } = {}) {
  const providers = new Map<string, ProviderRecord>(); // `${tenant}/${id}`
  const statuses = new Map<string, ProviderStatusRecord>();
  const defaults = new Map<string, string>();
  const overrides = new Set<string>();
  const platform = new Set<string>();
  const mine = new Map<string, MemberProviderRecord & { tenantId: string }>(); // by id
  const catalog = new Map<string, ModelEntry>(); // `${tenant}/${name}`
  catalog.set(`${A}/claude`, { name: 'claude', backend: 'claude-gate', backendModel: 'claude-sonnet-4-5', egress: true, keyRef: `openbao:kv/guling/${A}/models/claude`, updatedAt: new Date() });
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const keyWrites: { tenantId: string; name: string; apiKey: string }[] = [];
  const keyDeletes: string[] = [];
  const probeCalls: string[] = [];
  const store: ModelProviderStore = {
    list: async (t) => of(providers, t),
    lock: async (t, id) => providers.get(`${t}/${id}`),
    insert: async (t, r) => {
      const rec = { ...r, keyVersion: 1, updatedAt: new Date() };
      providers.set(`${t}/${r.id}`, rec);
      return rec;
    },
    update: async (t, id, patch) => {
      const cur = providers.get(`${t}/${id}`)!;
      const next = { ...cur, ...(patch.displayName ? { displayName: patch.displayName } : {}), ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {}), keyVersion: cur.keyVersion + (patch.bumpKey ? 1 : 0) };
      providers.set(`${t}/${id}`, next);
      return next;
    },
    remove: async (t, id) => void providers.delete(`${t}/${id}`),
    statuses: async (t) => of(statuses, t),
    setStatus: async (t, s) => {
      const rec = { ...s, testedAt: new Date() };
      statuses.set(`${t}/${s.provider}`, rec);
      return rec;
    },
    removeStatus: async (t, p) => void statuses.delete(`${t}/${p}`),
    defaultModel: async (t, m) => defaults.get(`${t}/${m}`),
    setDefaultModel: async (t, m, model) => void (model === null ? defaults.delete(`${t}/${m}`) : defaults.set(`${t}/${m}`, model)),
    backendKeys: async (t) => [...overrides].filter((k) => k.startsWith(`${t}/`)).map((k) => k.slice(t.length + 1)),
    setBackendKey: async (t, b) => void overrides.add(`${t}/${b}`),
    platformModels: async (t) => [...platform].filter((k) => k.startsWith(`${t}/`)).map((k) => k.slice(t.length + 1)),
    addPlatformModel: async (t, n) => void platform.add(`${t}/${n}`),
    removePlatformModel: async (t, n) => void platform.delete(`${t}/${n}`),
  };
  const own = (t: string, m: string) => [...mine.values()].filter((r) => r.tenantId === t && r.memberId === m);
  const members: MemberProviderStore = {
    list: async (t, m) => own(t, m),
    lock: async (t, m, id) => own(t, m).find((r) => r.id === id),
    insert: async (t, m, r) => {
      const rec = { ...r, tenantId: t, memberId: m, keyVersion: 1, updatedAt: new Date() };
      mine.set(r.id, rec);
      return rec;
    },
    update: async (t, m, id, patch) => {
      const cur = own(t, m).find((r) => r.id === id)!;
      const next = { ...cur, ...(patch.displayName ? { displayName: patch.displayName } : {}), ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {}), ...(patch.models ? { models: patch.models } : {}), ...(patch.maxOutputTokens ? { maxOutputTokens: patch.maxOutputTokens } : {}), keyVersion: cur.keyVersion + (patch.bumpKey ? 1 : 0) };
      mine.set(id, next);
      return next;
    },
    remove: async (t, m, id) => void (own(t, m).some((r) => r.id === id) && mine.delete(id)),
  };
  let ids = 0;
  const models: ModelCatalogStore = {
    list: async (t) => of(catalog, t),
    upsert: async (t, e) => {
      // As the database: an absent reply cap keeps the stored one.
      const kept = catalog.get(`${t}/${e.name}`)?.maxOutputTokens;
      const rec = { ...e, ...(e.maxOutputTokens === undefined && kept !== undefined ? { maxOutputTokens: kept } : {}), updatedAt: new Date() };
      catalog.set(`${t}/${e.name}`, rec);
      return rec;
    },
    lockShared: async () => [],
    lockForDelete: async (t, n) => catalog.get(`${t}/${n}`),
    referencedBy: async (_t, n) => ((over.routed ?? []).includes(n) ? [{ id: SPACE, name: '门诊' }] : []),
    remove: async (t, n) => void catalog.delete(`${t}/${n}`),
    getEgress: async () => over.egress ?? true,
    setEgress: async () => true,
  };
  const audit = {
    record: (e: AuditEvent) => {
      if (over.auditFails?.(e.type)) throw new Error('audit down');
      audits.push(e);
    },
  };
  const svc = new ModelProviderService({
    store,
    catalog: models,
    audit,
    ...(over.noKeys
      ? {}
      : {
          keys: {
            write: async (tenantId, name, apiKey) => {
              if (over.keyFails) throw new Error('bao down');
              keyWrites.push({ tenantId, name, apiKey });
            },
            remove: async (_t, name) => void keyDeletes.push(name),
          },
        }),
    probe: {
      models: async (t, id) => (probeCalls.push(`models:${t}:${id}`), over.probe ?? { ok: true, code: 'ok', models: ['deepseek-chat', 'deepseek-reasoner'] }),
      test: async (t, m, who) => (probeCalls.push(`test:${t}:${m}${who === undefined ? '' : `:${who}`}`), over.probe ?? { ok: true, code: 'ok', ms: 12 }),
      backendModels: async (t, m) => (probeCalls.push(`backend-models:${t}:${m}`), over.probe ?? { ok: true, code: 'ok', models: ['claude-opus-4-1', 'claude-haiku-4-5'] }),
      memberModels: async (t, id, who) => (probeCalls.push(`member-models:${t}:${id}:${who}`), over.probe ?? { ok: true, code: 'ok', models: ['gpt-x'] }),
    },
    members,
    newId: () => `own0000${++ids}`,
    tenancy: { assertCanEnterSpace: async (p, spaceId) => (spaceId === SPACE && p.tenantId === A ? undefined : Promise.reject(new DomainError('forbidden', 'no'))), spacesOf: async (t) => (t === A ? [{ id: SPACE, name: '门诊' }] : []) },
    available: async (t) => ({ ids: ['claude', ...of(catalog, t).filter((m) => m.backend.startsWith('tp-')).map((m) => m.name)], spaceDefault: 'claude' }),
    backends: new Map([['claude-gate', { egress: true, ...(over.platformAuth === undefined ? {} : { auth: over.platformAuth }) }]]),
    dev: over.dev ?? false,
    log: (e) => void logs.push(e),
  });
  const consoleSvc = new ConsoleService({ configs: {} as never, models, auditQuery: {} as never, audit, backends: new Map([['claude-gate', { egress: true }]]) });
  return { svc, consoleSvc, providers, catalog, statuses, audits, logs, keyWrites, keyDeletes, probeCalls, platform, mine };
}

const input = { kind: 'deepseek', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: SECRET, confirmEgress: true };

describe('规格 054 模型提供商服务', () => {
  it('REQ-MOD-002 租户管理员添加：只写密钥写到本租户 tp- 路径，响应 / 审计 / 日志都不含密钥；目录行一律出域', async () => {
    const t = setup();
    const v = await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    expect(v).toMatchObject({ key: 'tp-deepseek', source: 'tenant', kind: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', status: { state: 'untested' }, models: [{ name: 'deepseek.deepseek-chat', backendModel: 'deepseek-chat', egress: true }] });
    expect(t.keyWrites).toEqual([{ tenantId: A, name: 'tp-deepseek', apiKey: SECRET }]);
    expect(t.catalog.get(`${A}/deepseek.deepseek-chat`)).toMatchObject({ backend: 'tp-deepseek', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-deepseek` });
    expect(t.audits.map((a) => a.type)).toEqual(['model-provider.created']);
    expect(t.audits[0]).toMatchObject({ after: { affectedSpaces: [SPACE] } });
    expect(JSON.stringify([v, t.audits, t.logs, await t.svc.view(admin())])).not.toContain(SECRET);
    // A second provider of the same type gets its own id.
    expect((await t.svc.create(admin(), input)).key).toBe('tp-deepseek-2');
  });

  it('成员与他租户：不能添加、编辑、删除或测试；B 看不到 A 的提供商', async () => {
    const t = setup();
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    for (const op of [() => t.svc.create(member(), input), () => t.svc.update(member(), 'tp-deepseek', { displayName: 'x' }), () => t.svc.remove(member(), 'tp-deepseek'), () => t.svc.test(member(), 'tp-deepseek'), () => t.svc.discover(member(), 'tp-deepseek')]) {
      await expect(op()).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect((await t.svc.view(admin(B))).providers).toEqual([]);
    await expect(t.svc.update(admin(B), 'tp-deepseek', { displayName: 'x' })).rejects.toMatchObject({ code: 'not-found' });
    await expect(t.svc.test(admin(B), 'tp-deepseek')).rejects.toMatchObject({ code: 'not-found' });
    expect(t.keyWrites.every((w) => w.tenantId === A)).toBe(true);
  });

  it('成员视图："由管理员配置"（canManage 假）、不含 Base URL、只列本空间可用的模型；可选默认模型', async () => {
    const t = setup();
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    const v = await t.svc.view(member(), SPACE);
    expect(v.canManage).toBe(false);
    expect(v.providers.map((p) => p.displayName)).toEqual(['DeepSeek', 'anthropic / Claude']);
    expect(v.providers.every((p) => p.baseUrl === undefined)).toBe(true);
    expect(v.spaceDefault).toBe('claude');
    expect(await t.svc.setDefaultModel(member(), SPACE, 'deepseek.deepseek-chat')).toBe('deepseek.deepseek-chat');
    expect((await t.svc.view(member(), SPACE)).defaultModel).toBe('deepseek.deepseek-chat');
    await expect(t.svc.setDefaultModel(member(), SPACE, 'not-here')).rejects.toMatchObject({ code: 'invalid' });
    await expect(t.svc.view(member(B), SPACE)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await t.svc.defaultFor(A, member().memberId, ['claude'])).toBeUndefined(); // not in the session's profile
  });

  it('REQ-EGR-001 Base URL 须 https（compose-dev 除外），不得带用户信息', async () => {
    const t = setup();
    await expect(t.svc.create(admin(), { ...input, baseUrl: 'http://api.deepseek.com/v1' })).rejects.toMatchObject({ publicCode: 'provider-url-invalid' });
    await expect(t.svc.create(admin(), { ...input, baseUrl: 'https://u:p@api.deepseek.com/v1' })).rejects.toMatchObject({ publicCode: 'provider-url-invalid' });
    expect(t.keyWrites).toEqual([]);
    expect((await setup({ dev: true }).svc.create(admin(), { ...input, baseUrl: 'http://172.30.10.50:18900/v1' })).key).toBe('tp-deepseek');
  });

  it('审计失败则拒绝（不写密钥）；密钥服务不可用则 503；文件后端没有密钥写入则 503', async () => {
    const noAudit = setup({ auditFails: () => true });
    await expect(noAudit.svc.create(admin(), input)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(noAudit.keyWrites).toEqual([]);
    await expect(setup({ keyFails: true }).svc.create(admin(), input)).rejects.toMatchObject({ publicCode: 'credential-store-unavailable' });
    await expect(setup({ noKeys: true }).svc.create(admin(), input)).rejects.toMatchObject({ publicCode: 'credential-store-unavailable' });
  });

  it('编辑：留空不改密钥；换密钥版本加一并清除测试状态；被空间引用的模型不能删', async () => {
    const t = setup({ routed: ['deepseek.deepseek-chat'] });
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await t.svc.test(admin(), 'tp-deepseek');
    await t.svc.update(admin(), 'tp-deepseek', { displayName: 'DS', apiKey: '' });
    expect(t.keyWrites.length).toBe(1);
    expect(t.statuses.size).toBe(1);
    await t.svc.update(admin(), 'tp-deepseek', { apiKey: 'sk-synthetic-new-000' });
    expect(t.providers.get(`${A}/deepseek`)!.keyVersion).toBe(2);
    expect(t.statuses.size).toBe(0);
    await expect(t.svc.update(admin(), 'tp-deepseek', { models: [] })).rejects.toMatchObject({ publicCode: 'provider-in-use' });
    await expect(t.svc.remove(admin(), 'tp-deepseek')).rejects.toMatchObject({ publicCode: 'provider-in-use' });
    expect(JSON.stringify(t.audits)).not.toContain('sk-synthetic');
  });

  it('删除：目录行、状态与 OpenBao 中的密钥一并删除', async () => {
    const t = setup();
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await t.svc.remove(admin(), 'tp-deepseek');
    expect([...t.catalog.keys()]).toEqual([`${A}/claude`]);
    expect(t.keyDeletes).toEqual(['tp-deepseek']);
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.deleted' });
  });

  it('测试连接：结果与审计一起保存；审计失败不保存（503）；未允许出域不发请求；平台提供的行也可测试', async () => {
    const t = setup();
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    expect(await t.svc.test(admin(), 'tp-deepseek')).toMatchObject({ state: 'ok', code: 'ok', model: 'deepseek.deepseek-chat' });
    expect(t.audits.slice(-2).map((a) => a.type)).toEqual(['model-provider.test-requested', 'model-provider.tested']);
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.tested', after: { ok: true, code: 'ok' } });
    expect(await t.svc.test(admin(), 'claude-gate')).toMatchObject({ state: 'ok', model: 'claude' });
    const failing = setup({ probe: { ok: false, code: 'auth-failed' } });
    await failing.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    expect(await failing.svc.test(admin(), 'tp-deepseek')).toMatchObject({ state: 'failed', code: 'auth-failed' });
    const noAudit = setup({ auditFails: (type) => type === 'model-provider.tested' });
    await noAudit.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await expect(noAudit.svc.test(admin(), 'tp-deepseek')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    // Security review L1: no audit before the request, no request.
    const noPre = setup({ auditFails: (type) => type === 'model-provider.test-requested' });
    await noPre.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await expect(noPre.svc.test(admin(), 'tp-deepseek')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(noPre.probeCalls).toEqual([]);
    const off = setup({ egress: false });
    await off.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    expect(await off.svc.test(admin(), 'tp-deepseek')).toMatchObject({ state: 'failed', code: 'egress-off' });
    expect(off.probeCalls).toEqual([]);
  });

  it('发现模型：先审计；未允许出域时不发请求', async () => {
    const t = setup();
    await t.svc.create(admin(), input);
    expect(await t.svc.discover(admin(), 'tp-deepseek')).toEqual({ ok: true, code: 'ok', models: ['deepseek-chat', 'deepseek-reasoner'] });
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.discovered' });
    const off = setup({ egress: false });
    await off.svc.create(admin(), input);
    expect(await off.svc.discover(admin(), 'tp-deepseek')).toMatchObject({ ok: false, code: 'egress-off' });
    expect(off.probeCalls).toEqual([]);
  });

  it('安全审查 M3：新增模型先列出将可选用它们的空间，确认后才保存', async () => {
    const t = setup();
    const { confirmEgress: _c, ...unconfirmed } = input;
    const err = await t.svc.create(admin(), { ...unconfirmed, models: ['deepseek-chat'] }).catch((e: unknown) => e);
    expect(err).toMatchObject({ publicCode: 'egress-confirmation-required', details: [`门诊（${SPACE}）`] });
    expect(t.keyWrites).toEqual([]);
    // Without models nothing needs confirming; adding them later does.
    await t.svc.create(admin(), unconfirmed);
    await expect(t.svc.update(admin(), 'tp-deepseek', { models: ['deepseek-chat'] })).rejects.toMatchObject({ publicCode: 'egress-confirmation-required' });
    await t.svc.update(admin(), 'tp-deepseek', { models: ['deepseek-chat'], confirmEgress: true });
    // Re-saving the same models needs no confirmation.
    await t.svc.update(admin(), 'tp-deepseek', { models: ['deepseek-chat'], displayName: 'DS' });
  });

  it('安全审查 M2：改 Base URL 的主机必须同时换密钥（已存密钥不随地址转发）', async () => {
    const t = setup();
    await t.svc.create(admin(), input);
    await expect(t.svc.update(admin(), 'tp-deepseek', { baseUrl: 'https://attacker.example.test/v1' })).rejects.toMatchObject({ publicCode: 'provider-key-required' });
    await expect(t.svc.update(admin(), 'tp-deepseek', { baseUrl: 'https://attacker.example.test/v1', apiKey: '' })).rejects.toMatchObject({ publicCode: 'provider-key-required' });
    // Same origin, another path: allowed without a new key; a new origin with a new key: allowed.
    await t.svc.update(admin(), 'tp-deepseek', { baseUrl: 'https://api.deepseek.com/beta' });
    await t.svc.update(admin(), 'tp-deepseek', { baseUrl: 'https://other.example.test/v1', apiKey: 'sk-synthetic-other-01' });
    expect(t.providers.get(`${A}/deepseek`)!.baseUrl).toBe('https://other.example.test/v1');
  });

  it('平台行（部署后端 auth: tenant）：租户管理员可设置本单位自己的密钥（只写，tp-o-<后端>），auth: platform 的不行', async () => {
    const t = setup({ platformAuth: 'tenant' });
    await t.svc.test(admin(), 'claude-gate');
    const before = (await t.svc.view(admin())).providers.find((p) => p.key === 'claude-gate')!;
    expect(before).toMatchObject({ keyEditable: true, keyOverridden: false, status: { state: 'ok' } });
    const v = await t.svc.update(admin(), 'claude-gate', { apiKey: SECRET });
    expect(v).toMatchObject({ keyOverridden: true, status: { state: 'untested' } });
    expect(t.keyWrites).toEqual([{ tenantId: A, name: 'tp-o-claude-gate', apiKey: SECRET }]);
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.key-overridden', target: 'claude-gate' });
    expect(JSON.stringify([v, t.audits])).not.toContain(SECRET);
    await expect(t.svc.update(admin(), 'claude-gate', { apiKey: SECRET, baseUrl: 'https://x.test/v1' })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    await expect(t.svc.update(member(), 'claude-gate', { apiKey: SECRET })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(t.svc.update(admin(B), 'claude-gate', { apiKey: SECRET })).rejects.toMatchObject({ code: 'not-found' });
    const platform = setup({ platformAuth: 'platform' });
    expect((await platform.svc.view(admin())).providers[0]).toMatchObject({ keyEditable: false });
    await expect(platform.svc.update(admin(), 'claude-gate', { apiKey: SECRET })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    expect(platform.keyWrites).toEqual([]);
  });

  it('控制台目录不能新建、改写或删除提供商托管的行（provider-managed）', async () => {
    const t = setup();
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await expect(t.consoleSvc.putModel(admin(), { name: 'mine', backend: 'tp-deepseek', backendModel: 'x', egress: true, keyRef: null })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    await expect(t.consoleSvc.putModel(admin(), { name: 'deepseek.deepseek-chat', backend: 'claude-gate', backendModel: 'x', egress: true, keyRef: null })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    await expect(t.consoleSvc.removeModel(admin(), 'deepseek.deepseek-chat')).rejects.toMatchObject({ publicCode: 'provider-managed' });
    await expect(t.svc.update(admin(), 'claude-gate', { displayName: 'x' })).rejects.toMatchObject({ publicCode: 'provider-managed' });
  });

  it('2026-11-27 成员添加自己的提供商：只写密钥 tp-m-<id>，只本人可见、可管理；管理员与其他成员 404，看不到', async () => {
    const t = setup();
    const doctor = member();
    const v = await t.svc.create(doctor, { ...input, scope: 'personal', models: ['deepseek-chat'], confirmEgress: undefined });
    expect(v).toMatchObject({ key: 'mp-own00001', source: 'personal', baseUrl: 'https://api.deepseek.com/v1', models: [{ name: 'mp-own00001.deepseek-chat', egress: true }] });
    expect(t.keyWrites).toEqual([{ tenantId: A, name: 'tp-m-own00001', apiKey: SECRET }]);
    expect(t.catalog.has(`${A}/mp-own00001.deepseek-chat`)).toBe(false); // never a catalogue row
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.created', target: 'mp-own00001', actor: doctor.memberId, after: { scope: 'member' } });
    const mineView = await t.svc.view(doctor, SPACE);
    expect(mineView).toMatchObject({ canManage: false, canAddPersonal: true });
    expect(mineView.providers.filter((p) => p.source === 'personal').map((p) => p.key)).toEqual(['mp-own00001']);
    // Admin and another member: not visible, not manageable (404 — indistinguishable from missing), never their key.
    for (const p of [admin(), nurse()]) {
      expect((await t.svc.view(p, SPACE)).providers.some((x) => x.source === 'personal')).toBe(false);
      await expect(t.svc.update(p, 'mp-own00001', { displayName: 'x' })).rejects.toMatchObject({ code: 'not-found' });
      await expect(t.svc.remove(p, 'mp-own00001')).rejects.toMatchObject({ code: 'not-found' });
      await expect(t.svc.test(p, 'mp-own00001')).rejects.toMatchObject({ code: 'not-found' });
      await expect(t.svc.discover(p, 'mp-own00001')).rejects.toMatchObject({ code: 'not-found' });
      await expect(t.svc.setDefaultModel(p, SPACE, 'mp-own00001.deepseek-chat')).rejects.toMatchObject({ code: 'invalid' });
    }
    await expect(t.svc.view(member(B), SPACE)).rejects.toMatchObject({ code: 'forbidden' });
    expect(JSON.stringify([v, t.audits, t.logs, mineView])).not.toContain(SECRET);
    // A member still cannot add a tenant provider.
    await expect(t.svc.create(doctor, { ...input, scope: 'tenant' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('2026-11-27 成员的提供商：发现、测试只以本人名义；默认模型可选它；删除清掉密钥、状态与默认模型', async () => {
    const t = setup();
    const doctor = member();
    await t.svc.create(doctor, { ...input, scope: 'personal' });
    expect(await t.svc.discover(doctor, 'mp-own00001')).toMatchObject({ ok: true, models: ['gpt-x'] });
    await t.svc.update(doctor, 'mp-own00001', { models: ['gpt-x'] });
    expect(await t.svc.test(doctor, 'mp-own00001')).toMatchObject({ state: 'ok', model: 'mp-own00001.gpt-x' });
    expect(t.probeCalls).toEqual([`member-models:${A}:own00001:${doctor.memberId}`, `test:${A}:mp-own00001.gpt-x:${doctor.memberId}`]);
    expect(t.audits.filter((a) => a.target === 'mp-own00001').map((a) => a.type)).toEqual(['model-provider.created', 'model-provider.discovered', 'model-provider.updated', 'model-provider.test-requested', 'model-provider.tested']);
    expect(await t.svc.setDefaultModel(doctor, SPACE, 'mp-own00001.gpt-x')).toBe('mp-own00001.gpt-x');
    // Host change without a new key: refused (the stored key never follows the provider to another origin).
    await expect(t.svc.update(doctor, 'mp-own00001', { baseUrl: 'https://attacker.example.test/v1' })).rejects.toMatchObject({ publicCode: 'provider-key-required' });
    await expect(t.svc.update(doctor, 'mp-own00001', { baseUrl: 'http://api.deepseek.com/v1', apiKey: 'sk-synthetic-new-1' })).rejects.toMatchObject({ publicCode: 'provider-url-invalid' });
    await t.svc.remove(doctor, 'mp-own00001');
    expect(t.keyDeletes).toEqual(['tp-m-own00001']);
    expect(t.statuses.size).toBe(0);
    expect((await t.svc.view(doctor, SPACE)).defaultModel).toBeNull();
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.deleted', after: { scope: 'member' } });
  });

  it('2026-11-27 成员的提供商：审计失败拒绝且不写密钥；密钥服务不可用 503；未允许出域时不发现、不测试', async () => {
    const noAudit = setup({ auditFails: () => true });
    await expect(noAudit.svc.create(member(), { ...input, scope: 'personal' })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(noAudit.keyWrites).toEqual([]);
    await expect(setup({ keyFails: true }).svc.create(member(), { ...input, scope: 'personal' })).rejects.toMatchObject({ publicCode: 'credential-store-unavailable' });
    await expect(setup({ noKeys: true }).svc.create(member(), { ...input, scope: 'personal' })).rejects.toMatchObject({ publicCode: 'credential-store-unavailable' });
    const off = setup({ egress: false });
    await off.svc.create(member(), { ...input, scope: 'personal', models: ['m'] });
    expect(await off.svc.discover(member(), 'mp-own00001')).toMatchObject({ ok: false, code: 'egress-off' });
    expect(await off.svc.test(member(), 'mp-own00001')).toMatchObject({ state: 'failed', code: 'egress-off' });
    expect(off.probeCalls).toEqual([]);
  });

  it('2026-11-27 平台行添加模型：同一后端与密钥引用，出域须确认；平台配置的行不动；发现经它的目录模型', async () => {
    const t = setup({ platformAuth: 'tenant' });
    expect(await t.svc.discover(admin(), 'claude-gate')).toMatchObject({ ok: true, models: ['claude-opus-4-1', 'claude-haiku-4-5'] });
    expect(t.probeCalls).toEqual([`backend-models:${A}:claude`]);
    await expect(t.svc.update(admin(), 'claude-gate', { models: ['claude-opus-4-1'] })).rejects.toMatchObject({ publicCode: 'egress-confirmation-required' });
    const v = await t.svc.update(admin(), 'claude-gate', { models: ['claude-sonnet-4-5', 'claude-opus-4-1'], confirmEgress: true });
    expect(v.models).toEqual([{ name: 'claude', backendModel: 'claude-sonnet-4-5', egress: true, maxOutputTokens: 32000 }, { name: 'claude-opus-4-1', backendModel: 'claude-opus-4-1', egress: true, custom: true, maxOutputTokens: 32000 }]);
    expect(t.catalog.get(`${A}/claude-opus-4-1`)).toMatchObject({ backend: 'claude-gate', egress: true, keyRef: `openbao:kv/guling/${A}/models/claude` });
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.updated', target: 'claude-gate', after: { modelsAdded: 1, affectedSpaces: [SPACE] } });
    // Members see it as usable (it is in every space's profile) — removal leaves the configured row.
    await t.svc.update(admin(), 'claude-gate', { models: [] });
    expect([...t.catalog.keys()]).toEqual([`${A}/claude`]);
    expect(t.platform.size).toBe(0);
    // A name another catalogue entry holds; members; base URL: refused.
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await expect(t.svc.update(admin(), 'claude-gate', { models: ['mp-x'], confirmEgress: true })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    await expect(t.svc.update(member(), 'claude-gate', { models: ['claude-opus-4-1'] })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(t.svc.update(admin(), 'claude-gate', { baseUrl: 'https://x.test/v1' })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    // Security review M2: never new models on the platform's own key (auth: platform).
    const platformKey = setup({ platformAuth: 'platform' });
    await expect(platformKey.svc.update(admin(), 'claude-gate', { models: ['claude-opus-4-1'], confirmEgress: true })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    expect([...platformKey.catalog.keys()]).toEqual([`${A}/claude`]);
  });

  it('2026-11-27 控制台目录不能使用 mp- 名称或成员个人密钥路径', async () => {
    const t = setup();
    await expect(t.consoleSvc.putModel(admin(), { name: 'mp-own00001.x', backend: 'claude-gate', backendModel: 'x', egress: true, keyRef: null })).rejects.toMatchObject({ publicCode: 'provider-managed' });
    await expect(t.consoleSvc.putModel(admin(), { name: 'stolen', backend: 'claude-gate', backendModel: 'x', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-m-own00001` })).rejects.toMatchObject({ publicCode: 'provider-managed' });
  });

  it('2026-11-29 回复上限：租户提供商按模型设置，写入目录行；不设为按模型名族的缺省；编辑只给上限也生效，不给则保留', async () => {
    const t = setup();
    const v = await t.svc.create(admin(), { ...input, models: ['deepseek-chat', 'deepseek-reasoner', 'mystery-1'], maxOutputTokens: { 'mystery-1': 4096 } });
    expect(v.models.map((m) => [m.backendModel, m.maxOutputTokens, m.maxOutputTokensSet === true])).toEqual([['deepseek-chat', 8192, false], ['deepseek-reasoner', 32768, false], ['mystery-1', 4096, true]]);
    expect(t.catalog.get(`${A}/deepseek.mystery-1`)).toMatchObject({ maxOutputTokens: 4096 });
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.created', after: { maxOutputTokens: { 'mystery-1': 4096 } } });
    // Caps only (no model list): every model follows the map.
    await t.svc.update(admin(), 'tp-deepseek', { maxOutputTokens: { 'deepseek-chat': 4000 } });
    expect(t.catalog.get(`${A}/deepseek.deepseek-chat`)).toMatchObject({ maxOutputTokens: 4000 });
    expect(t.catalog.get(`${A}/deepseek.mystery-1`)).toMatchObject({ maxOutputTokens: null });
    // A rename without caps keeps the stored ones.
    await t.svc.update(admin(), 'tp-deepseek', { displayName: 'DS', models: ['deepseek-chat'] });
    expect(t.catalog.get(`${A}/deepseek.deepseek-chat`)).toMatchObject({ maxOutputTokens: 4000 });
    // The console shows the cap in force and keeps it when the row is edited there (not a provider row: claude).
    await t.svc.update(admin(), 'tp-deepseek', { models: ['deepseek-chat'], maxOutputTokens: { 'deepseek-chat': 8000 } });
    expect((await t.consoleSvc.listModels(admin())).map((m) => [m.name, m.maxOutputTokens, m.maxOutputTokensSet])).toEqual([['claude', 32000, false], ['deepseek.deepseek-chat', 8000, true]]);
  });

  it('2026-11-29 回复上限不合规时拒绝：模型不在清单中、超出范围、非整数、不是对象', async () => {
    const t = setup();
    for (const caps of [{ other: 4096 }, { 'deepseek-chat': 100 }, { 'deepseek-chat': 2_000_000 }, { 'deepseek-chat': 4096.5 }, { 'deepseek-chat': '4096' }, [4096], null]) {
      await expect(t.svc.create(admin(), { ...input, models: ['deepseek-chat'], maxOutputTokens: caps })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    }
    expect(t.providers.size).toBe(0);
    await t.svc.create(admin(), { ...input, models: ['deepseek-chat'] });
    await expect(t.svc.update(admin(), 'tp-deepseek', { maxOutputTokens: { gone: 4096 } })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    await expect(t.svc.update(member(), 'tp-deepseek', { maxOutputTokens: { 'deepseek-chat': 4096 } })).rejects.toMatchObject({ code: 'forbidden' });
    // Security review L1: model names that are Object.prototype keys read only own entries.
    const u = setup();
    const v = await u.svc.create(admin(), { ...input, models: ['constructor', 'deepseek-chat'], maxOutputTokens: JSON.parse('{"deepseek-chat": 4096}') });
    expect(v.models.map((m) => [m.backendModel, m.maxOutputTokens])).toEqual([['constructor', 8192], ['deepseek-chat', 4096]]);
    expect(u.catalog.get(`${A}/deepseek.constructor`)).toMatchObject({ maxOutputTokens: null });
  });

  it('2026-11-29 回复上限：成员自己的提供商与平台行添加的模型；平台配置的行不能在此设置', async () => {
    const t = setup({ platformAuth: 'tenant' });
    const doctor = member();
    const own = await t.svc.create(doctor, { ...input, scope: 'personal', models: ['gpt-x', 'claude-haiku-4-5'], maxOutputTokens: { 'gpt-x': 16384 } });
    expect(own.models.map((m) => [m.backendModel, m.maxOutputTokens])).toEqual([['gpt-x', 16384], ['claude-haiku-4-5', 64000]]);
    expect(t.mine.get('own00001')?.maxOutputTokens).toEqual({ 'gpt-x': 16384 });
    // Models changed without caps: the remaining models keep theirs; a dropped model's cap goes.
    await t.svc.update(doctor, own.key, { models: ['gpt-x'] });
    expect(t.mine.get('own00001')?.maxOutputTokens).toEqual({ 'gpt-x': 16384 });
    await t.svc.update(doctor, own.key, { maxOutputTokens: { 'gpt-x': 2048 } });
    expect((await t.svc.view(doctor, SPACE)).providers.find((p) => p.key === own.key)?.models).toMatchObject([{ backendModel: 'gpt-x', maxOutputTokens: 2048, maxOutputTokensSet: true }]);
    await expect(t.svc.update(doctor, own.key, { maxOutputTokens: { other: 2048 } })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    // Platform row: only models added here, sent with the list.
    const v = await t.svc.update(admin(), 'claude-gate', { models: ['claude-haiku-4-5'], maxOutputTokens: { 'claude-haiku-4-5': 60000 }, confirmEgress: true });
    expect(v.models.find((m) => m.backendModel === 'claude-haiku-4-5')).toMatchObject({ custom: true, maxOutputTokens: 60000, maxOutputTokensSet: true });
    expect(t.catalog.get(`${A}/claude-haiku-4-5`)).toMatchObject({ maxOutputTokens: 60000 });
    await t.svc.update(admin(), 'claude-gate', { models: ['claude-haiku-4-5'], maxOutputTokens: {} });
    expect(t.catalog.get(`${A}/claude-haiku-4-5`)).toMatchObject({ maxOutputTokens: null });
    expect(t.audits.at(-1)).toMatchObject({ type: 'model-provider.updated', after: { maxOutputTokens: {} } });
    await expect(t.svc.update(admin(), 'claude-gate', { models: ['claude-sonnet-4-5'], maxOutputTokens: { 'claude-sonnet-4-5': 4096 } })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    await expect(t.svc.update(admin(), 'claude-gate', { maxOutputTokens: { 'claude-haiku-4-5': 4096 } })).rejects.toMatchObject({ publicCode: 'provider-invalid' });
    expect(t.catalog.get(`${A}/claude`)?.maxOutputTokens).toBeUndefined();
  });
});
