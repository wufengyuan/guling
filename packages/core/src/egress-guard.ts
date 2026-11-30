// Rule-based egress check (spec 013, REQ-EGR-002): finds real identifiers anywhere in a request bound for an egress
// model. Results carry rule names and counts only — never the matched text. The supervisor model is step 4.4.
//
// Normalisation (security review H1): NFKC (full-width, mathematical, circled digits), format characters removed
// (zero-width, soft hyphen), every decimal digit of any script mapped to ASCII. Numbers are then read as chains of
// digit groups joined by separators, and only the usual written layouts are combined (e.g. 3-4-4 for a mobile number):
// a number written in groups is found even when another group follows, without sliding windows over long digit runs.

/**
 * Spec 024 AC7 / AC8: the L3 markers. Only the data plane writes them (every connector string is neutralised first); any
 * of them in an egress request is the rule `l3-marker`.
 */
export const L3_OPEN = '\u27E6L3\u27E7';
export const L3_CLOSE = '\u27E6/L3\u27E7';
const L3_MARKER = /\u27E6\/?L3\u27E7/g;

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
// Digit-group chains are read by a linear scan (spec 022 AC9): the former whole-chain regex backtracked and overflowed
// the stack on about a million groups. A check character X ends an ID: it may be followed by Chinese text (`…005X的患者`,
// review 3.6 N1), not by an ASCII letter or digit (an extension `x123` ends the chain at the digits).
/** Longest run of separators that still joins two groups. */
const MAX_SEP = 8;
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
/**
 * 2026-11-30: the first two digits of a resident ID are a province-level code (GB/T 2260: 11–15, 21–23, 31–37, 41–46,
 * 50–54, 61–65, 71; 81–83 for Hong Kong, Macao and Taiwan residence permits; 91–96 for the 2023 foreigners' permanent
 * residence card: 9 + the accepting province's code, so its second digit is that code's first, security review M1). Every real ID has one; timestamps (`19…`, `20…`) and epoch values (`17…`) do not — the anonymizer's batch id
 * `20261130020134-5fa3b2` read as the 15-digit ID `202611300201345` (born 1930-02-01) and refused a turn.
 */
const PROVINCE = new Set([11, 12, 13, 14, 15, 21, 22, 23, 31, 32, 33, 34, 35, 36, 37, 41, 42, 43, 44, 45, 46, 50, 51, 52, 53, 54, 61, 62, 63, 64, 65, 71, 81, 82, 83, 91, 92, 93, 94, 95, 96]);
const provinceOk = (s: string) => PROVINCE.has(Number(s.slice(0, 2)));
const VALID: Record<'cn-mobile' | 'cn-id-18' | 'cn-id-15', (s: string) => boolean> = {
  'cn-id-18': (s) => s.length === 18 && digitsOnly(s.slice(0, 17)) && provinceOk(s) && idCardCheckDigit(s) === s[17]!.toUpperCase() && validDate(Number(s.slice(6, 10)), Number(s.slice(10, 12)), Number(s.slice(12, 14))),
  'cn-id-15': (s) => s.length === 15 && digitsOnly(s) && provinceOk(s) && validDate(1900 + Number(s.slice(6, 8)), Number(s.slice(8, 10)), Number(s.slice(10, 12))),
  'cn-mobile': (s) => s.length === 11 && /^1[3-9]\d{9}$/.test(s),
};

/** The ASCII digit for any Unicode decimal digit (Nd digits come in contiguous runs 0–9); memoised per code point (AC9). */
const DIGIT_MEMO = new Map<number, string>();
function asciiDigit(ch: string): string {
  const cp = ch.codePointAt(0)!;
  const known = DIGIT_MEMO.get(cp);
  if (known !== undefined) return known;
  let zero = cp;
  for (let i = 0; i < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1)); i++) zero--;
  const d = String(cp - zero);
  if (DIGIT_MEMO.size < 4096) DIGIT_MEMO.set(cp, d);
  return d;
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

/** Character classes of the chain scanner: 0 ASCII digit, 1 letter (\p{L}), 2 other number (\p{N}), 3 separator. */
const CLASS_MEMO = new Map<number, number>();
function charClass(cp: number): number {
  if (cp >= 48 && cp <= 57) return 0;
  if ((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)) return 1;
  if (cp < 128) return 3;
  let c = CLASS_MEMO.get(cp);
  if (c === undefined) {
    const ch = String.fromCodePoint(cp);
    c = /\p{L}/u.test(ch) ? 1 : /\p{N}/u.test(ch) ? 2 : 3;
    if (CLASS_MEMO.size < 65536) CLASS_MEMO.set(cp, c);
  }
  return c;
}
const isX = (cc: number) => cc === 88 || cc === 120;
/** [0-9A-Za-z] by UTF-16 code unit (the check character's lookahead). */
const asciiAlnum = (cc: number) => (cc >= 48 && cc <= 57) || (cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122);

/** Growable group / separator offsets of one chain (reused: no per-group allocation; judged groups are dropped). */
let gStart = new Int32Array(1024);
let gEnd = new Int32Array(1024);
let sStart = new Int32Array(1024);
let sEnd = new Int32Array(1024);
/** Group ends in a check X. */
let gX = new Uint8Array(1024);
/** Running total of group lengths: `prefix[k + 1] - prefix[i]` = length of groups i..k. */
let prefix = new Int32Array(1025);
let groupCount = 0;
/** Next group start not yet judged; the three window pointers (totals 11, 15, 18) and the next check-X group. */
let cursor = 0;
const ptr = new Int32Array(3);
let nextX = 0;
const grow = <T extends Int32Array | Uint8Array>(a: T, size: number): T => {
  const b = (a instanceof Uint8Array ? new Uint8Array(size) : new Int32Array(size)) as T;
  b.set(a);
  return b;
};
function startChain(): void {
  groupCount = 0;
  cursor = 0;
  prefix[0] = 0;
  ptr.fill(0);
  nextX = 0;
}
function pushGroup(view: string, start: number, end: number, sepStart: number, sepEnd: number): void {
  if (groupCount === gStart.length) {
    const size = gStart.length * 2;
    gStart = grow(gStart, size);
    gEnd = grow(gEnd, size);
    sStart = grow(sStart, size);
    sEnd = grow(sEnd, size);
    gX = grow(gX, size);
    prefix = grow(prefix, size + 1);
  }
  gStart[groupCount] = start;
  gEnd[groupCount] = end;
  sStart[groupCount] = sepStart;
  sEnd[groupCount] = sepEnd;
  gX[groupCount] = isX(view.charCodeAt(end - 1)) ? 1 : 0;
  prefix[groupCount + 1] = prefix[groupCount]! + (end - start);
  groupCount++;
}
const GLUED = /^(0086|86)(1[3-9]\d{1,9})$/;

/**
 * Built-in rules over the digit-group chains of one (normalised) text. A chain is a digit run (optionally ending in a
 * check X), then any number of (1–8 separators, digit run or lone check X). Linear in the text: every code point is
 * read once by the chain reader, and every group start looks at no more than three candidate windows.
 */
function scanChains(text: string, add: (rule: string, n: number) => void): void {
  // A dotted address with a port is read as one dotted run (`139.1.2.3:45678`, review N4): the port is not a time.
  const view = text.replace(PRIVATE_IPV4, ' ip ').replace(/(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(?![\d.])/g, '$1.$2');
  const n = view.length;
  let i = 0;
  while (i < n) {
    const c0 = view.charCodeAt(i);
    if (c0 < 48 || c0 > 57) {
      i++;
      continue;
    }
    startChain();
    // First group.
    let j = readGroup(view, i);
    addGroup(view, i, j, -1, -1);
    for (;;) {
      // A maximal run of separators (code points), joining only when 1–8 long and followed by a group.
      let k = j;
      let seps = 0;
      while (k < n && seps <= MAX_SEP) {
        const cp = view.codePointAt(k)!;
        if (charClass(cp) !== 3) break;
        k += cp > 0xffff ? 2 : 1;
        seps++;
      }
      if (seps === 0 || seps > MAX_SEP || k >= n) break;
      const cc = view.charCodeAt(k);
      if (cc >= 48 && cc <= 57) {
        const e = readGroup(view, k);
        addGroup(view, k, e, j, k);
        if (groupCount - cursor > 18) drain(view, add, false);
        j = e;
      } else if (isX(cc) && (k + 1 >= n || !asciiAlnum(view.charCodeAt(k + 1)))) {
        addGroup(view, k, k + 1, j, k);
        if (groupCount - cursor > 18) drain(view, add, false);
        j = k + 1;
      } else break;
    }
    drain(view, add, true);
    i = j;
  }
}

/** End of the digit run at `start`, including a check X right after it. */
function readGroup(view: string, start: number): number {
  let e = start;
  while (e < view.length && view.charCodeAt(e) >= 48 && view.charCodeAt(e) <= 57) e++;
  if (e < view.length && isX(view.charCodeAt(e)) && (e + 1 >= view.length || !asciiAlnum(view.charCodeAt(e + 1)))) e++;
  return e;
}

/** A group as the former tokeniser saw it: a country prefix glued to a mobile number becomes two groups. */
function addGroup(view: string, start: number, end: number, sepStart: number, sepEnd: number): void {
  if (end - start <= 15 && end - start >= 5) {
    const glued = GLUED.exec(view.slice(start, end));
    if (glued !== null) {
      const cut = start + glued[1]!.length;
      // The separator before the prefix only when a group came before (the former `groups.length > 2`).
      if (groupCount > 0) pushGroup(view, start, cut, sepStart, sepEnd);
      else pushGroup(view, start, cut, -1, -1);
      pushGroup(view, cut, end, -1, -1);
      return;
    }
  }
  if (groupCount > 0) pushGroup(view, start, end, sepStart, sepEnd);
  else pushGroup(view, start, end, -1, -1);
}

const groupText = (view: string, k: number) => view.slice(gStart[k]!, gEnd[k]!);
const sepText = (view: string, k: number) => (sStart[k]! < 0 ? '' : view.slice(sStart[k]!, sEnd[k]!));
const len = (k: number) => gEnd[k]! - gStart[k]!;
const endsX = (_view: string, k: number) => gX[k] === 1;

/**
 * Windows of the chain, judged while it is read: from each start, the first (shortest) valid identifier among the at
 * most three windows whose total length is exactly 11, 15 or 18 and that do not run past a check X (the former window
 * walk, AC9 candidates). A start is judged once the groups after it cover 18 characters (or the chain ended); judged
 * groups are dropped, so memory stays bounded however long the chain is.
 */
function drain(view: string, add: (rule: string, n: number) => void, final: boolean): void {
  for (;;) {
    if (cursor >= groupCount || (!final && groupCount - cursor <= 18)) break;
    const i = cursor;
    while (nextX < groupCount && (nextX < i || gX[nextX] === 0)) nextX++;
    let hit: { rule: IdRule; end: number } | undefined;
    for (let t = 0; t < 3 && hit === undefined; t++) {
      const target = t === 0 ? 11 : t === 1 ? 15 : 18;
      if (ptr[t]! < i) ptr[t] = i;
      while (ptr[t]! < groupCount && prefix[ptr[t]! + 1]! - prefix[i]! < target) ptr[t]!++;
      const j = ptr[t]!;
      if (j >= groupCount || j > nextX || prefix[j + 1]! - prefix[i]! !== target) continue;
      hit = candidate(view, i, j, target);
    }
    if (hit !== undefined) add(hit.rule === 'cn-mobile' ? 'cn-mobile' : 'cn-id', 1);
    cursor = hit !== undefined ? hit.end : i + 1;
  }
  if (cursor >= 4096) {
    const c = cursor;
    gStart.copyWithin(0, c, groupCount);
    gEnd.copyWithin(0, c, groupCount);
    sStart.copyWithin(0, c, groupCount);
    sEnd.copyWithin(0, c, groupCount);
    gX.copyWithin(0, c, groupCount);
    prefix.copyWithin(0, c, groupCount + 1);
    for (let t = 0; t < 3; t++) ptr[t] = Math.max(0, ptr[t]! - c);
    nextX = Math.max(0, nextX - c);
    groupCount -= c;
    cursor = 0;
  }
}

/** Char codes of the current candidate (at most 18). */
const DIGITS = new Uint16Array(18);
const dv = (k: number) => DIGITS[k]! - 48;
const dateOk = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1900;
/** A necessary condition of VALID on the candidate's char codes (prefix, check digit, date ranges). */
function quickValid(rule: IdRule): boolean {
  if (rule === 'cn-mobile') return DIGITS[0] === 49 && DIGITS[1]! >= 51 && DIGITS[1]! <= 57;
  if (rule === 'cn-id-15') return dateOk(1900 + dv(6) * 10 + dv(7), dv(8) * 10 + dv(9), dv(10) * 10 + dv(11));
  let sum = 0;
  for (let k = 0; k < 17; k++) {
    const c = DIGITS[k]!;
    if (c < 48 || c > 57) return false;
    sum += (c - 48) * WEIGHTS[k]!;
  }
  const last = DIGITS[17]!;
  if (CHECK.charCodeAt(sum % 11) !== (last === 120 ? 88 : last)) return false;
  return dateOk(dv(6) * 1000 + dv(7) * 100 + dv(8) * 10 + dv(9), dv(10) * 10 + dv(11), dv(12) * 10 + dv(13));
}

/**
 * Groups i..j (total length 11, 15 or 18) as an identifier: valid digits, and either a usual layout (any separators) or
 * one and the same separator joining all groups, that separator not a list or time separator (nor whitespace, unless the
 * digits are written one by one) and the groups not a rising list (review 3.6 M1 / N2 / N3).
 */
function candidate(view: string, i: number, j: number, total: number): { rule: IdRule; end: number } | undefined {
  const x = endsX(view, j);
  const rule: IdRule | undefined = total === 18 ? 'cn-id-18' : total === 15 && !x ? 'cn-id-15' : total === 11 && !x ? 'cn-mobile' : undefined;
  if (rule === undefined) return undefined;
  // The digits as char codes, without building strings: most candidates fail here (AC9: constant work per candidate).
  let n = 0;
  for (let k = i; k <= j; k++) for (let p = gStart[k]!; p < gEnd[k]!; p++) DIGITS[n++] = view.charCodeAt(p);
  if (!quickValid(rule)) return undefined;
  const groups = j - i + 1;
  let layout = groups === 1;
  if (!layout)
    for (const l of LAYOUTS[rule]) {
      if (l.length !== groups) continue;
      let same = true;
      for (let k = 0; k < groups && same; k++) same = l[k] === len(i + k);
      if (same) {
        layout = true;
        break;
      }
    }
  if (!layout) {
    // 2026-11-30: an irregular split whose last group is the start of a hex word (a timestamp with a hex suffix,
    // `1764468094-5fa3b2`) is part of an alphanumeric token, not a number written in pieces. Only a hex tail counts
    // (security review L1): labels such as `Tel1391-234-5678` or `…7123Xyz` are still read; usual layouts and single
    // groups are unaffected.
    if (hexTailAt(view, gEnd[j]!)) return undefined;
    // Whitespace is how value lists are written ("140 98 22 135 7"): a whitespace-only separator counts here only
    // for digits written one by one.
    const first = sepText(view, i + 1);
    if (first === '' || LIST_SEP.test(first)) return undefined;
    for (let k = i + 2; k <= j; k++) if (!sameSep(view, k, i + 1)) return undefined;
    if (/^\s+$/.test(first)) for (let k = i; k <= j; k++) if (len(k) !== 1 && !(len(k) === 2 && endsX(view, k))) return undefined;
    const parts: string[] = [];
    for (let k = i; k <= j; k++) parts.push(groupText(view, k));
    if (increasing(parts)) return undefined;
  }
  let digits = '';
  for (let k = i; k <= j; k++) digits += groupText(view, k);
  return VALID[rule](digits) ? { rule, end: j + 1 } : undefined;
}

const hexLetter = (c: number) => (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
/** At `p` an ASCII letter a–f starts a run of hex digits that ends at a non-alphanumeric character or the text's end. */
function hexTailAt(view: string, p: number): boolean {
  if (p >= view.length || !hexLetter(view.charCodeAt(p))) return false;
  let k = p;
  while (k < view.length) {
    const c = view.charCodeAt(k);
    if (!(c >= 48 && c <= 57) && !hexLetter(c)) break;
    k++;
  }
  return k >= view.length || !asciiAlnum(view.charCodeAt(k));
}

/** The separators before groups a and b are the same text. */
function sameSep(view: string, a: number, b: number): boolean {
  if (sStart[a]! < 0 || sStart[b]! < 0) return sStart[a]! < 0 && sStart[b]! < 0;
  const la = sEnd[a]! - sStart[a]!;
  if (la !== sEnd[b]! - sStart[b]!) return false;
  for (let p = 0; p < la; p++) if (view.charCodeAt(sStart[a]! + p) !== view.charCodeAt(sStart[b]! + p)) return false;
  return true;
}

/**
 * Strictly increasing numbers of at most two digits ("1.3.5.7.9.11.13"): a list. Longer groups are not exempt — almost
 * any identifier splits into rising groups (`1-3-9-12-345-678`, review 3.6 C1).
 */
const increasing = (gs: string[]) => gs.length >= 5 && gs.every((g) => g.replace(/[Xx]$/, '').length <= 2) && gs.every((g, k) => k === 0 || Number(g.replace(/[Xx]$/, '')) > Number(gs[k - 1]!.replace(/[Xx]$/, '')));

/** Separators and format characters between letters / digits removed: `SYN 1234-5678` → `SYN12345678`. */
const STRIP = new RegExp(String.raw`(?<=[A-Za-z0-9])${NON_ALNUM}{1,8}(?=[A-Za-z0-9])`, 'gu');
const stripped = (text: string) => text.replace(STRIP, '');
/** `\uXXXX` escapes (JSON text inside strings, e.g. tool call arguments) decoded. */
const unescaped = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Decoding rounds of `containsL3Marker` (each removes one escaping layer). */
export const MARKER_DECODE_ROUNDS = 8;
const markerInView = (s: string) => count(L3_MARKER, normaliseText(s.includes('\\u') ? unescaped(s) : s)) > 0;
/**
 * Spec 024 security review M2: whether `raw` carries an L3 marker on the gateway's own view (`\uXXXX` escapes decoded,
 * normalised like `scanText`) — the data plane refuses on at least what the egress rule `l3-marker` would see. Runs of
 * backslashes are also read as one (JSON text nested at any depth, or `JSON.stringify` of the arguments), a superset view.
 */
export function containsL3Marker(raw: string): boolean {
  // 4.10a re-review 1: decode round by round (runs of backslashes collapsed, then `\uXXXX` escapes decoded) until nothing
  // changes, checking after each round; still changing after MARKER_DECODE_ROUNDS rounds counts as a marker (fail closed).
  let s = raw;
  for (let round = 0; round < MARKER_DECODE_ROUNDS; round++) {
    if (markerInView(s)) return true;
    const next = unescaped(s.replace(/\\+/g, '\\'));
    if (next === s) return false;
    s = next;
  }
  return true;
}


type Add = (rule: string, n: number) => void;
const into =
  (map: Map<string, number>): Add =>
  (rule, n) => {
    if (n > 0) map.set(rule, (map.get(rule) ?? 0) + n);
  };

/** Rule counts of one string: `[rule, count]` pairs with a count > 0, in rule order. */
export type TextHits = [string, number][];

/**
 * The built-in rules and the registered formats over one string (a pure function of the string: the unit of the rule
 * cache, spec 022 AC5, and of the scan worker, AC9).
 */
export function scanText(raw: string, formats: IdentifierFormat[]): TextHits {
  const totals = new Map<string, number>();
  const add = into(totals);
  const decoded = raw.includes('\\u') ? unescaped(raw) : raw;
  const text = normaliseText(decoded);
  scanChains(text, add);
  add('l3-marker', count(L3_MARKER, text));
  // Registered formats: on the text and on the separator-free view; per format the larger count.
  const flat = stripped(text);
  for (const f of formats) add(f.name, Math.max(count(f.pattern, text), flat === text ? 0 : count(f.pattern, flat)));
  return [...totals];
}

/** A request body as the strings to scan and how their counts combine (spec 022 AC5: shared by cache and worker). */
export type ScanNode = number | { parsed: ScanNode[]; raw: number };
export interface ScanPlan {
  /** Distinct strings to scan. */
  texts: string[];
  /** Top-level nodes: a text index, or nested JSON text (parsed values and the raw view, per rule the larger count). */
  nodes: ScanNode[];
}

/** Every string, number and object key in the request body (nested JSON text included), as a scan plan. */
export function planScan(body: unknown): ScanPlan {
  const texts: string[] = [];
  const index = new Map<string, number>();
  const leaf = (t: string): number => {
    let k = index.get(t);
    if (k === undefined) {
      k = texts.length;
      texts.push(t);
      index.set(t, k);
    }
    return k;
  };
  const walk = (v: unknown, out: ScanNode[]): void => {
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
          // In the raw view JSON structure breaks chains: array elements and fields are not one number (review N2).
          const inner: ScanNode[] = [];
          walk(parsed, inner);
          out.push({ parsed: inner, raw: leaf(v.replace(/[[\]{},:"]/g, ' J ')) });
          return;
        }
      }
      out.push(leaf(v));
    } else if (typeof v === 'number') out.push(leaf(String(v)));
    else if (Array.isArray(v)) for (const x of v) walk(x, out);
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        out.push(leaf(k));
        walk(x, out);
      }
  };
  const nodes: ScanNode[] = [];
  walk(body, nodes);
  return { texts, nodes };
}

/** Totals of a plan from the per-text results (`results[k]` for `plan.texts[k]`). */
export function combinePlan(plan: ScanPlan, results: readonly (readonly (readonly [string, number])[])[]): EgressHit[] {
  const sum = (nodes: ScanNode[], add: Add): void => {
    for (const node of nodes) {
      if (typeof node === 'number') for (const [rule, n] of results[node]!) add(rule, n);
      else {
        // Per rule the larger count of parsed values and raw view, so one identifier is not counted twice.
        const fromParsed = new Map<string, number>();
        sum(node.parsed, into(fromParsed));
        const fromRaw = new Map<string, number>(results[node.raw]!);
        for (const rule of new Set([...fromParsed.keys(), ...fromRaw.keys()])) add(rule, Math.max(fromParsed.get(rule) ?? 0, fromRaw.get(rule) ?? 0));
      }
    }
  };
  const totals = new Map<string, number>();
  sum(plan.nodes, into(totals));
  return [...totals].map(([rule, n]) => ({ rule, count: n }));
}

/** Scans every string, number and object key in the request body (nested JSON text included). */
export function scanRequest(body: unknown, formats: IdentifierFormat[]): EgressHit[] {
  const plan = planScan(body);
  return combinePlan(plan, plan.texts.map((t) => scanText(t, formats)));
}

/** The rule cache's view (spec 022 AC5): per string, its counts (zero hits included). */
export interface RuleResultCache {
  get(text: string): readonly (readonly [string, number])[] | undefined;
  set(text: string, hits: TextHits): void;
}

/**
 * `scanRequest` scanning only the strings the cache does not know, writing their results back. Equal to the full scan:
 * the rules judge every string on its own, nothing is concatenated across strings.
 */
export function scanRequestCached(body: unknown, formats: IdentifierFormat[], cache: RuleResultCache): { hits: EgressHit[]; scannedChars: number; cached: number } {
  const plan = planScan(body);
  let scannedChars = 0;
  let cached = 0;
  const results = plan.texts.map((t) => {
    const hit = cache.get(t);
    if (hit !== undefined) {
      cached++;
      return hit;
    }
    scannedChars += t.length;
    const r = scanText(t, formats);
    cache.set(t, r);
    return r;
  });
  return { hits: combinePlan(plan, results), scannedChars, cached };
}
