import { useCallback, useEffect, useRef, useState } from 'react';
import { openSessionStream, type EndReason, type StreamStatus } from './stream.ts';
import type { SessionEvent } from './types.ts';

interface StreamState {
  key: string;
  events: SessionEvent[];
  status: StreamStatus;
  ended: EndReason | undefined;
}

/** Subscribes to one session's events (spec 006 AC5/AC10); `onEvent` lets callers react (e.g. refresh to-dos). */
export function useSessionEvents(sessionId: string | undefined, onEvent?: (e: SessionEvent) => void) {
  const [attempt, setAttempt] = useState(0);
  const key = sessionId === undefined ? '' : `${sessionId}#${attempt}`;
  const [state, setState] = useState<StreamState>({ key: '', events: [], status: 'connecting', ended: undefined });
  const handler = useRef(onEvent);
  useEffect(() => {
    handler.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    if (key === '') return;
    const id = key.slice(0, key.indexOf('#'));
    // Updates are tagged with their stream key: a previous stream's late callbacks cannot leak into this one.
    const update = (fn: (s: StreamState) => StreamState) => setState((prev) => fn(prev.key === key ? prev : { key, events: [], status: 'connecting', ended: undefined }));
    const stream = openSessionStream(id, {
      onEvent: (e) => {
        update((s) => ({ ...s, events: [...s.events, e] }));
        handler.current?.(e);
      },
      onStatus: (status) => update((s) => ({ ...s, status })),
      onEnded: (ended) => update((s) => ({ ...s, ended })),
    });
    return () => stream.close();
  }, [key]);

  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);
  // Derived: a different session shows nothing until its own stream reports.
  const current = state.key === key ? state : { key, events: [], status: 'connecting' as const, ended: undefined };
  return { events: current.events, status: current.status, ended: current.ended, reconnect };
}
