// Workspace paths of an authoring instance (spec 043 AC6 / AC7, design 2.3): pure string rules, never the file system.
// A plugin-manager install target (reported by the instance) or a member-typed path is normalised to a workspace-relative
// path; anything outside the workspace root, any `..` / `.` / empty segment, NUL, C0 / C1 controls, bidirectional controls,
// zero-width characters, a segment over 255 bytes or a depth over 32 is refused with a closed, neutral reason.

export type PathRefusal = 'outside-workspace' | 'path-invalid';
export type ResolvedPath = { ok: true; path: string } | { ok: false; reason: PathRefusal };

// eslint-disable-next-line no-control-regex -- the characters this refuses
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
export const MAX_DEPTH = 32;
export const MAX_SEGMENT_BYTES = 255;
export const MAX_PATH_CHARS = 512;

/** Workspace-relative segments, or a refusal. Trailing slashes are dropped; nothing else is repaired. */
export function workspaceSegments(rel: string): ResolvedPath {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_PATH_CHARS || FORBIDDEN.test(rel)) return { ok: false, reason: 'path-invalid' };
  const trimmed = rel.replace(/\/+$/, '');
  if (trimmed === '' || trimmed.startsWith('/')) return { ok: false, reason: 'path-invalid' };
  const segs = trimmed.split('/');
  if (segs.length > MAX_DEPTH) return { ok: false, reason: 'path-invalid' };
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..' || Buffer.byteLength(s, 'utf8') > MAX_SEGMENT_BYTES) return { ok: false, reason: 'path-invalid' };
  }
  return { ok: true, path: segs.join('/') };
}

/**
 * Resolves a path against the authoring instance's workspace root (`workspaceRoot`, absolute, as the instance sees it).
 * `base`: `/` for an absolute path the instance reported; `workspace` for a path relative to the workspace root (the drafts
 * panel); `process-cwd` for a relative path the kernel resolves against its own start directory — never the workspace
 * (spec 043 T001 E1), so always `outside-workspace`.
 */
export function resolveWorkspacePath(base: '/' | 'workspace' | 'process-cwd', path: string, workspaceRoot: string): ResolvedPath {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || FORBIDDEN.test(path)) return { ok: false, reason: 'path-invalid' };
  if (base === 'process-cwd') return { ok: false, reason: 'outside-workspace' };
  if (base === 'workspace') return workspaceSegments(path);
  if (!path.startsWith('/')) return { ok: false, reason: 'path-invalid' };
  const root = workspaceRoot.replace(/\/+$/, '');
  if (!root.startsWith('/') || root === '') return { ok: false, reason: 'outside-workspace' };
  // Any `.` / `..` / empty segment anywhere refuses (no normalisation that could walk out and back in).
  const all = path.replace(/\/+$/, '').split('/').slice(1);
  if (all.some((s) => s === '.' || s === '..')) return { ok: false, reason: 'path-invalid' };
  if (all.some((s) => s === '')) return { ok: false, reason: 'path-invalid' };
  const prefix = `${root}/`;
  if (!`${path.replace(/\/+$/, '')}/`.startsWith(prefix) || path.replace(/\/+$/, '') === root) return { ok: false, reason: path.replace(/\/+$/, '') === root ? 'path-invalid' : 'outside-workspace' };
  return workspaceSegments(path.replace(/\/+$/, '').slice(prefix.length));
}
