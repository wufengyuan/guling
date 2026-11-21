// Spec 043 AC4 / AC2 (T008): the tool bus for authoring sessions (one-lookup path, as in production) — only Guling's
// non-data tools by default, the space's authoring allow list bound to (entry, tool) and re-judged on every call against the
// tool's current declaration, no identifiers / handle parameters / writes (writes skipped and audited), the L2 cap, the
// rules applied by the instance class from the database, a session-kind mismatch refused and alerted, and the listener
// classes (authoring credentials only on the authoring listener). Synthetic data only.
import { testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import { CredentialService, ToolBusService, type AuditEvent, type ToolContext, type ToolDescriptor, type ToolWriteStore } from '@guling/core';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { ASK_USER } from '../src/catalog.ts';
import { listenerContexts, type ListenerClass } from '../src/listener-class.ts';

const T = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const SESSION = '44444444-4444-4444-8444-444444444444';
const INSTANCE = 'pa-authoring-01';
const noWrites: ToolWriteStore = { insert: async () => undefined, get: async () => undefined, transition: async () => false };

async function setup(o: { ctx?: Partial<ToolContext>; tools?: () => ToolDescriptor[]; allowlist?: unknown; listener?: ListenerClass } = {}) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const credential = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null });
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const connectorCalls: string[] = [];
  const tools = o.tools ?? (() => TOOLS);
  const bus = new ToolBusService({
    contexts: listenerContexts({
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null },
        purpose: 'research',
        spaceRoles: ['doctor'],
        config: { toolAllowlist: { doctor: ['synth_lab_results', 'synth_ward_list', 'synth_patient_lookup', 'synth_note_save', 'synth_synthetic_echo'] }, defaultScope: 'own', authoringToolAllowlist: o.allowlist ?? [] },
        regularMember: true,
        presetKind: null,
        instanceTrial: false,
        instanceClass: 'authoring',
        sessionKind: 'authoring',
        hostId: 'runtime-dsh-pn1',
        domainOnly: false,
        turnActive: true,
        ...o.ctx,
      }),
    }, o.listener ?? 'authoring', { record: (e) => void audits.push(e) }, (e) => void logs.push(e)),
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: async () => ({ raw: {} }) as never },
    catalog: { list: () => tools(), get: (n) => tools().find((t) => t.name === n) },
    connectors: {
      call: async (_c, tool) => {
        connectorCalls.push(tool);
        return { structured: { items: [], ward: '合成病区' }, text: '' };
      },
    },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: noWrites,
    audit: { record: (e) => void audits.push(e) },
    log: (e) => void logs.push(e),
  });
  return { bus, credential, call: (tool: string, args: Record<string, unknown> = {}) => bus.call(INSTANCE, credential, tool, args), list: async () => (await bus.visibleTools(INSTANCE, credential)).map((t) => t.name).toSorted(), audits, connectorCalls, logs };
}
const TOOLS: ToolDescriptor[] = [
  ASK_USER,
  { name: 'synth_lab_results', connector: 'synth', tool: 'lab_results', title: '检验结果', kind: 'read', level: 'L3', identifiers: { 'patient.mrn': 'patient' } },
  { name: 'synth_ward_list', connector: 'synth', tool: 'ward_list', title: '病区列表', kind: 'read', level: 'L1' },
  { name: 'synth_synthetic_echo', connector: 'synth', tool: 'synthetic_echo', title: '合成回显', kind: 'read', level: 'L1' },
  { name: 'synth_patient_lookup', connector: 'synth', tool: 'patient_lookup', title: '患者查询', kind: 'read', level: 'L1', handleParams: { patient: 'patient' } },
  { name: 'synth_note_save', connector: 'synth', tool: 'note_save', title: '保存记录', kind: 'write', level: 'L2' },
];

describe('规格 043 AC4 创作会话的工具', () => {
  it('REQ-PLG-005 创作会话缺省只有古灵非数据工具，允许清单按条目与工具名绑定且每次调用重新判定', async () => {
    const none = await setup();
    expect(await none.list()).toEqual(['ask_user']);
    expect((await none.call('synth_ward_list')).isError).toBe(true);
    expect(none.connectorCalls).toEqual([]);
    // bound to (entry, tool): the right tool of the right entry only
    const allow = [{ entryId: 'synth', tool: 'ward_list' }, { entryId: 'other-entry', tool: 'synthetic_echo' }];
    const s = await setup({ allowlist: allow });
    expect(await s.list()).toEqual(['ask_user', 'synth_ward_list']);
    expect((await s.call('synth_ward_list')).isError).not.toBe(true);
    expect(s.connectorCalls).toEqual(['ward_list']);
    // the declaration changes after the item was saved: from the next call on it is no longer usable
    let declared = TOOLS;
    const changing = await setup({ allowlist: allow, tools: () => declared });
    expect((await changing.call('synth_ward_list')).isError).not.toBe(true);
    declared = TOOLS.map((t) => (t.name === 'synth_ward_list' ? { ...t, identifiers: { 'patient.id': 'patient' } } : t));
    expect(await changing.list()).toEqual(['ask_user']);
    expect((await changing.call('synth_ward_list')).isError).toBe(true);
    expect(changing.connectorCalls).toEqual(['ward_list']);
  });

  it('REQ-PLG-005 创作会话的级别上限为 L2，标识与 handleParams 工具不可用，句柄显示不可用', async () => {
    const s = await setup({ allowlist: [{ entryId: 'synth', tool: 'lab_results' }, { entryId: 'synth', tool: 'patient_lookup' }, { entryId: 'synth', tool: 'synthetic_echo' }] });
    expect(await s.list()).toEqual(['ask_user', 'synth_synthetic_echo']);
    expect((await s.call('synth_lab_results')).isError).toBe(true);
    expect((await s.call('synth_patient_lookup', { patient: 'h:x' })).isError).toBe(true);
    expect((await s.call('synth_synthetic_echo')).isError).not.toBe(true);
    // every decision recorded for the session stays within L2 (the personal cap applies to authoring sessions)
    for (const a of s.audits) {
      const lvl = (a.after as { allowedLevel?: string } | undefined)?.allowedLevel;
      if (lvl !== undefined) expect(['L0', 'L1', 'L2']).toContain(lvl);
    }
  });

  it('REQ-PLG-005 创作会话的写工具不执行并审计 tool.write-skipped-trial', async () => {
    const s = await setup({ allowlist: [{ entryId: 'synth', tool: 'note_save' }] });
    expect(await s.list()).toEqual(['ask_user']);
    const r = await s.call('synth_note_save', { text: '合成' });
    expect(s.connectorCalls).toEqual([]);
    expect(s.audits.map((a) => a.type)).toContain('tool.write-skipped-trial');
    expect(r.isError === true || typeof r.text === 'string').toBe(true);
  });

  it('REQ-PLG-005 数据平面按实例类别施加创作规则，类别不一致即拒绝', async () => {
    // a standard session on an authoring instance (prevented by the database; defence in depth)
    const mismatch = await setup({ ctx: { sessionKind: 'standard' } });
    expect((await mismatch.call('ask_user', { question: 'q' })).isError).toBe(true);
    expect(mismatch.logs.some((l) => l.event === 'tool.identity-mismatch' && l.kind === 'session-kind')).toBe(true);
    expect(await mismatch.list()).toEqual([]);
    // an authoring session claimed on a personal instance
    const wrong = await setup({ ctx: { instanceClass: 'personal', sessionKind: 'authoring' }, listener: 'personal' });
    expect((await wrong.call('ask_user', { question: 'q' })).isError).toBe(true);
  });
});

describe('规格 043 AC2 数据平面的创作监听', () => {
  it('NFR-SEC-008 个人监听拒绝创作实例，创作监听拒绝个人实例', async () => {
    const onPersonal = await setup({ listener: 'personal' });
    expect(await onPersonal.list()).toEqual([]);
    expect(onPersonal.logs.some((l) => l.event === 'tool.identity-mismatch' && l.kind === 'listener')).toBe(true);
    const personalOnAuthoring = await setup({ ctx: { instanceClass: 'personal', sessionKind: 'standard' }, listener: 'authoring' });
    expect(await personalOnAuthoring.list()).toEqual([]);
    const ok = await setup();
    expect(await ok.list()).toEqual(['ask_user']);
  });
});
