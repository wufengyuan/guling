// Spec 023 AC10 / AC17: one reveal store per open session view. Cleared on leaving the session (the provider is keyed by
// session and the store is cleared on unmount), when the page is hidden, and on any 401; a one-second tick expires values
// after 120 seconds. Switching the right-hand panel tab does not clear (the provider wraps the whole session view).
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { addUnauthenticatedListener } from '../api/client.ts';
import { revealApi } from '../evidence/revealed.ts';
import { RevealStore } from './RevealStore.ts';

/** Purposes whose sessions show the reveal button (display only; the data plane decides, policy v2). */
export const REVEAL_PURPOSES: readonly string[] = ['clinical'];

export interface RevealView {
  store: RevealStore;
  sessionId: string;
  /** Whether this session offers "显示" at all (purpose and session kind); the server still decides every request. */
  allowed: boolean;
  /** Reveals handles of this session (failures are recorded as withheld `unavailable`; never thrown). */
  reveal(handles: string[]): Promise<void>;
}

const Ctx = createContext<RevealView | undefined>(undefined);

export function useRevealView(): RevealView | undefined {
  const v = useContext(Ctx);
  // Re-render on every store change (values appear, expire, are cleared).
  useSyncExternalStore(useCallback((fn: () => void) => v?.store.subscribe(fn) ?? (() => undefined), [v]), () => v?.store.version ?? 0);
  return v;
}

export function RevealProvider(props: { sessionId: string; purpose: string; kind?: string; children: ReactNode; now?: () => number }) {
  const [store] = useState(() => new RevealStore(props.now));
  const [, tick] = useState(0);
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden') store.clear();
    };
    document.addEventListener('visibilitychange', hidden);
    const off = addUnauthenticatedListener(() => store.clear());
    const timer = setInterval(() => {
      if (store.purge()) tick((n) => n + 1);
      else if (store.revealed().length > 0) tick((n) => n + 1); // countdown
    }, 1000);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      off();
      clearInterval(timer);
      store.clear();
    };
  }, [store]);
  const allowed = REVEAL_PURPOSES.includes(props.purpose) && props.kind !== 'authoring';
  const reveal = useCallback(
    async (handles: string[]) => {
      const wanted = [...new Set(handles)].filter((h) => store.mayRequest(h)).slice(0, 20);
      if (wanted.length === 0) return;
      try {
        store.put(await revealApi.session(props.sessionId, wanted));
      } catch {
        store.put(wanted.map((handle) => ({ handle, withheld: 'unavailable' as const })));
      }
    },
    [store, props.sessionId],
  );
  const value = useMemo(() => ({ store, sessionId: props.sessionId, allowed, reveal }), [store, props.sessionId, allowed, reveal]);
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>;
}
