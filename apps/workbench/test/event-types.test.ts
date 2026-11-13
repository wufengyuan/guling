// The hand-written event list must equal the AsyncAPI document (spec 006: EventSource drops unregistered types).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { EVENT_TYPES, type SessionEvent } from '../src/events/types.ts';
import { reduceEvents } from '../src/timeline/model.ts';

const doc = parse(readFileSync(resolve(import.meta.dirname, '../../../docs/04-api/asyncapi/session-events.yaml'), 'utf8')) as { components: { messages: Record<string, { name: string }> } };
const names = Object.values(doc.components.messages).map((m) => m.name);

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
