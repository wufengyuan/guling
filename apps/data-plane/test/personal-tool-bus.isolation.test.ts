// Spec 039 AC6 / AC8 / AC9: the tool bus for personal instance sessions (one-lookup path, as in production): the
// service-layer turn gate, ≤ L2, executor placement, no delegate_executor, and egress-flag-stale. Synthetic data only.
import { testSuite } from '@guling/crypto';
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredentialService, EGRESS_FLAG_STALE_TEXT, FixturePluginSet, PluginSetExecutable, OUTSIDE_TURN_TEXT, ToolBusService, type AuditEvent, type ExecutableContentSource, type ToolContext, type ToolDescriptor, type ToolWriteStore } from '@guling/core';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { ASK_USER } from '../src/catalog.ts';
import { listenerContexts } from '../src/listener-class.ts';

const T = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const SESSION = '44444444-4444-4444-8444-444444444444';
const PARENT = '55555555-5555-4555-8555-555555555555';
const INSTANCE = 'pi-personal-0001';
const TOOLS: ToolDescriptor[] = [
  ASK_USER,
  { name: 'synth_lab_results', connector: 'synth', tool: 'lab_results', title: '检验结果', kind: 'read', level: 'L3', fieldLevels: { 'patient.mrn': 'L3', 'patient.ward': 'L1', items: 'L1' } },
  { name: 'synth_ward_list', connector: 'synth', tool: 'ward_list', title: '病区列表', kind: 'read', level: 'L1' },
  { name: 'synth_patient_lookup', connector: 'synth', tool: 'patient_lookup', title: '患者查询', kind: 'read', level: 'L1', handleParams: { patient: 'patient' } },
  { name: 'synth_note_save', connector: 'synth', tool: 'note_save', title: '保存记录', kind: 'write', level: 'L2' },
];
const noWrites: ToolWriteStore = { insert: async () => undefined, get: async () => undefined, transition: async () => false };

async function setup(o: { ctx?: Partial<ToolContext>; executable?: ExecutableContentSource; allow?: string[]; writes?: string[] } = {}) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const credential = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null });
  const audits: AuditEvent[] = [];
  const connectorCalls: string[] = [];
  const bus = new ToolBusService({
    contexts: listenerContexts({
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null },
        purpose: 'clinical',
        spaceRoles: ['doctor'],
        config: { toolAllowlist: { doctor: o.allow ?? ['synth_lab_results', 'synth_ward_list', 'synth_patient_lookup'] }, defaultScope: 'own' },
        regularMember: true,
        presetKind: null,
        instanceTrial: false,
        instanceClass: 'personal',
        hostId: 'runtime-dsh-p1',
        domainOnly: false,
        turnActive: true,
        ...o.ctx,
      }),
    }, 'personal', { record: (e) => void audits.push(e) }, () => undefined),
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: async () => ({ raw: { toolAllowlist: { doctor: ['synth_lab_results'] }, defaultScope: 'own' } }) as never },
    catalog: { list: () => TOOLS, get: (n) => TOOLS.find((t) => t.name === n) },
    connectors: {
      call: async (_c, tool) => {
        connectorCalls.push(tool);
        return { structured: { patient: { mrn: 'SYN-MRN-0001', ward: '合成病区' }, items: [] }, text: '' };
      },
    },
    approvals: { ask: async () => undefined, requestWrite: async (id, _ctx, input) => void o.writes?.push(`${input.tool} ${id}`), withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: noWrites,
    audit: { record: (e) => void audits.push(e) },
    ...(o.executable === undefined ? {} : { executable: o.executable }),
  });
  return { bus, credential, call: (tool: string, args: Record<string, unknown> = {}) => bus.call(INSTANCE, credential, tool, args), audits, connectorCalls };
}
const deniedReasons = (a: AuditEvent[]) => a.filter((x) => x.type === 'tool.denied').map((x) => (x.after as { reason: string }).reason);

describe('NFR-SEC-008 个人实例的工具总线（规格 039 AC6、AC8、AC9）', () => {
  it('NFR-SEC-008 回合外 tools/call 被拒而 tools/list 放行', async () => {
    const s = await setup({ ctx: { turnActive: false } });
    expect(await s.call('synth_ward_list')).toEqual({ isError: true, text: OUTSIDE_TURN_TEXT });
    expect(s.connectorCalls).toEqual([]);
    expect(deniedReasons(s.audits)).toEqual(['outside-turn']);
    expect((await s.bus.visibleTools(INSTANCE, s.credential)).map((t) => t.name)).toContain('synth_ward_list');
  });

  it('NFR-SEC-008 只有会话 X 在回合中时以会话 Y 的凭据调用 tools/call 被拒', async () => {
    // The turn marker is per session: Y's credential resolves to Y's (inactive) marker even while X is in a turn.
    const y = await setup({ ctx: { turnActive: false } });
    const x = await setup({ ctx: { turnActive: true } });
    expect((await x.call('synth_ward_list')).isError).toBeFalsy();
    expect(await y.call('synth_ward_list')).toEqual({ isError: true, text: OUTSIDE_TURN_TEXT });
  });

  it('NFR-SEC-008 个人实例会话从不取得 L3 值', async () => {
    const s = await setup();
    const r = await s.call('synth_lab_results');
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r)).not.toContain('SYN-MRN-0001');
    expect(JSON.stringify(r)).toContain('合成病区');
  });

  it('NFR-SEC-008 执行者凭据不能绑定个人实例', async () => {
    const s = await setup({ ctx: { ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: PARENT } } });
    expect(await s.call('synth_ward_list')).toEqual({ isError: true, text: '身份校验失败' });
    expect(s.connectorCalls).toEqual([]);
    expect(deniedReasons(s.audits)).toEqual(['executor-in-personal-instance']);
  });

  it('NFR-SEC-008 个人实例会话没有 delegate_executor', async () => {
    const s = await setup();
    expect((await s.bus.visibleTools(INSTANCE, s.credential)).map((t) => t.name)).not.toContain('delegate_executor');
    expect(await s.call('delegate_executor', { task: 'x' })).toEqual({ isError: true, text: '工具不存在或暂不可用' });
    expect(s.connectorCalls).toEqual([]);
  });

  it('NFR-SEC-008 运行中加入患者数据源或可执行插件后高级别与带标识的工具以 egress-flag-stale 被拒', async () => {
    // 1. Executable content appears while the space involves patient data (connectors, L2 purpose): flag stale.
    const exec = await setup({ executable: { executable: async () => true } });
    expect(await exec.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    expect(await exec.call('synth_patient_lookup', { patient: 'x' })).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    // A low-level tool without identifiers is not blocked.
    expect((await exec.call('synth_ward_list')).isError).toBeFalsy();
    expect(deniedReasons(exec.audits)).toEqual(['egress-flag-stale', 'egress-flag-stale']);
    // 2. The source throws: treated as "domain-only required".
    const broken = await setup({ executable: { executable: async () => Promise.reject(new Error('down')) } });
    expect(await broken.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    // 3. A data source added to the space with no executable content: not stale (domain-only needs both).
    const dataOnly = await setup({ allow: ['synth_lab_results', 'synth_patient_lookup'] });
    expect((await dataOnly.call('synth_lab_results')).isError).toBeFalsy();
    // The instance already runs domain-only: nothing is stale.
    const flagged = await setup({ executable: { executable: async () => true }, ctx: { domainOnly: true } });
    expect((await flagged.call('synth_lab_results')).isError).toBeFalsy();
  });

  it('NFR-SEC-001 个人凭据只在个人监听上有效', async () => {
    const audits: AuditEvent[] = [];
    const inner = { lookup: async () => ({ ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null }, purpose: 'clinical' as const, spaceRoles: [], config: {}, instanceTrial: false, instanceClass: 'personal' }) };
    expect(await listenerContexts(inner, 'production', { record: (e) => void audits.push(e) }, () => undefined).lookup('h')).toBeUndefined();
    expect(await listenerContexts({ lookup: async () => ({ ...(await inner.lookup()), instanceClass: 'space' }) }, 'personal', { record: (e) => void audits.push(e) }, () => undefined).lookup('h')).toBeUndefined();
    expect(await listenerContexts(inner, 'personal', { record: (e) => void audits.push(e) }, () => undefined).lookup('h')).toBeDefined();
    expect(audits.map((a) => (a.after as { listener: string }).listener)).toEqual(['production', 'personal']);
  });
});

describe('NFR-SEC-008 回合门控允许清单与契约测试一致（内核审查 5）', () => {
  it('the data plane gate and the DSH contract test use the same outside-turn methods', async () => {
    const { TURN_GATE_OUTSIDE_METHODS } = await import('@guling/kernel-contract');
    const { OUTSIDE_TURN_METHODS } = await import('../src/mcp.ts');
    expect([...OUTSIDE_TURN_METHODS].toSorted()).toEqual([...TURN_GATE_OUTSIDE_METHODS].toSorted());
  });
});

const fx = (label: string, executable: boolean, skills: boolean) => ({ sha256: label.padEnd(64, '0'), root: { name: `@guling-fixture/${label}`, version: '1.0.0' }, packages: [], executableStatic: executable, hasSkills: skills, skills: skills ? [{ name: 's', description: 'd' }] : [], referenceRows: {} });
/** The data plane's executable-content source as composed in production form (`src/composition.ts`). */
const fixtureSource = (dir: string, localTools: { on: boolean }) => {
  const assignments = join(dir, 'assignments.json');
  const manifest = join(dir, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ format: 1, fixtures: { exe: fx('e1', true, false), skill: fx('5c', false, true), plain: fx('a0', false, false) } }));
  let t = Date.now() / 1000 - 100;
  const assign = (fixtures: string[] | string) => {
    writeFileSync(assignments, typeof fixtures === 'string' ? fixtures : JSON.stringify([{ tenantId: T, memberId: MEMBER, fixtures }]));
    utimesSync(assignments, ++t, t);
  };
  assign([]);
  const source = new PluginSetExecutable({
    source: new FixturePluginSet({ assignmentsPath: assignments, manifestPath: manifest, files: { read: (p) => readFileSync(p, 'utf8'), mtime: (p) => statSync(p).mtimeMs } }),
    localTools: async () => localTools.on,
    // As in the data plane's composition: the sticky fact comes with the tool context (`executable_since_rebuild`).
  });
  return { source, assign };
};

// Spec 040 (T013): the tool bus of personal instances with the 9.2 executable-content source (fixture plugin set, local
// tools switch) and MCP write approvals.
describe('REQ-APR-005 / REQ-EGR-005 个人实例工具总线接入规格 040（AC11、AC13）', () => {
  it('REQ-APR-005 个人实例中 MCP 写工具的审批仍立即返回 pending_approval', async () => {
    const writes: string[] = [];
    const s = await setup({ allow: ['synth_note_save'], writes });
    const t0 = Date.now();
    const r = await s.call('synth_note_save', { text: '合成记录' });
    // Immediately, without waiting for anyone: the turn is never blocked by an MCP write approval.
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.isError).toBeFalsy();
    expect(r.structured).toMatchObject({ status: 'pending_approval' });
    expect(writes).toHaveLength(1);
    expect(s.connectorCalls).toEqual([]);
  });

  it('NFR-SEC-008 运行中加入可执行夹具后高级别工具以 egress-flag-stale 被拒', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-dp-fixtures-'));
    const local = { on: true };
    const f = fixtureSource(dir, local);
    const s = await setup({ executable: f.source });
    f.assign(['plain']);
    expect((await s.call('synth_lab_results')).isError).toBeFalsy();
    // An executable archive assigned while the instance runs (not domain-only): high-level tools refused as stale.
    f.assign(['plain', 'exe']);
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    expect((await s.call('synth_ward_list')).isError).toBeFalsy();
    // A skill archive counts as executable only while local tools are on.
    f.assign(['skill']);
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    local.on = false;
    expect((await s.call('synth_lab_results')).isError).toBeFalsy();
    // A source error fails closed.
    f.assign('{ broken');
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    // An instance started domain-only (the server's start-time judgement, sticky part included) is never stale.
    f.assign(['exe']);
    const domainOnly = await setup({ executable: f.source, ctx: { domainOnly: true } });
    expect((await domainOnly.call('synth_lab_results')).isError).toBeFalsy();
  });

  it('NFR-SEC-008 本地工具关闭后再绑定患者数据源时，自上次重建起可执行的实例以 egress-flag-stale 被拒', async () => {
    // Security review M1: the instance started with a skill archive and local tools on (executable since its last rebuild,
    // no patient data then, so not domain-only). Local tools are switched off, then a patient data source is bound: the
    // effective set is no longer executable now, but the instance's own sticky fact still requires domain-only.
    const dir = mkdtempSync(join(tmpdir(), 'guling-dp-fixtures-'));
    const local = { on: false };
    const f = fixtureSource(dir, local);
    f.assign(['skill']);
    const sticky = await setup({ executable: f.source, ctx: { executableSinceRebuild: true } });
    expect(await sticky.call('synth_lab_results')).toEqual({ isError: true, text: EGRESS_FLAG_STALE_TEXT });
    expect(deniedReasons(sticky.audits)).toEqual(['egress-flag-stale']);
    // Positive control: the same set and switch, an instance without the sticky fact, is not stale.
    const clean = await setup({ executable: f.source, ctx: { executableSinceRebuild: false } });
    expect((await clean.call('synth_lab_results')).isError).toBeFalsy();
  });

});
