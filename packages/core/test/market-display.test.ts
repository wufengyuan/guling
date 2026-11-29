// Spec 041 T004 (AC9): restricted Markdown, SVG allowlist (PX-E11 samples), PNG chunks, nested archive detection.
import { deflateSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { checkPng, checkSvg, isNestedArchive, sanitizeMarkdown, sensitiveFindings, svgScanText, validateSanitizedMarkdown } from '../src/index.ts';

function png(chunks: [string, Buffer][]): Buffer {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    parts.push(len, td, crc);
  }
  return Buffer.concat(parts);
}
const ihdr = (w = 16, h = 16) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b[8] = 8;
  b[9] = 6;
  return b;
};
const idat = deflateSync(Buffer.alloc(16 * 65));

describe('Markdown', () => {
  it('REQ-PLG-004 Markdown 去掉原始 HTML、图片与非 http 链接', () => {
    const md = '# 标题\n<script>alert(1)</script>\n<!-- hidden -->\n![x](https://example.invalid/a.png)\n[ok](https://example.invalid/) [bad](javascript:alert(1)) [anchor](#usage) [data](data:text/html,x)\n<img src=x onerror=y>\n[ref]: javascript:x\n[good]: https://example.invalid/\nA ‮RLO\u0007bell';
    const s = sanitizeMarkdown(md);
    // oxlint-disable-next-line no-control-regex -- asserting the bell character is gone
    expect(s).not.toMatch(/<script|<img|<!--|!\[|javascript:|data:|‮|\u0007/);
    expect(s).toContain('[ok](https://example.invalid/)');
    expect(s).toContain('[anchor](#usage)');
    expect(s).toContain('bad');
    expect(s).toContain('[good]: https://example.invalid/');
    expect(validateSanitizedMarkdown(s)).toBe(true);
    expect(validateSanitizedMarkdown('<b>x</b>')).toBe(false);
    expect(validateSanitizedMarkdown('x'.repeat(64 * 1024 + 1))).toBe(false);
  });
});

describe('SVG', () => {
  const ok = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z" fill="#000"/></svg>';
  it.each([
    ['script', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'element:script'],
    ['event attribute', '<svg xmlns="http://www.w3.org/2000/svg"><rect onload="x()"/></svg>', 'attribute:onload'],
    ['external href', '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://example.invalid/x.svg#a"/></svg>', 'element:use'],
    ['foreignObject', '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>', 'element:foreignobject'],
    ['url() fill', '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://example.invalid/x)"/></svg>', 'value:fill'],
    ['entity', '<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>', 'doctype-entity-cdata'],
    ['style', '<svg xmlns="http://www.w3.org/2000/svg"><style>*{}</style></svg>', 'element:style'],
  ])('REQ-PLG-004 SVG 图标严格白名单，脚本、事件属性、外部引用与 foreignObject 被拒（%s）', (_n, svg, problem) => {
    expect(checkSvg(svg)).toContain(problem);
  });
  it('REQ-PLG-004 合规 SVG 通过', () => {
    expect(checkSvg(ok)).toEqual([]);
  });
  it('REQ-PLG-004 无障碍属性 role / aria-label / aria-hidden 允许，其值照样检查', () => {
    expect(checkSvg('<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Synthetic icon"><rect aria-hidden="true" width="4" height="4"/></svg>')).toEqual([]);
    expect(checkSvg('<svg xmlns="http://www.w3.org/2000/svg" aria-label="javascript:x()"/>')).toContain('value:aria-label');
    expect(checkSvg('<svg xmlns="http://www.w3.org/2000/svg" aria-describedby="x"/>')).toContain('attribute:aria-describedby');
  });
});

describe('PNG', () => {
  it('REQ-PLG-004 PNG 图标的辅助块被拒', () => {
    expect(checkPng(png([['IHDR', ihdr()], ['IDAT', idat], ['IEND', Buffer.alloc(0)]]))).toEqual([]);
    expect(checkPng(png([['IHDR', ihdr()], ['tRNS', Buffer.from([0])], ['IDAT', idat], ['IEND', Buffer.alloc(0)]]))).toEqual([]);
    for (const aux of ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'gAMA']) expect(checkPng(png([['IHDR', ihdr()], [aux, Buffer.from('k\0v')], ['IDAT', idat], ['IEND', Buffer.alloc(0)]]))).toContain(`chunk:${aux}`);
    expect(checkPng(png([['IHDR', ihdr(4096, 16)], ['IDAT', idat], ['IEND', Buffer.alloc(0)]]))).toContain('dimensions');
    const good = png([['IHDR', ihdr()], ['IDAT', idat], ['IEND', Buffer.alloc(0)]]);
    expect(checkPng(Buffer.concat([good, Buffer.from('trailing')]))).toContain('data-after-iend');
    const badCrc = Buffer.from(good);
    badCrc[good.length - 13] = (badCrc[good.length - 13]! ^ 0xff);
    expect(checkPng(badCrc).some((p) => p.startsWith('crc:'))).toBe(true);
    expect(checkPng(Buffer.from('GIF89a'))).toContain('signature');
  });
});

describe('嵌套压缩', () => {
  it('REQ-PLG-004 以扩展名与文件头识别嵌套压缩内容', () => {
    expect(isNestedArchive('a/b.zip', Buffer.alloc(4))).toBe(true);
    expect(isNestedArchive('a/b.bin', Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    expect(isNestedArchive('a/b.dat', Buffer.from([0x1f, 0x8b, 8, 0]))).toBe(true);
    const t = Buffer.alloc(512);
    t.write('ustar', 257, 'latin1');
    expect(isNestedArchive('a/b.dat', t)).toBe(true);
    expect(isNestedArchive('a/b.js', Buffer.from('module.exports = 1'))).toBe(false);
  });
});

const svg = (t: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${t}</title></svg>`;
describe('SVG 文本中的字符引用（安全复审 L6）', () => {
  it('REQ-PLG-004 SVG 文本内容中的字符引用被拒', () => {
    expect(checkSvg(svg('合成图标'))).toEqual([]);
    expect(checkSvg(svg('&#49;&#51;&#56;'))).toContain('text-reference');
    expect(checkSvg(svg('a &amp; b'))).toContain('text-reference');
  });
});

describe('SVG 图标的敏感数据扫描文本（自测 2026-11-29）', () => {
  // A plugin icon drawn with path coordinates such as "A18 18 0 0 1 50 42": the identifier rules join digits separated by
  // spaces or dots, so the raw SVG read as a mobile number and the server refused the whole intake report.
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M14 42 A18 18 0 0 1 50 42" fill="none" stroke="#2563eb" stroke-width="4"/><rect x="10" y="46" width="44" height="6" rx="3"/></svg>';
  it('几何属性（路径坐标、尺寸、变换）不参与扫描，图标不再被误判为手机号', () => {
    expect(sensitiveFindings(ICON)).toContain('手机号');
    expect(sensitiveFindings(svgScanText(ICON))).toEqual([]);
  });
  it('文字内容与非几何属性值照样扫描', () => {
    expect(sensitiveFindings(svgScanText('<svg xmlns="http://www.w3.org/2000/svg"><title>联系 138 0013 8000</title></svg>'))).toContain('手机号');
    expect(sensitiveFindings(svgScanText('<svg xmlns="http://www.w3.org/2000/svg" aria-label="13800138000"><path d="M0 0"/></svg>'))).toContain('手机号');
    expect(sensitiveFindings(svgScanText('<svg xmlns="http://www.w3.org/2000/svg"><g id="p-110101199003071234"/></svg>'))).toContain('身份证号');
  });
});
