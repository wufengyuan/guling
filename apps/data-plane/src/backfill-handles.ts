#!/usr/bin/env node
// One-off subcommand of the data plane (spec 020 AC11 / M2): re-encrypts the pre-4.3b handle mappings with the handles
// DEK series under the data plane's own identity (its AppRole — bound to the data-plane address — and guling_dataplane).
// Run inside the data-plane container: `docker compose exec data-plane node apps/data-plane/src/backfill-handles.ts`.
// The only importer of LegacyHandleOpener (dependency-cruiser rule); removed with it by the first task of step 4.3c.
// Exit codes: 0 done (or nothing to do), 1 error / HMAC or self-check mismatch. Prints counts only, never values.
import { backfillHandles, TenantKeyring } from '@guling/core';
import { HandleKeyring } from '@guling/crypto';
import { LegacyHandleOpener } from '@guling/crypto/legacy-handles';
import { Database, PgDekStore, PgHandleBackfillSource } from '@guling/db';
import { connectSecrets, requiredSecret } from '@guling/secrets';
import { parseHandleMasterKey } from './composition.ts';

const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), service: 'backfill-handles', ...e }));
const databaseUrl = process.env.DATABASE_URL ?? '';
if (!/^postgres:\/\/guling_dataplane@[^:/@]+(:\d+)?\/guling$/.test(databaseUrl)) {
  console.error('DATABASE_URL must be postgres://guling_dataplane@<host>[:port]/guling (run inside the data-plane container)');
  process.exit(1);
}
const secrets = await connectSecrets(process.env, log);
let master: Buffer;
try {
  master = parseHandleMasterKey(await requiredSecret(secrets, 'platform', 'data-plane/handles', 'masterKey', log));
} catch {
  console.error('handle master key in OpenBao is not 64 lowercase hex characters');
  process.exit(1);
}
const db = new Database({ appUrl: databaseUrl, maxConnections: 2, password: () => secrets.current('guling-dataplane'), onAuthFailure: () => secrets.refresh('guling-dataplane') });
const hmac = new HandleKeyring(master);
const legacy = new LegacyHandleOpener(master);
// Disabled tenants included (checkTenantStatus false); the data plane creates the handles series if it is missing.
const keyring = new TenantKeyring({ purpose: 'handles', store: new PgDekStore(db), wrapper: secrets.dekWrapper('handles'), canCreate: true, checkTenantStatus: false, log });
try {
  const r = await backfillHandles({
    source: new PgHandleBackfillSource(db),
    keyring,
    openLegacy: (tenantId, handle, namespace, sealed) => legacy.open(tenantId, handle, namespace, sealed),
    handleOf: (tenantId, namespace, raw) => hmac.forTenant(tenantId).handleOf(namespace, raw),
    log,
  });
  log({ level: r.exitCode === 0 ? 'info' : 'alert', event: 'backfill.handles-finished', exitCode: r.exitCode, counts: r.counts, ...(r.error ? { error: r.error } : {}) });
  await db.close();
  // The secret source keeps renewal timers: exit explicitly.
  process.exit(r.exitCode);
} catch (error) {
  log({ level: 'alert', event: 'backfill.failed', error: String(error).slice(0, 300) });
  await db.close().catch(() => undefined);
  process.exit(1);
}
