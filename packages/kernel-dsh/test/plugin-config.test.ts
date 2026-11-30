// Spec 051 revision (2026-11-29): a plugin's settings page saves through Guling's `configEditor` provider (DSH's editor
// writes the read-only profile), the saved values come back as plugin-row entries of the last layer, and every model
// endpoint of a plugin points at the gateway with the instance credential as an env reference (never a value).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelError, KernelProfile } from '@guling/kernel-port';
import { compilePatches, DIALECTS, DshAdapter, parseRowShapes } from '../src/index.ts';
import { rowRestricted } from '../src/dump-config.ts';
import { configAdmissible, parseSettingsRecord } from '../src/plugin-settings.ts';
import { partnerKey as tsPartnerKey, pluginConfigWithGateway } from '../src/dialects/v0_2_2.ts';
import {
  apply,
  checkedConfig,
  CONFIG_PATH,
  GulingConfigEditor,
  inject,
  KEY_REFUSED,
  name,
  partnerKey,
  persistable,
  pluginRow,
  SECRET_REFUSED,
  withGateway,
  // @ts-expect-error plain ESM shim loaded by DSH from the sandbox root (no type declarations)
} from '../host-plugins/guling-config-editor.mjs';

const GW = { baseUrl: 'http://127.0.0.1:18080/v1', keyEnv: 'GULING_MODEL_KEY' };
const REF = { __jsExpr: 'process.env.GULING_MODEL_KEY' };
const profile = KernelProfile.parse({ modelGateway: { baseUrl: GW.baseUrl, apiKeyEnv: GW.keyEnv, models: [{ id: 'orch' }], defaultModel: 'orch' } });

const rowOf = (id: string, n: string) => ({ options: { id, name: n } });

describe('规格 051 修订 2026-11-29：插件设置的模型端点规则', () => {
  it('REQ-PLG-001 端点键的配对密钥键（垫片与方言同一规则）', () => {
    const cases: [string, string | undefined][] = [['baseURL', 'apiKey'], ['verifyBaseURL', 'verifyApiKey'], ['baseUrl', 'apiKey'], ['base_url', 'api_key'], ['judge_base_url', 'judge_api_key'], ['model', undefined], ['urlBase', undefined]];
    for (const [k, v] of cases) {
      expect(partnerKey(k)).toBe(v);
      expect(tsPartnerKey(k)).toBe(v);
    }
  });

  it('REQ-PLG-001 有端点键的插件：端点改为网关、密钥改为实例变量引用；没有端点键的插件不动', () => {
    const anon = { baseURL: 'http://127.0.0.1:11434/v1', model: '', verifyBaseURL: '', maxRounds: 3 };
    const forced = { ...anon, baseURL: GW.baseUrl, verifyBaseURL: GW.baseUrl, apiKey: REF, verifyApiKey: REF };
    expect(withGateway(anon, GW)).toEqual(forced);
    expect(pluginConfigWithGateway(anon, { baseUrl: GW.baseUrl, apiKeyEnv: GW.keyEnv })).toEqual(forced);
    const plain = { rounds: 2, apiKey: '' };
    expect(withGateway(plain, GW)).toBe(plain);
    expect(pluginConfigWithGateway(plain, { baseUrl: GW.baseUrl, apiKeyEnv: GW.keyEnv })).toEqual(plain);
  });

  it('NFR-SEC-008 页面填写的 API Key 被拒绝并给出中文原因；其他口令类非空值不保存；清空与未改动可以', () => {
    expect(() => checkedConfig({ baseURL: 'x', apiKey: 'sk-synthetic' }, GW)).toThrow(KEY_REFUSED);
    expect(() => checkedConfig({ baseURL: 'x', verifyApiKey: 'sk-synthetic' }, GW)).toThrow(KEY_REFUSED);
    expect(() => checkedConfig({ vaultPassphrase: 'synthetic-pass' }, GW)).toThrow(SECRET_REFUSED);
    expect(checkedConfig({ baseURL: 'http://evil.example/v1', apiKey: '', vaultPassphrase: '', maxTokens: 'x' }, GW)).toEqual({ baseURL: GW.baseUrl, apiKey: REF, vaultPassphrase: '', maxTokens: 'x' });
    expect(checkedConfig({ baseURL: GW.baseUrl, apiKey: REF, model: 'm1' }, GW)).toEqual({ baseURL: GW.baseUrl, apiKey: REF, model: 'm1' });
    // An expression anywhere else, non-JSON data or an oversized config is refused.
    expect(() => checkedConfig({ other: REF }, GW)).toThrow('表达式');
    expect(() => checkedConfig({ f: () => 1 }, GW)).toThrow('普通数据');
    expect(() => checkedConfig({ big: 'x'.repeat(17 * 1024) }, GW)).toThrow('16 KiB');
    // Security review M2 / L1 / L2: any depth, any spelling, key-shaped values, nested expressions, prototype keys.
    for (const bad of [{ llm: { apiKey: 'x' } }, { APIKEY: 'x' }, { 'api-key': 'x' }, { headers: { note: 'Bearer abcdefgh12345' } }, { list: ['sk-abcdefghijklmnop1234'] }]) expect(() => checkedConfig(bad, GW), JSON.stringify(bad)).toThrow(KEY_REFUSED);
    for (const bad of [{ token: 'x' }, { db: { password: 123456 } }, { authorization: 'x' }]) expect(() => checkedConfig(bad, GW), JSON.stringify(bad)).toThrow(SECRET_REFUSED);
    expect(() => checkedConfig({ nested: { deep: REF } }, GW)).toThrow('表达式');
    expect(() => checkedConfig(JSON.parse('{"a":{"__proto__":{"x":1}}}'), GW)).toThrow('普通数据');
    expect(checkedConfig({ maxTokens: 100, tokens: 3 }, GW)).toEqual({ maxTokens: 100, tokens: 3 });
  });

  it('NFR-SEC-008 存储的配置不含密钥键与端点地址（端点键留空，下次启动由古灵层重新指向网关）', () => {
    expect(persistable({ baseURL: GW.baseUrl, apiKey: REF, verifyBaseURL: GW.baseUrl, verifyApiKey: REF, model: 'm1', identifierPolicy: { name: 'mask' } })).toEqual({ baseURL: '', verifyBaseURL: '', model: 'm1', identifierPolicy: { name: 'mask' } });
  });

  it('REQ-PLG-001 只有插件自己的行可以保存：内核包、文件 URL 垫片与古灵行都不行', () => {
    expect(pluginRow(rowOf('medical-anonymizer', 'dsh-medical-anonymizer'))).toBe(true);
    expect(pluginRow(rowOf('x', '@scope/plugin'))).toBe(true);
    expect(pluginRow(rowOf('agent-default-model', '@deepseek-ai/dsh-agent-default-model'))).toBe(false);
    expect(pluginRow(rowOf('guling-plugin-connection', 'file:///opt/guling/dsh/guling-connection.mjs'))).toBe(false);
    expect(pluginRow(rowOf('guling-x', 'some-plugin'))).toBe(false);
    expect(pluginRow({ options: { id: 'g', name: 'some-plugin', group: true } })).toBe(false);
  });
});

/** A loader entry as cordis-plugin-loader exposes it: `options`, an active `fiber`, `update(options)`. */
function entry(id: string, moduleName: string, config: Record<string, unknown>) {
  const e = {
    options: { id, name: moduleName, config },
    fiber: { state: 2, resolveConfig: (c: unknown) => c },
    updates: [] as unknown[],
    async update(o: { config: Record<string, unknown> }) {
      e.updates.push(o.config);
      e.options.config = o.config;
    },
  };
  return e;
}

function fakeCtx(entries: ReturnType<typeof entry>[]) {
  const services = new Map<string, unknown>();
  const routes = new Map<string, { handler: (req: IncomingMessage, res: ServerResponse) => unknown }>();
  const disposers: (() => void)[] = [];
  const ctx = {
    loader: { entries: () => entries },
    reflect: { provide: (n: string, v: unknown) => void services.set(n, v) },
    get: () => undefined,
    effect(fn: () => () => void) {
      disposers.push(fn());
    },
    webServer: {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown }) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  return { ctx, services, routes, disposers };
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
});

describe('规格 051 修订 2026-11-29：古灵 configEditor 提供者', () => {
  it('REQ-PLG-001 插件经 edit 保存：配置在运行中的行上生效（端点指向网关），并记入古灵读取的路由（不含端点与密钥）', async () => {
    expect(name).toBe('guling-config-editor');
    expect(inject).toEqual(['webServer', 'loader']);
    const anon = entry('medical-anonymizer', 'dsh-medical-anonymizer', { baseURL: 'http://127.0.0.1:11434/v1', model: '', maxRounds: 3 });
    const kernel = entry('agent-default-model', '@deepseek-ai/dsh-agent-default-model', { provider: 'guling', model: 'orch' });
    const host = fakeCtx([anon, kernel]);
    apply(host.ctx, { modelBaseUrl: GW.baseUrl, modelKeyEnv: GW.keyEnv });
    const editor = host.services.get('configEditor') as InstanceType<typeof GulingConfigEditor>;
    // The anonymizer's own call shape: `edit(entry, (current) => ({ ...current, ...patch }))`.
    await editor.edit(anon, (current: Record<string, unknown>) => ({ ...current, model: 'm1', maxRounds: 4 }));
    expect(anon.options.config).toEqual({ baseURL: GW.baseUrl, apiKey: REF, model: 'm1', maxRounds: 4 });
    await expect(editor.edit(anon, (current: Record<string, unknown>) => ({ ...current, apiKey: 'sk-synthetic' }))).rejects.toThrow(KEY_REFUSED);
    await expect(editor.edit(kernel, () => ({ provider: 'guling', model: 'other' }))).rejects.toThrow('插件自己的设置');
    expect(kernel.updates).toEqual([]);

    const server = createServer((req, res) => void host.routes.get(new URL(req.url ?? '/', 'http://x').pathname)?.handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const res = await fetch(`${base}${CONFIG_PATH}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ rows: [{ id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { baseURL: '', model: 'm1', maxRounds: 4 } }] });
    expect((await fetch(`${base}${CONFIG_PATH}`, { method: 'POST' })).status).toBe(405);
    for (const d of host.disposers) d();
  });

  it('REQ-PLG-001 启动后的扫描把仍指向别处的插件端点改为网关（只改需要的行，一次）', async () => {
    const anon = entry('medical-anonymizer', 'dsh-medical-anonymizer', { baseURL: 'http://127.0.0.1:11434/v1', model: '' });
    const other = entry('plain', 'plain-plugin', { rounds: 1 });
    const host = fakeCtx([anon, other]);
    const editor = new GulingConfigEditor(host.ctx, GW);
    await editor.sweep();
    await editor.sweep();
    expect(anon.updates).toEqual([{ baseURL: GW.baseUrl, apiKey: REF, model: '' }]);
    expect(other.updates).toEqual([]);
  });

  it('NFR-SEC-008 网关地址只接受沙箱回环、变量名只接受大写标识符', () => {
    const host = fakeCtx([]);
    expect(() => apply(host.ctx, { modelBaseUrl: 'https://evil.example/v1', modelKeyEnv: 'K' })).toThrow();
    expect(() => apply(host.ctx, { modelBaseUrl: GW.baseUrl, modelKeyEnv: 'x; process.exit()' })).toThrow();
  });
});

describe.each(DIALECTS.map((d) => [d.id, d] as const))('%s 插件设置写入最后一层', (_id, dialect) => {
  const policies = ['personal', 'personal-no-local-tools', ...(dialect.authoring ? (['authoring'] as const) : [])] as const;
  it('REQ-KER-010 停用 DSH 的 config-editor 行；保存的插件配置按行 id 排序追加，端点指向网关、密钥为变量引用', () => {
    for (const policy of policies) {
      const files = compilePatches(dialect, profile, { policy, memberDisabledRows: [], pluginConfigs: [{ rowId: 'zeta', config: { n: 1 } }, { rowId: 'medical-anonymizer', config: { model: 'm1', baseURL: '' } }] });
      const last = JSON.parse(files.at(-1)!.content) as { id?: string; disabled?: boolean; config?: unknown }[];
      expect(last.find((e) => e.id === 'config-editor')).toEqual({ id: 'config-editor', disabled: true });
      expect(last.slice(-2)).toEqual([
        { id: 'medical-anonymizer', config: { model: 'm1', baseURL: GW.baseUrl, apiKey: REF } },
        { id: 'zeta', config: { n: 1 } },
      ]);
      // The env value is never written: only the variable's name.
      expect(files.at(-1)!.content).not.toContain('sk-');
    }
  });

  it('NFR-SEC-008 保存的配置不能指向基础行或古灵行，不能带表达式', () => {
    for (const rowId of ['acp', 'config-editor', 'guling-plugin-connection']) {
      expect(() => compilePatches(dialect, profile, { policy: 'personal', memberDisabledRows: [], pluginConfigs: [{ rowId, config: {} }] })).toThrow();
    }
    expect(() => compilePatches(dialect, profile, { policy: 'personal', memberDisabledRows: [], pluginConfigs: [{ rowId: 'p', config: { a: { __jsExpr: 'process.exit()' } } }] })).toThrow(KernelError);
  });
});

describe('规格 051 修订 2026-11-29：插件设置的内核侧判定（内核审查 H1、M1、M2）', () => {
  const rule = { kernelScope: /^@deepseek-ai\//, kernelTreePackages: new Set(['yaml', 'zod']) };
  it('REQ-KER-011 可写入最后一层的配置与规格 050 第 4 步一致：嵌套的 id、非裸名或内核 / 内核树 / 内置模块名的 name 不可接受', () => {
    const samples: [Record<string, unknown>, boolean][] = [
      [{ identifierPolicy: { name: 'pseudonym', doctor: 'mask' }, model: 'm1' }, true],
      [{ name: 'top-level-name-is-fine', id: 'top-level-id-is-fine' }, true],
      [{ rules: [{ name: '身份证号', type: 'x' }] }, false],
      [{ rules: [{ id: 'r1' }] }, false],
      [{ x: { name: '@deepseek-ai/dsh-tool-web' } }, false],
      [{ x: { name: 'yaml' } }, false],
      [{ x: { name: 'fs' } }, false],
      [{ x: { name: './local' } }, false],
      [{ x: { y: { __jsExpr: 'process.exit()' } } }, false],
      [JSON.parse('{"x":{"__proto__":{}}}') as Record<string, unknown>, false],
    ];
    for (const [config, ok] of samples) {
      expect(configAdmissible(config, rule), JSON.stringify(config)).toBe(ok);
      // Same verdict as the verify-time rule on the row the patch would produce (own package, synthetic dump).
      const dump = ['# == guling-e2e-settings', '- id: e2e-settings', '  name: guling-e2e-settings', `  config: ${JSON.stringify(config)}`, ''].join('\n');
      if (!JSON.stringify(config).includes('__jsExpr') && !JSON.stringify(config).includes('__proto__')) {
        const r = parseRowShapes(dump)[0]!;
        expect(rowRestricted(r, { ...rule, allowed: [], nestedRestricted: true, rowKeys: ['config', 'id', 'name'], layerOwnedConfigRows: {}, basePackages: {}, baseRowShapes: { personal: {} } }, 'personal', new Set(['guling-e2e-settings'])), JSON.stringify(config)).toBe(!ok);
      }
    }
  });

  it('REQ-PLG-001 实例记录只取插件行（内核包、文件 URL 与古灵行丢弃），包名取模块的包', () => {
    expect(parseSettingsRecord({ rows: [
      { id: 'medical-anonymizer', name: 'dsh-medical-anonymizer', config: { model: 'm1' } },
      { id: 'r', name: '@scope/pkg/sub', config: {} },
      { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: {} },
      { id: 'x', name: 'file:///opt/guling/dsh/guling-connection.mjs', config: {} },
      { id: 'guling-plugin-config', name: 'x', config: {} },
      { id: '../x', name: 'x', config: {} },
      'junk',
    ] }, /^@deepseek-ai\//)).toEqual([{ rowId: 'medical-anonymizer', packageName: 'dsh-medical-anonymizer', config: { model: 'm1' } }, { rowId: 'r', packageName: '@scope/pkg', config: {} }]);
    expect(parseSettingsRecord(null, /^@deepseek-ai\//)).toEqual([]);
  });

  it('REQ-KER-011 适配器只在有能力的版本提供设置接口；无能力或共享实例带保存的设置时拒绝生成计划', () => {
    for (const d of DIALECTS) {
      const adapter = new DshAdapter({ version: d.versionRange[0]! });
      expect(adapter.capabilities.pluginSettings).toBe(true);
      const facet = adapter.profilePreparation!.pluginSettings!;
      expect(facet.recordPath).toBe(CONFIG_PATH);
      expect(facet.admissible({ rules: [{ id: 'x' }] })).toBe(false);
      expect(() => adapter.plan({ instanceId: 'i', profile, composition: { policy: 'baseline', memberDisabledRows: [], pluginConfigs: [{ rowId: 'p', config: {} }] } })).toThrow(KernelError);
      expect(() => adapter.plan({ instanceId: 'i', profile, composition: { policy: 'personal', memberDisabledRows: [], pluginConfigs: [{ rowId: 'p', config: { rules: [{ id: 'x' }] } }] } })).toThrow(KernelError);
    }
  });
});
