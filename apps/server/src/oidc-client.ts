// OIDC relying-party adapter on `openid-client` (spec 016, ADR-0021). Implements core's `OidcClient` port: the
// protocol checks (RFC 9207 `iss`, `state`, PKCE, ID token signature, `iss`/`aud`/`exp`/`nonce`) happen here; only
// `{ issuer, subject, login }` leaves. Every failure becomes a fixed reason code: IdP messages, descriptions and
// error causes are never logged, returned or audited.
import { AsyncLocalStorage } from 'node:async_hooks';
import * as oidc from 'openid-client';
import { OidcFailure, type OidcClient, type OidcIdentity } from '@guling/core';
import type { OidcProviderConfig } from './config.ts';

/** Seconds: discovery, token and JWKS requests. */
export const OIDC_TIMEOUT_SECONDS = 5;
/** A failed discovery is not retried for this long (no amplification towards a broken IdP). */
export const DISCOVERY_NEGATIVE_CACHE_MS = 30_000;
export const ID_TOKEN_ALG = 'RS256';
export const CLOCK_TOLERANCE_SECONDS = 30;

type DiscoveryProblem = 'fetch' | 'issuer' | 'origin' | 'rfc9207' | 'authorization-endpoint';

class DiscoveryError extends Error {
  readonly problem: DiscoveryProblem;
  constructor(problem: DiscoveryProblem) {
    super(`oidc discovery failed: ${problem}`);
    this.problem = problem;
  }
}

/** Per exchange: did the token endpoint answer 2xx? Failures after that are about the ID token. */
interface ExchangeTrace {
  tokenEndpoint: string;
  tokenResponded: boolean;
}

export class OpenIdClientAdapter implements OidcClient {
  private readonly cfg: OidcProviderConfig;
  private readonly allowInsecure: boolean;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly trace = new AsyncLocalStorage<ExchangeTrace>();
  private readonly discoveryOrigin: string;
  private config: oidc.Configuration | undefined;
  private pending: Promise<oidc.Configuration> | undefined;
  private failedUntil = 0;

  constructor(cfg: OidcProviderConfig, options: { allowInsecure: boolean; log?: (e: Record<string, unknown>) => void; now?: () => number; fetch?: typeof fetch }) {
    this.cfg = cfg;
    this.allowInsecure = options.allowInsecure;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? fetch;
    this.discoveryOrigin = new URL(cfg.discoveryUrl).origin;
  }

  /** Back-channel requests only go to the discovery origin, never follow redirects, and time out. */
  private readonly customFetch: oidc.CustomFetch = async (url, options) => {
    if (new URL(url).origin !== this.discoveryOrigin) throw new Error('oidc request outside the discovery origin');
    const res = await this.fetchImpl(url, { ...options, redirect: 'manual', signal: options.signal ?? AbortSignal.timeout(OIDC_TIMEOUT_SECONDS * 1000) });
    const t = this.trace.getStore();
    if (t !== undefined && new URL(url).href === t.tokenEndpoint && res.status >= 200 && res.status < 300) t.tokenResponded = true;
    return res;
  };

  private async discover(): Promise<oidc.Configuration> {
    let config: oidc.Configuration;
    try {
      config = await oidc.discovery(
        new URL(this.cfg.discoveryUrl),
        this.cfg.clientId,
        { client_secret: this.cfg.clientSecret, token_endpoint_auth_method: 'client_secret_basic', id_token_signed_response_alg: ID_TOKEN_ALG, [oidc.clockTolerance]: CLOCK_TOLERANCE_SECONDS },
        oidc.ClientSecretBasic(this.cfg.clientSecret),
        // Non-repudiation checks: the ID token signature is verified against the JWKS even though it came over the
        // back channel (openid-client skips that by default), so a tampered or unknown-key token is refused.
        { timeout: OIDC_TIMEOUT_SECONDS, [oidc.customFetch]: this.customFetch, execute: [oidc.enableNonRepudiationChecks, ...(this.allowInsecure ? [oidc.allowInsecureRequests] : [])] },
      );
    } catch {
      throw new DiscoveryError('fetch');
    }
    // A full well-known URL disables openid-client's own issuer check: ours is explicit and stricter.
    const meta = config.serverMetadata();
    if (meta.issuer !== this.cfg.issuer) throw new DiscoveryError('issuer');
    for (const endpoint of [meta.token_endpoint, meta.jwks_uri]) {
      if (endpoint === undefined || !URL.canParse(endpoint) || new URL(endpoint).origin !== this.discoveryOrigin) throw new DiscoveryError('origin');
    }
    if (meta.authorization_response_iss_parameter_supported !== true) throw new DiscoveryError('rfc9207');
    const auth = meta.authorization_endpoint;
    if (auth === undefined || !URL.canParse(auth)) throw new DiscoveryError('authorization-endpoint');
    const protocol = new URL(auth).protocol;
    if (protocol !== 'https:' && !(protocol === 'http:' && this.allowInsecure)) throw new DiscoveryError('authorization-endpoint');
    return config;
  }

  /** Lazily discovered (never at startup); success cached, failure cached for 30 s. */
  private async configuration(): Promise<oidc.Configuration> {
    if (this.config !== undefined) return this.config;
    if (this.now() < this.failedUntil) throw new DiscoveryError('fetch');
    this.pending ??= this.discover()
      .then((c) => {
        this.config = c;
        return c;
      })
      .catch((error: unknown) => {
        this.failedUntil = this.now() + DISCOVERY_NEGATIVE_CACHE_MS;
        this.log({ level: 'alert', event: 'oidc.discovery-failed', tenantCode: this.cfg.tenantCode, problem: error instanceof DiscoveryError ? error.problem : 'fetch' });
        throw error;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  async authorizationUrl(input: { state: string; nonce: string; codeChallenge: string }): Promise<URL> {
    const config = await this.configuration();
    return oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.cfg.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: 'openid',
      state: input.state,
      nonce: input.nonce,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
    });
  }

  async exchange(callbackUrl: URL, checks: { state: string; nonce: string; codeVerifier: string; expectedIssuer: string }): Promise<OidcIdentity> {
    const params = callbackUrl.searchParams;
    // RFC 9207: exactly one `iss`, equal to the configured issuer (and to the one sealed in the state cookie).
    const iss = params.getAll('iss');
    if (iss.length !== 1 || iss[0] !== this.cfg.issuer || iss[0] !== checks.expectedIssuer) throw new OidcFailure('iss');
    if (params.has('error')) throw new OidcFailure('idp-error');
    let config: oidc.Configuration;
    try {
      config = await this.configuration();
    } catch {
      throw new OidcFailure('exchange');
    }
    const trace: ExchangeTrace = { tokenEndpoint: new URL(config.serverMetadata().token_endpoint!).href, tokenResponded: false };
    let claims: oidc.IDToken | undefined;
    try {
      const tokens = await this.trace.run(trace, () =>
        oidc.authorizationCodeGrant(config, callbackUrl, { pkceCodeVerifier: checks.codeVerifier, expectedState: checks.state, expectedNonce: checks.nonce, idTokenExpected: true }),
      );
      claims = tokens.claims();
    } catch {
      // Neither the error message nor its cause is kept: they may echo the IdP's response.
      throw new OidcFailure(trace.tokenResponded ? 'id-token' : 'exchange');
    }
    if (claims === undefined || typeof claims.sub !== 'string' || claims.sub === '' || claims.iss !== this.cfg.issuer) throw new OidcFailure('id-token');
    const login = this.cfg.loginClaim === 'email' ? (claims.email_verified === true ? claims.email : undefined) : claims.preferred_username;
    if (typeof login !== 'string' || login === '') throw new OidcFailure('claim');
    return { issuer: claims.iss, subject: claims.sub, login };
  }
}
