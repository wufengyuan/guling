// 2026-11-26 (DSH composer, user report): a message sent while a turn runs is queued here, shown as a "排队中" chip the
// user can remove, and sent right after the current turn ends. DSH 0.2.2 / ACP has no mid-turn steering (no kernel
// capability for it), so queueing is the DSH behaviour. The queue lives in the page: it is not persisted.
import { useCallback, useEffect, useRef, useState } from 'react';
import { IconClose } from './icons.tsx';

export interface QueuedMessage {
  id: number;
  text: string;
  images: readonly { mimeType: string; data: string }[];
}

let nextId = 1;

/**
 * `running`: a turn runs now; `turns`: how many turns the record has (a sent message opens one). One queued message is
 * dispatched at a time: the next waits until the turn opened by the previous one has started and ended.
 */
export function useSendQueue(p: { running: boolean; turns: number; dispatch(m: QueuedMessage): Promise<boolean> }) {
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  // The turn count when the last queued message was sent: the next one waits until that message's turn has opened.
  const [sent, setSent] = useState<number | undefined>(undefined);
  const dispatch = useRef(p.dispatch);
  useEffect(() => {
    dispatch.current = p.dispatch;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const waiting = sent !== undefined && !p.running && p.turns <= sent;
  const head = queue[0];
  const turns = p.turns;
  const ready = !p.running && !waiting && head !== undefined;
  useEffect(() => {
    if (!ready || head === undefined) return;
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      setQueue((q) => q.filter((m) => m.id !== head.id));
      setSent(turns);
      // A message whose turn never shows (a lost stream) does not hold the queue forever.
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setSent(undefined), 20_000);
      // Not sent (an error was shown): nothing will open a turn, the next message may go.
      if (!(await dispatch.current(head))) setSent(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, head, turns]);
  const add = useCallback((text: string, images: QueuedMessage['images']) => setQueue((q) => [...q, { id: nextId++, text, images }]), []);
  const remove = useCallback((id: number) => setQueue((q) => q.filter((m) => m.id !== id)), []);
  return { queue, add, remove };
}

/** The queued messages above the input: "排队中" chips, each removable. */
export function QueuedChips({ queue, onRemove }: { queue: readonly QueuedMessage[]; onRemove(id: number): void }) {
  if (queue.length === 0) return null;
  return (
    <div className="gl-queued" data-testid="queued-messages">
      {queue.map((m) => (
        <span key={m.id} className="gl-queued-chip" data-testid="queued-chip" title={m.text}>
          <span className="gl-queued-tag">排队中</span>
          <span className="gl-queued-text">{m.text.trim() === '' ? `图片 ${m.images.length} 张` : m.text}</span>
          <button type="button" className="gl-queued-remove" aria-label="移出队列" data-testid="queued-remove" onClick={() => onRemove(m.id)}>
            <IconClose size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}
