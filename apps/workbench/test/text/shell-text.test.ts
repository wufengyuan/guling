// Spec 042 2026-11-23 (product audit P0-4, P1-1, P1-11): display text helpers — skill loads without DSH internals,
// session titles without scripted directives, the single plugin a tool most likely comes from.
import { describe, expect, it } from 'vitest';
import { narrowCandidates } from '../../src/components/Timeline.tsx';
import { creationProgress } from '../../src/shell/useCreateSession.ts';
import { cleanReply, parseSkillLoad, stripInternalPaths } from '../../src/text/skillContent.ts';
import { displayTitle, relativeAge } from '../../src/text/sessionTitle.ts';

const SKILL = `<skill_content name="wb-notes">
<skill_resources>
Base directory for this skill: /inst/dsh-home/profiles/acp/node_modules/@guling-fixture/wb-demo/skills/wb-notes
Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.
</skill_resources>

<skill_instructions>
# 工作台示例 skill

这是合成的示例说明，用于端到端测试。

- 收到请求时只回复 **WB-NOTES**。
</skill_instructions>
</skill_content>`;

describe('规格 042 2026-11-23 显示文本', () => {
  it('REQ-CH-008 skill 加载只显示标题与摘要，不显示内部路径与 DSH 的英文说明', () => {
    const load = parseSkillLoad(SKILL)!;
    expect(load).toMatchObject({ name: 'wb-notes', title: '工作台示例 skill', summary: '这是合成的示例说明，用于端到端测试。' });
    expect(load.instructions).not.toContain('/inst/');
    expect(load.instructions).not.toContain('Base directory');
    expect(load.instructions).not.toContain('<skill_');
    expect(load.instructions).toContain('WB-NOTES');
    expect(parseSkillLoad('普通输出')).toBeUndefined();
    // A reply echoing the block becomes one mention; stray internal paths are replaced.
    const reply = cleanReply(`完成：${SKILL}`);
    expect(reply).toBe('完成：〔已加载 skill /wb-notes〕');
    expect(stripInternalPaths('见 /inst/dsh-home/x.md 与 /data/ws/t/s/m/clinical/a.txt')).toBe('见 （实例内部路径） 与 （实例内部路径）');
  });

  it('REQ-CH-001 会话标题不使用脚本指令文本', () => {
    expect(displayTitle('[[call:wb_echo {"text":"随访测试"}]]')).toBe('调用 wb_echo');
    expect(displayTitle('[[call:skill {"name":"wb-notes"}]] 按随访说明回答')).toBe('按随访说明回答');
    expect(displayTitle('[[call:*authored_echo {"text…')).toBe('调用 authored_echo');
    expect(displayTitle(null)).toBe('新会话');
    expect(displayTitle('你好，请帮我总结一下这位患者的门诊随访要点和下一步的检查与用药建议')).toMatch(/…$/);
    expect(relativeAge(new Date(Date.now() - 8 * 86_400_000).toISOString(), Date.now())).toBe('8天');
  });

  it('REQ-CH-008 多个候选插件中按工具名唯一匹配时只显示一个', () => {
    const c = [{ packageName: '@guling-fixture/wb-demo' }, { packageName: '@guling-e2e/authored-echo' }];
    expect(narrowCandidates('authored_echo', c)).toEqual([c[1]]);
    expect(narrowCandidates('wb_echo', c)).toEqual([c[0]]); // the leading word
    expect(narrowCandidates('x_tool', [{ packageName: '@demo/a' }, { packageName: '@demo/b' }])).toHaveLength(2);
  });

  it('REQ-SES-010 新建会话时显示正在应用插件变更与准备进度', () => {
    const ready = { status: 'ready', preparation: null } as never;
    expect(creationProgress(ready, { status: 'starting', preparation: { phase: 'prepare', step: 2, total: 5 } } as never)).toBe('正在应用插件变更…（准备 2/5）');
    expect(creationProgress(undefined, undefined)).toBe('正在启动你的个人实例…');
    expect(creationProgress(ready, ready)).toBe('正在打开会话…');
  });
});
