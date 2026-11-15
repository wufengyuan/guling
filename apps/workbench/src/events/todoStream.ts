// Member-level to-do signals (spec 017 AC17): `todo.changed { kind }` only — no names, reasons or identifiers.
// The list endpoints stay the source of truth; the 30-second polling remains the fallback when this stream is down.
import { useEffect, useRef } from 'react';
import type { EventSourceFactory } from './stream.ts';
import { TODO_EVENT_TYPES, TODO_KINDS, type TodoKind } from './types.ts';

const defaultFactory: EventSourceFactory = (url) => new EventSource(url, { withCredentials: true });

export function openTodoStream(onChanged: (kind: TodoKind) => void, create: EventSourceFactory = defaultFactory): { close(): void } {
  const source = create('/api/me/todo-events');
  const listener = (ev: Event) => {
    let kind: unknown;
    try {
      kind = (JSON.parse((ev as MessageEvent<string>).data) as { kind?: unknown }).kind;
    } catch {
      return;
    }
    if ((TODO_KINDS as readonly unknown[]).includes(kind)) onChanged(kind as TodoKind);
  };
  for (const type of TODO_EVENT_TYPES) source.addEventListener(type, listener);
  // EventSource reconnects by itself after network errors; a refused stream (401 / 403) stays closed and polling carries on.
  return { close: () => source.close() };
}

/** Subscribes while mounted; `enabled = false` (e.g. tests without EventSource) skips the stream. */
export function useTodoEvents(onChanged: (kind: TodoKind) => void, enabled = typeof EventSource !== 'undefined'): void {
  const handler = useRef(onChanged);
  useEffect(() => {
    handler.current = onChanged;
  }, [onChanged]);
  useEffect(() => {
    if (!enabled) return;
    const stream = openTodoStream((kind) => handler.current(kind));
    return () => stream.close();
  }, [enabled]);
}
