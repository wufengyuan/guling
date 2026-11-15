// Spec 020 L9 / AC17 (REQ-OPS-004): session-event payloads over 1 MiB (UTF-8 bytes of JSON.stringify) are stored as a
// truncated prefix with a marker; tool events alert, others warn; logs carry session, type and size only.
import { describe, expect, it } from 'vitest';
import { boundedPayload, EventLog, EVENT_PAYLOAD_LIMIT, type EventStore, type StoredEvent } from '../src/index.ts';

class Store implements EventStore {
  rows: StoredEvent[] = [];
  async append(_t: string, _s: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent> {
    const e = { seq: this.rows.length + 1, type, payload, at: new Date().toISOString() };
    this.rows.push(e);
    return e;
  }
  async after(): Promise<StoredEvent[]> {
    return this.rows;
  }
}

describe('REQ-OPS-004 会话事件载荷上限（规格 020 L9）', () => {
  it('payloads up to 1 MiB are kept as they are; above, a 64 KiB prefix cut at a code point boundary with the original size', () => {
    const small = { text: '合成'.repeat(10) };
    expect(boundedPayload(small)).toEqual({ payload: small });
    // Multi-byte text so that byte 65,536 falls inside a character.
    const big = { text: `a${'合'.repeat(400_000)}` };
    const bytes = Buffer.byteLength(JSON.stringify(big));
    expect(bytes).toBeGreaterThan(EVENT_PAYLOAD_LIMIT);
    const r = boundedPayload(big);
    expect(r.truncatedFrom).toBe(bytes);
    expect(Object.keys(r.payload).toSorted()).toEqual(['bytes', 'prefix', 'truncated']);
    expect(r.payload.truncated).toBe(true);
    const prefix = String(r.payload.prefix);
    expect(Buffer.byteLength(prefix)).toBeLessThanOrEqual(65_536);
    expect(prefix.includes('�')).toBe(false);
    expect(JSON.stringify(big).startsWith(prefix)).toBe(true);
  });

  it('EventLog stores the truncated form; a tool event alerts, other events warn; the log has no content', async () => {
    const store = new Store();
    const logs: Record<string, unknown>[] = [];
    const log = new EventLog(store, (e) => logs.push(e));
    const huge = { output: `合成${'x'.repeat(EVENT_PAYLOAD_LIMIT)}` };
    await log.append('t', 's', 'tool.update', huge);
    await log.append('t', 's', 'message.delta', huge);
    expect(store.rows.map((r) => r.payload.truncated)).toEqual([true, true]);
    expect(logs.map((l) => [l.level, l.event, l.type])).toEqual([
      ['alert', 'session.event-truncated', 'tool.update'],
      ['warn', 'session.event-truncated', 'message.delta'],
    ]);
    expect(JSON.stringify(logs)).not.toContain('合成');
  });
});
