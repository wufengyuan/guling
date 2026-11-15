#!/usr/bin/env node
// The business-column backfill (spec 020 AC8): a one-off process in the compose service `backfill` (server image, fixed
// address 172.30.10.16), as the one-time identity — AppRole guling-backfill (bound to that address) and the database role
// guling_backfill (LOGIN only inside the window). It can decrypt with the columns KEK but never creates a DEK and has no
// handle key at all (M2). Prints counts only. Exit codes: 0 complete, 1 error / self-check, 2 not allowed, 3 pending.
import { parseArgs } from 'node:util';
import { allowCoveredBackfill, BackfillService, TenantKeyring } from '@guling/core';
import { Database, PgBackfillSource, PgDekStore } from '@guling/db';
import { connectSecrets } from '@guling/secrets';

const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), service: 'backfill', ...e }));
let values: { 'allow-covered'?: boolean; ticket?: string };
try {
  values = parseArgs({ options: { 'allow-covered': { type: 'boolean' }, ticket: { type: 'string' } }, strict: true }).values;
} catch {
  console.error('用法：node src/backfill-main.ts [--allow-covered --ticket <工单号>]');
  process.exit(2);
}
const covered = allowCoveredBackfill(process.env, values['allow-covered'] === true, values.ticket);
if (!covered.ok) {
  log({ level: 'alert', event: 'backfill.refused', error: covered.error });
  process.exit(2);
}
if (covered.allow) log({ level: 'warn', event: 'backfill.allow-covered', ticket: values.ticket, message: '非生产：处理已被 v1 叶子覆盖的会话事件，随后须 pnpm audit:ack --session 确认' });
const databaseUrl = process.env.DATABASE_URL ?? '';
if (!/^postgres:\/\/guling_backfill@[^:/@]+(:\d+)?\/guling$/.test(databaseUrl)) {
  console.error('DATABASE_URL must be postgres://guling_backfill@<host>[:port]/guling (no password: it comes from OpenBao)');
  process.exit(2);
}
const secrets = await connectSecrets(process.env, log);
const db = new Database({ appUrl: databaseUrl, maxConnections: 2, password: () => secrets.current('guling-backfill'), onAuthFailure: () => secrets.refresh('guling-backfill') });
// Disabled tenants too (checkTenantStatus false); never creates (L13: a page needs the current, unretired version).
const keyring = new TenantKeyring({ purpose: 'columns', store: new PgDekStore(db), wrapper: secrets.dekWrapper('columns'), canCreate: false, checkTenantStatus: false, log });
const source = new PgBackfillSource(db);
let code = 1;
try {
  const r = await new BackfillService({ source, keyring, log }).run({ allowCovered: covered.allow });
  const sessions: Record<string, string[]> = {};
  if (covered.allow) for (const t of new Set(r.counts.map((c) => c.tenantId))) sessions[t] = await source.coveredSessions(t);
  log({ level: r.exitCode === 0 ? 'info' : 'alert', event: 'backfill.finished', exitCode: r.exitCode, counts: r.counts, pending: r.pending, covered: r.covered, skippedTenants: r.skippedTenants, ...(covered.allow ? { acknowledge: sessions } : {}), ...(r.error ? { error: r.error } : {}) });
  code = r.exitCode;
} catch (error) {
  log({ level: 'alert', event: 'backfill.failed', error: String(error).slice(0, 300) });
} finally {
  await db.close().catch(() => undefined);
}
process.exit(code);
