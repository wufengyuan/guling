// Rule-based egress check (spec 013, REQ-EGR-002): finds real identifiers anywhere in a request bound for an egress
// model. Results carry rule names and counts only — never the matched text. The supervisor model is step 4.4.
//
// Normalisation (security review H1): NFKC (full-width, mathematical, circled digits), format characters removed
// (zero-width, soft hyphen), every decimal digit of any script mapped to ASCII. Numbers are then read as chains of
// digit groups joined by separators, and only the usual written layouts are combined (e.g. 3-4-4 for a mobile number):
// a number written in groups is found even when another group follows, without sliding windows over long digit runs.

export interface IdentifierFormat {
  name: string;
  pattern: RegExp;
}
export interface EgressHit {
  rule: string;
  count: number;
}

const FORMAT_NAME = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_FORMATS = 20;
const MAX_PATTERN = 200;
const MAX_NESTED_JSON = 1024 * 1024;
const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CHECK = '10X98765432';
/** Characters people put between digit groups. */
const SEP = String.raw`\s\-./_‐-―,，、·:：()（）\[\]【】|+`;
const GROUP = /\d+[Xx]?/g;
const CHAIN = new RegExp(String.raw`\d+[Xx]?(?:[${SEP}]{1,3}\d+[Xx]?)*`, 'g');
/** Layouts (group lengths) in which identifiers are commonly written. */
const LAYOUTS: { rule: 'cn-mobile' | 'cn-id-18' | 'cn-id-15'; groups: number[] }[] = [
  { rule: 'cn-id-18', groups: [18] },
  { rule: 'cn-id-18', groups: [6, 8, 4] },
  { rule: 'cn-id-18', groups: [6, 4, 4, 4] },
  { rule: 'cn-id-15', groups: [15] },
  { rule: 'cn-id-15', groups: [6, 6, 3] },
  { rule: 'cn-mobile', groups: [11] },
  { rule: 'cn-mobile', groups: [3, 4, 4] },
  { rule: 'cn-mobile', groups: [3, 8] },
  { rule: 'cn-mobile', groups: [7, 4] },
];

/** GB 11643 check character for the first 17 digits. */
export function idCardCheckDigit(first17: string): string {
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(first17[i]) * WEIGHTS[i]!;
  return CHECK[sum % 11]!;
}

const validDate = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && y >= 1900 && t.getTime() <= Date.now();
};
const digitsOnly = (s: string) => /^\d+$/.test(s);
const VALID: Record<'cn-mobile' | 'cn-id-18' | 'cn-id-15', (s: string) => boolean> = {
  'cn-id-18': (s) => s.length === 18 && digitsOnly(s.slice(0, 17)) && idCardCheckDigit(s) === s[17]!.toUpperCase() && validDate(Number(s.slice(6, 10)), Number(s.slice(10, 12)), Number(s.slice(12, 14))),
  'cn-id-15': (s) => s.length === 15 && digitsOnly(s) && validDate(1900 + Number(s.slice(6, 8)), Number(s.slice(8, 10)), Number(s.slice(10, 12))),
  'cn-mobile': (s) => s.length === 11 && /^1[3-9]\d{9}$/.test(s),
};

/** The ASCII digit for any Unicode decimal digit (Nd digits come in contiguous runs 0–9). */
function asciiDigit(ch: string): string {
  const cp = ch.codePointAt(0)!;
  let zero = cp;
  for (let i = 0; i < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1)); i++) zero--;
  return String(cp - zero);
}

/** NFKC, format characters removed, digits of every script to ASCII. */
export function normaliseText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/(?![0-9])\p{Nd}/gu, asciiDigit);
}

/** Deployment-registered identifier formats (IDENTIFIER_FORMATS); anything malformed throws (refuse to start). */
export function compileFormats(list: unknown): IdentifierFormat[] {
  if (!Array.isArray(list) || list.length > MAX_FORMATS) throw new Error(`identifier formats: an array of at most ${MAX_FORMATS}`);
  return list.map((f: unknown) => {
    const { name, pattern, ignoreCase } = (f ?? {}) as { name?: unknown; pattern?: unknown; ignoreCase?: unknown };
    if (typeof name !== 'string' || !FORMAT_NAME.test(name)) throw new Error(`identifier format: bad name ${String(name)}`);
    if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_PATTERN) throw new Error(`identifier format ${name}: bad pattern`);
    if (ignoreCase !== undefined && typeof ignoreCase !== 'boolean') throw new Error(`identifier format ${name}: ignoreCase must be a boolean`);
    const re = new RegExp(pattern, ignoreCase ? 'giu' : 'gu');
    if (re.test('')) throw new Error(`identifier format ${name}: matches the empty string`);
    return { name, pattern: re };
  });
}

function count(re: RegExp, text: string): number {
  re.lastIndex = 0;
  let n = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    n++;
    if (m[0] === '') re.lastIndex++;
  }
  return n;
}

/** Built-in rules over the digit-group chains of one (normalised) text. */
function scanChains(text: string, add: (rule: string, n: number) => void): void {
  CHAIN.lastIndex = 0;
  for (let m = CHAIN.exec(text); m !== null; m = CHAIN.exec(text)) {
    // A country prefix (+86 / 0086 / 86) written as its own group, or glued to a mobile number, is dropped.
    let groups: string[] = m[0].match(GROUP) ?? [];
    groups = groups.flatMap((g) => (/^(?:0086|86)1[3-9]\d{9}$/.test(g) ? [g.slice(g.length - 11)] : [g]));
    let i = 0;
    while (i < groups.length) {
      if (groups[i] === '86' || groups[i] === '0086') {
        i++;
        continue;
      }
      const hit = LAYOUTS.find((l) => {
        if (i + l.groups.length > groups.length) return false;
        const parts = groups.slice(i, i + l.groups.length);
        // Only the last group of an ID may end in X; every group must have exactly the layout's length.
        if (!parts.every((p, k) => p.length === l.groups[k] && (k === parts.length - 1 || digitsOnly(p)))) return false;
        return VALID[l.rule](parts.join(''));
      });
      if (hit === undefined) {
        i++;
        continue;
      }
      add(hit.rule === 'cn-mobile' ? 'cn-mobile' : 'cn-id', 1);
      i += hit.groups.length;
    }
  }
}

/** Separators and format characters between letters / digits removed: `SYN 1234-5678` → `SYN12345678`. */
// After normalisation letters and digits of identifiers are ASCII: an ASCII class keeps this cheap on large requests.
const STRIP = new RegExp(String.raw`(?<=[A-Za-z0-9])[${SEP}]{1,3}(?=[A-Za-z0-9])`, 'g');
const stripped = (text: string) => text.replace(STRIP, '');
/** `\uXXXX` escapes (JSON text inside strings, e.g. tool call arguments) decoded. */
const unescaped = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Scans every string, number and object key in the request body (nested JSON text included). */
export function scanRequest(body: unknown, formats: IdentifierFormat[]): EgressHit[] {
  const totals = new Map<string, number>();
  const add = (rule: string, n: number) => {
    if (n > 0) totals.set(rule, (totals.get(rule) ?? 0) + n);
  };
  const scan = (raw: string) => {
    const decoded = raw.includes('\\u') ? unescaped(raw) : raw;
    const text = normaliseText(decoded);
    scanChains(text, add);
    // Registered formats: on the text and on the separator-free view; per format the larger count.
    const flat = stripped(text);
    for (const f of formats) add(f.name, Math.max(count(f.pattern, text), flat === text ? 0 : count(f.pattern, flat)));
  };
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      // JSON text inside a string (tool call arguments): scan its parsed values (escapes decoded), not the raw text.
      const t = v.trim();
      if ((t.startsWith('{') || t.startsWith('[')) && t.length <= MAX_NESTED_JSON) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(t);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) return walk(parsed);
      }
      scan(v);
    } else if (typeof v === 'number') scan(String(v));
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        scan(k);
        walk(x);
      }
  };
  walk(body);
  return [...totals].map(([rule, n]) => ({ rule, count: n }));
}
