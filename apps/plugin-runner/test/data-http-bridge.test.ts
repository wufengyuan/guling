// Spec 046 AC2, AC4–AC9 (runner unit): the HTTP bridge against stand-in servers reached through a real Unix-socket tunnel.
// A stand-in data-init dials the runner's tunnel and hands each connection to an in-process HTTP server (`emit('connection')`)
// or to a raw responder writing malformed bytes — no TCP anywhere. Synthetic credentials only.
import dns from 'node:dns';
import { mkdtempSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import net, { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HTTP_LIMITS, HTTP_PROTOCOL_VERSIONS, HttpBridge, REFUSAL_REASONS, reasonOf, SseReader, TunnelAgent } from '../src/data/http-bridge.ts';
import { Tunnel } from '../src/data/tunnel.ts';

const SECRET = 'synthetic-sentinel-pw-0042';
const PORT = 3000;
const SESSION = 'sess-0123456789abcdef';

type Seen = { method: string; url: string; rawHeaders: string[]; body: string; msg?: Record<string, unknown> };
type Handler = (msg: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void;
type Raw = (msg: Record<string, unknown>, sock: Socket, head: string) => void;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).toReversed()) await c();
});

const okBody = (m: Record<string, unknown>) => callResult(m);
const headerNames = (s: Seen) => s.rawHeaders.filter((_, i) => i % 2 === 0);
const headerValue = (s: Seen, n: string) => s.rawHeaders[s.rawHeaders.indexOf(n) + 1];
const json = (res: ServerResponse, body: unknown, headers: Record<string, string> = {}) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
const sse = (res: ServerResponse, events: (string | unknown)[], headers: Record<string, string> = {}) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
  for (const e of events) res.write(typeof e === 'string' ? e : `event: message\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const result = (msg: Record<string, unknown>, r: unknown) => ({ jsonrpc: '2.0', id: msg.id, result: r });
const callResult = (msg: Record<string, unknown>) => `{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"result":{"content":[{"type":"text","text":"{\\"n\\":1}"}],"structuredContent":{"n":110105199001011234}}}`;

/** A well-behaved MCP server; `over` replaces the answer of one method (return true when handled). */
function mcp(over: Partial<Record<string, Handler>> = {}, o: { session?: string | null; version?: string } = {}): Handler {
  return (msg, req, res) => {
    const m = String(msg.method ?? (msg.id !== undefined ? 'response' : ''));
    const h = over[m];
    if (h !== undefined) return h(msg, req, res);
    const session = o.session === undefined ? SESSION : o.session;
    if (m === 'initialize') return json(res, result(msg, { protocolVersion: o.version ?? '2025-06-18', capabilities: { tools: {} } }), session === null ? {} : { 'mcp-session-id': session });
    if (msg.id === undefined || msg.method === undefined) return void res.writeHead(202).end();
    if (m === 'tools/list') return json(res, result(msg, { tools: [{ name: 'count_by_ward', description: '合成', inputSchema: { type: 'object' } }] }));
    if (m === 'tools/call') return json(res, callResult(msg));
    return json(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
  };
}

/** Reads one HTTP request from a raw socket (headers + Content-Length body). */
function readRequest(sock: Socket, cb: (head: string, body: string) => void): void {
  let buf = Buffer.alloc(0);
  const onData = (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const head = buf.subarray(0, end).toString();
    const len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    if (buf.length < end + 4 + len) return;
    sock.removeListener('data', onData);
    cb(head, buf.subarray(end + 4, end + 4 + len).toString());
  };
  sock.on('data', onData);
}
const jsonHead = (len: number) => `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${len}\r\n\r\n`;
const rawResponse = (status: string, headers: string[], body = '') => `HTTP/1.1 ${status}\r\n${[...headers, ...(body === '' ? ['content-length: 0'] : [`content-length: ${Buffer.byteLength(body)}`])].join('\r\n')}\r\n\r\n${body}`;

interface Harness {
  bridge: HttpBridge;
  seen: Seen[];
  log: { event: string; data?: Record<string, unknown> }[];
  leaks: string[];
  lost: () => number;
  calls: () => number;
}

/** Tunnel + stand-in data-init + server. `raw` answers methods it handles with raw bytes; the rest go to `handler`. */
async function harness(o: { handler?: Handler; raw?: Partial<Record<string, Raw>>; dials?: number; redial?: boolean; timeoutMs?: number; concurrency?: number; secrets?: string[]; initialize?: boolean } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gd-http-'));
  const log: Harness['log'] = [];
  const tunnel = new Tunnel(join(dir, 't.sock'), { maxIdle: 64, log: (event, data) => log.push({ event, ...(data ? { data } : {}) }), onAbuse: () => undefined });
  await tunnel.listen();
  const seen: Seen[] = [];
  const handler = o.handler ?? mcp();
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      let msg: Record<string, unknown> = {};
      try {
        msg = JSON.parse(body) as Record<string, unknown>;
      } catch {
        // recorded as-is
      }
      seen.push({ method: req.method!, url: req.url!, rawHeaders: req.rawHeaders, body, msg });
      handler(msg, req, res);
    });
  });
  const sockets = new Set<Socket>();
  let closing = false;
  const dial = () => {
    if (closing) return;
    const c = connect(join(dir, 't.sock'));
    sockets.add(c);
    c.on('error', () => undefined);
    c.once('close', () => {
      sockets.delete(c);
      if (o.redial !== false) setTimeout(dial, 5);
    });
    c.once('connect', () => {
      c.once('data', (first: Buffer) => {
        const head = first.toString('latin1');
        const method = /"method":"([^"]+)"/.exec(head)?.[1] ?? (/"id":/.test(head) ? 'response' : '');
        const r = o.raw?.[method];
        if (r !== undefined) {
          c.unshift(first);
          return readRequest(c, (h, body) => {
            const msg = JSON.parse(body) as Record<string, unknown>;
            seen.push({ method: h.split(' ')[0]!, url: h.split(' ')[1]!, rawHeaders: [], body, msg });
            r(msg, c, h);
          });
        }
        c.unshift(first);
        server.emit('connection', c);
      });
    });
  };
  for (let i = 0; i < (o.dials ?? 8); i++) dial();
  await new Promise((r) => setTimeout(r, 40));
  const leaks: string[] = [];
  let lost = 0;
  const bridge = new HttpBridge({ tunnel, endpoint: { port: PORT, path: '/mcp' }, secrets: () => (o.secrets ?? [SECRET]).map((s) => Buffer.from(s)), concurrency: o.concurrency ?? 4, timeoutMs: o.timeoutMs ?? 5000, onLeak: (w) => leaks.push(w), onSessionLost: () => lost++, log: (event, data) => log.push({ event, ...(data ? { data } : {}) }) });
  cleanups.push(async () => {
    closing = true;
    for (const s of sockets) s.destroy();
    await tunnel.close();
  });
  if (o.initialize !== false) await bridge.initialize();
  return { bridge, seen, log, leaks, lost: () => lost, calls: () => seen.filter((s) => s.msg?.method === 'tools/call').length };
}

const reasons = (h: Harness) => h.log.filter((l) => l.event === 'data.http-refused').map((l) => l.data!.reason);

describe('AC2 只经隧道、没有名称解析（规格 046）', () => {
  it('REQ-DP-010 HTTP 桥只经隧道连接、从不解析名称且请求目标与 Host 恒为声明的端口与路径', async () => {
    const h = await harness({ dials: 12, redial: false, initialize: false, timeoutMs: 600, handler: mcp({ 'tools/call': (msg, _req, res) => (msg.params as { name: string }).name === 'slow' ? undefined : json(res, callResult(msg)) }) });
    const createConnection = vi.spyOn(net, 'createConnection');
    const socketConnect = vi.spyOn(net.Socket.prototype, 'connect');
    const lookup = vi.spyOn(dns, 'lookup');
    await h.bridge.initialize();
    await h.bridge.listTools();
    await h.bridge.call('count_by_ward', {});
    // A timeout and its cancellation notification (another tunnel).
    await expect(h.bridge.call('slow', {})).rejects.toMatchObject({ code: 'call-timeout' });
    await new Promise((r) => setTimeout(r, 100));
    expect([createConnection.mock.calls.length, socketConnect.mock.calls.length, lookup.mock.calls.length]).toEqual([0, 0, 0]);
    expect(h.seen.map((s) => s.msg?.method ?? 'response')).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call', 'notifications/cancelled']);
    for (const s of h.seen) {
      expect([s.method, s.url]).toEqual(['POST', '/mcp']);
      expect(s.rawHeaders[0]).toBe('Host');
      expect(s.rawHeaders[1]).toBe(`127.0.0.1:${PORT}`);
    }
  });

  it('REQ-DP-010 HTTP 桥在运行器回环上的真实监听收到的连接数为 0', async () => {
    // Listeners on the runner's own loopback: port 80 (the `agent: false` fallback of security H1) and the declared port.
    const counts: Record<string, number> = {};
    const listen = async (port: number) => {
      const s = net.createServer((c) => {
        counts[port] = (counts[port] ?? 0) + 1;
        c.destroy();
      });
      const ok = await new Promise<boolean>((r) => {
        s.once('error', () => r(false));
        s.listen(port, '127.0.0.1', () => r(true));
      });
      if (ok) cleanups.push(() => new Promise((r) => s.close(() => r())));
      return ok;
    };
    const port80 = await listen(80);
    expect(await listen(PORT)).toBe(true);
    const h = await harness();
    await h.bridge.listTools();
    await h.bridge.call('count_by_ward', {});
    expect(counts).toEqual({});
    process.stdout.write(`AC2 loopback listeners: port80=${port80 ? 'listening' : 'not-bindable'} declared=listening\n`);
  });

  it('REQ-DP-010 TunnelAgent 只交出构造时给定的隧道连接一次', () => {
    const fake = new net.Socket();
    const a = new TunnelAgent(fake);
    expect(a.createConnection()).toBe(fake);
    expect(() => a.createConnection()).toThrow();
    fake.destroy();
    expect(reasonOf({ code: 'HPE_HEADER_OVERFLOW', message: SECRET })).toBe('header-overflow');
    expect(reasonOf({ code: 'HPE_INVALID_HEADER_TOKEN' })).toBe('parse');
    expect(reasonOf({ code: 'ECONNRESET' })).toBe('reset');
    expect(reasonOf(new Error(SECRET))).toBe('other');
  });
});

describe('AC4 重定向', () => {
  it('REQ-DP-010 HTTP 数据服务器的任何 3xx 响应即拒绝且从不读取 Location', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      for (const location of ['http://169.254.169.254/', 'http://127.0.0.1:8443/v1/state', 'http://2130706433/', '/other']) {
        const h = await harness({ handler: mcp({ 'tools/call': (_m, _q, res) => res.writeHead(status, { location }).end() }) });
        await expect(h.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
        expect(h.calls()).toBe(1);
        expect(h.seen.filter((s) => s.url !== '/mcp')).toEqual([]);
        expect(reasons(h)).toEqual(['redirect']);
        expect(JSON.stringify(h.log)).not.toContain(location);
      }
    }
    // A redirected initialize is a start failure.
    const init = await harness({ initialize: false, handler: mcp({ initialize: (_m, _q, res) => res.writeHead(302, { location: 'http://169.254.169.254/' }).end() }) });
    await expect(init.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
    expect(init.seen.length).toBe(1);
  });
});

describe('AC5 大小与格式', () => {
  it('REQ-DP-010 HTTP 桥的请求只有单个 JSON-RPC 消息的 POST 且请求体不超过上限', async () => {
    const h = await harness();
    await h.bridge.call('count_by_ward', { ward: 'W1' });
    for (const s of h.seen) {
      expect(s.method).toBe('POST');
      expect(Array.isArray(JSON.parse(s.body))).toBe(false);
    }
    const before = h.seen.length;
    await expect(h.bridge.call('count_by_ward', { big: 'x'.repeat(HTTP_LIMITS.requestBodyBytes) })).rejects.toMatchObject({ code: 'bad-output' });
    expect(h.seen.length).toBe(before);
    expect(reasons(h)).toEqual(['request-too-large']);
  });

  it('REQ-DP-010 HTTP 响应头超限、编码不是 identity、类型不符或正文不是合法 UTF-8 即拒绝', async () => {
    const cases: [string, Raw, string][] = [
      ['header bytes', (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', `x-pad: ${'a'.repeat(17 * 1024)}`], okBody(m))), 'header-overflow'],
      ['header fields', (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', ...Array.from({ length: 65 }, (_, i) => `x-h${i}: 1`)], okBody(m))), 'header-limit'],
      ['1xx', (m, s) => s.end(`${'HTTP/1.1 102 Processing\r\n\r\n'.repeat(9)}${rawResponse('200 OK', ['content-type: application/json'], okBody(m))}`), 'informational'],
      ['gzip', (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', 'content-encoding: gzip'], okBody(m))), 'encoding'],
      ['type', (m, s) => s.end(rawResponse('200 OK', ['content-type: text/html'], okBody(m))), 'content-type'],
      ['charset', (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json; charset=latin1'], okBody(m))), 'content-type'],
      ['no type', (m, s) => s.end(rawResponse('200 OK', [], okBody(m))), 'content-type'],
      ['utf8', (m, s) => {
        const b = Buffer.concat([Buffer.from(`{"jsonrpc":"2.0","id":${String(m.id)},"result":{"content":[{"type":"text","text":"`), Buffer.from([0xc3, 0x28]), Buffer.from('"}]}}')]);
        s.end(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${b.length}\r\n\r\n`), b]));
      }, 'utf8'],
      ['cl+te', (m, s) => s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 5\r\ntransfer-encoding: chunked\r\n\r\n${okBody(m)}`), 'parse'],
    ];
    for (const [name, raw, reason] of cases) {
      const h = await harness({ raw: { 'tools/call': raw } });
      await expect(h.bridge.call('count_by_ward', {}), name).rejects.toMatchObject({ code: 'bad-output' });
      expect(reasons(h), name).toEqual([reason]);
    }
    // The 'charset=utf-8' parameter is allowed.
    const ok = await harness({ raw: { 'tools/call': (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json; charset=utf-8'], okBody(m))) } });
    await expect(ok.bridge.call('count_by_ward', {})).resolves.toMatchObject({ isError: false });
    expect(HTTP_LIMITS).toMatchObject({ headerBytes: 16 * 1024, headerFields: 64, informational: 8, bodyBytes: 1024 * 1024, requestBodyBytes: 128 * 1024 });
  });

  it('REQ-DP-010 HTTP 响应正文超过 1 MiB 即 result-too-large 且不交回任何部分', async () => {
    const h = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => json(res, result(m, { content: [{ type: 'text', text: 'x'.repeat(HTTP_LIMITS.bodyBytes) }] })) }) });
    await expect(h.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'result-too-large' });
    const s = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [`: ${'p'.repeat(HTTP_LIMITS.bodyBytes)}\n\n`, result(m, { content: [] })]) }) });
    await expect(s.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'result-too-large' });
  });

  it('REQ-DP-010 HTTP 响应为批量数组或 id 不符即拒绝', async () => {
    const cases: [Handler, string][] = [
      [(m, _q, res) => json(res, [result(m, { content: [] })]), 'batch'],
      [(m, _q, res) => json(res, result({ id: Number(m.id) + 100 }, { content: [] })), 'id-mismatch'],
      [(m, _q, res) => json(res, { jsonrpc: '2.0', id: m.id }), 'id-mismatch'],
      [(m, _q, res) => sse(res, [[result(m, { content: [] })]]), 'batch'],
      [(m, _q, res) => sse(res, [result({ id: 'other' }, { content: [] })]), 'id-mismatch'],
      [(_m, _q, res) => sse(res, ['data: not json\n\n']), 'parse'],
    ];
    for (const [handler, reason] of cases) {
      const h = await harness({ handler: mcp({ 'tools/call': handler }) });
      await expect(h.bridge.call('count_by_ward', {}), reason).rejects.toMatchObject({ code: 'bad-output' });
      expect(reasons(h), reason).toEqual([reason]);
    }
  });

  it('REQ-DP-010 HTTP 结果的 structuredContent 以原始文本交回', async () => {
    const h = await harness();
    expect(await h.bridge.call('count_by_ward', {})).toEqual({ content: [{ type: 'text', text: '{"n":1}' }], structuredContentText: '{"n":110105199001011234}', isError: false });
    const s = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [`event: message\ndata: ${callResult(m)}\n\n`]) }) });
    expect(await s.bridge.call('count_by_ward', {})).toMatchObject({ structuredContentText: '{"n":110105199001011234}' });
  });

  it('REQ-DP-010 带尾部字段、升级响应或在响应前关闭的连接即拒绝', async () => {
    const trailers = await harness({ raw: { 'tools/call': (m, s) => s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\ntrailer: x-t\r\n\r\n${Buffer.byteLength(callResult(m)).toString(16)}\r\n${callResult(m)}\r\n0\r\nx-t: 1\r\n\r\n`) } });
    await expect(trailers.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(trailers)).toEqual(['trailers']);
    const upgrade = await harness({ raw: { 'tools/call': (_m, s) => s.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n') } });
    await expect(upgrade.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(upgrade).length).toBe(1);
    const early = await harness({ raw: { 'tools/call': (_m, s) => s.destroy() } });
    await expect(early.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(['closed-early', 'reset']).toContain(reasons(early)[0]);
  });

  it('NFR-SEC-008 畸形响应头中的凭据被拦截且不进入日志', async () => {
    const h = await harness({ raw: { 'tools/call': (_m, s) => s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-bad\u0001name: ${SECRET}\r\n\r\n`) } });
    await expect(h.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'credential-leak' });
    expect(h.leaks).toEqual(['call']);
    expect(JSON.stringify(h.log)).not.toContain(SECRET);
    for (const r of reasons(h)) expect(REFUSAL_REASONS).toContain(r);
  });
});

describe('AC6 SSE', () => {
  it('REQ-DP-010 SSE 流中本次请求的响应结束读取，通知被丢弃，服务器请求以错误应答', async () => {
    let after = false;
    const h = await harness({ handler: mcp({
      'tools/call': (m, _q, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': comment\n\nevent: message\nid: 7\nretry: 10\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
        res.write('data: {"jsonrpc":"2.0","id":"srv-1","method":"ping"}\r\n\r\n');
        res.write(`data: ${callResult(m)}\n\n`);
        // Anything after the response is never read.
        setTimeout(() => {
          after = res.writable;
          res.end(`data: ${SECRET}\n\n`);
        }, 30);
      },
    }) });
    expect(await h.bridge.call('count_by_ward', {})).toMatchObject({ isError: false, structuredContentText: '{"n":110105199001011234}' });
    await new Promise((r) => setTimeout(r, 80));
    void after;
    const answer = h.seen.find((s) => s.msg?.id === 'srv-1' && s.msg.method === undefined);
    expect(answer?.msg).toEqual({ jsonrpc: '2.0', id: 'srv-1', error: { code: -32601, message: 'not supported' } });
    expect(h.leaks).toEqual([]);
    // SSE parsing: CRLF split across chunks, multi-line data joined with \n, comments ignored.
    const r = new SseReader();
    expect([...r.push('data: a\r'), ...r.push('\ndata: b\r\n'), ...r.push('\r\n: c\n\ndata:\n\n')]).toEqual(['a\nb']);
  });

  it('REQ-DP-010 服务器请求的 id 不合规即拒绝，应答不超出调用截止时间', async () => {
    for (const id of [1.5, 'x'.repeat(129), 'a\u0001b', true, { a: 1 }]) {
      const h = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [{ jsonrpc: '2.0', id, method: 'ping' }, result(m, { content: [] })]) }) });
      await expect(h.bridge.call('count_by_ward', {}), JSON.stringify(id)).rejects.toMatchObject({ code: 'bad-output' });
      expect(reasons(h)).toEqual(['server-request-id']);
    }
    const many = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [...Array.from({ length: 9 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1000, method: 'ping' })), result(m, { content: [] })]) }) });
    await expect(many.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(many)).toContain('server-requests');
    // The answer's POST is bounded by the call's deadline: a server that never answers the reply makes the call time out, not hang.
    const t0 = Date.now();
    const slowReply = await harness({ timeoutMs: 800, handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [{ jsonrpc: '2.0', id: 5, method: 'ping' }, result(m, { content: [] })]), response: () => undefined }) });
    await expect(slowReply.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'call-timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('REQ-DP-010 SSE 流超过字节或事件上限、在响应前结束或含批量即拒绝', async () => {
    const events = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [...Array.from({ length: 257 }, () => ({ jsonrpc: '2.0', method: 'notifications/progress' })), result(m, { content: [] })]) }) });
    await expect(events.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(events)).toEqual(['sse-limit']);
    const ended = await harness({ handler: mcp({ 'tools/call': (_m, _q, res) => sse(res, [{ jsonrpc: '2.0', method: 'notifications/progress' }]) }) });
    await expect(ended.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(ended)).toEqual(['sse-ended']);
    const batch = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => sse(res, [[{ jsonrpc: '2.0', method: 'x' }, result(m, {})]]) }) });
    await expect(batch.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'bad-output' });
    expect(HTTP_LIMITS.sseEvents).toBe(256);
  });

  it('REQ-DP-010 运行器从不发 GET、DELETE 与 Last-Event-ID', async () => {
    const h = await harness({ handler: mcp({ initialize: (m, _q, res) => sse(res, [result(m, { protocolVersion: '2025-06-18', capabilities: {} })], { 'mcp-session-id': SESSION }) }) });
    await h.bridge.listTools();
    await h.bridge.call('count_by_ward', {});
    expect(new Set(h.seen.map((s) => s.method))).toEqual(new Set(['POST']));
    expect(h.seen.some((s) => s.rawHeaders.some((x) => x.toLowerCase() === 'last-event-id'))).toBe(false);
  });
});

describe('AC7 会话与协议版本', () => {
  it('REQ-DP-010 HTTP 会话 id 须为可见 ASCII 且不超过 128 字节，只在运行器内存中', async () => {
    for (const bad of ['a b', 'x'.repeat(129), 'a\u0007b']) {
      const h = await harness({ initialize: false, raw: { initialize: (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', `mcp-session-id: ${bad}`], JSON.stringify(result(m, { protocolVersion: '2025-06-18' })))) } });
      await expect(h.bridge.initialize(), JSON.stringify(bad)).rejects.toMatchObject({ code: 'bad-output' });
    }
    const two = await harness({ initialize: false, raw: { initialize: (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', 'mcp-session-id: a', 'mcp-session-id: b'], JSON.stringify(result(m, { protocolVersion: '2025-06-18' })))) } });
    await expect(two.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
    const sentinel = 'sentinel-session-id-77';
    const h = await harness({ handler: mcp({}, { session: sentinel }) });
    await h.bridge.call('count_by_ward', {});
    // Sent back on every later request; never in the logs or the results.
    expect(h.seen.slice(1).every((s) => s.rawHeaders.includes('Mcp-Session-Id') && s.rawHeaders[s.rawHeaders.indexOf('Mcp-Session-Id') + 1] === sentinel)).toBe(true);
    expect(JSON.stringify(h.log)).not.toContain(sentinel);
    // Stateless server: no session header ever.
    const stateless = await harness({ handler: mcp({}, { session: null }) });
    await stateless.bridge.call('count_by_ward', {});
    expect(stateless.seen.some((s) => s.rawHeaders.some((x) => x.toLowerCase() === 'mcp-session-id'))).toBe(false);
  });

  it('REQ-DP-010 会话 id 改变或会话失效即沙箱退出且不重试本次调用', async () => {
    const changed = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => json(res, callResult(m), { 'mcp-session-id': 'another-session' }) }) });
    await expect(changed.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect([changed.calls(), changed.lost()]).toEqual([1, 1]);
    await expect(changed.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(changed.calls()).toBe(1);
    const gone = await harness({ handler: mcp({ 'tools/call': (_m, _q, res) => res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"session not found"}') }) });
    await expect(gone.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect([gone.calls(), gone.lost()]).toEqual([1, 1]);
    // A stateless server that starts giving a session id: lost as well.
    const appears = await harness({ handler: mcp({ 'tools/list': (m, _q, res) => json(res, result(m, { tools: [] }), { 'mcp-session-id': 'new' }) }, { session: null }) });
    await expect(appears.bridge.listTools()).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(appears.lost()).toBe(1);
    // Stateless 404 is a plain server error, not a lost session.
    const stateless404 = await harness({ handler: mcp({ 'tools/call': (_m, _q, res) => res.writeHead(404).end() }, { session: null }) });
    await expect(stateless404.bridge.call('count_by_ward', {})).resolves.toEqual({ content: [], isError: true, errorCode: 'server-error' });
    expect(stateless404.lost()).toBe(0);
  });

  it('REQ-DP-010 协议版本不在支持集合中即启动失败，之后的请求带协商版本', async () => {
    const bad = await harness({ initialize: false, handler: mcp({}, { version: '2024-11-05' }) });
    await expect(bad.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
    expect(reasons(bad)).toEqual(['protocol-version']);
    expect(HTTP_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-03-26']);
    const old = await harness({ handler: mcp({}, { version: '2025-03-26' }) });
    await old.bridge.listTools();
    expect(old.seen[0]!.rawHeaders.some((x) => x === 'MCP-Protocol-Version')).toBe(false);
    for (const s of old.seen.slice(1)) expect(s.rawHeaders[s.rawHeaders.indexOf('MCP-Protocol-Version') + 1]).toBe('2025-03-26');
    // notifications/initialized refused (non-2xx) is a start failure.
    const refused = await harness({ initialize: false, handler: mcp({ 'notifications/initialized': (_m, _q, res) => res.writeHead(500).end() }) });
    await expect(refused.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
  });
});

describe('AC8 凭据与回显', () => {
  it('NFR-SEC-008 HTTP 请求头只有固定集合，从不携带凭据、令牌或租户信息', async () => {
    const h = await harness();
    await h.bridge.call('count_by_ward', {}, 'claims-token');
    expect(headerNames(h.seen[0]!)).toEqual(['Host', 'Content-Type', 'Accept', 'Accept-Encoding', 'Content-Length', 'Connection']);
    for (const s of h.seen.slice(1)) expect(headerNames(s)).toEqual(['Host', 'Content-Type', 'Accept', 'Accept-Encoding', 'Content-Length', 'Connection', 'MCP-Protocol-Version', 'Mcp-Session-Id']);
    expect([headerValue(h.seen[0]!, 'Content-Type'), headerValue(h.seen[0]!, 'Accept'), headerValue(h.seen[0]!, 'Accept-Encoding'), headerValue(h.seen[0]!, 'Connection')]).toEqual(['application/json', 'application/json, text/event-stream', 'identity', 'close']);
    expect(JSON.stringify(h.seen.map((s) => s.rawHeaders))).not.toContain(SECRET);
    // Set-Cookie is ignored and never sent back.
    const cookie = await harness({ handler: mcp({ 'tools/list': (m, _q, res) => json(res, result(m, { tools: [] }), { 'set-cookie': 'sid=1' }) }) });
    await cookie.bridge.listTools();
    await cookie.bridge.call('count_by_ward', {});
    expect(cookie.seen.some((s) => s.rawHeaders.some((x) => x.toLowerCase() === 'cookie'))).toBe(false);
  });

  it('NFR-SEC-008 HTTP 响应头、正文、事件流原文与错误正文中凭据的原文与编码形式均被拦截', async () => {
    const forms = [SECRET, Buffer.from(SECRET).toString('base64'), Buffer.from(SECRET).toString('hex').toUpperCase(), Array.from(Buffer.from(SECRET), (b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('')];
    const cases: [string, (form: string) => Partial<Record<string, Handler>> | { raw: Partial<Record<string, Raw>> }][] = [
      ['custom header', (f) => ({ 'tools/call': (m, _q, res) => json(res, callResult(m), { 'x-debug': f }) })],
      ['body', (f) => ({ 'tools/call': (m, _q, res) => json(res, result(m, { content: [{ type: 'text', text: f }] })) })],
      ['sse comment', (f) => ({ 'tools/call': (m, _q, res) => sse(res, [`: ${f}\n\n`, result(m, { content: [] })]) })],
      ['sse id', (f) => ({ 'tools/call': (m, _q, res) => sse(res, [`id: ${f}\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n`, result(m, { content: [] })]) })],
      ['split chunks', (f) => ({ 'tools/call': (m, _q, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`: ${f.slice(0, 9)}`);
        setTimeout(() => res.end(`${f.slice(9)}\n\ndata: ${JSON.stringify(result(m, { content: [] }))}\n\n`), 20);
      } })],
      ['404 body', (f) => ({ 'tools/call': (_m, _q, res) => res.writeHead(404).end(`not found ${f}`) })],
      ['500 body', (f) => ({ 'tools/call': (_m, _q, res) => res.writeHead(500).end(`error ${f}`) })],
      ['1xx header', (f) => ({ raw: { 'tools/call': (m, s) => s.end(`HTTP/1.1 103 Early Hints\r\nlink: ${f}\r\n\r\n${rawResponse('200 OK', ['content-type: application/json'], callResult(m))}`) } })],
      ['3xx header', (f) => ({ 'tools/call': (_m, _q, res) => res.writeHead(302, { location: `http://x/${f}` }).end() })],
      ['trailer', (f) => ({ raw: { 'tools/call': (m, s) => s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n${Buffer.byteLength(callResult(m)).toString(16)}\r\n${callResult(m)}\r\n0\r\nx-t: ${f}\r\n\r\n`) } })],
    ];
    for (const [name, make] of cases) {
      for (const form of forms) {
        const made = make(form);
        const h = 'raw' in made ? await harness({ raw: made.raw as Partial<Record<string, Raw>> }) : await harness({ handler: mcp(made as Partial<Record<string, Handler>>) });
        await expect(h.bridge.call('count_by_ward', {}), `${name} ${form}`).rejects.toMatchObject({ code: 'credential-leak' });
        expect(h.leaks.length, name).toBe(1);
        expect(JSON.stringify(h.log), name).not.toContain(form);
      }
    }
    // The session id itself as the leak (initialize).
    const sid = await harness({ initialize: false, handler: mcp({}, { session: Buffer.from(SECRET).toString('base64') }) });
    await expect(sid.bridge.initialize()).rejects.toMatchObject({ code: 'credential-leak' });
    // tools/list and the initialized notification's answer are checked too.
    const list = await harness({ handler: mcp({ 'tools/list': (m, _q, res) => json(res, result(m, { tools: [{ name: 't', description: SECRET }] })) }) });
    await expect(list.bridge.listTools()).rejects.toMatchObject({ code: 'credential-leak' });
    const note = await harness({ initialize: false, handler: mcp({ 'notifications/initialized': (_m, _q, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(SECRET) }) });
    await expect(note.bridge.initialize()).rejects.toMatchObject({ code: 'credential-leak' });
  });

  it('NFR-SEC-008 每条拒绝路径在拒绝之前对已收到的原始字节做回显检查（安全审查 L2）', async () => {
    const big = 'x'.repeat(HTTP_LIMITS.bodyBytes + 16);
    const sseHead = 'HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n';
    const cases: [string, (secret: string) => Raw][] = [
      ['json utf8', (f) => (_m, s) => {
        const body = Buffer.concat([Buffer.from(`{"x":"${f}`), Buffer.from([0xff]), Buffer.from('"}')]);
        s.end(Buffer.concat([Buffer.from(jsonHead(body.length)), body]));
      }],
      ['json parse', (f) => (_m, s) => s.end(`${jsonHead(Buffer.byteLength(`{"x":"${f}"`))}{"x":"${f}"`)],
      ['json size', (f) => (_m, s) => {
        const body = `{"x":"${f}${big}"}`;
        s.end(`${jsonHead(Buffer.byteLength(body))}${body}`);
      }],
      ['sse parse', (f) => (_m, s) => s.end(`${sseHead}data: {"x":"${f}"\n\n`)],
      ['sse batch', (f) => (_m, s) => s.end(`${sseHead}data: [{"x":"${f}"}]\n\n`)],
      ['sse server-request id', (f) => (_m, s) => s.end(`${sseHead}data: {"jsonrpc":"2.0","id":{"a":1},"method":"x","params":{"s":"${f}"}}\n\n`)],
      ['sse id mismatch', (f) => (_m, s) => s.end(`${sseHead}data: {"jsonrpc":"2.0","id":999,"result":{"s":"${f}"}}\n\n`)],
      ['sse oversize', (f) => (_m, s) => s.end(`${sseHead}: ${f}\n\n: ${big}\n\n`)],
      ['101 headers', (f) => (_m, s) => s.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\nx-s: ${f}\r\n\r\n`)],
      ['partial header packet', (f) => (_m, s) => {
        s.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-s: ${f}\r\n`);
        setTimeout(() => s.end('x-bad\u0001name: 1\r\n\r\n'), 30);
      }],
      ['header (valid response)', (f) => (m, s) => s.end(rawResponse('200 OK', ['content-type: application/json', `x-debug: ${f}`], callResult(m)))],
    ];
    // An ASCII credential and a non-ASCII one (UTF-8 on the wire; Node decodes header bytes as latin1).
    for (const secret of [SECRET, '合成凭据-sentinel-甲乙丙-0042']) {
      for (const [name, make] of cases) {
        const h = await harness({ secrets: [secret], raw: { 'tools/call': make(secret) } });
        await expect(h.bridge.call('count_by_ward', {}), `${name} ${secret}`).rejects.toMatchObject({ code: 'credential-leak' });
        expect(h.leaks, `${name} ${secret}`).toEqual(['call']);
        expect(JSON.stringify(h.log), name).not.toContain(secret);
      }
    }
  }, 60_000);

  it('NFR-SEC-008 非 2xx 的 tools/call 只交回 server-error，错误正文不转发', async () => {
    const h = await harness({ handler: mcp({ 'tools/call': (_m, _q, res) => res.writeHead(500, { 'content-type': 'application/json' }).end('{"detail":"P0001 internal"}') }) });
    expect(await h.bridge.call('count_by_ward', {})).toEqual({ content: [], isError: true, errorCode: 'server-error' });
    const rpcError = await harness({ handler: mcp({ 'tools/call': (m, _q, res) => json(res, { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'bad P0001' } }) }) });
    expect(await rpcError.bridge.call('count_by_ward', {})).toEqual({ content: [], isError: true, errorCode: 'invalid-params' });
    expect(JSON.stringify([h.log, rpcError.log])).not.toContain('P0001');
  });
});

describe('AC9 时限', () => {
  it('REQ-DP-010 HTTP 响应头迟迟不来、事件流慢速滴漏或永不结束时按时限拒绝并发出取消通知', async () => {
    // Headers never come / a drip / an endless stream: call-timeout within the deadline, then a cancellation.
    const handlers: Handler[] = [
      () => undefined,
      (_m, _q, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const t = setInterval(() => (res.writable ? res.write(': drip\n') : clearInterval(t)), 50);
        res.on('close', () => clearInterval(t));
      },
      (_m, _q, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const t = setInterval(() => (res.writable ? res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n') : clearInterval(t)), 20);
        res.on('close', () => clearInterval(t));
      },
    ];
    for (const handler of handlers) {
      const h = await harness({ timeoutMs: 600, handler: mcp({ 'tools/call': handler }) });
      const t0 = Date.now();
      await expect(h.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'call-timeout' });
      expect(Date.now() - t0).toBeLessThan(2000);
      await new Promise((r) => setTimeout(r, 100));
      const cancel = h.seen.find((s) => s.msg?.method === 'notifications/cancelled');
      expect(cancel?.msg?.params).toEqual({ requestId: h.seen.find((s) => s.msg?.method === 'tools/call')!.msg!.id, reason: 'timeout' });
    }
    // The cancellation's answer: at most 4 KiB read and checked (a credential within it is a leak; beyond it, unread).
    const within = await harness({ timeoutMs: 300, handler: mcp({ 'tools/call': () => undefined, 'notifications/cancelled': (_m, _q, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(`ok ${SECRET}`) }) });
    await expect(within.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'call-timeout' });
    await new Promise((r) => setTimeout(r, 100));
    expect(within.leaks).toEqual(['call']);
    const beyond = await harness({ timeoutMs: 300, handler: mcp({ 'tools/call': () => undefined, 'notifications/cancelled': (_m, _q, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(`${'.'.repeat(HTTP_LIMITS.notifyBodyBytes + 16)}${SECRET}`) }) });
    await expect(beyond.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'call-timeout' });
    await new Promise((r) => setTimeout(r, 100));
    expect(beyond.leaks).toEqual([]);
  });

  it('REQ-DP-010 tools/call 的响应头等待直到整次调用的截止时间（安全 L5）', async () => {
    // tools/list waits ≤ 10 s for headers; tools/call waits until its whole deadline (here 30 s: headers after 25 s succeed).
    const h = await harness({ timeoutMs: 30_000, initialize: false, handler: mcp({ 'tools/call': (m, _q, res) => void setTimeout(() => json(res, callResult(m)), 25_000), 'tools/list': (m, _q, res) => void setTimeout(() => json(res, result(m, { tools: [] })), 11_000) }) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const init = h.bridge.initialize();
    await vi.advanceTimersByTimeAsync(50);
    await init;
    const call = h.bridge.call('count_by_ward', {});
    const list = h.bridge.listTools();
    const settled = { call: false, list: false };
    void call.then(() => (settled.call = true), () => undefined);
    const listResult = list.then(() => 'ok', (e: { code?: string }) => e.code);
    for (let i = 0; i < 260 && !settled.call; i++) await vi.advanceTimersByTimeAsync(100);
    await expect(call).resolves.toMatchObject({ isError: false });
    expect(await listResult).toBe('call-timeout');
    expect(HTTP_LIMITS.headersMs).toBe(10_000);
  });

  it('REQ-DP-010 隧道耗尽时请求在两秒内被拒', async () => {
    const h = await harness({ dials: 3, redial: false });
    // initialize and notifications/initialized used two of the three; one tools/list uses the last.
    await h.bridge.listTools();
    const t0 = Date.now();
    await expect(h.bridge.call('count_by_ward', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(Date.now() - t0).toBeLessThan(2600);
    expect(HTTP_LIMITS.tunnelWaitMs).toBe(2000);
  });

  it('REQ-DP-010 拒绝原因只以固定标签记录', () => {
    expect(REFUSAL_REASONS).toEqual(['redirect', 'status', 'content-type', 'encoding', 'utf8', 'header-limit', 'informational', 'trailers', 'upgrade', 'closed-early', 'parse', 'header-overflow', 'reset', 'timeout', 'other', 'batch', 'id-mismatch', 'server-request-id', 'sse-limit', 'sse-ended', 'server-requests', 'protocol-version', 'session-id', 'request-too-large', 'body-limit']);
  });
});
