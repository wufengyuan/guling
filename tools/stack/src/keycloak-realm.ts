import { createHash } from 'node:crypto';
// Spec 016 AC9: the demo Keycloak realm for the local `sso` profile, generated from deploy/compose/.env on every
// `pnpm stack:up` (secrets and passwords live only in .env and the gitignored .generated directory).
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SSO_REALM = 'guling-demo';
export const SSO_CLIENT_ID = 'guling';
/** Provisioned in Guling by bootstrap (DEMO_SSO_MEMBER) with SSO enabled. */
export const SSO_DEMO_USER = 'sso-doctor';
/** Exists in the IdP only: never provisioned in Guling, so its login must be refused. */
export const SSO_STRANGER_USER = 'sso-stranger';
export const REALM_FILE = `${SSO_REALM}-realm.json`;

/** The only redirect URI the client accepts (exact match): the demo tenant's callback on the workbench origin. */
export function ssoRedirectUri(env: Record<string, string>): string {
  return `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}/api/auth/oidc/${env.DEMO_TENANT_CODE ?? 'demo-hospital'}/callback`;
}

/** The issuer the server is configured with: Keycloak's front-end URL (KC_HOSTNAME) plus the realm. */
export function ssoIssuer(env: Record<string, string>): string {
  return `http://localhost:${env.SSO_PORT ?? '18081'}/realms/${SSO_REALM}`;
}

function required(env: Record<string, string>, key: string): string {
  const value = env[key];
  if (value === undefined || value === '') throw new Error(`${key} missing: run pnpm stack:up`);
  return value;
}

/**
 * A fixed user id (the OIDC `sub`) derived from the username: Keycloak's dev database lives in the container, and a
 * re-import after `stack:down` would otherwise give the user a new `sub`, which Guling rightly refuses as a different
 * person (`subject-mismatch`, spec 016 AC3).
 */
const userId = (username: string) => {
  const h = createHash('sha256').update(`guling-demo-user:${username}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const user = (username: string, lastName: string, password: string) => ({
  id: userId(username),
  username,
  enabled: true,
  // Synthetic profile, complete so Keycloak does not ask the user to fill it in on first login.
  email: `${username}@guling-demo.invalid`,
  emailVerified: true,
  firstName: 'Demo',
  lastName,
  credentials: [{ type: 'password', value: password, temporary: false }],
  requiredActions: [],
});

/** Realm representation (Keycloak import format). Pure: unit-tested setting by setting. */
export function buildRealm(env: Record<string, string>) {
  return {
    realm: SSO_REALM,
    enabled: true,
    sslRequired: 'external',
    // Takeover protection (ADR-0021): no self-registration, usernames cannot be changed, emails are unique.
    registrationAllowed: false,
    registrationEmailAsUsername: false,
    editUsernameAllowed: false,
    duplicateEmailsAllowed: false,
    loginWithEmailAllowed: false,
    resetPasswordAllowed: false,
    rememberMe: false,
    verifyEmail: false,
    userManagedAccessAllowed: false,
    bruteForceProtected: true,
    permanentLockout: false,
    failureFactor: 5,
    waitIncrementSeconds: 60,
    maxFailureWaitSeconds: 900,
    minimumQuickLoginWaitSeconds: 60,
    quickLoginCheckMilliSeconds: 1000,
    maxDeltaTimeSeconds: 43200,
    internationalizationEnabled: true,
    supportedLocales: ['zh-CN', 'en'],
    defaultLocale: 'zh-CN',
    clients: [
      {
        clientId: SSO_CLIENT_ID,
        name: '古灵',
        enabled: true,
        protocol: 'openid-connect',
        // Confidential client: the server authenticates with client_secret_basic (spec 016 design).
        publicClient: false,
        bearerOnly: false,
        clientAuthenticatorType: 'client-secret',
        secret: required(env, 'OIDC_DEMO_CLIENT_SECRET'),
        redirectUris: [ssoRedirectUri(env)],
        webOrigins: [],
        standardFlowEnabled: true,
        implicitFlowEnabled: false,
        directAccessGrantsEnabled: false,
        serviceAccountsEnabled: false,
        authorizationServicesEnabled: false,
        consentRequired: false,
        frontchannelLogout: false,
        fullScopeAllowed: false,
        attributes: {
          'pkce.code.challenge.method': 'S256',
          'oauth2.device.authorization.grant.enabled': 'false',
          'oidc.ciba.grant.enabled': 'false',
          'id.token.signed.response.alg': 'RS256',
          'post.logout.redirect.uris': '',
          // No allowed request URIs (security review 4.1 L6): Keycloak never fetches a request object by reference.
          'request.uris': '',
        },
      },
    ],
    // Synthetic users only; neither has any role (no realm-management, no admin of any kind).
    users: [user(SSO_DEMO_USER, 'Doctor', required(env, 'SSO_DEMO_PASSWORD')), user(SSO_STRANGER_USER, 'Stranger', required(env, 'SSO_STRANGER_PASSWORD'))],
  };
}

/**
 * Writes .generated/keycloak/guling-demo-realm.json: directory 0700 (host user only), file 0644 (read by the
 * keycloak container user through a single-file read-only bind mount). Returns the JSON text.
 */
export function writeKeycloakRealm(generatedDir: string, env: Record<string, string>): string {
  const dir = join(generatedDir, 'keycloak');
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const text = `${JSON.stringify(buildRealm(env), null, 2)}\n`;
  const file = join(dir, REALM_FILE);
  // In place (same inode): a single-file bind mount keeps seeing the current content.
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  return text;
}
