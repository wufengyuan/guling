// Contract-test scratch directories (`$TMPDIR/guling-dsh-<label>-*`, each holding a DSH_HOME of tens of MB). Every test
// file that creates them registers `afterAll(removeTempRoots)` so nothing is left behind (9.5a test hygiene).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const created: string[] = [];

/** A fresh scratch directory, removed by `removeTempRoots`. */
export function tempRoot(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `guling-dsh-${label}-`));
  created.push(dir);
  return dir;
}

/** Removes every directory `tempRoot` created in this test file (register with `afterAll`). */
export function removeTempRoots(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
