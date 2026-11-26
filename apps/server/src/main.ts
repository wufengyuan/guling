#!/usr/bin/env node
// Composition root of the server.
import { MODEL_TOKEN_KEY, parseDomainOnlyEgressOverride, startDekMaintenance } from '@guling/core';
import { allTenantIds, backfillIdentityState, startCryptoSuite } from '@guling/db';
import { suiteFromEnv, verifiersFor, type CryptoSuite } from '@guling/crypto';
import { connectSecrets, ProviderDekWrapper, ProviderTenantHmac, RefreshingKeySet, requiredSecret, SoftSmProvider, softKekGate } from '@guling/secrets';
import { buildApp } from './app.ts';
import { auditPublicKeys, sm2AuditPublicKeys, type AuditKeySet } from './audit-keys.ts';
import { composeServices } from './composition.ts';
import { buildInternalApp } from './internal.ts';
import { dataRunnerIds, oidcSecretRefs, personalHostsOf, pluginRunnerIds, validateConfig } from './config.ts';
import { HttpSupervisorClient } from './supervisor-client.ts';

const env = process.env;
const bootLog = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), service: 'server', ...e }));
// Spec 019: AppRole bound to the server's address; every secret from OpenBao (`platform/server/*`, Transit), none mounted.
for (const name of ['DATABASE_URL_APP', 'DATABASE_URL_APP_FILE', 'SERVER_SIGNING_KEY_FILE', 'DATA_PLANE_PUBLIC_KEY_FILE', 'RUNTIME_HOST_SECRET_FILE', 'AUDIT_PUBLIC_KEYS_FILE']) {
  if (env[name] !== undefined) {
    console.error(`${name} is retired: the server reads its secrets from OpenBao (spec 019)`);
    process.exit(1);
  }
}
const databaseUrl = env.DATABASE_URL ?? '';
if (!/^postgres:\/\/guling_app@[^:/@]+(:\d+)?\/guling$/.test(databaseUrl)) {
  console.error('DATABASE_URL must be postgres://guling_app@<host>[:port]/guling (no password: it comes from OpenBao)');
  process.exit(1);
}
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  // Step 4.3c part 1: GULING_CRYPTO=sm is refused here (crypto.sm-not-enabled), before any secret is read.
  console.error(JSON.stringify({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', error: (error as Error).message }));
  process.exit(1);
}
// Spec 021 AC9: the sm suite's software KEKs need the explicit gate (refused in production without the risk acceptance).
if (suite.columnAlg === 2) {
  try {
    softKekGate(env, bootLog);
  } catch (error) {
    console.error(JSON.stringify({ level: 'fatal', event: 'crypto.soft-kek-refused', error: (error as Error).message }));
    process.exit(1);
  }
}
const secrets = await connectSecrets(env, bootLog);
// sm: the CryptoProvider (software: KV entries in platform/server/*; creates the columns KEK and the instruction HMAC key).
const provider = suite.columnAlg === 2 ? new SoftSmProvider({ kv: secrets.softKv(), creates: ['columns', 'instructions'], log: bootLog }) : undefined;
const platform = (path: string, field: string) => requiredSecret(secrets, 'platform', path, field, bootLog);
const oidcClientSecrets = new Map<string, string>();
for (const r of oidcSecretRefs(env)) oidcClientSecrets.set(r.ref, await platform(r.path, r.field));
const withOidc = (env.OIDC_PROVIDERS ?? '').trim() !== '' && (env.OIDC_PROVIDERS ?? '').trim() !== '[]';
let auditKeys: AuditKeySet;
try {
  auditKeys = await auditPublicKeys(secrets);
  // Spec 021 AC7: under sm the SM2 checkpoint keys (written by secrets:init-sm next to the archiver's) verify too.
  if (suite.checkpoint.sigAlg === 'SM2') auditKeys = { ...auditKeys, bundle: auditKeys.bundle + (await sm2AuditPublicKeys(secrets)) };
} catch {
  bootLog({ level: 'fatal', event: 'secrets.unavailable', category: 'audit-keys' });
  process.exit(1);
}
// guling-model-token: the server signs through Transit and checks each result with the published key (spec 019 AC6).
const modelTokenKeys = new RefreshingKeySet(() => secrets.publicKeys(MODEL_TOKEN_KEY), { log: bootLog });
try {
  await modelTokenKeys.start();
} catch {
  bootLog({ level: 'fatal', event: 'secrets.unavailable', category: 'transit-keys' });
  process.exit(1);
}
// Spec 038 design 8: the nonprod runtime host's secret and its supervisor's key, only when that host is configured.
const withNonprod = (env.RUNTIME_HOSTS_NONPROD ?? '').trim() !== '';
// Spec 024 AC21 / AC33: the executor host's secret and its supervisor's key, only when that host is configured.
const withExecutor = (env.RUNTIME_HOSTS_EXECUTOR ?? '').trim() !== '';
// Spec 039 design 9: one secret and one supervisor key per personal host.
const personalHostIds = personalHostsOf(env.RUNTIME_HOSTS_PERSONAL).map((h) => h.hostId).filter((id) => /^[a-z0-9][a-z0-9-]{2,62}$/.test(id));
// Spec 043 AC2: non-production personal hosts (authoring instances) have their own secrets (platform/server/runtime-host-pn/<id>).
const authoringHostIds = personalHostsOf(env.RUNTIME_HOSTS_AUTHORING).map((h) => h.hostId).filter((id) => /^[a-z0-9][a-z0-9-]{2,62}$/.test(id));
// Spec 041: intake hosts (HOST_CLASS=intake) have their own secret under the same path; no supervisor key on the server.
const intakeHostIds = personalHostsOf(env.RUNTIME_HOSTS_INTAKE).map((h) => h.hostId).filter((id) => /^[a-z0-9][a-z0-9-]{2,62}$/.test(id));
// Spec 038 design 4: one control key per runner and one key per supervisor (OpenBao), read only with plugins enabled.
const pluginIds = env.PLUGINS_ENABLED === '1' ? pluginRunnerIds(env) : [];
const pluginRunnerKeys: Record<string, string> = {};
const pluginSupervisorKeys: Record<string, string> = {};
for (const id of pluginIds) {
  pluginRunnerKeys[id] = await platform(`server/plugin-runner/${id}`, 'secret');
  pluginSupervisorKeys[id] = await platform(`server/plugin-supervisor/${id}`, 'secret');
}
// Spec 044 design 6: one control key per data runner and one key per its supervisor (OpenBao), read only with DATA_RUNNERS.
const dataIds = dataRunnerIds(env);
const dataRunnerKeys: Record<string, string> = {};
const dataSupervisorKeys: Record<string, string> = {};
for (const id of dataIds) {
  dataRunnerKeys[id] = await platform(`server/data-runner/${id}`, 'secret');
  dataSupervisorKeys[id] = await platform(`server/plugin-supervisor/${id}`, 'secret');
}
const checked = validateConfig(env, {
  runtimeHostSecret: await platform('server/runtime-host', 'secret'),
  ...(personalHostIds.length + intakeHostIds.length > 0
    ? {
        personalHostSecrets: Object.fromEntries(await Promise.all([...[...personalHostIds, ...intakeHostIds].map(async (id) => [id, await platform(`server/runtime-host-p/${id}`, 'secret')] as const), ...authoringHostIds.map(async (id) => [id, await platform(`server/runtime-host-pn/${id}`, 'secret')] as const)])),
        personalSupervisorKeys: Object.fromEntries(await Promise.all([...personalHostIds, ...authoringHostIds].map(async (id) => [id, await platform(`server/plugin-supervisor/${id}`, 'secret')] as const))),
      }
    : {}),
  ...(withNonprod ? { runtimeHostSecretNonprod: await platform('server/runtime-host-np', 'secret'), nonprodSupervisorKey: await platform('server/plugin-supervisor/runtime-dsh-np', 'secret') } : {}),
  ...(withExecutor ? { runtimeHostSecretExecutor: await platform('server/runtime-host-exec', 'secret'), executorSupervisorKey: await platform('server/plugin-supervisor/runtime-dsh-exec', 'secret') } : {}),
  // Spec 021 AC11: the sm suite signs and verifies service tokens with SM2 (written by secrets:init-sm).
  serverSigningKey: await platform(suite.serviceTokenAlg === 'SM2SM3' ? 'server/service-token-sm2' : 'server/service-token', 'privateKeyPem'),
  // Spec 041: the intake's path HMAC key (absent in OpenBao: development builds generate one per process).
  marketPathHmacKey: await secrets.read('platform', 'server/market-path-hmac', 'key').catch(() => undefined),
  dataPlanePublicKey: await platform('server/peer-keys', suite.serviceTokenAlg === 'SM2SM3' ? 'dataPlaneSm2PublicKeyPem' : 'dataPlanePublicKeyPem'),
  auditPublicKeys: auditKeys.bundle,
  ...(pluginIds.length > 0 ? { pluginRunnerKeys, pluginSupervisorKeys } : {}),
  ...(dataIds.length > 0 ? { dataRunnerKeys, dataSupervisorKeys } : {}),
  ...(withOidc ? { oidcStateKey: await platform('server/oidc-keys', 'stateKey'), oidcSubjectKey: await platform('server/oidc-keys', 'subjectKey') } : {}),
  oidcClientSecrets,
}, undefined, verifiersFor(suite).checkpointSigAlgs);
if (!checked.ok) {
  console.error(checked.error);
  process.exit(1);
}
const { config } = checked;

let log: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps, columnKeys, runnerPool } = composeServices(
  { appUrl: databaseUrl, password: () => secrets.current('guling-app'), onAuthFailure: () => secrets.refresh('guling-app') },
  {
    hosts: config.hosts,
    hostSecret: config.hostSecret,
    modelGatewayUrl: config.modelGatewayUrl,
    modelTokens: {
      // Spec 021 (sm): glm4_ through the provider (KV server/model-token-sm2), verified with its published key set.
      ...(provider !== undefined ? { sm2: { sign: (id: Uint8Array, message: Uint8Array) => provider.sm2Sign('model-token', id, message), publicKey: async (v: number) => (await provider.sm2PublicKeys('model-token')).get(v) } } : {}),
      sign: (message) => secrets.sign(MODEL_TOKEN_KEY, message),
      publicKey: async (version) => modelTokenKeys.get(version) ?? (await modelTokenKeys.refresh(), modelTokenKeys.all().get(version)),
    },
    // Spec 020: both KEKs of a new tenant (columns and handles); DEK version 1 follows on first use or maintenance.
    // Spec 021 (sm): the columns KEK and the instruction HMAC key (the data plane creates its handles KEK itself).
    tenantKeys: {
      create: async (tenantId) => {
        if (provider !== undefined) return provider.createTenantKeys(tenantId, 'columns');
        await secrets.createTenantKey(tenantId);
        await secrets.createHandlesKey(tenantId);
      },
    },
    envelope: provider !== undefined ? { columns: new ProviderDekWrapper(provider, 'columns'), hmac: new ProviderTenantHmac(provider) } : { columns: secrets.dekWrapper('columns'), hmac: secrets.tenantHmac() },
    suite,
    workspaceRoot: config.workspaceRoot,
    approvalTimeouts: config.approvalTimeouts,
    presets: config.presets,
    launchTimeoutMs: config.launchTimeoutMs,
    nonprodCrashCooldownMinutes: config.nonprodCrashCooldownMinutes,
    // Trial instances run only on the nonprod host (ADR-0043); without it they are 503 trial-unavailable.
    ...(config.nonprod === undefined
      ? {}
      : {
          nonprod: {
            hosts: config.nonprod.hosts,
            hostSecret: config.nonprod.hostSecret,
            modelGatewayUrl: config.nonprod.modelGatewayUrl,
            toolBusUrl: config.nonprod.toolBusUrl,
            supervisor: new HttpSupervisorClient(config.nonprod.supervisor.url, config.nonprod.supervisor.key),
          },
        }),
    // Spec 024: executors only on the tenant-pinned executor host; without it createExecutor answers 503.
    ...(config.executor === undefined
      ? {}
      : { executor: { hosts: config.executor.hosts, hostSecret: config.executor.hostSecret, supervisor: new HttpSupervisorClient(config.executor.supervisor.url, config.executor.supervisor.key), maxInstances: config.executor.maxInstances, idleMinutes: config.executor.idleMinutes } }),
    ...(config.personal === undefined
      ? {}
      : {
          personal: {
            hosts: config.personal.hosts.map((h) => ({ hostId: h.hostId, kernelVersion: h.kernelVersion, url: h.url.replace(/\/+$/, ''), secret: h.secret, supervisor: new HttpSupervisorClient(h.supervisor.url, h.supervisor.key), ...(h.hostClass === undefined ? {} : { hostClass: h.hostClass }) })),
            authoring: config.personal.authoring,
            startTimeoutMs: config.personal.startTimeoutMs,
            tenantMaxDefault: config.personal.tenantMaxDefault,
            diskQuotaDefaultMiB: config.personal.diskQuotaDefaultMiB,
            allowDevForm: config.personal.allowDevForm,
            prepareTimeoutMs: config.personal.prepareTimeoutMs,
            kernelPermissionTimeoutS: config.personal.kernelPermissionTimeoutS,
            skillIndexCacheS: config.personal.skillIndexCacheS,
            skillContentMaxBytes: config.personal.skillContentMaxBytes,
            ...(config.personal.pluginFixtures === undefined ? {} : { pluginFixtures: config.personal.pluginFixtures }),
          },
        }),
    toolBusUrl: config.toolBusUrl,
    // Prototype period: the gateway's development override (compose-dev only; anything else refuses to start), display only here.
    devDomainOnlyEgress: (() => {
      try {
        return parseDomainOnlyEgressOverride(process.env);
      } catch (error) {
        console.error((error as Error).message);
        process.exit(1);
      }
    })(),
    // NFR-SEC-010 revision pending the user's decision (2026-11-26): a root package's content-only sensitive hits may get a
    // platform exemption — development compose only; any other deployment with the switch on refuses to start.
    devRootSampleExemption: (() => {
      if (process.env.GULING_DEV_ROOT_SAMPLE_EXEMPTION !== '1') return false;
      if (process.env.GULING_DEPLOYMENT !== 'compose-dev') {
        console.error('GULING_DEV_ROOT_SAMPLE_EXEMPTION 只允许在 compose-dev 中打开');
        process.exit(1);
      }
      return true;
    })(),
    dataPlaneInternalUrl: config.dataPlaneInternalUrl,
    serverSigningKeyPem: config.serverSigningKeyPem,
    // Spec 054: tenant model provider keys, write-only (the policy grants create / update / metadata delete on tp-*, never read).
    ...(secrets.writeModelProviderKey === undefined || secrets.deleteModelProviderKey === undefined
      ? {}
      : { modelProviderKeys: { write: (t: string, n: string, k: string) => secrets.writeModelProviderKey!(t, n, k), remove: (t: string, n: string) => secrets.deleteModelProviderKey!(t, n) } }),
    dataPlanePublicKeyPem: config.dataPlanePublicKeyPem,
    oidc: config.oidc,
    ...(config.plugins === undefined
      ? {}
      : {
          plugins: {
            runners: config.plugins.runners.map((r) => ({ id: r.id, class: r.class, control: r.control, key: config.plugins!.controlKeys[r.id]! })),
            supervisors: new Map(config.plugins.supervisors.map((x) => [x.runnerId, new HttpSupervisorClient(x.url, x.key)])),
            productionClass: config.plugins.productionClass,
            trialIdleMinutes: config.plugins.trialIdleMinutes,
            production: config.plugins.production,
            devHost: config.plugins.devHost,
          },
        }),
    audit: { publicKeysPem: config.auditPublicKeysPem, maxLagDays: config.auditMaxLagDays, ...(auditKeys.retired ? { retired: auditKeys.retired } : {}) },
    market: { ...config.market, gatewayFormatsSha256: true },
    ...(config.data === undefined
      ? {}
      : {
          data: {
            runners: config.data.runners,
            keys: config.data.keys,
            tls: config.data.tls,
            supervisors: new Map(config.data.supervisors.map((x) => [x.runnerId, new HttpSupervisorClient(x.url, x.key)])),
            // AC4: metadata only (the server never reads a data source credential).
            credentialExists: (tenantId: string, ref: string) => secrets.exists('kv', `guling/data-sources/${tenantId}/${ref}`),
            // Prototype P0-2: write-only console entry (the policy grants create/update on the data path, never read).
            ...(secrets.writeDataSourceCredential === undefined ? {} : { credentialWrite: (t: string, r: string, v: string) => secrets.writeDataSourceCredential!(t, r, v) }),
            ...(secrets.listDataSourceCredentialRefs === undefined ? {} : { credentialRefs: (t: string) => secrets.listDataSourceCredentialRefs!(t) }),
            // Design 6: the claims verification public key only (its own path; the private key is the data plane's).
            claimsKeys: async (): Promise<Record<string, string>> => {
              const pem = await secrets.read('platform', 'server/data-claims-public', 'publicKeyPem').catch(() => undefined);
              return pem === undefined ? {} : { 'data-claims': pem };
            },
            deploymentDenied: config.data.deploymentDenied,
            refreshMinutes: config.data.refreshMinutes,
            drainMinutes: config.data.drainMinutes,
          },
        }),
  },
  (o) => log(o),
);
// Spec 021 AC1 / AC13: suite, self-test, platform record (and the database SM3), 60-second re-read; refuse otherwise.
try {
  await startCryptoSuite(db, env, {
    log: (o) => log(o),
    provider: suite.columnAlg === 2 ? 'soft' : 'transit',
    checkDatabaseSm3: true,
    onMismatch: (error) => {
      log({ level: 'alert', event: 'crypto.suite-mismatch', error: error.message });
      process.exit(1);
    },
  });
} catch (error) {
  console.error(JSON.stringify({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-mismatch', error: (error as Error).message }));
  process.exit(1);
}
const app = await buildApp(deps, { cookieSecure: config.cookieSecure, trustedProxies: config.trustedProxies, logLevel: env.LOG_LEVEL ?? 'info' });
const internal = await buildInternalApp(deps, { logLevel: env.LOG_LEVEL ?? 'info' });
log = ({ level, ...o }) => (level === 'alert' ? app.log.error(o, 'alert') : app.log.info(o, 'event'));
// Plain-http OIDC is a local-development concession (spec 016 AC8, review L2): visible in every startup log.
if (config.oidc.allowInsecure) app.log.error({ event: 'oidc.insecure-http-allowed', level: 'alert' }, 'alert');
// Spec 038 R102: the plugin runners run in the development form (no userns-remap / Yama): visible in every startup log.
if (config.plugins?.devHost === true) app.log.error({ event: 'plugin.dev-host-allowed', level: 'alert' }, 'alert');
// Spec 020: columns DEK maintenance (create ahead, verify re-wrapped rows, churn, backfill identity outside its window),
// once before listening and every 10 minutes.
const stopDekMaintenance = await startDekMaintenance({ keyring: columnKeys, tenants: () => allTenantIds(db), log: (o) => log(o), backfillIdentity: () => backfillIdentityState(db) });
// Spec 039 design 9: turn markers of a previous process are cleared before anything runs.
if (deps.runtime.personal !== undefined) log({ event: 'session.turn-markers-cleared', count: await deps.runtime.personal.clearTurnMarkers() });
// Spec 043: drafts that were packing or scanning when the previous process ended become `rejected: pack-interrupted`.
if (deps.authoring !== undefined) log({ event: 'authoring.startup-reconciled', count: await deps.authoring.service.reconcile({ startup: true }).catch(() => -1) });
// Development-form personal hosts (PERSONAL_ALLOW_DEV_FORM=1, AC15): visible in every startup log.
if (config.personal?.allowDevForm === true) app.log.error({ event: 'personal.dev-form-allowed', level: 'alert' }, 'alert');
const orphans = await deps.runtime.pool.reconcileOnStartup();
if (orphans > 0) app.log.warn({ orphans }, 'removed instances left by a previous server process');
deps.runtime.pool.startHealthChecks();
// Spec 036 AC10 (M3): the preset sweeper runs once before the server accepts requests, then every 60 s.
await deps.presets.sweep().catch((error: unknown) => log({ level: 'alert', event: 'preset.retire-sweep-failed', error: String(error).slice(0, 200) }));
deps.presets.startSweeper();
// Spec 038 design 4: every trial runner assignment from before this process is recycled (supervisor-confirmed),
// in the background so an unreachable runner never blocks the start; then idle / poll / reconcile loops.
if (config.plugins !== undefined) {
  void runnerPool.recycleAllTrial().catch((error: unknown) => log({ level: 'alert', event: 'plugin.startup-recycle-failed', error: String(error).slice(0, 200) }));
  runnerPool.start();
}
deps.sessions.startSweeper();
// Spec 024 AC10 / AC31: unfinished executors of the previous process are interrupted; deadlines and the work purge.
if (deps.executors !== undefined) {
  const interrupted = await deps.executors.startup().catch((error: unknown) => (bootLog({ level: 'alert', event: 'executor.startup-failed', error: String(error) }), 0));
  if (interrupted > 0) bootLog({ level: 'warn', event: 'executor.interrupted-at-startup', count: interrupted });
  deps.executors.startSweeper();
}
deps.approvals.startSweeper();
// Security re-review N2: kernel permission rows left pending past their deadline by a previous process.
const sweepKernelPermissions = () => void deps.kernelPermissions?.sweepOverdue().catch((error: unknown) => log({ level: 'alert', event: 'kernel.permission-sweep-failed', error: String(error).slice(0, 200) }));
sweepKernelPermissions();
setInterval(sweepKernelPermissions, 60_000).unref();
// Spec 017: grant expiry and break-glass ends every 60 s (access already ends by database time; this only tidies up).
const accessSweeper = setInterval(() => {
  void deps.access.grants.sweep().catch((error: unknown) => log({ level: 'alert', event: 'space-grant.sweep-failed', error: String(error) }));
  void deps.access.breakGlass.sweep().catch((error: unknown) => log({ level: 'alert', event: 'break-glass.sweep-failed', error: String(error) }));
}, 60_000);
accessSweeper.unref();
// Spec 039: idle stops, pending compositions and retention cleanup of personal instances every 60 s.
const personalLoop = deps.runtime.personal === undefined ? undefined : setInterval(() => {
  void deps.runtime.personal!.maintain().catch((error: unknown) => log({ level: 'alert', event: 'personal.maintenance-failed', error: String(error).slice(0, 200) }));
}, 60_000);
personalLoop?.unref();
// Spec 041: identifier formats checked against the model gateway (AC25, every 60 s while mismatched), the intake worker,
// lapsed vulnerability acceptances every 10 minutes and the revocation sweep.
const market = deps.runtime.market;
const marketLoops: NodeJS.Timeout[] = [];
if (market !== undefined) {
  await market.checkFormats();
  marketLoops.push(setInterval(() => void market.checkFormats(), 60_000));
  let intakeBusy = false;
  marketLoops.push(setInterval(() => {
    if (intakeBusy) return;
    intakeBusy = true;
    void market.intake().catch((error: unknown) => log({ level: 'alert', event: 'market.intake-loop-failed', error: String(error).slice(0, 200) })).finally(() => (intakeBusy = false));
  }, 2_000));
  marketLoops.push(setInterval(() => void market.lapse().catch((error: unknown) => log({ level: 'alert', event: 'market.lapse-failed', error: String(error).slice(0, 200) })), 600_000));
  let sweepBusy = false;
  marketLoops.push(setInterval(() => {
    if (sweepBusy) return;
    sweepBusy = true;
    void market.sweep().catch((error: unknown) => log({ level: 'alert', event: 'market.revocation-sweep-failed', error: String(error).slice(0, 200) })).finally(() => (sweepBusy = false));
  }, market.sweepIntervalMs));
  for (const t of marketLoops) t.unref();
}
// Spec 044: data plugin orchestration every 60 s (every 5 s after a change), source refresh, intent / result reconciliation.
const dataLoops: NodeJS.Timeout[] = [];
const dataRt = deps.runtime.data;
if (config.data?.devCarveout === true) app.log.error({ event: 'data.dev-carveout-allowed', level: 'alert' }, 'alert');
if (dataRt !== undefined && dataRt.enabled) {
  let busy = false;
  let last = 0;
  const tick = () => {
    if (busy || (Date.now() - last < 60_000 && !dataRt.pending())) return;
    busy = true;
    last = Date.now();
    void dataRt.reconcile().catch((error: unknown) => log({ level: 'alert', event: 'data-plugin.reconcile-loop-failed', error: String(error).slice(0, 200) })).finally(() => (busy = false));
  };
  dataLoops.push(setInterval(tick, 5_000));
  dataLoops.push(setInterval(() => void dataRt.refresh().catch((error: unknown) => log({ level: 'alert', event: 'data-source.refresh-loop-failed', error: String(error).slice(0, 200) })), dataRt.refreshMinutes * 60_000));
  dataLoops.push(setInterval(() => void dataRt.unmatched().catch((error: unknown) => log({ level: 'alert', event: 'data.unmatched-check-failed', error: String(error).slice(0, 200) })), 5 * 60_000));
  for (const t of dataLoops) t.unref();
}
// Both listeners bind to the app network address only (ADR-0018, R13): kernel-network peers find nothing here.
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '127.0.0.1' });
await internal.listen({ port: Number(env.INTERNAL_PORT ?? 8081), host: env.INTERNAL_HOST ?? env.HOST ?? '127.0.0.1' });

const shutdown = () =>
  void app
    .close()
    .then(() => internal.close())
    .then(() => deps.sessions.stopSweeper())
    .then(() => deps.approvals.stopSweeper())
    .then(() => runnerPool.stop())
    .then(() => clearInterval(accessSweeper))
    .then(() => marketLoops.forEach((t) => clearInterval(t)))
    .then(() => dataLoops.forEach((t) => clearInterval(t)))
    .then(() => stopDekMaintenance())
    .then(() => deps.runtime.pool.shutdown())
    .then(() => db.close())
    .then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
