// Spec 024 AC21 / AC29 / AC31 (review M3, L6): one-shot executor working directories on the executor host's own volume
// (`executor-work`, mounted by runtime-dsh-exec only). Each holds the root marker and AGENTS.md with the fixed executor
// instructions — never the delegator's `task`. Removal and the purge walk with lstat and never follow links.
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MARKER = /^\.[a-z][a-z0-9-]{0,31}$/;
export const EXECUTOR_INSTRUCTIONS_MAX_BYTES = 4096;

export class ExecutorWorkError extends Error {
  readonly code: 'invalid' | 'exists';
  constructor(code: 'invalid' | 'exists', message: string) {
    super(message);
    this.code = code;
  }
}

const isDir = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Creates `<root>/<tenant>/<executor>` (O_EXCL files) with the marker and AGENTS.md; returns the directory. */
export function prepareExecutorWork(root: string, tenantId: string, executorId: string, input: { instructions: unknown; rootMarker: unknown }): string {
  if (!UUID.test(tenantId) || !UUID.test(executorId)) throw new ExecutorWorkError('invalid', 'bad id');
  if (typeof input.instructions !== 'string' || input.instructions.length === 0 || Buffer.byteLength(input.instructions, 'utf8') > EXECUTOR_INSTRUCTIONS_MAX_BYTES) throw new ExecutorWorkError('invalid', 'bad instructions');
  if (typeof input.rootMarker !== 'string' || !MARKER.test(input.rootMarker)) throw new ExecutorWorkError('invalid', 'bad marker');
  const tenantDir = join(root, tenantId);
  // A tenant entry that is not a real directory (a planted link or file) is never written through.
  try {
    if (!lstatSync(tenantDir).isDirectory()) throw new ExecutorWorkError('invalid', 'tenant entry is not a directory');
  } catch (error) {
    if (error instanceof ExecutorWorkError) throw error;
    mkdirSync(tenantDir, { mode: 0o700 });
  }
  const dir = join(tenantDir, executorId);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch {
    throw new ExecutorWorkError('exists', 'exists');
  }
  writeFileSync(join(dir, input.rootMarker), '', { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, 'AGENTS.md'), input.instructions, { flag: 'wx', mode: 0o600 });
  return dir;
}

/** Removes one executor's directory (absent: nothing to do); `rm` does not follow links inside it. */
export function removeExecutorWork(root: string, tenantId: string, executorId: string): void {
  if (!UUID.test(tenantId) || !UUID.test(executorId)) throw new ExecutorWorkError('invalid', 'bad id');
  if (!isDir(join(root, tenantId))) return;
  rmSync(join(root, tenantId, executorId), { recursive: true, force: true });
}

/** Last modification of an entry (lstat, links never followed); unreadable counts as new (kept). */
const modifiedAt = (path: string): number => {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/**
 * AC31: removes every entry of `root` that is not the directory of an unfinished executor in `keep` — crash leftovers,
 * planted files and links (removed as links, never followed). Security review L8: an entry inside a tenant directory
 * last modified at or after `before` (epoch ms) is kept — it may belong to an executor created after `keep` was read.
 * Returns how many entries were removed.
 */
export function purgeExecutorWork(root: string, keep: readonly { tenantId: string; executorId: string }[], before = Number.POSITIVE_INFINITY): number {
  const keepSet = new Set(keep.map((k) => `${k.tenantId}/${k.executorId}`));
  let removed = 0;
  let tenants: string[];
  try {
    tenants = readdirSync(root);
  } catch {
    return 0;
  }
  for (const t of tenants) {
    const tenantPath = join(root, t);
    if (!UUID.test(t) || !isDir(tenantPath)) {
      rmSync(tenantPath, { recursive: true, force: true });
      removed++;
      continue;
    }
    for (const e of readdirSync(tenantPath)) {
      if (UUID.test(e) && isDir(join(tenantPath, e)) && keepSet.has(`${t}/${e}`)) continue;
      if (modifiedAt(join(tenantPath, e)) >= before) continue;
      rmSync(join(tenantPath, e), { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

/** Host start (AC31): nothing on a freshly started executor host can belong to a live executor. */
export function clearExecutorWork(root: string): number {
  return purgeExecutorWork(root, []);
}
