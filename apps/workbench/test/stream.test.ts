import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSessionStream, type EndReason, type StreamStatus } from '../src/events/stream.ts';
import { EVENT_TYPES, type SessionEvent } from '../src/events/types.ts';

class FakeSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = 0;
  url: string;
  listeners = new Map<string, (e: Event) => void>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, fn);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, id: number, data: Record<string, unknown>) {
    this.listeners.get(type)?.({ lastEventId: String(id), data: JSON.stringify({ at: 't', ...data }) } as unknown as Event);
  }
}

function setup(fetchImpl?: (url: string) => Response) {
  vi.stubGlobal('EventSource', FakeSource);
  if (fetchImpl) vi.stubGlobal('fetch', vi.fn(async (url: string) => fetchImpl(url)));
  const events: SessionEvent[] = [];
  const statuses: StreamStatus[] = [];
  const ended: EndReason[] = [];
  let source!: FakeSource;
  const stream = openSessionStream('s1', { onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), onEnded: (r) => ended.push(r) }, (url) => (source = new FakeSource(url)) as unknown as EventSource);
  return { stream, source, events, statuses, ended };
}
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('REQ-CH-001 AC10 事件流', () => {
  it('subscribes to the session, de-duplicates by sequence number and reports status', () => {
    const { source, events, statuses } = setup();
    expect(source.url).toBe('/api/sessions/s1/events');
    source.listeners.get('open')?.(new Event('open'));
    source.emit('message.delta', 1, { text: 'a' });
    source.emit('message.delta', 1, { text: 'a' }); // replay after reconnect
    source.emit('message.delta', 2, { text: 'b' });
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    source.readyState = 0;
    source.listeners.get('error')?.(new Event('error'));
    expect(statuses).toEqual(['connecting', 'open', 'reconnecting']);
  });

  it('registers a listener for every listed event type (EventSource drops unregistered ones)', () => {
    const { source } = setup();
    for (const type of EVENT_TYPES) expect(source.listeners.has(type)).toBe(true);
  });

  it('closes itself after a terminal event instead of reconnecting forever', () => {
    const { source, statuses, ended } = setup();
    source.emit('session.closed', 5, { reason: '会话已关闭' });
    expect(source.closed).toBe(true);
    expect(statuses.at(-1)).toBe('closed');
    expect(ended).toEqual(['session-ended']);
  });

  it('classifies a closed stream: 401 → unauthenticated, 403 → forbidden, otherwise disconnected', async () => {
    for (const [me, session, expected] of [
      [401, 200, 'unauthenticated'],
      [200, 403, 'forbidden'],
      [200, 200, 'disconnected'],
    ] as const) {
      const { source, ended } = setup((url) => (url === '/api/me' ? json(me) : json(session)));
      source.readyState = 2;
      source.listeners.get('error')?.(new Event('error'));
      await vi.waitFor(() => expect(ended).toEqual([expected]));
      vi.unstubAllGlobals();
    }
  });
});
