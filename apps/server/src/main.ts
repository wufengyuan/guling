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

const refuse = (message: string) => {
  console.error(message);
  process.exit(1);
};
const hostSecret = readSecret('RUNTIME_HOST_SECRET') ?? '';
if (Object.keys(hosts).length > 0 && hostSecret.length < 16) refuse('RUNTIME_HOSTS is set but RUNTIME_HOST_SECRET(_FILE) is missing or shorter than 16 characters');
const modelGatewayUrl = env.MODEL_GATEWAY_URL ?? 'http://sim-model:18900/v1';
if (env.NODE_ENV === 'production') {
  // Until the model gateway (step 3.4) and the tool bus with its PEP (step 3.1) exist, production refuses the
  // stand-ins: the scripted model, and any tool server reachable without the PEP (fail closed, constitution 4).
  if (new URL(modelGatewayUrl).hostname === 'sim-model' && env.GULING_ALLOW_SIM_MODEL !== '1') {
    refuse('MODEL_GATEWAY_URL points at sim-model, which is refused in production (set GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)');
  }
  if (env.TOOL_BUS_URL) refuse('TOOL_BUS_URL is refused in production until the tool bus with its PEP is in place (step 3.1)');
}

let log: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(
  dbConfig,
  logAuditSink((o) => log(o)),
  {
    hosts,
    hostSecret,
    modelGatewayUrl,
    modelIds: list(env.MODEL_IDS ?? 'sim-orchestrator,sim-executor'),
    workspaceRoot: env.WORKSPACE_ROOT ?? '/data/ws',
    ...(env.TOOL_BUS_URL ? { toolBusUrl: env.TOOL_BUS_URL } : {}),
  },
  (o) => log(o),
);
const app = await buildApp(deps, { cookieSecure, trustedProxies: list(env.TRUSTED_PROXIES), logLevel: env.LOG_LEVEL ?? 'info' });
log = ({ level, ...o }) => (level === 'alert' ? app.log.error(o, 'alert') : app.log.info(o, 'event'));
const orphans = await deps.runtime.pool.reconcileOnStartup();
if (orphans > 0) app.log.warn({ orphans }, 'removed instances left by a previous server process');
deps.runtime.pool.startHealthChecks();
deps.sessions.startSweeper();
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });

const shutdown = () =>
  void app
    .close()
    .then(() => deps.sessions.stopSweeper())
    .then(() => deps.runtime.pool.shutdown())
    .then(() => db.close())
    .then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
