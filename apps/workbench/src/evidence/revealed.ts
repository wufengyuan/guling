// Spec 023 AC17 (design "规格修订" §4): a revealed real identifier is built only from the reveal endpoints' responses.
// `RevealedValue` carries a type brand and a runtime brand, like `DataEvidence`: only this module — the reveal API client —
// mints one, so a value can never be derived from session events, tool output or instance reports. Never cached by the
// API layer, never stored in Web Storage, IndexedDB, URLs or history state (AC10).
import { request, type Schemas } from '../api/client.ts';

declare const brand: unique symbol;
export type RevealedValue = { readonly [brand]: true; readonly handle: string; readonly entityType: string; readonly value: string; readonly hideAt: number };

const minted = new WeakSet<object>();

function mintRevealed(handle: string, entityType: string, value: string, hideAt: number): RevealedValue {
  const out = Object.freeze({ handle, entityType, value, hideAt }) as unknown as RevealedValue;
  minted.add(out);
  return out;
}

export function isRevealedValue(v: unknown): v is RevealedValue {
  return typeof v === 'object' && v !== null && minted.has(v);
}

export type RevealReason = NonNullable<Schemas['HandleRevealItem']['reason']>;
export type RevealOutcome = { handle: string; param?: string } & ({ revealed: RevealedValue } | { withheld: RevealReason });

const HANDLE = /^h_[a-z2-7]{20}$/;

function outcomes(r: Schemas['HandleRevealResult'] | Schemas['ApprovalHandleRevealResult'], now: number): RevealOutcome[] {
  const hideAt = now + Math.min(Math.max(Number(r.hideAfterSeconds) || 0, 0), 120) * 1000;
  return r.results
    .filter((x) => HANDLE.test(x.handle))
    .map((x) => {
      const base = { handle: x.handle, ...(typeof x.param === 'string' ? { param: x.param } : {}) };
      if (x.status === 'revealed' && typeof x.value === 'string' && x.value.length > 0) return { ...base, revealed: mintRevealed(x.handle, String(x.entityType ?? ''), x.value.slice(0, 1024), hideAt) };
      return { ...base, withheld: (x.reason ?? 'unavailable') as RevealReason };
    });
}

/** The reveal API client (the only place a `RevealedValue` is constructed). */
export const revealApi = {
  session: async (sessionId: string, handles: string[], now = Date.now()) =>
    outcomes(await request<Schemas['HandleRevealResult']>('POST', `/api/sessions/${encodeURIComponent(sessionId)}/handle-reveals`, { handles }), now),
  approval: async (approvalId: string, now = Date.now()) =>
    outcomes(await request<Schemas['ApprovalHandleRevealResult']>('POST', `/api/approvals/${encodeURIComponent(approvalId)}/handle-reveals`, {}), now),
};
