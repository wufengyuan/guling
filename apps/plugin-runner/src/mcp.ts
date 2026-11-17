// MCP Streamable HTTP endpoint :8080 implemented by the runner (spec 038 design 3 "MCP 接口"). Stateless, JSON
// responses only, like mcp-kit's createConnector, but the tools are the manifest cached at load time and every
// `tools/call` runs in a fresh sandbox. The token is verified here and never reaches the sandbox.
//
// Token: verify(token, { aud: <plugin uuid>, sub: 'data-plane' }) with the bus public key; then `runner` = RUNNER_ID,
// `bundle` = loaded hash, `tenantId` = pinned tenant, `typ` ∈ {catalog, connector}; a call token is bound to
// `<pluginName>_<tool>`. Body ≤ 32 KiB, no batches.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { ServiceTokenSigner, VerifiedClaims } from '@guling/crypto';
import { BodyTooLarge, errorBody, readJsonBody, sendJson } from './http.ts';
import type { Runner, ToolCallContext } from './runner.ts';

export const MCP_BODY_LIMIT = 32 * 1024;
const TOKEN_SUBJECT = 'data-plane';
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_VERSION = '2025-03-26';

const bearer = (req: IncomingMessage) => {
  const h = req.headers.authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : '';
};

/** Verified claims if the token fits this runner, its loaded plugin and its pinned tenant; otherwise undefined. */
export function verifyRunnerToken(verifier: ServiceTokenSigner, token: string, runnerId: string, runner: Pick<Runner, 'plugin' | 'pinnedTenant'>): VerifiedClaims | undefined {
  const plugin = runner.plugin;
  const tenant = runner.pinnedTenant;
  if (plugin === null || tenant === null) return undefined;
  let claims: VerifiedClaims;
  try {
    claims = verifier.verify(token, { aud: plugin.pluginId, sub: TOKEN_SUBJECT });
  } catch {
    return undefined;
  }
  if (claims.typ !== 'catalog' && claims.typ !== 'connector') return undefined;
  if (claims.runner !== runnerId || claims.bundle !== plugin.bundleHash || claims.tenantId !== tenant) return undefined;
  return claims;
}

function contextOf(claims: VerifiedClaims): ToolCallContext | undefined {
  const { purpose, scope } = claims as VerifiedClaims & { purpose?: unknown; scope?: unknown };
  if (purpose !== 'clinical' && purpose !== 'qc_audit' && purpose !== 'research') return undefined;
  if (scope !== 'own' && scope !== 'space') return undefined;
  return { purpose, scope };
}

const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

type JsonRpcId = string | number | null;
const result = (id: JsonRpcId, value: unknown) => ({ jsonrpc: '2.0', id, result: value });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

export interface McpOptions {
  runnerId: string;
  verifier: ServiceTokenSigner;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export function createMcpServer(runner: Runner, options: McpOptions): Server {
  const server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://runner').pathname;
      if (path === '/healthz' && req.method === 'GET') return sendJson(res, 200, { ok: true });
      if (path !== '/mcp') return sendJson(res, 404, errorBody('not-found', '接口不存在'));
      if (req.method !== 'POST') return sendJson(res, 405, errorBody('invalid', '方法不允许'));
      const plugin = runner.plugin;
      const tools = runner.tools;
      if (plugin === null || tools === null) return sendJson(res, 503, errorBody('not-ready', '插件未加载'));
      const claims = verifyRunnerToken(options.verifier, bearer(req), options.runnerId, runner);
      if (claims === undefined) return sendJson(res, 401, errorBody('unauthorized', '未认证'));
      let body: unknown;
      try {
        body = await readJsonBody(req, MCP_BODY_LIMIT);
      } catch (error) {
        return sendJson(res, error instanceof BodyTooLarge ? 413 : 400, errorBody('invalid', '请求体无效'));
      }
      if (Array.isArray(body)) return sendJson(res, 400, errorBody('invalid', '不支持批量请求'));
      if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return sendJson(res, 400, errorBody('invalid', '请求体无效'));
      const id = (typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null) as JsonRpcId;
      const params = isRecord(body.params) ? body.params : {};
      // Notifications get no response body.
      if (!('id' in body)) {
        res.writeHead(202).end();
        return;
      }
      switch (body.method) {
        case 'initialize': {
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_VERSION;
          return sendJson(res, 200, result(id, {
            protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: plugin.pluginName, version: '0.1.0' },
          }));
        }
        case 'ping':
          return sendJson(res, 200, result(id, {}));
        case 'tools/list':
          return sendJson(res, 200, result(id, { tools }));
        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const context = claims.typ === 'connector' && claims.tool === `${plugin.pluginName}_${name}` ? contextOf(claims) : undefined;
          if (context === undefined) return sendJson(res, 200, result(id, toolError('身份校验失败')));
          if (!tools.some((t) => t.name === name)) return sendJson(res, 200, rpcError(id, -32602, '工具不存在'));
          const outcome = await runner.call(name, params.arguments ?? {}, context);
          if (!outcome.ok) {
            options.log?.('plugin.call-failed', { reason: outcome.reason });
            if (outcome.reason === 'residue' || outcome.reason === 'busy' || outcome.reason === 'unavailable') return sendJson(res, 503, errorBody('not-ready', '插件暂不可用'));
            return sendJson(res, 200, result(id, toolError('工具执行失败')));
          }
          return sendJson(res, 200, result(id, toMcpResult(outcome.response)));
        }
        default:
          return sendJson(res, 200, rpcError(id, -32601, '方法不存在'));
      }
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, errorBody('internal', '内部错误'));
    });
  });
  server.requestTimeout = 30_000;
  return server;
}

/** Sandbox response → MCP tool result. Only a ToolFailure text is passed on; every other failure is fixed text. */
export function toMcpResult(response: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(response.structured)) return { structuredContent: response.structured, content: [{ type: 'text', text: JSON.stringify(response.structured) }] };
  if (typeof response.text === 'string') return { content: [{ type: 'text', text: response.text }] };
  if (response.failure === 'tool' && typeof response.message === 'string') return toolError(response.message.slice(0, 200));
  if (response.failure === 'invalid-args') return toolError('参数无效');
  return toolError('工具执行失败');
}
