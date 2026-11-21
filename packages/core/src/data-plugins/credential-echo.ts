// Credential echo check (spec 044 design 2.6, AC8, ADR-0046 M2): shared by the data runner and the tests. A credential
// (≥ 8 bytes) is looked for verbatim and in its encoded forms — standard base64 and base64url at all three byte
// alignments, lower / upper hex, two URL escapings and full JSON \uXXXX escaping — in every input string (the raw
// JSON-RPC lines, every decoded string and key). Any hit voids the whole response.

export const MIN_SECRET_BYTES = 8;

function b64Fragments(secret: Buffer): string[] {
  const out: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    // Prefix `shift` unknown bytes: the stable characters start after the first full group touching the secret.
    const padded = Buffer.concat([Buffer.alloc(shift), secret]);
    const enc = padded.toString('base64');
    // Characters that depend only on secret bytes: skip the first 4-char group when shifted, drop the last group.
    const start = shift === 0 ? 0 : 4;
    const usable = Math.floor((padded.length) / 3) * 4;
    const frag = enc.slice(start, usable);
    if (frag.length >= 8) {
      out.push(frag);
      out.push(frag.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return out;
}

const urlEncodeAll = (s: Buffer) => Array.from(s, (b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('');
const jsonEscapeAll = (text: string) => Array.from(text, (ch) => {
  const code = ch.codePointAt(0)!;
  if (code > 0xffff) {
    const hi = Math.floor((code - 0x10000) / 0x400) + 0xd800;
    const lo = ((code - 0x10000) % 0x400) + 0xdc00;
    return `\\u${hi.toString(16).padStart(4, '0')}\\u${lo.toString(16).padStart(4, '0')}`;
  }
  return `\\u${code.toString(16).padStart(4, '0')}`;
}).join('');

/** Every fingerprint of one secret (lower-cased variants are matched case-insensitively where the encoding allows). */
export function secretFingerprints(secret: Buffer): { exact: string[]; caseless: string[] } {
  if (secret.length < MIN_SECRET_BYTES) return { exact: [], caseless: [] };
  const text = secret.toString('utf8');
  const exact = new Set<string>([text, ...b64Fragments(secret), encodeURIComponent(text), urlEncodeAll(secret), urlEncodeAll(secret).toLowerCase(), jsonEscapeAll(text), jsonEscapeAll(text).toUpperCase().replace(/\\U/g, '\\u')]);
  const caseless = new Set<string>([secret.toString('hex')]);
  return { exact: [...exact].filter((x) => x.length >= MIN_SECRET_BYTES), caseless: [...caseless] };
}

/** True when any input string contains any secret in any listed form. */
export function credentialEchoes(strings: Iterable<string>, secrets: readonly Buffer[]): boolean {
  const prints = secrets.map(secretFingerprints);
  const exact = prints.flatMap((p) => p.exact);
  const caseless = prints.flatMap((p) => p.caseless);
  if (exact.length === 0 && caseless.length === 0) return false;
  for (const s of strings) {
    if (typeof s !== 'string' || s.length < MIN_SECRET_BYTES) continue;
    for (const f of exact) if (s.includes(f)) return true;
    if (caseless.length > 0) {
      const lower = s.toLowerCase();
      for (const f of caseless) if (lower.includes(f)) return true;
    }
  }
  return false;
}

/** Upper bound on the values and keys one echo walk visits (security review L6); beyond it the walk throws. */
export const ECHO_WALK_MAX_NODES = 1_000_000;

export class EchoWalkLimitError extends Error {
  constructor() {
    super('echo walk limit');
  }
}

/**
 * Every string value and key of a JSON value (security review L6): iterative (no recursion, no depth cap, so nothing deep
 * escapes the check); more than ECHO_WALK_MAX_NODES nodes throws EchoWalkLimitError — callers treat it as bad output.
 */
export function* stringsOf(value: unknown): Generator<string> {
  const stack: unknown[] = [value];
  let nodes = 0;
  while (stack.length > 0) {
    if (++nodes > ECHO_WALK_MAX_NODES) throw new EchoWalkLimitError();
    const v = stack.pop();
    if (typeof v === 'string') yield v;
    else if (typeof v === 'number' || typeof v === 'bigint') yield String(v);
    else if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
    else if (v !== null && typeof v === 'object') {
      const entries = Object.entries(v);
      for (let i = entries.length - 1; i >= 0; i--) {
        stack.push(entries[i]![1]);
        stack.push(entries[i]![0]);
      }
    }
  }
}
