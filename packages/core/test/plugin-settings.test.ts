// Spec 051 revision (2026-11-29): a plugin's settings page — the server's own check of what the instance recorded, the
// read through the app tunnel after the member's plugin requests (stored per member and plugin, never a credential), the
// plugin-interface activity for the model turn window, and the rows that enter a composition. Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/index.ts';
import type { PluginSettingsFacet } from '@guling/kernel-port';
import { checkPluginConfig, PluginAppService, pluginConfigsFor, type AuditEvent, type PluginAppDeps, type PluginAppHttpRequest, type PluginSettingsRecord } from '../src/index.ts';

const P = { tenantId: 't1', memberId: 'm1' } as Principal;
const SHA = 'a'.repeat(64);

const rec = (rowId: string, packageName = 'dsh-medical-anonymizer', config: Record<string, unknown> = { model: 'm1' }): PluginSettingsRecord => ({ packageName, rowId, packageVersion: '0.11.9', config });

const row = (id: string, bundle = 'dsh-medical-anonymizer') => ({ id, bundle, enabled: true });
const all = () => true;

describe('REQ-PLG-001 插件设置的服务端检查（规格 051 修订 2026-11-29）', () => {
  it('普通数据保留；端点只存空值；空密钥丢弃；非空密钥或口令拒绝；表达式、过大、敏感数据拒绝', () => {
    expect(checkPluginConfig({ baseURL: 'http://127.0.0.1:18080/v1', verifyBaseURL: '', apiKey: '', model: 'm1', identifierPolicy: { name: 'mask' }, vaultPassphrase: '' })).toEqual({ ok: true, config: { baseURL: '', verifyBaseURL: '', model: 'm1', identifierPolicy: { name: 'mask' }, vaultPassphrase: '' } });
    expect(checkPluginConfig({ apiKey: 'sk-synthetic' })).toEqual({ ok: false, reason: 'credential' });
    expect(checkPluginConfig({ verifyApiKey: { x: 1 } })).toEqual({ ok: false, reason: 'credential' });
    expect(checkPluginConfig({ vaultPassphrase: 'synthetic-pass' })).toEqual({ ok: false, reason: 'credential' });
    // Security review M2: any depth, any spelling, key-shaped values.
    for (const bad of [{ llm: { APIKEY: 'x' } }, { 'api-key': 'x' }, { token: 'x' }, { db: { password: 123456 } }, { note: 'Bearer abcdefgh12345' }, { list: ['sk-abcdefghijklmnop1234'] }]) expect(checkPluginConfig(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'credential' });
    expect(checkPluginConfig({ maxTokens: 100 })).toEqual({ ok: true, config: { maxTokens: 100 } });
    // Security review L2: prototype keys.
    expect(checkPluginConfig(JSON.parse('{"a":{"__proto__":{"x":1}}}'))).toEqual({ ok: false, reason: 'shape' });
    expect(checkPluginConfig([1])).toEqual({ ok: false, reason: 'shape' });
    expect(checkPluginConfig({ big: 'x'.repeat(17 * 1024) })).toEqual({ ok: false, reason: 'too-large' });
    // A synthetic phone-number-shaped value is sensitive.
    expect(checkPluginConfig({ forceValues: ['手机:13812345678'] })).toEqual({ ok: false, reason: 'sensitive' });
  });

  it('进入组合的行（失败即不进入）：参考准备中归属该包的行，不是基础行、MCP 行或数据行，内核判定可接受，按行 id 排序，有总量上限', () => {
    const plugins = [{ root: { name: 'dsh-medical-anonymizer', version: '0.11.9' }, referenceRows: { v: { personal: [row('medical-anonymizer'), row('dep-row', 'other-dep'), row('mcp-row'), row('acp')] } }, mcpServers: { v: [{ rowId: 'mcp-row', bundle: 'dsh-medical-anonymizer', serverName: 's', transport: 'stdio' as const }] } }];
    const out = pluginConfigsFor([rec('medical-anonymizer'), rec('dep-row'), rec('mcp-row'), rec('acp'), rec('other-row'), rec('x', 'not-installed')], plugins, 'v', 'personal', new Set(['acp']), all);
    expect(out).toEqual([{ rowId: 'medical-anonymizer', config: { model: 'm1' } }]);
    // Security review M4: no reference rows for this kernel version and policy → nothing enters.
    expect(pluginConfigsFor([rec('medical-anonymizer')], plugins, 'other-version', 'personal', new Set(), all)).toEqual([]);
    expect(pluginConfigsFor([rec('r1', 'p')], [{ root: { name: 'p', version: '1.0.0' } }], 'v', 'personal', new Set(), all)).toEqual([]);
    // Kernel review H1: a config the kernel would restrict (the adapter's `admissible`) never enters.
    expect(pluginConfigsFor([rec('medical-anonymizer')], plugins, 'v', 'personal', new Set(), () => false)).toEqual([]);
    const many = { root: { name: 'p', version: '1.0.0' }, referenceRows: { v: { personal: Array.from({ length: 5 }, (_, i) => row(`r${i}`, 'p')) } } };
    expect(pluginConfigsFor(Array.from({ length: 5 }, (_, i) => rec(`r${i}`, 'p', { blob: 'x'.repeat(10 * 1024) })), [many], 'v', 'personal', new Set(), all)).toHaveLength(3);
  });
});

/** A kernel facet as the DSH adapter gives it (record `{ rows: [{ id, name, config }] }`); the real one is tested in kernel-dsh. */
const FACET: PluginSettingsFacet = {
  recordPath: '/__guling/plugin-config',
  parseRecord: (body) => ((body as { rows?: { id: string; name: string; config: unknown }[] }).rows ?? []).filter((r) => !r.name.startsWith('@deepseek-ai/')).map((r) => ({ rowId: r.id, packageName: r.name, config: r.config })),
  admissible: (c) => !JSON.stringify(c).includes('"id"'),
};

function rig(record: unknown, o: { touchFails?: boolean; auditFails?: boolean; before?: Record<string, unknown> } = {}) {
  const http: PluginAppHttpRequest[] = [];
  const audits: AuditEvent[] = [];
  const stored: (PluginSettingsRecord & { tenantId: string; memberId: string })[] = [];
  const touched: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const deps: PluginAppDeps = {
    session: async () => ({ id: 's1', status: 'active', tenantId: 't1', memberId: 'm1', instanceId: 'pi-1' }),
    instanceClass: () => 'personal',
    hostOf: async () => 'host-1',
    currentArchives: async () => [{ sha256: SHA, name: 'dsh-medical-anonymizer' }],
    catalog: async () => [{ sha256: SHA, packageName: 'dsh-medical-anonymizer', version: '0.11.9', title: '医疗数据匿名化', hints: ['executable', 'dsh-client'], state: 'published', blocked: false, installSuspended: false }],
    archive: async () => Buffer.from('archive'),
    visible: async () => true,
    appHttp: async (_h, _i, r) => {
      http.push(r);
      if (r.path === '/__guling/plugin-config') return { status: 200, headers: [], bodyBase64: Buffer.from(JSON.stringify(record)).toString('base64') };
      return { status: 200, headers: [['content-type', 'application/json']], bodyBase64: Buffer.from('{}').toString('base64') };
    },
    audit: { record: (e) => (o.auditFails ? Promise.reject(new Error('down')) : void audits.push(e)) },
    pluginSettingsOf: () => FACET,
    settings: {
      list: async () => (o.before === undefined ? [] : [{ packageName: 'dsh-medical-anonymizer', rowId: 'medical-anonymizer', packageVersion: '0.11.9', config: o.before }]),
      put: async (tenantId, memberId, r) => {
        stored.push({ tenantId, memberId, ...r });
        return true;
      },
      touchApp: async (_t, instanceId) => {
        if (o.touchFails) throw new Error('db down');
        touched.push(instanceId);
      },
    },
    log: (e) => void logs.push(e),
  };
  return { svc: new PluginAppService(deps), http, stored, touched, logs, audits };
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const post = (svc: PluginAppService, path: string, method = 'POST') => svc.fetch(P, 's1', 'dsh-medical-anonymizer', { method, path, headers: { 'content-type': 'application/json' }, bodyBase64: Buffer.from('{}').toString('base64') });

describe('REQ-PLG-001 插件请求后读取实例记录的设置并按成员保存', () => {
  it('POST 之后读取 /__guling/plugin-config，按（成员、插件包、行）保存，版本取当前代；GET 不读取', async () => {
    const r = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { baseURL: '', model: 'm1', maxRounds: 4 } }, { id: 'x', name: 'not-in-instance', config: {} }] });
    await post(r.svc, '/medical-anonymizer/config', 'GET').catch(() => undefined);
    await settle();
    expect(r.http.filter((x) => x.path === '/__guling/plugin-config')).toHaveLength(0);
    await post(r.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect(r.http.filter((x) => x.path === '/__guling/plugin-config')).toEqual([{ method: 'GET', path: '/__guling/plugin-config', headers: { accept: 'application/json' }, bodyBase64: '' }]);
    expect(r.stored).toEqual([{ tenantId: 't1', memberId: 'm1', packageName: 'dsh-medical-anonymizer', rowId: 'medical-anonymizer', packageVersion: '0.11.9', config: { baseURL: '', model: 'm1', maxRounds: 4 } }]);
    // Security review M1: each stored change is audited with the changed key names only.
    expect(r.audits).toEqual([{ type: 'plugin-settings.saved', tenantId: 't1', actor: 'm1', target: 'pi-1', after: { sessionId: 's1', instanceId: 'pi-1', package: 'dsh-medical-anonymizer', version: '0.11.9', rowId: 'medical-anonymizer', keys: ['baseURL', 'maxRounds', 'model'] } }]);
  });

  it('未变化的行不重写也不审计；审计失败则不保存；内核不接受的配置不保存', async () => {
    const same = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { model: 'm1' } }] }, { before: { model: 'm1' } });
    await post(same.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect([same.stored, same.audits]).toEqual([[], []]);
    // 2026-11-30 (test server): jsonb reorders object keys; a nested object differing only in key order is unchanged.
    const reordered = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { model: 'm1', identifierPolicy: { phone: 'mask', idCard: 'drop' } } }] }, { before: { identifierPolicy: { idCard: 'drop', phone: 'mask' }, model: 'm1' } });
    await post(reordered.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect([reordered.stored, reordered.audits]).toEqual([[], []]);
    const down = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { model: 'm2' } }] }, { auditFails: true });
    await post(down.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect(down.stored).toEqual([]);
    expect(down.logs.map((l) => l.event)).toContain('plugin-settings.sync-failed');
    const nested = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { rules: [{ id: 'x' }] } }] });
    await post(nested.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect(nested.stored).toEqual([]);
    expect(nested.logs.find((l) => l.event === 'plugin-settings.refused')).toMatchObject({ reason: 'inadmissible' });
  });

  it('NFR-SEC-008 记录中带密钥或敏感数据的行不保存（只记日志，不含值）', async () => {
    const r = rig({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { apiKey: 'sk-synthetic' } }] });
    await post(r.svc, '/medical-anonymizer/saveDefaults');
    await settle();
    expect(r.stored).toEqual([]);
    const refused = r.logs.find((l) => l.event === 'plugin-settings.refused');
    expect(refused).toMatchObject({ reason: 'credential' });
    expect(JSON.stringify(r.logs)).not.toContain('sk-synthetic');
  });

  it('插件请求记录实例的插件界面活动（模型回合窗口）：只计非 GET 请求，每 15 秒最多一次；写入失败不影响请求', async () => {
    const r = rig({ rows: [] });
    await post(r.svc, '/medical-anonymizer/poll', 'GET');
    expect(r.touched).toEqual([]);
    await post(r.svc, '/medical-anonymizer/start');
    await post(r.svc, '/medical-anonymizer/status');
    expect(r.touched).toEqual(['pi-1']);
    const f = rig({ rows: [] }, { touchFails: true });
    await expect(post(f.svc, '/medical-anonymizer/start')).resolves.toMatchObject({ status: 200 });
    expect(f.logs.map((l) => l.event)).toContain('plugin-app.touch-failed');
  });
});

describe('REQ-PLG-001 保存的插件设置进入组合杂凑（变化后实例在空闲时以新组合重启）', () => {
  it('为空时杂凑不变；不同的设置得到不同的杂凑；顺序无关', async () => {
    const { compositionHash } = await import('../src/personal-instances.ts');
    const { KernelProfile } = await import('@guling/kernel-port');
    const base = { kernelVersion: '0.2.2-rc.1', profile: KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'm' }], defaultModel: 'm' } }), capabilityPolicy: 'personal' as const, plugins: [], domainOnly: false, executableContent: true };
    expect(compositionHash({ ...base, pluginConfigs: [] })).toEqual(compositionHash(base));
    const a = compositionHash({ ...base, pluginConfigs: [{ rowId: 'r1', config: { model: 'm1' } }, { rowId: 'r2', config: {} }] });
    expect(a).not.toEqual(compositionHash(base));
    expect(compositionHash({ ...base, pluginConfigs: [{ rowId: 'r2', config: {} }, { rowId: 'r1', config: { model: 'm1' } }] })).toEqual(a);
    expect(compositionHash({ ...base, pluginConfigs: [{ rowId: 'r1', config: { model: 'm2' } }, { rowId: 'r2', config: {} }] })).not.toEqual(a);
  });
});
