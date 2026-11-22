#!/usr/bin/env node
// Data plane entry point (spec 010). Listeners bind to one network each (ADR-0018): MCP on the kernel network
// address, the internal API on the app network address.
import { parseInternalDomains, startDekMaintenance } from '@guling/core';
import { allTenantIds, startCryptoSuite } from '@guling/db';
import { suiteFromEnv, type CryptoSuite } from '@guling/crypto';
import { personalListenerConfig, type PersonalListenerConfig } from '@guling/relay-stamp';
import { connectSecrets, ProviderDekWrapper, requiredSecret, SoftSmProvider, softKekGate } from '@guling/secrets';
import { readFileSync } from 'node:fs';
import { composeDataPlane, parseHandleMasterKey } from './composition.ts';
import { dataGatewayConfig, dgateConfig, type DataGatewayConfig, type DgateConfig } from './data-config.ts';

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
function toolDeadline(): number {
  const v = Number(process.env.SUPERVISOR_TOOL_DEADLINE_MS ?? 15_000);
  if (!Number.isInteger(v) || v < 100 || v > 60_000) fail('SUPERVISOR_TOOL_DEADLINE_MS must be an integer 100–60000');
  return v;
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
function required(name: string): string {
  const v = env[name];
  if (v === undefined || v === '') fail(`${name} is required`);
  return v;
}

// Spec 039 design 8: personal MCP listeners; any missing or inconsistent item refuses to start.
let mcpPersonal: PersonalListenerConfig | undefined;
let mcpAuthoring: PersonalListenerConfig | undefined;
try {
  mcpPersonal = personalListenerConfig(env, 'MCP_HOSTS_P', 'MCP_PORT_P', 8094);
  // Spec 043 AC2: the authoring listener on kernel-pn1.
  mcpAuthoring = personalListenerConfig(env, 'MCP_HOSTS_PN', 'MCP_PORT_P', 8094, 'personal-nonprod');
} catch (error) {
  fail(String((error as Error).message));
}
let internalDomains: string[];
try {
  internalDomains = parseInternalDomains(env.INTERNAL_DOMAINS);
} catch (error) {
  fail(String(error));
}
// Spec 019: AppRole bound to the data plane's address; the service-token key, the server's public key and the handle
// master key come from OpenBao (`platform/data-plane/*`), the database password from the static role guling-dataplane.
const databaseUrl = env.DATABASE_URL ?? '';
if (!/^postgres:\/\/guling_dataplane@[^:/@]+(:\d+)?\/guling$/.test(databaseUrl)) fail('DATABASE_URL must be postgres://guling_dataplane@<host>[:port]/guling (no password: it comes from OpenBao)');
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  // Step 4.3c part 1: GULING_CRYPTO=sm is refused (crypto.sm-not-enabled).
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', error: (error as Error).message });
  process.exit(1);
}
// Spec 021 AC9: the sm suite's software KEKs need the explicit gate.
if (suite.columnAlg === 2) {
  try {
    softKekGate(env, log);
  } catch (error) {
    fail((error as Error).message);
  }
}
const secrets = await connectSecrets(env, log);
// sm: the software provider reads the columns KEK (platform/server/kek-sm/columns, read only) and creates its handles KEK.
const provider = suite.columnAlg === 2 ? new SoftSmProvider({ kv: secrets.softKv(), creates: ['handles'], log }) : undefined;
const platform = (path: string, field: string) => requiredSecret(secrets, 'platform', path, field, log);
let handleMasterKey: Buffer;
try {
  // The fingerprint check against the registered key is unchanged (ADR-0019): a different key refuses to start.
  handleMasterKey = parseHandleMasterKey(await platform('data-plane/handles', 'masterKey'));
} catch {
  fail('handle master key in OpenBao is not 64 lowercase hex characters');
}
const mcpHostNp = env.MCP_HOST_NP;
if (mcpHostNp !== undefined && (mcpHostNp === '' || mcpHostNp === (env.MCP_HOST ?? '127.0.0.1'))) fail('MCP_HOST_NP must be the kernel-np address, different from MCP_HOST');
// Spec 038 design 5: PLUGIN_RUNNERS [{ id, mcp }] and PLUGIN_SUPERVISORS [{ runnerId, url }]; each supervisor's key
// comes from OpenBao (platform/data-plane/plugin-supervisor/<runnerId>). Absent = no plugin tools.
let plugins: { runners: { id: string; mcp: string }[]; supervisors: { runnerId: string; url: string; key: string }[] } | undefined;
if (env.PLUGIN_RUNNERS !== undefined && env.PLUGIN_RUNNERS !== '') {
  const runners = JSON.parse(env.PLUGIN_RUNNERS) as { id: string; mcp: string }[];
  const sups = JSON.parse(env.PLUGIN_SUPERVISORS ?? '[]') as { runnerId: string; url: string }[];
  const ids = new Set<string>();
  for (const r of runners) {
    if (typeof r.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(r.id) || ids.has(r.id)) fail(`PLUGIN_RUNNERS: invalid or duplicate id ${String(r.id)}`);
    ids.add(r.id);
    if (!/^http:\/\/[^/@]+\/mcp$/.test(String(r.mcp))) fail(`PLUGIN_RUNNERS: invalid mcp url for ${r.id}`);
    if (!sups.some((s) => s.runnerId === r.id)) fail(`PLUGIN_SUPERVISORS: no supervisor for ${r.id}`);
  }
  const supervisors = [];
  for (const s of sups) {
    if (!ids.has(s.runnerId)) fail(`PLUGIN_SUPERVISORS: unknown runner ${s.runnerId}`);
    const key = await platform(`data-plane/plugin-supervisor/${s.runnerId}`, 'secret');
    if (key.length < 16) fail(`supervisor key for ${s.runnerId} is too short`);
    supervisors.push({ runnerId: s.runnerId, url: s.url, key });
  }
  plugins = { runners, supervisors };
}
// Spec 044: the data gateway (DATA_RUNNERS); its claims key from OpenBao (platform/data-plane/claims).
let dataGateway: DataGatewayConfig | undefined;
let dgate: DgateConfig | undefined;
try {
  dataGateway = dataGatewayConfig(env, (f) => readFileSync(f, 'utf8'));
  // Security review L8: required whenever the personal or authoring listener exists.
  dgate = dgateConfig(env, (f) => readFileSync(f, 'utf8'), mcpPersonal !== undefined || mcpAuthoring !== undefined);
} catch (error) {
  fail(String((error as Error).message));
}
const claimsKeyPem = dataGateway === undefined ? undefined : await platform('data-plane/claims', 'privateKeyPem');
const dp = composeDataPlane(
  {
    db: { appUrl: databaseUrl, password: () => secrets.current('guling-dataplane'), onAuthFailure: () => secrets.refresh('guling-dataplane') },
    serverInternalUrl: required('SERVER_INTERNAL_URL'),
    connectors: JSON.parse(env.CONNECTORS ?? '[]') as never,
    // Spec 021 AC11: SM2SM3 service tokens under sm (keys written by secrets:init-sm).
    signingKeyPem: await platform(suite.serviceTokenAlg === 'SM2SM3' ? 'data-plane/service-token-sm2' : 'data-plane/service-token', 'privateKeyPem'),
    serverPublicKeyPem: await platform('data-plane/peer-keys', suite.serviceTokenAlg === 'SM2SM3' ? 'serverSm2PublicKeyPem' : 'serverPublicKeyPem'),
    // Spec 022 AC6: required in production (REQ-DP-005 holds in all-in-domain deployments too).
    // Spec 022 security review M2 / L7: required in production unless GULING_DEPLOYMENT=compose-dev; the deadline is validated.
    ...(env.MODEL_GATEWAY_REVIEW_URL !== undefined ? { review: { url: env.MODEL_GATEWAY_REVIEW_URL, deadlineMs: toolDeadline() } } : env.NODE_ENV === 'production' && env.GULING_DEPLOYMENT !== 'compose-dev' ? fail('MODEL_GATEWAY_REVIEW_URL is required (spec 022: tool results are reviewed by the local supervisor)') : {}),
    mcp: { host: env.MCP_HOST ?? '127.0.0.1', port: Number(env.MCP_PORT ?? 8091) },
    // Spec 038 design 8 / 9: the kernel-np listener (trial instances), same port, bound to the kernel-np address.
    ...(mcpHostNp === undefined ? {} : { mcpNonprod: { host: mcpHostNp, port: Number(env.MCP_PORT ?? 8091) } }),
    internal: { host: env.INTERNAL_HOST ?? '127.0.0.1', port: Number(env.INTERNAL_PORT ?? 8092) },
    handleMasterKey,
    internalDomains,
    // Spec 024 AC9: identifier formats checked when sealing executor results (same list as the gateway's).
    identifierFormats: JSON.parse(env.IDENTIFIER_FORMATS ?? '[]') as unknown,
    envelope: provider !== undefined ? { columns: new ProviderDekWrapper(provider, 'columns'), handles: new ProviderDekWrapper(provider, 'handles') } : { columns: secrets.dekWrapper('columns'), handles: secrets.dekWrapper('handles') },
    ...(plugins === undefined ? {} : { plugins }),
    ...(mcpPersonal === undefined ? {} : { mcpPersonal }),
    ...(mcpAuthoring === undefined ? {} : { mcpAuthoring }),
    ...(dgate === undefined ? {} : { dgate }),
    ...(dataGateway === undefined ? {} : { dataGateway, ...(claimsKeyPem === undefined ? {} : { claimsKeyPem }) }),
    // Spec 040 AC20: fixtures only with PLUGIN_FIXTURES_ENABLED=1 outside production.
    ...(env.PLUGIN_FIXTURE_ASSIGNMENTS_FILE !== undefined ? { pluginFixtures: (() => {
      if (env.PLUGIN_FIXTURES_ENABLED !== '1' || env.PERSONAL_ALLOW_DEV_FORM !== '1') fail('PLUGIN_FIXTURE_ASSIGNMENTS_FILE needs PLUGIN_FIXTURES_ENABLED=1 and PERSONAL_ALLOW_DEV_FORM=1 (development form only)');
      if (env.NODE_ENV === 'production' && env.GULING_DEV_BUILD !== '1') fail('the fixture plugin set needs GULING_DEV_BUILD=1 under NODE_ENV=production (development build only)');
      return { assignmentsPath: env.PLUGIN_FIXTURE_ASSIGNMENTS_FILE!, manifestPath: required('PLUGIN_FIXTURE_MANIFEST') };
    })() } : {}),
    suite,
  },
  log,
);
// Spec 021 AC1 / AC13: suite, self-test, platform record, 60-second re-read; refuse otherwise.
try {
  await startCryptoSuite(dp.db, env, {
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
// Spec 020: handles DEK maintenance (the data plane is the only creator of that series), before listening.
const stopDekMaintenance = await startDekMaintenance({ keyring: dp.handleKeys, tenants: () => allTenantIds(dp.db), log });
const { mcp, mcpNonprod, internal } = await dp.start();
log({ event: 'data-plane.ready', mcp: mcp.url, ...(mcpNonprod === undefined ? {} : { mcpNonprod: mcpNonprod.url }), internal: internal.url, tools: dp.catalog.list().map((t) => t.name) });
const shutdown = () => {
  stopDekMaintenance();
  void dp.close().then(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
