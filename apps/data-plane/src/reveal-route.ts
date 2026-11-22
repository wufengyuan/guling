// `POST /internal/v1/handles/reveal` (spec 023 AC7, design "data-plane"): the server forwards a session owner's reveal
// request with a one-time internal token bound to the request (act, tenant, member, session or approval, `hs`). Order:
// signature → act → jti → token-tenant pre-check (no database, no audit) → body (≤ 2 KiB) → claim binding → service.
// Every response carries `cache-control: no-store`; error messages never contain a handle or a value; nothing is logged
// beyond path, ids, counts and codes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleListDigest, RevealError, type RevealErrorCode, type RevealResult, type RevealService } from '@guling/core';
import type { HashFn, ServiceTokenSigner, VerifiedClaims } from '@guling/crypto';

export const REVEAL_PATH = '/internal/v1/handles/reveal';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HANDLE = /^h_[a-z2-7]{20}$/;
const MAX_BODY = 2 * 1024;
const MAX_TOKEN_SECONDS = 60;

export interface RevealRouteDeps {
  service: Pick<RevealService, 'inSession' | 'forApproval'>;
  limiter: { precheck(tenantId: string): { ok: true } | { ok: false; retryAfter: number } };
  verifier: ServiceTokenSigner;
  hash: HashFn;
  /** False until the budget mirrors are rebuilt at start (the route answers 503, the tool bus is unaffected). */
  ready: () => boolean;
  log: (e: Record<string, unknown>) => void;
}

const STATUS: Record<RevealErrorCode, number> = { invalid: 400, 'not-found': 404, 'reveal-purpose': 403, 'reveal-forbidden': 403, 'approval-not-pending': 409, 'rate-limited': 429, unavailable: 503 };
const MESSAGE: Record<RevealErrorCode, string> = {
  invalid: '请求参数无效',
  'not-found': '会话或待办不存在',
  'reveal-purpose': '该用途不显示真实标识',
  'reveal-forbidden': '当前不能显示真实标识',
  'approval-not-pending': '该待办已不是待处理状态',
  'rate-limited': '显示过于频繁，请稍后再试',
  unavailable: '服务暂不可用',
};
const PUBLIC_CODE: Record<RevealErrorCode, string> = { invalid: 'invalid', 'not-found': 'not-found', 'reveal-purpose': 'reveal-purpose', 'reveal-forbidden': 'reveal-forbidden', 'approval-not-pending': 'approval-not-pending', 'rate-limited': 'reveal-rate-limited', unavailable: 'unavailable' };

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', ...headers }).end(JSON.stringify(body));
}

const sendError = (res: ServerResponse, code: RevealErrorCode, retryAfter?: number) =>
  send(res, STATUS[code], { code: PUBLIC_CODE[code], message: MESSAGE[code] }, retryAfter === undefined ? {} : { 'retry-after': String(Math.max(1, Math.ceil(retryAfter))) });

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

type Body = { tenantId: string; memberId: string; sessionId: string; handles: string[] } | { tenantId: string; memberId: string; approvalId: string };

/** The `oneOf` of data-plane-internal.yaml (both branches `additionalProperties: false`). */
function parseBody(b: unknown): Body | undefined {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return undefined;
  const o = b as Record<string, unknown>;
  const keys = Object.keys(o).toSorted().join(',');
  if (typeof o.tenantId !== 'string' || !UUID.test(o.tenantId) || typeof o.memberId !== 'string' || !UUID.test(o.memberId)) return undefined;
  if (keys === 'handles,memberId,sessionId,tenantId') {
    const h = o.handles;
    if (typeof o.sessionId !== 'string' || !UUID.test(o.sessionId) || !Array.isArray(h) || h.length < 1 || h.length > 20 || new Set(h).size !== h.length || !h.every((x) => typeof x === 'string' && HANDLE.test(x))) return undefined;
    return { tenantId: o.tenantId, memberId: o.memberId, sessionId: o.sessionId, handles: h as string[] };
  }
  if (keys === 'approvalId,memberId,tenantId') {
    if (typeof o.approvalId !== 'string' || !UUID.test(o.approvalId)) return undefined;
    return { tenantId: o.tenantId, memberId: o.memberId, approvalId: o.approvalId };
  }
  return undefined;
}

export async function handleReveal(req: IncomingMessage, res: ServerResponse, deps: RevealRouteDeps, ids: { use(jti: unknown): boolean }): Promise<void> {
  const header = req.headers.authorization;
  let claims: VerifiedClaims;
  try {
    claims = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
    // Security review L5: a reveal token lives at most 60 seconds (the one-time jti window, 120 s, covers that plus skew).
    if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp - claims.iat > MAX_TOKEN_SECONDS) throw new Error('lifetime');
    if (claims.act !== 'handle-reveal' || typeof claims.tenantId !== 'string' || !UUID.test(claims.tenantId) || typeof claims.memberId !== 'string' || !UUID.test(claims.memberId)) throw new Error('claims');
    if (!ids.use(claims.jti)) throw new Error('replayed');
  } catch {
    deps.log({ level: 'alert', event: 'internal.token-rejected', path: REVEAL_PATH });
    return send(res, 401, { code: 'unauthorized', message: '未认证' });
  }
  const tenantId = claims.tenantId as string;
  // Security re-review (low): before the body, the database and any audit.
  const pre = deps.limiter.precheck(tenantId);
  if (!pre.ok) {
    deps.log({ level: 'alert', event: 'handle.reveal-precheck-limited', tenantId });
    return sendError(res, 'rate-limited', pre.retryAfter);
  }
  let body: Body | undefined;
  try {
    body = parseBody(await readBody(req));
  } catch {
    body = undefined;
  }
  if (body === undefined) return sendError(res, 'invalid');
  // Claims bound to the body item by item; the session path also binds the handle list (`hs`), the to-do path has none.
  const bound = claims.tenantId === body.tenantId && claims.memberId === body.memberId && ('sessionId' in body
    ? claims.sessionId === body.sessionId && claims.approvalId === undefined && typeof claims.hs === 'string' && claims.hs === handleListDigest(deps.hash, body.handles)
    : claims.approvalId === body.approvalId && claims.sessionId === undefined && claims.hs === undefined);
  if (!bound) {
    deps.log({ level: 'alert', event: 'internal.token-rejected', path: REVEAL_PATH, reason: 'binding' });
    return send(res, 401, { code: 'unauthorized', message: '未认证' });
  }
  if (!deps.ready()) return sendError(res, 'unavailable');
  let result: RevealResult;
  try {
    result = 'sessionId' in body
      ? await deps.service.inSession({ tenantId: body.tenantId, memberId: body.memberId, sessionId: body.sessionId, handles: body.handles })
      : await deps.service.forApproval({ tenantId: body.tenantId, memberId: body.memberId, approvalId: body.approvalId });
  } catch (error) {
    const code: RevealErrorCode = error instanceof RevealError ? error.code : 'unavailable';
    deps.log({ event: 'handle.reveal-refused', tenantId, memberId: body.memberId, path: 'sessionId' in body ? 'session' : 'todo', code });
    return sendError(res, code, error instanceof RevealError ? error.retryAfter : undefined);
  }
  deps.log({ event: 'handle.reveal', tenantId, memberId: body.memberId, path: 'sessionId' in body ? 'session' : 'todo', revealed: result.results.filter((r) => r.status === 'revealed').length, withheld: result.results.filter((r) => r.status === 'withheld').length });
  return send(res, 200, result);
}
