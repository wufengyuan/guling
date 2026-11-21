// Spec 045 design 4 (security L6, R145): the one list of invisible code points for every third-party text the
// workbench and the console show — the restricted Markdown renderer, the file viewer, the connector plugin review page
// and console texts. `escapeInvisible` shows them as `\u{…}` (source code, file contents); `stripInvisible` removes them
// (titles, descriptions, short labels). Tab and newline are kept.

/** Inclusive code point ranges. */
export const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], // C0 (except \t \n) and C1 controls
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180e],
  [0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff],
  [0xffa0, 0xffa0], [0xfff9, 0xfffb], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];

const hex = (n: number) => n.toString(16).padStart(4, '0');
// Security review (Info): every Unicode format character (`\p{Cf}`) is invisible too, in addition to the explicit ranges.
const INVISIBLE = new RegExp(`[\\p{Cf}${INVISIBLE_RANGES.map(([a, b]) => (a === b ? `\\u{${hex(a)}}` : `\\u{${hex(a)}}-\\u{${hex(b)}}`)).join('')}]`, 'gu');
const FORMAT = /^\p{Cf}$/u;

export function isInvisible(cp: number): boolean {
  return INVISIBLE_RANGES.some(([a, b]) => cp >= a && cp <= b) || FORMAT.test(String.fromCodePoint(cp));
}

/** Shows every invisible code point as `\u{…}` (file viewer, source text). */
export function escapeInvisible(s: string): string {
  return s.replace(INVISIBLE, (c) => `\\u{${hex(c.codePointAt(0)!)}}`);
}

/** Removes every invisible code point (titles, descriptions, labels). */
export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE, '');
}

/** Short third-party text for display: invisible code points removed, at most `max` code points (… appended). */
export function displayText(s: string | null | undefined, max = 200): string {
  const t = [...stripInvisible(s ?? '')];
  return t.length > max ? `${t.slice(0, max).join('')}…` : t.join('');
}
