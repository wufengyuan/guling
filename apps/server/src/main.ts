#!/usr/bin/env node
// Composition root of the server.
import { localDbConfig } from '@guling/db/local';
import { buildApp } from './app.ts';
import { composeServices, logAuditSink } from './composition.ts';
import { validateConfig } from './config.ts';
import { readSecret } from './secrets.ts';

const env = process.env;
const appUrl = readSecret('DATABASE_URL_APP');
const dbConfig = appUrl ? { appUrl } : localDbConfig();
const checked = validateConfig(env, { runtimeHostSecret: readSecret('RUNTIME_HOST_SECRET') });
if (!checked.ok) {
  console.error(checked.error);
  process.exit(1);
}
const { config } = checked;

let log: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(
  dbConfig,
  logAuditSink((o) => log(o)),
  {
    hosts: config.hosts,
    hostSecret: config.hostSecret,
    modelGatewayUrl: config.modelGatewayUrl,
    modelIds: config.modelIds,
    workspaceRoot: config.workspaceRoot,
    approvalTimeouts: config.approvalTimeouts,
    ...(config.toolBusUrl ? { toolBusUrl: config.toolBusUrl } : {}),
    ...(config.hitlUrl ? { hitlUrl: config.hitlUrl } : {}),
  },
  (o) => log(o),
);
const app = await buildApp(deps, { cookieSecure: config.cookieSecure, hitl: config.hitlUrl !== undefined, trustedProxies: config.trustedProxies, logLevel: env.LOG_LEVEL ?? 'info' });
log = ({ level, ...o }) => (level === 'alert' ? app.log.error(o, 'alert') : app.log.info(o, 'event'));
const orphans = await deps.runtime.pool.reconcileOnStartup();
if (orphans > 0) app.log.warn({ orphans }, 'removed instances left by a previous server process');
deps.runtime.pool.startHealthChecks();
deps.sessions.startSweeper();
deps.approvals.startSweeper();
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });

const shutdown = () =>
  void app
    .close()
    .then(() => deps.sessions.stopSweeper())
    .then(() => deps.approvals.stopSweeper())
    .then(() => deps.runtime.pool.shutdown())
    .then(() => db.close())
    .then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
