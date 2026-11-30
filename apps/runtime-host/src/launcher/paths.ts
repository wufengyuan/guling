// Path rules of the launcher (spec 039 design 3.1 "路径解析", 3.4). Every path the launcher creates or mounts is
// resolved from its fixed root one level at a time with lstat; a symbolic link or a non-directory is refused. Instruction
// files may only land on the five allowed paths of the instance's own tenant, space and member.
import { lstatSync, mkdirSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { LauncherError } from '../launcher-protocol.ts';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

function lstatOrUndefined(p: string): Stats | undefined {
  try {
    return lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Handing a directory over (chownDir): what to do given its current owner and mode. The host runs without CAP_FOWNER, so
 * it can change only a directory it still owns (root); one already handed to `uid` with `mode` (a persistent workspace
 * leaf bound again after a host restart, 2026-11-30) is left as is; anything else is refused rather than half-changed.
 */
export function handOverPlan(st: { uid: number; mode: number }, uid: number, mode: number): 'apply' | 'keep' | 'refuse' {
  if (st.uid === uid && (st.mode & 0o7777) === mode) return 'keep';
  if (st.uid === 0) return 'apply';
  return 'refuse';
}

/** Ensures `root/segments…` exists as real directories (created with `mode`), refusing links and non-directories. */
export function ensureDirChain(root: string, segments: readonly string[], mode = 0o755): string {
  const r = lstatOrUndefined(root);
  if (r === undefined || !r.isDirectory() || r.isSymbolicLink()) throw new LauncherError('internal', 'launcher root is not a directory');
  let current = root;
  for (const s of segments) {
    if ((!SEGMENT.test(s) && s !== '.guling-presets') || s === '.' || s === '..') throw new LauncherError('launch-invalid', 'invalid path segment');
    current = join(current, s);
    const st = lstatOrUndefined(current);
    if (st === undefined) mkdirSync(current, { mode });
    else if (st.isSymbolicLink() || !st.isDirectory()) throw new LauncherError('launch-invalid', 'path is a link or not a directory');
  }
  return current;
}

/** True when `root/segments…` resolves to real directories only (no link anywhere); false when a level is missing. */
export function isRealDirChain(root: string, segments: readonly string[]): boolean {
  let current = root;
  for (const s of ['', ...segments]) {
    current = s === '' ? current : join(current, s);
    const st = lstatOrUndefined(current);
    if (st === undefined) return false;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new LauncherError('launch-invalid', 'path is a link or not a directory');
  }
  return true;
}

export interface InstanceIdentity {
  tenantId: string;
  spaceId: string;
  memberId: string;
  /** Spec 040 AC15: preset instruction directories `S/M/.guling-presets/<purpose>-<h>/` for the composition's presets. */
  purpose?: string;
  presets?: readonly string[];
}

const PRESET_DIR = /^~p[0-9a-f]{32}$/;
const bad = () => new LauncherError('instruction-path-invalid', 'instruction path not allowed');

/**
 * Design 3.4: allowed instruction paths, relative to the instance's instruction root, are `T/.guling-root`,
 * `T/AGENTS.md`, `T/S/AGENTS.md`, `T/S/M/AGENTS.md` and `T/S/M~p<32 hex>/AGENTS.md`, where T, S, M are the
 * instance's own. Returns the directory segments and the file name.
 */
export function instructionTarget(path: string, id: InstanceIdentity): { dirs: string[]; name: string } {
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw bad();
  const [t, ...rest] = parts;
  if (t !== id.tenantId) throw bad();
  if (rest.length === 1 && (rest[0] === '.guling-root' || rest[0] === 'AGENTS.md')) return { dirs: [t], name: rest[0] };
  if (rest.length === 2 && rest[0] === id.spaceId && rest[1] === 'AGENTS.md') return { dirs: [t, id.spaceId], name: 'AGENTS.md' };
  if (rest.length === 3 && rest[0] === id.spaceId && rest[2] === 'AGENTS.md') {
    const m = rest[1]!;
    if (m === id.memberId || (m.startsWith(id.memberId) && PRESET_DIR.test(m.slice(id.memberId.length)))) return { dirs: [t, id.spaceId, m], name: 'AGENTS.md' };
  }
  if (rest.length === 5 && rest[0] === id.spaceId && rest[1] === id.memberId && rest[2] === '.guling-presets' && rest[4] === 'AGENTS.md' && id.purpose !== undefined) {
    const d = rest[3]!;
    const h = d.startsWith(`${id.purpose}-`) ? d.slice(id.purpose.length + 1) : '';
    if (/^[0-9a-f]{32}$/.test(h) && (id.presets ?? []).includes(h)) return { dirs: [t, id.spaceId, id.memberId, '.guling-presets', d], name: 'AGENTS.md' };
  }
  throw bad();
}
