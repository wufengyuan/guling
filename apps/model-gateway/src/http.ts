// OpenAI-compatible HTTP surface of the model gateway (spec 013): /v1/models and /v1/chat/completions, streaming
// passed through chunk by chunk. Decisions are in core's ModelGatewayService; this file only moves bytes.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GatewayError, type GatewayAuth, type ModelGatewayService, type ResolvedRoute } from '@guling/core';
import type { ListenerGuard } from './listener-class.ts';

export const BODY_LIMIT = 4 * 1024 * 1024;
/** No byte from the backend for this long ends the request (idle, not total: long answers stream for minutes). */
const BACKEND_IDLE_MS = 120_000;
/** Largest non-streamed response and largest single SSE event the gateway holds in memory. */
const RESPONSE_LIMIT = 16 * 1024 * 1024;
const EVENT_LIMIT = 1024 * 1024;

export interface Backends {
  [backend: string]: { url: string };
}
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

/**
 * Passes an SSE stream through event by event; returns the usage it carried. When the client did not ask for usage
 * (the gateway added `include_usage` for metering), the usage-only event is not forwarded.
 */
async function pipeStream(upstream: Response, res: ServerResponse, dropUsageOnly: boolean, touch: () => void): Promise<Usage | undefined> {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  let usage: Usage | undefined;
  let carry = '';
  const decoder = new TextDecoder();
  const handle = (event: string) => {
    let skip = false;
    for (const line of event.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      try {
        const chunk = JSON.parse(line.slice(6)) as { usage?: Usage; choices?: unknown[] };
        if (chunk.usage) usage = chunk.usage;
        if (dropUsageOnly && chunk.usage && (chunk.choices ?? []).length === 0) skip = true;
      } catch {
        // not JSON: passed through, nothing to count
      }
    }
    if (!skip) res.write(`${event}\n\n`);
  };
  for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
    touch();
    carry += decoder.decode(chunk, { stream: true });
    if (carry.length > EVENT_LIMIT) throw new Error('stream event too large');
    const events = carry.split('\n\n');
    carry = events.pop() ?? '';
    for (const e of events) handle(e);
  }
  if (carry.trim() !== '') handle(carry);
  res.end();
  return usage;
}

/**
 * `guard` (spec 038 design 8): the listener's class — after the credential check, an instance of the other class is
 * refused as an invalid credential, and nonprod instances get at most 8 concurrent requests.
 */
/** The two OpenAI-compatible operations once the caller is authorized (shared by every listener). */
export function gatewayHandlers(svc: ModelGatewayService, backends: Backends) {
  const models = async (auth: GatewayAuth, res: ServerResponse): Promise<void> => {
    const data = (await svc.listModels(auth)).map((id) => ({ id, object: 'model', owned_by: 'guling' }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data }));
  };
  const completeAuthorized = async (auth: GatewayAuth, body: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    const route: ResolvedRoute = await svc.route(auth, body.model as string);
    if (route.reroutedReason !== undefined) res.setHeader('x-guling-rerouted', route.reroutedReason);
    const stream = body.stream === true;
    const outgoing = { ...body, model: route.backendModel, ...(stream ? { stream_options: { ...(body.stream_options as object | undefined), include_usage: true } } : {}) };
    // Serialised once (security re-review 6): `model.requested.requestSha256` is the SHA-256 of exactly the forwarded body.
    const forwarded = JSON.stringify(outgoing);
    try {
      await svc.checkEgress(auth, route, body);
      // Spec 044 (NFR-SEC-009): personal / authoring requests are audited before forwarding (failure: 503).
      await svc.recordModelRequest(auth, route, body, createHash('sha256').update(forwarded).digest('hex'));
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
    let upstream: Response;
    try {
      upstream = await fetch(`${backends[route.backend]!.url.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }) },
        body: forwarded,
        signal: ctrl.signal,
        // Never follow a backend redirect (spec 019 AC5, an existing defect fixed here): a 3xx would carry the key elsewhere.
        redirect: 'error',
      });
    } catch {
      clearTimeout(idle);
      await svc.meter(auth, route, 'error');
      throw new GatewayError(502, 'backend_error', '模型后端暂不可用');
    }
    if (!upstream.ok) {
      clearTimeout(idle);
      // Never forward the backend's error body (it may echo the request).
      await upstream.body?.cancel();
      await svc.meter(auth, route, 'error');
      throw new GatewayError(502, 'backend_error', '模型后端返回错误');
    }
    if (stream) {
      try {
        const asked = (body.stream_options as { include_usage?: unknown } | undefined)?.include_usage === true;
        const usage = await pipeStream(upstream, res, !asked, touch);
        await svc.meter(auth, route, 'ok', usage);
      } catch {
        ctrl.abort();
        res.end();
        await svc.meter(auth, route, 'error');
      } finally {
        clearTimeout(idle);
      }
      return;
    }
    let json: { usage?: Usage };
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        touch();
        size += chunk.length;
        if (size > RESPONSE_LIMIT) throw new Error('response too large');
        chunks.push(Buffer.from(chunk));
      }
      json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { usage?: Usage };
    } catch {
      // Not JSON, too large or cut off: the text is never logged (it may hold model output).
      ctrl.abort();
      await svc.meter(auth, route, 'error');
      throw new GatewayError(502, 'backend_error', '模型后端返回的结果无法读取');
    } finally {
      clearTimeout(idle);
    }
    await svc.meter(auth, route, 'ok', json.usage);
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
  const handlers = gatewayHandlers(svc, backends);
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
