#!/usr/bin/env node
// Composition root of runtime-host. Configuration via environment (deploy/compose, Helm).
import { DEFAULT_ALLOWED_ENV } from '@guling/runtime-launcher';
import { secretsFromEnv, startRuntimeHost } from './host.ts';

const env = process.env;
const secret = env.RUNTIME_HOST_SECRET;
if (secret === undefined) {
  console.error('RUNTIME_HOST_SECRET is required');
  process.exit(1);
}
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const host = await startRuntimeHost({
  secret,
  secrets: secretsFromEnv(env),
  rootDir: env.INSTANCE_ROOT ?? '/var/lib/guling/instances',
  allowedCommands: list(env.ALLOWED_COMMANDS).length > 0 ? list(env.ALLOWED_COMMANDS) : [process.execPath, 'node'],
  allowedEnv: [...DEFAULT_ALLOWED_ENV, ...list(env.ALLOWED_ENV)],
  port: Number(env.PORT ?? 7070),
  host: env.HOST ?? '0.0.0.0',
});
console.log(JSON.stringify({ msg: 'runtime-host listening', port: host.port }));

const shutdown = () => void host.close().then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
