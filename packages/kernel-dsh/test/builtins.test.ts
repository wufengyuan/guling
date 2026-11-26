// Spec 055 (设置 › 内置插件 / Agent 预设): the dialect's built-in catalogue, the member-toggleable base rows the personal layer
// accepts, and the agent-mode mapping. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { KernelError, KernelProfile } from '@guling/kernel-port';
import { DIALECTS, DshAdapter } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const lastLayer = (files: { content: string }[]) => JSON.parse(files.at(-1)!.content) as { id?: string; disabled?: boolean }[];

describe('规格 055 内置插件与 Agent 预设（方言）', () => {
  for (const d of DIALECTS) {
    const adapter = new DshAdapter({ version: d.versionRange[0]!, binPath: '/x', nodeCommand: 'node' });
    const catalog = adapter.builtinCatalog();

    it(`REQ-PLG-003 成员可停用的内置行只限模型可见的工具行，个人层接受它们（${d.id}）`, () => {
      const personal = new Set(d.profilePreparation.baseRows.personal.map((r) => r.id));
      for (const id of d.builtins.memberToggleableRows) {
        expect(personal.has(id), id).toBe(true);
        // Only rows the personal layer itself enables: switching them off takes capabilities away.
        expect(d.personalRows.includes(id) || d.profilePreparation.baseRows.personal.find((r) => r.id === id)!.enabled, id).toBe(true);
      }
      for (const never of ['agent-instructions', 'permission', 'approval', 'sandbox', 'sandbox-policy', 'llm-pi-ai', 'acp', 'fs-sandbox', 'tool-plugin-manager', 'tool-web']) {
        expect(d.builtins.memberToggleableRows as readonly string[]).not.toContain(never);
      }
      const plan = adapter.plan({ instanceId: 'toggle', profile, composition: { policy: 'personal', memberDisabledRows: ['tool-bash', 'tool-skill'] } });
      const layer = lastLayer(plan.files);
      expect(layer).toContainEqual({ id: 'tool-bash', disabled: true });
      expect(layer).toContainEqual({ id: 'tool-skill', disabled: true });
      expect(layer).not.toContainEqual({ id: 'tool-bash', disabled: false });
    });

    it(`REQ-PLG-003 不可停用的基础行仍被拒绝（${d.id}）`, () => {
      for (const id of ['agent-instructions', 'permission', 'llm-pi-ai']) {
        expect(() => adapter.plan({ instanceId: 'bad', profile, composition: { policy: 'personal', memberDisabledRows: [id] } })).toThrow(KernelError);
      }
      // The authoring layer keeps refusing every base row (spec 055 applies to personal compositions only).
      expect(() => adapter.plan({ instanceId: 'bad-a', profile, composition: { policy: 'authoring', memberDisabledRows: ['tool-bash'] } })).toThrow(KernelError);
    });

    it(`REQ-SES-010 目录带内核自己的中文标题，会话行取自内核预设名录（${d.id}）`, () => {
      const byId = new Map(catalog.rows.map((r) => [r.id, r]));
      expect(byId.get('agent-instructions')).toMatchObject({ title: '工作区指令加载', session: true, memberToggleable: false });
      expect(byId.get('tool-bash')).toMatchObject({ title: 'Bash 命令工具', session: true, memberToggleable: true });
      expect(byId.get('storage')?.session).toBe(false);
      for (const r of catalog.rows) expect(r.title.length).toBeGreaterThan(0);
    });

    it(`REQ-SES-010 预设映射：标准为默认、极简只停可停用的行、PTC 不支持、创造模式为创作实例（${d.id}）`, () => {
      expect(catalog.defaultMode).toBe('standard');
      expect(catalog.modes.map((m) => m.id)).toEqual(['standard', 'ptc', 'minimal', 'cordis']);
      const mode = (id: string) => catalog.modes.find((m) => m.id === id)!;
      expect(mode('standard')).toMatchObject({ kind: 'composition', disabledRows: [] });
      expect(mode('ptc')).toMatchObject({ kind: 'unsupported', unsupportedReason: expect.any(String) });
      expect(mode('cordis').kind).toBe('authoring');
      expect(mode('minimal').kind).toBe('composition');
      for (const m of catalog.modes) for (const id of m.disabledRows) expect(d.builtins.memberToggleableRows as readonly string[], `${m.id}: ${id}`).toContain(id);
      // Every mode the dialect maps is one of the kernel's own shipped presets.
      for (const m of catalog.modes) expect(Object.keys(d.builtins.presetRosters)).toContain(m.id);
    });
  }
});
