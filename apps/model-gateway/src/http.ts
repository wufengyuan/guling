// OpenAI-compatible HTTP surface of the model gateway (spec 013): /v1/models and /v1/chat/completions, streaming
// passed through chunk by chunk. Decisions are in core's ModelGatewayService; this file only moves bytes.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AliasStreamRestorer, GatewayError, UNKNOWN_MODEL_MAX_OUTPUT_TOKENS, clampOutputTokens, restoreAliasText, restoreAliases, type EgressDecision, type GatewayAuth, type ModelGatewayService, type ResolvedRoute } from '@guling/core';
import { backendRequest, readBody, type Resolver } from './backend-address.ts';
import type { ListenerGuard } from './listener-class.ts';

/** Spec 052: 8 MiB, the runtime relay's model body limit (DSH bounds history images to 6 MiB of base64 per request). */
export const BODY_LIMIT = 8 * 1024 * 1024;
/** No byte from the backend for this long ends the request (idle, not total: long answers stream for minutes). */
const BACKEND_IDLE_MS = 120_000;
/** Largest non-streamed response and largest single SSE event the gateway holds in memory. */
const RESPONSE_LIMIT = 16 * 1024 * 1024;
const EVENT_LIMIT = 1024 * 1024;

export interface Backends {
  /**
   * `inDomain` (spec 022 AC1): an `egress: false` backend — every connection resolves again and uses only checked
   * in-domain addresses (IN_DOMAIN_HOSTS). `ca`: the only CA trusted for its certificate.
   */
  [backend: string]: { url: string; inDomain?: { allow: ReadonlySet<string>; resolve?: Resolver }; ca?: string };
}
/**
 * Spec 054: how connections to tenant providers are checked. Default: public addresses only. The entry point sets
 * `allowPrivate` only with GULING_DEV_PROVIDER_PRIVATE=1 under compose-dev (synthetic data only); tests set `resolve` and
 * `ca` (a test CA; the entry point never sets it, so providers are checked against the system trust store).
 */
export const providerNetwork: { allowPrivate: boolean; resolve?: Resolver; ca?: string } = { allowPrivate: false };

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

const errorType = (status: number) => (status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 404 ? 'not_found_error' : status >= 500 ? 'server_error' : 'invalid_request_error');

function sendError(res: ServerResponse, status: number, code: string, message: string, rules?: string[], reason?: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: errorType(status), code, message, ...(rules ? { rules } : {}), ...(reason ? { reason } : {}) } }));
}

export async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new GatewayError(413, 'request_too_large', '请求过大');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return parseCompletionBody(await readRaw(req));
}

export function parseCompletionBody(raw: Buffer): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new GatewayError(400, 'invalid_request', '请求体不是合法的 JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof (body as { model?: unknown }).model !== 'string') throw new GatewayError(400, 'invalid_request', '请求缺少模型名');
  return body as Record<string, unknown>;
}

type Usage = { prompt_tokens?: number; completion_tokens?: number };

/** The assistant message a stream carried (restored), for the provider-origin record (spec 022 AC5). */
interface Assembled {
  content: string;
  calls: Map<number, { name: string; arguments: string }>;
  finished: boolean;
}

/**
 * Passes an SSE stream through event by event; returns the usage it carried. When the client did not ask for usage
 * (the gateway added `include_usage` for metering), the usage-only event is not forwarded. With aliases (spec 022 AC8)
 * every JSON event is restored and re-serialised; any failure throws (the caller ends the stream).
 */
async function pipeStream(upstream: IncomingMessage, res: ServerResponse, dropUsageOnly: boolean, touch: () => void, aliases: Map<string, string>, assembled: Assembled): Promise<Usage | undefined> {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let usage: Usage | undefined;
  let carry = '';
  const decoder = new TextDecoder();
  const restorer = aliases.size > 0 ? new AliasStreamRestorer(aliases) : undefined;
  const collect = (chunk: unknown) => {
    for (const ch of ((chunk as { choices?: unknown[] }).choices ?? []) as { index?: number; delta?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }[]) {
      if ((ch.index ?? 0) !== 0) continue;
      if (typeof ch.delta?.content === 'string') assembled.content += ch.delta.content;
      if (Array.isArray(ch.delta?.tool_calls))
        for (const t of ch.delta.tool_calls as { index?: number; function?: { name?: unknown; arguments?: unknown } }[]) {
          const c = assembled.calls.get(t.index ?? 0) ?? { name: '', arguments: '' };
          if (typeof t.function?.name === 'string') c.name += t.function.name;
          if (typeof t.function?.arguments === 'string') c.arguments += t.function.arguments;
          assembled.calls.set(t.index ?? 0, c);
        }
      if (ch.finish_reason !== undefined && ch.finish_reason !== null) assembled.finished = true;
    }
  };
  const handle = (event: string) => {
    let skip = false;
    const out: string[] = [];
    for (const line of event.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') {
        if (line === 'data: [DONE]' && restorer !== undefined) {
          const tail = restorer.flush();
          if (tail !== undefined) out.push(`data: ${JSON.stringify(tail)}`, '');
        }
        // Security review L7: comments, event names and ids are restored too.
        out.push(restorer === undefined ? line : restoreAliasText(line, aliases));
        continue;
      }
      let chunk: { usage?: Usage; choices?: unknown[] };
      try {
        chunk = JSON.parse(line.slice(6)) as { usage?: Usage; choices?: unknown[] };
      } catch {
        // Not JSON: with aliases nothing unrestorable may pass; otherwise passed through, nothing to count.
        if (restorer !== undefined) throw new Error('unparseable stream event');
        out.push(line);
        continue;
      }
      if (chunk.usage) usage = chunk.usage;
      if (dropUsageOnly && chunk.usage && (chunk.choices ?? []).length === 0) skip = true;
      const restored = restorer === undefined ? chunk : (restorer.restore(chunk) as typeof chunk);
      collect(restored);
      out.push(restorer === undefined ? line : `data: ${JSON.stringify(restored)}`);
    }
    if (!skip) res.write(`${out.join('\n')}\n\n`);
  };
  for await (const chunk of upstream as AsyncIterable<Buffer>) {
    touch();
    carry += decoder.decode(chunk, { stream: true });
    if (carry.length > EVENT_LIMIT) throw new Error('stream event too large');
    const events = carry.split('\n\n');
    carry = events.pop() ?? '';
    for (const e of events) handle(e);
  }
  if (carry.trim() !== '') handle(carry);
  if (restorer !== undefined) {
    const tail = restorer.flush();
    if (tail !== undefined) res.write(`data: ${JSON.stringify(tail)}\n\n`);
  }
  res.end();
  return usage;
}

/**
 * `guard` (spec 038 design 8): the listener's class — after the credential check, an instance of the other class is
 * refused as an invalid credential, and nonprod instances get at most 8 concurrent requests.
 */
/** The two OpenAI-compatible operations once the caller is authorized (shared by every listener). */
export function gatewayHandlers(svc: ModelGatewayService, backends: Backends, log: (e: Record<string, unknown>) => void = () => undefined) {
  const models = async (auth: GatewayAuth, res: ServerResponse): Promise<void> => {
    const data = (await svc.listModels(auth)).map((id) => ({ id, object: 'model', owned_by: 'guling' }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data }));
  };
  const completeAuthorized = async (auth: GatewayAuth, body: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    const route: ResolvedRoute = await svc.route(auth, body.model as string);
    if (route.reroutedReason !== undefined) res.setHeader('x-guling-rerouted', route.reroutedReason);
    const stream = body.stream === true;
    let decision: EgressDecision;
    let forwarded: string;
    try {
      // Spec 022: rules → supervisor review → handle aliases (egress routes); the forwarded body is the aliased one.
      decision = await svc.checkEgress(auth, route, body);
      const forward = decision.forward as Record<string, unknown>;
      // 2026-11-29: the reply cap fields never exceed the model's cap (an over-limit request is refused upstream with 400).
      const outgoing = clampOutputTokens({ ...forward, model: route.backendModel, ...(stream ? { stream_options: { ...(forward.stream_options as object | undefined), include_usage: true } } : {}) }, route.maxOutputTokens ?? UNKNOWN_MODEL_MAX_OUTPUT_TOKENS);
      // Serialised once (security re-review 6): `model.requested.requestSha256` is the digest (the suite's hash; spec 021 A6)
      // of exactly the forwarded body.
      forwarded = JSON.stringify(outgoing);
      // Spec 044 (NFR-SEC-009): personal / authoring requests are audited before forwarding (failure: 503).
      await svc.recordModelRequest(auth, route, body, svc.requestDigest(forwarded), undefined, decision.findings);
    } catch (error) {
      await svc.meter(auth, route, 'denied');
      throw error;
    }
    // The provider key (spec 019 AC5) is read only now, after the egress decision; it travels only in the
    // Authorization header to this catalog entry's backend and is never logged.
    const apiKey = await svc.backendKey(auth, route);
    // Idle timeout, and the backend request ends when the client goes away (no generation billed for nobody).
    const ctrl = new AbortController();
    let idle = setTimeout(() => ctrl.abort(), BACKEND_IDLE_MS);
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(), BACKEND_IDLE_MS);
    };
    res.on('close', () => ctrl.abort());
    // Spec 054: a tenant provider's URL comes from its own row (route); never a deployment entry of the same name.
    const backend = route.provider !== undefined ? { url: route.provider.url, provider: { allowPrivate: providerNetwork.allowPrivate, ...(providerNetwork.resolve === undefined ? {} : { resolve: providerNetwork.resolve }) }, ...(providerNetwork.ca === undefined ? {} : { ca: providerNetwork.ca }) } : backends[route.backend];
    let upstream: IncomingMessage;
    try {
      if (backend === undefined) throw new Error('backend not configured');
      // node:http(s): never follows a backend redirect (spec 019 AC5); in-domain backends are pinned (spec 022 AC1).
      upstream = await backendRequest(`${backend.url.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }) },
        body: forwarded,
        signal: ctrl.signal,
        ...('inDomain' in backend && backend.inDomain !== undefined ? { inDomain: backend.inDomain } : {}),
        ...('ca' in backend && backend.ca !== undefined ? { ca: backend.ca } : {}),
        ...('provider' in backend ? { provider: backend.provider } : {}),
      });
    } catch {
      clearTimeout(idle);
      await svc.meter(auth, route, 'error');
      throw new GatewayError(502, 'backend_error', '模型后端暂不可用');
    }
    const status = upstream.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      clearTimeout(idle);
      // Never forward the backend's error body (it may echo the request); 3xx included (never followed).
      upstream.destroy();
      await svc.meter(auth, route, 'error');
      // The status only (never the body, which may echo the request): an operator can tell a rejected parameter (4xx) from an outage.
      log({ level: 'warn', event: 'model.backend-status', tenantId: auth.tenantId, instanceId: auth.instanceId, backend: route.backend, model: route.model, status });
      // Spec 054: a rejected key is the admin's to fix — say so plainly (the backend's body is never forwarded).
      if (status === 401 || status === 403) throw new GatewayError(502, 'backend_auth_failed', '模型提供商拒绝了 API 密钥：请管理员在“设置 › 模型”中检查并更新密钥');
      if (status === 404) throw new GatewayError(502, 'backend_model_not_found', '模型提供商找不到该模型或地址：请管理员在“设置 › 模型”中检查 Base URL 与模型名');
      if (status === 429) throw new GatewayError(502, 'backend_rate_limited', '模型提供商限流，请稍后再试');
      throw new GatewayError(502, 'backend_error', '模型后端返回错误');
    }
    if (stream) {
      const assembled: Assembled = { content: '', calls: new Map(), finished: false };
      try {
        const asked = (body.stream_options as { include_usage?: unknown } | undefined)?.include_usage === true;
        const usage = await pipeStream(upstream, res, !asked, touch, decision.aliases, assembled);
        await svc.meter(auth, route, 'ok', usage);
        // Provider origin (spec 022 AC5): only a complete egress stream with a finish_reason.
        if (assembled.finished) svc.recordProviderOrigin(auth, route, { content: assembled.content, tool_calls: [...assembled.calls.entries()].toSorted((x, y) => x[0] - y[0]).map(([, c]) => ({ function: c })) });
      } catch {
        // Includes a failed alias restoration (spec 022 AC8): the stream ends, metered as an error.
        if (decision.aliases.size > 0) log({ level: 'alert', event: 'egress.restore-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
        ctrl.abort();
        upstream.destroy();
        res.end();
        await svc.meter(auth, route, 'error');
      } finally {
        clearTimeout(idle);
      }
      return;
    }
    let json: { usage?: Usage; choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] };
    try {
      json = JSON.parse((await readBody(upstream, RESPONSE_LIMIT, touch)).toString('utf8')) as typeof json;
      if (decision.aliases.size > 0) json = restoreAliases(json, decision.aliases) as typeof json;
    } catch {
      // Not JSON, too large, cut off or not restorable: the text is never logged (it may hold model output).
      ctrl.abort();
      await svc.meter(auth, route, 'error');
      throw new GatewayError(502, 'backend_error', '模型后端返回的结果无法读取');
    } finally {
      clearTimeout(idle);
    }
    await svc.meter(auth, route, 'ok', json.usage);
    const message = json.choices?.[0]?.message;
    if (message !== undefined) svc.recordProviderOrigin(auth, route, message);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json));
  };
  return { models, complete: completeAuthorized };
}

export function sendGatewayError(res: ServerResponse, error: unknown, log: (e: Record<string, unknown>) => void): void {
  if (error instanceof GatewayError) return sendError(res, error.status, error.code, error.message, error.rules, error.reason);
  // Only the error's name: messages can carry request or model text.
  log({ level: 'alert', event: 'gateway.failed', error: error instanceof Error ? error.name : 'unknown' });
  sendError(res, 500, 'internal_error', '内部错误');
}

export async function listenGateway(svc: ModelGatewayService, backends: Backends, port: number, host: string, log: (e: Record<string, unknown>) => void = () => undefined, opts: { guard?: ListenerGuard; identifierFormatsSha256?: string } = {}): Promise<Listening> {
  const handlers = gatewayHandlers(svc, backends, log);
  const authorize = async (req: IncomingMessage): Promise<GatewayAuth> => {
    const auth = await svc.authorize(req.headers.authorization);
    await opts.guard?.check(auth);
    return auth;
  };
  const complete = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const auth: GatewayAuth = await svc.authorize(req.headers.authorization);
    const release = (await opts.guard?.admit(auth)) ?? (() => undefined);
    res.once('close', release);
    try {
      await handlers.complete(auth, await readJson(req), res);
    } finally {
      // The slot is held until the response ends (streams included) or the client goes away.
      if (res.writableEnded) release();
    }
  };

  const http: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://gateway').pathname;
      // Spec 041 AC25: the server compares this digest with its own IDENTIFIER_FORMATS before any plugin intake.
      if (req.method === 'GET' && path === '/healthz') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ...(opts.identifierFormatsSha256 !== undefined ? { identifierFormatsSha256: opts.identifierFormatsSha256 } : {}) }));
      if (path !== '/v1/models' && path !== '/v1/chat/completions') return sendError(res, 404, 'not_found', '接口不存在');
      if (path === '/v1/models') {
        if (req.method !== 'GET') return sendError(res, 405, 'method_not_allowed', '方法不允许');
        return handlers.models(await authorize(req), res);
      }
      if (req.method !== 'POST') return sendError(res, 405, 'method_not_allowed', '方法不允许');
      await complete(req, res);
    })().catch((error: unknown) => sendGatewayError(res, error, log));
  });
  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  const actual = (http.address() as AddressInfo).port;
  return {
    url: `http://${host}:${actual}`,
    port: actual,
    close: () => new Promise((resolve) => http.close(() => resolve())),
  };
}
