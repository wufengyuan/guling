// Single sign-on through OpenID Connect (spec 016, ADR-0021): the server is a confidential client (authorization
// code + PKCE). This module holds the protocol state cookie, member mapping and binding, and the login audit; the
// protocol itself (discovery, token exchange, ID token validation) sits behind the `OidcClient` port.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { aead2Open, aead2Seal, hkdfSm3, INTL, SM, type CryptoSuite } from '@guling/crypto';
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { isPrivileged } from './authz.ts';
import { loginEvent, loginFailedEvent, type LoginFailureReason, type LoginOutcome, type TenantDirectory } from './auth-service.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { DomainError } from './errors.ts';
import type { Status } from './tenancy.ts';
import type { WebSessionService } from './web-sessions.ts';

/** Fixed failure codes of the port: never the IdP's message, description or `cause`. */
export type OidcFailureReason = 'idp-error' | 'iss' | 'exchange' | 'id-token' | 'claim';

export class OidcFailure extends Error {
  readonly reason: OidcFailureReason;
  constructor(reason: OidcFailureReason) {
    super(`oidc login failed: ${reason}`);
    this.name = 'OidcFailure';
    this.reason = reason;
  }
}

/** Only these leave the adapter: no tokens, no other claims. */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  /** Value of the configured login claim (`preferred_username`, or `email` when `email_verified` is true). */
  login: string;
}

export interface OidcClient {
  /** Authorization endpoint URL with `response_type=code`, `response_mode=query`, `scope=openid`, PKCE S256. */
  authorizationUrl(input: { state: string; nonce: string; codeChallenge: string }): Promise<URL>;
  /**
   * Validates the authorization response (RFC 9207 `iss`, `state`), exchanges the code and validates the ID token
   * (RS256, `iss`, `aud`, `exp`, `nonce`). Throws `OidcFailure` on any failure.
   */
  exchange(callbackUrl: URL, checks: { state: string; nonce: string; codeVerifier: string; expectedIssuer: string }): Promise<OidcIdentity>;
}

export interface OidcProvider {
  tenantCode: string;
  issuer: string;
  /** `<public origin>/api/auth/oidc/<tenantCode>/callback` (validated at startup). */
  redirectUri: string;
  client: OidcClient;
}

export interface SsoMemberRecord {
  id: string;
  login: string;
  status: Status;
  ssoEnabled: boolean;
  platformAdmin: boolean;
  tenantRoles: string[];
  idpIssuer: string | null;
  idpSubjectHmac: string | null;
  /** Spec 021: the algorithm of `idpSubjectHmac` (absent = sha256, the only one before 0032). */
  idpSubjectAlg?: 'sha256' | 'sm3';
}

/** Tenant-scoped (RLS) storage of SSO members. */
export interface SsoMemberStore {
  /** Candidates whose login equals `foldedLogin` after ASCII lower-casing; the caller re-checks every row. */
  findByFoldedLogin(tenantId: string, foldedLogin: string): Promise<SsoMemberRecord[]>;
  /**
   * `bind_member_idp`: 'bound' when this call wrote the binding, 'not-bound' when no row qualified (already bound,
   * not enabled, disabled, privileged), 'conflict' when the (issuer, subject) is bound to another member.
   */
  bind(tenantId: string, memberId: string, issuer: string, subjectHmac: string, alg?: 'sha256' | 'sm3'): Promise<'bound' | 'not-bound' | 'conflict'>;
  /** Spec 021 (sm only): `rebind_member_idp_alg` — a sha256 binding equal to `oldHmac` becomes the sm3 `newHmac`. */
  rebindAlg(tenantId: string, memberId: string, oldHmac: string, newHmac: string): Promise<boolean>;
  /**
   * Re-reads the member with a share lock (`for share`) inside the login transaction, right before the session is
   * issued: a concurrent SSO switch-off or promotion either waits for this login (and then revokes its session) or
   * commits first (and this login sees it).
   */
  lockForLogin(tenantId: string, memberId: string): Promise<SsoMemberRecord | undefined>;
}

export interface OidcKeys {
  /** AES-256-GCM key of the state cookie (`OIDC_STATE_KEY_FILE`; rotating it only affects logins in flight). */
  stateKey: Uint8Array;
  /** HMAC-SHA256 key of bound subjects (`OIDC_SUBJECT_KEY_FILE`; rotating it requires every SSO member to re-bind). */
  subjectKey: Uint8Array;
}

export const OIDC_STATE_TTL_SECONDS = 600;
const STATE_VERSION = 1;
const STATE_AAD = Buffer.from('guling-oidc-state-v1', 'utf8');
const STATE_PREFIX = 'v1.';
/** Same as the members.login check constraint (migration 0001): ASCII only. */
const MEMBER_LOGIN = /^[A-Za-z0-9._@-]{2,64}$/;
const TENANT_CODE = /^[a-z0-9][a-z0-9-]{1,62}$/;

export const callbackPath = (tenantCode: string) => `/api/auth/oidc/${tenantCode}/callback`;

/** ASCII-only case folding: one place, independent of database collations and locale rules. */
export const foldAscii = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Already NFC and in the member login format (ASCII); undefined = the claim cannot name a member. */
export function normalizeLoginClaim(raw: string): string | undefined {
  // The claim must already be in NFC and ASCII: normalising first would widen matching (e.g. U+212A KELVIN SIGN
  // becomes "K" under NFC), so a non-normalised claim is refused rather than mapped.
  if (raw !== raw.normalize('NFC') || !MEMBER_LOGIN.test(raw)) return undefined;
  return foldAscii(raw);
}

/** HMAC-SHA256 (intl, `sha256`) or HMAC-SM3 (sm, `sm3`) of `issuer \n subject`, hex (spec 021 AC11). */
export function subjectHmac(key: Uint8Array, issuer: string, subject: string, alg: 'sha256' | 'sm3' = 'sha256'): string {
  return (alg === 'sm3' ? SM : INTL).hmac(key, Buffer.from(`${issuer}\n${subject}`, 'utf8')).toString('hex');
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};

interface StatePayload {
  v: number;
  tenantCode: string;
  issuer: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  /** Unix seconds. */
  exp: number;
}

/** v2 (sm, spec 021 AC11): aead2 with HKDF-SM3(stateKey, 0^32, "guling-oidc-state-v2", 32), aad guling-oidc-state-v2. */
const STATE_AAD_V2 = Buffer.from('guling-oidc-state-v2', 'utf8');
const STATE_PREFIX_V2 = 'v2.';
const v2Key = (key: Uint8Array) => hkdfSm3(key, Buffer.alloc(32), 'guling-oidc-state-v2', 32);

/** `v1.` AES-256-GCM (intl) or `v2.` aead2 (sm), by the suite's `stateCookie`. */
export function sealState(key: Uint8Array, payload: StatePayload, suite: Pick<CryptoSuite, 'stateCookie'> = INTL): string {
  if (suite.stateCookie === STATE_PREFIX_V2) {
    const k = v2Key(key);
    try {
      return STATE_PREFIX_V2 + aead2Seal(k, STATE_AAD_V2, Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64url');
    } finally {
      k.fill(0);
    }
  }
  return STATE_PREFIX + INTL.aead.seal(key, STATE_AAD, Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64url');
}

/**
 * Undefined for anything that is not a cookie this key sealed (tampered, other key, truncated, wrong shape) — and for
 * the other suite's prefix: sm accepts only `v2.`, intl only `v1.`.
 */
export function openState(key: Uint8Array, value: string | undefined, suite: Pick<CryptoSuite, 'stateCookie'> = INTL): StatePayload | undefined {
  const prefix = suite.stateCookie === STATE_PREFIX_V2 ? STATE_PREFIX_V2 : STATE_PREFIX;
  if (value === undefined || !value.startsWith(prefix) || value.length > 4096) return undefined;
  const raw = Buffer.from(value.slice(prefix.length), 'base64url');
  if (raw.length < 12 + 16 + 2) return undefined;
  try {
    let text: string;
    if (prefix === STATE_PREFIX_V2) {
      const k = v2Key(key);
      try {
        text = aead2Open(k, STATE_AAD_V2, raw).toString('utf8');
      } finally {
        k.fill(0);
      }
    } else text = INTL.aead.open(key, STATE_AAD, raw).toString('utf8');
    const p = JSON.parse(text) as Partial<StatePayload>;
    const strings = [p.tenantCode, p.issuer, p.state, p.nonce, p.codeVerifier];
    if (p.v !== STATE_VERSION || typeof p.exp !== 'number' || !strings.every((s) => typeof s === 'string' && s.length > 0)) return undefined;
    return p as StatePayload;
  } catch {
    return undefined;
  }
}

export interface OidcLoginDeps {
  providers: ReadonlyMap<string, OidcProvider>;
  keys: OidcKeys | undefined;
  tenants: TenantDirectory;
  members: SsoMemberStore;
  sessions: WebSessionService;
  audit: AuditSink;
  tx?: Transactor;
  log?: (e: Record<string, unknown>) => void;
  clock?: Clock;
  /** Spec 021: state cookie version and subject HMAC algorithm (default intl). */
  suite?: CryptoSuite;
}

type MemberDecision = { ok: true; outcome: LoginOutcome } | { ok: false; reason: LoginFailureReason; memberId?: string };

/** Thrown inside the login transaction so that every refusal rolls back whatever the transaction wrote. */
class LoginRefused extends Error {
  readonly decision: MemberDecision & { ok: false };
  constructor(decision: MemberDecision & { ok: false }) {
    super('oidc login refused');
    this.decision = decision;
  }
}

const refuse = (reason: LoginFailureReason, memberId?: string): never => {
  throw new LoginRefused({ ok: false, reason, ...(memberId === undefined ? {} : { memberId }) });
};

/** Every rejection is the same error: the route turns it into one fixed redirect (no oracle, no echo). */
const rejected = () => new DomainError('unauthenticated', '单位账号登录未成功');

export class OidcLoginService {
  private readonly deps: OidcLoginDeps;
  private readonly tx: Transactor;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly clock: Clock;
  private readonly suite: CryptoSuite;

  constructor(deps: OidcLoginDeps) {
    if (deps.providers.size > 0 && deps.keys === undefined) throw new Error('OIDC providers require the state and subject keys');
    for (const k of deps.keys === undefined ? [] : [deps.keys.stateKey, deps.keys.subjectKey]) if (k.length !== 32) throw new Error('OIDC keys must be 32 bytes');
    this.deps = deps;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
    this.clock = deps.clock ?? systemClock;
    this.suite = deps.suite ?? INTL;
  }

  /** Authorization redirect plus the sealed state cookie (value and path; the route sets the attributes). */
  async start(tenantCode: string): Promise<{ location: URL; cookie: string; cookiePath: string; maxAge: number }> {
    const provider = TENANT_CODE.test(tenantCode) ? this.deps.providers.get(tenantCode) : undefined;
    if (provider === undefined || this.deps.keys === undefined) throw rejected();
    const tenant = await this.deps.tenants.byCode(tenantCode);
    if (tenant === undefined || tenant.status !== 'active') throw rejected();
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    // PKCE S256 is SHA-256 by protocol (RFC 7636; a registered exception under sm).
    const codeChallenge = INTL.hash.digest(Buffer.from(codeVerifier, 'ascii')).toString('base64url');
    const location = await provider.client.authorizationUrl({ state, nonce, codeChallenge }).catch(() => {
      throw rejected(); // discovery failures are logged by the adapter (oidc.discovery-failed)
    });
    const exp = Math.floor(this.clock.now().getTime() / 1000) + OIDC_STATE_TTL_SECONDS;
    const cookie = sealState(this.deps.keys.stateKey, { v: STATE_VERSION, tenantCode, issuer: provider.issuer, state, nonce, codeVerifier, exp }, this.suite);
    return { location, cookie, cookiePath: callbackPath(tenantCode), maxAge: OIDC_STATE_TTL_SECONDS };
  }

  /**
   * Completes the login: state cookie, authorization response, token exchange, member mapping and binding, session
   * and audit. `rawQuery` is the callback's query string exactly as received.
   */
  async finish(tenantCode: string, cookie: string | undefined, rawQuery: string): Promise<LoginOutcome> {
    const keys = this.deps.keys;
    const provider = this.deps.providers.get(tenantCode);
    // 1. State: until it passes, nothing in the request is trusted, not even the tenant (log only, no audit).
    const sealed = keys === undefined ? undefined : openState(keys.stateKey, cookie, this.suite);
    const params = new URLSearchParams(rawQuery);
    const states = params.getAll('state');
    const stateProblem =
      provider === undefined || sealed === undefined
        ? 'cookie'
        : sealed.exp * 1000 <= this.clock.now().getTime()
          ? 'expired'
          : sealed.tenantCode !== tenantCode || sealed.issuer !== provider.issuer
            ? 'tenant'
            : states.length !== 1 || !sameText(states[0]!, sealed.state)
              ? 'state'
              : undefined;
    if (stateProblem !== undefined || sealed === undefined || provider === undefined || keys === undefined) {
      this.log({ event: 'oidc.state-rejected', reason: stateProblem });
      throw rejected();
    }
    const tenant = await this.deps.tenants.byCode(tenantCode);
    if (tenant === undefined) {
      this.log({ event: 'oidc.state-rejected', reason: 'tenant' });
      throw rejected();
    }
    const decision = await this.decide(tenant, provider, keys, sealed, params, rawQuery);
    if (decision.ok) return decision.outcome;
    // 6. Trusted tenant: one `auth.login-failed` row per rejected login (only the reason code and member id).
    try {
      await this.tx.inTenant(tenant.id, async () => this.deps.audit.record(loginFailedEvent(tenant.id, 'oidc', decision.reason, decision.memberId)));
    } catch {
      this.log({ level: 'alert', event: 'oidc.login-failed-audit', tenantId: tenant.id, reason: decision.reason });
    }
    this.log({ event: 'oidc.login-rejected', tenantId: tenant.id, reason: decision.reason });
    throw rejected();
  }

  private async decide(
    tenant: { id: string; status: Status },
    provider: OidcProvider,
    keys: OidcKeys,
    sealed: StatePayload,
    params: URLSearchParams,
    rawQuery: string,
  ): Promise<MemberDecision> {
    if (tenant.status !== 'active') return { ok: false, reason: 'disabled' };
    // 2. A repeated key or an IdP error ends here (the IdP's description is never read).
    const keysSeen = [...params.keys()];
    if (new Set(keysSeen).size !== keysSeen.length || params.has('error')) return { ok: false, reason: 'idp-error' };
    // 3. Token exchange and ID token validation in the adapter. The callback URL is the configured one, never derived
    //    from request headers.
    let identity: OidcIdentity;
    try {
      identity = await provider.client.exchange(new URL(`${provider.redirectUri}?${rawQuery}`), { state: sealed.state, nonce: sealed.nonce, codeVerifier: sealed.codeVerifier, expectedIssuer: provider.issuer });
    } catch (error) {
      return { ok: false, reason: error instanceof OidcFailure ? error.reason : 'exchange' };
    }
    if (identity.issuer !== provider.issuer || identity.subject.length === 0) return { ok: false, reason: 'id-token' };
    // 4. Login claim: already NFC, member login format (ASCII), ASCII case folding.
    const folded = normalizeLoginClaim(identity.login);
    if (folded === undefined) return { ok: false, reason: 'claim' };
    const alg = this.suite.algorithms.hash;
    const hmac = subjectHmac(keys.subjectKey, identity.issuer, identity.subject, alg);
    // 5. Mapping, binding, session and `auth.login` in one transaction: an audit failure rolls back the binding too.
    try {
      return await this.tx.inTenant(tenant.id, async (): Promise<MemberDecision> => {
        const matches = (await this.deps.members.findByFoldedLogin(tenant.id, folded)).filter((m) => foldAscii(m.login) === folded);
        if (matches.length !== 1) return refuse('not-provisioned');
        const m = matches[0]!;
        if (m.status !== 'active') return refuse('disabled', m.id);
        if (isPrivileged(m)) return refuse('privileged', m.id);
        if (!m.ssoEnabled) return refuse('not-provisioned', m.id);
        let boundNow = false;
        // Spec 021 AC11: under sm a sha256 binding equal to this subject's HMAC-SHA256 is rewritten to HMAC-SM3 in this
        // transaction (an exact match within the tenant, not a second algorithm after a failure).
        if (alg === 'sm3' && m.idpIssuer === identity.issuer && m.idpSubjectHmac !== null && (m.idpSubjectAlg ?? 'sha256') === 'sha256') {
          const legacy = subjectHmac(keys.subjectKey, identity.issuer, identity.subject, 'sha256');
          if (!sameText(m.idpSubjectHmac, legacy) || !(await this.deps.members.rebindAlg(tenant.id, m.id, legacy, hmac))) return refuse('subject-mismatch', m.id);
          await this.deps.audit.record({ type: 'member.idp-rebound', tenantId: tenant.id, actor: m.id, target: m.id, after: { issuer: identity.issuer, alg: 'sm3' } });
        }
        if (m.idpIssuer === null || m.idpSubjectHmac === null) {
          const bound = await this.deps.members.bind(tenant.id, m.id, identity.issuer, hmac, alg);
          if (bound === 'conflict') return refuse('subject-mismatch', m.id);
          boundNow = bound === 'bound';
          // 'not-bound': a concurrent first login may have bound the same subject; the locked re-read below decides.
        }
        // Locked re-read right before the session (review M1): status, SSO, privilege and binding as of now.
        const locked = await this.deps.members.lockForLogin(tenant.id, m.id);
        if (locked === undefined || locked.status !== 'active') return refuse('disabled', m.id);
        if (isPrivileged(locked)) return refuse('privileged', m.id);
        if (!locked.ssoEnabled) return refuse('not-provisioned', m.id);
        if (locked.idpIssuer !== identity.issuer || locked.idpSubjectHmac === null || (locked.idpSubjectAlg ?? 'sha256') !== alg || !sameText(locked.idpSubjectHmac, hmac)) return refuse('subject-mismatch', m.id);
        if (boundNow) await this.deps.audit.record({ type: 'member.idp-bound', tenantId: tenant.id, actor: m.id, target: m.id, after: { issuer: identity.issuer } });
        const { token, expiresAt } = await this.deps.sessions.issue(tenant.id, m.id);
        await this.deps.audit.record(loginEvent(tenant.id, m.id, 'oidc'));
        return { ok: true, outcome: { tenantId: tenant.id, memberId: m.id, token, expiresAt } };
      });
    } catch (error) {
      if (error instanceof LoginRefused) return error.decision;
      // Binding, session and audit rolled back together (AC5): refuse without another audit attempt.
      this.log({ level: 'alert', event: 'oidc.login-not-committed', tenantId: tenant.id });
      throw rejected();
    }
  }
}
