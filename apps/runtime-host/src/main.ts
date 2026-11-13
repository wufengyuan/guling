#!/usr/bin/env node
// Composition root of runtime-host. Configuration via environment (deploy/compose, Helm, runtime image ENV).
import { DEFAULT_ALLOWED_ENV } from '@guling/runtime-launcher';
import { secretsFromEnv, startRuntimeHost } from './host.ts';

const env = process.env;
const secret = env.RUNTIME_HOST_SECRET;
if (secret === undefined) {
  console.error('RUNTIME_HOST_SECRET is required');
  process.exit(1);
}
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const secrets = secretsFromEnv(env);
// Drop secrets from this process's environment so nothing spawned later inherits them by accident.
// Residual risk (documented in ADR-0014): /proc/<pid>/environ keeps the initial block for same-uid readers.
delete env.RUNTIME_HOST_SECRET;
for (const k of Object.keys(env)) if (k.startsWith('SECRET_')) delete env[k];

const host = await startRuntimeHost({
  secret,
  secrets,
  rootDir: env.INSTANCE_ROOT ?? '/var/lib/guling/instances',
  allowedCommands: list(env.ALLOWED_COMMANDS),
  allowedEntries: list(env.ALLOWED_ENTRIES),
  allowedFlags: list(env.ALLOWED_FLAGS),
  allowedEnv: [...DEFAULT_ALLOWED_ENV, ...list(env.ALLOWED_ENV)],
  maxInstances: Number(env.MAX_INSTANCES ?? 32),
  port: Number(env.PORT ?? 7070),
  host: env.HOST ?? '0.0.0.0',
});
console.log(JSON.stringify({ msg: 'runtime-host listening', port: host.port }));

const shutdown = () => void host.close().then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
