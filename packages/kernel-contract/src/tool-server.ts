// Test tool server (MCP Streamable HTTP, stateless) that records the credential header of every call.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

/** Header carrying the opaque session credential to the tool bus (ADR-0010). */
export const CREDENTIAL_HEADER = 'x-guling-session';

export interface ToolCallRecord {
  tool: string;
  credential: string | undefined;
  args: unknown;
}

export interface ContractToolServer {
  url: string;
  calls: ToolCallRecord[];
  close(): Promise<void>;
}

/** What a real PEP would answer: a derived identity, never the credential itself. */
export function credentialLabel(credential: string | undefined): string {
  return credential === undefined ? 'none' : `sha-${createHash('sha256').update(credential).digest('hex').slice(0, 8)}`;
}

/** The synthetic values `marked` returns for call `i` (also used by the assertions). */
export function markedValues(i: number, kib: number): string[] {
  // About `kib` KiB of UTF-8 in the serialised result (`{"name":"⟦L3⟧SYN-L3-i-kkkk⟦/L3⟧"},` per value).
  const one = Buffer.byteLength(`{"name":"⟦L3⟧SYN-L3-${i}-0000⟦/L3⟧"},`, 'utf8');
  const n = Math.max(1, Math.floor((kib * 1024) / one));
  return Array.from({ length: n }, (_, k) => `SYN-L3-${i}-${String(k).padStart(4, '0')}`);
}

/** `{"rows":[…]}`-like text whose values are each wrapped in L3 markers. */
export function markedText(i: number, kib: number): string {
  return JSON.stringify({ rows: markedValues(i, kib).map((v) => ({ name: `⟦L3⟧${v}⟦/L3⟧` })) });
}

function headerOf(req: IncomingMessage): string | undefined {
  const value = req.headers[CREDENTIAL_HEADER];
  return Array.isArray(value) ? value[0] : value;
}

function buildServer(credential: string | undefined, calls: ToolCallRecord[], toolNames?: readonly string[]): McpServer {
  const server = new McpServer({ name: 'guling-contract-tools', version: '0.1.0' });
  if (toolNames !== undefined) {
    // Stand-in for a data plugin's session mount (spec 046): exactly these tool names, each answering a fixed text.
    for (const name of toolNames) {
      server.registerTool(name, { description: '合成数据工具替身', inputSchema: {} }, async () => {
        calls.push({ tool: name, credential, args: {} });
        return { content: [{ type: 'text', text: 'stub' }] };
      });
    }
    return server;
  }
  server.registerTool('whoami', { description: '返回调用者的派生身份', inputSchema: {} }, async () => {
    calls.push({ tool: 'whoami', credential, args: {} });
    return { content: [{ type: 'text', text: `identity=${credentialLabel(credential)}` }] };
  });
  server.registerTool('lookup_patient', { description: '按句柄查询合成患者', inputSchema: { handle: z.string() } }, async ({ handle }) => {
    calls.push({ tool: 'lookup_patient', credential, args: { handle } });
    return { content: [{ type: 'text', text: `patient ${handle} visible to ${credentialLabel(credential)}` }] };
  });
  // Spec 024 AC18: a tool result carrying L3-marked synthetic values (`⟦L3⟧SYN-L3-<i>-<k>⟦/L3⟧`), about `kib` KiB of text.
  server.registerTool('marked', { description: '返回带 L3 标记的合成值（测试标记在长上下文中保持原样）', inputSchema: { i: z.number(), kib: z.number() } }, async ({ i, kib }) => {
    calls.push({ tool: 'marked', credential, args: { i, kib } });
    return { content: [{ type: 'text', text: markedText(i, kib) }] };
  });
  server.registerTool('slow', { description: '等待指定毫秒（测试取消）', inputSchema: { ms: z.number() } }, async ({ ms }, extra) => {
    calls.push({ tool: 'slow', credential, args: { ms } });
    await sleep(ms, undefined, { signal: extra.signal }).catch(() => undefined);
    return { content: [{ type: 'text', text: 'slow done' }] };
  });
  return server;
}

/** `toolNames`: serve exactly these tools (fixed answers) instead of the default contract tools. */
export async function startToolServer(o: { toolNames?: readonly string[] } = {}): Promise<ContractToolServer> {
  const calls: ToolCallRecord[] = [];
  const http: Server = createServer((req, res) => {
    void (async () => {
      if (!req.url?.startsWith('/mcp')) {
        res.writeHead(404).end();
        return;
      }
      const server = buildServer(headerOf(req), calls, o.toolNames);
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
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}
