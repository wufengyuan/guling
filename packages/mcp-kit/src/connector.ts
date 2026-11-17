// Connector template (spec 010 AC5, REQ-DP-008): a stateless MCP Streamable HTTP server whose every request
// carries a short-lived service token from the tool bus. Handlers only ever see the verified caller context.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ZodRawShape, z } from 'zod';
import { IDENTIFYING_PARAM_WORDS, forbiddenTool, normaliseParamName, toolMetaProblem, undeclaredIdentifyingParamNames, type DataLevel, type ToolKind } from '@guling/core';
import { TokenError, type ServiceTokenSigner, type VerifiedClaims } from '@guling/crypto';
import { ToolFailure, type DefinedConnector } from './plugin.ts';

export { ToolFailure };

/** Who is calling: taken only from the verified service token (never from tool arguments). */
export interface CallerContext {
  tenantId: string;
  spaceId: string;
  memberId: string;
  sessionId: string;
  purpose: 'clinical' | 'qc_audit' | 'research';
  /** Data scope: `own` = only objects the member is responsible for (the connector knows who that is). */
  scope: 'own' | 'space';
  /** Present when executing an approved write. */
  approvalId?: string;
}

export interface ConnectorTool<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  /** Highest data level the tool can return. */
  level: DataLevel;
  /** Field levels by path (`items[].name`); each must be ≤ `level`. */
  fieldLevels?: Record<string, DataLevel>;
  /** Result paths holding real identifiers → entity type: the bus replaces them with handles (spec 012). */
  identifiers?: Record<string, string>;
  /** Top-level parameters that accept handles → entity type: only these are resolved by the bus (spec 012). */
  handleParams?: Record<string, string>;
  inputSchema: S;
  /** Return an object (structured result, redactable by the bus) or a string. Throwing reports a tool error. */
  handler(args: z.infer<z.ZodObject<S>>, context: CallerContext): Promise<unknown> | unknown;
}

export interface ConnectorDefinition {
  /** `^[a-z][a-z0-9-]{1,30}$`; not starting with `guling`, not `ask`. */
  name: string;
  /** Verifies tokens signed by the tool bus (public key only). */
  verifier: ServiceTokenSigner;
  /** Written inline or taken from `defineConnector(...)`: `createConnector({ ...defineConnector(def), verifier })`. */
  tools: readonly ConnectorTool[];
}

export const CONNECTOR_NAME = /^[a-z][a-z0-9-]{1,30}$/;
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const TOKEN_SUBJECT = 'data-plane';

/** The shared word list and normalisation live in core (also used at the data plane's catalog intake). */
export { IDENTIFYING_PARAM_WORDS, normaliseParamName };

/** Parameters whose normalised name contains an identifying word but that are not declared in `handleParams`. */
export function undeclaredIdentifyingParams(t: Pick<ConnectorTool, 'inputSchema' | 'handleParams'>): string[] {
  return undeclaredIdentifyingParamNames(Object.keys(t.inputSchema), t.handleParams);
}
const BODY_LIMIT = 64 * 1024;

/** Problems with a definition, or [] (also checked by the bus at intake; failing early helps developers). */
export function definitionProblems(def: Pick<ConnectorDefinition, 'name' | 'tools'>): string[] {
  const out: string[] = [];
  if (!CONNECTOR_NAME.test(def.name) || def.name.startsWith('guling') || def.name === 'ask') out.push(`connector name not allowed: ${def.name}`);
  const seen = new Set<string>();
  for (const t of def.tools) {
    if (!TOOL_NAME.test(t.name)) out.push(`tool name not allowed: ${t.name}`);
    if (forbiddenTool(t.name) || forbiddenTool(`${def.name}_${t.name}`)) out.push(`tool name is platform-reserved: ${t.name}`);
    if (seen.has(t.name)) out.push(`duplicate tool: ${t.name}`);
    seen.add(t.name);
    const problem = toolMetaProblem(metaOf(t));
    if (problem !== undefined) out.push(`${t.name}: ${problem}`);
    for (const param of Object.keys(t.handleParams ?? {})) if (!Object.hasOwn(t.inputSchema, param)) out.push(`${t.name}: handle parameter ${param} is not in the input schema`);
    // Spec 017 AC4: research calls with any value in an identifying parameter are denied by the bus — only if declared.
    for (const param of undeclaredIdentifyingParams(t)) out.push(`${t.name}: parameter ${param} looks identifying; declare it in handleParams (or rename it)`);
  }
  return out;
}

/** What the bus reads from `_meta.guling`. */
function metaOf(t: ConnectorTool): Record<string, unknown> {
  return {
    kind: t.kind,
    level: t.level,
    ...(t.fieldLevels ? { fieldLevels: t.fieldLevels } : {}),
    ...(t.identifiers ? { identifiers: t.identifiers } : {}),
    ...(t.handleParams ? { handleParams: t.handleParams } : {}),
  };
}

const bearer = (req: IncomingMessage) => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
};

const str = (v: unknown) => typeof v === 'string' && v.length > 0;

function contextOf(claims: VerifiedClaims): CallerContext | undefined {
  const c = claims as VerifiedClaims & Partial<CallerContext>;
  if (![c.tenantId, c.spaceId, c.memberId, c.sessionId].every(str)) return undefined;
  if (!['clinical', 'qc_audit', 'research'].includes(String(c.purpose)) || !['own', 'space'].includes(String(c.scope))) return undefined;
  return { tenantId: c.tenantId!, spaceId: c.spaceId!, memberId: c.memberId!, sessionId: c.sessionId!, purpose: c.purpose!, scope: c.scope!, ...(str(c.approvalId) ? { approvalId: c.approvalId! } : {}) };
}

const toolError = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

function buildServer(def: ConnectorDefinition, claims: VerifiedClaims): McpServer {
  const server = new McpServer({ name: def.name, version: '0.1.0' });
  for (const t of def.tools) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.inputSchema, _meta: { guling: metaOf(t) } },
      async (args: Record<string, unknown>) => {
        // Directory tokens list tools but cannot call them; a call token is bound to this very tool.
        const context = claims.typ === 'connector' && claims.tool === `${def.name}_${t.name}` ? contextOf(claims) : undefined;
        if (context === undefined) return toolError('身份校验失败');
        try {
          const out = await t.handler(args as never, context);
          if (typeof out === 'string') return { content: [{ type: 'text' as const, text: out }] };
          return { structuredContent: out as Record<string, unknown>, content: [{ type: 'text' as const, text: JSON.stringify(out) }] };
        } catch (error) {
          if (error instanceof ToolFailure) return toolError(error.message.slice(0, 200));
          return toolError('工具执行失败'); // never echo internal errors to the kernel
        }
      },
    );
  }
  return server;
}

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

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

export interface RunningConnector {
  url: string;
  port: number;
  close(): Promise<void>;
}

// Overloads keep contextual typing for inline handlers (a union parameter would lose it).
export function createConnector(def: ConnectorDefinition): { listen(port?: number, host?: string): Promise<RunningConnector> };
export function createConnector(def: DefinedConnector & { verifier: ServiceTokenSigner }): { listen(port?: number, host?: string): Promise<RunningConnector> };
export function createConnector(def: ConnectorDefinition | (DefinedConnector & { verifier: ServiceTokenSigner })): { listen(port?: number, host?: string): Promise<RunningConnector> } {
  const problems = definitionProblems(def);
  if (problems.length > 0) throw new Error(`invalid connector ${def.name}: ${problems.join('; ')}`);
  const http: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://connector');
      if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (url.pathname !== '/mcp') return send(res, 404, { code: 'not-found', message: '接口不存在' });
      if (req.method !== 'POST') return send(res, 405, { code: 'invalid', message: '方法不允许' });
      let claims: VerifiedClaims;
      try {
        claims = def.verifier.verify(bearer(req) ?? '', { aud: def.name, sub: TOKEN_SUBJECT });
        if (claims.typ !== 'connector' && claims.typ !== 'catalog') throw new TokenError('type');
      } catch {
        return send(res, 401, { code: 'unauthorized', message: '未认证' }); // never reaches the MCP layer
      }
      let body: unknown;
      try {
        body = await readBody(req);
      } catch {
        return send(res, 400, { code: 'invalid', message: '请求体无效' });
      }
      if (Array.isArray(body)) return send(res, 400, { code: 'invalid', message: '不支持批量请求' });
      const server = buildServer(def, claims);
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
  return {
    async listen(port = 0, host = '127.0.0.1') {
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
    },
  };
}
