// Spec 024 AC9 / AC22 (ADR-0029, ADR-0044): sealing an executor's result before it reaches the parent session. The mode
// comes from `allowedExecutorReturnModes` only (a personal-instance parent gets C, whatever the policy flag says); any
// exception is `refused/unavailable`. The audit carries the mode and counts, never text.
import type { AuditSink } from './audit.ts';
import { L3_CLOSE, L3_OPEN, normaliseText, scanRequest, type IdentifierFormat } from './egress-guard.ts';
import { compactView, type ExecutorLedger, type LedgerEntry } from './executor-ledger.ts';
import { routeInDomain, type BackendDomains, type CatalogDomainRow } from './model-domain.ts';
import { allowedExecutorReturnModes, type InstanceClass, type ReturnMode } from './personal-instances.ts';
import type { InputGuard } from './tool-bus.ts';

export const SEAL_TEXT_MAX = 4000;
export const SEAL_RAW_MAX_BYTES = 64 * 1024;
const MAX_ROWS = 50;
const MAX_KEYS = 16;
export const REDACTED_TEXT = '〔已隐去〕';

export type SealRefusal = 'unverifiable' | 'residual-l3' | 'identifier' | 'injection' | 'structured-invalid' | 'unavailable' | 'not-found';
export type SealOutcome =
  | { status: 'sealed'; mode: ReturnMode; text: string; replaced: number; truncated: boolean; rows?: number }
  | { status: 'refused'; reason: SealRefusal };

/** What sealing reads about an executor (RLS: the caller's tenant only). */
export interface ExecutorSealContext {
  status: string;
  childSessionId: string;
  parentSessionId: string;
  memberId: string;
  spaceId: string;
  instanceId: string;
  unverifiable: boolean;
  l3Served: boolean;
  ledgerEpoch: string | null;
  /** Class of the parent session's instance. */
  parentInstanceClass: InstanceClass | null;
  /** The parent's model route now (preset routes or the space's `modelRoute`), and the catalog rows it names. */
  route: { orchestrator?: string; executor?: string };
  catalog: ReadonlyMap<string, CatalogDomainRow>;
}

export interface ExecutorSealStore {
  context(tenantId: string, executorId: string): Promise<ExecutorSealContext | undefined>;
}

/** Fixed Chinese texts of a refusal (delivered as `未能返回结果：<text>`). */
export const SEAL_REFUSAL_TEXT: Record<SealRefusal, string> = {
  unverifiable: '执行者状态无法核验',
  'residual-l3': '结果中残留高敏数据',
  identifier: '结果中含身份证号、手机号等标识',
  injection: '结果含疑似指令注入',
  'structured-invalid': '结果不符合结构化格式',
  unavailable: '服务暂不可用',
  'not-found': '执行者不存在或已结束',
};

const stripFences = (t: string) => t.trim().replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();

/** Strict JSON (RFC 8259) that refuses duplicate object keys; throws on anything else. Depth ≤ 8. */
export function parseNoDuplicates(text: string): unknown {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) throw new Error('unterminated string');
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (depth: number): unknown => {
    if (depth > 8) throw new Error('too deep');
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const out: Record<string, unknown> = {};
      ws();
      if (text[i] === '}') return (i++, out);
      for (;;) {
        ws();
        if (text[i] !== '"') throw new Error('key expected');
        const k = str();
        if (Object.hasOwn(out, k)) throw new Error('duplicate key');
        ws();
        if (text[i++] !== ':') throw new Error('colon expected');
        Object.defineProperty(out, k, { value: value(depth + 1), enumerable: true, configurable: true, writable: true });
        ws();
        if (text[i] === ',') (i++);
        else if (text[i] === '}') return (i++, out);
        else throw new Error('object');
      }
    }
    if (ch === '[') {
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === ']') return (i++, out);
      for (;;) {
        out.push(value(depth + 1));
        ws();
        if (text[i] === ',') (i++);
        else if (text[i] === ']') return (i++, out);
        else throw new Error('array');
      }
    }
    if (ch === '"') return str();
    const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (m === null) throw new Error('value');
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const v = value(0);
  ws();
  if (i !== text.length) throw new Error('trailing');
  return v;
}

/** Mode C (AC9): only `{ "rows": [ { field: value } ] }` with keys and values the executor actually received. */
export function checkStructured(raw: string, releasable: ReadonlyMap<string, ReadonlySet<string>>): { ok: true; text: string; rows: number; truncated: boolean } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = parseNoDuplicates(stripFences(raw));
  } catch {
    return { ok: false };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const top = Object.keys(parsed);
  if (top.length !== 1 || top[0] !== 'rows') return { ok: false };
  const rows = (parsed as { rows: unknown }).rows;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return { ok: false };
  const out: Record<string, string | number | boolean>[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return { ok: false };
    const entries = Object.entries(row as Record<string, unknown>);
    if (entries.length > MAX_KEYS) return { ok: false };
    const clean: Record<string, string | number | boolean> = {};
    for (const [k, v] of entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (!(typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))) return { ok: false };
      const allowed = releasable.get(k);
      if (allowed === undefined || !allowed.has(String(v))) return { ok: false };
      clean[k] = v;
    }
    out.push(clean);
  }
  // Re-serialised by the data plane (keys sorted, no indentation); truncated by rows.
  let kept = out;
  let text = JSON.stringify({ rows: kept });
  let truncated = false;
  while (text.length > SEAL_TEXT_MAX && kept.length > 0) {
    kept = kept.slice(0, -1);
    truncated = true;
    text = JSON.stringify({ rows: kept, truncated: true });
  }
  return { ok: true, text, rows: kept.length, truncated };
}

/** Mode B / B2 steps 1–3: replace ledger values (longest first) on the normalised view, drop markers, check residues. */
export function replaceLedgerValues(raw: string, ledger: LedgerEntry): { ok: true; text: string; replaced: number } | { ok: false } {
  let text = normaliseText(raw);
  let replaced = 0;
  const values = [...ledger.l3.values()].toSorted((a, b) => b.length - a.length);
  for (const v of values) {
    const parts = text.split(v);
    if (parts.length > 1) {
      replaced += parts.length - 1;
      text = parts.join(REDACTED_TEXT);
    }
  }
  text = text.split(L3_OPEN).join('').split(L3_CLOSE).join('');
  const compact = compactView(text);
  for (const c of ledger.l3.keys()) if (compact.includes(c)) return { ok: false };
  return { ok: true, text, replaced };
}

const truncateText = (text: string): { text: string; truncated: boolean } => (text.length > SEAL_TEXT_MAX ? { text: `${text.slice(0, SEAL_TEXT_MAX - 5)}（已截断）`, truncated: true } : { text, truncated: false });

export class ExecutorSealService {
  private readonly d: {
    store: ExecutorSealStore;
    ledger: ExecutorLedger;
    epoch: string;
    guard: InputGuard;
    formats: IdentifierFormat[];
    backends: BackendDomains;
    audit: AuditSink;
    l3FreeTextToEgressParent: boolean;
    log?: (e: Record<string, unknown>) => void;
  };

  constructor(deps: ExecutorSealService['d']) {
    this.d = deps;
  }

  /** The whole seal (design "封装"): never throws; every failure is a refusal. */
  async seal(tenantId: string, executorId: string, rawText: string): Promise<SealOutcome> {
    let ctx: ExecutorSealContext | undefined;
    try {
      ctx = await this.d.store.context(tenantId, executorId);
    } catch {
      this.d.ledger.drop(tenantId, executorId);
      return { status: 'refused', reason: 'unavailable' };
    }
    if (ctx === undefined || ctx.status !== 'sealing') return { status: 'refused', reason: 'not-found' };
    let outcome: SealOutcome;
    try {
      outcome = await this.sealChecked(tenantId, executorId, ctx, rawText);
    } catch (error) {
      this.d.log?.({ level: 'alert', event: 'executor.seal-error', tenantId, executorId, error: error instanceof Error ? error.name : 'unknown' });
      outcome = { status: 'refused', reason: 'unavailable' };
    }
    this.d.ledger.drop(tenantId, executorId);
    try {
      await this.d.audit.record(
        outcome.status === 'sealed'
          ? { type: 'executor.result-sealed', tenantId, actor: 'system', target: ctx.childSessionId, after: { executorId, mode: outcome.mode, replaced: outcome.replaced, truncated: outcome.truncated, ...(outcome.rows === undefined ? {} : { rows: outcome.rows }) } }
          : { type: 'executor.result-refused', tenantId, actor: 'system', target: ctx.childSessionId, after: { executorId, reason: outcome.reason } },
      );
    } catch {
      return { status: 'refused', reason: 'unavailable' };
    }
    return outcome;
  }

  private async sealChecked(tenantId: string, executorId: string, ctx: ExecutorSealContext, rawText: string): Promise<SealOutcome> {
    if (ctx.unverifiable) return { status: 'refused', reason: 'unverifiable' };
    if (Buffer.byteLength(rawText, 'utf8') > SEAL_RAW_MAX_BYTES) return { status: 'refused', reason: 'unavailable' };
    const ledger = this.d.ledger.take(tenantId, executorId);
    if (ctx.l3Served && (ctx.ledgerEpoch !== this.d.epoch || ledger === undefined)) return { status: 'refused', reason: 'unverifiable' };
    if (ctx.parentInstanceClass === null) return { status: 'refused', reason: 'unavailable' };
    const modes = allowedExecutorReturnModes(ctx.parentInstanceClass, { handedL3: ctx.l3Served, parentRouteDomainOnly: routeInDomain(ctx.route, ctx.catalog, this.d.backends), l3FreeTextToEgressParent: this.d.l3FreeTextToEgressParent });
    const mode = modes[0]!;
    const review = { tenantId, spaceId: ctx.spaceId, instanceId: ctx.instanceId };
    const screen = async (text: string): Promise<SealRefusal | undefined> => {
      if (scanRequest(text, this.d.formats).length > 0) return 'identifier';
      let g: Awaited<ReturnType<InputGuard['inspect']>>;
      try {
        g = await this.d.guard.inspect(text, review);
      } catch {
        return 'unavailable';
      }
      if (g.tooLarge === true) return 'unavailable';
      return g.hits.length > 0 ? 'injection' : undefined;
    };
    if (mode === 'C') {
      const s = checkStructured(rawText, ledger?.releasable ?? new Map());
      if (!s.ok) return { status: 'refused', reason: 'structured-invalid' };
      if (scanRequest(s.text, this.d.formats).length > 0) return { status: 'refused', reason: 'identifier' };
      return { status: 'sealed', mode, text: s.text, replaced: 0, truncated: s.truncated, rows: s.rows };
    }
    if (mode === 'A') {
      const refused = await screen(rawText);
      if (refused !== undefined) return { status: 'refused', reason: refused };
      const t = truncateText(rawText.trim());
      return { status: 'sealed', mode, text: t.text, replaced: 0, truncated: t.truncated };
    }
    // B / B2.
    const r = replaceLedgerValues(rawText, ledger!);
    if (!r.ok) return { status: 'refused', reason: 'residual-l3' };
    const refused = await screen(r.text);
    if (refused !== undefined) return { status: 'refused', reason: refused };
    const t = truncateText(r.text.trim());
    return { status: 'sealed', mode, text: mode === 'B' ? `${L3_OPEN}${t.text}${L3_CLOSE}` : t.text, replaced: r.replaced, truncated: t.truncated };
  }
}
