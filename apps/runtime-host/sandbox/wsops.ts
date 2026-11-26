// Workspace sandbox script (spec 040 design 4.4; from the PX prototypes `quarantine.mjs` and `pack.mjs`). Runs INSIDE a
// gVisor sandbox that mounts only this instance's workspace (/ws) and preset work directories (/presets), plus, for
// `index-skills`, the launcher-owned roots /roots/dsh-home and /roots/agents-home read-only. No network, no secret.
// lstat only, never following a link; explicit-stack iteration (no recursion); path segments checked one by one.
// Output: one JSON object on stdout (`export`: a ustar stream). Any exception exits non-zero with a reason code.
// Usage: node wsops.ts quarantine | index-skills <cwd> | read-skill <cwd> <name> | export | reset | seed <target>
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export const MAX_DEPTH = 64;
export const MAX_ENTRIES = 200_000;
const MAX_SEG = 255;
/**
 * What the kernel of this image reads from a workspace (kernel review M1): from the dialect through the image's
 * `WSOPS_SHAPE` (pinned by packages/kernel-dsh/test/runtime-images.test.ts); never hard-coded here.
 */
export interface WorkspaceShape {
  quarantineNames: readonly string[];
  projectSkillDirs: readonly { path: readonly string[]; flatMarkdown?: boolean }[];
  dshHomeSkills: string;
  agentsHomeSkills: string;
}

const seg = (x: unknown): boolean => typeof x === 'string' && !badSegment(x);

export function parseWorkspaceShape(text: string | undefined): WorkspaceShape {
  const v = JSON.parse(text ?? '') as WorkspaceShape;
  if (!Array.isArray(v.quarantineNames) || !v.quarantineNames.every(seg) || !Array.isArray(v.projectSkillDirs) || !v.projectSkillDirs.every((d) => Array.isArray(d.path) && d.path.length > 0 && d.path.every(seg)) || !seg(v.dshHomeSkills) || !seg(v.agentsHomeSkills)) throw new WsError('bad-shape');
  return v;
}
/** Top-level `.git` entries kept in place (security review M3); `config` is rewritten through the allowlist. */
export const GIT_KEEP: ReadonlySet<string> = new Set(['objects', 'refs', 'HEAD', 'index', 'packed-refs', 'config']);

/** `.git/config` allowlist (design 4.4): only these core keys and the [user] section survive. */
const CORE_KEEP = new Set(['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'ignorecase', 'precomposeunicode', 'symlinks']);

export class WsError extends Error {}
// eslint-disable-next-line no-control-regex -- control characters in a segment are rejected
export const badSegment = (s: string) => s === '' || s === '.' || s === '..' || s.includes('/') || /[\x00-\x1f\x7f]/.test(s) || Buffer.byteLength(s) > MAX_SEG;
const lst = (p: string): Stats | undefined => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

/** Rewrites `.git/config` keeping only the allowlist; returns the number of dropped lines. */
export function allowlistGitConfig(text: string): { text: string; removed: number } {
  const out: string[] = [];
  let section = '';
  let removed = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const head = /^\[\s*([A-Za-z0-9.-]+)(\s+"[^"]*")?\s*\]$/.exec(line);
    if (head) {
      section = head[2] === undefined ? head[1]!.toLowerCase() : `${head[1]!.toLowerCase()} sub`;
      if (section === 'core' || section === 'user') out.push(`[${section}]`);
      else removed++;
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(=\s*(.*))?$/.exec(line);
    if (kv && section === 'core' && CORE_KEEP.has(kv[1]!.toLowerCase()) && /^[A-Za-z0-9]*$/.test((kv[3] ?? '').trim())) out.push(`\t${kv[1]} = ${(kv[3] ?? '').trim()}`);
    else if (kv && section === 'user' && ['name', 'email'].includes(kv[1]!.toLowerCase())) out.push(`\t${kv[1]} = ${(kv[3] ?? '').trim().replace(/[\\"`$]/g, '')}`);
    else removed++;
  }
  // Drop empty section headers.
  const compact = out.filter((l, i) => !(l.startsWith('[') && (out[i + 1] === undefined || out[i + 1]!.startsWith('['))));
  return { text: `${compact.join('\n')}\n`, removed };
}

export interface QuarantineReport {
  dir: string | null;
  moved: number;
  gitConfigs: number;
  removedKeys: number;
  fallbackDirs: number;
}

/** AC8 at every level of every root; never follows links; only skips the quarantine directory created by this run. */
export function quarantine(roots: readonly string[], wsRoot: string, shape: WorkspaceShape, now = new Date()): QuarantineReport {
  const QUARANTINE_NAMES = new Set(shape.quarantineNames);
  const stamp = now.toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const qName = `.guling-quarantine-${stamp}-${Math.random().toString(16).slice(2, 6)}`;
  const q = join(wsRoot, qName);
  const report: QuarantineReport = { dir: null, moved: 0, gitConfigs: 0, removedKeys: 0, fallbackDirs: 0 };
  const ensureQ = () => {
    if (report.dir === null) {
      mkdirSync(q, { mode: 0o700 });
      report.dir = qName;
    }
  };
  const target = (root: string, p: string) => join(q, root === wsRoot ? '' : '_presets', relative(root, p));
  const moveTo = (root: string, p: string) => {
    ensureQ();
    const dst = target(root, p);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    renameSync(p, dst);
    report.moved++;
  };
  for (const root of roots) {
    const top = lst(root);
    if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) continue;
    const fallback = new Set<string>();
    let entries = 0;
    const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    const topOf = (p: string) => join(root, relative(root, p).split('/')[0]!);
    while (stack.length > 0) {
      const { dir, depth } = stack.pop()!;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        if (dir !== root) fallback.add(topOf(dir));
        continue;
      }
      for (const name of names) {
        const p = join(dir, name);
        if (dir === wsRoot && name === qName) continue;
        if (fallback.has(topOf(p))) continue;
        if (++entries > MAX_ENTRIES || depth >= MAX_DEPTH || badSegment(name)) {
          if (dir === root && badSegment(name)) continue; // cannot name it safely: leave it, it is not a project file
          fallback.add(topOf(p));
          continue;
        }
        const st = lst(p);
        if (st === undefined) continue;
        try {
          if (QUARANTINE_NAMES.has(name)) {
            moveTo(root, p);
            continue;
          }
          if (name === '.git') {
            if (!st.isDirectory() || st.isSymbolicLink()) {
              moveTo(root, p);
              continue;
            }
            // Security review M3: everything at the top of `.git` that git may follow or execute is quarantined —
            // hooks, info/, modules/, worktrees/, commondir, config.worktree, … — keeping only the object store, refs,
            // HEAD, the index, packed-refs and the allowlisted rewrite of `config`.
            for (const entry of readdirSync(p)) {
              const e = lst(join(p, entry));
              // Kept names only as real files / directories (a link named `objects` is a redirection too).
              if (GIT_KEEP.has(entry) && e !== undefined && !e.isSymbolicLink()) continue;
              moveTo(root, join(p, entry));
            }
            // Alternate object stores redirect git to other directories as well.
            for (const alt of ['alternates', 'http-alternates']) if (lst(join(p, 'objects', 'info', alt)) !== undefined) moveTo(root, join(p, 'objects', 'info', alt));
            const cfg = join(p, 'config');
            const c = lst(cfg);
            if (c !== undefined) {
              if (!c.isFile() || c.nlink > 1) moveTo(root, cfg);
              else {
                ensureQ();
                const dst = target(root, cfg);
                mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
                const fd = openSync(cfg, constants.O_RDONLY | constants.O_NOFOLLOW);
                const buf = Buffer.alloc(Math.min(c.size, 1 << 20));
                readSync(fd, buf, 0, buf.length, 0);
                closeSync(fd);
                writeFileSync(dst, buf);
                const r = allowlistGitConfig(buf.toString('utf8'));
                writeFileSync(cfg, r.text);
                report.gitConfigs++;
                report.removedKeys += r.removed;
              }
            }
            continue; // never into the object store
          }
          if (st.isDirectory() && !st.isSymbolicLink()) stack.push({ dir: p, depth: depth + 1 });
        } catch {
          fallback.add(topOf(p));
        }
      }
    }
    for (const dir of fallback) {
      try {
        moveTo(root, dir);
        report.fallbackDirs++;
      } catch {
        throw new WsError('quarantine-fallback-failed');
      }
    }
  }
  return report;
}

function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^['"]|['"]$/g, '').trim();
  }
  return out;
}

/** Reads only the front matter of a regular, single-link SKILL.md (≤ 64 KiB), opened with O_NOFOLLOW. */
function readSkill(path: string): { name?: string; description?: string } | 'skip' {
  const st = lst(path);
  if (st === undefined || !st.isFile() || st.nlink > 1) return 'skip';
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return 'skip';
  }
  try {
    const buf = Buffer.alloc(Math.min(st.size, 64 * 1024));
    readSync(fd, buf, 0, buf.length, 0);
    return frontmatter(buf.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

/** A real directory reached level by level with lstat (any link on the way: undefined). */
function realDir(base: string, segments: readonly string[]): string | undefined {
  let cur = base;
  for (const s of ['', ...segments]) {
    cur = s === '' ? cur : join(cur, s);
    const st = lst(cur);
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return undefined;
  }
  return cur;
}

export function indexSkills(cwd: string, roots: { ws: string; presets: string; dshHome: string; agentsHome: string }, shape: WorkspaceShape): { skills: { name: string; description: string; source: 'workspace' | 'personal' }[]; skipped: number; partial: boolean } {
  const out: { name: string; description: string; source: 'workspace' | 'personal' }[] = [];
  let skipped = 0;
  const collect = (dir: string | undefined, source: 'workspace' | 'personal', flat = false) => {
    if (dir === undefined) return;
    for (const name of readdirSync(dir).toSorted()) {
      if (out.length >= 200) return;
      if (badSegment(name)) {
        skipped++;
        continue;
      }
      if (flat && name.endsWith('.md')) {
        const r = readSkill(join(dir, name));
        if (r === 'skip') skipped++;
        else if (r.name) out.push({ name: r.name.slice(0, 128), description: (r.description ?? '').slice(0, 1024), source });
        continue;
      }
      const d = realDir(dir, [name]);
      if (d === undefined) {
        skipped++;
        continue;
      }
      const r = readSkill(join(d, 'SKILL.md'));
      if (r === 'skip') skipped++;
      else if (r.name) out.push({ name: r.name.slice(0, 128), description: (r.description ?? '').slice(0, 1024), source });
    }
  };
  // Project root: nearest `.git` from the session cwd upwards, never above /ws (or above /presets/<h> for presets).
  const preset = /^\/presets\/([0-9a-f]{32})(\/.*)?$/.exec(cwd);
  const base = preset ? join(roots.presets, preset[1]!) : roots.ws;
  const rel = preset ? (preset[2] ?? '').replace(/^\//, '') : cwd.replace(/^\/data\/ws\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/?/, '');
  const segs = rel === '' ? [] : rel.split('/');
  if (segs.some(badSegment)) throw new WsError('bad-cwd');
  let projectRoot: string[] | undefined;
  for (let n = segs.length; n >= 0; n--) {
    const at = realDir(base, segs.slice(0, n));
    if (at === undefined) continue;
    if (lst(join(at, '.git')) !== undefined) {
      projectRoot = segs.slice(0, n);
      break;
    }
  }
  if (projectRoot !== undefined) {
    for (const d of shape.projectSkillDirs) collect(realDir(base, [...projectRoot, ...d.path]), 'workspace', d.flatMarkdown === true);
  }
  // Personal skills: only <root>/skills/*/SKILL.md, entered with lstat (a link or non-directory is skipped).
  collect(realDir(roots.dshHome, [shape.dshHomeSkills]), 'personal');
  collect(realDir(roots.agentsHome, [shape.agentsHomeSkills]), 'personal');
  const seen = new Set<string>();
  const skills = out.filter((s) => (seen.has(`${s.source}:${s.name}`) ? false : (seen.add(`${s.source}:${s.name}`), true)));
  return { skills, skipped, partial: out.length >= 200 };
}

/**
 * Spec 042 AC10: the SKILL.md of a WORKSPACE skill named `name` (front-matter name, the same directory set and project
 * root as `index-skills`). Never reads /roots (personal skills): the sandbox of this operation does not mount them.
 * Opened with O_NOFOLLOW and re-checked with fstat (regular file, one link); at most 64 KiB is returned. A directory on the
 * way swapped for a link after its lstat can at worst lead to another file of this instance's own read-only workspace mount.
 */
export function readSkillBody(cwd: string, name: string, roots: { ws: string; presets: string }, shape: WorkspaceShape): { found: false } | { found: true; content: string; truncated: boolean } {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new WsError('bad-name');
  const { base, projectRoot } = projectRootOf(cwd, roots);
  if (projectRoot === undefined) return { found: false };
  for (const d of shape.projectSkillDirs) {
    const dir = realDir(base, [...projectRoot, ...d.path]);
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir).toSorted()) {
      if (badSegment(entry)) continue;
      let path: string;
      if (d.flatMarkdown === true && entry.endsWith('.md')) path = join(dir, entry);
      else {
        const sub = realDir(dir, [entry]);
        if (sub === undefined) continue;
        path = join(sub, 'SKILL.md');
      }
      const r = readSkill(path);
      if (r === 'skip' || r.name !== name) continue;
      return readWhole(path);
    }
  }
  return { found: false };
}

const SKILL_BODY_MAX = 64 * 1024;
function readWhole(path: string): { found: false } | { found: true; content: string; truncated: boolean } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return { found: false };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) return { found: false };
    const buf = Buffer.alloc(Math.min(st.size, SKILL_BODY_MAX));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { found: true, content: buf.subarray(0, n).toString('utf8').replace(/\uFFFD$/, ''), truncated: st.size > SKILL_BODY_MAX };
  } finally {
    closeSync(fd);
  }
}

/** The project root of a session cwd: nearest `.git` upwards, never above /ws (or /presets/<h> for presets). */
function projectRootOf(cwd: string, roots: { ws: string; presets: string }): { base: string; projectRoot: string[] | undefined } {
  if (!/^\/(data\/ws|presets)\//.test(cwd) || cwd.includes('\u0000') || cwd.split('/').includes('..')) throw new WsError('bad-cwd');
  const preset = /^\/presets\/([0-9a-f]{32})(\/.*)?$/.exec(cwd);
  const base = preset ? join(roots.presets, preset[1]!) : roots.ws;
  const rel = preset ? (preset[2] ?? '').replace(/^\//, '') : cwd.replace(/^\/data\/ws\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/?/, '');
  const segs = rel === '' ? [] : rel.split('/');
  if (segs.some(badSegment)) throw new WsError('bad-cwd');
  for (let n = segs.length; n >= 0; n--) {
    const at = realDir(base, segs.slice(0, n));
    if (at === undefined) continue;
    if (lst(join(at, '.git')) !== undefined) return { base, projectRoot: segs.slice(0, n) };
  }
  return { base, projectRoot: undefined };
}

/** Deletes everything inside each root without following links (explicit stack). */
export function reset(roots: readonly string[]): { removed: number } {
  let removed = 0;
  for (const root of roots) {
    const top = lst(root);
    if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) continue;
    const stack: { path: string; visited: boolean }[] = readdirSync(root).map((n) => ({ path: join(root, n), visited: false }));
    while (stack.length > 0) {
      const item = stack.pop()!;
      const st = lst(item.path);
      if (st === undefined) continue;
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (!item.visited) {
          stack.push({ path: item.path, visited: true });
          for (const n of readdirSync(item.path)) stack.push({ path: join(item.path, n), visited: false });
        } else {
          rmdirSync(item.path);
          removed++;
        }
      } else {
        unlinkSync(item.path);
        removed++;
      }
    }
  }
  return { removed };
}

/** ustar of the workspace and preset directories; links, special files and hard links are refused (counted). */
export function exportTar(roots: readonly { root: string; prefix: string }[], write: (b: Buffer) => void, maxBytes = 512 * 1024 * 1024): { files: number; refused: number; bytes: number } {
  let files = 0;
  let refused = 0;
  let bytes = 0;
  // eslint-disable-next-line unicorn/consistent-function-scoping -- the tar header writer belongs to the export
  const header = (name: string, size: number, type: '0' | '5') => {
    const h = Buffer.alloc(512);
    const n = Buffer.from(name, 'utf8');
    if (n.length > 100) {
      const cut = name.lastIndexOf('/', 154);
      Buffer.from(name.slice(cut + 1)).copy(h, 0);
      Buffer.from(name.slice(0, cut)).copy(h, 345);
    } else n.copy(h, 0);
    h.write(type === '5' ? '0000755\0' : '0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(type, 156, 'latin1');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    return h;
  };
  for (const { root, prefix } of roots) {
    const top = lst(root);
    if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) continue;
    const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    while (stack.length > 0) {
      const { dir, depth } = stack.pop()!;
      for (const name of readdirSync(dir).toSorted()) {
        const p = join(dir, name);
        const rel = `${prefix}/${relative(root, p)}`;
        if (badSegment(name) || depth >= MAX_DEPTH || Buffer.byteLength(rel) > 250) {
          refused++;
          continue;
        }
        const st = lst(p);
        if (st === undefined) continue;
        if (st.isDirectory() && !st.isSymbolicLink()) {
          write(header(`${rel}/`, 0, '5'));
          stack.push({ dir: p, depth: depth + 1 });
        } else if (st.isFile() && st.nlink === 1) {
          if (bytes + st.size > maxBytes) throw new WsError('export-too-large');
          let fd: number;
          try {
            fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
          } catch {
            refused++;
            continue;
          }
          try {
            const buf = Buffer.alloc(st.size);
            readSync(fd, buf, 0, st.size, 0);
            write(header(rel, buf.length, '0'));
            write(buf);
            write(Buffer.alloc((512 - (buf.length % 512)) % 512));
            files++;
            bytes += buf.length;
          } finally {
            closeSync(fd);
          }
        } else refused++;
      }
    }
  }
  write(Buffer.alloc(1024));
  return { files, refused, bytes };
}

/**
 * Spec 043 AC13 (`index-plugins`): plugin directories of an authoring workspace, depth ≤ 4 from /ws. A directory counts when
 * its `package.json` is a regular single-link file of ≤ 64 KiB (opened O_NOFOLLOW, fstat-checked) whose JSON carries the
 * dialect's marker key path (`PACK_SHAPE.bundleKey`); only `name` and `version` are taken. Links, hard links and special
 * files are skipped and counted; `node_modules`, `.git` and quarantine directories are not entered. ≤ 100 results.
 */
export function indexPlugins(root: string, bundleKey: readonly string[]): { plugins: { path: string; name: string; version: string }[]; skipped: number; partial: boolean } {
  const plugins: { path: string; name: string; version: string }[] = [];
  let skipped = 0;
  let partial = false;
  const top = lst(root);
  if (top === undefined || !top.isDirectory() || top.isSymbolicLink()) return { plugins, skipped, partial };
  const stack: { dir: string; rel: string; depth: number }[] = [{ dir: root, rel: '', depth: 0 }];
  while (stack.length > 0) {
    const { dir, rel, depth } = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir).toSorted();
    } catch {
      skipped++;
      continue;
    }
    for (const name of names) {
      const p = join(dir, name);
      const childRel = rel === '' ? name : `${rel}/${name}`;
      if (badSegment(name) || /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(name)) {
        skipped++;
        continue;
      }
      const st = lst(p);
      if (st === undefined) continue;
      if (st.isSymbolicLink()) {
        skipped++;
        continue;
      }
      if (st.isDirectory()) {
        const lower = name.toLowerCase();
        if (lower === 'node_modules' || lower === '.git' || lower.startsWith('.guling-quarantine-')) continue;
        if (depth + 1 <= 4) stack.push({ dir: p, rel: childRel, depth: depth + 1 });
        continue;
      }
      if (name !== 'package.json' || rel === '') {
        if (!st.isFile()) skipped++;
        continue;
      }
      if (!st.isFile() || st.nlink !== 1 || st.size > 65_536) {
        skipped++;
        continue;
      }
      let fd: number;
      try {
        fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
      } catch {
        skipped++;
        continue;
      }
      try {
        const f = fstatSync(fd);
        if (!f.isFile() || f.nlink !== 1 || f.size > 65_536) {
          skipped++;
          continue;
        }
        const buf = Buffer.alloc(f.size);
        readSync(fd, buf, 0, f.size, 0);
        let m: unknown;
        try {
          m = JSON.parse(buf.toString('utf8'), (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
        } catch {
          skipped++;
          continue;
        }
        let cur: unknown = m;
        for (const k of bundleKey) cur = cur !== null && typeof cur === 'object' && Object.hasOwn(cur, k) ? (cur as Record<string, unknown>)[k] : undefined;
        const o = m as { name?: unknown; version?: unknown };
        if (cur === undefined || cur === null || typeof o.name !== 'string' || typeof o.version !== 'string' || o.name.length > 214 || o.version.length > 64) continue;
        if (plugins.length >= 100) {
          partial = true;
          continue;
        }
        plugins.push({ path: rel, name: o.name, version: o.version });
      } finally {
        closeSync(fd);
      }
    }
  }
  plugins.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { plugins, skipped, partial: partial || skipped > 0 };
}

/**
 * Spec 053 ("修改此插件"): writes the files the launcher staged in `payloadPath` (JSON `[{ path, base64 }]`, from an
 * installed archive the server read and checked) into a NEW directory `target` (workspace-relative) of `wsRoot`. Every
 * existing segment must be a real directory (never a link); the last segment must not exist; files are created
 * exclusively without following links. Limits: ≤ 300 files, ≤ 1 MiB each, ≤ 16 MiB in all, depth ≤ 16.
 */
export function seed(payloadPath: string, wsRoot: string, target: string): { written: number; bytes: number } {
  const segs = target.split('/');
  if (segs.length === 0 || segs.length > 32 || segs.some(badSegment)) throw new WsError('target-invalid');
  const st = lst(payloadPath);
  if (st === undefined || !st.isFile() || st.size > 24 * 1024 * 1024) throw new WsError('payload-invalid');
  const raw = JSON.parse(readWholeText(payloadPath)) as unknown;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 300) throw new WsError('payload-invalid');
  const files = raw.map((f) => {
    const o = f as { path?: unknown; base64?: unknown };
    if (typeof o.path !== 'string' || typeof o.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(o.base64)) throw new WsError('payload-invalid');
    const parts = o.path.split('/');
    if (parts.length > 16 || parts.some(badSegment)) throw new WsError('path-invalid');
    const data = Buffer.from(o.base64, 'base64');
    if (data.length > 1024 * 1024) throw new WsError('file-too-large');
    return { parts, data };
  });
  if (files.reduce((n, f) => n + f.data.length, 0) > 16 * 1024 * 1024) throw new WsError('payload-too-large');
  // The target directory: existing parents must be real directories; the last one is created here (refused if present).
  let cur = wsRoot;
  for (const [i, s] of segs.entries()) {
    cur = join(cur, s);
    const t = lst(cur);
    if (i === segs.length - 1) {
      if (t !== undefined) throw new WsError('target-exists');
      mkdirSync(cur, { mode: 0o755 });
    } else if (t === undefined) mkdirSync(cur, { mode: 0o755 });
    else if (!t.isDirectory() || t.isSymbolicLink()) throw new WsError('target-invalid');
  }
  const root = cur;
  let bytes = 0;
  for (const f of files) {
    let dir = root;
    for (const d of f.parts.slice(0, -1)) {
      dir = join(dir, d);
      const t = lst(dir);
      if (t === undefined) mkdirSync(dir, { mode: 0o755 });
      else if (!t.isDirectory() || t.isSymbolicLink()) throw new WsError('path-invalid');
    }
    const fd = openSync(join(dir, f.parts.at(-1)!), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      writeFileSync(fd, f.data);
    } finally {
      closeSync(fd);
    }
    bytes += f.data.length;
  }
  return { written: files.length, bytes };
}

function readWholeText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const [op, arg] = process.argv.slice(2);
  try {
    if (op === 'quarantine') process.stdout.write(JSON.stringify(quarantine(['/ws', '/presets'], '/ws', parseWorkspaceShape(process.env.WSOPS_SHAPE))));
    else if (op === 'read-skill') process.stdout.write(JSON.stringify(readSkillBody(arg ?? '', process.argv[4] ?? '', { ws: '/ws', presets: '/presets' }, parseWorkspaceShape(process.env.WSOPS_SHAPE))));
    else if (op === 'index-skills') process.stdout.write(JSON.stringify(indexSkills(arg ?? '', { ws: '/ws', presets: '/presets', dshHome: '/roots/dsh-home', agentsHome: '/roots/agents-home' }, parseWorkspaceShape(process.env.WSOPS_SHAPE))));
    else if (op === 'reset') process.stdout.write(JSON.stringify(reset(['/ws', '/presets'])));
    else if (op === 'seed') process.stdout.write(JSON.stringify(seed('/seed/payload.json', '/ws', arg ?? '')));
    else if (op === 'index-plugins') {
      const shape = JSON.parse(process.env.PACK_SHAPE ?? '') as { bundleKey?: unknown };
      if (!Array.isArray(shape.bundleKey) || !shape.bundleKey.every((k) => typeof k === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(k))) throw new WsError('bad-shape');
      process.stdout.write(JSON.stringify(indexPlugins('/ws', shape.bundleKey as string[])));
    }
    else if (op === 'export') {
      const r = exportTar([{ root: '/ws', prefix: 'ws' }, { root: '/presets', prefix: 'presets' }], (b) => process.stdout.write(b));
      process.stderr.write(JSON.stringify(r));
    } else throw new WsError('bad-op');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error instanceof WsError ? error.message : 'wsops-failed' }));
    process.exitCode = 3;
  }
}
