// Shared request context and server types (kept separate from app.ts to avoid import cycles).
import type { FastifyRequest } from 'fastify';
import { DomainError, type IdentityProvider, type Principal, type RateLimiter, type TenancyService, type WebSession, type WebSessionService } from '@guling/core';

export const SESSION_COOKIE = 'guling_session';

export interface ServerDeps {
  identity: IdentityProvider;
  loginLimiter: RateLimiter;
  sessions: WebSessionService;
  tenancy: TenancyService;
}

export interface ServerOptions {
  cookieSecure: boolean;
  /** Log destination (tests capture it). */
  logStream?: NodeJS.WritableStream;
  logLevel?: string;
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
