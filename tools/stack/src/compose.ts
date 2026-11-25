// Paths and `docker compose` argument building shared by stack:*, secrets:* and the smoke checks.
import { spawnSync } from 'node:child_process';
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

/**
 * Digest-pinned images written as `image: ${VAR:-repo:tag@sha256:<digest>}`. When the pinned reference is not present
 * locally but `repo:tag` is, and one of that image's RepoDigests carries the same manifest digest (pulled through a
 * mirror, or the digest reference was pruned), compose is pointed at that local image by its image id through VAR: no
 * registry pull, exactly the bytes that were checked. A VAR set by hand must still name the pinned digest (else refused).
 */
export function pinnedImageFallbacks(composeText: string, inspect: (ref: string) => { id: string; repoDigests: string[] } | undefined, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of composeText.matchAll(/image: \$\{([A-Z][A-Z0-9_]*):-([^\s@}]+:[^\s@}]+)@(sha256:[0-9a-f]{64})\}/g)) {
    const [, name, tagged, digest] = m as unknown as [string, string, string, string];
    const own = env[name];
    if (own !== undefined && own !== '') {
      if (!own.endsWith(`@${digest}`)) throw new Error(`${name} must name the pinned digest ${digest} (unset it to use the pinned image)`);
      continue;
    }
    if (inspect(`${tagged}@${digest}`) !== undefined) continue;
    const local = inspect(tagged);
    if (local !== undefined && /^sha256:[0-9a-f]{64}$/.test(local.id) && local.repoDigests.some((d) => d.endsWith(`@${digest}`))) out[name] = local.id;
  }
  return out;
}
const dockerInspect = (ref: string): { id: string; repoDigests: string[] } | undefined => {
  const r = spawnSync('docker', ['image', 'inspect', '--format', '{{json .Id}} {{json .RepoDigests}}', ref], { encoding: 'utf8' });
  if (r.status !== 0) return undefined;
  try {
    const [id, digests] = r.stdout.trim().split(' ');
    return { id: JSON.parse(id!) as string, repoDigests: (JSON.parse(digests!) as string[] | null) ?? [] };
  } catch {
    return undefined;
  }
};
let composeText: string | undefined;
try {
  composeText = readFileSync(resolve(COMPOSE_DIR, 'docker-compose.yml'), 'utf8');
} catch {
  composeText = undefined;
}
// A hand-set override without the pinned digest refuses here (thrown at import, before any compose call).
if (composeText !== undefined) Object.assign(process.env, pinnedImageFallbacks(composeText, dockerInspect));

// Remote single-host deployments (docs/07-operations/remote-dev-deploy.md): extra compose override files, colon-separated,
// relative to deploy/compose (e.g. published ports for a shared test server). Unset locally.
const overrides = (process.env.GULING_COMPOSE_OVERRIDES ?? '').split(':').filter((f) => f !== '');

export function composeArgs(args: string[]): string[] {
  return ['compose', '-f', resolve(COMPOSE_DIR, 'docker-compose.yml'), ...overrides.flatMap((f) => ['-f', resolve(COMPOSE_DIR, f)]), '--env-file', ENV_PATH, ...args];
}

export const stackRunner = () => composeRunner(ROOT, composeArgs);
export const stackPaths = () => pathsOf(COMPOSE_DIR);
