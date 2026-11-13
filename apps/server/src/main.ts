#!/usr/bin/env node
// Composition root of the server.
import { localDbConfig } from '@guling/db/local';
import { buildApp } from './app.ts';
import { composeServices, logAuditSink } from './composition.ts';
import { readSecret } from './secrets.ts';

const env = process.env;
const appUrl = readSecret('DATABASE_URL_APP');
const dbConfig = appUrl ? { appUrl } : localDbConfig();
const cookieSecure = env.COOKIE_SECURE !== 'false';
if (!cookieSecure && env.NODE_ENV === 'production' && env.GULING_ALLOW_INSECURE_COOKIE !== '1') {
  console.error('COOKIE_SECURE=false is refused in production (set GULING_ALLOW_INSECURE_COOKIE=1 only for local HTTP development)');
  process.exit(1);
}
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
// RUNTIME_HOSTS=0.2.2-rc.1=http://runtime-dsh:7070,0.2.2-rc.2=http://runtime-dsh-next:7070
const hosts = Object.fromEntries(list(env.RUNTIME_HOSTS).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

let log: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(
  dbConfig,
  logAuditSink((o) => log(o)),
  {
    hosts,
    hostSecret: readSecret('RUNTIME_HOST_SECRET') ?? '',
    modelGatewayUrl: env.MODEL_GATEWAY_URL ?? 'http://sim-model:18900/v1',
    modelIds: list(env.MODEL_IDS ?? 'sim-orchestrator,sim-executor'),
    workspaceRoot: env.WORKSPACE_ROOT ?? '/data/ws',
    ...(env.TOOL_BUS_URL ? { toolBusUrl: env.TOOL_BUS_URL } : {}),
  },
  (o) => log(o),
);
const app = await buildApp(deps, { cookieSecure, trustedProxies: list(env.TRUSTED_PROXIES), logLevel: env.LOG_LEVEL ?? 'info' });
log = (o) => app.log.info(o, 'event');
const orphans = await deps.runtime.pool.reconcileOnStartup();
if (orphans > 0) app.log.warn({ orphans }, 'removed instances left by a previous server process');
deps.runtime.pool.startHealthChecks();
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });

const shutdown = () =>
  void app
    .close()
    .then(() => deps.runtime.pool.shutdown())
    .then(() => db.close())
    .then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
