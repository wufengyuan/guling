#!/usr/bin/env node
// NFR-PERF-002 / spec 010 AC9: PEP decision latency at 500 calls/s against the real database, single tenant
// (worst case: audit writes serialise per tenant). Measures credential check, context lookups, PDP and the audit
// write; the connector answers in-process and its (zero) time is not counted. Exits non-zero when P95 ≥ 20 ms.
// BENCH_SCENARIO=handles (spec 012 AC9): each result carries 10 identifiers (5 known, 5 new) and one handle is resolved.
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HandleService, RateLimiter, ToolBusService, type ConnectorInvoker, type RuntimeLauncher, type ToolDescriptor } from '@guling/core';
import { Ed25519TokenSigner, HandleKeyring } from '@guling/crypto';
import { PgHandleStore, PgSessionStore, PgSpaceConfigStore, PgToolContextSource, PgToolWriteStore } from '@guling/db';
import { localDbConfig, localHandleMasterKey } from '@guling/db/local';
import { FakeKernelAdapter, startToolServer } from '@guling/kernel-contract';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { bootstrap } from '@guling/server/bootstrap';
import { composeServices } from '@guling/server/composition';
import { startSimModel } from '@guling/sim-model';

const RATE = 500;
const WARMUP = 500;
const CALLS = 5000;
const LIMIT_MS = 20;

const sim = await startSimModel();
// The fake kernel mounts the tool bus at session creation; any MCP endpoint will do for the benchmark fixture.
const tools = await startToolServer();
const config = localDbConfig();
const TENANTS = Number(process.env.BENCH_TENANTS ?? 1);
const rootDir = mkdtempSync(join(tmpdir(), 'guling-bench-'));
const opts = (plan: { args: string[] }) => ({ rootDir, secrets: {}, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
const launcher: RuntimeLauncher = {
  launch: async (_h, plan) => launchLocal(plan, opts(plan)),
  relaunch: async (_h, _id, plan) => relaunchLocal(plan, opts(plan)),
  remove: async () => undefined,
  list: async () => [],
};
const keys = { server: Ed25519TokenSigner.generate('server').exportPem(), dataPlane: Ed25519TokenSigner.generate('data-plane').exportPem() };
const { db, deps } = composeServices(
  { appUrl: config.appUrl, maxConnections: 20 },
  {
    hosts: { '1.0.0': 'local' },
    hostSecret: '',
    modelGatewayUrl: sim.url,
    modelTokenKey: randomBytes(32),
    workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-bench-ws-')),
    toolBusUrl: tools.url,
    dataPlaneInternalUrl: 'http://127.0.0.1:9',
    serverSigningKeyPem: keys.server.privatePem!,
    dataPlanePublicKeyPem: keys.dataPlane.publicPem,
    adapterFor: () => new FakeKernelAdapter(),
  },
  () => undefined,
  launcher,
);
deps.loginLimiter = new RateLimiter(1000);

/** One synthetic tenant with a space, a member session and a credential for it. */
async function fixture() {
  const code = `bench-${crypto.randomUUID().slice(0, 8)}`;
  await bootstrap(config, { tenantCode: code, tenantName: '基准', admin: 'root', password: 'bench-password-1' });
  const tenantId = (await db.withPlatform((tx) => tx.query<{ id: string }>('select id from tenants where code = $1', [code]))).rows[0]!.id;
  const rootP = await deps.tenancy.principal(tenantId, (await db.withTenant(tenantId, (tx) => tx.query<{ id: string }>("select id from members where login = 'root'"))).rows[0]!.id);
  const space = await deps.tenancy.createSpace(rootP, '基准空间');
  await deps.tenancy.putSpaceMember(rootP, space.id, rootP.memberId, ['member']);
  await deps.tenancy.setSpaceKernel(rootP, space.id, '1.0.0');
  await db.withTenant(tenantId, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [space.id, JSON.stringify({ toolAllowlist: { member: ['bench_query'] } })]));
  const p = await deps.tenancy.principal(tenantId, rootP.memberId);
  const session = await deps.sessions.create(p, { spaceId: space.id, purpose: 'clinical' });
  const credential = await deps.credentials.issue({ tenantId, memberId: p.memberId, spaceId: space.id, sessionId: session.id, instanceId: session.instanceId, parentSessionId: null });
  return { tenantId, p, space, session, credential };
}
const fixtures: Awaited<ReturnType<typeof fixture>>[] = [];
for (let i = 0; i < TENANTS; i++) fixtures.push(await fixture());
const { tenantId, p, space, session, credential } = fixtures[0]!;

const HANDLES = process.env.BENCH_SCENARIO === 'handles';
const handles = new HandleService({ keyring: new HandleKeyring(localHandleMasterKey()), store: new PgHandleStore(db) });
let fresh = 0;
const known = Array.from({ length: 5 }, (_, i) => `SYNB${String(i).padStart(7, '0')}`);
const connector: ConnectorInvoker = {
  call: async () =>
    HANDLES
      ? { structured: { items: [...known, ...Array.from({ length: 5 }, () => `SYNN${String(fresh++).padStart(7, '0')}`)].map((mrn, i) => ({ mrn, v: i })) }, text: '' }
      : { structured: { ok: true }, text: '' },
};
const benchTool: ToolDescriptor = HANDLES
  ? { name: 'bench_query', connector: 'bench', tool: 'query', title: '基准', kind: 'read', level: 'L2', fieldLevels: { 'items[].v': 'L1' }, identifiers: { 'items[].mrn': 'patient' }, handleParams: { patient: 'patient' } }
  : { name: 'bench_query', connector: 'bench', tool: 'query', title: '基准', kind: 'read', level: 'L1' };
const args: Record<string, string> = {};
if (HANDLES) {
  for (const f of fixtures) {
    const c = handles.collector(f.tenantId, 'bench');
    args[f.tenantId] = c.handle('patient', known[0]!);
    await c.flush();
  }
}
const bus = new ToolBusService({
  contexts: new PgToolContextSource(db),
  credentials: deps.credentials,
  tenancy: deps.tenancy,
  sessions: new PgSessionStore(db),
  configs: new PgSpaceConfigStore(db),
  catalog: { list: () => [], get: (n) => (n === 'bench_query' ? benchTool : undefined) },
  connectors: connector,
  approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
  events: { emit: async () => undefined },
  writes: new PgToolWriteStore(db),
  audit: deps.audit,
  tx: db,
  handles,
});

let turn = 0;
async function one(): Promise<number> {
  const f = fixtures[turn++ % fixtures.length]!;
  const t0 = performance.now();
  const r = await bus.call(f.session.instanceId, f.credential, 'bench_query', HANDLES ? { patient: args[f.tenantId]! } : {});
  if (r.isError) throw new Error(`call failed: ${r.text}`);
  return performance.now() - t0;
}

const warm: number[] = [];
for (let i = 0; i < WARMUP; i++) warm.push(await one());
warm.sort((a, b) => a - b);
if (process.env.BENCH_PROFILE === 'rate') {
  // Each component alone at the target rate: where does the tail come from?
  const at = async (label: string, fn: () => Promise<unknown>) => {
    const t: number[] = [];
    const t0 = performance.now();
    const all: Promise<void>[] = [];
    for (let i = 0; i < 2500; i++) {
      const wait = t0 + (i * 1000) / RATE - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const s0 = performance.now();
      all.push(fn().then(() => void t.push(performance.now() - s0)));
    }
    await Promise.all(all);
    t.sort((a, b) => a - b);
    console.log(label, 'p50', t[1250]!.toFixed(2), 'p95', t[2375]!.toFixed(2), 'p99', t[2475]!.toFixed(2));
  };
  const src = new PgToolContextSource(db);
  const hash = (await import('@guling/crypto')).sha256Hex(credential);
  await at('lookup@500', () => src.lookup(hash));
  await at('audit@500', () => Promise.resolve(deps.audit.record({ type: 'tool.called', tenantId, actor: p.memberId, target: session.id, after: { tool: 'x', decision: 'allow', reason: 'bench' } })));
  await at('select1@500', () => db.platformQuery('select 1', []));
  process.exit(0);
}
const time = async (label: string, fn: () => Promise<unknown>) => {
  const t: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    await fn();
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  console.log(label, 'p50', t[100]!.toFixed(2), 'p95', t[190]!.toFixed(2));
};

if (process.env.BENCH_PROFILE === '1') {
  console.log('sequential call p50', warm[250]!.toFixed(2), 'p95', warm[475]!.toFixed(2));
  await time('credential', () => deps.credentials.verify(credential, session.instanceId));
  await time('principal', () => deps.tenancy.principal(tenantId, p.memberId));
  await time('session', () => new PgSessionStore(db).get(tenantId, session.id));
  await time('config', () => new PgSpaceConfigStore(db).read(tenantId, space.id));
  await time('audit', () => Promise.resolve(deps.audit.record({ type: 'tool.called', tenantId, actor: p.memberId, target: session.id, after: { tool: 'x', decision: 'allow', reason: 'bench' } })));
  process.exit(0);
}
const samples: number[] = [];
const started = performance.now();
const pending: Promise<void>[] = [];
for (let i = 0; i < CALLS; i++) {
  const due = started + (i * 1000) / RATE;
  const wait = due - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  pending.push(one().then((ms) => void samples.push(ms)));
}
await Promise.all(pending);
const elapsed = (performance.now() - started) / 1000;
samples.sort((a, b) => a - b);
const pct = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!;
const result = { calls: samples.length, seconds: Number(elapsed.toFixed(2)), rate: Math.round(samples.length / elapsed), p50: Number(pct(0.5).toFixed(2)), p95: Number(pct(0.95).toFixed(2)), p99: Number(pct(0.99).toFixed(2)), max: Number(samples.at(-1)!.toFixed(2)) };
console.log(JSON.stringify({ benchmark: 'pep', scenario: HANDLES ? 'handles' : 'plain', tenants: TENANTS, ...result, limitP95Ms: LIMIT_MS }));
for (const f of fixtures) await deps.sessions.close(f.p, f.session.id);
await deps.runtime.pool.shutdown();
await db.close();
await sim.close();
await tools.close();
process.exit(result.p95 < LIMIT_MS ? 0 : 1);
