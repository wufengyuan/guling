#!/usr/bin/env node
// Composition root of the server.
import { localDbConfig } from '@guling/db/local';
import { buildApp } from './app.ts';
import { composeServices, logAuditSink } from './composition.ts';

const env = process.env;
const dbConfig = env.DATABASE_URL_APP ? { appUrl: env.DATABASE_URL_APP } : localDbConfig();
let auditLog: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(dbConfig, logAuditSink((o) => auditLog(o)));
const app = await buildApp(deps, { cookieSecure: env.COOKIE_SECURE !== 'false', logLevel: env.LOG_LEVEL ?? 'info' });
auditLog = (o) => app.log.info(o, 'audit');
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });

const shutdown = () => void app.close().then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
