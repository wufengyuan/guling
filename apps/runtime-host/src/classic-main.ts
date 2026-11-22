#!/usr/bin/env node
// Composition root of runtime-host. Configuration via environment (deploy/compose, Helm, runtime image ENV).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_ALLOWED_ENV } from '@guling/runtime-launcher';
import { parseHostClass, secretsFromEnv, startRuntimeHost, type HostClass } from './host.ts';

const env = process.env;
// Spec 038 design 8: HOST_CLASS is required (production | nonprod); anything else refuses to start.
let hostClass: HostClass;
try {
  hostClass = parseHostClass(env.HOST_CLASS);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const optionalInt = (name: string, fallback: number | undefined, min: number, max: number): number | undefined => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.error(`${name} must be an integer between ${min} and ${max}`);
    process.exit(1);
  }
  return n;
};
// Spec 024: the executor host is tenant-pinned like the nonprod host (same per-instance limits and /proc requirement).
const nonprod = hostClass === 'nonprod' || hostClass === 'executor';
// E1 (g): kernels get oom_score_adj 1000 so a cgroup OOM kills a kernel, never the host. Linux only; elsewhere
// (non-container development) the setting is skipped with a warning — a nonprod host refuses to start without it.
const oomAvailable = existsSync('/proc/self/oom_score_adj');
const childOomScoreAdj = optionalInt('CHILD_OOM_SCORE_ADJ', oomAvailable ? 1000 : undefined, 0, 1000);
if (childOomScoreAdj !== undefined && !oomAvailable) {
  console.error('CHILD_OOM_SCORE_ADJ needs /proc/self/oom_score_adj (Linux)');
  process.exit(1);
}
if (childOomScoreAdj === undefined) {
  if (nonprod) {
    console.error('HOST_CLASS=nonprod needs /proc (oom_score_adj and per-instance memory limits): run it in its container');
    process.exit(1);
  }
  console.log(JSON.stringify({ level: 'warn', msg: 'oom_score_adj of kernels unchanged (no /proc)' }));
}
// Nonprod per-instance limits (spec 038 design 8): resident memory of the kernel process tree and stdout rate.
const maxRssMb = optionalInt('INSTANCE_MAX_RSS_MB', nonprod ? 768 : undefined, 64, 65536);
const maxStdoutBytesPerSec = optionalInt('INSTANCE_MAX_STDOUT_BYTES_PER_SEC', nonprod ? 1024 * 1024 : undefined, 4096, 1024 * 1024 * 1024);
// Secrets from files (compose / Kubernetes secrets) are preferred; env vars remain for local development.
const secret = env.RUNTIME_HOST_SECRET_FILE ? readFileSync(env.RUNTIME_HOST_SECRET_FILE, 'utf8').trim() : env.RUNTIME_HOST_SECRET;
if (secret === undefined) {
  console.error('RUNTIME_HOST_SECRET is required');
  process.exit(1);
}
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const secrets = secretsFromEnv(env);
// HOST_SECRETS_DIR: each file name is a secret name (e.g. GULING_MODEL_KEY), its content the value.
if (env.HOST_SECRETS_DIR && existsSync(env.HOST_SECRETS_DIR)) for (const name of readdirSync(env.HOST_SECRETS_DIR)) if (/^[A-Z][A-Z0-9_]*$/.test(name)) secrets[name] = readFileSync(join(env.HOST_SECRETS_DIR, name), 'utf8').trim();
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
  // Names a plan may carry per-instance values for (ADR-0020: the instance-bound model credential only).
  allowedInstanceSecrets: list(env.ALLOWED_INSTANCE_SECRETS),
  maxInstances: Number(env.MAX_INSTANCES ?? 32),
  port: Number(env.PORT ?? 7070),
  host: env.HOST ?? '0.0.0.0',
  hostClass,
  // Spec 024 AC21: only the executor host mounts the executor-work volume.
  ...(hostClass === 'executor' ? { executorWorkDir: env.EXECUTOR_WORK_DIR ?? '/var/lib/guling/executor-work' } : {}),
  ...(childOomScoreAdj === undefined ? {} : { childOomScoreAdj }),
  ...(maxRssMb === undefined ? {} : { maxRssBytes: maxRssMb * 1024 * 1024 }),
  ...(maxStdoutBytesPerSec === undefined ? {} : { maxStdoutBytesPerSec }),
  // POST /host/recycle (nonprod and executor only): exit after the response; the restart policy starts a fresh host.
  onRecycle: () => void host.close().finally(() => process.exit(0)),
});
console.log(JSON.stringify({ msg: 'runtime-host listening', port: host.port, hostClass, bootNonce: host.bootNonce }));

const shutdown = () => void host.close().then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
