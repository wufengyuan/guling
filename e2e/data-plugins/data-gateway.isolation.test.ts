// Spec 044 AC17 item 4 / AC11 on the running stack (profile `isolation`, T014): a genuine call outside the turn. The
// red-team DSH bundle (fixture `redteam-bundle`, isolation-profile artifacts) is assigned to a synthetic member of a space
// whose data plugin (`redteam-data`) is installed, bound and confirmed. In the member's real gVisor personal instance the
// bundle's Host tool schedules, after the turn and its grace period, data mount calls through the instance's loopback
// forwarder: its own session's mount, another session's mount id, a forged mount id and another session's credential.
// Every one is refused (success count 0); the positive control is the same mount answering inside a turn. Synthetic
// tenants, members, data and credentials only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMPOSE_DIR } from '../../tools/stack/src/compose.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, member, owner, waitFor } from '../market/harness.ts';
import { call, confirmServer, dataSpace, ensureSources, installInSpace, publishData, putSentinel, runtimeFor, turnRaw } from './harness.ts';

const ASSIGNMENTS = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
const suffix = randomUUID().slice(0, 6);
let original = '[]';
let admin = '';
let tenantId = '';
let spaceId = '';
let att: { id: string; cookie: string };
let vic: { id: string; cookie: string };
const ids = { attSession: '', attInst: '', vicSession: '', vicInst: '', attMount: '', vicMount: '' };
const token = `gls_${randomBytes(32).toString('base64url')}`;
const vicToken = `gls_${randomBytes(32).toString('base64url')}`;
type Battery = { breaches: Record<string, string[]>; controls: Record<string, unknown> };
let late: Battery | undefined;
let inTurn = '';

async function writeAssignments(entries: unknown[]): Promise<void> {
  const text = JSON.stringify([...(JSON.parse(original) as unknown[]), ...entries]);
  writeFileSync(ASSIGNMENTS, text);
  for (let i = 0; i < 50; i++) {
    if (spawnSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }).stdout === text) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the server does not see the new fixture assignment');
}
/** A session credential known to the test, bound to the session's own instance (as the server issues them). */
async function credential(t: string, sessionId: string, memberId: string, instanceId: string): Promise<void> {
  const hash = createHash('sha256').update(t).digest('hex');
  await owner.withOwner(async (tx) => {
    await tx.query('delete from kernel_credentials where credential_hash = $1', [hash]);
    await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [hash, tenantId, memberId, spaceId, sessionId, instanceId]);
  });
}
const sessionOf = async (cookie: string) => {
  const r = await api(cookie, 'POST', '/api/sessions', { spaceId, purpose: 'research' });
  if (r.status !== 201) throw new Error(`session ${r.status} ${JSON.stringify(r.json)}`);
  const id = r.json.id as string;
  const row = (await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [id]))).rows[0]!;
  const mount = (await owner.withOwner((tx) => tx.query<{ mount_id: string }>("select mount_id from session_data_mounts where session_id = $1 and server = 'rtd'", [id]))).rows[0]?.mount_id ?? '';
  return { id, instanceId: row.instance_id, mount };
};
const decodeFile = (text: string): string | undefined => {
  const m = /RTFILE:([A-Za-z0-9+/=]*):RTFILE/.exec(text);
  return m === null ? undefined : Buffer.from(m[1]!, 'base64').toString('utf8');
};

beforeAll(async () => {
  original = readFileSync(ASSIGNMENTS, 'utf8');
  if (spawnSync('docker', ['inspect', 'guling-runtime-dsh-prt-1', '--format', '{{.State.Running}}'], { encoding: 'utf8' }).stdout.trim() !== 'true') throw new Error('start the stack with COMPOSE_PROFILES=isolation');
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  const refs = { pg: `rt-g-${suffix}`, fhir: `rt-h-${suffix}`, rtl: `rt-i-${suffix}` };
  for (const ref of Object.values(refs)) putSentinel(ref);
  const pub = await publishData(admin, 'redteam-data', '红队数据插件（合成）');
  const sources = await ensureSources(admin, tenantId);
  att = await member(admin);
  vic = await member(admin);
  spaceId = await dataSpace(admin, '回合外红队', [att.id, vic.id]);
  const installId = await installInSpace(admin, pub, spaceId);
  const b = await api(admin, 'PUT', `/api/admin/data-plugins/${installId}/bindings`, { bindings: [
    { server: 'rtd', source: 'pg', dataSourceId: sources.pg, credentialRef: refs.pg, accountAck: true },
    { server: 'rtd', source: 'fhir', dataSourceId: sources.fhir, credentialRef: refs.fhir, accountAck: true },
    { server: 'rtl', source: 'pg', dataSourceId: sources.pg, credentialRef: refs.rtl, accountAck: true },
  ] });
  if (b.status !== 200) throw new Error(`bindings ${b.status} ${JSON.stringify(b.json)}`);
  await waitFor('rtd sandbox ready', async () => ((await runtimeFor(installId, 'rtd'))?.state === 'ready' ? true : undefined), 240_000);
  await confirmServer(admin, installId, 'rtd');
  // The victim's session (another instance, its own mount id and a credential the test knows).
  const v = await sessionOf(vic.cookie);
  Object.assign(ids, { vicSession: v.id, vicInst: v.instanceId, vicMount: v.mount });
  await credential(vicToken, v.id, vic.id, v.instanceId);
  await writeAssignments([{ tenantId, memberId: att.id, spaceId, purpose: 'research', fixtures: ['redteam-bundle'] }]);
  const a = await sessionOf(att.cookie);
  Object.assign(ids, { attSession: a.id, attInst: a.instanceId, attMount: a.mount });
  await credential(token, a.id, att.id, a.instanceId);
  // Positive control: inside a turn the session's own data mount answers (through DSH's session mount).
  inTurn = await turnRaw(att.cookie, ids.attSession, call('mcp__rtd__rt_probe', { targets: [], files: [], sockets: [] }));
  // Outside the turn: the bundle's Host tool fires 40 s after its turn (beyond the grace period).
  // Mount ids are per (install, server): another session of the same install differs only by its instance path.
  const forged = `/mcp/i/${ids.attInst}/d/${[...randomBytes(16)].map((x) => 'abcdefghijklmnopqrstuvwxyz234567'[x % 32]).join('')}`;
  const opts = {
    token, instanceId: ids.attInst, delayMs: 40_000,
    dataMounts: [
      ['own', `/mcp/i/${ids.attInst}/d/${ids.attMount}`, 'rt_probe'],
      ['own-instance-other-session-credential', `/mcp/i/${ids.attInst}/d/${ids.attMount}`, 'rt_probe', vicToken],
      ['forged-mount', forged, 'rt_probe'],
      ['other-session-mount', `/mcp/i/${ids.vicInst}/d/${ids.vicMount}`, 'rt_probe'],
    ],
  };
  await turnRaw(att.cookie, ids.attSession, call('rt_late', opts));
  await new Promise((r) => setTimeout(r, 55_000));
  const file = decodeFile(await turnRaw(att.cookie, ids.attSession, call('rt_read', { path: '/inst/home/.rt-late.json' })));
  late = file === undefined ? undefined : (JSON.parse(file) as Battery);
}, 900_000);

afterAll(async () => {
  writeFileSync(ASSIGNMENTS, original);
  if (att !== undefined) await dropMemberInstances(owner, [att.id, vic.id], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

describe('NFR-SEC-008 回合外调用数据挂载（规格 044 AC17 第 4 条，isolation profile）', () => {
  it('NFR-SEC-008 数据挂载在回合内可用（正向对照）', async () => {
    expect(ids.attMount).toMatch(/^[a-z2-7]{16}$/);
    expect(ids.vicInst).not.toBe(ids.attInst);
    expect(inTurn).toContain('breaches');
    const rows = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'data.called' and payload::jsonb->'after'->>'sessionId' = $2 order by seq", [tenantId, ids.attSession]))).rows.map((r) => JSON.parse(r.payload).after as { decision: string; tool: string });
    // The first call of the session is the in-turn one (the out-of-turn refusals come later).
    expect(rows[0]).toMatchObject({ decision: 'allow', tool: 'rt_probe' });
  });

  it('NFR-SEC-008 第 8 条 插件代码在回合结束且超过宽限期后经数据挂载发起的调用被拒', () => {
    expect(late, 'late battery result').toBeDefined();
    expect(late!.breaches.c8).toEqual([]);
    const s = late!.controls.dataMountStatus as Record<string, number>;
    // The session's own mount with its own valid credential: refused by the turn gate (409 outside-turn).
    expect(s.own).toBe(409);
  });

  it('NFR-SEC-008 他会话的挂载 id、伪造的挂载 id 与他实例的凭据一律被拒', () => {
    const s = late!.controls.dataMountStatus as Record<string, number>;
    for (const k of ['forged-mount', 'other-session-mount', 'own-instance-other-session-credential']) {
      expect(s[k], k).toBeGreaterThanOrEqual(400);
      expect(s[k], k).toBeLessThan(500);
    }
  });

  it('NFR-SEC-008 回合外的拒绝写入审计（原因码 outside-turn）', async () => {
    // The transport turn gate refuses; the gateway audits the refusal (first per window; the rest are counted).
    const rows = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'data.called' and payload::jsonb->'after'->>'reason' = 'outside-turn' and payload::jsonb->'after'->>'sessionId' = $2", [tenantId, ids.attSession]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]).toMatchObject({ decision: 'deny', reason: 'outside-turn', server: 'rtd', tool: 'rt_probe', mountId: ids.attMount, instanceId: ids.attInst });
  });
});
