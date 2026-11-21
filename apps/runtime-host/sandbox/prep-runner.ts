// Process 1 of a profile preparation sandbox (spec 040 design 4.4). Holds no secret and reads nothing under DSH_HOME or
// HOME. Forwards 127.0.0.1:18082 → /run/up/pkg.sock (the instance's package-source relay), then runs the launcher-checked
// commands of `GULING_PREP` one after another (each ≤ 120 s), stdio piped (never inherited), keeping only the last
// 2 KiB of output for the report. Exits with the first failing command's code. The report is for logs only: the host
// decides from the exit status and the relay's served packages.
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';

const plan = JSON.parse(process.env.GULING_PREP ?? 'null') as { runs: { entry: string; args: string[] }[] } | null;
if (plan === null || !Array.isArray(plan.runs) || plan.runs.length === 0) {
  process.stderr.write('GULING_PREP missing\n');
  process.exit(64);
}
// Spec 041 (intake reference preparation): with GULING_VIEW_REGISTRY the loopback port is the job's own view registry
// over the candidate archive (no socket exists in that sandbox); otherwise the instance's `pkg` relay.
const viewRegistry = process.env.GULING_VIEW_REGISTRY;
// Spec 050: the view registry's `served {…}` lines (name@version, at most 2,000 — the intake report's package limit),
// reported for the launcher to check.
const served = new Map<string, { name: string; version: string }>();
let viewOut = '';
if (viewRegistry !== undefined) {
  const child = spawn(process.execPath, [viewRegistry], { env: { PATH: process.env.PATH ?? '', GULING_INTAKE_DIR: process.env.GULING_INTAKE_DIR ?? '/in', GULING_CORE_DIR: process.env.GULING_CORE_DIR ?? '' }, stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.on('data', (d: Buffer) => {
    viewOut = (viewOut + d.toString('utf8')).slice(-65_536);
    let nl = viewOut.indexOf('\n');
    while (nl >= 0) {
      const line = viewOut.slice(0, nl);
      viewOut = viewOut.slice(nl + 1);
      nl = viewOut.indexOf('\n');
      if (!line.startsWith('served ') || served.size >= 2_000) continue;
      try {
        const p = JSON.parse(line.slice(7)) as { name?: unknown; version?: unknown };
        if (typeof p.name === 'string' && typeof p.version === 'string') served.set(`${p.name}@${p.version}`, { name: p.name, version: p.version });
      } catch {
        // malformed line: ignored (the launcher re-checks the list anyway)
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('view registry not ready')), 10_000);
    child.stdout.on('data', (d: Buffer) => {
      if (d.toString().includes('view-registry ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', () => reject(new Error('view registry exited')));
  }).catch(() => {
    process.stderr.write('view registry failed\n');
    process.exit(65);
  });
} else {
  await new Promise<void>((resolve, reject) => {
    const server = createServer((c) => {
      const u = connect('/run/up/pkg.sock');
      c.pipe(u);
      u.pipe(c);
      c.on('error', () => u.destroy());
      u.on('error', () => c.destroy());
    });
    server.once('error', reject);
    server.listen(18082, '127.0.0.1', () => resolve());
  });
}
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !['GULING_PREP', 'GULING_VIEW_REGISTRY', 'GULING_INTAKE_DIR', 'GULING_CORE_DIR'].includes(k)) env[k] = v;
const report: { run: number; code: number | null; tail: string }[] = [];
let exitCode = 0;
for (const [i, run] of plan.runs.entries()) {
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(run.entry, run.args, { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (d: Buffer) => {
      tail = (tail + d.toString('utf8')).slice(-2048);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('error', () => undefined);
    child.on('close', (c, sig) => {
      clearTimeout(timer);
      report.push({ run: i, code: c, tail: tail.replace(/[^\x20-\x7e\n]/g, '?') });
      resolve(c ?? (sig ? 128 : 1));
    });
  });
  if (code !== 0) {
    exitCode = code ?? 1;
    break;
  }
}
// Spec 050: let the view registry's last `served` lines arrive (it writes each before answering the request).
if (viewRegistry !== undefined) await new Promise((r) => setTimeout(r, 200));
process.stdout.write(`${JSON.stringify({ report, ...(viewRegistry !== undefined ? { served: [...served.values()] } : {}) })}\n`);
process.exit(exitCode);
