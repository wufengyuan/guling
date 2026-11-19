// Spec 042 (security review M5, T001 E1): the personal layer refuses member-disabled base rows; the dialect's tool-call
// normalisation adds the display category, a validated skill name and sanitised file locations. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { HarnessEvent, KernelError, KernelProfile } from '@guling/kernel-port';
import { DIALECTS, DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });

describe('规格 042 个人层与工具调用事件', () => {
  for (const d of DIALECTS) {
    it(`REQ-PLG-003 生效的行停用只取插件行，方言拒绝基础行（${d.id}）`, () => {
      const adapter = new DshAdapter({ version: d.versionRange[0]!, binPath: '/x', nodeCommand: 'node' });
      for (const policy of ['personal', 'personal-no-local-tools'] as const) {
        const base = d.profilePreparation.baseRows[policy][0]!.id;
        let thrown: unknown;
        try {
          adapter.plan({ instanceId: 'base-row', profile, composition: { policy, memberDisabledRows: [base] } });
        } catch (e) {
          thrown = e;
        }
        // Kernel review L4: a typed kernel error (invalid-profile), the row named in the detail only.
        expect(thrown).toBeInstanceOf(KernelError);
        expect(thrown).toMatchObject({ code: 'invalid-profile', detail: expect.stringContaining(base) });
      }
      const plan = adapter.plan({ instanceId: 'plugin-row', profile, composition: { policy: 'personal', memberDisabledRows: ['fx-wb-tool'] } });
      expect(JSON.parse(plan.files.at(-1)!.content)).toContainEqual({ id: 'fx-wb-tool', disabled: true });
    });
  }

  it('REQ-CH-008 工具调用事件带类别、合格的 skill 名与清理后的位置', () => {
    const d = DIALECTS[0]!;
    const call = (title: string, rawInput: unknown) => d.normalizeEvent({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'c', title, kind: 'other', status: 'in_progress', rawInput } })[0];
    expect(call('skill', { name: 'wb-notes' })).toMatchObject({ category: 'skill', skillName: 'wb-notes' });
    expect(call('skill', { name: '../x' })).not.toHaveProperty('skillName');
    expect(call('subagent_fork', {})).toMatchObject({ category: 'subagent' });
    expect(call('wb_echo', { text: 'x' })).toMatchObject({ category: 'other' });
    expect(call('read', { file_path: 'a‮b\u0000.txt' })).toMatchObject({ locations: ['ab.txt'] });
    expect(call('read', { file_path: 'x'.repeat(2000) })!).toMatchObject({ locations: ['x'.repeat(512)] });
    expect(call('wb_echo', { file_path: 'ignored' })).not.toHaveProperty('locations');
    // Security review L2: titles lose bidi / zero-width characters and are capped; the port schema enforces the cap.
    expect(call('wb\u202e_e\u200bcho', {})).toMatchObject({ title: 'wb_echo' });
    expect(call('mcp__x__' + 'y'.repeat(400), {})).toMatchObject({ title: ('mcp__x__' + 'y'.repeat(400)).slice(0, 256), toolName: ('mcp__x__' + 'y'.repeat(400)).slice(0, 256) });
    expect(HarnessEvent.safeParse({ type: 'tool.call', sessionId: 's', toolCallId: 'c', title: 'x'.repeat(257), status: 'pending' }).success).toBe(false);
  });

  it('REQ-PLG-001 每个方言都声明 /skill 由内核展开（回退形式未实现，kernel review M2）', () => {
    // A dialect declaring `none` needs design 3.6 form 2 first; until then no such dialect may ship.
    for (const d of DIALECTS) expect(d.tools.slashSkillInvocation, d.id).toBe('kernel-expands');
  });

  it('REQ-CH-008 toolOrigin 只按方言登记的名称判定', () => {
    const adapter = new DshAdapter({ version: DIALECTS[0]!.versionRange[0]!, binPath: '/x', nodeCommand: 'node' });
    expect(adapter.toolOrigin('bash', 'personal')).toEqual({ kind: 'builtin' });
    expect(adapter.toolOrigin('bash', 'personal-no-local-tools')).toEqual({ kind: 'other' });
    expect(adapter.toolOrigin('read_mcp_resource', 'baseline')).toEqual({ kind: 'builtin' });
    expect(adapter.toolOrigin('mcp__guling__kb_search', 'personal')).toEqual({ kind: 'mcp', server: 'guling' });
    expect(adapter.toolOrigin('wb_echo', 'personal')).toEqual({ kind: 'other' });
  });
});
