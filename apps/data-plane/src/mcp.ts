// MCP listener of the tool bus (spec 010 AC1/AC2): POST /mcp/i/<instanceId>, stateless, JSON responses. The
// instance id comes from the mount URL the session proxy wrote; identity only from the credential header.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createServer as createHttpsServer } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { auditOrAlert, CREDENTIAL_PATTERN, PERSONAL_OUTSIDE_TURN_METHODS, type AuditSink, type ToolBusService, type ToolContextSource } from '@guling/core';
import { credentialHash } from '@guling/crypto';
import { clientHostOf, STAMP_HEADER, verifyStamp, type HostRegistry, type NonceStore } from '@guling/relay-stamp';
import type { CatalogEntry } from './catalog.ts';

export const CREDENTIAL_HEADER = 'x-guling-session';
const INSTANCE = /^\/mcp\/i\/([a-z0-9][a-z0-9-]{2,62})$/;
/** Spec 044: a data mount on the personal listener (raw target, never normalised). */
const DATA_MOUNT = /^\/mcp\/i\/([a-z0-9][a-z0-9-]{2,62})\/d\/([a-z2-7]{16})$/;
const BODY_LIMIT = 64 * 1024;

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
};

async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  return JSON.parse((await readRaw(req)).toString('utf8'));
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

/** Spec 044: the MCP server of one data mount — the declared server's confirmed tools, every call through the data gateway. */
function buildDataServer(bus: ToolBusService, instanceId: string, credential: string | undefined, mountId: string): McpServer {
  const server = new McpServer({ name: 'guling-data', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await bus.visibleDataTools(instanceId, credential, mountId);
    return { tools: tools.map((t) => ({ name: t.name, ...(t.description === undefined ? {} : { description: t.description }), inputSchema: (t.inputSchema ?? { type: 'object' }) as { type: 'object' } })) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const r = await bus.callData(instanceId, credential, mountId, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return { content: [{ type: 'text' as const, text: r.text }], ...(r.isError ? { isError: true } : {}) };
  });
  return server;
}

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface McpOptions {
  /**
   * Spec 024 AC26: the production listener serves data mount paths (`/mcp/i/<instance>/d/<mount>`) to executor credentials
   * only — true when the credential resolves to a running executor on this executor-pool instance. Absent: 404 as before.
   */
  executorDataMounts?: (credential: string, instanceId: string) => Promise<boolean>;
}

export async function listenMcp(bus: ToolBusService, port: number, host: string, o: McpOptions = {}): Promise<Listening> {
  const http: Server = createServer((req, res) => {
    void (async () => {
      // Raw target for data mounts (never normalised, like the personal listener).
      const dataMatch = o.executorDataMounts === undefined ? null : DATA_MOUNT.exec(req.url ?? '');
      const path = new URL(req.url ?? '/', 'http://bus').pathname;
      const match = dataMatch ?? INSTANCE.exec(path);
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
      const credential = Array.isArray(raw) ? raw[0] : raw;
      if (dataMatch !== null) {
        // Anything but an executor credential of this instance sees the path as absent (shared / trial instances: 404).
        const ok = credential !== undefined && (await o.executorDataMounts!(credential, dataMatch[1]!).catch(() => false));
        if (!ok) return send(res, 404, { code: 'not-found', message: '接口不存在' });
      }
      const server = dataMatch !== null ? buildDataServer(bus, match[1]!, credential, dataMatch[2]!) : buildServer(bus, match[1]!, credential);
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

// ── Personal listener (spec 039 design 8, AC9) ─────────────────────────────────────────────────────────────────────

/** JSON-RPC methods a personal instance may send outside a turn; inside a turn `tools/call` is added. */
export const OUTSIDE_TURN_METHODS: ReadonlySet<string> = new Set(PERSONAL_OUTSIDE_TURN_METHODS);

export interface PersonalMcpOptions {
  host: string;
  port: number;
  tls: { ca: string; cert: string; key: string };
  hosts: ReadonlySet<string>;
  /** Spec 043 AC2: registered host classes accepted (default `personal`; the authoring listener `personal-nonprod`). */
  hostClasses?: readonly string[];
  /** The personal listener's context source (the same one the bus uses). */
  contexts: ToolContextSource;
  registry: HostRegistry;
  nonces: NonceStore;
  /** Spec 021 A1: the stamp versions the deployment suite allows (`verifiersFor(suite).stampVersions`); default intl {1}. */
  stampVersions?: ReadonlySet<1 | 2>;
  audit: AuditSink;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
  /** Spec 044: `serve` data mounts (personal listener) or `refuse` them with 403 `data-not-in-authoring` (authoring). */
  dataMounts?: 'serve' | 'refuse';
  /** Spec 023 AC18 (M3): test-only recorder of response bodies sent to the relay (compose-dev isolation profile only). */
  record?: (e: { kind: 'relay-response'; tenantId: string; sessionId: string; instanceId: string; path: string; body: string }) => void;
}

/**
 * Transport-level turn gate (design 8): a batch is 400 `batch-refused`; anything that is not one JSON-RPC message is 400;
 * a method outside the allowlist is 409 `method-refused`. `GET` (SSE) and `DELETE` pass in and out of a turn without a
 * body (N8): the stateless transport never carries a tool result on them. The service layer re-checks `turnActive`.
 */
export function transportGate(method: string, raw: Buffer, turnActive: boolean): { status: number; code: string } | { body: unknown } {
  if (method === 'GET' || method === 'DELETE') return raw.length > 0 ? { status: 400, code: 'body-refused' } : { body: undefined };
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return { status: 400, code: 'invalid' };
  }
  if (Array.isArray(body)) return { status: 400, code: 'batch-refused' };
  const m = body as { jsonrpc?: unknown; method?: unknown } | null;
  if (m === null || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { status: 400, code: 'invalid' };
  if (!OUTSIDE_TURN_METHODS.has(m.method) && !(turnActive && m.method === 'tools/call')) return { status: 409, code: 'method-refused' };
  return { body };
}

/** The tool name of a single JSON-RPC `tools/call` body (bounded; anything else is undefined). */
export function toolsCallName(raw: Buffer): string | undefined {
  try {
    const m = JSON.parse(raw.toString('utf8')) as { method?: unknown; params?: { name?: unknown } } | null;
    return m !== null && typeof m === 'object' && m.method === 'tools/call' && typeof m.params?.name === 'string' ? m.params.name.slice(0, 128) : undefined;
  } catch {
    return undefined;
  }
}

/** Spec 023 AC18 (M3): copies what is written to the response (test-only recorder); never changes the response. */
export function recordResponse(res: ServerResponse, sink: (body: string) => void): void {
  const chunks: Buffer[] = [];
  const write = res.write.bind(res) as (...a: unknown[]) => boolean;
  const end = res.end.bind(res) as (...a: unknown[]) => ServerResponse;
  const keep = (c: unknown) => {
    if (typeof c === 'string') chunks.push(Buffer.from(c));
    else if (c instanceof Uint8Array) chunks.push(Buffer.from(c));
  };
  (res as unknown as { write: (...a: unknown[]) => boolean }).write = (...a: unknown[]) => (keep(a[0]), write(...a));
  (res as unknown as { end: (...a: unknown[]) => ServerResponse }).end = (...a: unknown[]) => {
    if (typeof a[0] !== 'function') keep(a[0]);
    try {
      sink(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // A recorder failure never affects the response.
    }
    return end(...a);
  };
}

export async function listenMcpPersonal(bus: ToolBusService, o: PersonalMcpOptions): Promise<Listening> {
  const now = o.now ?? Date.now;
  const server = createHttpsServer({ ca: o.tls.ca, cert: o.tls.cert, key: o.tls.key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const clientHost = clientHostOf(req.socket as TLSSocket, o.hosts);
      if (clientHost === undefined) return send(res, 403, { code: 'stamp-host-mismatch', message: '客户端证书不属于个人宿主' });
      // Raw target, never normalised.
      const dataMatch = o.dataMounts === undefined ? null : DATA_MOUNT.exec(req.url ?? '');
      const match = dataMatch ?? INSTANCE.exec(req.url ?? '');
      if (match === null) return send(res, 404, { code: 'not-found', message: '接口不存在' });
      const method = req.method ?? '';
      if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') return send(res, 405, { code: 'invalid', message: '方法不允许' });
      let raw: Buffer;
      try {
        raw = await readRaw(req);
      } catch {
        return send(res, 400, { code: 'invalid', message: '请求体无效' });
      }
      const header = req.headers[CREDENTIAL_HEADER];
      const credential = Array.isArray(header) ? undefined : header;
      const found = credential !== undefined && CREDENTIAL_PATTERN.test(credential) ? await o.contexts.lookup(credentialHash(credential)).catch(() => undefined) : undefined;
      if (found === undefined || found.ctx.instanceId !== match[1]) return send(res, 401, { code: 'unauthenticated', message: '身份校验失败' });
      const stamp = req.headers[STAMP_HEADER];
      const verdict = await verifyStamp(Array.isArray(stamp) ? undefined : stamp, {
        credential: { tenantId: found.ctx.tenantId, instanceId: found.ctx.instanceId, hostId: found.hostId ?? null },
        method, rawTarget: req.url ?? '', body: raw, tlsClientHost: clientHost, now: now(),
        ...(o.hostClasses === undefined ? {} : { hostClasses: o.hostClasses }),
      }, { hosts: o.registry, nonces: o.nonces, ...(o.stampVersions === undefined ? {} : { versions: o.stampVersions }) });
      if (!verdict.ok) {
        o.log({ level: 'warn', event: 'tool.stamp-rejected', tenantId: found.ctx.tenantId, instanceId: found.ctx.instanceId, hostId: clientHost, code: verdict.code, reason: verdict.reason });
        await auditOrAlert(o.audit, { type: 'tool.stamp-rejected', tenantId: found.ctx.tenantId, actor: found.ctx.memberId, target: found.ctx.sessionId, after: { reason: verdict.code, hostId: clientHost, instanceId: found.ctx.instanceId } }, o.log);
        return send(res, verdict.status, { code: verdict.code, message: verdict.status === 503 ? '标注核对暂不可用' : '请求标注无效' });
      }
      if (dataMatch !== null && o.dataMounts === 'refuse') {
        // Spec 043 hook / spec 044 AC11: authoring instances never reach data mounts.
        o.log({ level: 'warn', event: 'data.not-in-authoring', tenantId: found.ctx.tenantId, instanceId: found.ctx.instanceId });
        await auditOrAlert(o.audit, { type: 'data.called', tenantId: found.ctx.tenantId, actor: found.ctx.memberId, target: found.ctx.sessionId, after: { sessionId: found.ctx.sessionId, instanceId: found.ctx.instanceId, mountId: dataMatch[2], decision: 'deny', reason: 'data-not-in-authoring', origin: 'personal-instance' } }, o.log);
        return send(res, 403, { code: 'data-not-in-authoring', message: '创作实例不能使用数据插件' });
      }
      const gate = transportGate(method, raw, found.turnActive === true);
      if ('status' in gate) {
        o.log({ event: 'tool.transport-refused', tenantId: found.ctx.tenantId, instanceId: found.ctx.instanceId, code: gate.code });
        // Spec 044 AC11 (NFR-SEC-008 item 8): a data mount tool call outside the turn is audited through the gateway's
        // throttled `outside-turn` refusal; nothing is called.
        if (dataMatch !== null && gate.status === 409) {
          const call = toolsCallName(raw);
          if (call !== undefined) await bus.auditDataOutsideTurn(match[1]!, credential, dataMatch[2]!, call).catch((e: unknown) => o.log({ level: 'alert', event: 'data.outside-turn-audit-failed', error: String(e) }));
        }
        return send(res, gate.status,{ code: gate.code, message: gate.status === 409 ? '当前不在对话回合中，工具调用被拒绝' : '请求无效' });
      }
      const mcp = dataMatch !== null ? buildDataServer(bus, match[1]!, credential, dataMatch[2]!) : buildServer(bus, match[1]!, credential);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      if (o.record !== undefined) recordResponse(res, (body) => o.record!({ kind: 'relay-response', tenantId: found.ctx.tenantId, sessionId: found.ctx.sessionId, instanceId: found.ctx.instanceId, path: req.url ?? '', body }));
      await transport.handleRequest(req, res, gate.body);
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { code: 'internal', message: '内部错误' });
    });
  });
  await new Promise<void>((resolve) => server.listen(o.port, o.host, resolve));
  const actual = (server.address() as AddressInfo).port;
  return {
    url: `https://${o.host}:${actual}/mcp`,
    port: actual,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
