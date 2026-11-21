#!/usr/bin/env node
// Model gateway entry point (spec 013, ADR-0020). Listens on the kernel network address only; the only service on the
// egress network. Every configuration error refuses to start.
import { createHash } from 'node:crypto';
import { MODEL_TOKEN_KEY, ModelGatewayService, ModelKeySource, compileFormats, identifierFormatsDigest } from '@guling/core';
import { Database, startCryptoSuite, PgAuditSink, PgHostRegistry, PgModelInstanceAuth, PgModelRouteSource, PgTurnWindow, PgUsageSink } from '@guling/db';
import { suiteFromEnv, verifiersFor, type CryptoSuite, type Sm2PublicKey } from '@guling/crypto';
import { CachedHostRegistry, personalListenerConfig, ValkeyNonceStore, type PersonalListenerConfig } from '@guling/relay-stamp';
import { connectSecrets, parseVersionedPems, RefreshingKeySet } from '@guling/secrets';
import { listenGateway, type Backends, type Listening } from './http.ts';
import { ListenerGuard, PgInstanceClassSource } from './listener-class.ts';
import { listenPersonal } from './personal.ts';

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
const json = (name: string, fallback?: string): unknown => {
  try {
    return JSON.parse(env[name] ?? fallback ?? '');
  } catch {
    fail(`${name} must be JSON`);
  }
};

// Spec 021: the suite first (step 4.3c part 1: GULING_CRYPTO=sm is refused, crypto.sm-not-enabled).
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', error: (error as Error).message });
  process.exit(1);
}
// Spec 039 design 7: personal listeners (mTLS + relay stamps). Checked before anything else starts.
let personal: PersonalListenerConfig | undefined;
let authoring: PersonalListenerConfig | undefined;
try {
  personal = personalListenerConfig(env, 'MODEL_GATEWAY_HOSTS_P', 'MODEL_GATEWAY_PORT_P', 8093);
  // Spec 043 AC2: the authoring listener on kernel-pn1 (non-production personal hosts and authoring instances only).
  authoring = personalListenerConfig(env, 'MODEL_GATEWAY_HOSTS_PN', 'MODEL_GATEWAY_PORT_P', 8093, 'personal-nonprod');
} catch (error) {
  fail(String((error as Error).message));
}
// Spec 019: every secret comes from OpenBao (AppRole bound to this service's address); none is mounted as a file.
const secrets = await connectSecrets(env, log);
// guling-model-token public keys only (the gateway can verify, never sign), replaced as a whole every 60 s.
const tokenKeys = new RefreshingKeySet(() => secrets.publicKeys(MODEL_TOKEN_KEY), { log });
try {
  await tokenKeys.start();
} catch {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'transit-keys' });
  process.exit(1);
}
// Spec 021 AC11 (sm): the glm4_ SM2 public keys from the gateway's own subtree (written by secrets:init-sm / rotate),
// replaced as a whole every 60 s like the Transit set; the Ed25519 set stays for the 24-hour glm3_ transition.
let sm2TokenKeys: RefreshingKeySet<Sm2PublicKey> | undefined;
try {
  if (suite.modelToken.keyAlg === 'sm2') {
    sm2TokenKeys = new RefreshingKeySet<Sm2PublicKey>(
      async () => parseVersionedPems(await secrets.read('platform', 'model-gateway/model-token-sm2-public', 'publicKeysPem'), await secrets.read('platform', 'model-gateway/model-token-sm2-public', 'versions')),
      { log, convert: (k) => k as Sm2PublicKey },
    );
    await sm2TokenKeys.start();
  }
} catch {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'model-token-sm2' });
  process.exit(1);
}
const databaseUrl = env.DATABASE_URL;
if (databaseUrl === undefined || !/^postgres:\/\/guling_gateway@[^:/]+(:\d+)?\/guling$/.test(databaseUrl)) fail('DATABASE_URL must be postgres://guling_gateway@<host>[:port]/guling (no password: it comes from OpenBao)');
const backends = json('BACKENDS') as Record<string, { url: string; egress: boolean }>;
const production = env.NODE_ENV === 'production';
for (const [name, b] of Object.entries(backends ?? {})) {
  if (!['sim', 'ollama', 'deepseek', 'openai-compatible'].includes(name)) fail(`unknown backend ${name}`);
  // Whether a backend is outside the domain is a deployment fact the gateway must be told (spec 013 AC4).
  if (typeof b.egress !== 'boolean') fail(`backend ${name}: egress (true / false) is required`);
  // Kept consistent with the console's "possibly egress" rule: sim and ollama are in-domain kinds.
  if ((name === 'sim' || name === 'ollama') && b.egress) fail(`backend ${name} runs in the domain: declare it egress: false (use openai-compatible for remote endpoints)`);
  if (name === 'sim' && production && env.GULING_ALLOW_SIM_MODEL !== '1') fail('the scripted model (sim) is refused in production (set GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)');
  try {
    const u = new URL(b.url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error();
  } catch {
    fail(`backend ${name}: url must be a plain http(s) URL`);
  }
}
// Strict: only unset, "true" or "false" (a typo must not silently leave egress on, security review M3).
if (env.EGRESS_ENABLED !== undefined && env.EGRESS_ENABLED !== 'true' && env.EGRESS_ENABLED !== 'false') fail('EGRESS_ENABLED must be true or false');
const egressEnabled = env.EGRESS_ENABLED !== 'false';
// Spec 040 AC14: MODEL_TURN_GRACE_SECONDS (0–300, default 30; T001 E1).
const grace = Number(env.MODEL_TURN_GRACE_SECONDS ?? 30);
if (!Number.isInteger(grace) || grace < 0 || grace > 300) fail('MODEL_TURN_GRACE_SECONDS must be an integer 0–300');
const db = new Database({ appUrl: databaseUrl, password: () => secrets.current('guling-gateway'), onAuthFailure: () => secrets.refresh('guling-gateway') });
try {
  await db.platformQuery('select 1', []);
} catch (error) {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'database', code: (error as { code?: string }).code });
  process.exit(1);
}
// Spec 021 AC1 / AC13: suite, self-test, platform record, 60-second re-read; refuse otherwise.
try {
  await startCryptoSuite(db, env, {
    log,
    provider: (env.GULING_CRYPTO ?? 'intl') === 'sm' ? 'soft' : 'transit',
    onMismatch: (error) => {
      log({ level: 'alert', event: 'crypto.suite-mismatch', error: error.message });
      process.exit(1);
    },
  });
} catch (error) {
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-mismatch', error: (error as Error).message });
  process.exit(1);
}
let svc: ModelGatewayService;
try {
  svc = new ModelGatewayService({
    suite,
    tokenKeys: (v) => tokenKeys.get(v),
    refreshTokenKeys: () => tokenKeys.refreshEarly(),
    ...(sm2TokenKeys === undefined ? {} : { sm2TokenKeys: (v: number) => sm2TokenKeys.get(v), refreshSm2TokenKeys: () => sm2TokenKeys.refreshEarly() }),
    modelKeys: new ModelKeySource({ read: (path) => secrets.read('kv', path, 'apiKey') }),
    instances: new PgModelInstanceAuth(db, grace),
    routes: new PgModelRouteSource(db),
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats(json('IDENTIFIER_FORMATS', '[]')),
    backends: new Map(Object.entries(backends).map(([name, b]) => [name, { egress: b.egress }])),
    egressEnabled,
    defaultLocal: json('DEFAULT_LOCAL') as { backend: string; model: string },
    log,
  });
} catch (error) {
  fail(String(error));
}
// Spec 038 design 8 / 9: one listener per kernel network, bound by address (kernel .40 and kernel-np .40, same port).
// Each checks that the calling instance's class (kernel_instances.trial) matches its own.
const classes = new PgInstanceClassSource(db);
const port = Number(env.MODEL_GATEWAY_PORT ?? 8090);
const npHost = env.MODEL_GATEWAY_HOST_NP;
if (npHost !== undefined && (npHost === '' || npHost === (env.MODEL_GATEWAY_HOST ?? '127.0.0.1'))) fail('MODEL_GATEWAY_HOST_NP must be the kernel-np address, different from MODEL_GATEWAY_HOST');
const formatsSha256 = identifierFormatsDigest(json('IDENTIFIER_FORMATS', '[]'), (t) => createHash('sha256').update(t).digest('hex'));
const listeners: Listening[] = [await listenGateway(svc, backends as Backends, port, env.MODEL_GATEWAY_HOST ?? '127.0.0.1', log, { guard: new ListenerGuard('production', classes, { log }), identifierFormatsSha256: formatsSha256 })];
if (npHost !== undefined) listeners.push(await listenGateway(svc, backends as Backends, port, npHost, log, { guard: new ListenerGuard('nonprod', classes, { log }), identifierFormatsSha256: formatsSha256 }));
if (personal !== undefined) {
  const registry = new CachedHostRegistry(new PgHostRegistry(db));
  const nonces = new ValkeyNonceStore(personal.valkey);
  const guard = new ListenerGuard('personal', classes, { log });
  const turns = new PgTurnWindow(db, grace);
  for (const host of personal.bind) listeners.push(await listenPersonal(svc, backends as Backends, { host, port: personal.port, tls: personal.tls, hosts: personal.hosts, registry, nonces, audit: new PgAuditSink(db), guard, log, turns, stampVersions: verifiersFor(suite).stampVersions }));
  if (authoring !== undefined) {
    const aguard = new ListenerGuard('authoring', classes, { log });
    for (const host of authoring.bind) listeners.push(await listenPersonal(svc, backends as Backends, { host, port: authoring.port, tls: authoring.tls, hosts: authoring.hosts, hostClasses: ['personal-nonprod'], registry, nonces, audit: new PgAuditSink(db), guard: aguard, log, turns, stampVersions: verifiersFor(suite).stampVersions }));
  }
}
log({ event: 'model-gateway.ready', urls: listeners.map((l) => l.url), backends: Object.keys(backends) });
const shutdown = () => void Promise.all(listeners.map((l) => l.close())).then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
