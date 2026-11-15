#!/usr/bin/env node
// Data plane entry point (spec 010). Listeners bind to one network each (ADR-0018): MCP on the kernel network
// address, the internal API on the app network address.
import { parseInternalDomains, startDekMaintenance } from '@guling/core';
import { allTenantIds } from '@guling/db';
import { connectSecrets, requiredSecret } from '@guling/secrets';
import { composeDataPlane, parseHandleMasterKey } from './composition.ts';

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
function required(name: string): string {
  const v = env[name];
  if (v === undefined || v === '') fail(`${name} is required`);
  return v;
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
const secrets = await connectSecrets(env, log);
const platform = (path: string, field: string) => requiredSecret(secrets, 'platform', path, field, log);
let handleMasterKey: Buffer;
try {
  // The fingerprint check against the registered key is unchanged (ADR-0019): a different key refuses to start.
  handleMasterKey = parseHandleMasterKey(await platform('data-plane/handles', 'masterKey'));
} catch {
  fail('handle master key in OpenBao is not 64 lowercase hex characters');
}
const dp = composeDataPlane(
  {
    db: { appUrl: databaseUrl, password: () => secrets.current('guling-dataplane'), onAuthFailure: () => secrets.refresh('guling-dataplane') },
    serverInternalUrl: required('SERVER_INTERNAL_URL'),
    connectors: JSON.parse(env.CONNECTORS ?? '[]') as never,
    signingKeyPem: await platform('data-plane/service-token', 'privateKeyPem'),
    serverPublicKeyPem: await platform('data-plane/peer-keys', 'serverPublicKeyPem'),
    mcp: { host: env.MCP_HOST ?? '127.0.0.1', port: Number(env.MCP_PORT ?? 8091) },
    internal: { host: env.INTERNAL_HOST ?? '127.0.0.1', port: Number(env.INTERNAL_PORT ?? 8092) },
    handleMasterKey,
    internalDomains,
    envelope: { columns: secrets.dekWrapper('columns'), handles: secrets.dekWrapper('handles') },
  },
  log,
);
// Spec 020: handles DEK maintenance (the data plane is the only creator of that series), before listening.
const stopDekMaintenance = await startDekMaintenance({ keyring: dp.handleKeys, tenants: () => allTenantIds(dp.db), log });
const { mcp, internal } = await dp.start();
log({ event: 'data-plane.ready', mcp: mcp.url, internal: internal.url, tools: dp.catalog.list().map((t) => t.name) });
const shutdown = () => {
  stopDekMaintenance();
  void dp.close().then(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
