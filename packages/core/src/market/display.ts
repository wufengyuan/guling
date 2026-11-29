// Display resources (spec 041 AC9, ADR-0047 "市场与条目"): restricted Markdown, the PX-E11 SVG allowlist, PNG critical
// chunks, nested archive detection. Self-contained (copied into the intake sandbox root; the server re-checks with the
// same functions). No dependency outside this file.
import { crc32 } from 'node:zlib';

export const README_MAX_BYTES = 64 * 1024;
export const ICON_MAX_BYTES = 256 * 1024;
export const ICON_MAX_SIDE = 1024;

// C0 / C1 controls (keeping \t and \n), DEL, and the bidirectional controls.
// oxlint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const safeTarget = (t: string) => /^(https?:\/\/[^\s<>"'`]+|#[A-Za-z0-9_-]*)$/i.test(t.trim());

/** Restricted Markdown: no raw HTML or comments, no images, links only to http(s) or in-page anchors, no controls. */
export function sanitizeMarkdown(input: string): string {
  let s = input.replace(/\r\n?/g, '\n').replace(CONTROLS, '');
  s = s.replace(/<!--[\s\S]*?(-->|$)/g, '');
  s = s.replace(/<\/?[A-Za-z!?][^<>]*>/g, '');
  s = s.replace(/</g, '&lt;');
  // Images (inline and reference style) disappear entirely.
  s = s.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '').replace(/!\[[^\]\n]*\]\[[^\]\n]*\]/g, '');
  s = s.replace(/\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_m, text: string, target: string) => (safeTarget(target) ? `[${text}](${target.trim()})` : text));
  s = s.replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*$/gm, (line) => (safeTarget(line.slice(line.indexOf(']:') + 2)) ? line : ''));
  return s;
}

/** The server's re-check: a sanitised README is a fixed point of the sanitiser and within the size limit. */
export const validateSanitizedMarkdown = (text: string) => Buffer.byteLength(text) <= README_MAX_BYTES && sanitizeMarkdown(text) === text;

const SVG_EL = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'title', 'desc', 'defs', 'lineargradient', 'radialgradient', 'stop']);
const SVG_AT = new Set(['xmlns', 'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'clip-rule', 'transform', 'id', 'offset', 'stop-color', 'stop-opacity', 'gradientunits',
  // Inert accessibility attributes (DSH plugin icons use them, e.g. dsh-medical-anonymizer); values are still checked below.
  'role', 'aria-label', 'aria-hidden']);

/** PX-E11 SVG allowlist: problems found (empty = acceptable). Anything not understood is a problem; no repair. */
export function checkSvg(text: string): string[] {
  const problems: string[] = [];
  if (Buffer.byteLength(text) > ICON_MAX_BYTES) problems.push('too-large');
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(text)) problems.push('doctype-entity-cdata');
  const body = text.replace(/^\s*<\?xml[^?]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<\?/.test(body)) problems.push('processing-instruction');
  let svgRoot = false;
  for (const m of body.matchAll(/<\/?\s*([A-Za-z][\w:.-]*)([^>]*)>/g)) {
    const el = m[1]!.toLowerCase();
    if (el === 'svg') svgRoot = true;
    if (!SVG_EL.has(el)) {
      problems.push(`element:${el}`);
      continue;
    }
    const attrs = m[2]!.replace(/\/\s*$/, '');
    const rest = attrs.replace(/([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g, '');
    if (rest.trim() !== '') problems.push('attribute-syntax');
    for (const a of attrs.matchAll(/([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      const name = a[1]!.toLowerCase();
      const val = a[3] ?? a[4] ?? '';
      if (!SVG_AT.has(name)) problems.push(`attribute:${name}`);
      else if (/javascript:|data:|&|url\((?!#)/i.test(val) || (name === 'xmlns' && val !== 'http://www.w3.org/2000/svg')) problems.push(`value:${name}`);
    }
  }
  const textContent = body.replace(/<\/?\s*[A-Za-z][\w:.-]*[^>]*>/g, '');
  if (/[<>]/.test(textContent)) problems.push('stray-markup');
  // Security re-review L6: character references in text content (e.g. in <title>) could hide text from the scan, as in values.
  if (textContent.includes('&')) problems.push('text-reference');
  if (!svgRoot) problems.push('no-svg-root');
  return [...new Set(problems)];
}

// Geometry attributes hold only numbers and path commands; identifier rules that join digits separated by spaces or dots
// read coordinates such as "A18 18 0 0 1 50 42" as a mobile number. Every other value and all text content is scanned.
const SVG_GEOMETRY = new Set(['viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'stroke-width', 'stroke-dasharray', 'opacity', 'fill-opacity', 'stroke-opacity', 'transform', 'offset', 'stop-opacity']);

/** The text of an SVG icon to scan for identifiers: text content and non-geometry attribute values, one per line. */
export function svgScanText(text: string): string {
  const parts: string[] = [];
  const body = text.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of body.matchAll(/<\/?\s*[A-Za-z][\w:.-]*([^>]*)>/g)) {
    for (const a of m[1]!.matchAll(/([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      if (!SVG_GEOMETRY.has(a[1]!.toLowerCase())) parts.push(a[3] ?? a[4] ?? '');
    }
  }
  parts.push(body.replace(/<\/?\s*[A-Za-z][\w:.-]*[^>]*>/g, '\n'));
  return parts.join('\n');
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_ALLOWED = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS']);

/** PNG: only the critical chunks and tRNS, valid CRCs, IHDR first, IEND last, nothing after it, side ≤ 1024. */
export function checkPng(buf: Buffer): string[] {
  const problems: string[] = [];
  if (buf.length > ICON_MAX_BYTES) problems.push('too-large');
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return [...problems, 'signature'];
  let off = 8;
  let first = true;
  let ended = false;
  while (off < buf.length) {
    if (ended) {
      problems.push('data-after-iend');
      break;
    }
    if (off + 12 > buf.length) {
      problems.push('truncated');
      break;
    }
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    if (off + 12 + len > buf.length) {
      problems.push('truncated');
      break;
    }
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(buf.subarray(off + 4, off + 8 + len)) !== crc) problems.push(`crc:${type.replace(/[^A-Za-z]/g, '?')}`);
    if (!PNG_ALLOWED.has(type)) problems.push(`chunk:${type.replace(/[^A-Za-z]/g, '?')}`);
    if (first && type !== 'IHDR') problems.push('ihdr-first');
    if (type === 'IHDR') {
      if (len !== 13) problems.push('ihdr');
      else if (buf.readUInt32BE(off + 8) > ICON_MAX_SIDE || buf.readUInt32BE(off + 12) > ICON_MAX_SIDE || buf.readUInt32BE(off + 8) === 0 || buf.readUInt32BE(off + 12) === 0) problems.push('dimensions');
    }
    if (type === 'IEND') ended = true;
    first = false;
    off += 12 + len;
  }
  if (!ended && !problems.includes('truncated')) problems.push('no-iend');
  return [...new Set(problems)];
}

const NESTED_EXT = /\.(zip|gz|tgz|tar|br|7z|jar|war|ear|xz|bz2|zst|rar|apk|whl|nupkg|crx|xpi|lz|lzma|cab|iso)$/i;
/** Nested compressed or packed content (by extension or magic bytes): not unpacked, listed as "含无法扫描的内容". */
export function isNestedArchive(path: string, head: Uint8Array): boolean {
  if (NESTED_EXT.test(path)) return true;
  const b = Buffer.from(head.subarray(0, 512));
  const starts = (...bytes: number[]) => bytes.every((x, i) => b[i] === x);
  return starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x1f, 0x8b) || starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c) || starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)
    || starts(0x42, 0x5a, 0x68) || starts(0x28, 0xb5, 0x2f, 0xfd) || starts(0x52, 0x61, 0x72, 0x21) || starts(0x4d, 0x53, 0x43, 0x46)
    || (b.length >= 262 && b.subarray(257, 262).toString('latin1') === 'ustar');
}
