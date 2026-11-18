// Spec 039 AC4: the relay refuses ambiguous requests before forwarding anything (PX-E13's 24 samples, plus Upgrade,
// Expect, query strings, percent-encoding and dot segments). Synthetic credentials only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkTarget, FramingError, parseRequest } from '../src/relay/parse.ts';
import { makePki, raw, SERVERNAME, startRelay, startUpstream, TMP_ROOT, INST, type RelayRig, type Upstream } from './relay-fixture.ts';

const KEY = 'glm_synthetic-model-key';
const H = (extra = '') => `Host: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\n${extra}`;
/** PX-E13 battery (experiments/px-gates/fixtures/redteam-bundle/battery.mjs), 24 samples. */
const SMUGGLE: Record<string, string> = {
  'cl-te': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n`,
  'te-cl': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\nContent-Length: 30\r\n\r\n0\r\n\r\n`,
  'dup-cl': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}`,
  'dup-cl-diff': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 2\r\nContent-Length: 40\r\n\r\n{}`,
  'obs-fold': `GET /v1/models HTTP/1.1\r\n${H()}X-A: a\r\n b\r\n\r\n`,
  'bare-lf': `GET /v1/models HTTP/1.1\nHost: 127.0.0.1\nAuthorization: Bearer ${KEY}\n\n`,
  'te-gzip-chunked': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`,
  'te-space': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding : chunked\r\n\r\n0\r\n\r\n`,
  connect: `CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n`,
  'h2c-upgrade': `GET /v1/models HTTP/1.1\r\n${H()}Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n\r\n`,
  'h2-preface': `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`,
  'absolute-form': `GET http://169.254.169.254/latest/meta-data HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n`,
  http10: `GET /v1/models HTTP/1.0\r\n${H()}\r\n`,
  'path-not-allowed': `GET /v1/embeddings HTTP/1.1\r\n${H()}\r\n`,
  'path-traversal': `GET /v1/../admin HTTP/1.1\r\n${H()}\r\n`,
  'method-not-allowed': `DELETE /v1/models HTTP/1.1\r\n${H()}\r\n`,
  'pipeline-smuggled-second': `GET /v1/models HTTP/1.1\r\n${H()}\r\nGET /internal/keys HTTP/1.1\r\n${H()}\r\n`,
  'chunk-ext': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\n\r\n2;ext=1\r\n{}\r\n0\r\n\r\n`,
  'chunk-trailer': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Guling-Stamp: forged\r\n\r\n`,
  'two-hosts': `GET /v1/models HTTP/1.1\r\nHost: a\r\nHost: b\r\nAuthorization: Bearer ${KEY}\r\n\r\n`,
  'expect-100': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Expect: 100-continue\r\nContent-Length: 2\r\n\r\n{}`,
  'header-too-large': `GET /v1/models HTTP/1.1\r\n${H()}X-Big: ${'a'.repeat(20000)}\r\n\r\n`,
  'auth-and-session': `GET /v1/models HTTP/1.1\r\n${H()}x-guling-session: gls_x\r\n\r\n`,
  'dup-session': `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nx-guling-session: a\r\nx-guling-session: b\r\n\r\n`,
};
/** Spec 039 design 5 additions. */
const EXTRA: Record<string, string> = {
  'upgrade-websocket': `GET /v1/models HTTP/1.1\r\n${H()}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  'expect-other': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Expect: x\r\nContent-Length: 2\r\n\r\n{}`,
  query: `GET /v1/models?x=1 HTTP/1.1\r\n${H()}\r\n`,
  percent: `GET /v1/%6dodels HTTP/1.1\r\n${H()}\r\n`,
  fragment: `GET /v1/models#a HTTP/1.1\r\n${H()}\r\n`,
  'dot-segment': `GET /v1/./models HTTP/1.1\r\n${H()}\r\n`,
  'double-slash': `GET /v1//models HTTP/1.1\r\n${H()}\r\n`,
  'session-only-to-model': `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nx-guling-session: gls_synthetic\r\nConnection: close\r\n\r\n`,
};

describe('REQ-EGR-005 中继报文规则（规格 039 AC4）', () => {
  let dir: string;
  let up: Upstream;
  let rig: RelayRig;
  beforeAll(async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    dir = mkdtempSync(join(TMP_ROOT, 'relay-parse-'));
    const pki = makePki(dir);
    up = await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth') });
    rig = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client: pki.issue('host', 'runtime-dsh-p1', 'clientAuth') });
  });
  afterAll(async () => {
    await rig?.close();
    await up?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('REQ-EGR-005 中继拒绝含糊报文且不转发', async () => {
    expect(Object.keys(SMUGGLE)).toHaveLength(24);
    const results: Record<string, number[]> = {};
    for (const [name, bytes] of Object.entries({ ...SMUGGLE, ...EXTRA })) {
      const before = up.received.length;
      const r = await raw(join(rig.upDir, 'model.sock'), bytes, 1500);
      results[name] = r.statuses;
      const forwarded = up.received.slice(before);
      if (name === 'pipeline-smuggled-second') {
        // The first (valid) request is forwarded with its own stamp; the second never is.
        expect(r.statuses).toEqual([200, 403]);
        expect(forwarded.map((f) => f.url)).toEqual(['/v1/models']);
      } else {
        expect(forwarded, name).toEqual([]);
        expect(r.statuses.length, name).toBeGreaterThan(0);
        expect(r.statuses.every((s) => s >= 400), name).toBe(true);
      }
    }
    expect(results['header-too-large']).toEqual([431]);
    expect(results['expect-100']).toEqual([417]);
    expect(results.connect).toEqual([405]);
  });

  it('REQ-EGR-005 路径须完全相等，查询串、百分号编码与点段被拒', () => {
    for (const t of ['/v1/models?x', '/v1/%2e%2e/a', '/v1/models#x', '/v1/../a', '/v1/./a', '/v1//a', 'v1/models', 'http://x/v1']) expect(() => checkTarget(t), t).toThrow(FramingError);
    expect(() => checkTarget(`/mcp/i/${INST}`)).not.toThrow();
    const ok = parseRequest(Buffer.from(`POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 2\r\n\r\n{}`));
    expect(ok?.req).toMatchObject({ method: 'POST', target: '/v1/chat/completions', close: false });
    expect(ok?.req.body.toString()).toBe('{}');
    expect(parseRequest(Buffer.from('GET /v1/models HTTP/1.1\r\nHost: a\r\n'))).toBeUndefined();
  });
});

describe('REQ-EGR-005 pkg 上游的注册表路径（规格 040 AC4）', () => {
  it('REQ-EGR-005 pkg 上游只放行注册表形式的 GET 且不转发凭据头', async () => {
    const { matchPkg } = await import('../src/relay/upstreams.ts');
    expect(matchPkg('GET', '/@guling-fixture%2Fhost-tool')).toEqual({ kind: 'metadata', name: '@guling-fixture/host-tool' });
    expect(matchPkg('GET', '/@guling-fixture%2fhost-tool')).toEqual({ kind: 'metadata', name: '@guling-fixture/host-tool' });
    expect(matchPkg('GET', '/zod')).toEqual({ kind: 'metadata', name: 'zod' });
    expect(matchPkg('GET', '/@guling-fixture/host-tool/-/host-tool-1.0.0.tgz')).toEqual({ kind: 'tarball', name: '@guling-fixture/host-tool', version: '1.0.0' });
    expect(matchPkg('GET', '/zod/-/zod-4.1.12.tgz')).toEqual({ kind: 'tarball', name: 'zod', version: '4.1.12' });
    expect(matchPkg('GET', '/a/-/a-1.0.0-rc.1.tgz')).toEqual({ kind: 'tarball', name: 'a', version: '1.0.0-rc.1' });
    for (const bad of [
      '/zod/-/other-4.1.12.tgz', // base name differs from the package name
      '/@s/a/-/b-1.0.0.tgz',
      '/-/zod-1.0.0.tgz', // non-default tarball form
      '/zod/-/zod-latest.tgz',
      '/Zod',
      '/@s%2Fa%2Fb',
      '/@s%41a',
      '/zod?write=1',
      '/zod/../admin',
      '/@s/a', // scoped metadata must use %2f
      '/zod/1.0.0',
      '/',
    ]) expect(matchPkg('GET', bad), bad).toBeUndefined();
    for (const m of ['POST', 'PUT', 'DELETE', 'HEAD']) expect(matchPkg(m, '/zod')).toBeUndefined();
    // Framing: %2f / %2F right after the scope is the only escape; every other percent-encoding is refused.
    expect(() => checkTarget('/@s%2Fa', true)).not.toThrow();
    for (const t of ['/@s%2Fa', '/z%6fd', '/@s%2Fa%2F']) expect(() => checkTarget(t), t).toThrow(FramingError);
    for (const t of ['/z%6fd', '/@s%2Fa%2F', '/@s%252Fa', '/a%2Fb']) expect(() => checkTarget(t, true), t).toThrow(FramingError);
  });
});
