#!/usr/bin/env node
// Filesystem operations on instance data, run by the launcher as a short-lived child under an unprivileged uid
// (65534 for `data/`, 10010 for a host-owned `up/`) with an empty environment and no inherited descriptors (spec 039
// design 3.1, from the PX prototype `fsops.ts`; its `naive-read` and `rmSync` are not kept).
// Usage: node fsops.ts mkdirs <dir> <name,name,...> | node fsops.ts safe-rm <path> | node fsops.ts empty <dir>
import { lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Deletes a tree without following any symbolic link: lstat + unlink / rmdir only (ADR-0045). */
export function safeRemove(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) safeRemove(join(path, name));
    rmdirSync(path);
  } else unlinkSync(path);
}

/** Removes everything inside `dir` (never `dir` itself, never following links). */
export function emptyDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error('not a directory');
  for (const name of readdirSync(dir)) safeRemove(join(dir, name));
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

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [op, path, arg] = process.argv.slice(2);
  try {
    if (path === undefined || !path.startsWith('/')) throw new Error('bad path');
    if (op === 'mkdirs') mkdirs(path, (arg ?? '').split(',').filter(Boolean));
    else if (op === 'safe-rm') safeRemove(path);
    else if (op === 'empty') emptyDir(path);
    else throw new Error('bad op');
    process.stdout.write('{"ok":true}');
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: (error as NodeJS.ErrnoException).code ?? 'error' }));
    process.exitCode = 1;
  }
}
