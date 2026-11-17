// Spec 039 AC6 / AC8 / AC9: the tool bus for personal instance sessions (one-lookup path, as in production): the
// service-layer turn gate, ≤ L2, executor placement, no delegate_executor, and egress-flag-stale. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { CredentialService, EGRESS_FLAG_STALE_TEXT, OUTSIDE_TURN_TEXT, ToolBusService, type AuditEvent, type ExecutableContentSource, type ToolContext, type ToolDescriptor, type ToolWriteStore } from '@guling/core';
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
];
const noWrites: ToolWriteStore = { insert: async () => undefined, get: async () => undefined, transition: async () => false };

async function setup(o: { ctx?: Partial<ToolContext>; executable?: ExecutableContentSource; allow?: string[] } = {}) {
  const credentials = new CredentialService(new MemoryCredentialStore());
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
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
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
