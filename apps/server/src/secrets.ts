// Secrets come from `<NAME>_FILE` (mounted file, e.g. compose/Kubernetes secrets) or, for local development,
// from `<NAME>`. Files keep secrets out of `docker inspect` and process listings.
import { readFileSync } from 'node:fs';

export function readSecret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file !== undefined) return readFileSync(file, 'utf8').trim();
  return process.env[name];
}
