// Stub MCP server (Streamable HTTP, stateless) that records the identity header of every call.
// Used by kernel experiments V1–V4 to observe what reaches the "PEP" side.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const IDENTITY_HEADER = 'x-guling-context';

export interface ToolCallRecord {
  tool: string;
  identity: string | undefined;
  args: unknown;
}

export interface StubMcp {
  url: string;
  calls: ToolCallRecord[];
  close(): Promise<void>;
}

function headerOf(req: IncomingMessage): string | undefined {
  const value = req.headers[IDENTITY_HEADER];
  return Array.isArray(value) ? value[0] : value;
}

export function identityLabel(identity: string | undefined): string {
  return identity === undefined ? 'none' : `sha-${createHash('sha256').update(identity).digest('hex').slice(0, 8)}`;
}

export type DelegateHandler = (identity: string | undefined, task: string) => Promise<string>;

function buildServer(identity: string | undefined, calls: ToolCallRecord[], onDelegate?: DelegateHandler): McpServer {
  const server = new McpServer({ name: 'guling-stub', version: '0.0.0' });
  if (onDelegate) {
    server.registerTool(
      'delegate_executor',
      { description: '把取数与处理任务委派给域内执行者（古灵托管的关联会话）', inputSchema: { task: z.string() } },
      async ({ task }) => {
        calls.push({ tool: 'delegate_executor', identity, args: { task } });
        return { content: [{ type: 'text', text: await onDelegate(identity, task) }] };
      },
    );
  }
  server.registerTool('whoami', { description: '返回调用者身份（实验用）', inputSchema: {} }, async () => {
    calls.push({ tool: 'whoami', identity, args: {} });
    // A real PEP never echoes the token; it answers with a derived identity.
    return { content: [{ type: 'text', text: `identity=${identityLabel(identity)}` }] };
  });
  server.registerTool(
    'lookup_patient',
    { description: '按句柄查询合成患者（实验用）', inputSchema: { handle: z.string() } },
    async ({ handle }) => {
      calls.push({ tool: 'lookup_patient', identity, args: { handle } });
      return { content: [{ type: 'text', text: `patient ${handle} visible to ${identityLabel(identity)}` }] };
    },
  );
  server.registerTool(
    'write_order_draft',
    { description: '写医嘱草稿（写操作，实验用）', inputSchema: { handle: z.string(), text: z.string() } },
    async (args) => {
      calls.push({ tool: 'write_order_draft', identity, args });
      return { content: [{ type: 'text', text: 'draft saved' }] };
    },
  );
  return server;
}

export async function startStubMcp(port = 0, onDelegate?: DelegateHandler): Promise<StubMcp> {
  const calls: ToolCallRecord[] = [];
  const http: Server = createServer((req, res) => {
    void (async () => {
      if (!req.url?.startsWith('/mcp')) {
        res.writeHead(404).end();
        return;
      }
      const identity = headerOf(req);
      const server = buildServer(identity, calls, onDelegate);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => http.listen(port, '127.0.0.1', resolve));
  const { port: actual } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${actual}/mcp`,
    calls,
    close: () => new Promise((resolve) => http.close(() => resolve())),
  };
}
