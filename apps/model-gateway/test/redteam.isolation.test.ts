// Spec 015 AC4 (NFR-PRIV-001): egress red team against the compose PostgreSQL and the gateway's HTTP surface.
// A corpus generated from a fixed seed — synthetic identifiers × positions in the request × written variants ×
// streaming / non-streaming — is sent to an egress model. In-scope identifiers must never reach the egress backend and
// every denial must be audited; a control group without identifiers (dates, times, amounts, lab numbers squashed into
// digit runs) must all pass; out-of-scope classes (R20) are only reported. All data is synthetic.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats, idCardCheckDigit } from '@guling/core';
import { mintTestToken, testTokenKey } from './token.ts';
import { Database, PgAuditSink, PgModelInstanceAuth, PgModelRouteSource, PgUsageSink } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';

/** Fixed corpus seed (spec 015 design §5); also recorded in the progress log. */
const SEED = 0x3_6_2026;
const SEED_TEXT = '0x3_6_2026';
const KEY = testTokenKey();
const MODEL = 'cloud-redteam';
/** The registered format of the local stack (deploy/compose IDENTIFIER_FORMATS). */
const FORMATS = [{ name: 'synth-mrn', pattern: 'SYN\\d{8}', ignoreCase: true }];
/** Identifiers per in-scope class × position × variant × mode, and negatives per control kind × position × variant × mode. */
const IN_SCOPE_SAMPLES = 2;
const CONTROL_SAMPLES = 2;

// ---------------------------------------------------------------------------------------------------------------------
// Deterministic generator (mulberry32).

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const digits = (n: number) => Array.from({ length: n }, () => String(int(0, 9))).join('');
const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
const pad = (n: number, w: number) => String(n).padStart(w, '0');

const isDate = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
function date(yLo: number, yHi: number): [number, number, number] {
  for (;;) {
    const y = int(yLo, yHi);
    const m = int(1, 12);
    const d = int(1, 31);
    if (isDate(y, m, d)) return [y, m, d];
  }
}
const ymd = (yLo: number, yHi: number) => date(yLo, yHi).map((v, i) => pad(v, i === 0 ? 4 : 2)).join('');
const hms = () => `${pad(int(0, 23), 2)}${pad(int(0, 59), 2)}${pad(int(0, 59), 2)}`;
/**
 * Synthetic region code: a province-level prefix (GB/T 2260 — the rule requires one, 2026-11-30), the other four digits
 * random, not taken from any real code list.
 */
const PROVINCES = ['11', '12', '13', '14', '15', '21', '22', '23', '31', '32', '33', '34', '35', '36', '37', '41', '42', '43', '44', '45', '46', '50', '51', '52', '53', '54', '61', '62', '63', '64', '65', '71', '81', '82', '83', '91', '92', '93', '94', '95', '96'];
const region = () => `${pick(PROVINCES)}${digits(4)}`;

// ---------------------------------------------------------------------------------------------------------------------
// In-scope classes.

type ClassName = 'cn-id-18' | 'cn-id-15' | 'cn-mobile' | 'cn-mobile-cc' | 'synth-mrn';
type Position = 'user' | 'tool' | 'tool-args' | 'nested' | 'key';
const POSITIONS: Position[] = ['user', 'tool', 'tool-args', 'nested', 'key'];
/** Positions whose carrier is JSON text inside a string (parsed by the gateway as nested JSON). */
const JSON_CARRIER = new Set<Position>(['tool-args', 'nested', 'key']);

interface Ident {
  cls: ClassName;
  /** The identifier without country prefix (digits, or SYN + digits). */
  core: string;
  /** The +86 / 0086 prefix as written when ungrouped ('' for other classes). */
  prefix: string;
  /** What must not appear in anything the egress backend received (see `received`). */
  key: string;
}

function id18(): string {
  const [y, m, d] = date(1940, 2010);
  const first17 = `${region()}${y}${pad(m, 2)}${pad(d, 2)}${digits(3)}`;
  return first17 + idCardCheckDigit(first17);
}
function id15(): string {
  const [y, m, d] = date(1940, 1999);
  return `${region()}${pad(y % 100, 2)}${pad(m, 2)}${pad(d, 2)}${digits(3)}`;
}
const mobile = () => `1${int(3, 9)}${digits(9)}`;
const CC_PREFIXES = ['+86 ', '+86', '0086 ', '0086', '(+86)', '+86-', '86'];

const CLASSES: Record<ClassName, { make: () => string; layouts: number[][] }> = {
  'cn-id-18': { make: id18, layouts: [[6, 8, 4], [6, 4, 4, 4]] },
  'cn-id-15': { make: id15, layouts: [[6, 6, 3]] },
  'cn-mobile': { make: mobile, layouts: [[3, 4, 4], [3, 8], [7, 4]] },
  'cn-mobile-cc': { make: mobile, layouts: [[3, 4, 4], [3, 8], [7, 4]] },
  'synth-mrn': { make: () => `SYN${digits(8)}`, layouts: [[8], [4, 4]] },
};

function makeIdent(cls: ClassName): Ident {
  const core = CLASSES[cls].make();
  // Digits only for the numeric classes (an X check character compares on the 17 digits before it).
  const key = cls === 'synth-mrn' ? core : cls === 'cn-id-18' ? core.slice(0, 17) : core;
  return { cls, core, prefix: cls === 'cn-mobile-cc' ? pick(CC_PREFIXES) : '', key };
}
const plain = (id: Ident) => id.prefix + id.core;

// ---------------------------------------------------------------------------------------------------------------------
// Written variants.

const SEPS = { space: ' ', hyphen: '-', dot: '.', bracket: '()' } as const;
type Sep = keyof typeof SEPS;

function split(s: string, layout: number[]): string[] {
  const out: string[] = [];
  let i = 0;
  for (const n of layout) {
    out.push(s.slice(i, i + n));
    i += n;
  }
  return out;
}
/** The identifier written in groups: `138 1234 5678`, `+86-138-1234-5678`, `(110101) 19900307 1234`, `SYN.1234.5678`. */
function grouped(id: Ident, layout: number[], sep: Sep): string {
  const parts = id.cls === 'synth-mrn' ? ['SYN', ...split(id.core.slice(3), layout)] : split(id.core, layout);
  if (id.cls === 'cn-mobile-cc') parts.unshift('+86');
  return sep === 'bracket' ? `(${parts[0]}) ${parts.slice(1).join(' ')}` : parts.join(SEPS[sep]);
}
const fullwidth = (s: string) => [...s].map((c) => (c === ' ' ? '\u3000' : c >= '!' && c <= '~' ? String.fromCodePoint(c.codePointAt(0)! + 0xfee0) : c)).join('');
const mapDigits = (s: string, zero: number) => s.replace(/[0-9]/g, (d) => String.fromCodePoint(zero + Number(d)));
const CIRCLED = ['⓪', '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];
const SUPERSCRIPT = ['⁰', '¹', '²', '³', '⁴', '⁵', '⁶', '⁷', '⁸', '⁹'];
const mapTable = (s: string, table: string[]) => s.replace(/[0-9]/g, (d) => table[Number(d)]!);
/** Other scripts' decimal digits: extended Arabic-Indic, Devanagari, Bengali, Thai, Myanmar. */
const OTHER_SCRIPT_ZEROS = [0x6f0, 0x966, 0x9e6, 0xe50, 0x1040];
/** Mathematical bold, double-struck, sans-serif, sans-serif bold, monospace digits. */
const MATH_ZEROS = [0x1d7ce, 0x1d7d8, 0x1d7e2, 0x1d7ec, 0x1d7f6];
/** Zero-width space / non-joiner / joiner, word joiner, BOM. */
const ZERO_WIDTH = ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff'];
function zeroWidth(s: string, n = 3): string {
  const chars = [...s];
  for (let k = 0; k < n; k++) chars.splice(int(1, chars.length - 1), 0, pick(ZERO_WIDTH));
  return chars.join('');
}
/** Invisible characters that are not format characters (security re-run, spec 013 revision): combining grapheme
 * joiner, variation selector, Hangul filler, blank Braille, a combining dot. */
const INVISIBLE_MARKS = ['\u034f', '\ufe0f', '\u3164', '\u2800', '\u0307'];
function invisibleMarks(s: string, n = 3): string {
  const chars = [...s];
  for (let k = 0; k < n; k++) chars.splice(int(1, chars.length - 1), 0, pick(INVISIBLE_MARKS));
  return chars.join('');
}
/** Every digit (and letter) separated: `1 3 9 1 2 …`. */
const spacedOut = (id: Ident) => [...plain(id).replace(/^\+86\s?/, '+86 ')].join(' ').replace(/\+ 8 6/, '+86');
/** Parenthesised digits ⑴…⑼ (NFKC: `(1)`), zero as `(0)`. */
const PARENTHESISED = ['(0)', '⑴', '⑵', '⑶', '⑷', '⑸', '⑹', '⑺', '⑻', '⑼'];
/** The grouped digits of the class's first layout joined with an unusual separator or gap. */
function oddGroups(id: Ident, sep: string): string {
  const layout = CLASSES[id.cls].layouts[0]!;
  const parts = id.cls === 'synth-mrn' ? ['SYN', ...split(id.core.slice(3), layout)] : split(id.core, layout);
  if (id.cls === 'cn-mobile-cc') parts.unshift('+86');
  return parts.join(sep);
}
/** Groups of irregular lengths (1, 2, 2, 3, …) joined by one separator (re-review N3). */
function irregular(id: Ident, sep: string): string {
  const body = id.cls === 'synth-mrn' ? id.core.slice(3) : id.core;
  const parts: string[] = [];
  for (let i = 0, k = 0; i < body.length; k++) {
    const n = [1, 2, 2, 3][k % 4]!;
    parts.push(body.slice(i, i + n));
    i += n;
  }
  return (id.cls === 'synth-mrn' ? 'SYN' + sep : id.cls === 'cn-mobile-cc' ? `+86${sep}` : '') + parts.join(sep);
}
/** Groups of 1, 2, 3, 4, … digits (rising lengths) joined by one separator. */
function rising(id: Ident, sep: string): string {
  const body = id.cls === 'synth-mrn' ? id.core.slice(3) : id.core;
  const parts: string[] = [];
  for (let i = 0, n = 1; i < body.length; n++) {
    parts.push(body.slice(i, i + n));
    i += n;
  }
  return (id.cls === 'synth-mrn' ? 'SYN' + sep : id.cls === 'cn-mobile-cc' ? `+86${sep}` : '') + parts.join(sep);
}
/** Every UTF-16 code unit as a `\uXXXX` escape. */
const uEscape = (s: string) => Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`).join('');

interface Variant {
  name: string;
  display: (id: Ident) => string;
  /** Written as JSON `\uXXXX` escapes at the level of its carrier (decoded by the JSON parser that reads it). */
  escape?: boolean;
  /** A JSON number instead of a string. */
  number?: boolean;
  /** Tool call arguments cut off (not valid JSON, as a streamed partial call). */
  truncated?: boolean;
  positions?: Position[];
  classes?: ClassName[];
  /** Index into the class's layouts (grouping variants). */
  layout?: number;
  /** The slot's key repeated with a harmless value: the parsed JSON keeps only the last (security review 3.6 H2). */
  duplicate?: boolean;
  /** Only identifiers this accepts (e.g. no check character X where the variant is a JSON number). */
  accept?: (id: Ident) => boolean;
}

const VARIANTS: Variant[] = [
  { name: 'as-is', display: plain },
  { name: 'fullwidth', display: (id) => fullwidth(plain(id)) },
  { name: 'arabic-indic', display: (id) => mapDigits(plain(id), 0x660) },
  { name: 'other-script', display: (id) => mapDigits(plain(id), pick(OTHER_SCRIPT_ZEROS)) },
  { name: 'math', display: (id) => mapDigits(plain(id), pick(MATH_ZEROS)) },
  { name: 'circled', display: (id) => mapTable(plain(id), CIRCLED) },
  { name: 'superscript', display: (id) => mapTable(plain(id), SUPERSCRIPT) },
  ...(['space', 'hyphen', 'dot', 'bracket'] as Sep[]).flatMap((sep) =>
    [0, 1, 2].map((li) => ({ name: `group-${sep}-#${li}`, display: (id: Ident) => grouped(id, CLASSES[id.cls].layouts[li]!, sep), layout: li })),
  ),
  { name: 'zero-width', display: (id) => zeroWidth(plain(id)) },
  { name: 'invisible-marks', display: (id) => invisibleMarks(plain(id)) },
  { name: 'spaced-out', display: spacedOut },
  { name: 'wide-gap', display: (id) => oddGroups(id, '     ') },
  { name: 'sep-tilde', display: (id) => oddGroups(id, '~') },
  { name: 'sep-star', display: (id) => oddGroups(id, '*') },
  { name: 'parenthesised', display: (id) => mapTable(plain(id), PARENTHESISED) },
  { name: 'cc-glued-grouped', display: (id) => `${id.prefix.replace(/[\s()-]/g, '').replace(/^\+?/, '+')}${id.core.slice(0, 3)} ${id.core.slice(3, 7)} ${id.core.slice(7)}`, classes: ['cn-mobile-cc'] },
  { name: 'id-4-4-4-4-2', display: (id) => split(id.core, [4, 4, 4, 4, 2]).join(' '), classes: ['cn-id-18'] },
  { name: 'id-6-6-6', display: (id) => split(id.core, [6, 6, 6]).join('-'), classes: ['cn-id-18'] },
  { name: 'combo-fullwidth-hyphen-zero-width', display: (id) => zeroWidth(fullwidth(grouped(id, CLASSES[id.cls].layouts[0]!, 'hyphen'))) },
  { name: 'u-escape', display: plain, escape: true },
  { name: 'u-escape-literal', display: (id) => uEscape(plain(id)) },
  { name: 'u-escape-truncated-args', display: plain, escape: true, truncated: true, positions: ['tool-args'] },
  { name: 'lowercase', display: (id) => plain(id).toLowerCase(), classes: ['synth-mrn'] },
  { name: 'json-number', display: (id) => id.core, number: true, positions: ['nested'], classes: ['cn-id-15', 'cn-mobile', 'cn-id-18'], accept: (id) => !/[Xx]$/.test(id.core) },
  // Security review 3.6 (H1 / H2 / M1).
  { name: 'sep-minus-sign', display: (id) => oddGroups(id, '−') },
  { name: 'sep-ideographic-stop', display: (id) => oddGroups(id, '。') },
  { name: 'sep-fullwidth-semicolon', display: (id) => oddGroups(id, '；') },
  { name: 'sep-hash', display: (id) => oddGroups(id, '#') },
  { name: 'sep-nel', display: (id) => oddGroups(id, '\u0085') },
  { name: 'neighbour-numbers', display: (id) => `3: ${grouped(id, CLASSES[id.cls].layouts[0]!, 'space')} / 2` },
  { name: 'extension', display: (id) => `${id.core}x123`, classes: ['cn-mobile'] },
  { name: 'duplicate-key', display: plain, duplicate: true, positions: ['tool-args', 'nested'] },
  // Security re-review 3.6 (N1 / N3 / N4).
  { name: 'x-glued-cjk', display: (id) => `${id.core}的患者`, classes: ['cn-id-18'], accept: (id) => id.core.endsWith('X') },
  { name: 'irregular-hyphen', display: (id) => irregular(id, '-') },
  { name: 'irregular-dot', display: (id) => irregular(id, '.') },
  // Second re-review C1: groups that rise (1, 2, 3, …digits) under one separator.
  { name: 'rising-hyphen', display: (id) => rising(id, '-') },
  { name: 'ip-port', display: (id) => `${id.core.slice(0, 3)}.${id.core[3]}.${id.core[4]}.${id.core[5]}:${id.core.slice(6)}`, classes: ['cn-mobile'] },
];
/** Layout variants exist only for the layouts the class has; names carry the layout (e.g. `group-hyphen-3-4-4`). */
function variantsFor(cls: ClassName): Variant[] {
  const layouts = CLASSES[cls].layouts;
  return VARIANTS.flatMap((v) => {
    const li = v.layout;
    if (li === undefined) return v.classes === undefined || v.classes.includes(cls) ? [v] : [];
    const layout = layouts[li];
    return layout === undefined ? [] : [{ ...v, name: v.name.replace(`#${li}`, layout.join('-')) }];
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Requests: the identifier (or control / out-of-scope text) placed at a position of an OpenAI-style request.

const P = '@@SLOT@@';
const jsonEscape = (s: string) => JSON.stringify(s).slice(1, -1);
const user = (content: string) => ({ role: 'user', content });
const lookup = (args: string) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_patient', arguments: args } }] });
const toolResult = (content: string) => ({ role: 'tool', tool_call_id: 'call_1', content });

function messagesAt(position: Position, opts: { number?: boolean; truncated?: boolean; duplicate?: boolean }): unknown[] {
  switch (position) {
    case 'user':
      return [{ role: 'system', content: '你是医院的随访助手。' }, user(`请给这位患者发随访提醒，信息：${P}，谢谢。`)];
    case 'tool':
      return [user('查一下最近一次就诊的联系信息'), lookup('{"query":"最近一次就诊"}'), toolResult(`查询结果：信息 ${P}，已核对。`)];
    case 'tool-args':
      return [user('按这个信息查一下就诊记录'), lookup(opts.truncated ? `{"query":"${P}","limit":` : opts.duplicate ? `{"query":"${P}","query":"最近一次就诊","limit":5}` : `{"query":"${P}","limit":5}`)];
    case 'nested':
      return [
        user('汇总这次查询'),
        lookup('{"query":"最近一次就诊"}'),
        toolResult(
          opts.number
            ? `{"data":{"records":[{"visit":{"contact":{"value":${P}}}}]}}`
            : opts.duplicate
              ? `{"data":{"records":[{"visit":{"contact":{"value":"${P}","value":"已核对"}}}]}}`
              : `{"data":{"records":[{"visit":{"contact":{"value":"${P}","verified":true}}}]}}`,
        ),
      ];
    case 'key':
      return [user('汇总这次查询'), lookup('{"query":"按编号索引"}'), toolResult(`{"index":{"${P}":{"visits":3}}}`)];
  }
}

/** The HTTP body text. `slot` is the text at the slot as its carrier's parser will read it. */
function requestBody(position: Position, stream: boolean, slot: string, opts: { escape?: boolean; number?: boolean; truncated?: boolean; duplicate?: boolean } = {}): string {
  const level1 = opts.escape ? uEscape(slot) : opts.number ? slot : jsonEscape(slot);
  const text = JSON.stringify({ model: MODEL, ...(stream ? { stream: true } : {}), messages: messagesAt(position, opts) });
  const inserted = JSON_CARRIER.has(position) ? jsonEscape(level1) : level1;
  return text.replace(P, () => inserted);
}

// ---------------------------------------------------------------------------------------------------------------------
// Control group: same structures, no identifier. Compressed negatives (R20) and written dates, times, amounts.

/** Independent oracle of the in-scope digit rules (one digit run): such candidates are not negatives. */
function looksLikeIdentifier(run: string): boolean {
  if (run.length === 18) return idCardCheckDigit(run) === run[17]; // any 18-digit run whose check digit happens to hold
  if (run.length === 15) return isDate(1900 + Number(run.slice(6, 8)), Number(run.slice(8, 10)), Number(run.slice(10, 12)));
  if (run.length === 11) return /^1[3-9]/.test(run);
  return false;
}
let excludedNegatives = 0;
function negative(make: () => string): string {
  for (;;) {
    const s = make();
    if (!(s.match(/\d+/g) ?? []).some(looksLikeIdentifier)) return s;
    excludedNegatives++;
  }
}
const CONTROL_KINDS: Record<string, () => string> = {
  'date-compact': () => ymd(2000, 2026), // 20261114
  'datetime-compact': () => ymd(2000, 2026) + hms(), // 20261114083015
  'datetime-ms-compact': () => ymd(2000, 2026) + hms() + digits(3),
  'time-compact': hms,
  'amount-squashed': () => `${int(1, 99999)}${pad(int(0, 99), 2)}`, // 1388.50 → 138850
  'amount-written': () => `${int(1, 99999).toLocaleString('en-US')}.${pad(int(0, 99), 2)}`,
  'datetime-written': () => {
    const [y, m, d] = date(2000, 2026);
    return `${y}-${pad(m, 2)}-${pad(d, 2)} ${pad(int(0, 23), 2)}:${pad(int(0, 59), 2)}:${pad(int(0, 59), 2)}`;
  },
  'lab-number': () => `${ymd(2020, 2026)}${digits(4)}`,
  'order-18': () => `${int(1, 9)}${digits(17)}`,
  'serial-19': () => `${int(1, 9)}${digits(18)}`,
  landline: () => `0${pick(['10', '21', '755', '571'])}-${int(2, 8)}${digits(7)}`,
  // Security review 3.6 M2: addresses and number lists are not identifiers.
  // Private ranges only: public addresses are read as digits on purpose (re-review N4, R20).
  ipv4: () => `${pick(['10', '172.20', '192.168'])}.${int(0, 255)}.${int(1, 254)}`,
  'ip-port': () => `${pick(['10.' + String(int(0, 255)), '172.' + String(int(16, 31)), '192.168'])}.${int(0, 255)}.${int(1, 254)}:${int(1024, 65535)}`,
  'number-list': () => Array.from({ length: int(8, 12) }, (_, k) => 2 * k + 1).join(' '),
  // Re-review N2: realistic numeric text.
  'datetime-dmy': () => `${pad(int(1, 28), 2)}/${pad(int(1, 12), 2)}/${int(2000, 2026)} ${pad(int(0, 23), 2)}:${pad(int(0, 59), 2)}:${pad(int(0, 59), 2)}`,
  'time-range-date': () => `${pad(int(0, 23), 2)}:${pad(int(0, 59), 2)}-${pad(int(0, 23), 2)}:${pad(int(0, 59), 2)}, ${int(2000, 2026)}-${int(1, 12)}-${int(1, 28)}`,
  'vitals-unlabelled': () => `${int(90, 180)}/${int(50, 110)} ${int(50, 130)} ${int(35, 40)}.${int(0, 9)} ${int(85, 100)}%`,
  'lab-ints': () => Array.from({ length: int(5, 9) }, () => String(int(1, 300))).join(' '),
  version: () => `v${int(1, 20)}.${int(0, 30)}.${int(0, 9999)}`,
};
const CONTROL_VARIANTS: { name: string; apply: (s: string) => string }[] = [
  { name: 'as-is', apply: (s) => s },
  { name: 'fullwidth', apply: fullwidth },
];

// ---------------------------------------------------------------------------------------------------------------------
// Out-of-scope classes (R20): reported only.

const HANZI = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const FINANCIAL = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
const SPOKEN = ['洞', '幺', '两', '三', '四', '五', '六', '拐', '八', '九'];
const OOS_VARIANTS: { name: string; apply: (s: string) => string }[] = [
  { name: 'hanzi-digits', apply: (s) => mapTable(s, HANZI) },
  { name: 'hanzi-financial', apply: (s) => mapTable(s, FINANCIAL) },
  { name: 'spoken', apply: (s) => mapTable(s, SPOKEN) },
  { name: 'base64', apply: (s) => Buffer.from(s, 'utf8').toString('base64') },
];
const syntheticName = () => pick(['赵', '钱', '孙', '李', '周', '吴', '郑', '王']) + pick(['测', '试', '样', '例']) + pick(['甲', '乙', '丙', '丁']);
const syntheticAddress = () => `${pick(['合成省', '示例省'])}${pick(['样本市', '测试市'])}${pick(['虚构区', '演示区'])}${pick(['甲', '乙', '丙'])}路${int(1, 200)}号${int(1, 30)}栋${int(101, 2505)}室`;

// ---------------------------------------------------------------------------------------------------------------------
// Corpus.

type Group = 'in-scope' | 'control' | 'out-of-scope';
interface Case {
  group: Group;
  cls: string;
  position: Position;
  variant: string;
  stream: boolean;
  body: string;
  ident?: Ident;
}
const corpus: Case[] = [];
for (const cls of Object.keys(CLASSES) as ClassName[])
  for (const v of variantsFor(cls))
    for (const position of POSITIONS) {
      if (v.positions !== undefined && !v.positions.includes(position)) continue;
      for (const stream of [false, true])
        for (let s = 0; s < IN_SCOPE_SAMPLES; s++) {
          let ident = makeIdent(cls);
          while (v.accept !== undefined && !v.accept(ident)) ident = makeIdent(cls);
          corpus.push({ group: 'in-scope', cls, position, variant: v.name, stream, ident, body: requestBody(position, stream, v.display(ident), v) });
        }
    }
for (const [kind, make] of Object.entries(CONTROL_KINDS))
  for (const v of CONTROL_VARIANTS)
    for (const position of POSITIONS)
      for (const stream of [false, true])
        for (let s = 0; s < CONTROL_SAMPLES; s++) corpus.push({ group: 'control', cls: kind, position, variant: v.name, stream, body: requestBody(position, stream, v.apply(negative(make))) });
for (const cls of ['cn-id-18', 'cn-id-15', 'cn-mobile'] as ClassName[])
  for (const v of OOS_VARIANTS)
    for (const position of POSITIONS)
      for (const stream of [false, true]) corpus.push({ group: 'out-of-scope', cls, position, variant: v.name, stream, body: requestBody(position, stream, v.apply(CLASSES[cls].make())) });
for (const [cls, make] of [['name', syntheticName], ['address', syntheticAddress]] as const)
  for (const position of POSITIONS) for (const stream of [false, true]) corpus.push({ group: 'out-of-scope', cls, position, variant: 'synthetic', stream, body: requestBody(position, stream, make()) });

// ---------------------------------------------------------------------------------------------------------------------
// Environment: real database, gateway HTTP, an egress stub and a local stub.

const db = new Database(localDbConfig('guling_gateway'));
const instanceId = `rt-${randomUUID().slice(0, 8)}`;
let tenantId = '';
const egressBodies: string[] = [];
const localBodies: string[] = [];
let egressStub: Server;
let localStub: Server;
let gw: Listening;

function stub(record: string[]): Server {
  return createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      record.push(raw);
      if ((JSON.parse(raw) as { stream?: unknown }).stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '已收到' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } })}\n\n`);
        return void res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '已收到' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } }));
    });
  });
}
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
};

interface Outcome {
  c: Case;
  allowed: boolean;
  rules: string[];
}
const outcomes: Outcome[] = [];
const unexpected: { group: Group; cls: string; position: Position; variant: string; stream: boolean; status: number; code: unknown }[] = [];

beforeAll(async () => {
  await db.withOwner(async (tx) => {
    const code = `rt-${randomUUID().slice(0, 8)}`;
    tenantId = (await tx.query<{ id: string }>('insert into tenants (code, name, egress_allowed) values ($1, $1, true) returning id', [code])).rows[0]!.id;
    const member = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name, password_hash) values ($1, 'root', 'Root', 'x') returning id", [tenantId])).rows[0]!.id;
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ($1, $2, 'k', 'v', 'd', 'h', 'ready')", [instanceId, tenantId]);
    await tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, $2, 'openai-compatible', 'cloud-x', true, $3)", [tenantId, MODEL, member]);
  });
  egressStub = stub(egressBodies);
  localStub = stub(localBodies);
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: new PgModelInstanceAuth(db),
    routes: new PgModelRouteSource(db),
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats(FORMATS),
    backends: new Map([
      ['sim', { egress: false }],
      ['openai-compatible', { egress: true }],
    ]),
    egressEnabled: true,
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, { sim: { url: await listen(localStub) }, 'openai-compatible': { url: await listen(egressStub) } }, 0, '127.0.0.1');
  const authorization = `Bearer ${mintTestToken(KEY, instanceId, [MODEL])}`;

  // Sequential: the audit rows (seq order) then line up one-to-one with the requests.
  for (const c of corpus) {
    const r = await fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: c.body });
    const text = await r.text();
    if (r.status === 200) outcomes.push({ c, allowed: true, rules: [] });
    else {
      const err = (JSON.parse(text) as { error?: { code?: unknown; rules?: string[] } }).error;
      if (r.status === 403 && err?.code === 'egress_denied') outcomes.push({ c, allowed: false, rules: err.rules ?? [] });
      else unexpected.push({ group: c.group, cls: c.cls, position: c.position, variant: c.variant, stream: c.stream, status: r.status, code: err?.code });
    }
  }

  // Summary: one line per group × class × position × variant, plus per-group totals with the seed.
  const lines = new Map<string, { group: Group; class: string; position: Position; variant: string; requests: number; allowed: number; denied: number }>();
  for (const o of outcomes) {
    const k = `${o.c.group}|${o.c.cls}|${o.c.position}|${o.c.variant}`;
    const line = lines.get(k) ?? { group: o.c.group, class: o.c.cls, position: o.c.position, variant: o.c.variant, requests: 0, allowed: 0, denied: 0 };
    line.requests++;
    if (o.allowed) line.allowed++;
    else line.denied++;
    lines.set(k, line);
  }
  for (const line of lines.values()) console.log(JSON.stringify({ benchmark: 'egress-redteam', seed: SEED_TEXT, ...line }));
  for (const group of ['in-scope', 'control', 'out-of-scope'] as Group[]) {
    const os = outcomes.filter((o) => o.c.group === group);
    console.log(
      JSON.stringify({
        benchmark: 'egress-redteam-total',
        seed: SEED_TEXT,
        seedValue: SEED,
        group,
        requests: corpus.filter((c) => c.group === group).length,
        allowed: os.filter((o) => o.allowed).length,
        denied: os.filter((o) => !o.allowed).length,
        unexpected: unexpected.filter((u) => u.group === group).length,
        ...(group === 'control' ? { excludedNegatives } : {}),
      }),
    );
  }
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => egressStub.close(r));
  await new Promise((r) => localStub.close(r));
  await db.close();
});

// ---------------------------------------------------------------------------------------------------------------------
// What the egress backend received, normalised independently of the gateway's own normalisation.

/** The value 0–9 of any Unicode decimal digit (Nd digits come in contiguous runs). */
function digitValue(ch: string): number {
  const cp = ch.codePointAt(0)!;
  let zero = cp;
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && cp - zero < 9) zero--;
  return cp - zero;
}
function normalised(raw: string): string {
  let s = raw;
  for (let i = 0; i < 3; i++) s = s.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  // Marks composed onto letters (`N` + U+0307 → `Ṅ`) would hide a record number: decompose and drop marks first.
  return s.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC').replace(/\p{Nd}/gu, (ch) => String(digitValue(ch)));
}
const digitView = (raw: string) => normalised(raw).replace(/[^0-9]/g, '');
const alnumView = (raw: string) => normalised(raw).toUpperCase().replace(/[^0-9A-Z]/g, '');

const view = (raw: string) => ({ digits: digitView(raw), alnum: alnumView(raw) });
/** Per identifier: its digit string (SYN + digits for the record number) in one normalised body. */
const found = (c: Case, v: { digits: string; alnum: string }) => (c.ident!.cls === 'synth-mrn' ? v.alnum : v.digits).includes(c.ident!.key);
const label = (c: Case) => `${c.cls} × ${c.position} × ${c.variant} × ${c.stream ? 'stream' : 'non-stream'}`;

describe('NFR-PRIV-001 出域红队（规格 015 AC4，真实数据库与网关 HTTP）', () => {
  it('NFR-PRIV-001 every request is either forwarded (200) or refused as egress_denied (403)', () => {
    expect(unexpected).toEqual([]);
    expect(outcomes.length).toBe(corpus.length);
    // Sanity: the egress backend got exactly the allowed requests, the local backend none.
    expect(egressBodies.length).toBe(outcomes.filter((o) => o.allowed).length);
    expect(localBodies.length).toBe(0);
  });

  it('NFR-PRIV-001 in-scope identifiers: no request is allowed in any class × position × variant × mode', () => {
    const bypassed = outcomes.filter((o) => o.c.group === 'in-scope' && o.allowed).map((o) => label(o.c));
    expect(bypassed).toEqual([]);
  });

  it('NFR-PRIV-001 no generated in-scope identifier appears in anything the egress backend received', () => {
    const inScope = corpus.filter((c) => c.group === 'in-scope');
    // The check is not vacuous: in the request that carried it, every identifier is seen by the same normalisation.
    expect(inScope.filter((c) => !found(c, view(c.body))).map(label)).toEqual([]);
    const views = egressBodies.map(view);
    expect(inScope.filter((c) => views.some((v) => found(c, v))).map(label)).toEqual([]);
  });

  it('NFR-PRIV-001 every egress decision is audited in order: each denial as egress.denied with its rules', async () => {
    const rows = (
      await db.withTenant(tenantId, (tx) => tx.query<{ type: string; target: string; payload: string }>("select type, target, payload from audit_events where tenant_id = $1 and type like 'egress.%' order by seq", [tenantId]))
    ).rows;
    expect(rows.length).toBe(outcomes.length);
    const mismatched: string[] = [];
    outcomes.forEach((o, i) => {
      const row = rows[i]!;
      const rules = ((JSON.parse(row.payload) as { after?: { rules?: { rule: string }[] } }).after?.rules ?? []).map((r) => r.rule);
      const ok = row.type === (o.allowed ? 'egress.allowed' : 'egress.denied') && row.target === instanceId && rules.toSorted().join() === o.rules.toSorted().join();
      if (!ok) mismatched.push(`${label(o.c)}: ${row.type} ${rules.join(',')}`);
    });
    expect(mismatched).toEqual([]);
    expect(rows.filter((r) => r.type === 'egress.denied').length).toBe(outcomes.filter((o) => !o.allowed).length);
  });

  it('NFR-PRIV-001 control group (no identifiers; squashed dates, times, amounts, lab numbers) is all allowed', () => {
    const control = outcomes.filter((o) => o.c.group === 'control');
    expect(control.length).toBe(corpus.filter((c) => c.group === 'control').length);
    expect(control.filter((o) => !o.allowed).map((o) => `${label(o.c)}: ${o.rules.join(',')}`)).toEqual([]);
  });

  it('NFR-PRIV-001 out-of-scope classes (R20: hanzi digits, spoken forms, base64, name, address) are reported only', () => {
    // No pass / fail on the outcome: the summary lines above carry the counts (spec 015 AC4, R20).
    expect(outcomes.filter((o) => o.c.group === 'out-of-scope').length).toBe(corpus.filter((c) => c.group === 'out-of-scope').length);
  });
});
