// In-process fake OpenID provider for spec 016 tests: discovery, JWKS and token endpoint over real HTTP; ID tokens
// signed with `jose`. The discovery and back-channel host (127.0.0.1) differs from the issuer host (localhost), as
// with Keycloak's dynamic back-channel hostname. Synthetic data only.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { SsoMemberRecord, SsoMemberStore } from '@guling/core';

export interface IdTokenOptions {
  /** 'none' (unsigned), 'HS256' (client secret as key), 'unknown-kid', 'tampered' (signature altered). */
  attack?: 'none' | 'HS256' | 'unknown-kid' | 'tampered';
  iss?: string;
  aud?: string;
  nonce?: string;
  /** Seconds relative to now. */
  expIn?: number;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string;
  realm: string;
  claims: Record<string, unknown>;
  token: IdTokenOptions;
  used: boolean;
}

export interface RealmOverrides {
  issuer?: string;
  tokenEndpoint?: string;
  issParameterSupported?: boolean;
}

export interface FakeIdp {
  port: number;
  /** Issuer (front-channel host `localhost`). */
  issuer(realm: string): string;
  /** Full discovery URL (back-channel host `127.0.0.1`). */
  discoveryUrl(realm: string): string;
  clientSecret: string;
  /** Discovery document requests seen, per realm. */
  discoveries: Map<string, number>;
  overrides: Map<string, RealmOverrides>;
  /** Everything the IdP issued (tokens, codes): asserted absent from logs, responses and audit. */
  issued: string[];
  /**
   * Plays the IdP's authorization endpoint: reads the authorization request from the `start` redirect and returns
   * the callback query string it would send back.
   */
  authorize(location: string, user: Record<string, unknown>, options?: { token?: IdTokenOptions; iss?: string | null; extra?: string }): string;
  close(): Promise<void>;
}

const body = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

export async function startFakeIdp(clientId = 'guling'): Promise<FakeIdp> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const other = await generateKeyPair('RS256', { extractable: true });
  const kid = 'k1';
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  const clientSecret = `fake-client-secret-${randomBytes(8).toString('hex')}`;
  const codes = new Map<string, PendingCode>();
  const discoveries = new Map<string, number>();
  const overrides = new Map<string, RealmOverrides>();
  const issued: string[] = [];
  let port = 0;
  const front = () => `http://localhost:${port}`;
  const back = () => `http://127.0.0.1:${port}`;
  const issuer = (realm: string) => `${front()}/realms/${realm}`;

  const idToken = async (c: PendingCode): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { ...c.claims, nonce: c.token.nonce ?? c.nonce };
    const iss = c.token.iss ?? overrides.get(c.realm)?.issuer ?? issuer(c.realm);
    const aud = c.token.aud ?? c.clientId;
    const exp = now + (c.token.expIn ?? 300);
    const iat = Math.min(now, exp - 60);
    if (c.token.attack === 'none') return new UnsecuredJWT(claims).setIssuer(iss).setAudience(aud).setIssuedAt(iat).setExpirationTime(exp).encode();
    if (c.token.attack === 'HS256') {
      return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid }).setIssuer(iss).setAudience(aud).setIssuedAt(iat).setExpirationTime(exp).sign(new TextEncoder().encode(clientSecret));
    }
    const header = { alg: 'RS256', kid: c.token.attack === 'unknown-kid' ? 'k-unknown' : kid };
    const jwt = await new SignJWT(claims)
      .setProtectedHeader(header)
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(c.token.attack === 'unknown-kid' ? other.privateKey : privateKey);
    if (c.token.attack !== 'tampered') return jwt;
    const [h, p, s] = jwt.split('.');
    return `${h}.${p}.${s!.slice(0, -4)}${s!.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
  };

  const server: Server = createServer((req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    void (async () => {
      const url = new URL(req.url ?? '/', back());
      const m = /^\/realms\/([a-z0-9-]+)\/(.*)$/.exec(url.pathname);
      if (m === null) return json(404, {});
      const [, realm, rest] = m as unknown as [string, string, string];
      const o = overrides.get(realm) ?? {};
      if (rest === '.well-known/openid-configuration' && req.method === 'GET') {
        discoveries.set(realm, (discoveries.get(realm) ?? 0) + 1);
        return json(200, {
          issuer: o.issuer ?? issuer(realm),
          authorization_endpoint: `${issuer(realm)}/protocol/openid-connect/auth`,
          token_endpoint: o.tokenEndpoint ?? `${back()}/realms/${realm}/protocol/openid-connect/token`,
          jwks_uri: `${back()}/realms/${realm}/protocol/openid-connect/certs`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256', 'HS256', 'none'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: o.issParameterSupported ?? true,
        });
      }
      if (rest === 'protocol/openid-connect/certs') return json(200, { keys: [jwk] });
      if (rest === 'protocol/openid-connect/token' && req.method === 'POST') {
        const form = new URLSearchParams(await body(req));
        const auth = req.headers.authorization ?? '';
        const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString('utf8').split(':').map((s) => decodeURIComponent(s));
        if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client', error_description: 'leaked-idp-description' });
        const code = codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (form.get('grant_type') !== 'authorization_code' || code === undefined || code.used || code.realm !== realm) return json(400, { error: 'invalid_grant', error_description: 'leaked-idp-description' });
        code.used = true; // one-time codes: a replayed callback fails here
        if (createHash('sha256').update(verifier).digest('base64url') !== code.codeChallenge || form.get('redirect_uri') !== code.redirectUri) {
          return json(400, { error: 'invalid_grant', error_description: 'leaked-idp-description' });
        }
        const accessToken = `fake-access-${randomBytes(12).toString('hex')}`;
        const refreshToken = `fake-refresh-${randomBytes(12).toString('hex')}`;
        const id_token = await idToken(code);
        issued.push(accessToken, refreshToken, id_token, verifier);
        return json(200, { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 300, id_token });
      }
      return json(404, {});
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  return {
    port,
    issuer,
    discoveryUrl: (realm) => `${back()}/realms/${realm}/.well-known/openid-configuration`,
    clientSecret,
    discoveries,
    overrides,
    issued,
    authorize(location, user, options = {}) {
      const req = new URL(location);
      const realm = /^\/realms\/([a-z0-9-]+)\//.exec(req.pathname)![1]!;
      const code = `fake-code-${randomBytes(16).toString('hex')}`;
      codes.set(code, {
        clientId: req.searchParams.get('client_id')!,
        redirectUri: req.searchParams.get('redirect_uri')!,
        codeChallenge: req.searchParams.get('code_challenge')!,
        nonce: req.searchParams.get('nonce')!,
        realm,
        claims: user,
        token: options.token ?? {},
        used: false,
      });
      issued.push(code);
      const q = new URLSearchParams({ state: req.searchParams.get('state')!, session_state: 'fake-session-state', code });
      const iss = options.iss === undefined ? issuer(realm) : options.iss;
      if (iss !== null) q.set('iss', iss);
      return q.toString() + (options.extra ?? '');
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** In-memory SSO member store (unit tests without a database). */
export class MemorySsoStore implements SsoMemberStore {
  rows: SsoMemberRecord[] = [];
  add(login: string, extra: Partial<SsoMemberRecord> = {}): SsoMemberRecord {
    const r: SsoMemberRecord = { id: `00000000-0000-4000-8000-${String(this.rows.length + 1).padStart(12, '0')}`, login, status: 'active', ssoEnabled: true, platformAdmin: false, tenantRoles: [], idpIssuer: null, idpSubjectHmac: null, ...extra };
    this.rows.push(r);
    return r;
  }
  async findByFoldedLogin(_t: string, folded: string) {
    return this.rows.filter((r) => r.login.toLowerCase() === folded).map((r) => ({ ...r }));
  }
  async bind(_t: string, memberId: string, issuer: string, hmac: string, alg: 'sha256' | 'sm3' = 'sha256') {
    if (this.rows.some((r) => r.idpIssuer === issuer && r.idpSubjectHmac === hmac)) return 'conflict' as const;
    const m = this.rows.find((r) => r.id === memberId)!;
    if (m.idpIssuer !== null) return 'not-bound' as const;
    Object.assign(m, { idpIssuer: issuer, idpSubjectHmac: hmac, idpSubjectAlg: alg });
    return 'bound' as const;
  }
  async rebindAlg(_t: string, memberId: string, oldHmac: string, newHmac: string) {
    const m = this.rows.find((r) => r.id === memberId);
    if (m === undefined || (m.idpSubjectAlg ?? 'sha256') !== 'sha256' || m.idpSubjectHmac !== oldHmac) return false;
    Object.assign(m, { idpSubjectHmac: newHmac, idpSubjectAlg: 'sm3' });
    return true;
  }
  async lockForLogin(_t: string, memberId: string) {
    const m = this.rows.find((r) => r.id === memberId);
    return m && { ...m };
  }
}
