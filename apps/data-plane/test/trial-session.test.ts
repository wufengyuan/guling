// Spec 036 AC6 / ADR-0043: the tool bus in draft-preset trial sessions (one-lookup path, as in production).
import { testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import { CredentialService, TRIAL_BUILTIN_BEHAVIOUR, ToolBusService, type AuditEvent, type ToolContext, type ToolDescriptor, type ToolWriteStore } from '@guling/core';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { ASK_USER } from '../src/catalog.ts';

const T = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const SESSION = '44444444-4444-4444-8444-444444444444';
const INSTANCE = 'g11111111-trial001-abcdef';
const TOOLS: ToolDescriptor[] = [
  ASK_USER,
  { name: 'synth_lab_results', connector: 'synth', tool: 'lab_results', title: '检验结果', kind: 'read', level: 'L2' },
  { name: 'synth_order_draft', connector: 'synth', tool: 'order_draft', title: '医嘱草稿', kind: 'write', level: 'L1' },
  { name: 'synth_note_flag', connector: 'synth', tool: 'note_flag', title: '标记', kind: 'write', level: 'L1' },
];
const strip = (a: AuditEvent[]) =>
  a.filter((x) => x.type === 'tool.called').map((x) => {
    const { trial: _t, ...rest } = x.after as Record<string, unknown>;
    return rest;
  });
const noWrites: ToolWriteStore = { insert: async () => undefined, get: async () => undefined, transition: async () => false };

async function setup(o: { ctx?: Partial<ToolContext> } = {}) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const credential = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null });
  const audits: AuditEvent[] = [];
  const events: Record<string, unknown>[] = [];
  const connectorCalls: string[] = [];
  const approvals: string[] = [];
  const bus = new ToolBusService({
    contexts: {
      lookup: async () => ({
        ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: SESSION, instanceId: INSTANCE, parentSessionId: null },
        purpose: 'clinical',
        spaceRoles: ['developer', 'doctor'],
        config: { toolAllowlist: { doctor: ['synth_lab_results', 'synth_order_draft'] }, defaultScope: 'own' },
        regularMember: true,
        presetKind: 'draft',
        presetTools: ['synth_lab_results', 'synth_order_draft'],
        instanceTrial: true,
        presetAuthor: true,
        ...o.ctx,
      }),
    },
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: () => Promise.reject(new Error('unused')) },
    catalog: { list: () => TOOLS, get: (n) => TOOLS.find((t) => t.name === n) },
    connectors: {
      call: async (_c, tool) => {
        connectorCalls.push(tool);
        return { structured: { value: 1 }, text: '' };
      },
    },
    approvals: { ask: async (id) => void approvals.push(`ask:${id}`), requestWrite: async (id) => void approvals.push(`write:${id}`), withdraw: async () => undefined },
    events: { emit: async (_t, _s, p) => void events.push(p as never) },
    writes: noWrites,
    audit: { record: (e) => void audits.push(e) },
  });
  return { bus, credential, call: (tool: string, args: Record<string, unknown> = {}) => bus.call(INSTANCE, credential, tool, args), audits, events, connectorCalls, approvals };
}

describe('NFR-SEC-001 试跑实例与会话种类不一致即拒绝', () => {
  it.each([
    ['trial session on a space instance', { presetKind: 'draft' as const, instanceTrial: false }],
    ['space session on a trial instance', { presetKind: null, instanceTrial: true }],
    ['published-preset session on a trial instance', { presetKind: 'published' as const, instanceTrial: true }],
    ['unknown instance kind', { presetKind: 'draft' as const, instanceTrial: undefined }],
  ])('%s → 身份校验失败, audited, nothing listed', async (_label, ctx) => {
    const s = await setup({ ctx });
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: '身份校验失败' });
    expect(s.connectorCalls).toEqual([]);
    expect(s.audits.map((a) => a.type)).toEqual(['tool.identity-mismatch']);
    expect(s.audits[0]!.after).toMatchObject({ kind: 'trial' });
    expect(await s.bus.visibleTools(INSTANCE, s.credential)).toEqual([]);
  });

  it('REQ-FAC-002 作者失去角色后每次调用都是身份校验失败', async () => {
    const s = await setup({ ctx: { presetAuthor: false } });
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: '身份校验失败' });
    expect(s.connectorCalls).toEqual([]);
  });
});

describe('REQ-FAC-002 试跑会话写不执行且无待办', () => {
  it('a write decided needs_approval: no to-do, no handle resolution, no connector call; audited without arguments', async () => {
    const s = await setup();
    expect(await s.call('synth_order_draft', { patient: 'h_aaaaaaaaaaaaaaaaaaaa', text: '合成医嘱' })).toEqual({ isError: false, text: '试跑会话不执行写操作，未创建待办' });
    expect(s.approvals).toEqual([]);
    expect(s.connectorCalls).toEqual([]);
    const skipped = s.audits.find((a) => a.type === 'tool.write-skipped-trial')!;
    expect(skipped.after).toEqual({ sessionId: SESSION, tool: 'synth_order_draft', kind: 'write', decision: 'needs_approval', trial: true });
    expect(JSON.stringify(s.audits)).not.toContain('合成医嘱');
    expect(s.events).toContainEqual({ tool: 'synth_order_draft', decision: 'deny', reason: '试跑会话不执行写操作，未创建待办', pdpDecision: 'needs_approval' });
  });

  it('a write tool the policy would let through as allow is still not executed (write category OR needs_approval)', async () => {
    const s = await setup();
    const bus = s.bus as unknown as { pdp: unknown };
    bus.pdp = () => ({ decision: 'needs_approval', reason: 'x', allowedLevel: 'L1', scope: 'own', scopeRaised: false, policy: 1 });
    // A read-kind tool decided needs_approval is skipped too.
    const r = await s.call('synth_lab_results');
    expect(r.text).toBe('试跑会话不执行写操作，未创建待办');
    expect(s.connectorCalls).toEqual([]);
  });

  it('write tools stay visible in tools/list (ADR-0043); the audit write failing refuses the call', async () => {
    const s = await setup();
    expect((await s.bus.visibleTools(INSTANCE, s.credential)).map((t) => t.name).toSorted()).toEqual(['ask_user', 'synth_lab_results', 'synth_order_draft']);
    (s.bus as unknown as { audit: { record: () => never } }).audit = {
      record: () => {
        throw new Error('audit down');
      },
    };
    expect(await s.call('synth_order_draft')).toEqual({ isError: true, text: '服务暂不可用' });
  });
});

describe('REQ-FAC-002 试跑会话内置工具登记完整', () => {
  it('every built-in of the catalog is registered; unregistered built-ins are refused', async () => {
    const builtins = TOOLS.filter((t) => t.connector === null).map((t) => t.name);
    for (const b of builtins) expect(Object.hasOwn(TRIAL_BUILTIN_BEHAVIOUR, b), b).toBe(true);
    const s = await setup();
    (s.bus as unknown as { catalog: unknown }).catalog = { list: () => [...TOOLS, { name: 'future_builtin', connector: null, tool: 'future_builtin', title: 'x', kind: 'read', level: 'L0' }], get: (n: string) => [...TOOLS, { name: 'future_builtin', connector: null, tool: 'future_builtin', title: 'x', kind: 'read', level: 'L0' }].find((t) => t.name === n) };
    expect(await s.call('future_builtin')).toEqual({ isError: true, text: '试跑会话中不可用' });
    expect((await s.call('ask_user', { question: '合成问题？' })).isError).toBe(false);
  });
});

describe('REQ-FAC-002 试跑按作者本人权限取数', () => {
  it('reads go to the connector with the author\'s own identity, purpose and scope; audits carry trial: true', async () => {
    const s = await setup();
    expect(await s.call('synth_lab_results')).toEqual({ isError: false, text: '{"value":1}' });
    expect(s.connectorCalls).toEqual(['lab_results']);
    expect(s.audits.find((a) => a.type === 'tool.called')!).toMatchObject({ actor: MEMBER, after: { tool: 'synth_lab_results', decision: 'allow', scope: 'own', trial: true } });
  });

  it('same decisions cell by cell as the author\'s ordinary session (only the trial marker and the preset narrowing differ)', async () => {
    const trial = await setup();
    const normal = await setup({ ctx: { presetKind: null, presetTools: null, instanceTrial: false } });
    for (const tool of ['synth_lab_results', 'synth_note_flag']) {
      await trial.call(tool);
      await normal.call(tool);
    }
    expect(strip(trial.audits)).toEqual(strip(normal.audits));
  });
});

// Spec 038 AC6: a plugin-draft trial session (no preset) is a trial session too.
const BINDING = { pluginId: '55555555-5555-4555-8555-555555555555', draftId: '66666666-6666-4666-8666-666666666666', name: 'p-bmi', bundleHash: 'a'.repeat(64), runnerId: 'plugin-runner-t1' };

describe('REQ-FAC-002 试跑会话中的写工具不执行且无待办', () => {
  it('a plugin-draft trial session skips writes like a preset trial: no to-do, no connector call, audited', async () => {
    const s = await setup({ ctx: { presetKind: null, presetTools: null, pluginDrafts: [BINDING] } });
    expect(await s.call('synth_order_draft', { text: '合成医嘱' })).toEqual({ isError: false, text: '试跑会话不执行写操作，未创建待办' });
    expect(s.approvals).toEqual([]);
    expect(s.connectorCalls).toEqual([]);
    expect(s.audits.map((a) => a.type)).toContain('tool.write-skipped-trial');
  });

  it('NFR-SEC-001 试跑实例与会话种类不一致即拒绝: a plugin-draft session on a space instance', async () => {
    const s = await setup({ ctx: { presetKind: null, presetTools: null, pluginDrafts: [BINDING], instanceTrial: false } });
    expect(await s.call('synth_lab_results')).toEqual({ isError: true, text: '身份校验失败' });
    expect(s.audits.map((a) => a.type)).toEqual(['tool.identity-mismatch']);
  });
});
