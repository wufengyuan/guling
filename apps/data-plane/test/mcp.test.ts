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

const at = (lis: Listening, path: string, body: unknown, credential?: string) => fetch(`http://127.0.0.1:${lis.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(credential ? { [CREDENTIAL_HEADER]: credential } : {}) }, body: JSON.stringify(body) });

describe('REQ-DP-009 生产监听上的执行者数据挂载（规格 024 AC26）', () => {
  it('REQ-DP-009 生产监听只为执行者凭据提供数据挂载路径，其余凭据与未配置时 404 不变', async () => {
    const dataCalls: { instance: string; mount: string; tool: string }[] = [];
    const dataBus = {
      ...bus,
      visibleDataTools: async () => [{ name: 'count_by_ward', inputSchema: { type: 'object' } }],
      callData: async (instance: string, _c: string | undefined, mount: string, tool: string) => (dataCalls.push({ instance, mount, tool }), { isError: false, text: '{"count":3}' }),
    } as unknown as ToolBusService;
    const asked: string[] = [];
    const ex = await listenMcp(dataBus, 0, '127.0.0.1', { executorDataMounts: async (credential, instanceId) => (asked.push(instanceId), credential === 'gls_exec' && instanceId === 'g1-exec-1') });
    const plain = await listenMcp(dataBus, 0, '127.0.0.1');
    try {
      const path = '/mcp/i/g1-exec-1/d/abcdefghijklmnop';
      const list = (await (await at(ex, path, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'gls_exec')).json()) as { result: { tools: { name: string }[] } };
      expect(list.result.tools.map((t) => t.name)).toEqual(['count_by_ward']);
      const call = (await (await at(ex, path, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'count_by_ward', arguments: {} } }, 'gls_exec')).json()) as { result: unknown };
      expect(call.result).toMatchObject({ content: [{ type: 'text', text: '{"count":3}' }] });
      expect(dataCalls).toEqual([{ instance: 'g1-exec-1', mount: 'abcdefghijklmnop', tool: 'count_by_ward' }]);
      // A shared-instance (or any non-executor) credential, a missing credential, a malformed mount: 404 as before.
      expect((await at(ex, path, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'gls_ok')).status).toBe(404);
      expect((await at(ex, path, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).status).toBe(404);
      expect((await at(ex, '/mcp/i/g1-exec-1/d/ABC', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'gls_exec')).status).toBe(404);
      expect((await at(plain, path, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'gls_exec')).status).toBe(404);
      expect(dataCalls).toHaveLength(1);
    } finally {
      await ex.close();
      await plain.close();
    }
  });
});
