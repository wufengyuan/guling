// Spec 046 AC12 (sample unit): the HTTP sample's minimal Streamable HTTP server — JSON and SSE answers, the session id from
// `initialize`, a progress notification before the streamed result, GET / DELETE 405, the loopback Host guard — and its
// static classification (executable: in-package JS, the template row's `streamable-http` is `mcp-transport-unknown`).
// Stand-in tools only (no data source). Synthetic only.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyPackage } from '../../../../../packages/core/src/index.ts';
// @ts-expect-error -- plain ES module of the fixture (no type declarations)
import { createMcpHttpServer } from '../server/http.mjs';

class Bad extends Error {}
const server = createMcpHttpServer({
  tools: [{ name: 'count_by_ward', inputSchema: { type: 'object' } }],
  callTool: async (name: string) => {
    if (name !== 'count_by_ward' && name !== 'list_ward_patients') throw new Bad('unknown');
    return { content: [{ type: 'text', text: '{"wards":[]}' }], structuredContent: { wards: [] } };
  },
  isInvalidParams: (e: unknown) => e instanceof Bad,
}) as import('node:http').Server;
let port = 0;
beforeAll(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => ((port = (server.address() as AddressInfo).port), r()))));
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function post(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path: '/mcp', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(data)), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
const events = (text: string) => text.split('\n\n').filter((e) => e.includes('data: ')).map((e) => JSON.parse(e.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as Record<string, unknown>);

describe('AC12 合成 HTTP 样例（规格 046）', () => {
  it('REQ-DP-009 合成 HTTP 样例的服务器以 JSON 与 SSE 两种方式应答', async () => {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(init.status).toBe(200);
    expect(init.headers['content-type']).toBe('text/event-stream');
    const session = init.headers['mcp-session-id'] as string;
    expect(session).toMatch(/^[\x21-\x7E]{1,128}$/);
    expect(events(init.text)).toEqual([{ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'guling-sample-synth-data-http', version: '1.0.0' } } }]);
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': session })).status).toBe(202);
    // JSON when the client accepts it.
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': session });
    expect([list.status, list.headers['content-type']]).toEqual([200, 'application/json']);
    expect(JSON.parse(list.text)).toMatchObject({ id: 2, result: { tools: [{ name: 'count_by_ward' }] } });
    // SSE for count_by_ward: a progress notification first, then the result.
    const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'count_by_ward', arguments: {} } }, { 'mcp-session-id': session });
    expect(call.headers['content-type']).toBe('text/event-stream');
    const ev = events(call.text);
    expect(ev.map((e) => e.method ?? e.id)).toEqual(['notifications/progress', 3]);
    // Other tools answer as JSON; a bad tool is invalid params.
    expect(JSON.parse((await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_ward_patients', arguments: {} } }, { 'mcp-session-id': session })).text)).toMatchObject({ id: 4, result: { structuredContent: { wards: [] } } });
    expect(JSON.parse((await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } }, { 'mcp-session-id': session })).text)).toMatchObject({ id: 5, error: { code: -32602 } });
    // SSE also when the client accepts only an event stream.
    expect((await post({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, { 'mcp-session-id': session, accept: 'text/event-stream' })).headers['content-type']).toBe('text/event-stream');
    // Sessions: missing 400, unknown 404; GET / DELETE 405; batches 400; a foreign Host 403.
    expect((await post({ jsonrpc: '2.0', id: 7, method: 'tools/list' })).status).toBe(400);
    expect((await post({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, { 'mcp-session-id': 'unknown' })).status).toBe(404);
    expect((await post(undefined, { 'mcp-session-id': session }, 'GET')).status).toBe(405);
    expect((await post(undefined, { 'mcp-session-id': session }, 'DELETE')).status).toBe(405);
    expect((await post([{ jsonrpc: '2.0', id: 9, method: 'tools/list' }], { 'mcp-session-id': session })).status).toBe(400);
    expect((await post({ jsonrpc: '2.0', id: 10, method: 'tools/list' }, { 'mcp-session-id': session, host: 'evil.example:3000' })).status).toBe(403);
  });

  it('REQ-DP-009 合成 HTTP 样例的行是官方模板形态且静态分类为可执行', () => {
    const dir = join(import.meta.dirname, '..');
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toContain('url: http://127.0.0.1:3000/mcp');
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const files: { path: string; data: Buffer }[] = [];
    const walk = (p: string) => (statSync(p).isDirectory() ? readdirSync(p).forEach((n) => walk(join(p, n))) : files.push({ path: relative(dir, p), data: readFileSync(p) }));
    for (const f of ['package.json', ...(manifest.files as string[])]) walk(join(dir, f));
    const c = classifyPackage({ name: manifest.name as string, manifest, files });
    expect(c.executable).toBe(true);
    // Spec decision 13: the classifier is unchanged — the template's transport spelling is `mcp-transport-unknown`.
    expect(c.reasons).toEqual(expect.arrayContaining(['js-file', 'mcp-transport-unknown']));
  });
});
