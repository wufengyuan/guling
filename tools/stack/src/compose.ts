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

export function composeArgs(args: string[]): string[] {
  return ['compose', '-f', resolve(COMPOSE_DIR, 'docker-compose.yml'), '--env-file', ENV_PATH, ...args];
}

export const stackRunner = () => composeRunner(ROOT, composeArgs);
export const stackPaths = () => pathsOf(COMPOSE_DIR);
