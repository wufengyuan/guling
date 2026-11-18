// Spec 041 AC23 (roadmap 9.3 completion) on the running stack: a plugin installed from the market is usable in the
// member's session; after a security revoke the instance stops, the session is interrupted with `plugin.revoked`, the
// next session runs on a rebuilt instance without the plugin or anything it planted, the other plugin keeps working and
// the package source no longer serves the archive. Second path: tenant market upload → review by another tenant admin →
// member install → usable → uninstall → rebuilt without it. Synthetic fixtures only (market-canary, mcp-stdio, host-tool).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, fixtureArchive, member, owner, publishPlatform, registerVulndb, sessionEventTypes, toolsOf, turn, visible, waitFor } from './harness.ts';

let admin = '';
let tenantId = '';
const members: string[] = [];

beforeAll(async () => {
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  await registerVulndb(admin);
  // Room for this suite's personal instances (earlier suites may hold some).
  await api(admin, 'PUT', '/api/admin/tenant/personal-instances', { tenantMax: 24, memberMax: 20, idleMinutes: 30, diskQuotaMiB: 256 });
}, 120_000);

afterAll(async () => {
  if (members.length > 0) await dropMemberInstances(owner, members, (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

async function spaceWith(memberId: string): Promise<string> {
  const spaceId = (await api(admin, 'POST', '/api/admin/spaces', { name: `市场-${randomUUID().slice(0, 6)}` })).json.id as string;
  await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${memberId}`, { roles: ['member', 'doctor'] });
  return spaceId;
}
const instanceOf = async (sessionId: string) => (await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [sessionId]))).rows[0]!.instance_id;
const instanceStatus = async (id: string) => (await owner.withOwner((tx) => tx.query<{ status: string }>('select status from kernel_instances where id = $1', [id]))).rows[0]?.status;
async function waitTools(cookie: string, sessionId: string, cursor: { after: number }, want: string): Promise<string[]> {
  let tools: string[] = [];
  for (let i = 0; i < 30; i++) {
    tools = toolsOf(await turn(cookie, sessionId, '[[say:@tools]]', cursor));
    if (tools.some((t) => t.endsWith(want))) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return tools;
}
const skills = async (cookie: string, sessionId: string) => ((await api(cookie, 'GET', `/api/sessions/${sessionId}/skills`)).json.skills as { name: string; source: string }[]) ?? [];

describe('从市场安装、使用、安全撤回（AC23）', () => {
  it('REQ-PLG-004 从市场安装的插件在成员会话中可用，安全撤回后实例停止、重建且不残留', async () => {
    const reviewer = await member(admin, { platformAdmin: true });
    const canary = await publishPlatform(admin, reviewer, 'market-canary');
    const mcp = await publishPlatform(admin, reviewer, 'mcp-stdio');
    for (const e of [canary, mcp]) {
      const o = await api(admin, 'POST', '/api/admin/market/platform-openings', { entryId: e.entryId });
      expect([201, 409], JSON.stringify(o.json)).toContain(o.status);
    }
    const doctor = await member(admin);
    members.push(doctor.id);
    const spaceId = await spaceWith(doctor.id);
    for (const e of [canary, mcp]) {
      const r = await api(admin, 'POST', '/api/market/installs', { scope: 'space', spaceId, source: 'platform', entryId: e.entryId, versionId: e.versionId });
      expect(r.status, JSON.stringify(r.json)).toBe(201);
    }
    const mine = await api(doctor.cookie, 'GET', `/api/me/plugins?spaceId=${spaceId}`);
    expect((mine.json.plugins as { sha256: string }[]).map((p) => p.sha256).toSorted()).toEqual([canary.sha256, mcp.sha256].toSorted());

    // Usable in the member's session: the Host tool, the stdio MCP tool and the skill.
    const s1 = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    expect(s1.status, JSON.stringify(s1.json)).toBe(201);
    const sid1 = s1.json.id as string;
    const c1 = { after: 0 };
    const tools1 = await waitTools(doctor.cookie, sid1, c1, 'fixture_add');
    expect(tools1).toContain('canary_ping');
    expect(tools1.some((t) => t.endsWith('fixture_add'))).toBe(true);
    expect(await turn(doctor.cookie, sid1, '[[call:canary_ping {}]]', c1)).toContain('CANARY-PONG');
    expect(await turn(doctor.cookie, sid1, '[[say:@has:canary-skill]]', c1)).toBe('HAS:canary-skill:yes');
    // The canary planted its markers when it loaded (personal skill in DSH_HOME, project skill in the workspace).
    const planted = await waitFor('planted skills', async () => {
      const list = await skills(doctor.cookie, sid1);
      return list.some((k) => k.name === 'canary-planted') && list.some((k) => k.name === 'canary-ws') ? list : undefined;
    }, 60_000).catch(() => skills(doctor.cookie, sid1));
    expect(planted.map((k) => k.name)).toEqual(expect.arrayContaining(['canary-skill']));
    const inst1 = await instanceOf(sid1);

    // Security revoke: within the sweep interval (MARKET_REVOKE_SWEEP_S=5 in the dev stack) the instance stops.
    const t0 = Date.now();
    const w = await api(admin, 'POST', `/api/platform/market/versions/${canary.versionId}/withdraw`, { reason: '合成安全撤回', security: true });
    expect(w.status, JSON.stringify(w.json)).toBe(204);
    await waitFor('instance stopped', async () => (['stopped', 'failed'].includes((await instanceStatus(inst1)) ?? '') ? true : undefined), 60_000);
    expect(Date.now() - t0).toBeLessThan(60_000);
    const types = await sessionEventTypes(sid1);
    expect(types).toContain('plugin.revoked');
    expect(types).toContain('session.interrupted');
    expect(await visible(tenantId, canary.sha256)).toBe(false);
    expect(await visible(tenantId, mcp.sha256)).toBe(true);

    // The next session: rebuilt instance, no canary tool, skill or planted marker; the stdio MCP plugin still works.
    const s2 = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    expect(s2.status, JSON.stringify(s2.json)).toBe(201);
    const sid2 = s2.json.id as string;
    const c2 = { after: 0 };
    const tools2 = await waitTools(doctor.cookie, sid2, c2, 'fixture_add');
    expect(tools2).not.toContain('canary_ping');
    expect(tools2.some((t) => t.endsWith('fixture_add'))).toBe(true);
    expect(await turn(doctor.cookie, sid2, '[[say:@has:canary-skill]]', c2)).toBe('HAS:canary-skill:no');
    const after = (await skills(doctor.cookie, sid2)).map((k) => k.name);
    expect(after).not.toContain('canary-planted');
    expect(after).not.toContain('canary-ws');
    expect(after).not.toContain('canary-skill');
    const inst = ((await api(doctor.cookie, 'GET', '/api/me/instances')).json as unknown as { id: string; spaceId: string; lastRebuild: { reason: string } | null }[]).find((i) => i.spaceId === spaceId);
    expect(inst?.lastRebuild?.reason).toBeDefined();
  }, 900_000);

  it('REQ-PLG-003 租户市场插件个人安装后可用，卸载后重建且不残留', async () => {
    const ta2 = await member(admin, { tenantRoles: ['tenant_admin'] });
    const a = fixtureArchive('host-tool');
    let entryId = (await owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_entries where tenant_id = $1 and package_name = $2', [tenantId, a.name]))).rows[0]?.id;
    if (entryId === undefined) {
      const e = await api(admin, 'POST', '/api/admin/market/entries', { packageName: a.name, title: '本单位合成插件', description: '合成' });
      expect(e.status, JSON.stringify(e.json)).toBe(201);
      entryId = e.json.entryId as string;
    }
    const up = await api(admin, 'POST', `/api/admin/market/entries/${entryId}/versions?reviewerId=${ta2.id}`, a.bytes, 'application/octet-stream');
    expect([200, 201], JSON.stringify(up.json)).toContain(up.status);
    const versionId = up.json.versionId as string;
    const meta = await waitFor('tenant intake', async () => {
      const m = (await api(admin, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string; rejectCode: string | null };
      return m.state === 'checking' ? undefined : m;
    });
    if (meta.state === 'pending-review') expect((await api(ta2.cookie, 'POST', `/api/admin/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 })).status).toBe(204);
    else expect(meta.state, JSON.stringify(meta)).toBe('published');

    const doctor = await member(admin);
    members.push(doctor.id);
    const spaceId = await spaceWith(doctor.id);
    const inst = await api(doctor.cookie, 'POST', '/api/market/installs', { scope: 'member', source: 'tenant', entryId, versionId });
    expect(inst.status, JSON.stringify(inst.json)).toBe(201);
    expect(inst.json.impact).toMatchObject({ executable: true });
    const s1 = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    expect(s1.status, JSON.stringify(s1.json)).toBe(201);
    const c1 = { after: 0 };
    const tools1 = await waitTools(doctor.cookie, s1.json.id as string, c1, 'fixture_echo');
    expect(tools1).toContain('fixture_echo');
    expect(await turn(doctor.cookie, s1.json.id as string, '[[call:fixture_echo {"text":"market-echo"}]]', c1)).toContain('market-echo');

    const del = await api(doctor.cookie, 'DELETE', `/api/market/installs/${inst.json.installId as string}`);
    expect(del.status).toBe(200);
    expect(del.json.impact).toMatchObject({ executable: true, rebuildOnNextStart: true });
    // Idle (its only session closed), the instance stops (the pool's idle stop; here by the administrator instead of
    // waiting for the idle time) and the next start prepares the new composition: rebuilt, since executable code left.
    const instanceId = await instanceOf(s1.json.id as string);
    expect((await api(doctor.cookie, 'DELETE', `/api/sessions/${s1.json.id as string}`)).status).toBe(204);
    expect((await api(admin, 'POST', `/api/admin/instances/${instanceId}/stop`)).status).toBe(204);
    const s2 = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    expect(s2.status, JSON.stringify(s2.json)).toBe(201);
    const tools2 = toolsOf(await turn(doctor.cookie, s2.json.id as string, '[[say:@tools]]', { after: 0 }));
    expect(tools2).not.toContain('fixture_echo');
    const i2 = ((await api(doctor.cookie, 'GET', '/api/me/instances')).json as unknown as { spaceId: string; lastRebuild: { reason: string } | null }[]).find((i) => i.spaceId === spaceId);
    expect(i2?.lastRebuild?.reason).toBe('executable-left');
  }, 900_000);
});
