import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolBusService } from '@guling/core';
import { ASK_USER } from '../src/catalog.ts';
import { CREDENTIAL_HEADER, listenMcp, type Listening } from '../src/mcp.ts';

const calls: { instance: string; credential: string | undefined; tool: string }[] = [];
const bus = {
  visibleTools: async (_i: string, credential: string | undefined) => (credential === 'gls_ok' ? [ASK_USER] : []),
  call: async (instance: string, credential: string | undefined, tool: string) => (calls.push({ instance, credential, tool }), { isError: false, text: 'ok', structured: { status: 'pending_approval', approvalId: 'x' } }),
} as unknown as ToolBusService;
let l: Listening;
beforeAll(async () => {
  l = await listenMcp(bus, 0, '127.0.0.1');
});
afterAll(async () => l.close());

const post = (path: string, body: unknown, credential?: string) =>
  fetch(`http://127.0.0.1:${l.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(credential ? { [CREDENTIAL_HEADER]: credential } : {}) }, body: JSON.stringify(body) });

describe('REQ-DP-001 MCP 监听（规格 010 AC1）', () => {
  it('tools/list shows the session\'s visible tools; an invalid credential sees an empty list', async () => {
    const ok = (await (await post('/mcp/i/inst-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'gls_ok')).json()) as { result: { tools: { name: string }[] } };
    expect(ok.result.tools.map((t: { name: string }) => t.name)).toEqual(['ask_user']);
    const none = (await (await post('/mcp/i/inst-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'gls_bad')).json()) as { result: { tools: unknown[] } };
    expect(none.result.tools).toEqual([]);
  });

  it('tools/call goes to the PEP with the instance from the URL and the credential from the header', async () => {
    const r = (await (await post('/mcp/i/inst-7', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'his_x', arguments: {} } }, 'gls_ok')).json()) as { result: unknown };
    expect(r.result).toMatchObject({ content: [{ type: 'text', text: 'ok' }], structuredContent: { status: 'pending_approval' } });
    expect(calls.at(-1)).toEqual({ instance: 'inst-7', credential: 'gls_ok', tool: 'his_x' });
  });

  it('refuses batches, other methods and malformed paths', async () => {
    expect((await post('/mcp/i/inst-1', [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${l.port}/mcp/i/inst-1`)).status).toBe(405);
    expect((await post('/mcp/i/../x', {})).status).toBe(404);
  });
});
