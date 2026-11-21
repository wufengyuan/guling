// Spec 045 T006 (AC5, design 4, security L6): the shared invisible code point list, code point by code point, and the three
// users (restricted Markdown, file viewer, connector plugin review page) importing the same module.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INVISIBLE_RANGES, displayText, escapeInvisible, isInvisible, stripInvisible } from '../../src/text/invisible.ts';
import { parseBlocks } from '../../src/components/SafeMarkdown.tsx';

const SRC = join(import.meta.dirname, '..', '..', 'src');
const MUST = [
  ...Array.from({ length: 9 }, (_, i) => i), 0x0b, 0x0c, 0x0d, 0x1f, 0x7f, 0x80, 0x9f, 0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180e,
  0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0x206f, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xfffa, 0xfffb,
  0xe0000, 0xe0001, 0xe0041, 0xe007f, 0xe0100, 0xe01ef,
];

describe('AC5 共享的不可见字符处理', () => {
  it('REQ-CH-009 共享不可见字符处理覆盖完整清单并用于受限 Markdown、文件查看器与控制台文本', () => {
    for (const cp of MUST) {
      const ch = String.fromCodePoint(cp);
      expect(isInvisible(cp), cp.toString(16)).toBe(true);
      expect(stripInvisible(`a${ch}b`), cp.toString(16)).toBe('ab');
      expect(escapeInvisible(`a${ch}b`), cp.toString(16)).toBe(`a\\u{${cp.toString(16).padStart(4, '0')}}b`);
    }
    // Every range end point, and visible neighbours stay.
    for (const [a, b] of INVISIBLE_RANGES) for (const cp of [a, b]) expect(isInvisible(cp)).toBe(true);
    for (const ok of ['\t', '\n', ' ', 'A', '中', '😀', '®', '‧', '‰', '︐', '0'.normalize()]) expect(stripInvisible(`x${ok}y`), ok.codePointAt(0)!.toString(16)).toBe(`x${ok}y`);
    expect(displayText('a\u202eb'.repeat(3), 4)).toBe('abab…');
    // The restricted Markdown renderer strips them through the same module.
    expect(JSON.stringify(parseBlocks('标题\u202e\u2028文本\u{E0041}').blocks)).not.toMatch(/\u202e|\u2028|\u{E0041}/u);
    // Static check: the three users import the shared module and define no list of their own.
    for (const f of ['components/SafeMarkdown.tsx', 'console/market/FileViewer.tsx', 'console/PluginsPage.tsx']) {
      const src = readFileSync(join(SRC, f), 'utf8');
      expect(src, f).toMatch(/from '\.\.\/(\.\.\/)?text\/invisible\.ts'/);
      expect(src, f).not.toMatch(/\\u200b-\\u200f|\\u202a-\\u202e/);
    }
  });
});

describe('规格 045 安全审查 Info：格式字符类', () => {
  it('REQ-CH-009 Unicode 格式字符（Cf）全部视为不可见', () => {
    // Cf code points outside the explicit ranges: Arabic number signs, Syriac abbreviation mark, Kaithi number sign,
    // Egyptian hieroglyph format controls, musical symbol formatting
    for (const cp of [0x0600, 0x0605, 0x06dd, 0x070f, 0x0890, 0x08e2, 0x110bd, 0x110cd, 0x13430, 0x1bca0, 0x1d173, 0x1d17a]) {
      const c = String.fromCodePoint(cp);
      expect(/\p{Cf}/u.test(c), cp.toString(16)).toBe(true);
      expect(isInvisible(cp), cp.toString(16)).toBe(true);
      expect(escapeInvisible(`a${c}b`)).toBe(`a\\u{${cp.toString(16).padStart(4, '0')}}b`);
      expect(stripInvisible(`a${c}b`)).toBe('ab');
    }
    // visible text is untouched
    expect(stripInvisible('合成文本 abc 123')).toBe('合成文本 abc 123');
  });
});
