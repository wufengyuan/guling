// MCP listener of the tool bus (spec 010 AC1/AC2): POST /mcp/i/<instanceId>, stateless, JSON responses. The
// instance id comes from the mount URL the session proxy wrote; identity only from the credential header.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolBusService } from '@guling/core';
import type { CatalogEntry } from './catalog.ts';

export const CREDENTIAL_HEADER = 'x-guling-session';
const INSTANCE = /^\/mcp\/i\/([a-z0-9][a-z0-9-]{2,62})$/;
const BODY_LIMIT = 64 * 1024;

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function buildServer(bus: ToolBusService, instanceId: string, credential: string | undefined): McpServer {
  const server = new McpServer({ name: 'guling', version: '0.3.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = (await bus.visibleTools(instanceId, credential)) as CatalogEntry[];
    return { tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema as { type: 'object' } })) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const r = await bus.call(instanceId, credential, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return { content: [{ type: 'text' as const, text: r.text }], ...(r.isError ? { isError: true } : {}), ...(r.structured ? { structuredContent: r.structured } : {}) };
  });
  return server;
}

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function listenMcp(bus: ToolBusService, port: number, host: string): Promise<Listening> {
  const http: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://bus').pathname;
      const match = INSTANCE.exec(path);
      if (match === null) return send(res, 404, { code: 'not-found', message: '接口不存在' });
      if (req.method !== 'POST') return send(res, 405, { code: 'invalid', message: '方法不允许' }, { allow: 'POST' });
      let body: unknown;
      try {
        body = await readBody(req);
      } catch {
        return send(res, 400, { code: 'invalid', message: '请求体无效' });
      }
      // One message per request: a JSON-RPC batch would let one request fan out into many tool calls.
      if (Array.isArray(body)) return send(res, 400, { code: 'invalid', message: '不支持批量请求' });
      const raw = req.headers[CREDENTIAL_HEADER];
      const server = buildServer(bus, match[1]!, Array.isArray(raw) ? raw[0] : raw);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { code: 'internal', message: '内部错误' });
    });
  });
  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  const actual = (http.address() as AddressInfo).port;
  return {
    url: `http://${host}:${actual}/mcp`,
    port: actual,
    close: () => new Promise<void>((resolve) => {
      http.closeAllConnections();
      http.close(() => resolve());
    }),
  };
}
