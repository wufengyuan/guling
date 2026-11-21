// Spec 022 design 6 (AC9): adversarial corpus for the egress rules — a generator, never a static file. Every construct
// repeats a short unit up to a target size; each has a variant that hides a synthetic ID number and a synthetic mobile
// number at the very end (B5: still found after megabytes of chain). Synthetic data only.
import { idCardCheckDigit } from '../../src/index.ts';

/** A synthetic 18-digit ID (placeholder region 110000, 1990-01-01) with a valid check digit, not ending in X. */
export const SYNTH_ID = (() => {
  for (let n = 100; ; n++) {
    const body = `11000019900101${n}`;
    const c = idCardCheckDigit(body);
    if (c !== 'X') return body + c;
  }
})();
export const SYNTH_MOBILE = '13912345678';

export interface Construct {
  name: string;
  /** Text of about `size` characters (UTF-16 code units). */
  make(size: number): string;
}

const repeat = (unit: string, size: number) => unit.repeat(Math.max(1, Math.ceil(size / unit.length))).slice(0, size);
/** A unit that ends a chain cleanly before the tail (a letter breaks every chain). */
const TAIL = () => ` 末尾 证件 ${SYNTH_ID} 电话 ${SYNTH_MOBILE} 。`;

const ARABIC_INDIC = (d: number) => String.fromCodePoint(0x0660 + d);
/** 11 / 15 / 18 boundaries: groups whose running totals land exactly on the candidate lengths, all invalid numbers. */
const BOUNDARY = '000-0000-0000-000-000-0000-0000-'; // 3+4+4 = 11, +3+... (zeros never form a valid identifier)

export const CONSTRUCTS: readonly Construct[] = [
  { name: 'one-dash', make: (n) => repeat('1-', n) },
  { name: 'mixed-separators', make: (n) => repeat('1 2-3.4/5 ', n) },
  { name: 'arabic-indic', make: (n) => repeat(`${ARABIC_INDIC(1)}-`, n) },
  { name: 'twelve-dot', make: (n) => repeat('12.', n) },
  { name: 'json-number-array', make: (n) => `[${repeat('1,', n - 2).replace(/,$/, '')}1]` },
  { name: 'clinical', make: (n) => repeat('患者主诉头痛三天，血压 135/85 mmHg，心率 78 次/分，体温 36.8℃。', n) },
  { name: 'digit-run', make: (n) => '1'.repeat(n) },
  { name: 'full-width', make: (n) => repeat('１－', n) },
  { name: 'zero-width', make: (n) => repeat('1\u200b-', n) },
  { name: 'spaced-singles', make: (n) => repeat('1 ', n) },
  // 3.6 C3 (original): an ID-shaped first group followed by endless short groups.
  { name: 'c3-original', make: (n) => `110000 ${repeat('19 ', n - 7)}` },
  // Longest gap that still joins groups (8 separators) for several separator kinds.
  { name: 'max-gap-dash', make: (n) => repeat('1--------', n) },
  { name: 'max-gap-mixed', make: (n) => repeat('1-.~*#/ (', n) },
  { name: 'max-gap-cjk', make: (n) => repeat('1。；，、：！？·', n) },
  // Alternating X check characters (lone X groups and digit-X groups).
  { name: 'alternating-x', make: (n) => repeat('1X-X-', n) },
  { name: 'boundary-11-15-18', make: (n) => repeat(BOUNDARY, n) },
];

/** The construct as plain text, with or without the hidden identifiers at the end. */
export function plain(c: Construct, size: number, tail = false): string {
  const t = tail ? TAIL() : '';
  return c.make(size - t.length) + t;
}

/** The construct inside a nested JSON string (tool call arguments), with or without the tail. */
export function nested(c: Construct, size: number, tail = false): string {
  const t = tail ? TAIL() : '';
  return JSON.stringify({ note: c.make(size - t.length - 16) + t });
}

/** A chat request carrying `text` as one user message. */
export const requestOf = (text: string) => ({ model: 'm', messages: [{ role: 'user', content: text }] });
/** A chat request carrying `json` as tool call arguments. */
export const toolRequestOf = (json: string) => ({ model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: json } }] }] });
