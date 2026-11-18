// Spec 040 T017 (AC5, AC7, REQ-KER-011): the real preparation pipeline on the running stack. Fixture plugins are
// assigned to a synthetic member through the development fixture assignment file (AC20: fixtures only in the explicitly
// enabled development form); every session start then prepares a profile generation in the prepare sandbox (dsh plugin
// add through the pkg relay to the package source), verifies it against the dialect's base rows plus the fixtures'
// reference rows, and starts the instance. Synthetic tenants, members and fixtures only.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { COMPOSE_DIR, ENV_PATH } from '../../tools/stack/src/compose.ts';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { dropMemberInstances } from './cleanup.ts';

const env = ensureEnv(ENV_PATH);
const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
const ASSIGNMENTS = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
let original = '[]';
let admin = '';
let doctor = '';
const owner = new Database(localDbConfig());
const ctx = { tenantId: '', memberId: '', spaceId: '' };

async function login(loginName: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode, login: loginName, password }) });
  if (r.status !== 200) throw new Error(`login ${loginName}: HTTP ${r.status}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
async function api(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(200_000) });
  const text = await r.text();
  return { status: r.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}
/**
 * Write the assignment file and wait until the server's bind mount shows the new content (Docker Desktop's file sharing
 * can lag behind the host file for a moment).
 */
async function writeAssignments(entries: unknown[]): Promise<void> {
  const text = JSON.stringify([...(JSON.parse(original) as unknown[]), ...entries]);
  writeFileSync(ASSIGNMENTS, text);
  for (let i = 0; i < 50; i++) {
    if (spawnSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }).stdout === text) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the server does not see the new fixture assignment');
}
/** Assign fixtures to the test member (other entries of the file are kept). */
const assign = (fixtures: string[]) => writeAssignments([{ ...ctx, purpose: 'research', fixtures }]);
interface Instance {
  id: string;
  spaceId: string;
  status: string;
  capabilityPolicy?: string;
  profileGeneration?: number | null;
  purpose: string;
  lastPreparation?: { at: string; outcome: string; failureCode: string | null; durationMs: number | null } | null;
}
/** The test member's instance of a purpose: the running one, else the one prepared last (a new composition is a new row). */
const instance = async (purpose = 'research') =>
  ((await api(doctor, 'GET', '/api/me/instances')).json as unknown as Instance[])
    .filter((i) => i.spaceId === ctx.spaceId && i.purpose === purpose)
    .toSorted((a, b) => Number(b.status === 'ready') - Number(a.status === 'ready') || (b.lastPreparation?.at ?? '').localeCompare(a.lastPreparation?.at ?? ''))[0];
/** Stop the instance (data kept) so that the next session starts it with the current composition. */
async function stopInstance(): Promise<void> {
  const i = await instance();
  if (i !== undefined && i.status === 'ready') expect((await api(admin, 'POST', `/api/admin/instances/${i.id}/stop`)).status).toBe(204);
}
const newSession = () => api(doctor, 'POST', '/api/sessions', { spaceId: ctx.spaceId, purpose: 'research' });

beforeAll(async () => {
  original = readFileSync(ASSIGNMENTS, 'utf8');
  admin = await login('admin', env.DEMO_ADMIN_PASSWORD!);
  const space = await api(admin, 'POST', '/api/admin/spaces', { name: `准备-${randomUUID().slice(0, 6)}` });
  const loginName = `prep-${randomUUID().slice(0, 6)}`;
  const password = `prep-${randomUUID()}`;
  const member = await api(admin, 'POST', '/api/admin/members', { login: loginName, displayName: '准备测试成员（合成）', password });
  await api(admin, 'PUT', `/api/admin/spaces/${space.json.id as string}/members/${member.json.id as string}`, { roles: ['member', 'doctor'] });
  doctor = await login(loginName, password);
  const me = (await api(doctor, 'GET', '/api/me')).json as { tenantId: string; member: { id: string } };
  Object.assign(ctx, { tenantId: me.tenantId, memberId: me.member.id, spaceId: space.json.id as string });
}, 60_000);

afterAll(async () => {
  writeFileSync(ASSIGNMENTS, original);
  // The suite's instances leave no data behind (the hosts stay recyclable for other tenants).
  if (ctx.memberId !== '') await dropMemberInstances(owner, [ctx.memberId], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

describe('REQ-KER-011 真实准备流水线（规格 040 AC5、AC7）', () => {
  it('REQ-KER-011 指派插件后新一代 profile 经包源准备、核对通过，实例接口报告新的代', async () => {
    await assign([]);
    expect((await newSession()).status).toBe(201);
    const g0 = (await instance())!;
    expect(g0).toMatchObject({ capabilityPolicy: 'personal', lastPreparation: { outcome: 'ok' } });
    await stopInstance();
    await assign(['skills-md', 'host-tool']);
    const r = await newSession();
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const g1 = (await instance())!;
    expect(g1.lastPreparation).toMatchObject({ outcome: 'ok' });
    expect(g1.profileGeneration).toBeGreaterThan(g0.profileGeneration!);
  }, 400_000);

  it('REQ-KER-011 带构建脚本的包以 --ignore-scripts 安装后被拒（build-not-approved），成员数据保留', async () => {
    await stopInstance();
    await assign(['skills-md', 'host-tool', 'build-script']);
    const r = await newSession();
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('profile-preparation-failed');
    const i = (await instance())!;
    expect(i.lastPreparation).toMatchObject({ outcome: 'refused', failureCode: 'build-not-approved' });
    // The failed preparation keeps the member's data (design deviation: stopped with data, retried after 5 min).
    expect(['stopped', 'failed']).toContain(i.status);
  }, 400_000);

  it('REQ-KER-011 引擎版本不符的包准备失败，失败在 5 分钟内不重试', async () => {
    // Another member key (purpose clinical) so the 5-minute back-off of the previous case does not apply.
    await writeAssignments([{ ...ctx, purpose: 'clinical', fixtures: ['engines-mismatch'] }]);
    const first = await api(doctor, 'POST', '/api/sessions', { spaceId: ctx.spaceId, purpose: 'clinical' });
    expect(first.status).toBe(503);
    expect(first.json.code).toBe('profile-preparation-failed');
    const t0 = Date.now();
    const again = await api(doctor, 'POST', '/api/sessions', { spaceId: ctx.spaceId, purpose: 'clinical' });
    expect(again.json.code).toBe('profile-preparation-failed');
    // The retry back-off answers without another preparation.
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 400_000);
});
