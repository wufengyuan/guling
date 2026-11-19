// Spec 042 AC12 (ADR-0044): data evidence is rendered only from the data gateway's audit records, never from kernel
// events. `DataEvidence` carries a type brand and a runtime brand (security review L4): only an `EvidenceSource`
// implementation in this module can mint one, and the panel drops anything that was not minted here.
declare const brand: unique symbol;
export type DataEvidence = { readonly [brand]: true; tool: string; at: string; records: readonly { label: string; value: string }[] };

const minted = new WeakSet<object>();

/** Only for EvidenceSource implementations (9.6: the data-gateway audit reader). */
function mint(e: { tool: string; at: string; records: readonly { label: string; value: string }[] }): DataEvidence {
  const out = Object.freeze({ tool: e.tool, at: e.at, records: Object.freeze(e.records.map((r) => Object.freeze({ ...r }))) }) as unknown as DataEvidence;
  minted.add(out);
  return out;
}

export function isDataEvidence(v: unknown): v is DataEvidence {
  return typeof v === 'object' && v !== null && minted.has(v);
}

export interface EvidenceSource {
  forToolCall(sessionId: string, toolCallId: string): Promise<readonly DataEvidence[]>;
}

/** 9.4: there is no data gateway yet; 9.6 replaces this with its audit reader (which calls `mint`). */
export const noEvidence: EvidenceSource = { forToolCall: async () => [] };

/** Test seam: a source answering fixed records, minted like a real one. */
export function fixedEvidence(records: { tool: string; at: string; records: { label: string; value: string }[] }[]): EvidenceSource {
  return { forToolCall: async () => records.map(mint) };
}
