// PX-E15 (NOT product): pack or index a workspace directory INSIDE a preparation sandbox. Never follows links: lstat
// only; rejects symlinks, hard links (nlink > 1), FIFOs, sockets, devices and bad path segments. Output: JSON on stdout.
// Usage: node pack.mjs pack|index <dir>
import { lstatSync, readdirSync, openSync, readSync, closeSync, constants } from 'node:fs';
import { join } from 'node:path';
const [mode, root] = process.argv.slice(2);
const MAX_SEG = 255;
// eslint-disable-next-line no-control-regex -- path segments with control characters are rejected
const badSeg = (s) => s === '' || s === '.' || s === '..' || s.includes('/') || /[\x00-\x1f\x7f]/.test(s) || Buffer.byteLength(s) > MAX_SEG;
const rejects = [];
const files = [];
function walk(dir, rel) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (badSeg(name)) { rejects.push({ path: JSON.stringify(r), reason: 'bad-path-segment' }); continue; }
    const st = lstatSync(p);
    if (st.isSymbolicLink()) rejects.push({ path: r, reason: 'symlink' });
    else if (st.isDirectory()) walk(p, r);
    else if (st.isFIFO()) rejects.push({ path: r, reason: 'fifo' });
    else if (st.isSocket()) rejects.push({ path: r, reason: 'socket' });
    else if (st.isBlockDevice() || st.isCharacterDevice()) rejects.push({ path: r, reason: 'device' });
    else if (!st.isFile()) rejects.push({ path: r, reason: 'other' });
    else if (st.nlink > 1) rejects.push({ path: r, reason: 'hardlink' });
    else {
      // O_NOFOLLOW: a race replacing the file with a link fails here instead of being followed.
      const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      const buf = Buffer.alloc(Math.min(st.size, 1 << 20)); readSync(fd, buf, 0, buf.length, 0); closeSync(fd);
      files.push({ path: r, bytes: buf.length, ...(mode === 'pack' ? { b64: buf.toString('base64').slice(0, 64) } : {}) });
    }
  }
}
walk(root, '');
const skills = mode === 'index' ? files.filter((f) => /(^|\/)SKILL\.md$/.test(f.path)).map((f) => f.path) : undefined;
console.log(JSON.stringify({ mode, ok: mode === 'index' || rejects.length === 0, rejects, files: files.map((f) => f.path), skills }));
