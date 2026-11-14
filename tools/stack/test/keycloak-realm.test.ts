// Spec 016 AC9: the generated demo realm, setting by setting. Synthetic values only.
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureEnv, SSO_HEX_KEYS, writeGenerated } from '../src/env.ts';
import { buildRealm, REALM_FILE, ssoIssuer, ssoRedirectUri, writeKeycloakRealm } from '../src/keycloak-realm.ts';

const env: Record<string, string> = {
  EDGE_PORT: '28080',
  SSO_PORT: '28081',
  DEMO_TENANT_CODE: 'demo-hospital',
  OIDC_DEMO_CLIENT_SECRET: 'synthetic-client-secret-0001',
  SSO_DEMO_PASSWORD: 'synthetic-doctor-password-01',
  SSO_STRANGER_PASSWORD: 'synthetic-stranger-pass-002',
};
const realm = buildRealm(env);
const client = realm.clients[0]!;

describe('REQ-TEN-003 演示 realm（规格 016 AC9）', () => {
  it('REQ-TEN-003 is the guling-demo realm only: no master realm, no admin', () => {
    expect(realm.realm).toBe('guling-demo');
    expect(realm.enabled).toBe(true);
    expect(JSON.stringify(realm)).not.toMatch(/"master"|realm-management|realm-admin|"admin"/);
    expect(realm.clients).toHaveLength(1);
  });

  it('NFR-SEC-002 turns off registration, username editing and duplicate emails, and turns on brute-force protection', () => {
    expect(realm.registrationAllowed).toBe(false);
    expect(realm.registrationEmailAsUsername).toBe(false);
    expect(realm.editUsernameAllowed).toBe(false);
    expect(realm.duplicateEmailsAllowed).toBe(false);
    expect(realm.loginWithEmailAllowed).toBe(false);
    expect(realm.bruteForceProtected).toBe(true);
    expect(realm.failureFactor).toBeGreaterThan(0);
    expect(realm.sslRequired).toBe('external');
  });

  it('NFR-SEC-002 has one confidential client with an exact redirect URI, no web origins, no direct or implicit grants, PKCE S256', () => {
    expect(client.clientId).toBe('guling');
    expect(client.publicClient).toBe(false);
    expect(client.bearerOnly).toBe(false);
    expect(client.clientAuthenticatorType).toBe('client-secret');
    expect(client.secret).toBe(env.OIDC_DEMO_CLIENT_SECRET);
    expect(client.redirectUris).toEqual(['http://127.0.0.1:28080/api/auth/oidc/demo-hospital/callback']);
    expect(client.redirectUris.some((u) => u.includes('*'))).toBe(false);
    expect(client.webOrigins).toEqual([]);
    expect(client.standardFlowEnabled).toBe(true);
    expect(client.implicitFlowEnabled).toBe(false);
    expect(client.directAccessGrantsEnabled).toBe(false);
    expect(client.serviceAccountsEnabled).toBe(false);
    expect(client.attributes['pkce.code.challenge.method']).toBe('S256');
    expect(client.attributes['oauth2.device.authorization.grant.enabled']).toBe('false');
    expect(client.attributes['oidc.ciba.grant.enabled']).toBe('false');
    expect(client.attributes['id.token.signed.response.alg']).toBe('RS256');
    expect(client.attributes['request.uris']).toBe('');
  });

  it('REQ-TEN-003 holds the two synthetic users with their passwords and no roles or pending actions', () => {
    expect(realm.users.map((u) => u.username)).toEqual(['sso-doctor', 'sso-stranger']);
    for (const u of realm.users) {
      expect(u.enabled).toBe(true);
      expect(u.email).toMatch(/@guling-demo\.invalid$/);
      expect(u.requiredActions).toEqual([]);
      expect(u.credentials).toHaveLength(1);
      expect(u.credentials[0]!.temporary).toBe(false);
      expect(u).not.toHaveProperty('realmRoles');
      expect(u).not.toHaveProperty('clientRoles');
    }
    expect(realm.users[0]!.credentials[0]!.value).toBe(env.SSO_DEMO_PASSWORD);
    expect(realm.users[1]!.credentials[0]!.value).toBe(env.SSO_STRANGER_PASSWORD);
  });

  it('REQ-TEN-003 derives the issuer and the redirect URI from the ports; refuses to build without secrets', () => {
    expect(ssoIssuer(env)).toBe('http://localhost:28081/realms/guling-demo');
    expect(ssoRedirectUri({ ...env, EDGE_PORT: '18080' })).toBe('http://127.0.0.1:18080/api/auth/oidc/demo-hospital/callback');
    expect(() => buildRealm({ ...env, OIDC_DEMO_CLIENT_SECRET: '' })).toThrow(/OIDC_DEMO_CLIENT_SECRET/);
    expect(() => buildRealm({ ...env, SSO_STRANGER_PASSWORD: '' })).toThrow(/SSO_STRANGER_PASSWORD/);
  });

  it('REQ-TEN-003 writes the realm into a 0700 directory as a 0644 file and follows a port change on the next run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-realm-'));
    writeKeycloakRealm(dir, env);
    const file = join(dir, 'keycloak', REALM_FILE);
    expect(statSync(join(dir, 'keycloak')).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    writeKeycloakRealm(dir, { ...env, EDGE_PORT: '38080' });
    expect(readFileSync(file, 'utf8')).toContain('http://127.0.0.1:38080/api/auth/oidc/demo-hospital/callback');
  });
});

describe('REQ-TEN-003 SSO 密钥生成（规格 016）', () => {
  it('NFR-SEC-002 generates the five SSO values once as distinct 64-hex strings and writes the server-only secret files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-sso-'));
    const first = ensureEnv(join(dir, '.env'));
    const values = SSO_HEX_KEYS.map((k) => first[k]!);
    for (const v of values) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(values).size).toBe(SSO_HEX_KEYS.length);
    expect(first.SSO_PORT).toBe('18081');
    const second = ensureEnv(join(dir, '.env'));
    for (const k of SSO_HEX_KEYS) expect(second[k]).toBe(first[k]);

    writeGenerated(dir, first);
    const secrets = join(dir, '.generated', 'secrets');
    expect(readFileSync(join(secrets, 'oidc_client_secret'), 'utf8')).toBe(first.OIDC_DEMO_CLIENT_SECRET);
    expect(readFileSync(join(secrets, 'oidc_state_key'), 'utf8')).toBe(first.OIDC_STATE_KEY);
    expect(readFileSync(join(secrets, 'oidc_subject_key'), 'utf8')).toBe(first.OIDC_SUBJECT_KEY);
    const realmText = readFileSync(join(dir, '.generated', 'keycloak', REALM_FILE), 'utf8');
    expect(realmText).toContain(first.OIDC_DEMO_CLIENT_SECRET);
    expect(realmText).toContain(first.SSO_DEMO_PASSWORD);
    // The state and subject keys are the server's alone: never in the IdP's realm.
    expect(realmText).not.toContain(first.OIDC_STATE_KEY);
    expect(realmText).not.toContain(first.OIDC_SUBJECT_KEY);
  });
});

const userIds = (r: ReturnType<typeof buildRealm>) => (r as { users: { username: string; id: string }[] }).users.map((u) => [u.username, u.id]);

describe('REQ-TEN-003 演示用户的主体稳定（规格 016）', () => {
  it('gives each demo user a fixed id, so a re-import keeps its OIDC subject', () => {
    const ids = userIds;
    expect(ids(buildRealm(env))).toEqual(ids(buildRealm({ ...env, SSO_DEMO_PASSWORD: 'z'.repeat(20) })));
    for (const [, id] of ids(buildRealm(env))) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
