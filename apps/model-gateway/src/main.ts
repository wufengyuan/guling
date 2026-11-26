#!/usr/bin/env node
// Model gateway entry point (spec 013, ADR-0020). Listens on the kernel network address only; the only service on the
// egress network. Every configuration error refuses to start.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { MODEL_TOKEN_KEY, ModelGatewayService, testRecorderFile, ModelKeySource, Supervisor, compileFormats, identifierFormatsDigest, parseDefaultLocal, parseDomainOnlyEgressOverride, parseEgressImages, parseModelBackends, parseSupervisorConfig, type ModelBackends } from '@guling/core';
import { Database, startCryptoSuite, PgAuditSink, PgHostRegistry, PgModelInstanceAuth, PgModelRouteSource, PgTurnWindow, PgUsageSink } from '@guling/db';
import { suiteFromEnv, verifiersFor, type CryptoSuite, type Sm2PublicKey } from '@guling/crypto';
import { CachedHostRegistry, personalListenerConfig, ValkeyNonceStore, type PersonalListenerConfig } from '@guling/relay-stamp';
import { connectSecrets, parseVersionedPems, RefreshingKeySet } from '@guling/secrets';
import { checkedAddresses, parseInDomainHosts } from './backend-address.ts';
import { listenGateway, providerNetwork, type Backends, type Listening } from './http.ts';
import { providerProbe } from './providers.ts';
import { listenInternal, peerVerifiers } from './internal.ts';
import { loadPlatformKeys } from './platform-keys.ts';
import { ScanPool } from './scan-pool.ts';
import { httpSupervisorBackend } from './supervisor-client.ts';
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
const production = env.NODE_ENV === 'production';
// Spec 022 AC1: model backends by name from MODEL_BACKENDS_FILE (shared with the server; replaces BACKENDS).
let modelBackends: ModelBackends;
let inDomainHosts: ReadonlySet<string>;
let defaultLocal: { backend: string; model: string };
let supervisorConfig: ReturnType<typeof parseSupervisorConfig>;
try {
  if (env.BACKENDS !== undefined) throw new Error('BACKENDS is replaced by MODEL_BACKENDS_FILE (spec 022)');
  const file = env.MODEL_BACKENDS_FILE;
  if (file === undefined || !file.startsWith('/')) throw new Error('MODEL_BACKENDS_FILE must be an absolute path');
  modelBackends = parseModelBackends(JSON.parse(readFileSync(file, 'utf8')), { production, allowSim: env.GULING_ALLOW_SIM_MODEL === '1', ...(env.GULING_DEPLOYMENT === undefined ? {} : { deployment: env.GULING_DEPLOYMENT }) });
  inDomainHosts = parseInDomainHosts(env.IN_DOMAIN_HOSTS);
  defaultLocal = parseDefaultLocal(json('DEFAULT_LOCAL'), modelBackends);
  supervisorConfig = parseSupervisorConfig(json('SUPERVISOR'), modelBackends, { production, ...(env.GULING_DEPLOYMENT === undefined ? {} : { deployment: env.GULING_DEPLOYMENT }) });
} catch (error) {
  fail(String((error as Error).message));
}
// Prototype period: the development-only domain-only egress override (compose-dev + dev build only; else refuse to start).
let domainOnlyEgressOverride: boolean;
try {
  domainOnlyEgressOverride = parseDomainOnlyEgressOverride(env);
} catch (error) {
  fail(String((error as Error).message));
}
// Spec 052: whether inline images may go to egress backends (allow only on compose-dev unless set; else refuse to start).
let egressImages: boolean;
try {
  egressImages = parseEgressImages(env);
} catch (error) {
  fail(String((error as Error).message));
}
if (egressImages) log({ level: 'alert', event: 'model-gateway.egress-images', detail: 'inline images may go to egress backends; rules and review cannot read images (audited with count and sizes only)', deployment: env.GULING_DEPLOYMENT ?? null });
// Security review M1 (override): with the scripted supervisor only the identifier rules really filter — synthetic data only.
if (domainOnlyEgressOverride) log({ level: 'alert', event: 'model-gateway.domain-only-override', detail: 'domain-only and authoring instances may use egress catalog models (reviewed, audited egress.domain-only-override; local compose only; synthetic data only, never with a real data source connected)', supervisorKind: modelBackends.get(supervisorConfig.backend)?.kind, ...(modelBackends.get(supervisorConfig.backend)?.kind === 'sim' ? { warning: 'scripted supervisor: only IDENTIFIER_FORMATS and built-in rules filter egress' } : {}) });
// Security review M1: the local compose stack's relaxations (sim supervisor, plain-http egress backends) are announced.
if (env.GULING_DEPLOYMENT === 'compose-dev') log({ level: 'alert', event: 'model-gateway.compose-dev', detail: 'sim supervisor and plain-http backends allowed (local compose only)', supervisor: modelBackends.get(supervisorConfig.backend)?.kind });
// Security review H3: every in-domain backend must resolve only to in-domain addresses — else refuse to start.
for (const [name, b] of modelBackends) {
  if (b.egress) continue;
  try {
    await checkedAddresses(new URL(b.url).hostname, inDomainHosts);
  } catch (error) {
    fail(`backend ${name}: ${(error as Error).message}`);
  }
}
const intEnv = (name: string, fallback: number, min: number, max: number): number => {
  const v = Number(env[name] ?? fallback);
  if (!Number.isInteger(v) || v < min || v > max) fail(`${name} must be an integer ${min}–${max}`);
  return v;
};
const egressDeadlineMs = intEnv('SUPERVISOR_EGRESS_DEADLINE_MS', 5000, 100, 60_000);
const toolDeadlineMs = intEnv('SUPERVISOR_TOOL_DEADLINE_MS', 15_000, 100, 60_000);
const scanWorkers = intEnv('EGRESS_SCAN_WORKERS', 2, 1, 16);
const backends: Backends = Object.fromEntries([...modelBackends].map(([name, b]) => [name, { url: b.url, ...(b.egress ? {} : { inDomain: { allow: inDomainHosts } }), ...(b.caFile === undefined ? {} : { ca: readFileSync(b.caFile, 'utf8') }) }]));
// Spec 022 AC2: `auth: platform` backend keys, read once at start-up (memory only); any failure refuses to start.
let platformKeys: Map<string, string>;
try {
  platformKeys = await loadPlatformKeys(modelBackends, (path) => secrets.read('platform', path, 'api_key'));
} catch (error) {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'backend-key', backend: (error as { backend?: string }).backend });
  process.exit(1);
}
// Spec 022 AC3 (N1): the deployment canary seed (written by the bootstrap at installation); missing → refuse to start.
let canarySeed: Buffer;
try {
  const hex = await secrets.read('platform', 'model-gateway/canary-seed', 'seed');
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('bad seed');
  canarySeed = Buffer.from(hex, 'hex');
} catch {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'canary-seed' });
  process.exit(1);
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
// Spec 022 AC3: one supervisor client per gateway (in-domain, pinned); AC9: the rule worker pool.
const supervisorBackend = modelBackends.get(supervisorConfig.backend)!;
const supervisor = new Supervisor({
  backend: httpSupervisorBackend({ url: supervisorBackend.url, model: supervisorConfig.model, allow: inDomainHosts, ...(supervisorBackend.caFile === undefined ? {} : { ca: readFileSync(supervisorBackend.caFile, 'utf8') }), ...(platformKeys.has(supervisorConfig.backend) ? { apiKey: platformKeys.get(supervisorConfig.backend)! } : {}) }),
  canarySeed,
  suite,
  concurrency: supervisorConfig.concurrency,
  callTimeoutMs: supervisorConfig.callTimeoutMs,
  log,
});
// Unreachable at start-up: the gateway starts and warns; reviews fail (refused) until it answers (edge case 8).
void supervisor.calibrate().then((ms) => log({ event: 'supervisor.calibrated', ms: Math.round(ms) }), (error: unknown) => log({ level: 'warn', event: 'supervisor.unavailable', reason: (error as { reason?: string }).reason ?? 'backend' }));
const scanPool = new ScanPool({ formats: json('IDENTIFIER_FORMATS', '[]'), workers: scanWorkers, log });
// Spec 054: tenant providers — plain http and private addresses only on the local compose stack (synthetic data only).
// Security review M4: never just because of compose-dev (the remote demo is internet-facing) — an explicit local opt-in.
if (env.GULING_DEV_PROVIDER_PRIVATE !== undefined && env.GULING_DEV_PROVIDER_PRIVATE !== '' && env.GULING_DEV_PROVIDER_PRIVATE !== '0' && (env.GULING_DEV_PROVIDER_PRIVATE !== '1' || env.GULING_DEPLOYMENT !== 'compose-dev')) fail('GULING_DEV_PROVIDER_PRIVATE=1 is allowed only with GULING_DEPLOYMENT=compose-dev (0 or unset otherwise)');
const composeDev = env.GULING_DEPLOYMENT === 'compose-dev' && env.GULING_DEV_PROVIDER_PRIVATE === '1';
providerNetwork.allowPrivate = composeDev;
const modelKeys = new ModelKeySource({ read: (path) => secrets.read('kv', path, 'apiKey') });
const routes = new PgModelRouteSource(db);
let svc: ModelGatewayService;
try {
  svc = new ModelGatewayService({
    suite,
    tokenKeys: (v) => tokenKeys.get(v),
    refreshTokenKeys: () => tokenKeys.refreshEarly(),
    ...(sm2TokenKeys === undefined ? {} : { sm2TokenKeys: (v: number) => sm2TokenKeys.get(v), refreshSm2TokenKeys: () => sm2TokenKeys.refreshEarly() }),
    modelKeys,
    instances: new PgModelInstanceAuth(db, grace),
    routes,
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats(json('IDENTIFIER_FORMATS', '[]')),
    backends: new Map([...modelBackends].map(([name, b]) => [name, { egress: b.egress, auth: b.auth, kind: b.kind, ...(b.imageInput === true ? { imageInput: true } : {}) }])),
    platformKeys,
    supervisor,
    supervisorInfo: { kind: modelBackends.get(supervisorConfig.backend)!.kind, model: supervisorConfig.model },
    egressDeadlineMs,
    scanOffload: (texts) => scanPool.scan(texts),
    aliasKey: randomBytes(32),
    egressEnabled,
    devProviderUrls: composeDev,
    domainOnlyEgressOverride,
    egressImages,
    defaultLocal,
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
// Spec 023 AC18 (M3): the leak run's inbound recorder (before EgressGuard); any setting outside the compose-dev isolation
// profile refuses to start.
const recordFile = testRecorderFile(env);
const listeners: Listening[] = [await listenGateway(svc, backends, port, env.MODEL_GATEWAY_HOST ?? '127.0.0.1', log, { guard: new ListenerGuard('production', classes, { log }), identifierFormatsSha256: formatsSha256 })];
if (npHost !== undefined) listeners.push(await listenGateway(svc, backends, port, npHost, log, { guard: new ListenerGuard('nonprod', classes, { log }), identifierFormatsSha256: formatsSha256 }));
if (personal !== undefined) {
  const registry = new CachedHostRegistry(new PgHostRegistry(db));
  const nonces = new ValkeyNonceStore(personal.valkey);
  const guard = new ListenerGuard('personal', classes, { log });
  const turns = new PgTurnWindow(db, grace);
  const record = recordFile === undefined ? undefined : (e: Record<string, unknown>) => appendFileSync(recordFile, `${JSON.stringify(e)}\n`);
  if (recordFile !== undefined) log({ level: 'warn', event: 'test-recorder.enabled', file: recordFile });
  for (const host of personal.bind) listeners.push(await listenPersonal(svc, backends, { host, port: personal.port, tls: personal.tls, hosts: personal.hosts, registry, nonces, audit: new PgAuditSink(db), guard, log, turns, stampVersions: verifiersFor(suite).stampVersions, ...(record === undefined ? {} : { record }) }));
  if (authoring !== undefined) {
    const aguard = new ListenerGuard('authoring', classes, { log });
    for (const host of authoring.bind) listeners.push(await listenPersonal(svc, backends, { host, port: authoring.port, tls: authoring.tls, hosts: authoring.hosts, hostClasses: ['personal-nonprod'], registry, nonces, audit: new PgAuditSink(db), guard: aguard, log, turns, stampVersions: verifiersFor(suite).stampVersions }));
  }
}
// Spec 022 AC6: the internal review listener on the app network address only (every kernel-side listener 404s
// /internal/*). Peer public keys from OpenBao, replaced as a whole every 60 s; a missing entry refuses every request.
const internalHost = env.MODEL_GATEWAY_INTERNAL_HOST;
if (internalHost !== undefined) {
  if (internalHost === '' || internalHost === (env.MODEL_GATEWAY_HOST ?? '127.0.0.1') || internalHost === npHost || (personal?.bind ?? []).includes(internalHost) || (authoring?.bind ?? []).includes(internalHost)) fail('MODEL_GATEWAY_INTERNAL_HOST must be the app network address, different from every kernel listener');
  const fieldNames = suite.serviceTokenAlg === 'SM2SM3' ? ['sm2', 'serverSm2'] : ['ed25519', 'serverEd25519'];
  let peerFields: Record<string, string> | undefined;
  const loadPeers = async () => {
    const next: Record<string, string> = {};
    for (const f of fieldNames) next[f] = await secrets.read('platform', 'model-gateway/peer-public-keys', f);
    peerFields = next;
  };
  try {
    await loadPeers();
  } catch {
    log({ level: 'fatal', event: 'secrets.unavailable', category: 'peer-public-keys' });
    process.exit(1);
  }
  setInterval(() => void loadPeers().catch(() => log({ level: 'warn', event: 'secrets.refresh-failed', category: 'peer-public-keys' })), 60_000).unref();
  listeners.push(await listenInternal({ host: internalHost, port: intEnv('MODEL_GATEWAY_INTERNAL_PORT', 8094, 1, 65_535), svc, supervisor, instances: new PgModelInstanceAuth(db, grace), verifiers: peerVerifiers(suite, () => peerFields), audit: new PgAuditSink(db), toolDeadlineMs, log,
    providers: providerProbe({ routes, keys: modelKeys, platformKeys, backends, meta: new Map([...modelBackends].map(([name, b]) => [name, { egress: b.egress, auth: b.auth }])), egressEnabled, dev: composeDev, log }) }));
}
log({ event: 'model-gateway.ready', urls: listeners.map((l) => l.url), backends: [...modelBackends.keys()] });
const shutdown = () => void Promise.all(listeners.map((l) => l.close())).then(() => scanPool.close()).then(() => supervisor.close()).then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
