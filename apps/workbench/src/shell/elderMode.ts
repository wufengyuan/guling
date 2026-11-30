// Spec 057 P0 part 2 (H-03): 长者模式 — larger type and higher contrast, switched in 设置 › 通用. Kept per member in this
// browser's localStorage (requirements draft D7: no server field; a shared ward computer keeps each doctor's own choice).
// Display only.
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const KEY = (memberId: string) => `guling.elder.${memberId}`;
const listeners = new Set<() => void>();

function read(memberId: string): boolean {
  try {
    return localStorage.getItem(KEY(memberId)) === '1';
  } catch {
    return false;
  }
}

export function setElderMode(memberId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY(memberId), '1');
    else localStorage.removeItem(KEY(memberId));
  } catch {
    // Storage unavailable (private mode): the switch only lasts for this page.
  }
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The member's elder-mode switch and its setter; every user of the hook sees a change at once. */
export function useElderMode(memberId: string): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, () => read(memberId), () => false);
  const set = useCallback((v: boolean) => setElderMode(memberId, v), [memberId]);
  return [on, set];
}

/** Applies the mode to the document (modals and drawers render outside the app root) while mounted. */
export function useElderClass(on: boolean): void {
  useEffect(() => {
    document.documentElement.classList.toggle('gl-elder', on);
    return () => document.documentElement.classList.remove('gl-elder');
  }, [on]);
}
