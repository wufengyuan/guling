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
/**
 * Digit groups joined by short runs of anything that is not a letter or a digit (security review 3.6 H1: an allow-list
 * of separators let `。`, `；`, `−`, `#`, control characters … through). A letter ends a chain — Chinese text around a
 * number, `SYN`, an extension `x123` — except a check character X right after the digits.
 */
const NON_ALNUM = String.raw`[^\p{L}\p{N}]`;
// A check character X ends an ID: it may be followed by Chinese text (`…005X的患者`, review 3.6 N1), not by an ASCII
// letter or digit (an extension `x123` ends the chain at the digits).
const X_CHECK = String.raw`[Xx](?![0-9A-Za-z])`;
const CHAIN = new RegExp(String.raw`\d+(?:${X_CHECK})?(?:${NON_ALNUM}{1,8}(?:\d+(?:${X_CHECK})?|${X_CHECK}))*`, 'gu');
/** Groups and the separators between them. */
const TOKEN = /\d+[Xx]?|[Xx]|[^\dXx]+/g;
/**
 * Private-range IPv4 addresses (10/8, 172.16/12, 192.168/16, 127/8) are not read as digit groups (review M2: tool
 * results are full of them); a port stays a group of its own. Public addresses are read like any other numbers
 * (review N4: excluding them made every mobile number writable as an address).
 */
const PRIVATE_IPV4 = /(?<![\d.])(?:10|127|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2,3}(?![\d.])/g;
type IdRule = 'cn-mobile' | 'cn-id-18' | 'cn-id-15';
/** Layouts (group lengths) in which identifiers are commonly written; read across any separators. */
const LAYOUTS: Record<IdRule, number[][]> = {
  'cn-mobile': [[3, 4, 4], [3, 8], [7, 4], [4, 4, 3], [5, 6], [3, 3, 5]],
  'cn-id-18': [[6, 8, 4], [6, 12], [6, 4, 4, 4], [6, 4, 2, 2, 4], [4, 4, 4, 4, 2], [6, 6, 6], [3, 3, 4, 4, 4], [9, 9]],
  'cn-id-15': [[6, 6, 3], [6, 2, 2, 2, 3], [5, 5, 5]],
};
/** Separators that make a run of numbers a list or a time, not one number written in pieces. */
const LIST_SEP = /[:,、;]/;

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

/** Control characters other than tab and line breaks (NUL, NEL, …). */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
/** Invisible characters that are not format characters: combining marks, Hangul and Braille fillers (spec 015). */
const INVISIBLE = /[\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u2800]/gu;

/**
 * Compatibility-decomposed (so a combining mark composed onto a letter, `N` + U+0307 → `Ṅ`, comes apart), format and
 * other invisible characters removed, recomposed (NFKC), digits of every script to ASCII. Detection only.
 */
export function normaliseText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{Cf}/gu, '')
    .replace(INVISIBLE, '')
    // Control characters other than tab and line breaks (NUL, NEL, …) are invisible too (review H1).
    .replace(CONTROL, '')
    .normalize('NFKC')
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

/**
 * Spec 041 AC25: digest of a deployment's registered formats (sorted by name, `{ name, pattern, ignoreCase }` as JSON),
 * compared between the server (intake) and the model gateway (health). Validates like compileFormats.
 */
export function identifierFormatsDigest(list: unknown, sha256: (text: string) => string): string {
  compileFormats(list);
  const norm = (list as { name: string; pattern: string; ignoreCase?: boolean }[]).map((f) => ({ name: f.name, pattern: f.pattern, ignoreCase: f.ignoreCase === true })).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256(JSON.stringify(norm));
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
  // A dotted address with a port is read as one dotted run (`139.1.2.3:45678`, review N4): the port is not a time.
  const view = text.replace(PRIVATE_IPV4, ' ip ').replace(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(?![\d.])/g, '$1.$2');
  CHAIN.lastIndex = 0;
  for (let m = CHAIN.exec(view); m !== null; m = CHAIN.exec(view)) {
    // groups[k] and seps[k] = the separator before groups[k] ('' for the first group, and between a country prefix
    // glued to a mobile number or its first group — `+86139 1234 5678` — and the rest).
    const groups: string[] = [];
    const seps: string[] = [];
    let pending = '';
    for (const t of m[0].match(TOKEN) ?? []) {
      if (!/^\d|^[Xx]$/.test(t) && !/^\d+[Xx]$/.test(t)) {
        pending = t;
        continue;
      }
      const glued = /^(0086|86)(1[3-9]\d{1,9})$/.exec(t);
      if (glued !== null) {
        groups.push(glued[1]!, glued[2]!);
        seps.push(groups.length > 2 ? pending : '', '');
      } else {
        groups.push(t);
        seps.push(groups.length > 1 ? pending : '');
      }
      pending = '';
    }
    let i = 0;
    while (i < groups.length) {
      const hit = windowAt(groups, seps, i);
      if (hit === undefined) {
        i++;
        continue;
      }
      add(hit.rule === 'cn-mobile' ? 'cn-mobile' : 'cn-id', 1);
      i = hit.end;
    }
  }
}

/**
 * Strictly increasing numbers of at most two digits ("1.3.5.7.9.11.13"): a list. Longer groups are not exempt — almost
 * any identifier splits into rising groups (`1-3-9-12-345-678`, review 3.6 C1).
 */
const increasing = (gs: string[]) => gs.length >= 5 && gs.every((g) => g.replace(/[Xx]$/, '').length <= 2) && gs.every((g, k) => k === 0 || Number(g.replace(/[Xx]$/, '')) > Number(gs[k - 1]!.replace(/[Xx]$/, '')));

/**
 * The first (shortest) valid identifier formed by the groups starting at `start`. A window of several groups counts
 * when it is a usual layout (any separators), or when one and the same separator joins all its groups, that separator
 * is not a list or time separator (nor whitespace, unless the digits are written one by one) and the groups are not a
 * rising list (review 3.6 M1 / N2 / N3).
 */
function windowAt(groups: string[], seps: string[], start: number): { rule: IdRule; end: number } | undefined {
  let digits = '';
  for (let j = start; j < groups.length; j++) {
    const g = groups[j]!;
    const x = /[Xx]$/.test(g);
    digits += g;
    if (digits.length > 18) break;
    const rule: IdRule | undefined = digits.length === 18 ? 'cn-id-18' : digits.length === 15 && !x ? 'cn-id-15' : digits.length === 11 && !x ? 'cn-mobile' : undefined;
    if (rule !== undefined && VALID[rule](digits)) {
      const parts = groups.slice(start, j + 1);
      const between = seps.slice(start + 1, j + 1);
      const lengths = parts.map((p) => p.length);
      const layout = parts.length === 1 || LAYOUTS[rule].some((l) => l.length === lengths.length && l.every((n, k) => n === lengths[k]));
      // Whitespace is how value lists are written ("140 98 22 135 7"): a whitespace-only separator counts here only
      // for digits written one by one.
      const spaced = /^\s+$/.test(between[0] ?? '');
      const uniform = between.every((sp) => sp === between[0] && sp !== '' && !LIST_SEP.test(sp)) && !increasing(parts) && (!spaced || parts.every((p) => p.length === 1 || /^\d[Xx]$/.test(p)));
      if (layout || uniform) return { rule, end: j + 1 };
    }
    if (x) break;
  }
  return undefined;
}

/** Separators and format characters between letters / digits removed: `SYN 1234-5678` → `SYN12345678`. */
const STRIP = new RegExp(String.raw`(?<=[A-Za-z0-9])${NON_ALNUM}{1,8}(?=[A-Za-z0-9])`, 'gu');
const stripped = (text: string) => text.replace(STRIP, '');
/** `\uXXXX` escapes (JSON text inside strings, e.g. tool call arguments) decoded. */
const unescaped = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

type Add = (rule: string, n: number) => void;
const into =
  (map: Map<string, number>): Add =>
  (rule, n) => {
    if (n > 0) map.set(rule, (map.get(rule) ?? 0) + n);
  };

/** Scans every string, number and object key in the request body (nested JSON text included). */
export function scanRequest(body: unknown, formats: IdentifierFormat[]): EgressHit[] {
  const totals = new Map<string, number>();
  const scan = (raw: string, add: Add) => {
    const decoded = raw.includes('\\u') ? unescaped(raw) : raw;
    const text = normaliseText(decoded);
    scanChains(text, add);
    // Registered formats: on the text and on the separator-free view; per format the larger count.
    const flat = stripped(text);
    for (const f of formats) add(f.name, Math.max(count(f.pattern, text), flat === text ? 0 : count(f.pattern, flat)));
  };
  const walk = (v: unknown, add: Add): void => {
    if (typeof v === 'string') {
      const t = v.trim();
      if ((t.startsWith('{') || t.startsWith('[')) && t.length <= MAX_NESTED_JSON) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(t);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) {
          // JSON text inside a string (tool call arguments, JSON content) is forwarded as it is: scan its parsed values
          // (escapes decoded) AND the raw text — duplicate keys and long numbers lose digits when parsed (review H2).
          // Per rule the larger count, so one identifier is not counted twice.
          const fromParsed = new Map<string, number>();
          const fromRaw = new Map<string, number>();
          walk(parsed, into(fromParsed));
          // In the raw view JSON structure breaks chains: array elements and fields are not one number (review N2);
          // duplicate keys and long numbers each sit inside one token and are still read.
          scan(v.replace(/[[\]{},:"]/g, ' J '), into(fromRaw));
          for (const rule of new Set([...fromParsed.keys(), ...fromRaw.keys()])) add(rule, Math.max(fromParsed.get(rule) ?? 0, fromRaw.get(rule) ?? 0));
          return;
        }
      }
      scan(v, add);
    } else if (typeof v === 'number') scan(String(v), add);
    else if (Array.isArray(v)) for (const x of v) walk(x, add);
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        scan(k, add);
        walk(x, add);
      }
  };
  walk(body, into(totals));
  return [...totals].map(([rule, n]) => ({ rule, count: n }));
}
