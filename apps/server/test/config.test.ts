import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { marketConfigOf, validateConfig } from '../src/config.ts';

const secret = { runtimeHostSecret: 'x'.repeat(16) };

const edPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const serverPair = edPair();
const dataPlanePair = edPair();
const auditPair = edPair();
const keys = { serverSigningKey: serverPair.priv, dataPlanePublicKey: dataPlanePair.pub, auditPublicKeys: auditPair.pub };
// Spec 041 AC25: production needs explicit identifier formats and the path HMAC key file (synthetic key).
const hmacFile = join(mkdtempSync(join(tmpdir(), 'guling-cfg-')), 'market-path-hmac');
writeFileSync(hmacFile, 'k'.repeat(40));
const bus = { TOOL_BUS_URL: 'http://172.30.20.30:8091/mcp', DATA_PLANE_INTERNAL_URL: 'http://172.30.10.30:8092', IDENTIFIER_FORMATS: 'none', MARKET_PATH_HMAC_KEY_FILE: hmacFile };

describe('REQ-APR-003 / NFR-SEC-002 启动配置守卫（规格 004 AC8、规格 010 AC7）', () => {
  it('accepts the local compose configuration', () => {
    const r = validateConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', ...bus }, { ...secret, ...keys });
    expect(r).toMatchObject({ ok: true, config: { toolBusUrl: bus.TOOL_BUS_URL, dataPlaneInternalUrl: bus.DATA_PLANE_INTERNAL_URL, hosts: { '0.2.2-rc.1': 'http://runtime-dsh:7070' }, approvalTimeouts: { question: 1800, write: 86400 } } });
  });

  it('requires TOOL_BUS_URL ending in /mcp, the internal URL and both keys; HITL_URL is refused', () => {
    for (const bad of ['ftp://bus/mcp', 'http://u:p@bus/mcp', 'http://bus/x', 'http://bus/mcp?a=1', 'not a url', 'http://bus']) {
      expect(validateConfig({ ...bus, TOOL_BUS_URL: bad }, keys)).toMatchObject({ ok: false });
    }
    expect(validateConfig({ DATA_PLANE_INTERNAL_URL: bus.DATA_PLANE_INTERNAL_URL }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('TOOL_BUS_URL') });
    expect(validateConfig({ ...bus, DATA_PLANE_INTERNAL_URL: 'http://dp:8092/x' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig(bus, {})).toMatchObject({ ok: false, error: expect.stringContaining('SERVER_SIGNING_KEY') });
    expect(validateConfig({ ...bus, HITL_URL: 'http://server:8080' }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('HITL_URL') });
    expect(validateConfig({ ...bus, MODEL_GATEWAY_URL: '::' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig(bus, keys)).toMatchObject({ ok: true });
    // Spec 019 AC6: the HMAC instance-credential key is retired; a leftover setting stops the server.
    for (const name of ['MODEL_TOKEN_KEY', 'MODEL_TOKEN_KEY_FILE']) expect(validateConfig({ ...bus, [name]: 'x' }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('retired') });
  });

  it('refuses approval timeouts outside 60 s – 7 days', () => {
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: '59' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_WRITE: '604801' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: 'abc' }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ ...bus, APPROVAL_TIMEOUT_QUESTION: '600' }, keys)).toMatchObject({ ok: true, config: { approvalTimeouts: { question: 600 } } });
  });

  it('keeps the production guards: sim-model, insecure cookies, short host secret', () => {
    expect(validateConfig({ NODE_ENV: 'production', ...bus }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('sim-model') });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', COOKIE_SECURE: 'false', ...bus }, keys)).toMatchObject({ ok: false });
    expect(validateConfig({ RUNTIME_HOSTS: 'v=http://h', ...bus }, { runtimeHostSecret: 'short', ...keys })).toMatchObject({ ok: false });
    expect(validateConfig({ NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', ...bus }, keys)).toMatchObject({ ok: true });
  });
});

const provider = (over: Record<string, unknown> = {}) => ({
  tenantCode: 'demo-hospital',
  issuer: 'https://sso.hospital.example/realms/demo',
  clientId: 'guling',
  clientSecretFile: '/run/secrets/a',
  loginClaim: 'preferred_username',
  redirectUri: 'https://guling.hospital.example/api/auth/oidc/demo-hospital/callback',
  ...over,
});

describe('REQ-TEN-003 / NFR-SEC-002 单点登录配置（规格 016 AC8）', () => {
  const files: Record<string, string> = {
    '/run/secrets/a': 'secret-a\n',
    '/run/secrets/b': 'secret-b',
    '/run/secrets/dup': '  secret-a  ',
    '/run/secrets/empty': '   \n',
    '/run/secrets/state': `${'1a'.repeat(32)}\n`,
    '/run/secrets/subject': '2b'.repeat(32),
    '/run/secrets/upper': 'AB'.repeat(32),
  };
  const readFile = (path: string) => {
    const v = path === hmacFile ? 'k'.repeat(40) : files[path];
    if (v === undefined) throw new Error('ENOENT');
    return v;
  };
  const second = provider({ tenantCode: 'other-hospital', issuer: 'https://sso.hospital.example/realms/other', clientSecretFile: '/run/secrets/b', redirectUri: 'https://guling.hospital.example/api/auth/oidc/other-hospital/callback' });
  const withKeys = { OIDC_STATE_KEY_FILE: '/run/secrets/state', OIDC_SUBJECT_KEY_FILE: '/run/secrets/subject' };
  const check = (providers: unknown, env: Record<string, string> = withKeys) => validateConfig({ ...bus, ...env, OIDC_PROVIDERS: typeof providers === 'string' ? providers : JSON.stringify(providers) }, keys, readFile);

  it('REQ-TEN-003 accepts providers, reads and trims the client secret, defaults the discovery URL, and needs no keys without providers', () => {
    const r = check([provider(), { ...second, passwordLogin: false, loginClaim: 'email' }]);
    expect(r).toMatchObject({
      ok: true,
      config: {
        oidc: {
          allowInsecure: false,
          providers: [
            { tenantCode: 'demo-hospital', clientSecret: 'secret-a', discoveryUrl: 'https://sso.hospital.example/realms/demo/.well-known/openid-configuration', passwordLogin: true },
            { tenantCode: 'other-hospital', loginClaim: 'email', passwordLogin: false },
          ],
        },
      },
    });
    if (r.ok) expect([r.config.oidc.stateKey?.length, r.config.oidc.subjectKey?.length]).toEqual([32, 32]);
    expect(validateConfig(bus, keys, readFile)).toMatchObject({ ok: true, config: { oidc: { providers: [] } } });
    expect(check([], {})).toMatchObject({ ok: true, config: { oidc: { providers: [] } } });
  });

  it('NFR-SEC-002 refuses malformed providers, unknown fields and claims outside the allowlist', () => {
    for (const bad of ['{', '{}', JSON.stringify([provider({ loginClaim: 'sub' })]), JSON.stringify([provider({ extra: 1 })]), JSON.stringify([provider({ tenantCode: 'BAD' })]), JSON.stringify([provider({ passwordLogin: true })])]) {
      expect(check(bad), bad).toMatchObject({ ok: false, error: expect.stringContaining('OIDC_PROVIDERS') });
    }
  });

  it('NFR-SEC-002 refuses unreadable or empty secret files and duplicated tenants, issuers, clients and secrets', () => {
    expect(check([provider({ clientSecretFile: '/run/secrets/missing' })])).toMatchObject({ ok: false, error: expect.stringContaining('not readable') });
    expect(check([provider({ clientSecretFile: '/run/secrets/empty' })])).toMatchObject({ ok: false, error: expect.stringContaining('empty') });
    expect(check([provider(), { ...second, tenantCode: 'demo-hospital', redirectUri: provider().redirectUri }])).toMatchObject({ ok: false, error: expect.stringContaining('twice') });
    expect(check([provider(), { ...second, issuer: provider().issuer }])).toMatchObject({ ok: false, error: expect.stringContaining('issuer') });
    expect(check([provider(), { ...second, clientSecretFile: '/run/secrets/dup' }])).toMatchObject({ ok: false, error: expect.stringContaining('client secret') });
    // (issuer, clientId) can only repeat together with the issuer, which is refused first; covered by the issuer case.
  });

  it('NFR-SEC-002 requires https everywhere (production included) unless GULING_ALLOW_INSECURE_OIDC=1; the callback path is fixed', () => {
    const insecure = [provider({ issuer: 'http://localhost:18081/realms/demo', discoveryUrl: 'http://172.30.40.10:8080/realms/demo/.well-known/openid-configuration', redirectUri: 'http://127.0.0.1:18080/api/auth/oidc/demo-hospital/callback' })];
    expect(check(insecure)).toMatchObject({ ok: false, error: expect.stringContaining('GULING_ALLOW_INSECURE_OIDC') });
    expect(check(insecure, { ...withKeys, GULING_ALLOW_INSECURE_OIDC: '1', COOKIE_SECURE: 'false' })).toMatchObject({ ok: true, config: { oidc: { allowInsecure: true } } });
    // The local compose stack: production image, insecure cookies acknowledged, insecure OIDC acknowledged.
    const compose = { ...withKeys, NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_INSECURE_OIDC: '1' };
    expect(check(insecure, compose)).toMatchObject({ ok: true });
    // Production without the acknowledgement refuses http; with it (the local compose stack runs NODE_ENV=production) http is accepted.
    expect(check(insecure, { ...withKeys, NODE_ENV: 'production', MODEL_GATEWAY_URL: 'http://gw/v1' })).toMatchObject({ ok: false, error: expect.stringContaining('GULING_ALLOW_INSECURE_OIDC') });
    expect(check(insecure, { ...withKeys, GULING_ALLOW_INSECURE_OIDC: 'yes' })).toMatchObject({ ok: false, error: expect.stringContaining('accepts only 1') });
    for (const over of [
      { discoveryUrl: 'http://sso.hospital.example/realms/demo/.well-known/openid-configuration' },
      { discoveryUrl: 'https://sso.hospital.example/realms/demo' }, // not the full well-known URL
      { redirectUri: 'https://guling.hospital.example/api/auth/oidc/other-hospital/callback' },
      { redirectUri: 'https://guling.hospital.example/api/auth/oidc/demo-hospital/callback?x=1' },
      { issuer: 'https://user:pw@sso.hospital.example/realms/demo' },
      { issuer: 'not a url' },
    ]) {
      expect(check([provider(over)]), JSON.stringify(over)).toMatchObject({ ok: false });
    }
  });

  it('NFR-SEC-002 with secure cookies the insecure flag only relaxes the discovery URL: issuer and callback stay https (review L2)', () => {
    const internalDiscovery = { discoveryUrl: 'http://172.30.40.10:8080/realms/demo/.well-known/openid-configuration' };
    const secureEnv = { ...withKeys, GULING_ALLOW_INSECURE_OIDC: '1', COOKIE_SECURE: 'true' };
    expect(check([provider(internalDiscovery)], secureEnv)).toMatchObject({ ok: true, config: { oidc: { allowInsecure: true } } });
    expect(check([provider({ ...internalDiscovery, issuer: 'http://sso.hospital.example/realms/demo' })], secureEnv)).toMatchObject({ ok: false, error: expect.stringContaining('issuer') });
    expect(check([provider({ ...internalDiscovery, redirectUri: 'http://guling.hospital.example/api/auth/oidc/demo-hospital/callback' })], secureEnv)).toMatchObject({ ok: false, error: expect.stringContaining('redirectUri') });
    // The local stack (COOKIE_SECURE=false) keeps plain http for all three.
    const local = [provider({ ...internalDiscovery, issuer: 'http://localhost:18081/realms/demo', redirectUri: 'http://127.0.0.1:18080/api/auth/oidc/demo-hospital/callback' })];
    expect(check(local, { ...withKeys, GULING_ALLOW_INSECURE_OIDC: '1', COOKIE_SECURE: 'false' })).toMatchObject({ ok: true });
  });

  it('NFR-SEC-002 the state and subject keys are files of 64 lowercase hex characters, required with providers, and different', () => {
    expect(check([provider()], {})).toMatchObject({ ok: false, error: expect.stringContaining('OIDC_STATE_KEY_FILE') });
    expect(check([provider()], { ...withKeys, OIDC_SUBJECT_KEY_FILE: '/run/secrets/missing' })).toMatchObject({ ok: false, error: expect.stringContaining('OIDC_SUBJECT_KEY_FILE') });
    expect(check([provider()], { ...withKeys, OIDC_STATE_KEY_FILE: '/run/secrets/upper' })).toMatchObject({ ok: false, error: expect.stringContaining('64 lowercase hex') });
    expect(check([provider()], { ...withKeys, OIDC_SUBJECT_KEY_FILE: '/run/secrets/state' })).toMatchObject({ ok: false, error: expect.stringContaining('different') });
    // Never as plain environment variables.
    expect(check([provider()], { ...withKeys, OIDC_STATE_KEY: '1a'.repeat(32) })).toMatchObject({ ok: false, error: expect.stringContaining('only accepted as a file') });
  });
});

describe('REQ-AUD-003 / NFR-SEC-005 审计公钥配置（规格 018 AC4）', () => {
  const env = { TOOL_BUS_URL: 'http://172.30.20.30:8091/mcp', DATA_PLANE_INTERNAL_URL: 'http://172.30.10.30:8092' };
  it('requires the audit public keys (Transit + legacy bundle, spec 019) and accepts a valid bundle', () => {
    expect(validateConfig(env, keys).ok).toBe(true);
    expect(validateConfig(env, { ...keys, auditPublicKeys: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('audit public keys are required') });
    expect(validateConfig({ ...env, AUDIT_PUBLIC_KEYS: auditPair.pub }, keys)).toMatchObject({ ok: false, error: expect.stringContaining('only accepted as a file') });
  });
  it('refuses empty bundles, duplicate kids and keys equal to the server or data-plane service-token key', () => {
    for (const bundle of ['  ', `${auditPair.pub}${auditPair.pub}`, serverPair.pub, `${auditPair.pub}${dataPlanePair.pub}`]) {
      expect(validateConfig(env, { ...keys, auditPublicKeys: bundle }).ok).toBe(false);
    }
  });
  it('AUDIT_ARCHIVE_MAX_LAG_DAYS is 1–30, default 3', () => {
    expect(validateConfig(env, keys)).toMatchObject({ ok: true, config: { auditMaxLagDays: 3 } });
    expect(validateConfig({ ...env, AUDIT_ARCHIVE_MAX_LAG_DAYS: '31' }, keys).ok).toBe(false);
    expect(validateConfig({ ...env, AUDIT_ARCHIVE_MAX_LAG_DAYS: '0' }, keys).ok).toBe(false);
  });
});

describe('REQ-AUD-003 审计公钥缺失时拒绝启动（安全审查 L4）', () => {
  it('only the test runner gets a throw-away audit key; development and production refuse', async () => {
    const { auditKeyringFor } = await import('../src/composition.ts');
    const runtime = { serverSigningKeyPem: serverPair.priv, dataPlanePublicKeyPem: dataPlanePair.pub };
    for (const NODE_ENV of [undefined, 'development', 'production']) expect(() => auditKeyringFor(runtime, { NODE_ENV })).toThrow(/audit public keys are required/);
    expect(auditKeyringFor(runtime, { NODE_ENV: 'test' }).fingerprints()).toHaveLength(1);
    expect(auditKeyringFor({ ...runtime, audit: { publicKeysPem: auditPair.pub, maxLagDays: 3 } }, { NODE_ENV: 'production' }).fingerprints()).toHaveLength(1);
  });
});

const noFiles = () => {
  throw new Error('ENOENT');
};

describe('REQ-TEN-003 / NFR-SEC-002 OIDC 密钥来自 OpenBao（规格 019 AC4，规格 016 AC8 修订）', () => {
  const ref = 'platform:server/oidc/demo-hospital#clientSecret';
  const prov = (over: Record<string, unknown> = {}) => ({ ...provider(), clientSecretFile: undefined, clientSecretRef: ref, ...over });
  const fromBao = { ...keys, oidcStateKey: '1a'.repeat(32), oidcSubjectKey: '2b'.repeat(32), oidcClientSecrets: new Map([[ref, 'secret-from-openbao']]) };
  const check = (providers: unknown[], secrets = fromBao) => validateConfig({ ...bus, MARKET_PATH_HMAC_KEY_FILE: undefined, OIDC_PROVIDERS: JSON.stringify(providers) }, secrets, noFiles);

  it('accepts clientSecretRef and the keys from OpenBao without any file', () => {
    const r = check([prov()]);
    expect(r).toMatchObject({ ok: true, config: { oidc: { providers: [{ clientSecret: 'secret-from-openbao' }] } } });
    if (r.ok) expect(r.config.oidc.stateKey?.toString('hex')).toBe('1a'.repeat(32));
  });

  it('needs exactly one of clientSecretRef and clientSecretFile; the reference must name the provider\'s own tenant', () => {
    expect(check([prov({ clientSecretFile: '/run/secrets/a' })])).toMatchObject({ ok: false, error: expect.stringContaining('exactly one') });
    expect(check([prov({ clientSecretRef: undefined })])).toMatchObject({ ok: false, error: expect.stringContaining('exactly one') });
    expect(check([prov({ clientSecretRef: 'platform:server/oidc/other-hospital#clientSecret' })])).toMatchObject({ ok: false, error: expect.stringContaining('platform:server/oidc/demo-hospital#clientSecret') });
    expect(check([prov({ clientSecretRef: 'kv:guling/x/models/y#apiKey' })])).toMatchObject({ ok: false });
  });

  it('a reference that could not be read refuses to start', () => {
    expect(check([prov()], { ...fromBao, oidcClientSecrets: new Map() })).toMatchObject({ ok: false, error: expect.stringContaining('could not be read') });
  });
});


describe('REQ-FAC-002 试跑池缺省关闭（规格 036 安全审查 M2）', () => {
  const env = { NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', ...bus };
  it('TRIAL_MAX_INSTANCES defaults to 0 without a nonprod host (trials 503); only an explicit value changes it; out of range refuses', () => {
    const d = validateConfig(env, { ...secret, ...keys });
    expect(d.ok && d.config.presets).toMatchObject({ trialMaxInstances: 0, trialIdleMinutes: 5, trialSessionTtlHours: 24, budgetMarginBytes: 4096 });
    expect(d.ok && d.config.nonprod).toBeUndefined();
    const on = validateConfig({ ...env, TRIAL_MAX_INSTANCES: '2' }, { ...secret, ...keys });
    expect(on.ok && on.config.presets.trialMaxInstances).toBe(2);
    expect(validateConfig({ ...env, TRIAL_MAX_INSTANCES: '17' }, { ...secret, ...keys }).ok).toBe(false);
    expect(validateConfig({ ...env, PRESET_BUDGET_MARGIN_BYTES: '512' }, { ...secret, ...keys }).ok).toBe(false);
  });
});

describe('REQ-FAC-004 非生产宿主与运行容器配置检查', () => {
  const env = { NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', MODEL_GATEWAY_URL: 'http://172.30.20.40:8090/v1', ...bus };
  const np = {
    RUNTIME_HOSTS_NONPROD: '0.2.2-rc.1=http://runtime-dsh-np:7070',
    MODEL_GATEWAY_URL_NONPROD: 'http://172.30.21.40:8090/v1',
    TOOL_BUS_URL_NONPROD: 'http://172.30.21.30:8091/mcp',
    RUNTIME_HOST_SUPERVISOR_NONPROD: 'http://172.30.120.10:7172',
  };
  const npSecrets = { ...secret, ...keys, runtimeHostSecretNonprod: 'n'.repeat(16), nonprodSupervisorKey: 's'.repeat(16) };
  const check = (over: Record<string, string | undefined> = {}, secretsOver: Record<string, string | undefined> = {}) => validateConfig({ ...env, ...np, ...over }, { ...npSecrets, ...secretsOver });

  it('REQ-FAC-004 非生产宿主与运行容器配置检查', () => {
    // Accepted: nonprod host, kernel-np listeners, supervisor; TRIAL_MAX_INSTANCES then defaults to 2 (design 6).
    const ok = check();
    expect(ok).toMatchObject({
      ok: true,
      config: {
        presets: { trialMaxInstances: 2 },
        launchTimeoutMs: 60_000,
        nonprodCrashCooldownMinutes: 5,
        nonprod: { hosts: { '0.2.2-rc.1': 'http://runtime-dsh-np:7070' }, hostSecret: 'n'.repeat(16), modelGatewayUrl: np.MODEL_GATEWAY_URL_NONPROD, toolBusUrl: np.TOOL_BUS_URL_NONPROD, supervisor: { url: np.RUNTIME_HOST_SUPERVISOR_NONPROD, key: 's'.repeat(16) } },
      },
    });
    expect(check({ TRIAL_MAX_INSTANCES: '1' })).toMatchObject({ ok: true, config: { presets: { trialMaxInstances: 1 } } });
    // Addresses disjoint from the production hosts; versions a subset of the production versions.
    expect(check({ RUNTIME_HOSTS_NONPROD: '0.2.2-rc.1=http://runtime-dsh:7070' })).toMatchObject({ ok: false, error: expect.stringContaining('disjoint') });
    expect(check({ RUNTIME_HOSTS_NONPROD: '0.2.2-rc.9=http://runtime-dsh-np:7070' })).toMatchObject({ ok: false, error: expect.stringContaining('subset') });
    expect(check({ RUNTIME_HOSTS_NONPROD: '0.2.2-rc.1=http://runtime-dsh-np:7070/x' })).toMatchObject({ ok: false });
    // Secrets: present, long enough, different from each other; never from the environment.
    expect(check({}, { runtimeHostSecretNonprod: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('runtime-host-np') });
    expect(check({}, { runtimeHostSecretNonprod: 'short' })).toMatchObject({ ok: false });
    expect(check({}, { runtimeHostSecretNonprod: 'x'.repeat(16) })).toMatchObject({ ok: false, error: expect.stringContaining('differ') });
    expect(check({ RUNTIME_HOST_SECRET_NONPROD: 'y'.repeat(16) })).toMatchObject({ ok: false, error: expect.stringContaining('OpenBao') });
    expect(check({}, { nonprodSupervisorKey: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('plugin-supervisor/runtime-dsh-np') });
    expect(check({}, { nonprodSupervisorKey: 'n'.repeat(16) })).toMatchObject({ ok: false, error: expect.stringContaining('differ') });
    // The kernel-np listeners are required and differ from the production listeners.
    expect(check({ MODEL_GATEWAY_URL_NONPROD: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('MODEL_GATEWAY_URL_NONPROD') });
    expect(check({ MODEL_GATEWAY_URL_NONPROD: env.MODEL_GATEWAY_URL })).toMatchObject({ ok: false, error: expect.stringContaining('different listener') });
    expect(check({ TOOL_BUS_URL_NONPROD: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('TOOL_BUS_URL_NONPROD') });
    expect(check({ TOOL_BUS_URL_NONPROD: 'http://172.30.21.30:8091/x' })).toMatchObject({ ok: false });
    expect(check({ TOOL_BUS_URL_NONPROD: bus.TOOL_BUS_URL })).toMatchObject({ ok: false, error: expect.stringContaining('different listener') });
    expect(check({ RUNTIME_HOST_SUPERVISOR_NONPROD: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('RUNTIME_HOST_SUPERVISOR_NONPROD') });
    expect(check({ RUNTIME_HOST_SUPERVISOR_NONPROD: 'http://runtime-dsh-np:7070' })).toMatchObject({ ok: false });
    // Nonprod settings without a nonprod host are a configuration error, not silently ignored.
    expect(validateConfig({ ...env, MODEL_GATEWAY_URL_NONPROD: np.MODEL_GATEWAY_URL_NONPROD }, { ...secret, ...keys })).toMatchObject({ ok: false, error: expect.stringContaining('RUNTIME_HOSTS_NONPROD') });
    // Launch timeout and crash cooldown.
    expect(check({ RUNTIME_LAUNCH_TIMEOUT_MS: '30000', NONPROD_CRASH_COOLDOWN_MINUTES: '10' })).toMatchObject({ ok: true, config: { launchTimeoutMs: 30_000, nonprodCrashCooldownMinutes: 10 } });
    for (const bad of [{ RUNTIME_LAUNCH_TIMEOUT_MS: '100' }, { RUNTIME_LAUNCH_TIMEOUT_MS: 'x' }, { NONPROD_CRASH_COOLDOWN_MINUTES: '0' }, { NONPROD_CRASH_COOLDOWN_MINUTES: '121' }]) expect(check(bad)).toMatchObject({ ok: false });
    // Plugin runner containers (PLUGIN_RUNNERS / PLUGIN_SUPERVISORS, spec 038 design 4).
    const runners = [
      { id: 'plugin-runner-t1', class: 'trial', control: 'http://172.30.110.10:7171', mcp: 'http://172.30.110.10:8080/mcp' },
      { id: 'plugin-runner-t2', class: 'trial', control: 'http://172.30.111.10:7171', mcp: 'http://172.30.111.10:8080/mcp' },
    ];
    const sups = [
      { runnerId: 'plugin-runner-t1', url: 'http://172.30.120.10:9444' },
      { runnerId: 'plugin-runner-t2', url: 'http://172.30.121.10:9444' },
    ];
    const pe = { PLUGINS_ENABLED: '1', PLUGIN_RUNNERS: JSON.stringify(runners), PLUGIN_SUPERVISORS: JSON.stringify(sups), PLUGIN_SUPERVISOR_GID: '10002' };
    const pk = { pluginRunnerKeys: { 'plugin-runner-t1': 'a'.repeat(32), 'plugin-runner-t2': 'b'.repeat(32) }, pluginSupervisorKeys: { 'plugin-runner-t1': 'c'.repeat(32), 'plugin-runner-t2': 'd'.repeat(32) } };
    const pcheck = (over: Record<string, string | undefined>, k = pk) => validateConfig({ ...env, ...np, ...pe, ...over }, { ...secret, ...keys, ...k, runtimeHostSecretNonprod: 'n'.repeat(16), nonprodSupervisorKey: 's'.repeat(16) });
    expect(pcheck({})).toMatchObject({ ok: true, config: { plugins: { productionClass: 'disabled', trialIdleMinutes: 5 } } });
    expect(pcheck({ PLUGIN_RUNNERS: JSON.stringify([runners[0], { ...runners[1], id: 'plugin-runner-t1' }]) })).toMatchObject({ ok: false, error: expect.stringContaining('duplicate') });
    expect(pcheck({ PLUGIN_RUNNERS: JSON.stringify([runners[0], { ...runners[1], control: runners[0]!.control }]) })).toMatchObject({ ok: false, error: expect.stringContaining('address') });
    expect(pcheck({ PLUGIN_SUPERVISORS: JSON.stringify([sups[0]]) })).toMatchObject({ ok: false });
    expect(pcheck({ PLUGIN_SUPERVISOR_GID: '65534' })).toMatchObject({ ok: false, error: expect.stringContaining('65534') });
    expect(pcheck({}, { ...pk, pluginRunnerKeys: { ...pk.pluginRunnerKeys, 'plugin-runner-t2': 'short' } })).toMatchObject({ ok: false, error: expect.stringContaining('16') });
    expect(pcheck({}, { ...pk, pluginSupervisorKeys: { ...pk.pluginSupervisorKeys, 'plugin-runner-t2': 'a'.repeat(32) } })).toMatchObject({ ok: false, error: expect.stringContaining('different') });
    expect(validateConfig({ ...env, PLUGIN_RUNNERS: '[]' }, { ...secret, ...keys })).toMatchObject({ ok: false, error: expect.stringContaining('PLUGINS_ENABLED') });
  });
});

describe('REQ-SES-010 个人宿主配置（规格 039 第 9 节）', () => {
  const manifest = JSON.stringify({ v: 1, hosts: [{ id: 'runtime-dsh-p1', network: 'kernel-p1' }, { id: 'runtime-dsh-p2', network: 'kernel-p2' }] });
  const env = {
    ...bus,
    RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070',
    RUNTIME_HOSTS_PERSONAL: 'runtime-dsh-p1=0.2.2-rc.1@http://172.30.22.20:7070,runtime-dsh-p2=0.2.2-rc.1@http://172.30.23.20:7070',
    RUNTIME_HOST_SUPERVISOR_PERSONAL: 'runtime-dsh-p1=http://172.30.125.10:7272,runtime-dsh-p2=http://172.30.126.10:7272',
    PERSONAL_HOSTS_MANIFEST: '/m.json',
  };
  const personalSecrets = { personalHostSecrets: { 'runtime-dsh-p1': 'p1'.repeat(8), 'runtime-dsh-p2': 'p2'.repeat(8) }, personalSupervisorKeys: { 'runtime-dsh-p1': 's1'.repeat(8), 'runtime-dsh-p2': 's2'.repeat(8) } };
  const check = (over: Record<string, string | undefined> = {}, sec: Record<string, unknown> = {}, file = manifest) => validateConfig({ ...env, ...over }, { ...secret, ...keys, ...personalSecrets, ...sec } as never, () => file);

  it('REQ-SES-010 个人宿主配置检查', () => {
    expect(check()).toMatchObject({ ok: true, config: { personal: { hosts: [{ hostId: 'runtime-dsh-p1', kernelVersion: '0.2.2-rc.1' }, { hostId: 'runtime-dsh-p2' }], startTimeoutMs: 30_000, tenantMaxDefault: 8, diskQuotaDefaultMiB: 2048, allowDevForm: false } } });
    expect(check({ RUNTIME_HOSTS_PERSONAL: 'runtime-dsh-p1=0.2.2-rc.1@http://runtime-dsh:7070' })).toMatchObject({ ok: false, error: expect.stringContaining('disjoint') });
    expect(check({}, {}, JSON.stringify({ v: 1, hosts: [{ id: 'runtime-dsh-p1', network: 'kernel-p1' }] }))).toMatchObject({ ok: false, error: expect.stringContaining('manifest') });
    expect(check({ PERSONAL_HOSTS_MANIFEST: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('PERSONAL_HOSTS_MANIFEST') });
    expect(check({ RUNTIME_HOST_SUPERVISOR_PERSONAL: 'runtime-dsh-p1=http://172.30.125.10:7272' })).toMatchObject({ ok: false, error: expect.stringContaining('supervisor') });
    expect(check({ PERSONAL_START_TIMEOUT_MS: '1000' })).toMatchObject({ ok: false });
    expect(check({ RUNTIME_HOST_SECRET_PERSONAL_runtime_dsh_p1: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('OpenBao') });
    const none = check({ RUNTIME_HOSTS_PERSONAL: undefined, RUNTIME_HOST_SUPERVISOR_PERSONAL: undefined });
    expect(none.ok && none.config.personal).toBe(undefined);
  });

  it('REQ-PLG-005 创作配置项（规格 043）：缺省值与范围', () => {
    expect(check()).toMatchObject({ ok: true, config: { personal: { authoring: { packsPerHour: 30, scanConcurrency: 2, openSubmissionsMax: 5, resetsPerHour: 6, packTimeoutMs: 120_000, packMaxFiles: 5_000, packMaxBytes: 16 * 1024 * 1024, memberMax: 1, tenantMax: 2, draftsPerInstance: 10, draftRetentionDays: 30 } } } });
    expect(check({ AUTHORING_PACKS_PER_HOUR: '10', AUTHORING_INSTANCES_MAX_DEFAULT: '0' })).toMatchObject({ ok: true, config: { personal: { authoring: { packsPerHour: 10, tenantMax: 0 } } } });
    for (const [k, v] of [['AUTHORING_PACKS_PER_HOUR', '0'], ['AUTHORING_SCAN_CONCURRENCY', '17'], ['AUTHORING_PACK_TIMEOUT_MS', '1000'], ['AUTHORING_PACK_MAX_BYTES', String(17 * 1024 * 1024)], ['AUTHORING_PACK_MAX_FILES', '5001'], ['AUTHORING_MEMBER_MAX', '4'], ['AUTHORING_DRAFTS_PER_INSTANCE', '51'], ['AUTHORING_DRAFT_RETENTION_DAYS', '0']] as const) {
      expect(check({ [k]: v })).toMatchObject({ ok: false, error: expect.stringContaining(k) });
    }
  });

  it('NFR-SEC-001 个人宿主密钥各不相同，配置重复即启动失败', () => {
    expect(check({}, { personalHostSecrets: { 'runtime-dsh-p1': 'same-secret-0123456', 'runtime-dsh-p2': 'same-secret-0123456' } })).toMatchObject({ ok: false, error: expect.stringContaining('secret of its own') });
    expect(check({}, { personalHostSecrets: { 'runtime-dsh-p1': 'x'.repeat(16), 'runtime-dsh-p2': 'p2'.repeat(8) } })).toMatchObject({ ok: false, error: expect.stringContaining('secret of its own') });
    expect(check({}, { personalHostSecrets: { 'runtime-dsh-p1': 'short', 'runtime-dsh-p2': 'p2'.repeat(8) } })).toMatchObject({ ok: false });
  });

  it('NFR-SEC-008 未设置允许开发形态时开发形态宿主不被使用', () => {
    expect(check({ PERSONAL_ALLOW_DEV_FORM: '1' })).toMatchObject({ ok: true, config: { personal: { allowDevForm: true } } });
    for (const v of ['0', 'true', 'yes']) expect(check({ PERSONAL_ALLOW_DEV_FORM: v })).toMatchObject({ ok: false, error: expect.stringContaining('PERSONAL_ALLOW_DEV_FORM') });
    // The pool side (a dev-form host is not usable without the flag) is in packages/core/test/runtime-pool.test.ts.
  });
});

describe('REQ-KER-011 夹具插件集的开启条件（规格 040 AC20）', () => {
  it('REQ-KER-011 未显式开启或生产配置下夹具来源拒绝启用', async () => {
    const { pluginFixturesOf } = await import('../src/config.ts');
    const ok = { PLUGIN_FIXTURES_ENABLED: '1', PERSONAL_ALLOW_DEV_FORM: '1', PLUGIN_FIXTURE_ASSIGNMENTS_FILE: '/a.json', PLUGIN_FIXTURE_MANIFEST: '/m.json' };
    expect(pluginFixturesOf({})).toBeUndefined();
    expect(pluginFixturesOf(ok)).toEqual({ assignmentsPath: '/a.json', manifestPath: '/m.json' });
    expect(pluginFixturesOf({ ...ok, PLUGIN_FIXTURES_ENABLED: 'true' })).toMatch(/only 1/);
    expect(pluginFixturesOf({ ...ok, PLUGIN_FIXTURES_ENABLED: undefined })).toMatch(/only 1/);
    expect(pluginFixturesOf({ ...ok, PERSONAL_ALLOW_DEV_FORM: undefined })).toMatch(/development form/);
    expect(pluginFixturesOf({ ...ok, PLUGIN_FIXTURE_MANIFEST: undefined })).toMatch(/required/);
    expect(pluginFixturesOf({ ...ok, NODE_ENV: 'staging' })).toMatch(/NODE_ENV/);
    // Security review M2: a production build (NODE_ENV=production) needs the separate development-build marker.
    expect(pluginFixturesOf({ ...ok, NODE_ENV: 'production' })).toMatch(/GULING_DEV_BUILD/);
    expect(pluginFixturesOf({ ...ok, NODE_ENV: 'production', GULING_DEV_BUILD: 'true' })).toMatch(/GULING_DEV_BUILD/);
    expect(pluginFixturesOf({ ...ok, NODE_ENV: 'production', GULING_DEV_BUILD: '1' })).toEqual({ assignmentsPath: '/a.json', manifestPath: '/m.json' });
  });
});

const read = (p: string) => (p === '/k' ? 'k'.repeat(40) : p === '/short' ? 'short' : noFiles());
describe('插件市场配置（规格 041 AC25）', () => {
  it('NFR-SEC-010 生产配置缺少标识格式即启动失败', () => {
    expect(marketConfigOf({ NODE_ENV: 'production', MARKET_PATH_HMAC_KEY_FILE: '/k' }, {}, read)).toEqual(expect.stringContaining('IDENTIFIER_FORMATS'));
    expect(marketConfigOf({ NODE_ENV: 'production', IDENTIFIER_FORMATS: 'none' }, {}, read)).toEqual(expect.stringContaining('MARKET_PATH_HMAC_KEY_FILE'));
    expect(marketConfigOf({ NODE_ENV: 'production', IDENTIFIER_FORMATS: 'none', MARKET_PATH_HMAC_KEY_FILE: '/short' }, {}, read)).toEqual(expect.stringContaining('32 bytes'));
    expect(marketConfigOf({ NODE_ENV: 'production', IDENTIFIER_FORMATS: '[{"name":"bad name","pattern":"x"}]', MARKET_PATH_HMAC_KEY_FILE: '/k' }, {}, read)).toEqual(expect.stringContaining('IDENTIFIER_FORMATS'));
    expect(marketConfigOf({ NODE_ENV: 'production', IDENTIFIER_FORMATS: 'none', MARKET_PATH_HMAC_KEY_FILE: '/k' }, {}, read)).toMatchObject({ identifierFormats: [], archiveMaxBytes: 67_108_864, vulndbMaxAgeDays: 30 });
    expect(marketConfigOf({ NODE_ENV: 'production', IDENTIFIER_FORMATS: 'none', MARKET_PATH_HMAC_KEY: 'x'.repeat(40) }, {}, read)).toEqual(expect.stringContaining('only accepted as a file'));
    // Development builds may omit both (a per-process key is generated); limits stay in range.
    expect(marketConfigOf({ NODE_ENV: 'production', GULING_DEV_BUILD: '1' }, {}, read)).toMatchObject({ identifierFormats: [] });
    expect(marketConfigOf({ MARKET_ARCHIVE_MAX_BYTES: String(64 * 1024 * 1024 + 1) }, {}, read)).toEqual(expect.stringContaining('MARKET_ARCHIVE_MAX_BYTES'));
    expect(marketConfigOf({ MARKET_REVOKE_SWEEP_S: '4' }, {}, read)).toEqual(expect.stringContaining('MARKET_REVOKE_SWEEP_S'));
    expect(marketConfigOf({ RUNTIME_HOSTS_INTAKE: 'runtime-dsh-pi=0.2.2-rc.1@http://runtime-dsh-pi:7070' }, {}, read)).toEqual(expect.stringContaining('secret'));
    expect(marketConfigOf({ RUNTIME_HOSTS_INTAKE: 'runtime-dsh-pi=0.2.2-rc.1@http://runtime-dsh-pi:7070' }, { personalHostSecrets: { 'runtime-dsh-pi': 's'.repeat(20) } }, read)).toMatchObject({ intakeHosts: [{ hostId: 'runtime-dsh-pi', kernelVersion: '0.2.2-rc.1', url: 'http://runtime-dsh-pi:7070' }] });
  });
});

const ref = (sha: string, name: string, fixture = false) => ({ sha256: sha.repeat(64), label: name, root: { name, version: '1.0.0' }, executableStatic: false, hasSkills: false, skills: [], packages: [], referenceRows: {}, ...(fixture ? { fixture: true } : { kernelVersions: ['1.0.0'] }) });
describe('有效插件集来源（规格 041 AC15）', () => {
  it('REQ-KER-011 生产配置只用安装表，夹具只在开发形态与安装表取并集', async () => {
    const { pluginFixturesOf } = await import('../src/config.ts');
    const { UnionPluginSet } = await import('@guling/core');
    // Production: no fixture source at all (refused when configured); the composition root then registers the install table only.
    expect(pluginFixturesOf({ NODE_ENV: 'production', PLUGIN_FIXTURES_ENABLED: '1', PERSONAL_ALLOW_DEV_FORM: '1', PLUGIN_FIXTURE_ASSIGNMENTS_FILE: '/a', PLUGIN_FIXTURE_MANIFEST: '/m' })).toEqual(expect.any(String));
    expect(pluginFixturesOf({ NODE_ENV: 'production' })).toBeUndefined();
    // Development: installs ∪ fixtures, by hash; a fixture with the same root package as an install yields.
    const logs: unknown[] = [];
    const union = new UnionPluginSet({ resolve: async () => [ref('a', '@x/a'), ref('b', '@x/b')], rowDisables: async () => [] }, { resolve: async () => [ref('b', '@x/b', true), ref('c', '@x/a', true), ref('d', '@x/d', true)], rowDisables: async () => [] }, (e) => logs.push(e));
    const set = await union.resolve('t', 'm', 's', 'clinical');
    expect(set.map((r) => r.root.name)).toEqual(['@x/a', '@x/b', '@x/d']);
    expect(set.find((r) => r.root.name === '@x/b')!.fixture).toBeUndefined();
    expect(logs).toHaveLength(1);
  });
});

describe('规格 044 数据插件运行器配置（server）', () => {
  const T = '11111111-1111-4111-8111-111111111111';
  const files: Record<string, string> = { '/ca': 'CA', '/cert': 'CERT', '/key': 'KEY' };
  const readFake = (f: string) => {
    if (files[f] === undefined) throw new Error('missing');
    return files[f]!;
  };
  const base = { DATA_RUNNERS: `data-runner-t1:${T}@https://data-runner-t1.data-run-t1:8443`, DATA_RUNNER_SUPERVISORS: 'data-runner-t1@http://data-runner-t1-sup:9300', DATA_RUNNER_CA_FILE: '/ca', DATA_RUNNER_CERT_FILE: '/cert', DATA_RUNNER_KEY_FILE: '/key', GULING_DEPLOYMENT: 'compose-dev', DATA_ALWAYS_DENY: '172.30.20.0/24,172.30.140.0/24' };
  const dataKeys = { dataRunnerKeys: { 'data-runner-t1': 'c'.repeat(32) }, dataSupervisorKeys: { 'data-runner-t1': 's'.repeat(32) } };

  it('REQ-DP-009 DATA_RUNNERS 格式、控制密钥只来自 OpenBao 与刷新 / 排空分钟数', async () => {
    const { dataConfigOf } = await import('../src/config.ts');
    expect(dataConfigOf({}, {}, readFake)).toBeUndefined();
    const ok = dataConfigOf(base, dataKeys, readFake);
    expect(ok).toMatchObject({ runners: [{ runnerId: 'data-runner-t1', tenantId: T }], keys: { 'data-runner-t1': 'c'.repeat(32) }, tls: { ca: 'CA', cert: 'CERT', key: 'KEY' }, deploymentDenied: ['172.30.20.0/24', '172.30.140.0/24'], refreshMinutes: 10, drainMinutes: 30 });
    expect(dataConfigOf({ ...base, DATA_RUNNERS: 'x:not-a-tenant@https://h' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_RUNNERS'));
    expect(dataConfigOf({ ...base, DATA_RUNNERS: `r1:${T}@http://h:8443` }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_RUNNERS'));
    expect(dataConfigOf(base, { ...dataKeys, dataRunnerKeys: { 'data-runner-t1': 'short' } }, read)).toEqual(expect.stringContaining('platform/server/data-runner/data-runner-t1'));
    // A control key in the environment refuses to start (OpenBao only).
    expect(dataConfigOf({ ...base, DATA_RUNNER_CONTROL_KEY: 'x' }, dataKeys, readFake)).toEqual(expect.stringContaining('OpenBao'));
    expect(dataConfigOf({ ...base, DATA_SOURCE_REFRESH_MINUTES: '0' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_SOURCE_REFRESH_MINUTES'));
    expect(dataConfigOf({ ...base, DATA_SANDBOX_DRAIN_MINUTES: '241' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_SANDBOX_DRAIN_MINUTES'));
    expect(dataConfigOf({ ...base, DATA_ALWAYS_DENY: 'everything-but-dsnet' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_ALWAYS_DENY'));
    expect(dataConfigOf({ ...base, DATA_RUNNER_SUPERVISORS: '' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_RUNNER_SUPERVISORS'));
  });

  it('REQ-DP-009 开发例外标记只在 GULING_DEPLOYMENT=compose-dev 时允许，否则拒绝启动', async () => {
    const { dataConfigOf } = await import('../src/config.ts');
    expect(dataConfigOf({ ...base, GULING_DEV_DATA_CARVEOUT: '1' }, dataKeys, readFake)).toMatchObject({ devCarveout: true });
    for (const d of ['compose-prod', 'k8s']) expect(dataConfigOf({ ...base, GULING_DEPLOYMENT: d, GULING_DEV_DATA_CARVEOUT: '1' }, dataKeys, readFake)).toEqual(expect.stringContaining('GULING_DEV_DATA_CARVEOUT'));
    expect(dataConfigOf({ ...base, GULING_DEPLOYMENT: undefined }, dataKeys, readFake)).toEqual(expect.stringContaining('GULING_DEPLOYMENT'));
    // Security review L4: a non-empty DATA_ALWAYS_DENY outside compose-dev and whenever the carve-out marker is set.
    expect(dataConfigOf({ ...base, GULING_DEPLOYMENT: 'k8s', DATA_ALWAYS_DENY: '' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_ALWAYS_DENY'));
    expect(dataConfigOf({ ...base, GULING_DEPLOYMENT: 'k8s', DATA_ALWAYS_DENY: undefined }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_ALWAYS_DENY'));
    expect(dataConfigOf({ ...base, GULING_DEV_DATA_CARVEOUT: '1', DATA_ALWAYS_DENY: '' }, dataKeys, readFake)).toEqual(expect.stringContaining('DATA_ALWAYS_DENY'));
    expect(dataConfigOf({ ...base, DATA_ALWAYS_DENY: '' }, dataKeys, readFake)).toMatchObject({ deploymentDenied: [] });
    // Even without runners the marker is refused outside compose-dev.
    expect(dataConfigOf({ GULING_DEPLOYMENT: 'k8s', GULING_DEV_DATA_CARVEOUT: '1' }, {}, readFake)).toEqual(expect.stringContaining('GULING_DEV_DATA_CARVEOUT'));
  });
});

describe('REQ-KER-003 执行者宿主配置检查（规格 024 AC21 / AC33）', () => {
  const env = { NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', RUNTIME_HOSTS: '0.2.2-rc.1=http://runtime-dsh:7070', MODEL_GATEWAY_URL: 'http://172.30.20.40:8090/v1', ...bus };
  const ex = { RUNTIME_HOSTS_EXECUTOR: '0.2.2-rc.1=http://runtime-dsh-exec:7070', RUNTIME_HOST_SUPERVISOR_EXECUTOR: 'http://172.30.120.20:7172' };
  const exSecrets = { ...secret, ...keys, runtimeHostSecretExecutor: 'e'.repeat(16), executorSupervisorKey: 'v'.repeat(16) };
  const check = (over: Record<string, string | undefined> = {}, secretsOver: Record<string, string | undefined> = {}) => validateConfig({ ...env, ...ex, ...over }, { ...exSecrets, ...secretsOver });

  it('REQ-KER-003 执行者宿主配置检查：独立地址、独立密钥、监督进程与池上限', () => {
    expect(check()).toMatchObject({ ok: true, config: { executor: { hosts: { '0.2.2-rc.1': 'http://runtime-dsh-exec:7070' }, hostSecret: 'e'.repeat(16), supervisor: { url: ex.RUNTIME_HOST_SUPERVISOR_EXECUTOR, key: 'v'.repeat(16) }, maxInstances: 2, idleMinutes: 10 } } });
    expect(check({ EXECUTOR_POOL_MAX_INSTANCES: '4', EXECUTOR_POOL_IDLE_MINUTES: '30' })).toMatchObject({ ok: true, config: { executor: { maxInstances: 4, idleMinutes: 30 } } });
    for (const bad of [{ EXECUTOR_POOL_MAX_INSTANCES: '0' }, { EXECUTOR_POOL_IDLE_MINUTES: '0' }, { RUNTIME_HOSTS_EXECUTOR: '0.2.2-rc.1=http://runtime-dsh:7070' }, { RUNTIME_HOSTS_EXECUTOR: '0.2.2-rc.9=http://runtime-dsh-exec:7070' }, { RUNTIME_HOST_SUPERVISOR_EXECUTOR: undefined }, { RUNTIME_HOST_SECRET_EXECUTOR: 'x'.repeat(16) }]) expect(check(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    expect(check({}, { runtimeHostSecretExecutor: undefined })).toMatchObject({ ok: false, error: expect.stringContaining('runtime-host-exec') });
    expect(check({}, { runtimeHostSecretExecutor: 'x'.repeat(16) })).toMatchObject({ ok: false, error: expect.stringContaining('differ') });
    expect(check({}, { executorSupervisorKey: 'e'.repeat(16) })).toMatchObject({ ok: false, error: expect.stringContaining('differ') });
    // Without an executor host there is no executor pool (createExecutor answers 503), never a fallback.
    const none = validateConfig(env, { ...secret, ...keys });
    expect(none.ok && none.config.executor).toBeUndefined();
    expect(validateConfig({ ...env, EXECUTOR_POOL_MAX_INSTANCES: '3' }, { ...secret, ...keys })).toMatchObject({ ok: false, error: expect.stringContaining('RUNTIME_HOSTS_EXECUTOR') });
  });
});
