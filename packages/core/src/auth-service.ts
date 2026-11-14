// Login, logout and their audit (spec 016 AC5, AC10; ADR-0021). Password login and SSO share session issuance
// and audit conventions: `auth.login` (method), `auth.login-failed` (tenant from the tenant code; actor system),
// `auth.logout`.
import { auditOrAlert, directTransactor, type AuditEvent, type AuditSink, type Transactor } from './audit.ts';
import { DomainError } from './errors.ts';
import type { IdentityProvider } from './identity.ts';
import { isPrivileged } from './authz.ts';
import type { Status, TenancyRepo } from './tenancy.ts';
import type { WebSession, WebSessionService } from './web-sessions.ts';

export type LoginMethod = 'password' | 'oidc';

/** Fixed reason codes of `auth.login-failed` (never the attempted login, password, token or IdP message). */
export type LoginFailureReason =
  | 'invalid-credentials'
  | 'locked'
  | 'password-disabled'
  | 'idp-error'
  | 'iss'
  | 'exchange'
  | 'id-token'
  | 'claim'
  | 'not-provisioned'
  | 'subject-mismatch'
  | 'disabled'
  | 'privileged';

/** Platform-level tenant lookup by code (the `tenants` table has no RLS). */
export interface TenantDirectory {
  byCode(code: string): Promise<{ id: string; status: Status } | undefined>;
}

export interface LoginOutcome {
  tenantId: string;
  memberId: string;
  token: string;
  expiresAt: Date;
}

export function loginEvent(tenantId: string, memberId: string, method: LoginMethod): AuditEvent {
  return { type: 'auth.login', tenantId, actor: memberId, target: memberId, after: { method } };
}

export function loginFailedEvent(tenantId: string, method: LoginMethod, reason: LoginFailureReason, memberId?: string): AuditEvent {
  return { type: 'auth.login-failed', tenantId, actor: 'system', target: tenantId, after: { method, reason, ...(memberId === undefined ? {} : { memberId }) } };
}

const INVALID = '租户、账号或密码不正确';
const UNAVAILABLE = '登录暂不可用，请稍后再试';

export interface AuthServiceDeps {
  identity: IdentityProvider;
  sessions: WebSessionService;
  tenants: TenantDirectory;
  members: Pick<TenancyRepo, 'getMember'>;
  audit: AuditSink;
  tx?: Transactor;
  log?: (e: Record<string, unknown>) => void;
  /** Tenant codes whose non-privileged members may not log in with a password (`passwordLogin: false`, AC10). */
  passwordLoginDisabled?: ReadonlySet<string>;
}

export class AuthService {
  private readonly deps: AuthServiceDeps;
  private readonly tx: Transactor;
  private readonly log: (e: Record<string, unknown>) => void;

  constructor(deps: AuthServiceDeps) {
    this.deps = deps;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
  }

  /**
   * Call only after the rate limiter let the request through. Every outcome inside an existing tenant writes exactly
   * one audit row, whether or not the account exists; an audit failure is 503 for both (AC5). Failure counts and
   * lockout were committed by the identity provider beforehand and are not rolled back.
   */
  async passwordLogin(tenantCode: string, login: string, password: string): Promise<LoginOutcome> {
    const result = await this.deps.identity.authenticate(tenantCode, login, password);
    if (!result.ok && result.reason === 'busy') throw new DomainError('rate-limited', '系统繁忙，请稍后再试');
    const tenant = await this.deps.tenants.byCode(tenantCode).catch(() => {
      throw new DomainError('unavailable', UNAVAILABLE);
    });
    // Unknown (or disabled) tenant: nothing to audit into.
    if (tenant === undefined || tenant.status !== 'active') throw new DomainError('unauthenticated', INVALID);
    let failure: { reason: LoginFailureReason; memberId?: string } | undefined;
    if (!result.ok) failure = { reason: result.reason === 'locked' ? 'locked' : 'invalid-credentials', ...(result.memberId === undefined ? {} : { memberId: result.memberId }) };
    else if (this.deps.passwordLoginDisabled?.has(tenantCode)) {
      const member = await this.deps.members.getMember(tenant.id, result.memberId).catch(() => undefined);
      // Unknown privilege counts as not privileged: the password stays refused (fail closed).
      if (member === undefined || !isPrivileged(member)) failure = { reason: 'password-disabled', memberId: result.memberId };
    }
    if (failure !== undefined) {
      try {
        await this.tx.inTenant(tenant.id, async () => this.deps.audit.record(loginFailedEvent(tenant.id, 'password', failure.reason, failure.memberId)));
      } catch {
        throw new DomainError('unavailable', UNAVAILABLE);
      }
      throw new DomainError('unauthenticated', INVALID);
    }
    if (!result.ok) throw new DomainError('unauthenticated', INVALID); // unreachable; narrows the type
    try {
      return await this.tx.inTenant(tenant.id, async () => {
        const { token, expiresAt } = await this.deps.sessions.issue(tenant.id, result.memberId);
        await this.deps.audit.record(loginEvent(tenant.id, result.memberId, 'password'));
        return { tenantId: tenant.id, memberId: result.memberId, token, expiresAt };
      });
    } catch {
      // Session and audit row rolled back together: no session without its audit.
      throw new DomainError('unavailable', UNAVAILABLE);
    }
  }

  /** Always takes effect (ADR-0016 exception, ADR-0021): an audit failure only raises an alert. */
  async logout(session: WebSession): Promise<void> {
    await this.deps.sessions.revoke(session);
    await auditOrAlert(this.deps.audit, { type: 'auth.logout', tenantId: session.tenantId, actor: session.memberId, target: session.memberId }, this.log);
  }
}
