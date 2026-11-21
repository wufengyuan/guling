// Spec 038 AC9 / AC11: the plugin invoker — argument check, per-runner concurrency, timeout and byte limit, the
// supervisor verify after every call, and the result check (identifier rules and the token).
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AuditEvent, ConnectorClaims, ListedTool, SupervisorClient, ToolDescriptor, Verdict } from '@guling/core';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import { PluginCatalog, type PluginAssignment } from '../src/plugin-catalog.ts';
import { PLUGIN_TEXT, PluginInvoker, routingInvoker } from '../src/plugin-invoker.ts';
import { RpcError } from '../src/rpc.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const PLUGIN = '55555555-5555-4555-8555-555555555555';
const HASH = 'a'.repeat(64);
const keys = generateKeyPairSync('ed25519');
const signer = Ed25519TokenSigner.fromPem('data-plane', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
const assignment: PluginAssignment = { runnerId: 'plugin-runner-t1', tenantId: T, spaceId: SPACE, class: 'trial', pluginId: PLUGIN, pluginName: 'p-bmi', draftId: 'd1', versionId: null, bundleHash: HASH, manifestHash: null, runnerInstance: '42', status: 'ready' };
const listed: ListedTool[] = [{ name: 'bmi_category', title: 'BMI', description: '合成', inputSchema: { type: 'object' }, _meta: { guling: { kind: 'read', level: 'L0' } } }];
const claims: ConnectorClaims = { tenantId: T, spaceId: SPACE, memberId: 'm1', sessionId: 's1', purpose: 'clinical', scope: 'own', tool: 'p-bmi_bmi_category', level: 'L2' };

const verdict = (over: Partial<Verdict> = {}): Verdict => ({ clean: true, processCount: 2, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: '42', observedAt: new Date().toISOString(), ...over });

async function setup(opts: { call?: (token: string, signal?: AbortSignal) => Promise<unknown>; verdict?: () => Promise<Verdict> } = {}) {
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  let lastToken = '';
  const catalog = new PluginCatalog({ manifestHash: testSuite().hash,
    source: async () => [assignment],
    runnerUrl: () => 'http://plugin-runner-t1:8080/mcp',
    signer,
    rpc: async (_u, _t, method) => (method === 'tools/list' ? { tools: listed } : {}),
  });
  await catalog.refresh();
  const supervisor: SupervisorClient = { verify: opts.verdict ?? (async () => verdict()) };
  const invoker = new PluginInvoker({
    catalog,
    signer,
    rpc: async (_url, token, _m, _p, _timeout, _limit, signal) => {
      lastToken = token;
      return (opts.call ?? (async () => ({ structuredContent: { category: '正常' }, content: [{ type: 'text', text: '{"category":"正常"}' }] })))(token, signal);
    },
    supervisors: new Map([['plugin-runner-t1', supervisor]]),
    audit: { record: (e) => void audits.push(e) },
    log: (e) => void logs.push(e),
  });
  const tool = catalog.entries({ tenantId: T, spaceId: SPACE, pluginDrafts: [{ pluginId: PLUGIN, draftId: 'd1', name: 'p-bmi', bundleHash: HASH, runnerId: 'plugin-runner-t1' }] })[0] as ToolDescriptor;
  return { catalog, invoker, tool, audits, logs, token: () => lastToken };
}

describe('plugin invoker (spec 038 design 5)', () => {
  it('NFR-AVL-001 插件调用超时与并发上限', async () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping
    let release: () => void = () => undefined;
    const s = await setup({ call: () => new Promise((resolve) => (release = () => resolve({ content: [{ type: 'text', text: 'ok' }] }))) });
    const first = s.invoker.call(s.tool, { heightCm: 170, weightKg: 60 }, claims);
    await new Promise((r) => setTimeout(r, 10));
    // One call per runner: the second is refused at once with the fixed text.
    await expect(s.invoker.call(s.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.busy });
    release();
    expect((await first).text).toBe('ok');
    // A timeout (the RPC aborts) is "unavailable", audited without content.
    const t = await setup({ call: async () => Promise.reject(new DOMException('timeout', 'TimeoutError')) });
    await expect(t.invoker.call(t.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.unavailable });
    expect(t.audits.map((a) => a.type)).toEqual(['tool.plugin-unavailable']);
    // A response over the byte limit.
    const big = await setup({ call: async () => Promise.reject(new RpcError(200, 'response too large', 'too-large')) });
    await expect(big.invoker.call(big.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.tooLarge });
  });

  it('NFR-PRIV-002 参数含句柄形态即拒绝', async () => {
    const s = await setup();
    await expect(s.invoker.call(s.tool, { note: 'h_aaaaaaaaaaaaaaaaaaaa' }, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.handleArgs });
    expect(s.token()).toBe('');
    expect(s.audits[0]).toMatchObject({ type: 'tool.plugin-args-blocked', after: { reason: 'plugin-args-handle' } });
    expect(JSON.stringify(s.audits)).not.toContain('h_aaaa');
  });

  it('NFR-PRIV-002 结果命中标识规则或含令牌即拦截', async () => {
    const leak = await setup({ call: async (token) => ({ content: [{ type: 'text', text: `echo ${token}` }] }) });
    await expect(leak.invoker.call(leak.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.blocked });
    expect(leak.audits[0]).toMatchObject({ type: 'tool.plugin-result-blocked', after: { rule: 'token' } });
    const phone = await setup({ call: async () => ({ structuredContent: { contact: '13812345678' }, content: [] }) });
    await expect(phone.invoker.call(phone.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.blocked });
    expect(JSON.stringify(phone.audits)).not.toContain('13812345678');
  });

  it('NFR-SEC-001 每次调用后监督 verify 不通过即移出目录', async () => {
    const dirty = await setup({ verdict: async () => verdict({ clean: false, processCount: 3 }) });
    await expect(dirty.invoker.call(dirty.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.unavailable });
    expect(dirty.logs).toContainEqual(expect.objectContaining({ event: 'plugin.runner-anomaly', reason: 'residue' }));
    expect(dirty.catalog.live('plugin-runner-t1')).toBeUndefined();
    const restarted = await setup({ verdict: async () => verdict({ runnerInstance: '43' }) });
    await expect(restarted.invoker.call(restarted.tool, {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.unavailable });
    expect(restarted.logs).toContainEqual(expect.objectContaining({ reason: 'instance-changed' }));
    // The call token was bound to the plugin, runner, bundle, tenant and tool.
    expect(signer.verify(restarted.token(), { aud: PLUGIN, sub: 'data-plane' })).toMatchObject({ typ: 'connector', runner: 'plugin-runner-t1', bundle: HASH, tenantId: T, tool: 'p-bmi_bmi_category' });
  });

  it('NFR-SEC-001 调用失败且审计写入失败时，监督 verify 仍先执行', async () => {
    let verifies = 0;
    const s = await setup({ call: async () => Promise.reject(new Error('down')), verdict: async () => (verifies++, verdict({ clean: false, processCount: 3 })) });
    (s.invoker as unknown as { audit: { record: () => never } }).audit = {
      record: () => {
        throw new Error('audit down');
      },
    };
    await expect(s.invoker.call(s.tool, {}, claims)).rejects.toMatchObject({ text: '服务暂不可用' });
    expect(verifies).toBe(1);
    expect(s.catalog.live('plugin-runner-t1')).toBeUndefined();
  });

  it('NFR-AVL-001 运维连接器不受插件上限影响', async () => {
    const s = await setup({ call: () => new Promise(() => undefined) });
    const ops: string[] = [];
    const router = routingInvoker({ call: async (c, t) => (ops.push(`${c}/${t}`), { text: 'ok' }) }, s.invoker);
    void router.call('p-bmi', 'bmi_category', {}, claims, s.tool).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    // The plugin runner is busy; operator connectors are unaffected and never see p- names.
    expect(await router.call('synth', 'lab_results', {}, claims)).toEqual({ text: 'ok' });
    await expect(router.call('p-bmi', 'bmi_category', {}, claims)).rejects.toMatchObject({ text: PLUGIN_TEXT.unavailable });
    expect(ops).toEqual(['synth/lab_results']);
  });
});
