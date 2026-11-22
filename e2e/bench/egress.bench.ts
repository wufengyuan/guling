#!/usr/bin/env node
// NFR-PERF-003 / spec 022 AC10 / AC15 / AC9 (pnpm bench:egress): the egress check under load, measured at the gateway.
//   BENCH_SCENARIO=main (default): 20 closed-loop sessions (each its own instance credential), context growing to about
//     32k tokens (128 KiB request body); each round pre-reviews a synthetic tool result as the data plane would (cache),
//     replays the previous assistant message (provider origin) and sends an egress request. Measures ruleMs and
//     checkMs = ruleMs + reviewMs (queueing included), auditMs, cache and provider-origin hit rates; nearest-rank
//     P50 / P95 / P99 / max. Pass: rule P95 < 30 ms and check P95 < 1.5 s, with a real local supervisor.
//   BENCH_SCENARIO=cold: the same without caches, pre-review or provider origin (reported only).
//   BENCH_SCENARIO=adversarial: AC9 B3 / B4 — 4 MiB adversarial bodies through the worker pool: median of 3 < 1500 ms,
//     event-loop delay during the judgement < 20 ms.
// --listener production (in process: real ModelGatewayService and listenGateway, in-memory instance / route / audit
// stand-ins); --listener personal (default) needs the local stack — a bench host registered only through tools/stack's
// ops_bench_host_pin, mTLS and relay stamps — and is reported as not run without it. Supervisor: BENCH_SUPERVISOR=ollama
// (default; host-local) or sim (verdict not-applicable). Synthetic data only.
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cpus, loadavg } from 'node:os';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { modelTokenMessage, testSuite } from '@guling/crypto';
import { compileFormats, ModelGatewayService, scriptedSupervisorReply, Supervisor, type EgressTiming, type SupervisorBackend } from '@guling/core';
import { listenGateway } from '../../apps/model-gateway/src/http.ts';
import { ScanPool } from '../../apps/model-gateway/src/scan-pool.ts';
import { CONSTRUCTS, plain, requestOf } from '../../packages/core/test/fixtures/egress-adversarial.ts';

const args = process.argv.slice(2);
const listener = args.includes('--listener') ? args[args.indexOf('--listener') + 1] : 'personal';
const scenario = process.env.BENCH_SCENARIO ?? 'main';
const mode = process.env.BENCH_SUPERVISOR ?? 'ollama';
const supUrl = process.env.BENCH_SUPERVISOR_URL ?? 'http://127.0.0.1:11434/v1';
const supModel = process.env.BENCH_SUPERVISOR_MODEL ?? 'qwen2.5:7b';
const suite = testSuite();
const seed = new Uint8Array(32).fill(9);
const rank = (xs: number[], p: number) => {
  const s = xs.toSorted((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
};
const pct = (xs: number[]) => ({ p50: rank(xs, 0.5), p95: rank(xs, 0.95), p99: rank(xs, 0.99), max: rank(xs, 1), n: xs.length });
const formats = [{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }];

if (scenario === 'adversarial') {
  // AC9 B3 / B4: the worker pool judges 4 MiB; the main thread keeps serving.
  const pool = new ScanPool({ formats, workers: 2 });
  const svc = gatewayService({ scanOffload: (t) => pool.scan(t) });
  const auth = { tenantId: '00000000-0000-4000-8000-0000000000aa', instanceId: 'bench-adv', egressAllowed: true, models: ['cloud-a'], instanceClass: 'space' };
  const route = { model: 'cloud-a', backend: 'cloud', backendModel: 'x', egress: true, rerouted: false, keyRef: null };
  const out: Record<string, unknown> = {};
  let worstMedian = 0;
  let worstDelay = 0;
  for (const c of CONSTRUCTS) {
    const times: number[] = [];
    let delay = 0;
    for (let r = 0; r < 3; r++) {
      const body = requestOf(plain(c, 4 * 1024 * 1024) + ` ${r}`);
      svc.ruleCache.clear();
      const h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      const t0 = performance.now();
      await svc.checkEgress(auth as never, route, body).catch(() => undefined);
      times.push(performance.now() - t0);
      h.disable();
      delay = Math.max(delay, h.max / 1e6);
    }
    const median = rank(times, 0.5);
    worstMedian = Math.max(worstMedian, median);
    worstDelay = Math.max(worstDelay, delay);
    out[c.name] = { medianMs: Math.round(median), maxEventLoopDelayMs: Number(delay.toFixed(1)) };
  }
  await pool.close();
  console.log(JSON.stringify({ scenario, constructs: out, worstMedianMs: Math.round(worstMedian), worstEventLoopDelayMs: Number(worstDelay.toFixed(1)), b3: worstMedian < 1500 ? 'pass' : 'fail', b4: worstDelay < 20 ? 'pass' : 'fail', note: 'event-loop delay includes the review stage (scripted supervisor, no model call): the judgement stage only would be lower' }));
  process.exit(worstMedian < 1500 && worstDelay < 20 ? 0 : 1);
}

if (listener !== 'production') {
  console.log(JSON.stringify({ scenario, listener, verdict: 'not-run', reason: 'the personal listener needs the local stack (bench host via tools/stack ops_bench_host_pin, mTLS, relay stamps); run with --listener production in process, or on the stack' }));
  process.exit(2);
}

function gatewayService(extra: Partial<ConstructorParameters<typeof ModelGatewayService>[0]> = {}) {
  return new ModelGatewayService({
    suite,
    tokenKeys: () => undefined,
    instances: { lookup: async () => undefined },
    routes: { get: async () => ({ backend: 'cloud', backendModel: 'gpt-bench', egress: true, keyRef: null }), list: async () => ['cloud-a'] },
    usage: { add: async () => undefined },
    audit: { record: async () => undefined },
    formats: compileFormats(formats),
    backends: new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }]]),
    defaultLocal: { backend: 'sim', model: 'x' },
    supervisor: new Supervisor({ backend: { complete: async (req) => scriptedSupervisorReply(req.user, seed, (k, d) => suite.hmac(k, d)).text }, canarySeed: seed, suite, initialServiceMs: 1 }),
    ...extra,
  });
}

// ── main / cold: production listener in process ───────────────────────────────────────────────────────────────
const backend: SupervisorBackend =
  mode === 'sim'
    ? { complete: async (req) => scriptedSupervisorReply(req.user, seed, (k, d) => suite.hmac(k, d)).text }
    : { async complete(req) {
        const res = await fetch(`${supUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: req.signal, body: JSON.stringify({ model: supModel, temperature: 0, max_tokens: req.maxTokens, stream: false, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }] }) });
        if (!res.ok) throw new Error(`supervisor ${res.status}`);
        return ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content;
      } };
const supervisor = new Supervisor({ backend, canarySeed: seed, suite, callTimeoutMs: Number(process.env.SUPERVISOR_CALL_TIMEOUT_MS ?? 4000), initialServiceMs: 500 });
// Calibration: 5 single batches of ~1 KiB synthetic text (before and after).
const calibrate = async () => {
  const ms: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    await supervisor.review('bench-cal', Array.from({ length: 5 }, (_, k) => `第${i}-${k}段合成随访记录：血压平稳，继续当前方案，嘱按时复查。`.repeat(4)), Date.now() + 60_000).catch(() => undefined);
    ms.push(performance.now() - t0);
  }
  return rank(ms, 0.5);
};
const S0 = await calibrate();

let rngState = 0x4_4_2026;
const rnd = () => ((rngState = (rngState * 1103515245 + 12345) >>> 0) / 2 ** 32);
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const handle = () => `h_${Array.from({ length: 20 }, () => B32[Math.floor(rnd() * 32)]).join('')}`;
// The fake "cloud": 800 ± 400 ms, answers with an assistant message carrying a tool call.
const cloud = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '已查看结果，继续查询下一项。', tool_calls: [{ id: `c${Math.floor(rnd() * 1e6)}`, type: 'function', function: { name: 'lab_query', arguments: JSON.stringify({ item: '血钾', days: 3 }) } }] }, finish_reason: 'tool_calls' }] })), 400 + rnd() * 800));
});
await new Promise<void>((r) => cloud.listen(0, '127.0.0.1', r));
const cloudUrl = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}/v1`;

const keys = generateKeyPairSync('ed25519');
const pool = new ScanPool({ formats, workers: 2 });
const timings: EgressTiming[] = [];
const T = '00000000-0000-4000-8000-0000000000bb';
const svc = gatewayService({
  tokenKeys: (v) => (v === 1 ? keys.publicKey : undefined),
  instances: { lookup: async (id) => (id.startsWith('bench-') ? { tenantId: T, egressAllowed: true, instanceClass: 'space' } : undefined) },
  supervisor,
  scanOffload: (t) => pool.scan(t),
  onTiming: (t) => timings.push(t),
});
const gw = await listenGateway(svc, { cloud: { url: cloudUrl }, sim: { url: cloudUrl } }, 0, '127.0.0.1');
const token = (id: string) => {
  const { list, message } = modelTokenMessage(id, ['cloud-a']);
  return `glm3_${id}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, keys.privateKey).toString('base64url')}`;
};

const loadStart = loadavg()[0]! / cpus().length;
const idle = monitorEventLoopDelay({ resolution: 10 });
idle.enable();
const started = Date.now();
let failures = 0;
const toolResult = (s: number, r: number) => {
  const n = 2048 + Math.floor(rnd() * 4096);
  const hs = Array.from({ length: 1 + Math.floor(rnd() * 3) }, handle);
  const rows = Array.from({ length: Math.ceil(n / 120) }, (_, i) => ({ patient: hs[i % hs.length], item: ['血钾', '血钠', '肌酐', '血糖'][i % 4], value: (3 + rnd() * 3).toFixed(1), note: `会话${s}第${r}轮第${i}项，复查后调整方案。` }));
  return JSON.stringify({ rows });
};
async function session(s: number): Promise<void> {
  await new Promise((r) => setTimeout(r, (2000 * s) / 20));
  const id = `bench-${String(s).padStart(4, '0')}`;
  const messages: Record<string, unknown>[] = [{ role: 'system', content: '你是临床助理。' }, { role: 'user', content: '帮我看一下今天病区的检验结果。' }];
  for (let round = 0; ; round++) {
    const result = toolResult(s, round);
    if (scenario !== 'cold') {
      // Pre-review as the data plane would: the same units land in the (tenant, instance) cache.
      const units = (await import('@guling/core')).reviewUnits(JSON.parse(result)).map((u) => u.text);
      await supervisor.review(T, units, Date.now() + 15_000).then((v) => v.forEach((x, i) => x.cacheable && svc.reviewCache.set(`t:${T}|i:${id}`, units[i]!, { injection: x.injection, identifiers: x.identifiers }))).catch(() => undefined);
    }
    messages.push({ role: 'tool', tool_call_id: `c${round}`, content: result });
    if (round % 5 === 4) messages.push({ role: 'user', content: '再看看最近三天的变化趋势，有没有需要注意的。'.slice(0, 20 + Math.floor(rnd() * 20)) });
    if (scenario === 'cold') {
      svc.ruleCache.clear();
      svc.reviewCache.clear();
      svc.originCache.clear();
    }
    const body = { model: 'cloud-a', messages };
    if (JSON.stringify(body).length > 128 * 1024) return;
    const res = await fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token(id)}` }, body: JSON.stringify(body) });
    const j = (await res.json()) as { choices?: { message?: Record<string, unknown> }[] };
    if (res.status !== 200) {
      if (failures++ < 3) process.stderr.write(`request failed: ${res.status} ${JSON.stringify((j as { error?: { code?: string } }).error?.code)}\n`);
    }
    messages.push(j.choices?.[0]?.message ?? { role: 'assistant', content: '（复核未通过）' });
  }
}
const SESSIONS = Number(process.env.BENCH_SESSIONS ?? 20);
await Promise.all(Array.from({ length: SESSIONS }, (_, s) => session(s)));
const seconds = (Date.now() - started) / 1000;
idle.disable();
const S1 = await calibrate();
const loadEnd = loadavg()[0]! / cpus().length;
const rule = timings.map((t) => t.ruleMs);
const check = timings.map((t) => t.ruleMs + t.reviewMs);
const batches = timings.reduce((n, t) => n + Math.ceil((t.units - t.cached) / 40), 0);
const rho = ((batches / seconds) * ((S0 + S1) / 2)) / 1000;
const hostOk = loadStart <= 0.5 && loadEnd <= 0.5 && idle.percentile(99) / 1e6 <= 5 && Math.abs(S1 - S0) / Math.max(S0, 1) <= 0.3;
// No measured request (all refused) is never a pass.
const rulePass = rule.length > 0 && failures === 0 && rank(rule, 0.95) < 30;
const checkPass = check.length > 0 && failures === 0 && rank(check, 0.95) < 1500;
const part = (pass: boolean, capacity = false) => (mode === 'sim' ? 'not-applicable' : pass ? 'pass' : capacity ? 'capacity-bound' : hostOk ? 'fail-conclusive' : 'inconclusive');
let quant = process.env.BENCH_SUPERVISOR_QUANT ?? 'unknown';
if (mode === 'ollama') quant = ((await (await fetch(supUrl.replace(/\/v1\/?$/, '/api/show'), { method: 'POST', body: JSON.stringify({ model: supModel }) })).json()) as { details?: { quantization_level?: string } }).details?.quantization_level ?? quant;
const summary = {
  scenario, listener, model: mode === 'sim' ? 'sim' : supModel, quant, requests: timings.length, failures, seconds: Math.round(seconds),
  ruleMs: pct(rule), checkMs: pct(check), auditMs: pct(timings.map((t) => t.auditMs)),
  cacheHitRate: Number((timings.reduce((n, t) => n + t.cached, 0) / Math.max(1, timings.reduce((n, t) => n + t.units, 0))).toFixed(3)),
  providerOriginPerRequest: Number((timings.reduce((n, t) => n + t.providerOrigin, 0) / Math.max(1, timings.length)).toFixed(2)),
  supervisorMedianMs: { before: Math.round(S0), after: Math.round(S1) }, rho: Number(rho.toFixed(2)),
  host: { loadStart: Number(loadStart.toFixed(2)), loadEnd: Number(loadEnd.toFixed(2)), idleP99Ms: Number((idle.percentile(99) / 1e6).toFixed(1)), ok: hostOk },
  verdict: { rule: part(rulePass), check: part(checkPass, rho >= 0.8) },
  note: 'production listener in process with in-memory instance / audit stand-ins: the model.requested audit write and the personal listener need the stack',
};
console.log(JSON.stringify(summary));
await gw.close();
await pool.close();
supervisor.close();
cloud.close();
process.exit(scenario === 'cold' ? 0 : rulePass && checkPass && mode !== 'sim' ? 0 : 1);
