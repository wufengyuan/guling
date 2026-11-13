import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PatchFile } from '@guling/kernel-dsh';

/** Extracts `- id: <row>` entries from a DSH --dump-config output. */
export function parseRowIds(dump: string): string[] {
  return [...dump.matchAll(/^- id: ([^\s]+)$/gm)].map((m) => m[1]!);
}

/** Composes the ACP profile with `patches` using the given DSH bin and returns the row ids. */
export function composedRows(binPath: string, patches: PatchFile[], dir: string): string[] {
  mkdirSync(join(dir, 'patches'), { recursive: true });
  mkdirSync(join(dir, 'launch'), { recursive: true });
  for (const p of patches) writeFileSync(join(dir, p.name), p.content);
  const dump = execFileSync(process.execPath, [binPath, '--profile', 'acp', ...patches.flatMap((p) => ['--patch', join(dir, p.name)]), '--dump-config'], {
    cwd: join(dir, 'launch'),
    env: { PATH: process.env.PATH ?? '', HOME: join(dir, 'home'), DSH_HOME: join(dir, 'dsh-home'), DSH_AGENTS_HOME: join(dir, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
  }).toString();
  return parseRowIds(dump);
}

export interface RowDiff {
  addedRows: string[];
  removedRows: string[];
  /** Rows the security layer disables that the candidate does not have (renamed rows = security gap). */
  missingDisabledRows: string[];
}

export function diffRows(production: string[], candidate: string[], disabledRows: readonly string[]): RowDiff {
  const prod = new Set(production);
  const cand = new Set(candidate);
  return {
    addedRows: candidate.filter((r) => !prod.has(r)),
    removedRows: production.filter((r) => !cand.has(r)),
    // Rows absent in production too are pre-existing conditions, not regressions of the candidate.
    missingDisabledRows: disabledRows.filter((r) => prod.has(r) && !cand.has(r)),
  };
}
