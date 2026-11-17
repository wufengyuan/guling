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
