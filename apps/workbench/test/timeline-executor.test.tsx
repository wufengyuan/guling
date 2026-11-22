// Spec 024 AC13 / AC24: Guling executor cards in the parent's timeline — built from server events only, steps and PEP
// decisions under the card (never the parent's tool list), mode C as a table, mode B without markers.
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { reduceEvents } from '../src/timeline/model.ts';
import { renderWith, session } from './helpers.tsx';

let seq = 0;
const ev = (e: Record<string, unknown>) => ({ seq: ++seq, at: `2026-11-23T00:00:0${seq % 10}Z`, ...e }) as SessionEvent;
const X = '00000000-0000-4000-8000-0000000000e1';

const stream = () => {
  seq = 0;
  return [
    ev({ type: 'user.message', text: '整理 3 病区新入院' }),
    ev({ type: 'tool.call', toolCallId: 'p1', title: 'mcp__guling__delegate_executor', toolName: 'mcp__guling__delegate_executor', status: 'completed' }),
    ev({ type: 'pep.decision', tool: 'delegate_executor', decision: 'allow', reason: '平台内置工具' }),
    ev({ type: 'executor.started', executorId: X, number: 1, model: 'local-exec', ceiling: 'L3' }),
    ev({ type: 'executor.step', executorId: X, kind: 'tool', toolCallId: 'c1', tool: 'synth_patient_search', status: 'pending' }),
    ev({ type: 'pep.decision', tool: 'synth_patient_search', decision: 'allow', reason: '允许', executorId: X }),
    ev({ type: 'executor.step', executorId: X, kind: 'tool', toolCallId: 'c1', status: 'completed' }),
    ev({ type: 'turn.end', stopReason: 'end_turn' }),
    ev({ type: 'executor.ended', executorId: X, number: 1, status: 'completed', reason: 'sealed', l3Served: true, mode: 'C' }),
    ev({ type: 'user.message', text: '[古灵执行者 #1] 结果：{"rows":[{"bed":"3-12","diagnosis":"肺炎","mrn":"h_aaaaaaaaaaaaaaaaaaaa"}]}', origin: 'executor', executorId: X, mode: 'C' }),
  ];
};

describe('REQ-SES-006 时间线嵌套显示执行者卡片', () => {
  it('REQ-SES-006 时间线嵌套显示执行者卡片、步骤归属、方式 C 表格与方式 B 去标记', () => {
    const t = reduceEvents(stream());
    const first = t.turns[0]!;
    const x = first.executors.get(X)!;
    expect(x).toMatchObject({ number: 1, model: 'local-exec', ceiling: 'L3', status: 'completed', reason: 'sealed', mode: 'C' });
    expect(x.steps).toEqual([{ kind: 'tool', toolCallId: 'c1', tool: 'synth_patient_search', status: 'completed', pep: { decision: 'allow', reason: '允许' } }]);
    // The executor's tool call never joins the parent's tools.
    expect([...first.tools.keys()]).toEqual(['p1']);
    expect(t.turns[1]!.fromExecutor).toEqual({ executorId: X, number: 1, mode: 'C' });
    // Mode B: the markers are never shown.
    seq = 100;
    const b = reduceEvents([ev({ type: 'user.message', text: '[古灵执行者 #2] 结果：⟦L3⟧〔已隐去〕已出院⟦/L3⟧', origin: 'executor', executorId: X, mode: 'B' })]);
    expect(b.turns[0]!.prompt).toBe('[古灵执行者 #2] 结果：〔已隐去〕已出院');
    renderWith(<Conversation session={session() as never} selectedTool={undefined} onSelectTool={() => undefined} events={stream()} />);
    const card = screen.getByTestId('executor-card');
    expect(within(card).getByText('古灵执行者 #1')).toBeTruthy();
    expect(within(card).getByText('域内 · 可见高敏')).toBeTruthy();
    expect(within(card).getByText('synth_patient_search')).toBeTruthy();
    expect(screen.getByText('执行者 #1 的结果')).toBeTruthy();
    const table = screen.getByTestId('executor-rows');
    expect(within(table).getByText('3-12')).toBeTruthy();
    expect(within(table).getByText('肺炎')).toBeTruthy();
  });

  it('REQ-KER-003 古灵执行者卡片只由 server 事件构造并与 DSH 子 agent 卡片区分', () => {
    seq = 0;
    const events = [
      ev({ type: 'user.message', text: '查一下' }),
      // An instance-reported DSH subagent call: a tool card with the subagent note, never an executor card.
      ev({ type: 'tool.call', toolCallId: 's1', title: 'subagent', toolName: 'subagent', status: 'completed', category: 'subagent', reportedBy: 'instance' }),
      ev({ type: 'turn.end', stopReason: 'end_turn' }),
    ];
    const t = reduceEvents(events);
    expect(t.turns[0]!.executors.size).toBe(0);
    renderWith(<Conversation session={session({ instanceClass: 'personal' }) as never} selectedTool={undefined} onSelectTool={() => undefined} events={events} />);
    expect(screen.queryByTestId('executor-card')).toBeNull();
    expect(screen.getByTestId('subagent-note').textContent).toContain('DSH 子 agent 不是古灵执行者，看不到高敏数据');
  });
});
