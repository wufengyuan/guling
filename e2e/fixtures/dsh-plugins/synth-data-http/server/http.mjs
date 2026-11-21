// A minimal MCP Streamable HTTP server (spec 046 AC12) on Node's built-in `node:http`: POST only on one path, single
// JSON-RPC messages (no batches), a stateful session (`Mcp-Session-Id` from `initialize`), answers as JSON or as an SSE
// stream (`initialize` and `count_by_ward` stream; the latter sends a progress notification first). GET and DELETE are 405
// (no standalone server stream, no session termination). The Host header must name the loopback (DNS rebinding guard).
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const MAX_BODY = 1024 * 1024;
const VERSIONS = new Set(['2025-06-18', '2025-03-26']);
const HOST = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/;

const sendJson = (res, status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
const sendSse = (res, messages, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
  for (const m of messages) res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
  res.end();
};
const wantsJson = (req) => String(req.headers.accept ?? '').includes('application/json');

/**
 * @param {{ path?: string, tools: unknown[], callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>, isInvalidParams: (e: unknown) => boolean, streamTools?: Set<string> }} o
 */
export function createMcpHttpServer(o) {
  const path = o.path ?? '/mcp';
  const streamTools = o.streamTools ?? new Set(['count_by_ward']);
  const sessions = new Set();


  return createServer((req, res) => {
    if (!HOST.test(String(req.headers.host ?? ''))) return sendJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'forbidden host' } });
    if ((req.url ?? '') !== path) return sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'not found' } });
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end();
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'single messages only' } });
      if (msg.method === 'initialize') {
        const session = randomUUID();
        sessions.add(session);
        const requested = msg.params?.protocolVersion;
        const result = { protocolVersion: VERSIONS.has(requested) ? requested : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'guling-sample-synth-data-http', version: '1.0.0' } };
        return sendSse(res, [{ jsonrpc: '2.0', id: msg.id, result }], { 'mcp-session-id': session });
      }
      const session = req.headers['mcp-session-id'];
      if (typeof session !== 'string') return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'session required' } });
      if (!sessions.has(session)) return sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'session not found' } });
      // Notifications and responses to server requests: accepted without a body.
      if (msg.method === undefined || msg.id === undefined || msg.id === null) return res.writeHead(202).end();
      const reply = (body, stream, before = []) => (stream || !wantsJson(req) ? sendSse(res, [...before, body]) : sendJson(res, 200, body));
      if (msg.method === 'ping') return reply({ jsonrpc: '2.0', id: msg.id, result: {} }, false);
      if (msg.method === 'tools/list') return reply({ jsonrpc: '2.0', id: msg.id, result: { tools: o.tools } }, false);
      if (msg.method === 'tools/call') {
        const name = String(msg.params?.name ?? '');
        const stream = streamTools.has(name);
        const progress = msg.params?._meta?.progressToken;
        const before = stream ? [{ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: progress ?? 0, progress: 0, total: 1 } }] : [];
        o.callTool(name, msg.params?.arguments ?? {}).then(
          (result) => reply({ jsonrpc: '2.0', id: msg.id, result }, stream, before),
          (error) => reply(o.isInvalidParams(error) ? { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'invalid params' } } : { jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'data source unavailable' }] } }, stream, before),
        );
        return;
      }
      return reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }, false);
    });
  });
}
