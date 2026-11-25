// Paths and `docker compose` argument building shared by stack:*, secrets:* and the smoke checks.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { composeRunner } from './runner.ts';
import { pathsOf } from './openbao.ts';

export const ROOT = resolve(import.meta.dirname, '../../..');
export const COMPOSE_DIR = resolve(ROOT, 'deploy/compose');
export const ENV_PATH = resolve(COMPOSE_DIR, '.env');

// The DSH runtime version always follows the support matrix's production version (ADR-0004); compose needs it set.
process.env.DSH_VERSION ??= (JSON.parse(readFileSync(resolve(ROOT, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;

// Spec 022 AC3: GULING_SUPERVISOR=ollama — the gateway's supervisor is the host's Ollama (default qwen2.5:7b) instead of
// the scripted sim-supervisor.
if (process.env.GULING_SUPERVISOR === 'ollama') {
  process.env.SUPERVISOR_BACKEND ??= 'ollama-host';
  process.env.SUPERVISOR_MODEL ??= 'qwen2.5:7b';
  process.env.SUPERVISOR_CALL_TIMEOUT_MS ??= '30000';
}

// Remote single-host deployments (docs/07-operations/remote-dev-deploy.md): extra compose override files, colon-separated,
// relative to deploy/compose (e.g. published ports for a shared test server). Unset locally.
const overrides = (process.env.GULING_COMPOSE_OVERRIDES ?? '').split(':').filter((f) => f !== '');

export function composeArgs(args: string[]): string[] {
  return ['compose', '-f', resolve(COMPOSE_DIR, 'docker-compose.yml'), ...overrides.flatMap((f) => ['-f', resolve(COMPOSE_DIR, f)]), '--env-file', ENV_PATH, ...args];
}

export const stackRunner = () => composeRunner(ROOT, composeArgs);
export const stackPaths = () => pathsOf(COMPOSE_DIR);
