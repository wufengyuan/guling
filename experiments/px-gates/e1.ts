// PX-E1 (ADR-0044): long-lived DSH ACP in a gVisor sandbox inside the fixed host container.
// Startup to first session (first start and cold restart with existing DSH_HOME), resident memory incl. gVisor,
// cgroup limits and disk quota in effect, ACP over sandbox stdio, model requests (streaming) and session MCP through
// the socket relay with stamps; relay overhead. Baseline (ADR-0014) and personal (ADR-0045) compositions.
// Run from experiments/: node px-gates/e1.ts [runs=5]   -> .tmp/px-gates/e1.json
import { ask, baselinePatch, pct, personalPatch, providerPatch, px, save, sleep, startInstance, startUpstream, type Upstream } from './lib.ts';
const st = (xs: number[]) => { const w = xs.slice(10); return { n: w.length, p50: +pct(w, 50).toFixed(2), p95: +pct(w, 95).toFixed(2) }; };

const RUNS = Number(process.argv[2] ?? 5);
const out: Record<string, any> = { date: new Date().toISOString(), state: await px('/state') };
const up = await startUpstream();

async function oneStart(id: string, patches: string[], keepDirs: boolean, turn: boolean) {
  const inst = await startInstance({ id, patches, up, keepDirs });
  try {
    const tInit = performance.now() - inst.t0;
    up.creds.set(`gls_${id}`, { inst: id, tenant: 't1' });
    const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [{ type: 'http', name: 'guling', url: `http://127.0.0.1:18081/mcp/${id}`, headers: [{ name: 'x-guling-session', value: `gls_${id}` }] }] });
    const tSession = performance.now() - inst.t0;
    const r: Record<string, any> = { id, keepDirs, tInitMs: Math.round(tInit), tSessionMs: Math.round(tSession) };
    if (turn) {
      const before = up.sim.requests.length;
      const p = await inst.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hello [[call:*whoami {}]]' }] });
      r.stopReason = p.stopReason;
      r.tFirstTurnMs = Math.round(performance.now() - inst.t0);
      r.modelRequests = up.sim.requests.slice(before).map((q) => ({ stream: q.body.stream === true, stamp: typeof q.headers['x-guling-stamp'] === 'string', tools: (q.body.tools ?? []).length }));
      r.statsAfterTurn = await px(`/instances/${id}/stats`);
      await sleep(5000);
      r.statsIdle5s = await px(`/instances/${id}/stats`);
      r.du = await px(`/instances/${id}/du`);
    }
    return r;
  } finally {
    await inst.close();
  }
}

const compositions: Record<string, string[]> = { baseline: [providerPatch(), baselinePatch()], personal: [providerPatch(), personalPatch()] };
for (const [name, patches] of Object.entries(compositions)) {
  const id = `e1-${name}`;
  const first = await oneStart(id, patches, false, true);
  const restarts = [];
  for (let i = 0; i < RUNS; i++) restarts.push(await oneStart(id, patches, true, i === RUNS - 1));
  const sess = restarts.map((r) => r.tSessionMs);
  out[name] = { first, restarts, coldRestartSessionMs: { p50: pct(sess, 50), p95: pct(sess, 95), max: Math.max(...sess) } };
  console.log(name, JSON.stringify(out[name].coldRestartSessionMs), 'first', first.tSessionMs, 'idleMiB', first.statsIdle5s.memoryCurrentMiB, first.statsIdle5s.memoryStatMiB);
}

// Personal composition: native local tools reach the sandbox kernel, not the host.
{
  const inst = await startInstance({ id: 'e1-tools', patches: compositions.personal!, up });
  try {
    const r = await ask(inst, up, '/ws', '[[call:bash {"command":"id; uname -r; cat /proc/self/cgroup 2>&1 | head -3; ls /"}]]');
    out.personalTools = { tools: r.tools, bash: r.toolResults };
  } finally { await inst.close(); }
}

// Limits: memory (OOM), pids, disk quota (per-instance tmpfs, experiment form).
const exec = (spec: Record<string, unknown>) => px('/exec', { timeoutMs: 60_000, ...spec });
out.limits = {
  memory: await exec({ memoryMiB: 256, args: ['/usr/local/bin/node', '-e', 'const a=[];for(let i=0;i<64;i++){a.push(Buffer.alloc(16*1024*1024,1));console.log((i+1)*16)}'] }),
  pids: await exec({ pids: 64, args: ['/bin/sh', '-c', 'n=0; for i in $(seq 1 120); do sleep 30 & n=$((n+1)); done 2>&1 | tail -2; echo started=$n; jobs | wc -l'] }),
  disk: await exec({ diskMiB: 64, args: ['/bin/sh', '-c', 'dd if=/dev/zero of=/ws/big bs=1M count=100 2>&1 | tail -1; dd if=/dev/zero of=/dsh-home/big2 bs=1M count=10 2>&1 | tail -1; df -k /ws /dsh-home | tail -2'] }),
};
for (const k of ['memory', 'pids', 'disk']) out.limits[k].stdout = String(out.limits[k].stdout).split('\n').slice(-6).join('\n');

// Relay overhead: direct from the host container vs. through the relay socket vs. from inside the sandbox.
{
  const bup: Upstream = await startUpstream({ requireStamp: false });
  bup.creds.set('glm3_bench', { inst: 'e1-bench', tenant: 't1' });
  const url = `${bup.url}/v1/models`;
  const direct = (await px('/bench', { url, n: 60, cred: 'glm3_bench' })).times as number[];
  // relay socket of a running instance (no sandbox traffic at that moment)
  const inst = await startInstance({ id: 'e1-bench', patches: compositions.baseline!, up: bup, modelKey: 'glm3_bench', noDp: true });
  const viaRelay = (await px('/bench', { url, n: 60, cred: 'glm3_bench', socketPath: '/var/lib/px/inst/e1-bench/up/model.sock' })).times as number[];
  await inst.close();
  const sbx = await px('/exec', { id: 'e1-bench', modelKey: 'glm3_bench', upstreams: { model: bup.url }, env: { PX_EXEC: JSON.stringify(['/usr/local/bin/node', '/opt/px/bench.mjs', '60']) }, timeoutMs: 120_000 });
  const inSandbox = (JSON.parse(String(sbx.stdout).trim().split('\n').pop()!).times) as number[];
  out.relayOverheadMs = { direct: st(direct), viaRelaySocket: st(viaRelay), fromSandboxThroughForwarderAndRelay: st(inSandbox), stampsVerified: bup.decisions.filter((d) => d.ok).length, stampMissing: bup.decisions.filter((d) => d.reason === 'missing-stamp').length };
  console.log('relay', JSON.stringify(out.relayOverheadMs));
  await bup.close();
}

out.residueAfter = (await px('/state')).residue;
console.log('saved', save('e1.json', out));
await up.close();

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
