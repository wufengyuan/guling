// Spec 023 AC10 / AC11 / AC17: revealed values of one view, in component memory only. Cleared when the 120 seconds are
// up, when the page is hidden, on logout and any 401, and when the view unmounts (leaving the session or space). Never
// touches Web Storage, IndexedDB, URLs or history state. Only values minted by the reveal client are accepted.
import { isRevealedValue, type RevealOutcome, type RevealReason, type RevealedValue } from '../evidence/revealed.ts';

const WITHHELD_RETRY_MS = 60_000;
const MIN_REPLACE = 4;

export type RevealEntry = RevealedValue | { withheld: RevealReason; retryAt: number };

export class RevealStore {
  private readonly entries = new Map<string, RevealEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private v = 0;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Changes on every update (snapshot for useSyncExternalStore). */
  get version(): number {
    return this.v;
  }

  private changed(): void {
    this.v++;
    for (const fn of this.listeners) fn();
  }

  /** Records a reveal response (values that were not minted by the reveal client are dropped). */
  put(outcomes: readonly RevealOutcome[]): void {
    const now = this.now();
    for (const o of outcomes) {
      if ('revealed' in o) {
        if (isRevealedValue(o.revealed) && o.revealed.handle === o.handle) this.entries.set(o.handle, o.revealed);
      } else this.entries.set(o.handle, { withheld: o.withheld, retryAt: now + WITHHELD_RETRY_MS });
    }
    this.changed();
  }

  get(handle: string): RevealEntry | undefined {
    const e = this.entries.get(handle);
    if (e === undefined) return undefined;
    const now = this.now();
    if (isRevealedValue(e) ? e.hideAt <= now : e.retryAt <= now) {
      this.entries.delete(handle);
      return undefined;
    }
    return e;
  }

  /** Whether a request for this handle may be sent now (a withheld handle is not asked again within 60 seconds). */
  mayRequest(handle: string): boolean {
    const e = this.get(handle);
    return e === undefined;
  }

  hide(handle: string): void {
    if (this.entries.delete(handle)) this.changed();
  }

  /** Values currently shown (for the evidence panel and the send-time replacement). */
  revealed(): RevealedValue[] {
    return [...this.entries.keys()].map((h) => this.get(h)).filter((e): e is RevealedValue => e !== undefined && isRevealedValue(e));
  }

  /** Drops what has expired; returns whether anything changed. */
  purge(): boolean {
    const before = this.entries.size;
    for (const h of this.entries.keys()) this.get(h);
    const changed = this.entries.size !== before;
    if (changed) this.changed();
    return changed;
  }

  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.changed();
  }

  /**
   * AC11 (convenience, not a control): before sending, every shown value of at least 4 characters is replaced by its
   * handle (longest first). The model side still relies on the egress guard (R19 (f)).
   */
  replaceInText(text: string): { text: string; replaced: boolean } {
    let out = text;
    let replaced = false;
    for (const v of this.revealed().filter((x) => x.value.length >= MIN_REPLACE).toSorted((a, b) => b.value.length - a.value.length)) {
      if (out.includes(v.value)) {
        out = out.split(v.value).join(v.handle);
        replaced = true;
      }
    }
    return { text: out, replaced };
  }
}
