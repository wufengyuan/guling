// Internal review listener of the model gateway (spec 022 AC6 / AC13 / AC14, design 7): only on the app network address
// (MODEL_GATEWAY_INTERNAL_HOST:PORT); every kernel-side listener answers 404 for /internal/*. Only GET /healthz and
// POST /internal/review. Callers present a service token verified with the suite's algorithm (intl EdDSA, sm SM2SM3;
// spec 021 AC11) against the peer public keys from OpenBao (platform/model-gateway/peer-public-keys, replaced as a
// whole every 60 s): the data plane (`sub: data-plane`, `typ: review`) for tool results and metadata, the server
// (`sub: server`, `typ: doc-review`) for preset reviews. No unit text or model output is ever logged.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ReviewFailed, SUPERVISOR_PROMPT_VERSION, scopeKey, type AuditSink, type InstanceFacts, type ModelGatewayService, type Supervisor, type UnitVerdict } from '@guling/core';
import { serviceTokenSignerFromPem, TokenError, type CryptoSuite, type ServiceTokenSigner } from '@guling/crypto';
import type { Listening } from './http.ts';
import type { ProviderProbeHandler } from './providers.ts';
import { PRESET_PROMPT_VERSION, reviewPreset } from './review.ts';

export const REVIEW_BODY_LIMIT_CHARS = 64 * 1024;
export const REVIEW_MAX_UNITS = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Instance classes whose tool results the data plane reviews; personal / authoring / evaluation use the instance scope only. */
const REVIEWABLE = new Set(['space', 'trial', 'personal', 'executor', 'authoring']);

/** The peers' public keys (verifiers); `undefined` when not loaded (every request is refused: 401). */
export interface PeerVerifiers {
  dataPlane(): ServiceTokenSigner | undefined;
  server(): ServiceTokenSigner | undefined;
}

/** Verifiers from the peer-public-keys entry fields of the deployment suite (ed25519 / serverEd25519, or sm2 / serverSm2). */
export function peerVerifiers(suite: CryptoSuite, fields: () => Record<string, string> | undefined): PeerVerifiers {
  const make = (field: string, kid: string) => {
    const pem = fields()?.[field];
    return pem === undefined ? undefined : serviceTokenSignerFromPem(suite, kid, undefined, pem);
  };
  const sm = suite.serviceTokenAlg === 'SM2SM3';
  return { dataPlane: () => make(sm ? 'sm2' : 'ed25519', 'data-plane'), server: () => make(sm ? 'serverSm2' : 'serverEd25519', 'server') };
}

export interface InternalOptions {
  host: string;
  port: number;
  svc: Pick<ModelGatewayService, 'reviewCache'>;
  supervisor: Pick<Supervisor, 'review' | 'direct'>;
  instances: { lookup(instanceId: string): Promise<InstanceFacts | undefined> };
  verifiers: PeerVerifiers;
  audit: AuditSink;
  /** SUPERVISOR_TOOL_DEADLINE_MS (default 15000). */
  toolDeadlineMs?: number;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
  /** Spec 054: model discovery and connection tests (`POST /internal/providers`, server `typ: model-provider`). */
  providers?: ProviderProbeHandler;
}

const PROVIDER_ID = /^[a-z][a-z0-9-]{1,23}$/;
const MEMBER_PROVIDER_ID = /^[a-z0-9]{8}$/;
const MODEL = /^[a-z0-9][a-z0-9._-]{1,63}$/;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const send = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const bad = () => new HttpError(400, 'invalid_request', '请求参数不合规');

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    // UTF-8: at most 4 bytes per character, plus JSON structure.
    if (size > REVIEW_BODY_LIMIT_CHARS * 4 + 64 * 1024) throw new HttpError(413, 'request_too_large', '请求过大');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw bad();
  }
}

export async function listenInternal(o: InternalOptions): Promise<Listening> {
  const now = o.now ?? Date.now;
  const toolMax = o.toolDeadlineMs ?? 15_000;
  /** The refusal reason for `who`, or undefined when the token is valid for that peer. Never logs. */
  const check = (req: IncomingMessage, who: 'data-plane' | 'server', typ?: string): string | undefined => {
    const h = req.headers.authorization;
    const v = who === 'data-plane' ? o.verifiers.dataPlane() : o.verifiers.server();
    if (h === undefined || !h.startsWith('Bearer ') || v === undefined) return 'missing';
    try {
      v.verify(h.slice(7), { aud: 'model-gateway', sub: who, typ: typ ?? (who === 'data-plane' ? 'review' : 'doc-review') }, Math.floor(now() / 1000));
      return undefined;
    } catch (error) {
      return error instanceof TokenError ? error.code : 'error';
    }
  };
  const refuse = (reason: string): never => {
    o.log({ level: 'warn', event: 'review.token-refused', reason });
    throw new HttpError(401, 'invalid_token', '服务令牌无效');
  };
  const verify = (req: IncomingMessage, who: 'data-plane' | 'server', typ?: string) => {
    const reason = check(req, who, typ);
    // A missing header or verifier was never logged (unchanged).
    if (reason === 'missing') throw new HttpError(401, 'invalid_token', '服务令牌无效');
    if (reason !== undefined) refuse(reason);
  };

  /**
   * Either peer's token (data plane `review` or server `doc-review`), checked before any body byte is read. 2026-11-29: a
   * valid token of the second peer no longer logs `review.token-refused` / `unknown-key` for the first peer's verifier
   * (every server call did); only a token neither peer accepts is logged, with the reason of the peer whose key it names.
   */
  const eitherPeer = (req: IncomingMessage) => {
    const a = check(req, 'data-plane');
    if (a === undefined) return;
    const b = check(req, 'server');
    if (b === undefined) return;
    if (a === 'missing' && b === 'missing') throw new HttpError(401, 'invalid_token', '服务令牌无效');
    refuse((a === 'unknown-key' || a === 'missing') && b !== 'missing' ? b : a);
  };

  const toolReview = async (req: IncomingMessage, body: Record<string, unknown>) => {
    verify(req, 'data-plane');
    const { tenantId, spaceId, instanceId, units } = body;
    if (Object.keys(body).some((k) => !['tenantId', 'spaceId', 'instanceId', 'units'].includes(k))) throw bad();
    if (typeof tenantId !== 'string' || !UUID.test(tenantId) || typeof spaceId !== 'string' || !UUID.test(spaceId) || typeof instanceId !== 'string' || !INSTANCE_ID.test(instanceId)) throw bad();
    if (!Array.isArray(units) || !units.every((u) => typeof u === 'string' && u.length <= 2000)) throw bad();
    if (units.length > REVIEW_MAX_UNITS || units.reduce((n: number, u: string) => n + u.length, 0) > REVIEW_BODY_LIMIT_CHARS) throw new HttpError(413, 'request_too_large', '请求过大');
    const header = req.headers['x-review-deadline-ms'];
    const deadlineMs = typeof header === 'string' && /^\d{1,6}$/.test(header) ? Number(header) : Number.NaN;
    if (!Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > toolMax) throw bad();
    // Security review N3: the instance must be a live instance of this tenant (same lookup as the credential check).
    let facts: InstanceFacts | undefined;
    try {
      facts = await o.instances.lookup(instanceId);
    } catch {
      throw new HttpError(503, 'review_failed', '复核暂不可用');
    }
    if (facts === undefined || facts.tenantId !== tenantId || !REVIEWABLE.has(facts.instanceClass ?? 'space')) throw bad();
    // Security review L5: an instance bound to a space (personal / authoring) reviews for that space only.
    if (typeof facts.spaceId === 'string' && facts.spaceId !== spaceId) throw bad();
    const instanceOnly = (facts.instanceClass ?? 'space') !== 'space';
    const spaceScope = scopeKey({ tenantId, spaceId });
    const instanceScope = scopeKey({ tenantId, instanceId });
    const lookupScope = instanceOnly ? instanceScope : spaceScope;
    const results: ({ injection: boolean; identifiers: boolean } | undefined)[] = (units as string[]).map((u) => o.svc.reviewCache.get(lookupScope, u));
    const todo = (units as string[]).flatMap((u, i) => (results[i] === undefined ? [i] : []));
    if (todo.length > 0) {
      let verdicts: UnitVerdict[];
      try {
        verdicts = await o.supervisor.review(tenantId, todo.map((i) => (units as string[])[i]!), now() + deadlineMs);
      } catch (error) {
        if (!(error instanceof ReviewFailed)) o.log({ level: 'alert', event: 'review.failed', error: error instanceof Error ? error.name : 'unknown' });
        throw new HttpError(503, 'review_failed', '复核暂不可用');
      }
      todo.forEach((i, k) => {
        const v = verdicts[k]!;
        results[i] = { injection: v.injection, identifiers: v.identifiers };
        if (v.cacheable) {
          const u = (units as string[])[i]!;
          if (!instanceOnly) o.svc.reviewCache.set(spaceScope, u, results[i]!);
          o.svc.reviewCache.set(instanceScope, u, results[i]!);
        }
      });
    }
    return { results, version: SUPERVISOR_PROMPT_VERSION };
  };

  /**
   * Connector tool metadata (catalog intake, AC6) and data plugin tool metadata (server, AC13): not bound to a tenant — the data plane's catalog is shared. No
   * cache; queued under the `platform` share of the fair queue. (Deviation from design 7: a third request shape.)
   */
  const metadataReview = async (req: IncomingMessage, body: Record<string, unknown>) => {
    // The data plane (connector catalog) or the server (data plugin tool observation, AC13).
    eitherPeer(req);
    const { units } = body;
    if (Object.keys(body).some((k) => !['purpose', 'units'].includes(k))) throw bad();
    if (!Array.isArray(units) || !units.every((u) => typeof u === 'string' && u.length <= 2000)) throw bad();
    if (units.length > REVIEW_MAX_UNITS || units.reduce((n: number, u: string) => n + u.length, 0) > REVIEW_BODY_LIMIT_CHARS) throw new HttpError(413, 'request_too_large', '请求过大');
    if (units.length === 0) return { results: [], version: SUPERVISOR_PROMPT_VERSION };
    try {
      const v = await o.supervisor.review('platform', units as string[], now() + toolMax);
      return { results: v.map((x) => ({ injection: x.injection, identifiers: x.identifiers })), version: SUPERVISOR_PROMPT_VERSION };
    } catch {
      throw new HttpError(503, 'review_failed', '复核暂不可用');
    }
  };

  const presetReview = async (req: IncomingMessage, body: Record<string, unknown>) => {
    verify(req, 'server');
    const { tenantId, text } = body;
    if (Object.keys(body).some((k) => !['tenantId', 'purpose', 'text'].includes(k))) throw bad();
    if (typeof tenantId !== 'string' || !UUID.test(tenantId) || typeof text !== 'string' || text.length === 0 || text.length > 16 * 1024) throw bad();
    const started = now();
    let v: Awaited<ReturnType<typeof reviewPreset>>;
    try {
      v = await reviewPreset(o.supervisor, text, now);
    } catch {
      throw new HttpError(503, 'review_failed', '复核暂不可用');
    }
    // Counts, duration and prompt version only (never the text); an audit failure refuses.
    try {
      await o.audit.record({ type: 'review.preset', tenantId, actor: 'system', target: tenantId, after: { verdict: v.verdict, categories: v.categories.length, ms: now() - started, promptVersion: PRESET_PROMPT_VERSION } });
    } catch {
      throw new HttpError(503, 'review_failed', '审计暂不可用');
    }
    return { verdict: v.verdict, categories: v.categories, version: PRESET_PROMPT_VERSION };
  };

  /** Spec 054: the server only (`typ: model-provider`); URL and key come from the tenant's rows, never the request. */
  const providerProbe = async (req: IncomingMessage) => {
    verify(req, 'server', 'model-provider');
    const body = await readBody(req);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad();
    const { tenantId, op, providerId, model, memberId } = body as Record<string, unknown>;
    if (Object.keys(body).some((k) => !['tenantId', 'op', 'providerId', 'model', 'memberId'].includes(k))) throw bad();
    if (typeof tenantId !== 'string' || !UUID.test(tenantId) || o.providers === undefined) throw bad();
    // 2026-11-27: `memberId` names the member the server acts for — required for (and only for) a member's own provider.
    const member = typeof memberId === 'string' && UUID.test(memberId) ? memberId : undefined;
    if (memberId !== undefined && member === undefined) throw bad();
    if (op === 'models' && typeof providerId === 'string' && PROVIDER_ID.test(providerId) && model === undefined && member === undefined) return o.providers.models(tenantId, providerId);
    if (op === 'member-models' && typeof providerId === 'string' && MEMBER_PROVIDER_ID.test(providerId) && model === undefined && member !== undefined) return o.providers.memberModels(tenantId, providerId, member);
    if (op === 'backend-models' && typeof model === 'string' && MODEL.test(model) && !model.startsWith('mp-') && providerId === undefined && member === undefined) return o.providers.backendModels(tenantId, model);
    if (op === 'test' && typeof model === 'string' && MODEL.test(model) && providerId === undefined && (model.startsWith('mp-') ? member !== undefined : member === undefined)) return o.providers.test(tenantId, model, member);
    throw bad();
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
      if (path === '/internal/providers') {
        if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', '方法不允许');
        return send(res, 200, await providerProbe(req));
      }
      if (path !== '/internal/review') throw new HttpError(404, 'not_found', '接口不存在');
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', '方法不允许');
      // Security review L5: a valid peer token before the body is read (the purpose then decides which peer).
      eitherPeer(req);
      const body = await readBody(req);
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad();
      const b = body as Record<string, unknown>;
      return send(res, 200, b.purpose === 'preset' ? await presetReview(req, b) : b.purpose === 'metadata' ? await metadataReview(req, b) : b.purpose === undefined ? await toolReview(req, b) : (() => { throw bad(); })());
    })().catch((error: unknown) => {
      if (error instanceof HttpError) return send(res, error.status, { error: { code: error.code, message: error.message } });
      o.log({ level: 'alert', event: 'review.internal-error', error: error instanceof Error ? error.name : 'unknown' });
      send(res, 500, { error: { code: 'internal_error', message: '内部错误' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(o.port, o.host, resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://${o.host}:${port}`, port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}
