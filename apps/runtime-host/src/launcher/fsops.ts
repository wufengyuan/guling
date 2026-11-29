#!/usr/bin/env node
// Filesystem operations on instance data, run by the launcher as a short-lived child under an unprivileged uid
// (65534 for `data/`, 10010 for a host-owned `up/`) with an empty environment and no inherited descriptors (spec 039
// design 3.1, from the PX prototype `fsops.ts`; its `naive-read` and `rmSync` are not kept).
// Spec 040 adds `placeholders` (rebuild the profile directory with empty mount points, design 4.3) and `pnpmrc` (the
// preparation sandbox's pnpm settings, T001 E2). No operation ever opens a file for reading (fs-boundary test).
// Usage: node fsops.ts mkdirs <dir> <name,name,...> | safe-rm <path> | empty <dir> | placeholders <dir> <json> | pnpmrc <home> <json>
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Deletes a tree without following any symbolic link: lstat + unlink / rmdir only (ADR-0045). With `dev`, a directory on
 * another device (a mount point, e.g. a still-bound persistent workspace) is never entered: the removal fails instead.
 */
export function safeRemove(path: string, dev?: number): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    if (dev !== undefined && st.dev !== dev) throw new Error('mount point below');
    for (const name of readdirSync(path)) safeRemove(join(path, name), dev ?? st.dev);
    rmdirSync(path);
  } else unlinkSync(path);
}

/** Removes everything inside `dir` (never `dir` itself, never following links, never crossing into another mount). */
export function emptyDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error('not a directory');
  for (const name of readdirSync(dir)) safeRemove(join(dir, name), st.dev);
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function mkdirs(dir: string, names: string[]): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error('not a directory');
  for (const n of names) {
    if (!NAME.test(n)) throw new Error('bad name');
    try {
      const e = lstatSync(join(dir, n));
      if (!e.isDirectory()) throw new Error('not a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(join(dir, n), { mode: 0o700 });
    }
  }
}

const ENTRY = /^[A-Za-z0-9._-]{1,64}$/;
const REL = /^[a-z0-9-]+(\/[a-z0-9-]+)?$/;

/**
 * Spec 040 AC6: deletes `<dsh-home>/<profileDir>` as a whole (never following links) and creates empty mount points for
 * the read-only entries; the home patch must be absent (created empty) or a regular file, else `mount-type-mismatch`.
 * Only empty files and directories are created; nothing is opened for reading.
 */
export function placeholders(dshHome: string, spec: { profileDir: string; entries: { name: string; kind: 'file' | 'dir' }[]; homePatch: string }): void {
  if (!REL.test(spec.profileDir) || !ENTRY.test(spec.homePatch) || !spec.entries.every((e) => ENTRY.test(e.name) && (e.kind === 'file' || e.kind === 'dir'))) throw new Error('bad spec');
  const top = lstatSync(dshHome);
  if (!top.isDirectory() || top.isSymbolicLink()) throw new Error('not a directory');
  const segs = spec.profileDir.split('/');
  // Every level of the profile directory is removed whole and recreated (a link at any level is removed, never followed).
  safeRemove(join(dshHome, segs[0]!));
  let cur = dshHome;
  for (const s of segs) {
    cur = join(cur, s);
    mkdirSync(cur, { mode: 0o700 });
  }
  for (const e of spec.entries) {
    if (e.kind === 'dir') mkdirSync(join(cur, e.name), { mode: 0o700 });
    else writeFileSync(join(cur, e.name), '', { mode: 0o600, flag: 'wx' });
  }
  const patch = join(dshHome, spec.homePatch);
  let st;
  try {
    st = lstatSync(patch);
  } catch {
    st = undefined;
  }
  if (st === undefined) writeFileSync(patch, '', { mode: 0o600, flag: 'wx' });
  else if (st.isSymbolicLink() || !st.isFile()) throw Object.assign(new Error('mount-type-mismatch'), { code: 'mount-type-mismatch' });
}

/** T001 E2: `$HOME/.config/pnpm/config.yaml` with integer settings only (fail fast instead of 140 s of retries). */
export function pnpmrc(home: string, settings: Record<string, number>): void {
  const lines = Object.entries(settings).map(([k, v]) => {
    if (!/^[a-zA-Z]{1,40}$/.test(k) || !Number.isInteger(v) || v < 0 || v > 600_000) throw new Error('bad setting');
    return `${k}: ${v}`;
  });
  // Fixed, not from the request: a package whose `engines` the sandbox's Node does not satisfy fails the preparation
  // (spec 040 REQ-KER-011 "引擎版本不兼容的组合包使准备失败"; pnpm only warns by default).
  lines.push('engineStrict: true');
  for (const d of ['.config', '.config/pnpm']) {
    const p = join(home, d);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('not a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(p, { mode: 0o700 });
    }
  }
  writeFileSync(join(home, '.config/pnpm/config.yaml'), `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [op, path, arg] = process.argv.slice(2);
  try {
    if (path === undefined || !path.startsWith('/')) throw new Error('bad path');
    if (op === 'mkdirs') mkdirs(path, (arg ?? '').split(',').filter(Boolean));
    else if (op === 'safe-rm') safeRemove(path);
    else if (op === 'empty') emptyDir(path);
    else if (op === 'placeholders') placeholders(path, JSON.parse(arg ?? '{}'));
    else if (op === 'pnpmrc') pnpmrc(path, JSON.parse(arg ?? '{}'));
    else throw new Error('bad op');
    process.stdout.write('{"ok":true}');
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: (error as NodeJS.ErrnoException).code ?? 'error' }));
    process.exitCode = 1;
  }
}
