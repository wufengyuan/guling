// The hand-written event list must equal the AsyncAPI document (spec 006: EventSource drops unregistered types).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EVENT_TYPES, TODO_EVENT_TYPES, TODO_KINDS, type SessionEvent } from '../src/events/types.ts';
import { reduceEvents } from '../src/timeline/model.ts';

const doc = parse(readFileSync(resolve(import.meta.dirname, '../../../docs/04-api/asyncapi/session-events.yaml'), 'utf8')) as {
  channels: Record<string, { address: string; messages: Record<string, { $ref: string }> }>;
  components: { messages: Record<string, { name: string; payload?: { properties?: Record<string, { enum?: string[] }> } }> };
};
// Each channel is its own EventSource: the session stream and the member-level to-do stream (spec 017 AC17).
const messagesOf = (channel: string) => Object.values(doc.channels[channel]!.messages).map((m) => doc.components.messages[m.$ref.split('/').at(-1)!]!);
const names = messagesOf('sessionEvents').map((m) => m.name);

describe('REQ-CH-001 AC6 事件清单与 AsyncAPI 一致', () => {
  it('lists exactly the event names of the AsyncAPI document', () => {
    expect([...EVENT_TYPES].toSorted()).toEqual([...names].toSorted());
  });

  it('the reducer accepts every listed type', () => {
    for (const type of EVENT_TYPES) {
      const minimal = { seq: 1, at: 'x', type, text: 't', toolCallId: 'c', title: 't', status: 'pending', approvalId: 'a', question: 'q', kind: 'question', stopReason: 'end_turn', delivered: true, expiresAt: 'x' } as unknown as SessionEvent;
      expect(() => reduceEvents([{ seq: 0, at: 'x', type: 'user.message', text: 'p' } as SessionEvent, minimal])).not.toThrow();
    }
  });
});

describe('REQ-APR-001 规格 017 AC17 成员级待办事件清单与 AsyncAPI 一致', () => {
  it('the to-do stream lists exactly the todoEvents channel, at the address the workbench opens', () => {
    expect(doc.channels.todoEvents!.address).toBe('/api/me/todo-events');
    expect([...TODO_EVENT_TYPES].toSorted()).toEqual(messagesOf('todoEvents').map((m) => m.name).toSorted());
  });

  it('the accepted kinds equal the AsyncAPI enum, and session and to-do events never overlap', () => {
    const changed = messagesOf('todoEvents').find((m) => m.name === 'todo.changed')!;
    expect([...TODO_KINDS].toSorted()).toEqual([...(changed.payload?.properties?.kind?.enum ?? [])].toSorted());
    for (const t of TODO_EVENT_TYPES) expect(EVENT_TYPES as readonly string[]).not.toContain(t);
  });
});
