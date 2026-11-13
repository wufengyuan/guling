// Shared request context and server types (kept separate from app.ts to avoid import cycles).
import type { FastifyRequest } from 'fastify';
import { DomainError, type ApprovalService, type ConsoleService, type AuditSink, type CredentialService, type IdentityProvider, type InstructionService, type Principal, type RateLimiter, type RuntimePool, type SessionService, type TenancyService, type WebSession, type WebSessionService } from '@guling/core';

export const SESSION_COOKIE = 'guling_session';
/** Header carrying the opaque session credential on the `guling` tool mount (ADR-0010). */
export const CREDENTIAL_HEADER = 'x-guling-session';

export interface ServerDeps {
  identity: IdentityProvider;
  loginLimiter: RateLimiter;
  webSessions: WebSessionService;
  tenancy: TenancyService;
  sessions: SessionService;
  approvals: ApprovalService;
  console: ConsoleService;
  /** Verifies session credentials presented to the server-hosted `guling` tool service (spec 004). */
  credentials: CredentialService;
  instructions: InstructionService;
  audit: AuditSink;
  runtime: {
    pool: RuntimePool;
    /** Drains instances whose route key no active space of the tenant maps to (spec 003 AC8). */
    reconcileTenantRoutes(tenantId: string): Promise<void>;
    /** Kernel versions offered for spaces: support matrix ∩ configured runtime hosts (spec 007 AC6). */
    kernels(): { production: string; versions: string[] };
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
  /** Serve the temporary `guling` tool service on /mcp (HITL_URL configured, spec 004). */
  hitl?: boolean;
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
