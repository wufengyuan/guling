// Shared request context and server types (kept separate from app.ts to avoid import cycles).
import type { FastifyRequest } from 'fastify';
import type { ServiceTokenSigner } from '@guling/crypto';
import type { PgPersonalStore } from '@guling/db';
import { type CryptoInfoSource,
  DomainError,
  type ArchiveConsoleService,
  type ForensicService,
  type ApprovalService,
  type AuthService,
  type BreakGlassService,
  type InProcessTodoHub,
  type SpaceGrantService,
  type ConsoleService,
  type AuditSink,
  type CredentialService,
  type InstructionService,
  type OidcLoginService,
  type Principal,
  type RateLimiter,
  type RuntimePool,
  type PluginService, type PresetService, SessionService,
  type TenancyService,
  type WebSession,
  type WebSessionService,
} from '@guling/core';

export const SESSION_COOKIE = 'guling_session';
/** Encrypted OIDC state cookie (spec 016 AC1); `__Secure-` prefixed when cookies are secure. */
export const oidcStateCookie = (secure: boolean) => (secure ? '__Secure-guling_oidc' : 'guling_oidc');
/** Header carrying the opaque session credential on the `guling` tool mount (ADR-0010). */
export const CREDENTIAL_HEADER = 'x-guling-session';

/** Spec 023: the server's view of the data plane's reveal endpoint (handle-reveal.ts implements it). */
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

export interface ServerDeps {
  /** Password login, logout and their audit (spec 016 AC5). */
  auth: AuthService;
  /** Single sign-on (spec 016); without configured providers every SSO request is refused. */
  oidc: OidcLoginService;
  loginLimiter: RateLimiter;
  /** Separate, larger bucket for SSO start and callback (one hospital egress address, many staff; AC1). */
  ssoLimiter: RateLimiter;
  webSessions: WebSessionService;
  tenancy: TenancyService;
  sessions: SessionService;
  /** Agent factory presets (spec 036). */
  presets: PresetService;
  /** Connector plugins (spec 038). */
  plugins: PluginService;
  /** Spec 041: plugin market operations; absent → every market route answers 503 `market-unavailable`. */
  market?: import('./market-api.ts').MarketApi;
  /** Spec 043: authoring (absent → every authoring route answers 503 `authoring-unavailable`). */
  authoring?: import('./authoring-api.ts').AuthoringApi;
  /** Spec 044: data plugins (allowlist, sources, bindings, confirmation, roles, orchestration, evidence). */
  dataPlugins?: import('@guling/core').dataPlugins.DataPluginService;
  /** Spec 051: DSH plugin apps (absent → no apps; module and fetch answer 503 `plugin-app-unavailable`). */
  pluginApps?: import('@guling/core').PluginAppService;
  /** Spec 045: the console's tenant-wide install list (absent → 503 `market-unavailable`). */
  installsAdmin?: import('@guling/core').InstallsAdmin;
  approvals: ApprovalService;
  /** Spec 024: executors (absent → createExecutor answers 503 `executor-unavailable`). */
  executors?: import('@guling/core').ExecutorService;
  /** Spec 023: the data plane's reveal endpoint (absent → both reveal routes answer 503). */
  reveal?: RevealClient;
  /** Spec 040 AC10: overdue kernel permission rows are expired at startup and every minute (security re-review N2). */
  kernelPermissions?: { sweepOverdue(limit?: number): Promise<number> };
  console: ConsoleService;
  /** Spec 057: tenant name and workbench navigation style (absent → `/api/me` omits `tenant`; the PUT answers 503). */
  tenantShell?: import('@guling/core').TenantShellService;
  /** Spec 054: tenant model providers (设置 › 模型); absent → every provider route answers 503. */
  modelProviders?: import('@guling/core').ModelProviderService;
  /** Spec 055: 设置 › 内置插件 / Agent 预设. */
  agentSettings?: import('@guling/core').AgentSettingsService;
  /** Spec 056 package A: the console's governance overview (absent → every governance route answers 503). */
  governance?: import('@guling/core').ConsoleGovernanceService;
  /** Spec 056 package B: the knowledge base (absent → every knowledge route answers 503 `knowledge-unavailable`). */
  knowledge?: import('@guling/core').knowledge.KnowledgeService;
  /** Spec 056 package C: memory items (absent → every memory route answers 503 `memory-unavailable`). */
  memory?: import('@guling/core').MemoryService;
  /** Spec 056 package D: evaluation sets and runs, message feedback, the artifact center (absent → 503). */
  evaluation?: import('@guling/core').EvaluationService;
  feedback?: import('@guling/core').FeedbackService;
  artifacts?: import('@guling/core').ArtifactService;
  /** Spec 057 P0-3: space activities and group chat (absent → 503 `activities-unavailable`). */
  activities?: import('@guling/core').ActivityService;
  credentials: CredentialService;
  instructions: InstructionService;
  audit: AuditSink;
  runtime: {
    pool: RuntimePool;
    /** Drains instances whose route key no active space of the tenant maps to (spec 003 AC8). */
    reconcileTenantRoutes(tenantId: string): Promise<void>;
    /** Kernel versions offered for spaces: support matrix ∩ configured runtime hosts (spec 007 AC6). */
    kernels(): { production: string; versions: string[] };
    /** Spec 041: background work of the market (formats check, intake, lapsed decisions, revocation sweep). */
    market?: {
      checkFormats(): Promise<void>;
      intake(): Promise<number>;
      lapse(): Promise<number>;
      sweep(): Promise<void>;
      sweepIntervalMs: number;
    };
    /** Spec 044: data plugin orchestration loops (main.ts schedules them). */
    data?: { reconcile(): Promise<void>; pending(): boolean; refresh(): Promise<void>; unmatched(): Promise<number>; refreshMinutes: number; enabled: boolean };
    /** Spec 039: the personal side (absent without personal hosts). */
    personal?: {
      store: Pick<PgPersonalStore, 'list' | 'settings' | 'setSettings' | 'runningCount'> & Partial<Pick<PgPersonalStore, 'grantPlatformReviewTrial' | 'revokePlatformReviewTrial' | 'clearWorkspaceReviewTaint'>>;
      defaults: { tenantMax: number };
      /** Server start: every tenant's turn markers belong to processes that no longer exist (design 9). */
      clearTurnMarkers(): Promise<number>;
      /** Every 60 s: idle stops, pending compositions, and retention cleanup of instance data (design 2, 9). */
      maintain(): Promise<void>;
      /** Spec 040: the newest preparation record, whether a pending composition would rebuild, the space's executable-plugin members. */
      lastPreparation?(tenantId: string, instanceId: string): Promise<{ at: Date; outcome: string; failureCode: string | null; durationMs: number | null; rebuilt: boolean; rebuildReason: string | null; quarantineDir: string | null } | undefined>;
      pendingRebuild?(tenantId: string, instanceId: string): Promise<boolean>;
      executablePluginMembers?(tenantId: string, spaceId: string): Promise<number | undefined>;
      skillCacheMs?: number;
      skillContentMaxBytes?: number;
    };
  };
  /** Verifies the data plane's internal service tokens (spec 010, ADR-0018). */
  internalVerifier: ServiceTokenSigner;
  /** Temporary grants, break-glass access and to-do signals (spec 017). */
  access: {
    grants: SpaceGrantService;
    breakGlass: BreakGlassService;
    todo: InProcessTodoHub;
    /** Stored space configuration (members cannot read it through the console; getMe exposes a few keys). */
    spaceConfig(tenantId: string, spaceId: string): Promise<Record<string, unknown> | undefined>;
  };
  /** The deployment's crypto suite for GET /api/admin/crypto (spec 021 AC13). */
  crypto: CryptoInfoSource;
  /** Signed checkpoints, archive status, retention and forensic packages (spec 018). */
  archive: {
    console: ArchiveConsoleService;
    forensic: ForensicService;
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
