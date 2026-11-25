// Spec 051 (security review M4): only /plugin-frame/ may be framed, and only as an opaque-origin sandbox without network;
// every other page keeps X-Frame-Options DENY and frame-ancestors 'none'.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const EDGE = join(import.meta.dirname, '../../../deploy/compose/edge');
const nginx = readFileSync(join(EDGE, 'nginx.conf'), 'utf8');
const common = readFileSync(join(EDGE, 'security-headers.conf'), 'utf8');
const block = (start: string) => {
  const i = nginx.indexOf(start);
  return nginx.slice(i, nginx.indexOf('\n  }', i));
};

describe('REQ-CH-008 插件框架的边缘响应头（规格 051）', () => {
  it('其他页面不可被嵌入，并显式只允许同源子框架', () => {
    expect(common).toContain('X-Frame-Options DENY');
    expect(common).toMatch(/frame-ancestors 'none'/);
    expect(common).toMatch(/frame-src 'self'/);
  });

  it('/plugin-frame/ 只以不透明源沙箱被本站嵌入：无网络、无同源、无表单、查询串不进日志', () => {
    const b = block('location ^~ /plugin-frame/');
    expect(b).not.toContain('security-headers.conf');
    const csp = /Content-Security-Policy "([^"]+)"/.exec(b)?.[1] ?? '';
    expect(csp).toMatch(/^sandbox allow-scripts;/);
    expect(csp).not.toMatch(/allow-same-origin|allow-forms|allow-popups|allow-top-navigation/);
    for (const d of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'", "img-src data: blob:"]) expect(csp).toContain(d);
    expect(b).toContain('X-Frame-Options SAMEORIGIN');
    expect(b).toContain('X-DNS-Prefetch-Control off');
    expect(b).toContain('guling_noargs');
  });
});
