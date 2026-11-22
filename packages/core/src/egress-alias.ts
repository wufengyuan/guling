// Entity-handle aliases for egress (spec 022 AC8, ADR-0027; R19 (b), REQ-DP-004). On an egress route, after the rules
// and the supervisor, every real handle `h_[a-z2-7]{20}` not next to `[a-z2-7_]` is rewritten to a same-shaped alias:
//   alias  = "h_" + base32(suite HMAC(process alias key, anchor ‖ handle))[0..20]
//   anchor = suite hash(F(tenant) ‖ F(instance) ‖ F(canonical JSON of messages 0..k)), k = first message with a handle,
// F = 4-byte length prefix. The key is random per gateway process and never written anywhere. The outbound bytes are
// then re-checked on a decoded view (security review M8): any real handle, or any 12-character run of a handle's body,
// refuses the request — this also catches handles next to `[a-z2-7_]`, which are never rewritten. Responses are restored
// for the aliases of this request only; anything else that looks like a handle stays as it is (the data plane refuses
// unknown handles). Only egress routes are rewritten; supervisor, audit and metering see real handles.
import type { CryptoSuite } from '@guling/crypto';
import { parseNestedJson } from './review-units.ts';

const HANDLE_TEXT = /h_[a-z2-7]{20}/;
const HANDLE_ANY = /h_[a-z2-7]{20}/g;
const HANDLE_FREE = /(?<![a-z2-7_])h_[a-z2-7]{20}(?![a-z2-7_])/g;
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export const MAX_REQUEST_HANDLES = 2000;

/** Any doubt in rewriting or re-checking (the caller answers 403 egress_check_failed, rule `alias-check`). */
export class AliasCheckFailed extends Error {
  override name = 'AliasCheckFailed';
}

const base32 = (bytes: Uint8Array, chars: number): string => {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
    if (out.length >= chars) break;
  }
  return out;
};

/** Canonical JSON (keys sorted at every level). */
export function sortedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => sortedJson(x === undefined ? null : x)).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).toSorted();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${sortedJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const lengthPrefixed = (parts: string[]): Buffer => Buffer.concat(parts.flatMap((p) => {
  const b = Buffer.from(p, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return [len, b];
}));

/** `\uXXXX` escapes decoded (JSON text inside strings). */
const unescaped = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** A string decoded and normalised: `\uXXXX` escapes, NFKC, format characters and marks removed, lower case. */
const normalisedView = (s: string) => unescaped(s).normalize('NFKC').replace(/[\p{Cf}\p{M}]/gu, '').toLowerCase();

/** The re-check view of one string: the normalised view with separators between letters / digits removed. */
export function recheckView(s: string): string {
  return normalisedView(s).replace(/(?<=[\p{L}\p{N}])[^\p{L}\p{N}]+(?=[\p{L}\p{N}])/gu, '');
}

/** Every string and key of a value, nested JSON text decoded (its strings and the raw text itself). */
function strings(v: unknown, out: string[], depth = 0): void {
  if (depth > 64) throw new AliasCheckFailed('nested too deep');
  if (typeof v === 'string') {
    out.push(v);
    const decoded = v.includes('\\u') ? unescaped(v) : v;
    const parsed = parseNestedJson(decoded);
    if (parsed !== undefined && typeof parsed === 'object') strings(parsed, out, depth + 1);
  } else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (v !== null && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      strings(x, out, depth + 1);
    }
}

export interface AliasRewrite {
  /** The body to forward (a new object; the input is not changed). */
  body: unknown;
  /** alias → real handle, this request only. */
  map: Map<string, string>;
}

export class EgressAliases {
  private readonly suite: CryptoSuite;
  private readonly key: Uint8Array;

  constructor(o: { suite: CryptoSuite; key: Uint8Array }) {
    if (o.key.length < 32) throw new Error('alias key must be at least 32 bytes');
    this.suite = o.suite;
    this.key = o.key;
  }

  /** Anchor of the request: tenant, instance and the canonical prefix up to the first message with a handle. */
  private anchor(tenantId: string, instanceId: string, body: unknown): Buffer | undefined {
    const messages = (body as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(messages)) return undefined;
    const k = messages.findIndex((m) => HANDLE_TEXT.test(JSON.stringify(m) ?? '') || HANDLE_TEXT.test(unescaped(JSON.stringify(m) ?? '')));
    if (k < 0) return undefined;
    return this.suite.hash.digest(lengthPrefixed([tenantId, instanceId, sortedJson(messages.slice(0, k + 1))]));
  }

  private aliasOf(anchor: Buffer, handle: string): string {
    return `h_${base32(this.suite.hmac(this.key, Buffer.concat([anchor, Buffer.from(handle, 'utf8')])), 20)}`;
  }

  /** Rewrites the handles of an egress request body and re-checks the outbound bytes; throws AliasCheckFailed. */
  rewrite(tenantId: string, instanceId: string, body: unknown): AliasRewrite {
    const anchor = this.anchor(tenantId, instanceId, body);
    const map = new Map<string, string>();
    const toAlias = new Map<string, string>();
    const seen = new Set<string>();
    const note = (s: string) => {
      for (const m of s.matchAll(HANDLE_ANY)) seen.add(m[0]);
      if (seen.size > MAX_REQUEST_HANDLES) throw new AliasCheckFailed('too many handles');
    };
    const replace = (s: string): string => {
      note(s);
      if (anchor === undefined) return s;
      return s.replace(HANDLE_FREE, (h) => {
        let a = toAlias.get(h);
        if (a === undefined) {
          a = this.aliasOf(anchor, h);
          if (map.has(a)) throw new AliasCheckFailed('alias collision');
          toAlias.set(h, a);
          map.set(a, h);
        }
        return a;
      });
    };
    const rw = (v: unknown, depth: number): unknown => {
      if (depth > 64) throw new AliasCheckFailed('nested too deep');
      if (typeof v === 'string') {
        const parsed = parseNestedJson(v.includes('\\u') ? unescaped(v) : v);
        if (parsed !== undefined && typeof parsed === 'object' && HANDLE_TEXT.test(unescaped(v))) return JSON.stringify(rw(parsed, depth + 1));
        return replace(v);
      }
      if (Array.isArray(v)) return v.map((x) => rw(x, depth + 1));
      if (v !== null && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) {
          const nk = replace(k);
          if (Object.hasOwn(out, nk)) throw new AliasCheckFailed('key collision');
          out[nk] = rw(x, depth + 1);
        }
        return out;
      }
      return v;
    };
    const out = rw(body, 0);
    // Security review M3: handles written only in a variant form (upper case, full width, zero-width or combining
    // characters, `\u` escapes) are never rewritten — refuse them (they also join the re-check needles).
    const original: string[] = [];
    strings(body, original);
    for (const str of original) {
      for (const m of normalisedView(str).matchAll(HANDLE_ANY)) {
        if (!seen.has(m[0])) {
          seen.add(m[0]);
          throw new AliasCheckFailed('handle in a variant form');
        }
      }
    }
    // Collisions: an alias equal to a real handle of this request.
    for (const a of map.keys()) if (seen.has(a)) throw new AliasCheckFailed('alias equals a real handle');
    this.recheck(out, seen);
    return { body: out, map };
  }

  /** The outbound bytes as the provider would decode them may not contain any real handle or 12-character run of one. */
  private recheck(out: unknown, real: Set<string>): void {
    if (real.size === 0) return;
    const parsed = JSON.parse(JSON.stringify(out)) as unknown;
    const all: string[] = [];
    strings(parsed, all);
    const needles = new Set<string>();
    for (const h of real) {
      const b = h.slice(2);
      for (let i = 0; i + 12 <= b.length; i++) needles.add(b.slice(i, i + 12));
    }
    // Security review L2: one pass per string over its 12-character windows (O(bytes)), not windows × needles.
    for (const s of all) {
      const view = recheckView(s);
      for (let i = 0; i + 12 <= view.length; i++) if (needles.has(view.slice(i, i + 12))) throw new AliasCheckFailed('real handle in outbound request');
    }
  }
}

const restoreText = (s: string, map: ReadonlyMap<string, string>) => (map.size === 0 ? s : s.replace(HANDLE_ANY, (a) => map.get(a) ?? a));

/** One text with the request's aliases restored (e.g. a non-data SSE line). */
export const restoreAliasText = (s: string, map: ReadonlyMap<string, string>): string => restoreText(s, map);

/** Non-streamed response: every string (and key) with the request's aliases restored. */
export function restoreAliases(v: unknown, map: ReadonlyMap<string, string>): unknown {
  if (typeof v === 'string') return restoreText(v, map);
  if (Array.isArray(v)) return v.map((x) => restoreAliases(x, map));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[restoreText(k, map)] = restoreAliases(x, map);
    return out;
  }
  return v;
}

type Delta = { content?: unknown; reasoning_content?: unknown; refusal?: unknown; tool_calls?: unknown };
type ToolCallDelta = { index?: unknown; function?: { name?: unknown; arguments?: unknown } };

/**
 * Streamed response: aliases in `content`, `reasoning_content` and tool call arguments restored even when a chunk
 * boundary cuts one. Per (choice, field) at most 21 characters are held back, and only while they could still start an
 * alias; held text is flushed with the choice's finish_reason or at the end of the stream. Anything unexpected throws
 * (the caller ends the stream).
 */
export class AliasStreamRestorer {
  private readonly map: ReadonlyMap<string, string>;
  private readonly carry = new Map<string, string>();

  constructor(map: ReadonlyMap<string, string>) {
    this.map = map;
  }

  private field(key: string, text: unknown): string {
    if (typeof text !== 'string') throw new Error('stream field is not a string');
    const all = restoreText((this.carry.get(key) ?? '') + text, this.map);
    let hold = 0;
    for (let n = Math.min(21, all.length); n > 0; n--) {
      const tail = all.slice(all.length - n);
      if ([...this.map.keys()].some((a) => a.length > n && a.startsWith(tail))) {
        hold = n;
        break;
      }
    }
    this.carry.set(key, all.slice(all.length - hold));
    return all.slice(0, all.length - hold);
  }

  private flushChoice(index: number, delta: Delta): void {
    for (const [key, text] of this.carry) {
      if (text === '') continue;
      const [ci, kind, tc] = key.split('|');
      if (Number(ci) !== index) continue;
      if (kind === 'content' || kind === 'reasoning_content' || kind === 'refusal') delta[kind] = `${typeof delta[kind] === 'string' ? delta[kind] : ''}${text}`;
      else {
        const field = kind === 'name' ? 'name' : 'arguments';
        const calls = (Array.isArray(delta.tool_calls) ? delta.tool_calls : []) as ToolCallDelta[];
        let call = calls.find((c) => c.index === Number(tc));
        if (call === undefined) calls.push((call = { index: Number(tc), function: {} }));
        const cur = call.function?.[field];
        call.function = { ...call.function, [field]: `${typeof cur === 'string' ? cur : ''}${text}` };
        delta.tool_calls = calls;
      }
      this.carry.set(key, '');
    }
  }

  /** One parsed SSE chunk, restored (a new object). */
  restore(chunk: unknown): unknown {
    if (chunk === null || typeof chunk !== 'object') throw new Error('stream chunk is not an object');
    const c = structuredClone(chunk) as { choices?: unknown };
    if (c.choices === undefined) return c;
    if (!Array.isArray(c.choices)) throw new Error('choices is not an array');
    for (const choice of c.choices as { index?: unknown; delta?: Delta; finish_reason?: unknown }[]) {
      const index = choice.index ?? 0;
      if (typeof index !== 'number' || !Number.isInteger(index)) throw new Error('choice index');
      const d = choice.delta;
      if (d !== undefined) {
        for (const kind of ['content', 'reasoning_content', 'refusal'] as const) if (d[kind] !== undefined && d[kind] !== null) d[kind] = this.field(`${index}|${kind}`, d[kind]);
        if (d.tool_calls !== undefined && d.tool_calls !== null) {
          if (!Array.isArray(d.tool_calls)) throw new Error('tool_calls is not an array');
          for (const t of d.tool_calls as ToolCallDelta[]) {
            const ti = t.index ?? 0;
            if (typeof ti !== 'number' || !Number.isInteger(ti)) throw new Error('tool call index');
            if (t.function?.name !== undefined && t.function.name !== null) t.function.name = this.field(`${index}|name|${ti}`, t.function.name);
            if (t.function?.arguments !== undefined && t.function.arguments !== null) t.function.arguments = this.field(`${index}|args|${ti}`, t.function.arguments);
          }
        }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        choice.delta ??= {};
        this.flushChoice(index, choice.delta);
      }
    }
    return c;
  }

  /** Held text not yet flushed (stream ended without finish_reason): one more chunk, or undefined. */
  flush(): unknown {
    const indexes = new Set([...this.carry].filter(([, t]) => t !== '').map(([k]) => Number(k.split('|')[0])));
    if (indexes.size === 0) return undefined;
    const choices = [...indexes].map((index) => {
      const delta: Delta = {};
      this.flushChoice(index, delta);
      return { index, delta };
    });
    return { object: 'chat.completion.chunk', choices };
  }
}
