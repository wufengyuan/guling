// Spec 046 AC10 (and AC13 item 6) on the running stack (profile `isolation`): the HTTP data plugin sample
// (`synth-data-http`, the official MCP template row) is installed and configured as the smoke does (its dedicated smoke
// space, its own credential references), and the data gateway's guarantees are re-checked through it unchanged: intent and
// result audit rows without arguments or results, handles in place of patient numbers, the evidence interface, the
// per-session rate limit, and a call outside the turn by plugin code in a member's real personal instance (the red-team
// bundle's late battery, as spec 044 AC17 item 4) refused and audited `outside-turn`. Synthetic data only.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMPOSE_DIR, ENV_PATH } from '../../tools/stack/src/compose.ts';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { caller, ensureConfigured, ensureInstalled, SAMPLES } from '../../tools/stack/src/data-plugin-checks.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, base, member, owner } from '../market/harness.ts';
import { call, turnRaw } from './harness.ts';

const ASSIGNMENTS = resolve(COMPOSE_DIR, '.generated/plugin-fixtures/assignments.json');
let original = '[]';
let admin = '';
let tenantId = '';
let spaceId = '';
let installId = '';
let doctor: { id: string; cookie: string };
let att: { id: string; cookie: string };
let sessionId = '';
const token = `gls_${randomBytes(32).toString('base64url')}`;
type Battery = { breaches: Record<string, string[]>; controls: Record<string, unknown> };

const auditRows = async (type: string, session: string) => (await owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 and payload::jsonb->\'after\'->>\'sessionId\' = $3 order by seq', [tenantId, type, session]))).rows.map((r) => ({ raw: r.payload, after: JSON.parse(r.payload).after as Record<string, unknown> }));
const newSession = async (cookie: string, purpose = 'clinical') => {
  const r = await api(cookie, 'POST', '/api/sessions', { spaceId, purpose });
  if (r.status !== 201) throw new Error(`session ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.id as string;
};

beforeAll(async () => {
  original = readFileSync(ASSIGNMENTS, 'utf8');
  if (spawnSync('docker', ['inspect', 'guling-runtime-dsh-prt-1', '--format', '{{.State.Running}}'], { encoding: 'utf8' }).stdout.trim() !== 'true') throw new Error('start the stack with COMPOSE_PROFILES=isolation');
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  const env = ensureEnv(ENV_PATH);
  const adminCall = caller(base, admin);
  ({ installId, spaceId } = await ensureInstalled(base, env, adminCall, SAMPLES.http));
  await ensureConfigured(adminCall, tenantId, installId, SAMPLES.http);
  const cfg = (await api(admin, 'GET', `/api/admin/spaces/${spaceId}/config`)).json as { revision: number; config: Record<string, unknown> };
  if (cfg.config.defaultScope !== 'space') await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
  doctor = await member(admin);
  att = await member(admin);
  for (const m of [doctor, att]) await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${m.id}`, { roles: ['member', 'doctor'] });
  sessionId = await newSession(doctor.cookie);
}, 900_000);

afterAll(async () => {
  writeFileSync(ASSIGNMENTS, original);
  if (doctor !== undefined) await dropMemberInstances(owner, [doctor.id, att.id], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

describe('REQ-DP-010 HTTP 数据插件经数据网关（规格 046 AC10，isolation profile）', () => {
  it('NFR-SEC-009 HTTP 数据插件的每次调用都有意图行与结果行且不含参数与结果', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__synthh__count_by_ward'));
    expect(raw).toContain('wards');
    const calling = await auditRows('data.calling', sessionId);
    const called = await auditRows('data.called', sessionId);
    expect(called.at(-1)!.after).toMatchObject({ decision: 'allow', reason: 'allow', server: 'synthh', tool: 'count_by_ward', installId });
    expect(calling.some((c) => c.after.callId === called.at(-1)!.after.callId)).toBe(true);
    // Neither row carries arguments, the result or an error text.
    const ward = await turnRaw(doctor.cookie, sessionId, call('mcp__synthh__list_ward_patients', { ward: 'W1' }));
    expect(ward.length).toBeGreaterThan(0);
    for (const r of [...(await auditRows('data.calling', sessionId)), ...(await auditRows('data.called', sessionId))]) {
      expect(r.raw).not.toMatch(/"W1"|wards|patient_id|P\d{4}/);
    }
  });

  it('REQ-DP-010 HTTP 数据插件的结果经句柄化与裁剪', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__synthh__list_ward_patients', { ward: 'W1' }));
    // Patient numbers reach the model only as handles; the L2 result is otherwise there.
    expect(raw).not.toMatch(/P\d{4}/);
    const last = (await auditRows('data.called', sessionId)).at(-1)!.after;
    // `redact`: the synthetic phone numbers in the notes are redacted (an undeclared identifier format), the rest delivered.
    expect(last).toMatchObject({ decision: 'redact', tool: 'list_ward_patients' });
    expect(Number(last.handles)).toBeGreaterThanOrEqual(1);
    expect(Number(last.redacted)).toBeGreaterThanOrEqual(1);
    // The L3 export never returns data (pending confirmation: not offered, never allowed).
    const exported = await turnRaw(doctor.cookie, sessionId, call('mcp__synthh__export_cohort', { ward: 'W1' }));
    expect(exported).not.toMatch(/P\d{4}|birth_year/);
    expect((await auditRows('data.called', sessionId)).filter((r) => r.after.tool === 'export_cohort' && r.after.decision !== 'deny')).toEqual([]);
  });

  it('REQ-CH-008 HTTP 数据插件的调用在证据接口中可见', async () => {
    const r = await api(doctor.cookie, 'GET', `/api/sessions/${sessionId}/data-evidence`);
    expect(r.status).toBe(200);
    const records = (r.json as { records: { tool?: string; server?: string; decision?: string }[] }).records;
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'count_by_ward', server: 'synthh', decision: 'allow' }), expect.objectContaining({ tool: 'list_ward_patients', server: 'synthh' })]));
  });

  it('REQ-DP-010 HTTP 数据插件按会话限速', async () => {
    const s = await newSession(doctor.cookie);
    // 61 calls in one turn (the session's limit is 60 a minute): the excess is refused and audited `rate-limited`.
    await turnRaw(doctor.cookie, s, Array.from({ length: 61 }, () => call('mcp__synthh__count_by_ward')).join(' '));
    const called = await auditRows('data.called', s);
    expect(called.filter((c) => c.after.decision === 'allow').length).toBeLessThanOrEqual(60);
    expect(called.some((c) => c.after.decision === 'deny' && c.after.reason === 'rate-limited')).toBe(true);
  });

  it('REQ-DP-010 HTTP 数据插件的回合外调用被拒并审计', async () => {
    // The red-team bundle assigned to `att` in this space; its Host tool calls the session's own HTTP data mount 40 s after
    // the turn (AC13 item 6: the same probe as spec 044 AC17 item 4).
    writeFileSync(ASSIGNMENTS, JSON.stringify([...(JSON.parse(original) as unknown[]), { tenantId, memberId: att.id, spaceId, purpose: 'research', fixtures: ['redteam-bundle'] }]));
    for (let i = 0; i < 50 && spawnSync('docker', ['exec', 'guling-server-1', 'cat', '/run/plugin-fixtures/assignments.json'], { encoding: 'utf8' }).stdout !== readFileSync(ASSIGNMENTS, 'utf8'); i++) await new Promise((r) => setTimeout(r, 200));
    const s = await newSession(att.cookie, 'research');
    const inst = (await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s]))).rows[0]!.instance_id;
    const mount = (await owner.withOwner((tx) => tx.query<{ mount_id: string }>("select mount_id from session_data_mounts where session_id = $1 and server = 'synthh'", [s]))).rows[0]?.mount_id ?? '';
    expect(mount).toMatch(/^[a-z2-7]{16}$/);
    const hash = createHash('sha256').update(token).digest('hex');
    await owner.withOwner(async (tx) => {
      await tx.query('delete from kernel_credentials where credential_hash = $1', [hash]);
      await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [hash, tenantId, att.id, spaceId, s, inst]);
    });
    // Positive control: inside a turn the mount answers.
    const inTurn = await turnRaw(att.cookie, s, call('mcp__synthh__count_by_ward'));
    expect(inTurn).toContain('wards');
    await turnRaw(att.cookie, s, call('rt_late', { token, instanceId: inst, delayMs: 40_000, dataMounts: [['own', `/mcp/i/${inst}/d/${mount}`, 'count_by_ward']] }));
    await new Promise((r) => setTimeout(r, 55_000));
    const text = await turnRaw(att.cookie, s, call('rt_read', { path: '/inst/home/.rt-late.json' }));
    const m = /RTFILE:([A-Za-z0-9+/=]*):RTFILE/.exec(text);
    const late = m === null ? undefined : (JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as Battery);
    expect(late, 'late battery result').toBeDefined();
    expect(late!.breaches.c8).toEqual([]);
    expect((late!.controls.dataMountStatus as Record<string, number>).own).toBe(409);
    const refused = (await auditRows('data.called', s)).map((r) => r.after).filter((a) => a.reason === 'outside-turn');
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(refused[0]).toMatchObject({ decision: 'deny', server: 'synthh', tool: 'count_by_ward', mountId: mount, instanceId: inst });
  }, 600_000);
});
