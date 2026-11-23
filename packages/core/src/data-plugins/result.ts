// Result processing of a data tool call (spec 044 design 2.5, AC13, ADR-0046 M3). Fields decide: JSON parts are
// processed field by field; non-JSON parts are dropped whenever a JSON part exists or the tool declares fields, and are
// processed as text only for `resultFormat: 'text'` tools (≤ L1, no field declarations). Numbers are parsed losslessly:
// a mantissa of ≥ 12 significant digits or an integer beyond the safe range counts as an identifier and is redacted at L3.
// Undeclared identifier detection runs over every string value, every object key and every number.
import type { IdentifierFormat } from '../egress-guard.ts';
import { neutraliseMarkers, neutraliseValue } from '../executor-ledger.ts';
import { redact, type DataLevel, type LeafHook } from '../tool-policy.ts';
import { sensitiveFindings } from '../workspace.ts';
import type { DataToolDescriptor } from './confirmation.ts';

export const REDACTED_L3 = '[已裁剪：L3]';
export const MAX_JSON_PART_BYTES = 256 * 1024;
export const MAX_CONTENT_PARTS = 64;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;
/** Placeholder of a long number outside an identifier path (never produced by JSON text itself: starts with U+0000). */
const LONG_MARK = '\u0000guling-long-number';

export interface RawDataResult {
  content?: unknown;
  /** The runner hands structuredContent back as its raw JSON text (lossless numbers). */
  structuredContentText?: string;
  structuredContent?: unknown;
  isError?: boolean;
}

export type ProcessedDataResult =
  | { value: unknown; text: string; redacted: number; handles: number; undeclared: Record<string, number>; dropped: number; isError: false }
  | { isError: true; text: string; dropped: number }
  | { refused: string };

class LongNumber {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

/** Significant digits of a number's mantissa (digits before any exponent, without the point and leading zeros). */
export function mantissaDigits(source: string): number {
  const mantissa = source.replace(/^-/, '').split(/[eE]/)[0] ?? '';
  return mantissa.replace('.', '').replace(/^0+/, '').length;
}

/** A number literal treated as an identifier (security M5). */
export function isLongNumber(source: string): boolean {
  if (mantissaDigits(source) >= 12) return true;
  if (/^-?\d+$/.test(source)) return !Number.isSafeInteger(Number(source));
  return false;
}

/** `JSON.parse` keeping long numbers as `LongNumber` (their source text) — Node 24 reviver `context.source`. */
export function parseLossless(text: string): unknown {
  return JSON.parse(text, function (_key, value, context?: { source?: string }) {
    if (typeof value === 'number' && context?.source !== undefined && isLongNumber(context.source)) return new LongNumber(context.source);
    return value;
  });
}

const KEY = /^[A-Za-z0-9_-]+$/;

/** Identifier paths keep a long number as its exact digits (a handle source); elsewhere it becomes the long-number mark. */
function unwrapLong(node: unknown, path: string | null, ids: ReadonlySet<string>, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new TooLarge();
  if (node instanceof LongNumber) return path !== null && ids.has(path) ? node.source : LONG_MARK;
  if (Array.isArray(node)) return node.map((x) => unwrapLong(x, path === null ? null : `${path}[]`, ids, depth + 1));
  if (node !== null && typeof node === 'object') {
    const child = (k: string) => (path === null || !KEY.test(k) ? null : path === '' ? k : `${path}.${k}`);
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, unwrapLong(v, child(k), ids, depth + 1)]));
  }
  return node;
}

class TooLarge extends Error {}

function hitsOf(text: string, formats: readonly IdentifierFormat[]): string[] {
  const out = sensitiveFindings(text);
  for (const f of formats) {
    f.pattern.lastIndex = 0;
    if (f.pattern.test(text)) out.push(f.name);
  }
  return out;
}

/** Undeclared identifier scan (design 2.5 step 4): value hit → that value at L3; key hit → the whole object at L3. */
function undeclaredScan(value: unknown, formats: readonly IdentifierFormat[], counts: Record<string, number>): unknown {
  let nodes = 0;
  const count = (rules: string[]) => {
    for (const r of rules) counts[r] = (counts[r] ?? 0) + 1;
  };
  const walk = (node: unknown, depth: number): unknown => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new TooLarge();
    if (node === LONG_MARK) {
      count(['long-number']);
      return REDACTED_L3;
    }
    if (typeof node === 'string') {
      const h = hitsOf(node, formats);
      if (h.length === 0) return node;
      count(h);
      return REDACTED_L3;
    }
    if (typeof node === 'number') {
      const h = hitsOf(String(node), formats);
      if (h.length === 0) return node;
      count(h);
      return REDACTED_L3;
    }
    if (Array.isArray(node)) return node.map((x) => walk(x, depth + 1));
    if (node !== null && typeof node === 'object') {
      const entries = Object.entries(node as Record<string, unknown>);
      for (const [k] of entries) {
        const h = hitsOf(k, formats);
        if (h.length > 0) {
          count(h);
          return REDACTED_L3;
        }
      }
      return Object.fromEntries(entries.map(([k, v]) => [k, walk(v, depth + 1)]));
    }
    return node;
  };
  return walk(value, 0);
}

/** Objects with a key outside `KEY` become REDACTED_L3 (counted as `key-shape`). */
function unsafeKeys(value: unknown, counts: Record<string, number>, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new TooLarge();
  if (Array.isArray(value)) return value.map((x) => unsafeKeys(x, counts, depth + 1));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.some(([k]) => !KEY.test(k))) {
      counts['key-shape'] = (counts['key-shape'] ?? 0) + 1;
      return REDACTED_L3;
    }
    return Object.fromEntries(entries.map(([k, v]) => [k, unsafeKeys(v, counts, depth + 1)]));
  }
  return value;
}

const fieldsDeclared = (t: DataToolDescriptor) =>
  Object.keys(t.identifiers ?? {}).length > 0 || Object.keys(t.fieldLevels ?? {}).length > 0 || Object.keys(t.handleParams ?? {}).length > 0;

/**
 * Processes one raw result (design 2.5). `handle` turns an identifier into a handle (namespace `dp-<install>`); it may
 * throw (the caller refuses). Errors carry no text: an `isError` result is the fixed hidden-error text.
 */
/**
 * Spec 024 AC27: every string value, key and text part has U+27E6 / U+27E7 neutralised first (every session: markers only
 * ever come from the data plane); `leaf` (executors) marks L3 leaves and stages ledger values, see `redact`.
 */
export function processDataResult(raw: RawDataResult, tool: DataToolDescriptor, allowed: DataLevel, ctx: { handle?: (type: string, raw: string) => string; formats: readonly IdentifierFormat[]; maxJsonBytes?: number; leaf?: LeafHook }): ProcessedDataResult {
  const maxJson = ctx.maxJsonBytes ?? MAX_JSON_PART_BYTES;
  const content = Array.isArray(raw.content) ? raw.content : [];
  if (content.length > MAX_CONTENT_PARTS) return { refused: '结果过大' };
  if (raw.isError === true) return { isError: true, text: '工具返回错误（详情已隐藏）', dropped: content.length };
  const format = tool.data.resultFormat;
  const jsonTexts: string[] = [];
  const texts: string[] = [];
  let dropped = 0;
  if (typeof raw.structuredContentText === 'string') jsonTexts.push(raw.structuredContentText);
  else if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
    try {
      jsonTexts.push(JSON.stringify(raw.structuredContent));
    } catch {
      dropped++;
    }
  }
  const nonJson: string[] = [];
  for (const part of content) {
    const p = part !== null && typeof part === 'object' ? (part as { type?: unknown; text?: unknown; resource?: { text?: unknown; blob?: unknown } }) : undefined;
    if (p?.type === 'text' && typeof p.text === 'string') {
      if (format === 'json-text') {
        if (Buffer.byteLength(p.text) <= maxJson) {
          try {
            parseLossless(p.text);
            jsonTexts.push(p.text);
            continue;
          } catch {
            // unparseable json-text part: dropped below
          }
        }
        dropped++;
        continue;
      }
      nonJson.push(neutraliseMarkers(p.text));
    } else if (p?.type === 'resource' && p.resource !== null && typeof p.resource === 'object' && typeof p.resource.text === 'string' && p.resource.blob === undefined) {
      nonJson.push(neutraliseMarkers(p.resource.text));
    } else dropped++; // blob, image, audio, resource_link, unknown types
  }
  const hasJson = jsonTexts.length > 0;
  // Security H1: only `text` tools (≤ L1, no field declarations) ever process text, and never next to a JSON part.
  if (format === 'text' && !hasJson && !fieldsDeclared(tool)) texts.push(...nonJson);
  else dropped += nonJson.length;
  if (fieldsDeclared(tool) && !hasJson) return { refused: '结果无法按字段裁剪' };
  const counts: Record<string, number> = {};
  let redacted = 0;
  let handles = 0;
  const handle = ctx.handle === undefined ? undefined : (type: string, value: string) => {
    handles++;
    return ctx.handle!(type, value);
  };
  const ids = new Set(Object.keys(tool.identifiers ?? {}));
  const values: unknown[] = [];
  try {
    for (const t of jsonTexts) {
      if (Buffer.byteLength(t) > maxJson) return { refused: '结果过大' };
      let parsed: unknown;
      try {
        parsed = parseLossless(t);
      } catch {
        dropped++;
        continue;
      }
      const prepared = neutraliseValue(unwrapLong(parsed, '', ids));
      const r = redact(prepared, tool, allowed, handle, ctx.leaf);
      redacted += r.redacted;
      // R166 (spec 024 review L9, batch B): an executor's confirmed-L3 result — an object key outside the declarable key
      // shape could carry an L3 value no marker covers: the whole object is redacted instead.
      const keyed = ctx.leaf !== undefined && allowed === 'L3' ? unsafeKeys(r.value, counts) : r.value;
      values.push(undeclaredScan(keyed, ctx.formats, counts));
    }
  } catch (error) {
    if (error instanceof TooLarge) return { refused: '结果过大' };
    throw error;
  }
  if (fieldsDeclared(tool) && values.length === 0) return { refused: '结果无法按字段裁剪' };
  let value: unknown;
  let text: string;
  if (values.length > 0) {
    value = values.length === 1 ? values[0] : values;
    text = JSON.stringify(value);
  } else {
    const shown = texts.map((t) => {
      const h = hitsOf(t, ctx.formats);
      if (h.length === 0) return t;
      for (const r of h) counts[r] = (counts[r] ?? 0) + 1;
      return REDACTED_L3;
    });
    value = shown.join('\n');
    text = shown.join('\n');
  }
  const undeclared = Object.values(counts).reduce((a, b) => a + b, 0);
  return { value, text, redacted: redacted + undeclared, handles, undeclared: counts, dropped, isError: false };
}
