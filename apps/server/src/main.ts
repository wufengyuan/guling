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
let auditLog: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(dbConfig, logAuditSink((o) => auditLog(o)));
const trustedProxies = (env.TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const app = await buildApp(deps, { cookieSecure, trustedProxies, logLevel: env.LOG_LEVEL ?? 'info' });
auditLog = (o) => app.log.info(o, 'audit');
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });

const shutdown = () => void app.close().then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
