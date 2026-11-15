#!/usr/bin/env node
// Composition root of the server.
import { localDbConfig } from '@guling/db/local';
import { buildApp } from './app.ts';
import { composeServices } from './composition.ts';
import { buildInternalApp } from './internal.ts';
import { validateConfig } from './config.ts';
import { readSecret } from './secrets.ts';

const env = process.env;
const appUrl = readSecret('DATABASE_URL_APP');
const dbConfig = appUrl ? { appUrl } : localDbConfig();
const checked = validateConfig(env, {
  runtimeHostSecret: readSecret('RUNTIME_HOST_SECRET'),
  ...(readSecret('SERVER_SIGNING_KEY') ? { serverSigningKey: readSecret('SERVER_SIGNING_KEY')! } : {}),
  ...(readSecret('DATA_PLANE_PUBLIC_KEY') ? { dataPlanePublicKey: readSecret('DATA_PLANE_PUBLIC_KEY')! } : {}),
  ...(readSecret('MODEL_TOKEN_KEY') ? { modelTokenKey: readSecret('MODEL_TOKEN_KEY')! } : {}),
  ...(process.env.AUDIT_PUBLIC_KEYS_FILE ? { auditPublicKeys: readSecret('AUDIT_PUBLIC_KEYS')! } : {}),
});
if (!checked.ok) {
  console.error(checked.error);
  process.exit(1);
}
const { config } = checked;

let log: (o: Record<string, unknown>) => void = () => undefined;
const { db, deps } = composeServices(
  dbConfig,
  {
    hosts: config.hosts,
    hostSecret: config.hostSecret,
    modelGatewayUrl: config.modelGatewayUrl,
    modelTokenKey: config.modelTokenKey,
    workspaceRoot: config.workspaceRoot,
    approvalTimeouts: config.approvalTimeouts,
    toolBusUrl: config.toolBusUrl,
    dataPlaneInternalUrl: config.dataPlaneInternalUrl,
    serverSigningKeyPem: config.serverSigningKeyPem,
    dataPlanePublicKeyPem: config.dataPlanePublicKeyPem,
    oidc: config.oidc,
    audit: { publicKeysPem: config.auditPublicKeysPem, maxLagDays: config.auditMaxLagDays },
  },
  (o) => log(o),
);
const app = await buildApp(deps, { cookieSecure: config.cookieSecure, trustedProxies: config.trustedProxies, logLevel: env.LOG_LEVEL ?? 'info' });
const internal = await buildInternalApp(deps, { logLevel: env.LOG_LEVEL ?? 'info' });
log = ({ level, ...o }) => (level === 'alert' ? app.log.error(o, 'alert') : app.log.info(o, 'event'));
// Plain-http OIDC is a local-development concession (spec 016 AC8, review L2): visible in every startup log.
if (config.oidc.allowInsecure) app.log.error({ event: 'oidc.insecure-http-allowed', level: 'alert' }, 'alert');
const orphans = await deps.runtime.pool.reconcileOnStartup();
if (orphans > 0) app.log.warn({ orphans }, 'removed instances left by a previous server process');
deps.runtime.pool.startHealthChecks();
deps.sessions.startSweeper();
deps.approvals.startSweeper();
// Spec 017: grant expiry and break-glass ends every 60 s (access already ends by database time; this only tidies up).
const accessSweeper = setInterval(() => {
  void deps.access.grants.sweep().catch((error: unknown) => log({ level: 'alert', event: 'space-grant.sweep-failed', error: String(error) }));
  void deps.access.breakGlass.sweep().catch((error: unknown) => log({ level: 'alert', event: 'break-glass.sweep-failed', error: String(error) }));
}, 60_000);
accessSweeper.unref();
// Both listeners bind to the app network address only (ADR-0018, R13): kernel-network peers find nothing here.
await app.listen({ port: Number(env.PORT ?? 8080), host: env.HOST ?? '127.0.0.1' });
await internal.listen({ port: Number(env.INTERNAL_PORT ?? 8081), host: env.INTERNAL_HOST ?? env.HOST ?? '127.0.0.1' });

const shutdown = () =>
  void app
    .close()
    .then(() => internal.close())
    .then(() => deps.sessions.stopSweeper())
    .then(() => deps.approvals.stopSweeper())
    .then(() => clearInterval(accessSweeper))
    .then(() => deps.runtime.pool.shutdown())
    .then(() => db.close())
    .then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
