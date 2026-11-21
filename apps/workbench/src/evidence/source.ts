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

/** No source (shared instances, tests): the section stays empty. */
export const noEvidence: EvidenceSource = { forToolCall: async () => [] };

/** Spec 044 AC15: the endpoint's response, as the generated contract types it (kept structural here). */
export interface GatewayEvidenceResponse {
  association: 'tool-name-and-time' | 'session';
  note: string;
  records: readonly { at: string; entryTitle: string; archiveSha256Prefix: string; server: string; tool: string; decision: string; reason: string; level: string; redacted: number; handles: number; undeclared: number; resultBytes: number; durationMs: number }[];
}

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const clean = (v: unknown): string => String(v ?? '').replace(INVISIBLE, '').slice(0, 200);
const DECISION: Record<string, string> = { allow: '放行', redact: '裁剪后放行', deny: '拒绝' };
const ASSOCIATION: Record<string, string> = { 'tool-name-and-time': '按工具名与时间对应', session: '本会话的记录' };

/**
 * Spec 044 AC15: the data gateway's audit reader — the only production `EvidenceSource` (and the only caller of `mint`
 * besides the test seam). Values are third-party or audit text: bidirectional and zero-width characters are removed and
 * every value is bounded. A failure rejects (the panel shows "数据证据暂不可用").
 */
export function gatewayEvidence(fetcher: (sessionId: string, toolCallId: string) => Promise<GatewayEvidenceResponse>): EvidenceSource {
  return {
    forToolCall: async (sessionId, toolCallId) => {
      const r = await fetcher(sessionId, toolCallId);
      return r.records.slice(0, 200).map((x) => mint({
        tool: clean(`${x.server} / ${x.tool}`),
        at: clean(x.at),
        records: [
          { label: '数据插件', value: clean(x.entryTitle) },
          { label: '版本', value: clean(x.archiveSha256Prefix) },
          { label: '服务器与工具', value: clean(`${x.server} / ${x.tool}`) },
          { label: '判定', value: clean(`${DECISION[x.decision] ?? x.decision}${x.decision === 'deny' ? `（${x.reason}）` : ''}`) },
          { label: '数据级别', value: clean(x.level) },
          { label: '裁剪字段', value: clean(x.redacted) },
          { label: '句柄化标识', value: clean(x.handles) },
          { label: '未登记标识', value: clean(x.undeclared) },
          { label: '结果大小', value: clean(`${x.resultBytes} 字节`) },
          { label: '耗时', value: clean(`${x.durationMs} 毫秒`) },
          { label: '对应方式', value: clean(ASSOCIATION[r.association] ?? r.association) },
          { label: '说明', value: clean(r.note) },
        ],
      }));
    },
  };
}

/** Test seam: a source answering fixed records, minted like a real one. */
export function fixedEvidence(records: { tool: string; at: string; records: { label: string; value: string }[] }[]): EvidenceSource {
  return { forToolCall: async () => records.map(mint) };
}
