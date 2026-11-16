// Spec 038 T001 / E1 driver: plays data-plane / server against the runner and its form-A supervisor.
// Runs in its own container on the runner network and the supervisor network; prints one JSON document.
import { performance } from 'node:perf_hooks';

const R = process.env.RUNNER_URL ?? 'http://runner:8080';
const S = process.env.SUP_URL ?? 'http://sup:9444';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function j(url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const v = await res.json().catch(() => ({}));
  return { status: res.status, ...v };
}
const verify = () => j(`${S}/v1/verify`);
const pct = (xs: number[], p: number) => { const s = xs.toSorted((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1); };
const stat = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: +Math.max(...xs).toFixed(1) });

const out: Record<string, unknown> = {};
const step = process.argv[2] ?? 'all';
for (let i = 0; i < 150; i++) { try { await j(`${R}/state`); await verify(); break; } catch { await sleep(200); } }

if (step === 'all') {
  out.state = await j(`${R}/state`);
  out.verify0 = await verify();
  out.probeDedicatedRoot = await j(`${R}/probe`, { op: 'info' });
  out.probeSlashRoot = await j(`${R}/probe`, { op: 'info', rootfs: '/' });
  out.probeTmpRwControl = await j(`${R}/probe`, { op: 'info', tmpMode: 'rw' });
  out.probeTmpNone = await j(`${R}/probe`, { op: 'info', tmpMode: 'none' });
  out.fork = await j(`${R}/probe`, { op: 'fork' });
  out.mem = await j(`${R}/probe`, { op: 'mem', timeoutMs: 30_000 });
  out.stateAfterMem = await j(`${R}/state`);
  out.list = await j(`${R}/call`, { request: { op: 'list' } });
  out.call1 = await j(`${R}/call`, { observe: true });
  out.verifyAfterCall = await verify();
  out.permGlobal = await j(`${R}/call`, { plugin: 'probe', request: { op: 'call', tool: 'probe', args: {} }, hookScope: 'global' });
  out.permPluginScope = await j(`${R}/call`, { plugin: 'probe', request: { op: 'call', tool: 'probe', args: {} }, hookScope: 'plugin' });

  // Latency: one fresh sandbox per call (incl. teardown + runner residue check) then supervisor verify, as data-plane would.
  const call: number[] = []; const ver: number[] = []; const both: number[] = []; const runMs: number[] = []; const verifyFailures: unknown[] = []; const inodes = new Set<number>();
  for (let i = 0; i < 60; i++) {
    const t0 = performance.now();
    const c = await j(`${R}/call`, { request: { op: 'call', tool: 'add', args: { a: i, b: 1 } } });
    const t1 = performance.now();
    const v = await verify();
    const t2 = performance.now();
    if (i < 5) continue; // warm-up
    call.push(t1 - t0); ver.push(t2 - t1); both.push(t2 - t0); runMs.push(c.runMs);
    inodes.add(v.runnerInstance);
    if (!v.clean || c.result?.structured?.sum !== i + 1) verifyFailures.push({ i, c: c.result, v });
  }
  out.latency = { callRoundTrip: stat(call), sandboxRunOnly: stat(runMs), supervisorVerify: stat(ver), callPlusVerify: stat(both), verifyFailures, distinctInodes: [...inodes] };
  out.bench = await j(`${R}/bench`, { n: 50 });

  // Residue detection and cleanup (N1)
  for (const kind of ['stray', 'detached']) {
    const made = await j(`${R}/residue/make`, { kind });
    const supView = await verify();
    const next = await j(`${R}/call`, {});
    const cleared = await j(`${R}/residue/clear`, {});
    const supAfter = await verify();
    const after = await j(`${R}/call`, {});
    out[`residue_${kind}`] = { made, supView, nextCallRefused: next.status === 503 && next.error === 'residue', nextCall: { status: next.status, error: next.error, residue: next.residue }, cleared, supAfter, callAfterClear: { status: after.status, sum: after.result?.structured?.sum, clean: after.residue?.clean } };
  }

  // Instance identity: stable without restart, changes after the runner exits and `restart: always` replaces it.
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) { ids.push((await verify()).runnerInstance); await sleep(100); }
  const before = ids[0];
  const t0 = performance.now();
  await j(`${R}/exit`, {});
  let seen: any = null; let changedAt = 0; let readyAt = 0; const trace: unknown[] = [];
  for (let i = 0; i < 300; i++) {
    await sleep(100);
    const v = await verify().catch((e) => ({ error: String(e) }));
    if (i % 5 === 0) trace.push({ ms: Math.round(performance.now() - t0), inode: v.runnerInstance, pc: v.processCount, clean: v.clean, reason: v.reason });
    if (!changedAt && v.runnerInstance && v.runnerInstance !== before) changedAt = performance.now() - t0;
    if (changedAt && v.clean) { seen = v; break; }
  }
  for (let i = 0; i < 100; i++) { try { const s = await j(`${R}/state`); if (s.pid) { readyAt = performance.now() - t0; break; } } catch { /* */ } await sleep(100); }
  const callAfterRestart = await j(`${R}/call`, {});
  out.restart = { inodeStableWithoutRestart: new Set(ids).size === 1, before, after: seen?.runnerInstance, inodeChanged: !!seen && seen.runnerInstance !== before, inodeChangedMs: Math.round(changedAt), cleanAfterRestartMs: seen ? Math.round(performance.now() - t0) : null, runnerReadyMs: Math.round(readyAt), verifyAfter: seen, trace, callAfterRestart: { sum: callAfterRestart.result?.structured?.sum, clean: callAfterRestart.residue?.clean } };
}
if (step === 'bench') out.bench = await j(`${R}/bench`, { n: Number(process.argv[3] ?? 30) });
if (step === 'matrix') {
  // Where does the per-call time go, and how does the per-sandbox CPU quota affect it? (E1 (e)(h))
  const n = Number(process.argv[3] ?? 30);
  for (const [name, body] of [
    ['true_cpu0.5', { variant: 'true' }], ['node_cpu0.5', { variant: 'node' }], ['echo_cpu0.5', { variant: 'echo' }],
    ['true_cpu1', { variant: 'true', limits: { cpuQuota: 100000 } }], ['node_cpu1', { variant: 'node', limits: { cpuQuota: 100000 } }], ['echo_cpu1', { variant: 'echo', limits: { cpuQuota: 100000 } }],
  ] as const) out[name] = await j(`${R}/bench`, { n, ...body });
}
console.log(JSON.stringify(out));
