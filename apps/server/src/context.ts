// Shared request context and server types (kept separate from app.ts to avoid import cycles).
import type { FastifyRequest } from 'fastify';
import { DomainError, type AuditSink, type IdentityProvider, type InstructionService, type Principal, type RateLimiter, type RuntimePool, type SessionService, type TenancyService, type WebSession, type WebSessionService } from '@guling/core';

export const SESSION_COOKIE = 'guling_session';

export interface ServerDeps {
  identity: IdentityProvider;
  loginLimiter: RateLimiter;
  webSessions: WebSessionService;
  tenancy: TenancyService;
  sessions: SessionService;
  instructions: InstructionService;
  audit: AuditSink;
  runtime: {
    pool: RuntimePool;
    /** Drains instances whose route key no active space of the tenant maps to (spec 003 AC8). */
    reconcileTenantRoutes(tenantId: string): Promise<void>;
  };
}

export interface ServerOptions {
  cookieSecure: boolean;
  /**
   * Proxies whose X-Forwarded-For is trusted (CIDRs of the edge). Never `true`: anyone who can reach the server
   * could otherwise choose their own client IP and bypass the login rate limit.
   */
  trustedProxies?: string[];
  /** Log destination (tests capture it). */
  logStream?: NodeJS.WritableStream;
  logLevel?: string;
  /** SSE heartbeat and permission re-check interval (default 15 s; tests shorten it). */
  sseHeartbeatMs?: number;
}

export interface RequestContext {
  session: WebSession;
  principal: Principal;
}

declare module 'fastify' {
  interface FastifyRequest {
    ctx?: RequestContext;
  }
}

export function requireCtx(request: FastifyRequest): RequestContext {
  if (request.ctx === undefined) throw new DomainError('unauthenticated', '请先登录');
  return request.ctx;
}
