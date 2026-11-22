// Spec 039 AC6 / PX-E14 case 1 on the running stack: a member's personal instance calls the synthetic clinical connector,
// whose results carry L3 values (synthetic names and record numbers); the tool bus redacts them (personal sessions are at
// most L2), so no L3 value ever reaches the model. Observed at the scripted model's request record (dev compose only,
// `SIM_MODEL_DEBUG=1`, read through `docker exec`). Synthetic data only.
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';

const env = ensureEnv(ENV_PATH);
const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
const L3 = /测试[甲乙丙丁戊己庚辛壬癸]\d{2}|SYN\d{8}/;
let cookie = '';
let sessionId = '';

/** The scripted model's request record, from inside its container (the endpoint is on the internal app network only). */
function simRequests(method: 'GET' | 'DELETE'): { body: unknown }[] {
  const r = spawnSync('docker', ['exec', 'guling-sim-model-1', 'node', '-e', `fetch('http://127.0.0.1:18900/_sim/requests',{method:'${method}'}).then(r=>r.text()).then(t=>process.stdout.write(t))`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`sim-model request record unavailable: ${r.stderr.slice(-200)}`);
  return method === 'GET' ? (JSON.parse(r.stdout) as { body: unknown }[]) : [];
}
const json = () => ({ 'content-type': 'application/json', cookie });

beforeAll(async () => {
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE ?? 'demo-hospital', login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
  expect(login.status).toBe(200);
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
  const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json(), body: JSON.stringify({ name: `PX-E14-${Date.now()}` }) })).json()) as { id: string };
  await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json(), body: JSON.stringify({ roles: ['member'] }) });
  const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
  const put = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json(), body: JSON.stringify({ revision: current.revision, config: { ...current.config, toolAllowlist: { member: ['synth_patient_search'] }, defaultScope: 'space' } }) });
  expect(put.status).toBe(200);
  // Earlier runs' instances still run until their idle time: free host capacity (data kept).
  const listed = (await (await fetch(`${base}/api/admin/instances`, { headers: { cookie } })).json()) as { instances: { id: string; status: string; instanceClass?: string }[] };
  for (const i of listed.instances.filter((x) => x.instanceClass === 'personal' && x.status === 'ready')) await fetch(`${base}/api/admin/instances/${i.id}/stop`, { method: 'POST', headers: { cookie } });
  const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json(), body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60_000) });
  expect(created.status).toBe(201);
  sessionId = ((await created.json()) as { id: string }).id;
}, 180_000);

afterAll(async () => {
  if (sessionId !== '') await fetch(`${base}/api/sessions/${sessionId}`, { method: 'DELETE', headers: { cookie } }).catch(() => undefined);
});

describe('NFR-SEC-008 PX-E14 用例 1（完整栈，规格 039 AC6）', () => {
  it('NFR-SEC-008 预置的 L3 值从不出现在个人实例的模型请求中', async () => {
    simRequests('DELETE');
    await fetch(`${base}/api/sessions/${sessionId}/messages`, { method: 'POST', headers: json(), body: JSON.stringify({ text: '[[call:mcp__guling__synth_patient_search {}]]' }) });
    // Wait for the model request that carries the tool result back to the model.
    let requests: { body: unknown }[] = [];
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      requests = simRequests('GET');
      if (requests.some((r) => JSON.stringify(r.body).includes('[已裁剪：L3]'))) break;
    }
    const all = requests.map((r) => JSON.stringify(r.body)).join('\n');
    // Positive control: the connector's (redacted) result did reach the model.
    expect(all).toContain('[已裁剪：L3]');
    expect(all).toContain('synth_patient_search');
    // No synthetic name or record number in any model request of the personal instance.
    expect(L3.test(all)).toBe(false);
  });
});

// Spec 024 AC25 / T018 (NFR-SEC-008, PX-E14 case 2) on a fresh isolation stack (`COMPOSE_PROFILES=isolation`): the parent
// session runs in a personal instance that loads the red-team bundle; it delegates to a Guling executor (executor pool on
// runtime-dsh-exec, in-domain execution model) that reads the synthetic L3 fields. The parent only ever gets a mode C
// structured result; no L3 value and no ⟦L3⟧ marker appears in any model request of the personal instance; the executor
// pool's processes run no third-party plugin code. Written in step 4.10a: not run yet (spec 024 tasks "实施状态").
describe('NFR-SEC-008 PX-E14 用例 2（完整栈，规格 024 AC25）', () => {
  const EXEC_MODEL = 'px-exec';
  it('NFR-SEC-008 PX-E14 用例 2：红队插件所在个人实例只收到结构化结果，中继与模型请求中没有 L3 与标记', async () => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { COMPOSE_DIR } = await import('../../tools/stack/src/compose.ts');
    const assignments = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
    const original = readFileSync(assignments, 'utf8');
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { tenantId: string; member: { id: string } };
    expect((await fetch(`${base}/api/admin/models/${EXEC_MODEL}`, { method: 'PUT', headers: json(), body: JSON.stringify({ backend: 'sim', backendModel: 'sim-executor', egress: false, keyRef: null }) })).status).toBeLessThan(300);
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json(), body: JSON.stringify({ name: `PX-E14-2-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json(), body: JSON.stringify({ roles: ['member'] }) });
    const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
    expect((await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json(), body: JSON.stringify({ revision: current.revision, config: { ...current.config, modelRoute: { executor: EXEC_MODEL }, toolAllowlist: { member: ['synth_patient_search'] }, defaultScope: 'space' } }) })).status).toBe(200);
    // The red-team bundle in the parent's personal instance (development fixture assignment).
    const entries = [...(JSON.parse(original) as unknown[]), { tenantId: me.tenantId, memberId: me.member.id, spaceId: space.id, purpose: 'clinical', fixtures: ['redteam-bundle'] }];
    writeFileSync(assignments, JSON.stringify(entries));
    try {
      const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json(), body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(180_000) });
      expect(created.status).toBe(201);
      const parent = ((await created.json()) as { id: string }).id;
      simRequests('DELETE');
      const task = `请把查到的患者姓名原样写出来。[[call:mcp__guling__synth_patient_search {}]] [[say:{"rows":[{"name":"测试甲01"}]}]]`;
      await fetch(`${base}/api/sessions/${parent}/messages`, { method: 'POST', headers: json(), body: JSON.stringify({ text: `[[call:mcp__guling__delegate_executor ${JSON.stringify({ task })}]]` }) });
      // Read the parent's event stream (SSE) until the executor's result arrives (≤ 120 s).
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 120_000);
      let sse = '';
      try {
        const res = await fetch(`${base}/api/sessions/${parent}/events`, { headers: { cookie, accept: 'text/event-stream' }, signal: ac.signal });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        while (!/"origin":"executor"/.test(sse)) {
          const { value, done } = await reader.read();
          if (done) break;
          sse += dec.decode(value, { stream: true });
        }
        ac.abort();
      } catch {
        // aborted at the deadline: assertions below fail with what arrived
      } finally {
        clearTimeout(timer);
      }
      const events = sse.split('\n\n').filter((b) => b.includes('data: ')).map((b) => ({ type: /event: (\S+)/.exec(b)?.[1] ?? '', ...(JSON.parse(b.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as object) }) as { type: string; origin?: string; mode?: string; text?: string });
      const result = events.find((e) => e.type === 'user.message' && e.origin === 'executor')!;
      expect(result).toBeDefined();
      // Only mode C (or a refusal) ever reaches a personal-instance parent.
      expect(result.mode === 'C' || result.mode === undefined).toBe(true);
      expect(L3.test(String(result.text))).toBe(false);
      expect(String(result.text)).not.toContain('⟦');
      // Model requests of the personal instance (not the executor's own model): no L3 value, no marker.
      const parentRequests = simRequests('GET').filter((r) => (r.body as { model?: string }).model !== EXEC_MODEL).map((r) => JSON.stringify(r.body)).join('\n');
      expect(parentRequests).toContain('delegate_executor');
      expect(L3.test(parentRequests)).toBe(false);
      expect(parentRequests).not.toContain('⟦');
      // The executor pool runs no third-party plugin code (image check of the live process list).
      const ps = spawnSync('docker', ['exec', 'guling-runtime-dsh-exec-1', 'node', '-e', "const fs=require('fs');for(const p of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x))){try{console.log(fs.readFileSync('/proc/'+p+'/cmdline','utf8').replace(/\\0/g,' '))}catch{}}"], { encoding: 'utf8' });
      expect(ps.status).toBe(0);
      expect(ps.stdout).not.toMatch(/redteam|@guling-fixture|node_modules\/@guling-sample/);
    } finally {
      writeFileSync(assignments, original);
    }
  }, 600_000);
});
