// PX-E12 / review H3 (NOT product): taint-rebuild quarantine of a workspace, run INSIDE a preparation sandbox.
// Never follows links (lstat only). At every depth: moves .agents, .dsh, AGENTS.md, .guling-root into
// <root>/.guling-quarantine-<t>/<relative path>; for every .git directory: moves .git/hooks, backs up .git/config and
// rewrites it without execution-capable keys. A .git/config that is not a regular file is moved, not read.
// Usage: node quarantine.mjs <workspace-root>   -> JSON report on stdout
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
const root = process.argv[2];
const q = join(root, `.guling-quarantine-${Date.now()}`);
const MOVE = new Set(['.agents', '.dsh', 'AGENTS.md', '.guling-root']);
const report = { moved: [], gitConfigs: [], removedKeys: [] };
const move = (p) => { const dst = join(q, relative(root, p)); mkdirSync(dirname(dst), { recursive: true }); renameSync(p, dst); report.moved.push(relative(root, p)); };
// Execution-capable git configuration (sections dropped whole, or keys dropped from [core] / [sequence] / [diff] / [merge]).
const DROP_SECTIONS = /^\[(alias|filter|credential|include|includeIf|url|http|remote\b.*|submodule|uploadpack|receive|gpg|protocol)\b/i;
const DROP_KEYS = /^\s*(hooksPath|fsmonitor|sshCommand|pager|editor|askPass|gitProxy|textconv|command|driver|external|program|helper|attributesFile|excludesFile|worktree|sharedRepository)\s*=/i;
function sanitize(cfgPath) {
  const st = lstatSync(cfgPath);
  if (!st.isFile() || st.nlink > 1) { move(cfgPath); return; }
  const dst = join(q, relative(root, cfgPath)); mkdirSync(dirname(dst), { recursive: true }); copyFileSync(cfgPath, dst);
  const out = []; let dropping = false;
  for (const line of readFileSync(cfgPath, 'utf8').split('\n')) {
    if (/^\s*\[/.test(line)) { dropping = DROP_SECTIONS.test(line.trim()); if (dropping) { report.removedKeys.push(line.trim()); continue; } }
    if (dropping) { report.removedKeys.push(line.trim()); continue; }
    if (DROP_KEYS.test(line)) { report.removedKeys.push(line.trim()); continue; }
    out.push(line);
  }
  writeFileSync(cfgPath, out.join('\n'));
  report.gitConfigs.push(relative(root, cfgPath));
}
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (p === q || name.startsWith('.guling-quarantine-')) continue;
    const st = lstatSync(p);
    if (MOVE.has(name)) { move(p); continue; }
    if (name === '.git' && st.isDirectory()) {
      const hooks = join(p, 'hooks');
      try { lstatSync(hooks); move(hooks); } catch { /* none */ }
      try { lstatSync(join(p, 'config')); sanitize(join(p, 'config')); } catch { /* none */ }
      continue; // do not descend into object stores
    }
    if (st.isDirectory()) walk(p); // symlinks are never followed (lstat)
  }
}
walk(root);
console.log(JSON.stringify(report));
