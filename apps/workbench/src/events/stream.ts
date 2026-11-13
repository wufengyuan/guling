// Session event stream (spec 006 AC10): EventSource with seq de-duplication, visible status and end reasons.
import { ApiError, api } from '../api/client.ts';
import { EVENT_TYPES, TERMINAL_EVENTS, type SessionEvent } from './types.ts';

export type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';
export type EndReason = 'session-ended' | 'unauthenticated' | 'forbidden' | 'disconnected';

export interface StreamHandlers {
  onEvent(e: SessionEvent): void;
  onStatus(s: StreamStatus): void;
  onEnded?(reason: EndReason): void;
}

/** Injectable for tests. */
export type EventSourceFactory = (url: string) => EventSource;
const defaultFactory: EventSourceFactory = (url) => new EventSource(url, { withCredentials: true });

export interface SessionStream {
  close(): void;
}

export function openSessionStream(sessionId: string, h: StreamHandlers, create: EventSourceFactory = defaultFactory): SessionStream {
  let last = 0;
  let closed = false;
  const source = create(`/api/sessions/${sessionId}/events`);
  h.onStatus('connecting');

  const end = (reason: EndReason) => {
    if (closed) return;
    closed = true;
    source.close();
    h.onStatus('closed');
    h.onEnded?.(reason);
  };

  /** Closed without a terminal event: find out why (AC10). */
  const diagnose = async () => {
    try {
      await api.me({ quiet401: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return end('unauthenticated');
    }
    try {
      await api.session(sessionId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) return end('forbidden');
    }
    end('disconnected');
  };

  const listener = (type: string) => (ev: Event) => {
    const m = ev as MessageEvent<string>;
    const seq = Number(m.lastEventId);
    if (!Number.isSafeInteger(seq) || seq <= last) return; // duplicate after a reconnect
    last = seq;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
      return;
    }
    h.onEvent({ ...payload, seq, type, at: String(payload.at ?? '') } as SessionEvent);
    if (TERMINAL_EVENTS.has(type)) end('session-ended'); // the server ends the stream; do not reconnect
  };
  for (const type of EVENT_TYPES) source.addEventListener(type, listener(type));

  source.addEventListener('open', () => {
    if (!closed) h.onStatus('open');
  });
  source.addEventListener('error', () => {
    if (closed) return;
    if (source.readyState === EventSource.CONNECTING) h.onStatus('reconnecting');
    else if (source.readyState === EventSource.CLOSED) void diagnose();
  });

  return {
    close() {
      if (closed) return;
      closed = true;
      source.close();
    },
  };
}
