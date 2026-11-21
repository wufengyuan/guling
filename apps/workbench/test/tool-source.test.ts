// Spec 044 AC10 / AC15 (workbench): a data mount's tools count as Guling mounts (the source computed by core); decisions
// are matched on the source's server and tool and the decision's optional server, so two servers' same-named tools never
// mix; the matching code never parses kernel-style names.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '../src/events/types.ts';
import { reduceEvents } from '../src/timeline/model.ts';

let seq = 0;
const ev = (type: string, payload: Record<string, unknown>) => ({ seq: ++seq, type, at: '2026-11-20T00:00:00Z', ...payload }) as unknown as SessionEvent;

describe('规格 044 工具来源与判定匹配', () => {
  it('REQ-CH-008 数据挂载的工具来源计为古灵挂载', () => {
    const t = reduceEvents([
      ev('user.message', { text: '合成问题' }),
      ev('tool.call', { toolCallId: 'a', title: 'mcp__synth__count_by_ward', toolName: 'mcp__synth__count_by_ward', status: 'completed', reportedBy: 'instance', source: { kind: 'guling', server: 'synth', tool: 'count_by_ward' } }),
      ev('tool.call', { toolCallId: 'b', title: 'mcp__other__count_by_ward', toolName: 'mcp__other__count_by_ward', status: 'completed', reportedBy: 'instance', source: { kind: 'plugin', packageName: '@x/other', server: 'other', tool: 'count_by_ward' } }),
      ev('pep.decision', { tool: 'count_by_ward', server: 'synth', decision: 'redact', reason: '已裁剪', redacted: 2 }),
    ]);
    const tools = t.turns[0]!.tools;
    expect(tools.get('a')!.source).toMatchObject({ kind: 'guling', server: 'synth' });
    // The decision of server `synth` attaches to `synth`'s call only, never to `other`'s same-named tool.
    expect(tools.get('a')!.pep).toMatchObject({ decision: 'redact', redacted: 2 });
    expect(tools.get('b')!.pep).toBeUndefined();
  });

  it('REQ-CH-008 判定先于调用到达时同样按服务器与工具匹配', () => {
    const t = reduceEvents([
      ev('user.message', { text: '合成问题' }),
      ev('pep.decision', { tool: 'list_ward_patients', server: 'synth', decision: 'allow', reason: '允许' }),
      ev('tool.call', { toolCallId: 'x', title: 'mcp__other__list_ward_patients', toolName: 'mcp__other__list_ward_patients', status: 'completed', reportedBy: 'instance', source: { kind: 'plugin', packageName: '@x/other', server: 'other', tool: 'list_ward_patients' } }),
      ev('tool.call', { toolCallId: 'y', title: 'mcp__synth__list_ward_patients', toolName: 'mcp__synth__list_ward_patients', status: 'completed', reportedBy: 'instance', source: { kind: 'guling', server: 'synth', tool: 'list_ward_patients' } }),
    ]);
    expect(t.turns[0]!.tools.get('x')!.pep).toBeUndefined();
    expect(t.turns[0]!.tools.get('y')!.pep).toMatchObject({ decision: 'allow' });
  });

  it('REQ-CH-008 工作台的匹配代码不解析内核形态的工具名', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/timeline/model.ts'), 'utf8');
    const matcher = src.slice(src.indexOf('const sourceMatches'), src.indexOf('\n', src.indexOf('const sourceMatches')));
    expect(matcher).not.toMatch(/mcp__|'__'|`__/);
  });
});
