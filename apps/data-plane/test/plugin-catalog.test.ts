// Spec 038 AC4 / AC6 / AC11: the data plane's plugin catalog — intake by the plugin rules, scoped visibility, the
// trial allowlist union, and eviction.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialService, ToolBusService, type AuditEvent, type ListedTool, type ToolDescriptor } from '@guling/core';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { ASK_USER } from '../src/catalog.ts';
import { PluginCatalog, type PluginAssignment } from '../src/plugin-catalog.ts';

const T = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const SPACE = '33333333-3333-4333-8333-333333333333';
const OTHER_SPACE = '77777777-7777-4777-8777-777777777777';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION = '44444444-4444-4444-8444-444444444444';
const PLUGIN = '55555555-5555-4555-8555-555555555555';
const DRAFT = '66666666-6666-4666-8666-666666666666';
const HASH = 'a'.repeat(64);

const keys = generateKeyPairSync('ed25519');
const signer = Ed25519TokenSigner.fromPem('data-plane', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());

const tool = (name: string, meta: Record<string, unknown> = { kind: 'read', level: 'L0' }): ListedTool => ({ name, title: name, description: '合成工具', inputSchema: { type: 'object', properties: {} }, _meta: { guling: meta } });

const trialAssignment = (over: Partial<PluginAssignment> = {}): PluginAssignment => ({
  runnerId: 'plugin-runner-t1',
  tenantId: T,
  spaceId: SPACE,
  class: 'trial',
  pluginId: PLUGIN,
  pluginName: 'p-bmi',
  draftId: DRAFT,
  versionId: null,
  bundleHash: HASH,
  manifestHash: null,
  runnerInstance: '42',
  status: 'ready',
  ...over,
});

function catalogWith(assignments: PluginAssignment[], tools: ListedTool[], opts: { evictWaitMs?: number } = {}) {
  const logs: Record<string, unknown>[] = [];
  const tokens: Record<string, unknown>[] = [];
  const catalog = new PluginCatalog({ manifestHash: testSuite().hash,
    source: async () => assignments,
    runnerUrl: (id) => `http://${id}:8080/mcp`,
    signer,
    rpc: async (_url, token, method) => {
      tokens.push(signer.verify(token, { aud: PLUGIN, sub: 'data-plane' }) as never);
      return method === 'tools/list' ? { tools } : {};
    },
    log: (e) => void logs.push(e),
    ...opts,
  });
  return { catalog, logs, tokens };
}

const binding = { pluginId: PLUGIN, draftId: DRAFT, name: 'p-bmi', bundleHash: HASH, runnerId: 'plugin-runner-t1' };

describe('plugin catalog (spec 038 design 5)', () => {
  it('REQ-DP-003 插件目录按规则收录', async () => {
    const { catalog, tokens, logs } = catalogWith([trialAssignment()], [tool('bmi_category'), tool('writer', { kind: 'write', level: 'L1' }), tool('secret', { kind: 'read', level: 'L3' })]);
    const r = await catalog.refreshRunner('plugin-runner-t1');
    // A manifest with a rule violation is not collected; problems name codes only.
    expect(r?.collected).toBe(false);
    expect(r?.problems.map((p) => p.code).toSorted()).toEqual(['level-too-high', 'tool-not-read-only']);
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [binding] })).toEqual([]);
    // Catalog tokens: aud = plugin uuid, bound to runner, bundle and tenant.
    expect(tokens[0]).toMatchObject({ aud: PLUGIN, typ: 'catalog', runner: 'plugin-runner-t1', bundle: HASH, tenantId: T });
    expect(logs.some((l) => l.event === 'catalog.tool-skipped')).toBe(true);
    const ok = catalogWith([trialAssignment()], [tool('bmi_category')]);
    const good = await ok.catalog.refreshRunner('plugin-runner-t1');
    expect(good).toMatchObject({ collected: true, problems: [] });
    expect(good!.manifest[0]).toMatchObject({ name: 'bmi_category', busName: 'p-bmi_bmi_category', kind: 'read', level: 'L0' });
  });

  it('REQ-FAC-004 清单杂凑不一致不收录', async () => {
    const { catalog, logs } = catalogWith([trialAssignment({ class: 'production', draftId: null, versionId: 'v1', manifestHash: 'f'.repeat(64) })], [tool('bmi_category')]);
    await catalog.refresh();
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: null })).toEqual([]);
    expect(logs.some((l) => l.event === 'plugin.manifest-mismatch' && l.level === 'alert')).toBe(true);
  });

  it('REQ-FAC-002 草稿工具只在绑定它的试跑会话中可见', async () => {
    const { catalog } = catalogWith([trialAssignment()], [tool('bmi_category')]);
    await catalog.refresh();
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [binding] }).map((t) => t.name)).toEqual(['p-bmi_bmi_category']);
    // Not in ordinary sessions, not with another hash or runner, not in another space or tenant.
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: null })).toEqual([]);
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [{ ...binding, bundleHash: 'b'.repeat(64) }] })).toEqual([]);
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [{ ...binding, runnerId: 'plugin-runner-t2' }] })).toEqual([]);
    expect(catalog.entries({ tenantId: T, spaceId: OTHER_SPACE, pluginDrafts: [binding] })).toEqual([]);
    expect(catalog.entries({ tenantId: T2, spaceId: SPACE, pluginDrafts: [binding] })).toEqual([]);
  });

  it('REQ-DP-003 已发布插件只在所属空间可见且须写入白名单', async () => {
    const { catalog } = catalogWith([trialAssignment({ class: 'production', draftId: null, versionId: 'v1', manifestHash: null })], [tool('bmi_category')]);
    // Expected manifest hash = the one the tools produce (approved).
    const r = await catalogWith([trialAssignment({ class: 'production', draftId: null, versionId: 'v1' })], [tool('bmi_category')]).catalog.refreshRunner('plugin-runner-t1');
    const { catalog: prod } = catalogWith([trialAssignment({ class: 'production', draftId: null, versionId: 'v1', manifestHash: r!.manifestHash })], [tool('bmi_category')]);
    await prod.refresh();
    expect(prod.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: null }).map((t) => t.name)).toEqual(['p-bmi_bmi_category']);
    expect(prod.entries({ tenantId: T, spaceId: OTHER_SPACE, pluginDrafts: null })).toEqual([]);
    void catalog;
    // Through the bus: invisible until the role allowlist names it.
    const bus = (allowlist: string[]) => busWith(prod, { toolAllowlist: { doctor: allowlist } }, null);
    expect((await bus([]).visible()).map((t) => t.name)).toEqual(['ask_user']);
    expect((await bus(['p-bmi_bmi_category']).visible()).map((t) => t.name).toSorted()).toEqual(['ask_user', 'p-bmi_bmi_category']);
  });

  it('NFR-SEC-001 试跑会话的白名单只增加绑定的草稿工具', async () => {
    const { catalog } = catalogWith([trialAssignment()], [tool('bmi_category')]);
    await catalog.refresh();
    // The trial session sees the bound draft tool without any allowlist entry, and nothing else is widened.
    const s = busWith(catalog, { toolAllowlist: { doctor: [] } }, [binding]);
    expect((await s.visible()).map((t) => t.name).toSorted()).toEqual(['ask_user', 'p-bmi_bmi_category']);
    expect((await s.call('synth_lab_results')).isError).toBe(true);
    // An ordinary session of the same member does not see the draft tool even with the allowlist naming it.
    const n = busWith(catalog, { toolAllowlist: { doctor: ['p-bmi_bmi_category'] } }, null, false);
    expect((await n.visible()).map((t) => t.name)).toEqual(['ask_user']);
  });

  it('NFR-SEC-001 移出后拒绝新调用并在进行中调用结束后确认', async () => {
    const { catalog } = catalogWith([trialAssignment()], [tool('bmi_category')], { evictWaitMs: 2_000 });
    await catalog.refresh();
    const call = catalog.begin('plugin-runner-t1')!;
    expect(call).toBeDefined();
    let confirmed = false;
    const evicting = catalog.evict('plugin-runner-t1').then((r) => ((confirmed = true), r));
    await new Promise((r) => setTimeout(r, 100));
    // Evicting: no new call starts, the entry is gone, the confirmation waits for the in-flight call.
    expect(catalog.begin('plugin-runner-t1')).toBeUndefined();
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [binding] })).toEqual([]);
    expect(confirmed).toBe(false);
    catalog.end('plugin-runner-t1', call);
    expect(await evicting).toEqual({ evicted: true, aborted: 0 });
    // A refresh does not bring it back while the assignment still shows the same instance.
    await catalog.refresh();
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [binding] })).toEqual([]);
  });

  it('NFR-SEC-001 调用后监督异常持久标记，刷新不解除拦截，直到实例改变', async () => {
    const marked: string[] = [];
    const assignments = [trialAssignment()];
    const catalog = new PluginCatalog({ manifestHash: testSuite().hash, source: async () => assignments, runnerUrl: (id) => `http://${id}:8080/mcp`, signer, rpc: async (_u, _t, m) => (m === 'tools/list' ? { tools: [tool('bmi_category')] } : {}), markAnomalous: async (id, inst) => void marked.push(`${id}@${inst}`) });
    await catalog.refresh();
    await catalog.anomaly('plugin-runner-t1');
    expect(marked).toEqual(['plugin-runner-t1@42']);
    // The server's refresh (or the periodic one) does not bring it back on the same instance.
    expect(await catalog.refreshRunner('plugin-runner-t1')).toBeUndefined();
    await catalog.refresh();
    expect(catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [binding] })).toEqual([]);
    // After a supervisor-confirmed recycle the assignment shows another instance.
    assignments[0] = trialAssignment({ runnerInstance: '43' });
    expect((await catalog.refreshRunner('plugin-runner-t1'))?.collected).toBe(true);
  });

  it('NFR-SEC-001 移出等待超时即中止进行中的调用', async () => {
    const { catalog } = catalogWith([trialAssignment()], [tool('bmi_category')], { evictWaitMs: 50 });
    await catalog.refresh();
    const call = catalog.begin('plugin-runner-t1')!;
    expect(await catalog.evict('plugin-runner-t1')).toEqual({ evicted: true, aborted: 1 });
    expect(call.signal.aborted).toBe(true);
  });
});

function busWith(catalog: PluginCatalog, config: Record<string, unknown>, pluginDrafts: (typeof binding)[] | null, trial = pluginDrafts !== null) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const audits: AuditEvent[] = [];
  const base: ToolDescriptor[] = [ASK_USER, { name: 'synth_lab_results', connector: 'synth', tool: 'lab_results', title: '检验结果', kind: 'read', level: 'L2' }];
  const bus = new ToolBusService({
    contexts: {
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: 'g1', parentSessionId: null },
        purpose: 'clinical',
        spaceRoles: ['developer', 'doctor'],
        config: { defaultScope: 'own', ...config },
        regularMember: true,
        presetKind: null,
        presetTools: null,
        instanceTrial: trial,
        presetAuthor: true,
        pluginDrafts,
      }),
    },
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: () => Promise.reject(new Error('unused')) },
    catalog: { list: () => base, get: (n) => base.find((t) => t.name === n) },
    connectors: { call: async () => ({ text: '' }) },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: { insert: async () => undefined, get: async () => undefined, transition: async () => false },
    audit: { record: (e) => void audits.push(e) },
    plugins: catalog,
  });
  const credential = credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: 'g1', parentSessionId: null });
  return {
    visible: async () => bus.visibleTools('g1', await credential),
    call: async (name: string) => bus.call('g1', await credential, name, {}),
  };
}
