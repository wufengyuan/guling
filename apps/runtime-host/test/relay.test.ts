// Spec 039 AC4: relay header rules, stamps, credential headers, connection limit, mTLS misconfigurations, connection
// reuse and refusal counters. Synthetic credentials only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { Agent } from 'node:https';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { newStampKey, parseStamp, sha256Hex } from '@guling/relay-stamp';
import { InstanceRelays } from '../src/relay/relay.ts';
import { DP_UPSTREAM, MODEL_UPSTREAM, PKG_UPSTREAM } from '../src/relay/upstreams.ts';
import { HOST_ID, INST, makePki, raw, SERVERNAME, startRelay, startUpstream, TENANT, TMP_ROOT, type Pki, type RelayRig, type Upstream } from './relay-fixture.ts';

const KEY = 'glm_synthetic-model-key';
const SESSION = 'gls_synthetic-session';

describe('REQ-EGR-005 个人实例中继（规格 039 AC4）', () => {
  let dir: string;
  let pki: Pki;
  let up: Upstream;
  let rig: RelayRig;
  let client: { cert: string; key: string };
  beforeAll(async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    dir = mkdtempSync(join(TMP_ROOT, 'relay-'));
    pki = makePki(dir);
    client = pki.issue('host', HOST_ID, 'clientAuth');
    up = await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth') });
    rig = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client });
  });
  afterAll(async () => {
    await rig?.close();
    await up?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const model = () => join(rig.upDir, 'model.sock');
  const dp = () => join(rig.upDir, 'dp.sock');

  it('REQ-EGR-005 中继删除伪造的标注、转发与逐跳头并保留会话凭据头', async () => {
    const before = up.received.length;
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    const r = await raw(dp(), `POST /mcp/i/${INST} HTTP/1.1\r\nHost: evil\r\nx-guling-session: ${SESSION}\r\nX-Guling-Stamp: eyJmb3JnZWQiOnRydWV9.AAAA\r\nX-Guling-Instance: other\r\nX-Forwarded-For: 10.0.0.1\r\nForwarded: for=10.0.0.1\r\nVia: 1.1 evil\r\nX-Real-IP: 10.0.0.2\r\nKeep-Alive: timeout=5\r\nProxy-Authorization: Basic eA==\r\nTE: trailers\r\nConnection: close, X-Hop\r\nX-Hop: 1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    expect(r.statuses).toEqual([200]);
    const got = up.received.slice(before);
    expect(got).toHaveLength(1);
    const h = got[0]!.headers;
    expect(h['x-guling-session']).toBe(SESSION);
    for (const n of ['x-guling-instance', 'x-forwarded-for', 'forwarded', 'via', 'x-real-ip', 'keep-alive', 'proxy-authorization', 'te', 'x-hop', 'authorization']) expect(h[n], n).toBeUndefined();
    const stamp = parseStamp(String(h['x-guling-stamp']));
    expect(stamp?.claims).toMatchObject({ host: HOST_ID, tenant: TENANT, inst: INST, m: 'POST', p: `/mcp/i/${INST}`, bd: sha256Hex(body) });
    expect(verify(null, Buffer.from(stamp!.encoded), createPublicKey(rig.key.publicKeyPem), stamp!.signature)).toBe(true);
    expect(got[0]!.body).toBe(body);
    expect(got[0]!.clientSan).toBe(`DNS:${HOST_ID}`);
  });

  it('REQ-EGR-005 Host 设为上游名称', async () => {
    const before = up.received.length;
    await raw(model(), `GET /v1/models HTTP/1.1\r\nHost: 169.254.169.254\r\nAuthorization: Bearer ${KEY}\r\nConnection: close\r\n\r\n`);
    expect(up.received[before]!.headers.host).toBe(new URL(up.url).host);
  });

  it('REQ-EGR-005 凭据头按上游固定', async () => {
    const before = up.received.length;
    const cases: [string, string, string][] = [
      [dp(), `POST /mcp/i/${INST}`, `Authorization: Bearer ${KEY}\r\n`],
      [model(), 'GET /v1/models', `x-guling-session: ${SESSION}\r\n`],
      [model(), 'GET /v1/models', `Authorization: Bearer ${KEY}\r\nx-guling-session: ${SESSION}\r\n`],
      [model(), 'GET /v1/models', `Authorization: Bearer a\r\nAuthorization: Bearer b\r\n`],
    ];
    for (const [sock, line, cred] of cases) {
      const r = await raw(sock, `${line} HTTP/1.1\r\nHost: x\r\n${cred}Content-Length: 0\r\n\r\n`);
      expect(r.statuses, line).toEqual([400]);
    }
    expect(up.received.length).toBe(before);
    const ok = await raw(model(), `GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nConnection: close\r\n\r\n`);
    expect(ok.statuses).toEqual([200]);
    expect(up.received[before]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('REQ-EGR-005 流水线上每个请求各自带标注，越权的后续请求被拒', async () => {
    const before = up.received.length;
    const req = `GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\n\r\n`;
    const r = await raw(model(), `${req}${req}GET /v1/admin HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\n\r\n`);
    expect(r.statuses).toEqual([200, 200, 403]);
    const stamps = up.received.slice(before).map((g) => parseStamp(String(g.headers['x-guling-stamp']))!.claims);
    expect(stamps).toHaveLength(2);
    expect(stamps[0]!.n).not.toBe(stamps[1]!.n);
  });

  it('REQ-EGR-005 每实例连接上限', async () => {
    const limited = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client, extra: { connMax: 4 } });
    const socks: Socket[] = [];
    try {
      const statuses = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<string>((resolve) => {
        const s = connect(join(limited.upDir, i % 2 === 0 ? 'model.sock' : 'dp.sock'));
        socks.push(s);
        let b = '';
        s.on('data', (d) => {
          b += d;
          if (b.includes('\r\n\r\n')) resolve(b.split(' ')[1]!);
        });
        s.on('error', () => resolve('error'));
        setTimeout(() => resolve('open'), 800);
      })));
      expect(statuses.filter((x) => x === '503')).toHaveLength(2);
      expect(statuses.filter((x) => x === 'open')).toHaveLength(4);
      expect(limited.relays.refused()['connection-limit']).toBe(2);
    } finally {
      for (const s of socks) s.destroy();
      await limited.close();
    }
  });

  it('REQ-EGR-005 中继到上游 mTLS 的五种错误配置均不转发', async () => {
    const other = makePki(mkdtempSync(join(dir, 'other-')), 'other-ca');
    const misconfigured: { name: string; up: Upstream; servername?: string }[] = [
      { name: 'server-cert-from-other-ca', up: await startUpstream({ ca: pki.ca, ...other.issue('gw', SERVERNAME, 'serverAuth') }) },
      { name: 'servername-mismatch', up: await startUpstream({ ca: pki.ca, ...pki.issue('gw', 'data-plane.kernel-p2', 'serverAuth') }) },
      { name: 'client-cert-not-trusted', up: await startUpstream({ ca: other.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth') }) },
      { name: 'tls-1.2-only', up: await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth'), maxVersion: 'TLSv1.2' }) },
      { name: 'server-cert-is-client-eku', up: await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'clientAuth') }) },
    ];
    try {
      for (const m of misconfigured) {
        const r = await startRelay({ dir, upstreamUrl: m.up.url, ca: pki.ca, client });
        const res = await raw(join(r.upDir, 'model.sock'), `GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nConnection: close\r\n\r\n`);
        await r.close();
        expect(res.statuses, m.name).toEqual([502]);
        expect(m.up.received, m.name).toEqual([]);
      }
      // A plain-text upstream is refused at construction.
      const plain = createHttpServer(() => undefined);
      expect(() => new InstanceRelays({ hostId: HOST_ID, tenantId: TENANT, instanceId: INST, upDir: dir, key: newStampKey(), upstreams: [{ rule: MODEL_UPSTREAM, url: new URL('http://127.0.0.1:1'), servername: SERVERNAME, agent: new Agent() }], log: () => undefined })).toThrow(/https/);
      plain.close();
    } finally {
      for (const m of misconfigured) await m.up.close();
    }
  });

  it('REQ-EGR-005 中继到上游复用连接', async () => {
    const fresh = await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth') });
    const r = await startRelay({ dir, upstreamUrl: fresh.url, ca: pki.ca, client });
    try {
      for (let i = 0; i < 3; i++) {
        const res = await raw(join(r.upDir, 'model.sock'), `GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nConnection: close\r\n\r\n`);
        expect(res.statuses).toEqual([200]);
      }
      expect(fresh.received).toHaveLength(3);
      expect(fresh.tlsSessions).toBe(1);
    } finally {
      await r.close();
      await fresh.close();
    }
  });

  it('REQ-EGR-005 拒绝按原因计数、日志不含请求内容、达到阈值即告警', async () => {
    const r = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client, rules: [MODEL_UPSTREAM, DP_UPSTREAM] });
    try {
      for (let i = 0; i < 20; i++) await raw(join(r.upDir, 'model.sock'), `POST /v1/embeddings HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nContent-Length: 18\r\n\r\nSYNTHETIC-BODY-XYZ`, 600);
      await raw(join(r.upDir, 'model.sock'), `GET /v1/models HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n`, 600);
      expect(r.relays.refused()).toEqual({ 'not-allowlisted': 20, 'cl-and-te': 1 });
      const text = JSON.stringify(r.logs);
      expect(text).not.toContain('SYNTHETIC-BODY-XYZ');
      expect(text).not.toContain(KEY);
      const alerts = r.logs.filter((e) => e.event === 'relay.refusal-alert');
      expect(alerts.map((a) => a.reason)).toEqual(['not-allowlisted', 'cl-and-te']);
      for (const e of r.logs.filter((x) => x.relay !== undefined && x.event === undefined)) expect(Object.keys(e).every((k) => ['relay', 'inst', 'decision', 'reason', 'method', 'pathTemplate'].includes(k))).toBe(true);
    } finally {
      await r.close();
    }
  });
});

describe('REQ-EGR-005 pkg 中继（规格 040 AC4）', () => {
  let dir: string;
  let pki: Pki;
  let up: Upstream;
  let rig: RelayRig;
  const served: { name: string; version: string }[] = [];
  const view = { vk: 'prep' as const, vw: ['a'.repeat(64)], gen: 2 };
  beforeAll(async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    dir = mkdtempSync(join(TMP_ROOT, 'relay-pkg-'));
    pki = makePki(dir);
    up = await startUpstream({ ca: pki.ca, ...pki.issue('pkgsrc', 'package-source.kernel-p1', 'serverAuth') });
    rig = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client: pki.issue('host', HOST_ID, 'clientAuth'), servername: 'package-source.kernel-p1', rules: [PKG_UPSTREAM], extra: { view, onServed: (p) => served.push(p) } });
  });
  afterAll(async () => {
    await rig?.close();
    await up?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const pkg = () => join(rig.upDir, 'pkg.sock');

  it('REQ-EGR-005 pkg 上游只放行注册表形式的 GET 且不转发凭据头', async () => {
    const before = up.received.length;
    const ok = await raw(pkg(), 'GET /@guling-fixture%2Fhost-tool HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(ok.statuses).toEqual([200]);
    const got = up.received.slice(before);
    expect(got).toHaveLength(1);
    const claims = parseStamp(String(got[0]!.headers['x-guling-stamp']))!.claims;
    expect(claims).toMatchObject({ inst: INST, m: 'GET', p: '/@guling-fixture%2Fhost-tool', vk: 'prep', vw: view.vw, gen: 2 });
    const cases: Record<string, [string, number]> = {
      auth: ['GET /zod HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer x\r\n\r\n', 400],
      session: ['GET /zod HTTP/1.1\r\nHost: x\r\nx-guling-session: gls_x\r\n\r\n', 400],
      body: ['GET /zod HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}', 413],
      emptyBodyHeader: ['GET /zod HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n', 400],
      post: ['POST /zod HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n', 403],
      baseName: ['GET /zod/-/other-1.0.0.tgz HTTP/1.1\r\nHost: x\r\n\r\n', 403],
      percent: ['GET /z%6fd HTTP/1.1\r\nHost: x\r\n\r\n', 400],
      query: ['GET /zod?x=1 HTTP/1.1\r\nHost: x\r\n\r\n', 400],
    };
    const after = up.received.length;
    for (const [name, [req, status]] of Object.entries(cases)) expect((await raw(pkg(), req)).statuses, name).toEqual([status]);
    expect(up.received.length).toBe(after);
  });

  it('REQ-EGR-005 中继记录取得的包文件（200 响应）', async () => {
    served.length = 0;
    await raw(pkg(), 'GET /@guling-fixture/host-tool/-/host-tool-1.0.0.tgz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    await raw(pkg(), 'GET /zod HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(served).toEqual([{ name: '@guling-fixture/host-tool', version: '1.0.0' }]);
    expect(rig.logs.filter((l) => l.relay === 'pkg' && l.decision === 'forwarded').map((l) => l.pathTemplate)).toContain('/{package}/-/{file}');
  });

  it('REQ-PLG-005 创作实例的 pkg 请求带 vk: author 且不带 vw / gen，准备请求带 vk: prep', async () => {
    const authorDir = mkdtempSync(join(TMP_ROOT, 'relay-author-'));
    const author = await startRelay({ dir: authorDir, upstreamUrl: up.url, ca: pki.ca, client: pki.issue('host2', HOST_ID, 'clientAuth'), servername: 'package-source.kernel-p1', rules: [PKG_UPSTREAM], extra: { view: { vk: 'author' } } });
    try {
      const before = up.received.length;
      await raw(join(author.upDir, 'pkg.sock'), 'GET /@guling-fixture%2Fmcp-util HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      const claims = parseStamp(String(up.received.slice(before)[0]!.headers['x-guling-stamp']))!.claims;
      expect(claims.vk).toBe('author');
      expect(claims).not.toHaveProperty('vw');
      expect(claims).not.toHaveProperty('gen');
    } finally {
      await author.close();
      rmSync(authorDir, { recursive: true, force: true });
    }
  });

  it('REQ-EGR-005 pkg 中继必须带视图', () => {
    expect(() => new InstanceRelays({ hostId: HOST_ID, tenantId: TENANT, instanceId: INST, upDir: dir, key: newStampKey(), upstreams: [{ rule: PKG_UPSTREAM, url: new URL(up.url), servername: 'x', agent: new Agent() }], log: () => undefined })).toThrow(/view/);
  });
});

describe('REQ-EGR-005 数据挂载的确切路径与每实例限速（规格 044 AC10）', () => {
  let dir: string;
  let pki: Pki;
  let up: Upstream;
  let rig: RelayRig;
  let paths: string[] = [];
  const MOUNT = 'abcdefghijklmnop';
  beforeAll(async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    dir = mkdtempSync(join(TMP_ROOT, 'relay-dm-'));
    pki = makePki(dir);
    up = await startUpstream({ ca: pki.ca, ...pki.issue('gw', SERVERNAME, 'serverAuth') });
    rig = await startRelay({ dir, upstreamUrl: up.url, ca: pki.ca, client: pki.issue('host', HOST_ID, 'clientAuth'), extra: { dataMountPaths: () => paths, dpRpm: 5 } });
  });
  afterAll(async () => {
    await rig?.close();
    await up?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = async (path: string) => {
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    return (await raw(join(rig.upDir, 'dp.sock'), `POST ${path} HTTP/1.1\r\nHost: x\r\nx-guling-session: ${SESSION}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)).statuses[0];
  };

  it('REQ-EGR-005 中继只放行本实例确切的数据挂载路径并按实例限速', async () => {
    // Not handed over yet: refused.
    expect(await post(`/mcp/i/${INST}/d/${MOUNT}`)).toBe(403);
    paths = [`/mcp/i/${INST}/d/${MOUNT}`, `/mcp/i/other-inst/d/${MOUNT}`];
    expect(await post(`/mcp/i/${INST}/d/${MOUNT}`)).toBe(200);
    // Another instance's path (even if listed), an unlisted id, a suffix and a query string: refused.
    for (const p of [`/mcp/i/other-inst/d/${MOUNT}`, `/mcp/i/${INST}/d/bbbbbbbbbbbbbbbb`, `/mcp/i/${INST}/d/${MOUNT}/x`, `/mcp/i/${INST}/d/${MOUNT}?a=1`, `/mcp/i/${INST}/d/${MOUNT.toUpperCase()}`]) expect([400, 403], p).toContain(await post(p));
    expect(await post(`/mcp/i/${INST}`)).toBe(200);
    // dpRpm = 5 in this rig: 2 forwarded so far; the rest of the minute is refused with 429.
    for (let i = 0; i < 3; i++) expect(await post(`/mcp/i/${INST}`)).toBe(200);
    expect(await post(`/mcp/i/${INST}`)).toBe(429);
    expect(rig.relays.refused()['rate-limited']).toBe(1);
  });
});
