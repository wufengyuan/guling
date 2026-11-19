// Spec 042 AC8 (design 3.4): the display-only source inference of a tool call. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { toolSource, type ToolSourceContext } from '../src/workbench/tool-source.ts';

const base: ToolSourceContext = {
  origin: { kind: 'other' },
  gulingMounts: ['guling'],
  skills: [
    { name: 'wb-notes', source: 'plugin', plugin: '@x/wb' },
    { name: 'ws-skill', source: 'workspace' },
    { name: 'me-skill', source: 'personal' },
  ],
  archives: [{ packageName: '@x/wb', title: '示例', contentKinds: ['host-code', 'skill'] }],
};

describe('规格 042 工具来源推定', () => {
  it('REQ-CH-008 来源推定按内置、古灵、MCP 服务器、skill 与唯一候选的顺序', () => {
    // Guling's own mount: a claim the workbench confirms with the tool bus's PEP record (security review L1).
    expect(toolSource({}, { ...base, origin: { kind: 'mcp', server: 'guling' } })).toEqual({ kind: 'guling' });
    // Skills by the session's skill list.
    expect(toolSource({ category: 'skill', skillName: 'wb-notes' }, base)).toEqual({ kind: 'plugin', packageName: '@x/wb', title: '示例' });
    expect(toolSource({ category: 'skill', skillName: 'ws-skill' }, base)).toEqual({ kind: 'workspace-skill' });
    expect(toolSource({ category: 'skill', skillName: 'me-skill' }, base)).toEqual({ kind: 'personal-skill' });
    expect(toolSource({ category: 'skill', skillName: 'nope' }, base)).toEqual({ kind: 'unknown' });
    expect(toolSource({ category: 'skill', skillName: 'wb-notes' }, { ...base, skills: undefined })).toEqual({ kind: 'unknown' });
    // The kernel's own tools.
    expect(toolSource({}, { ...base, origin: { kind: 'builtin' } })).toEqual({ kind: 'builtin' });
    // MCP of a plugin and other tools: the unique candidate, several candidates, none.
    expect(toolSource({}, { ...base, origin: { kind: 'mcp', server: 'fxstdio' } })).toEqual({ kind: 'plugin', packageName: '@x/wb', title: '示例' });
    const many = [...Array(7)].map((_, i) => ({ packageName: `@x/p${i}`, contentKinds: ['mcp'] }));
    const r = toolSource({}, { ...base, archives: many });
    expect(r).toMatchObject({ kind: 'plugin' });
    expect((r as { candidates: unknown[] }).candidates).toHaveLength(5);
    expect(toolSource({}, { ...base, archives: [{ packageName: '@x/s', contentKinds: ['skill'] }] })).toEqual({ kind: 'unknown' });
    // A plugin the member disabled is no candidate.
    expect(toolSource({}, { ...base, archives: [{ ...base.archives[0]!, disabled: true }] })).toEqual({ kind: 'unknown' });
  });
});
