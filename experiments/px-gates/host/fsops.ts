// PX gates (NOT product): host-side filesystem operations on instance data, run by pxhost as a child process that has
// dropped to the sandbox uid (review M1: every host-side operation on instance data runs as the sandbox uid; this child has
// no capabilities after setuid, although the host container itself holds CHOWN and DAC_OVERRIDE for runsc's gofer).
// Usage: node fsops.ts <op> <path> [arg]  -> JSON on stdout.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Delete a tree without following any symlink: lstat + unlink/rmdir only (ADR-0045 "删除时不跟随链接"). */
export function safeRemove(path: string): void {
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) safeRemove(join(path, name));
    rmdirSync(path);
  } else unlinkSync(path);
}
/** Negative control: a naive walk that FOLLOWS links, which ADR-0045 forbids on the host side. */
function naiveRead(path: string, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  let st; try { st = statSync(path); } catch (e) { out.push(`${path}: ${(e as NodeJS.ErrnoException).code}`); return out; }
  if (st.isDirectory()) { try { for (const n of readdirSync(path)) naiveRead(join(path, n), out, depth + 1); } catch (e) { out.push(`${path}/: ${(e as NodeJS.ErrnoException).code}`); } }
  else if (st.isFile()) { try { out.push(`${path}: ${readFileSync(path, 'utf8').slice(0, 60).replace(/\n/g, ' ')}`); } catch (e) { out.push(`${path}: ${(e as NodeJS.ErrnoException).code}`); } }
  else out.push(`${path}: special`);
  return out;
}

const [op, path, arg] = process.argv.slice(2) as [string, string, string | undefined];
let r: unknown;
try {
  if (op === 'mkdirs') { for (const d of (arg ?? '').split(',')) { mkdirSync(join(path, d), { recursive: true }); if (process.env.PX_DIR_MODE) chmodSync(join(path, d), Number(process.env.PX_DIR_MODE)); } r = { ok: true }; }
  else if (op === 'safe-rm') { safeRemove(path); r = { ok: true }; }
  else if (op === 'rmSync') { rmSync(path, { recursive: true, force: true }); r = { ok: true }; }
  else if (op === 'naive-read') r = { lines: naiveRead(path) };
  else if (op === 'caps') { const st = readFileSync('/proc/self/status', 'utf8'); r = Object.fromEntries(['Uid', 'CapEff', 'CapPrm', 'CapBnd', 'NoNewPrivs'].map((k) => [k, st.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1]])); }
  else if (op === 'write') { writeFileSync(path, arg ?? ''); r = { ok: true }; }
  else r = { error: 'op' };
} catch (e) { r = { ok: false, error: String((e as Error).message) }; }
process.stdout.write(JSON.stringify(r));
