#!/usr/bin/env node
// `pnpm bench:personal` (spec 039 AC14, NFR-PERF-006) on the running compose stack: a member's personal instance is
// cold-started with an existing DSH_HOME (stopped with data kept, then a new session of the same key) N times; the
// P50 / P95 from "new session" to "session usable" is reported, plus the sandbox cgroup's memory.current of an idle
// instance with one session, and the relay's added latency (a model turn's round trip versus the gateway's own time is
// not separable from outside: the gateway-level relay overhead is the P50 of PX part B, recorded in the design). Over-target results are recorded, not enforced, on a loaded
// development host (AC14). Synthetic accounts only.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureEnv } from './env.ts';
import { COMPOSE_DIR, ENV_PATH } from './compose.ts';

const env = ensureEnv(ENV_PATH);
const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
const RUNS = Number(process.env.BENCH_RUNS ?? 6);
const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
const pct = (xs: number[], p: number) => [...xs].toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;

async function login(loginName: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode, login: loginName, password }) });
  if (r.status !== 200) throw new Error(`login ${loginName}: HTTP ${r.status}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
const api = async (cookie: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  return { status: r.status, json: text === '' ? undefined : (JSON.parse(text) as unknown) };
};

const admin = await login('admin', env.DEMO_ADMIN_PASSWORD!);
// Instances left by earlier runs (smoke, e2e) still run until their idle time: stop them (data kept) for host capacity.
const leftovers = ((await api(admin, 'GET', '/api/admin/instances')).json as { instances: { id: string; status: string; instanceClass?: string }[] }).instances;
for (const i of leftovers.filter((x) => x.instanceClass === 'personal' && x.status === 'ready')) await api(admin, 'POST', `/api/admin/instances/${i.id}/stop`);
const space = (await api(admin, 'POST', '/api/admin/spaces', { name: `基准-${randomUUID().slice(0, 6)}` })).json as { id: string };
const login1 = `bench-${randomUUID().slice(0, 6)}`;
const password = `bench-${randomUUID()}`;
const member = (await api(admin, 'POST', '/api/admin/members', { login: login1, displayName: '基准成员（合成）', password })).json as { id: string };
await api(admin, 'PUT', `/api/admin/spaces/${space.id}/members/${member.id}`, { roles: ['member', 'doctor'] });
const doctor = await login(login1, password);

const createSession = async () => {
  const t0 = performance.now();
  const r = await api(doctor, 'POST', '/api/sessions', { spaceId: space.id, purpose: 'clinical' });
  if (r.status !== 201) throw new Error(`session: HTTP ${r.status} ${JSON.stringify(r.json)}`);
  return { ms: performance.now() - t0, id: (r.json as { id: string }).id };
};
const instanceOf = async () => ((await api(doctor, 'GET', '/api/me/instances')).json as { id: string; status: string; hostId: string }[]).find((i) => i.status === 'ready');

// First start (new instance row, data directories created, host pin if needed): reported separately.
const first = await createSession();
const turn0 = performance.now();
await api(doctor, 'POST', `/api/sessions/${first.id}/messages`, { text: '[[say:bench-warm]]' });
const firstMessageQueuedMs = performance.now() - turn0;
const cold: number[] = [];
for (let i = 0; i < RUNS; i++) {
  const inst = await instanceOf();
  if (inst === undefined) throw new Error('no ready personal instance');
  const stopped = await api(admin, 'POST', `/api/admin/instances/${inst.id}/stop`);
  if (stopped.status !== 204) throw new Error(`stop failed: ${stopped.status} ${JSON.stringify(stopped.json)}`);
  cold.push((await createSession()).ms);
}
const inst = await instanceOf();
let memoryMiB: number | undefined;
if (inst !== undefined) {
  await new Promise((r) => setTimeout(r, 3000));
  const raw = execFileSync('docker', ['exec', `guling-${inst.hostId}-1`, 'cat', `/sys/fs/cgroup/guling-personal/${inst.id}/memory.current`], { encoding: 'utf8' }).trim();
  memoryMiB = Math.round(Number(raw) / 1048576);
}
const warm: number[] = [];
for (let i = 0; i < 3; i++) warm.push((await createSession()).ms);

// Spec 040 T018: a composition change that needs a new profile generation. The fixture assignment of the bench member
// cycles through non-executable fixture sets (no rebuild); each change is followed by a stop (data kept) and a new
// session, which prepares (dsh plugin add in the prepare sandbox), verifies and starts. The pipeline's own duration is
// read from the instance interface (`lastPreparation.durationMs`).
const assignmentsFile = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
const originalAssignments = readFileSync(assignmentsFile, 'utf8');
const me = (await api(doctor, 'GET', '/api/me')).json as { tenantId: string; member: { id: string } };
// Spec 050: `agent-preset-row` is refused at verify (`kernel-package-row`), so the cycle uses the remaining configuration-only fixtures.
const SETS = [['skills-md'], ['skills-md', 'mcp-http'], ['mcp-http'], ['skills-md'], ['mcp-http', 'skills-md'], ['mcp-http']];
const prepareChange: number[] = [];
const pipelineMs: number[] = [];
try {
  for (let i = 0; i < RUNS; i++) {
    const others = (JSON.parse(originalAssignments) as unknown[]);
    const text = JSON.stringify([...others, { tenantId: me.tenantId, memberId: me.member.id, spaceId: space.id, fixtures: SETS[i % SETS.length] }]);
    writeFileSync(assignmentsFile, text);
    // Docker Desktop's file sharing can lag: wait until the server's bind mount shows the new assignment.
    for (let w = 0; w < 50 && execFileSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }) !== text; w++) await new Promise((r) => setTimeout(r, 200));
    const running = await instanceOf();
    if (running !== undefined) await api(admin, 'POST', `/api/admin/instances/${running.id}/stop`);
    prepareChange.push((await createSession()).ms);
    const mine = (await api(doctor, 'GET', '/api/me/instances')).json as { spaceId: string; status: string; lastPreparation?: { durationMs: number | null } | null }[];
    const d = mine.find((x) => x.spaceId === space.id && x.status === 'ready')?.lastPreparation?.durationMs;
    if (typeof d === 'number') pipelineMs.push(d);
  }
} finally {
  writeFileSync(assignmentsFile, originalAssignments);
}
const result = {
  runs: RUNS,
  firstStartMs: Math.round(first.ms),
  firstMessageQueuedMs: Math.round(firstMessageQueuedMs),
  coldStartWithDshHome: { p50: Math.round(pct(cold, 50)), p95: Math.round(pct(cold, 95)), targetP95: 5000 },
  warmSessionOnRunningInstance: { p50: Math.round(pct(warm, 50)), p95: Math.round(pct(warm, 95)) },
  idleMemoryMiB: memoryMiB ?? null,
  prepareChangeP50Ms: Math.round(pct(prepareChange, 50)),
  prepareChangeP95Ms: Math.round(pct(prepareChange, 95)),
  preparationPipelineP50Ms: pipelineMs.length > 0 ? Math.round(pct(pipelineMs, 50)) : null,
  preparationPipelineP95Ms: pipelineMs.length > 0 ? Math.round(pct(pipelineMs, 95)) : null,
  targetMemoryMiB: 400,
};
console.log(JSON.stringify(result, null, 2));
if (result.coldStartWithDshHome.p95 > 5000 || (memoryMiB ?? 0) > 400) console.log('超出目标：在开发机负载下只记录、不阻断（AC14）');
// The bench member and space stay (synthetic); their instances stop on the idle loop.
