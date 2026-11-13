import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SupportMatrix {
  production: string;
  versions: { version: string; dialect: string; image: string; checkedAt: string; report?: string }[];
}

/** DSH versions that passed kernel:check (REQ-KER-006). */
export function supportMatrix(): SupportMatrix {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../support-matrix.json'), 'utf8')) as SupportMatrix;
}

export function productionVersion(): string {
  return supportMatrix().production;
}
