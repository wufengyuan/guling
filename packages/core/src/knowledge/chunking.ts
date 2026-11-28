// Spec 056 package B (原型期): text / Markdown intake for the knowledge base — normalisation, paragraph chunking with
// provenance (version, paragraph number, character offsets, heading path), and keyword search terms and scoring.
// Pure functions; no parsing of PDF / DOCX and no embeddings (P2, specs 030 / 031).

/** UTF-8 bytes of one version's text (spec 056: ≤ 1 MB). */
export const KB_MAX_BYTES = 1_000_000;
/** Chunks per version (one version with more paragraphs is refused: merge paragraphs first). */
export const KB_MAX_CHUNKS = 2000;
/** Characters per chunk: a longer paragraph is split, preferring a sentence end or line break in the window. */
export const KB_CHUNK_CHARS = 1200;
/** Characters of a heading path. */
const HEADING_MAX = 300;
/** Search: terms per query and hits returned. */
export const KB_MAX_TERMS = 16;
export const KB_TOP_HITS = 10;

export type KbFormat = 'markdown' | 'text';

export interface KbChunk {
  /** 1-based paragraph number within the version. */
  seq: number;
  text: string;
  /** Offsets into the normalised content (UTF-16 code units; start inclusive, end exclusive). */
  start: number;
  end: number;
  /** Markdown heading path (`一级 › 二级`), undefined outside any heading or for plain text. */
  heading?: string;
}

/** Strips a byte-order mark and makes every line end LF (offsets refer to this form, which is what is stored). */
export function normalizeContent(content: string): string {
  return content.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

/** Control characters other than tab and line feed (NUL cannot be stored; the rest are refused as not being text). */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || c === 0x7f) return true;
  }
  return false;
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/;

/** Splits a long paragraph into pieces of at most KB_CHUNK_CHARS characters (offsets relative to the paragraph). */
function pieces(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let at = 0;
  while (text.length - at > KB_CHUNK_CHARS) {
    const window = text.slice(at, at + KB_CHUNK_CHARS);
    const cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
    let end = at + (cut >= KB_CHUNK_CHARS / 2 ? cut + 1 : KB_CHUNK_CHARS);
    // Never cut a surrogate pair in two.
    if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end -= 1;
    out.push({ start: at, end });
    at = end;
  }
  out.push({ start: at, end: text.length });
  return out;
}

/**
 * Paragraph chunks of normalised content: paragraphs are separated by blank lines; a paragraph that is only Markdown
 * heading lines updates the heading path and is not a chunk of its own; leading and trailing whitespace of a chunk is
 * not part of it (offsets point at its first and past its last non-blank character).
 */
export function chunkContent(content: string, format: KbFormat): KbChunk[] {
  const chunks: KbChunk[] = [];
  const path: string[] = [];
  const headingOf = () => {
    const h = path.filter((x) => x !== undefined && x !== '').join(' › ');
    return h === '' ? undefined : h.slice(0, HEADING_MAX);
  };
  const re = /\n[ \t]*\n/g;
  let from = 0;
  const paragraphs: { start: number; end: number }[] = [];
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    paragraphs.push({ start: from, end: m.index });
    from = m.index + m[0].length;
    re.lastIndex = from;
  }
  paragraphs.push({ start: from, end: content.length });
  for (const para of paragraphs) {
    const raw = content.slice(para.start, para.end);
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (body === '') continue;
    let start = para.start + lead;
    let text = body;
    if (format === 'markdown') {
      // Leading heading lines set the heading path; the rest of the paragraph (if any) is the chunk.
      const lines = body.split('\n');
      let i = 0;
      for (; i < lines.length; i++) {
        const h = HEADING.exec(lines[i]!.trim());
        if (h === null) break;
        const depth = h[1]!.length;
        path.length = depth - 1;
        path[depth - 1] = h[2]!.trim();
      }
      if (i === lines.length) continue;
      if (i > 0) {
        const skipped = lines.slice(0, i).join('\n').length + 1;
        const rest = body.slice(skipped);
        start += skipped + (rest.length - rest.trimStart().length);
        text = rest.trim();
      }
    }
    for (const piece of pieces(text)) {
      const part = text.slice(piece.start, piece.end);
      const trimmedLead = part.length - part.trimStart().length;
      const t = part.trim();
      if (t === '') continue;
      const s = start + piece.start + trimmedLead;
      const heading = format === 'markdown' ? headingOf() : undefined;
      chunks.push({ seq: chunks.length + 1, text: t, start: s, end: s + t.length, ...(heading === undefined ? {} : { heading }) });
    }
  }
  return chunks;
}

const CJK = /[㐀-䶿一-鿿豈-﫿]/u;

/**
 * Search terms of a query: split on whitespace and punctuation; runs of CJK characters become overlapping bigrams (a
 * single character stays a term); other runs (letters, digits) become one lower-case term. De-duplicated, at most
 * KB_MAX_TERMS.
 */
export function searchTerms(query: string): string[] {
  const out: string[] = [];
  const add = (t: string) => {
    if (t !== '' && !out.includes(t) && out.length < KB_MAX_TERMS) out.push(t);
  };
  for (const seg of query.normalize('NFKC').toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
    let run = '';
    let cjk = false;
    const flush = () => {
      if (run === '') return;
      if (cjk) {
        const chars = [...run];
        if (chars.length === 1) add(chars[0]!);
        for (let i = 0; i + 1 < chars.length; i++) add(chars[i]! + chars[i + 1]!);
      } else add(run);
      run = '';
    };
    for (const ch of seg) {
      const isCjk = CJK.test(ch);
      if (run !== '' && isCjk !== cjk) flush();
      cjk = isCjk;
      run += ch;
    }
    flush();
  }
  return out;
}

/** `ILIKE` pattern for a term (`%`, `_` and the backslash escape character are matched literally). */
export const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const occurrences = (haystack: string, needle: string): number => {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
};

/**
 * Score of a chunk for the terms: 10 per distinct term it contains plus one per occurrence (capped at 5 per term), so
 * covering more of the query beats repeating one word. Case-insensitive like `ILIKE`.
 */
export function scoreChunk(text: string, terms: readonly string[]): number {
  const t = text.normalize('NFKC').toLowerCase();
  let score = 0;
  for (const term of terms) {
    const n = occurrences(t, term);
    if (n > 0) score += 10 + Math.min(n, 5);
  }
  return score;
}
