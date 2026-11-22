// Spec 023 AC7 / AC10 (design "server"): the server forwards a session owner's reveal request to the data plane with a
// one-time internal token bound to the request and passes the answer through. Nothing here caches, stores or logs the
// request or response body; the status set is closed (anything else is 503); errors carry fixed texts only.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, handleListDigest } from '@guling/core';
import type { HashFn, ServiceTokenSigner } from '@guling/crypto';
import { requireCtx, type ServerDeps } from './context.ts';
import type { Handler } from './openapi-routes.ts';

const PASSED = new Set([200, 400, 403, 404, 409, 429, 503]);
const FIXED: Record<number, { code: string; message: string }> = {
  400: { code: 'invalid', message: '请求参数无效' },
  403: { code: 'reveal-forbidden', message: '当前不能显示真实标识' },
  404: { code: 'not-found', message: '会话或待办不存在' },
  409: { code: 'approval-not-pending', message: '该待办已不是待处理状态' },
  429: { code: 'reveal-rate-limited', message: '显示过于频繁，请稍后再试' },
  503: { code: 'unavailable', message: '服务暂不可用' },
};
const KNOWN_CODES = new Set(['invalid', 'not-found', 'reveal-purpose', 'reveal-forbidden', 'approval-not-pending', 'reveal-rate-limited', 'unavailable']);

export interface RevealAnswer {
  status: number;
  /** 200: the data plane's result as is; otherwise `{ code, message }` with fixed texts. */
  body: unknown;
  retryAfter?: string;
}

export interface RevealClient {
  session(tenantId: string, memberId: string, sessionId: string, handles: string[]): Promise<RevealAnswer>;
  approval(tenantId: string, memberId: string, approvalId: string): Promise<RevealAnswer>;
}

/** Same signer and data-plane address as the write executor; 5-second timeout. */
export class DataPlaneRevealClient implements RevealClient {
  private readonly baseUrl: string;
  private readonly signer: ServiceTokenSigner;
  private readonly hash: HashFn;
  private readonly timeoutMs: number;
  constructor(baseUrl: string, signer: ServiceTokenSigner, hash: HashFn, timeoutMs = 5_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signer = signer;
    this.hash = hash;
    this.timeoutMs = timeoutMs;
  }
  session(tenantId: string, memberId: string, sessionId: string, handles: string[]): Promise<RevealAnswer> {
    return this.post({ tenantId, memberId, sessionId, hs: handleListDigest(this.hash, handles) }, { tenantId, memberId, sessionId, handles });
  }
  approval(tenantId: string, memberId: string, approvalId: string): Promise<RevealAnswer> {
    return this.post({ tenantId, memberId, approvalId }, { tenantId, memberId, approvalId });
  }
  private async post(claims: Record<string, unknown>, body: Record<string, unknown>): Promise<RevealAnswer> {
    const token = this.signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', act: 'handle-reveal', jti: crypto.randomUUID(), ...claims }, 60);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/internal/v1/handles/reveal`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      return { status: 503, body: FIXED[503] };
    }
    if (!PASSED.has(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      return { status: 503, body: FIXED[503] };
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      return { status: 503, body: FIXED[503] };
    }
    if (res.status === 200) return { status: 200, body: parsed };
    // Error bodies: only a known code passes; the message is the server's own fixed text (nothing from the body).
    const code = (parsed as { code?: unknown } | null)?.code;
    const fixed = FIXED[res.status]!;
    const out = { status: res.status, body: typeof code === 'string' && KNOWN_CODES.has(code) ? { code, message: code === 'reveal-purpose' ? '该用途不显示真实标识' : fixed.message } : fixed };
    const retry = res.headers.get('retry-after');
    return res.status === 429 && retry !== null && /^\d{1,5}$/.test(retry) ? { ...out, retryAfter: retry } : out;
  }
}

function answer(reply: FastifyReply, req: FastifyRequest, a: RevealAnswer): FastifyReply {
  reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
  if (a.retryAfter !== undefined) reply.header('retry-after', a.retryAfter);
  const body = a.status === 200 ? a.body : { ...(a.body as object), traceId: String(req.id) };
  return reply.status(a.status).send(body);
}

export function revealHandlers(deps: ServerDeps): Record<string, Handler> {
  const unavailable: RevealAnswer = { status: 503, body: FIXED[503] };
  return {
    revealSessionHandles: async (req, reply) => {
      reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
      const p = requireCtx(req).principal;
      const sessionId = (req.params as { sessionId: string }).sessionId;
      // Ownership pre-check (earlier errors only; the data plane decides).
      try {
        await deps.sessions.get(p, sessionId);
      } catch (error) {
        if (error instanceof DomainError && error.status === 404) return answer(reply, req, { status: 404, body: FIXED[404] });
      }
      const handles = (req.body as { handles: string[] }).handles;
      if (deps.reveal === undefined) return answer(reply, req, unavailable);
      return answer(reply, req, await deps.reveal.session(p.tenantId, p.memberId, sessionId, handles));
    },
    revealApprovalHandles: async (req, reply) => {
      reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
      const p = requireCtx(req).principal;
      if (deps.reveal === undefined) return answer(reply, req, unavailable);
      return answer(reply, req, await deps.reveal.approval(p.tenantId, p.memberId, (req.params as { approvalId: string }).approvalId));
    },
  };
}
