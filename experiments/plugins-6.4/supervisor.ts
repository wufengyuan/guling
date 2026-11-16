// Spec 038 T001 / E1 (f): external supervisor, form A (spec 034 design 4.2). Own container, own PID and network
// namespaces, uid 10002, no capabilities. Observes the runner only through the read-only bound per-runner cgroup
// slice and the two state volumes; never trusts anything the runner reports.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const SLICE = process.env.SLICE ?? '/obs/slice';
const CALLS = process.env.OBS_CALLS ?? '/obs/calls';
const RUNSC = process.env.OBS_RUNSC ?? '/obs/runsc';
const BASELINE = Number(process.env.BASELINE ?? 2);

// runsc keeps an empty `null-netns` file in its root after the first sandbox; it is not call state.
const known = (n: string) => { if (n !== 'null-netns') return false; const st = statSync(join(RUNSC, n)); return st.isFile() && st.size === 0; };
const t = <T>(f: () => T): T | string => { try { return f(); } catch (e) { return `ERR ${(e as NodeJS.ErrnoException).code}`; } };
function countProcs(dir: string): number {
  let n = readFileSync(join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).length;
  for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) n += countProcs(join(dir, d.name));
  return n;
}
function verify(): Record<string, unknown> {
  const t0 = performance.now();
  const kids = readdirSync(SLICE, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (kids.length !== 1) return { clean: false, reason: 'container-cgroup-count', count: kids.length, ms: performance.now() - t0 };
  const cdir = join(SLICE, kids[0].name);
  const runnerInstance = statSync(cdir).ino;
  const processCount = countProcs(cdir);
  const leaf = Object.fromEntries(readdirSync(cdir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => [d.name, readFileSync(join(cdir, d.name, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).length]));
  const residualCgroups = t(() => readdirSync(join(cdir, 'guling-plugin'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name));
  const calls = t(() => readdirSync(CALLS));
  const runsc = t(() => readdirSync(RUNSC));
  const callsDirEmpty = Array.isArray(calls) && calls.length === 0;
  const runscStateEmpty = Array.isArray(runsc) && runsc.filter((n) => !known(n)).length === 0;
  const runscDetail = Array.isArray(runsc) ? runsc.map((n) => { const st = statSync(join(RUNSC, n)); return `${n}:${st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'}:${st.size}:${(st.mode & 0o7777).toString(8)}`; }) : runsc;
  const clean = processCount === BASELINE && Array.isArray(residualCgroups) && residualCgroups.length === 0 && callsDirEmpty && runscStateEmpty;
  return { clean, form: 'A', runnerInstance, processCount, perChildProcs: leaf, residualCgroups, callsDirEmpty, runscStateEmpty, calls, runsc: runscDetail, events: t(() => readFileSync(join(cdir, 'cgroup.events'), 'utf8').trim().replace(/\n/g, ' ')), ms: +(performance.now() - t0).toFixed(2) };
}
createServer((req, res) => {
  let v: unknown;
  try { v = req.url?.startsWith('/v1/verify') ? verify() : { ok: true, uid: process.getuid?.(), status: readFileSync('/proc/self/status', 'utf8').match(/^CapEff:.*$/m)?.[0] }; }
  catch (e) { v = { clean: false, error: String(e) }; }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v));
}).listen(9444, '0.0.0.0');
