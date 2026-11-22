// Spec 023 AC18 (T010, NFR-PRIV-001 / NFR-SEC-002) on the running stack (`COMPOSE_PROFILES=isolation`): the leak run
// through a personal instance and a data plugin. A fresh synthetic sentinel (`SYN…`, this run only) is written as a
// patient of a new ward in the synthetic PostgreSQL source; a member's personal instance (real relay and personal host,
// sim-model) calls the synthetic data plugin's `list_ward_patients`, gets a `dp-…` handle, reveals it through the session
// route, continues the conversation, then raises and approves a write from the synthetic connector (revealed through the
// to-do route). The sentinel may appear only in the data plugin runner → data plane result and in the reveal responses;
// it must not appear in container logs (server, data plane, model gateway, relays, personal hosts, runner — stderr
// included), `audit_events` (incl. `model.requested`), session events, any table or `pg_stats`, the sim-model's recorded
// requests, or the member's workspace (scanned host-side, never following links). Written in step 4.11 while the stack
// was held by the verification agent: not run yet. Synthetic tenants, members and data only.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, ensureConfigured, ensureInstalled, SAMPLES } from '../../tools/stack/src/data-plugin-checks.ts';
import { scanTarStream } from '../../apps/server/test/leak-scan.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, base, owner } from '../market/harness.ts';
import { call, turnRaw } from './harness.ts';

const SENTINEL = `SYN${randomBytes(6).toString('hex').toUpperCase()}`;
const WARD = `R${randomBytes(3).toString('hex')}`;
const started = new Date();
const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 });
/** Case, full width and inserted separators (spec 023 AC12). */
const variants = (v: string) => [v, v.toLowerCase(), v.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)), [...v].join('-'), [...v].join(' ')];
const hits = (text: string) => variants(SENTINEL).some((v) => text.includes(v));

let admin = '';
let tenantId = '';
let memberId = '';
let sessionId = '';
let instanceId = '';
let hostId = '';
const reveals: string[] = [];
const raws: string[] = [];

beforeAll(async () => {
  admin = await adminLogin();
  const me = (await api(admin, 'GET', '/api/me')).json as { tenantId: string; member: { id: string } };
  tenantId = me.tenantId;
  memberId = me.member.id;
  // The sentinel patient, in a ward of its own (the data source's owner role; synthetic data only).
  const ins = docker(['exec', '-i', 'guling-synth-pg-1', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'synth', '-c', `insert into patients values ('${SENTINEL}', '${WARD}', '合成诊断甲', 1990, '合成备注')`]);
  if (ins.status !== 0) throw new Error(`sentinel insert: ${ins.stderr.slice(0, 200)}`);
  const call0 = caller(base, admin);
  const { installId, spaceId } = await ensureInstalled(base, process.env as Record<string, string>, call0, SAMPLES.stdio);
  await ensureConfigured(call0, tenantId, installId, SAMPLES.stdio);
  await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${memberId}`, { roles: ['member'] });
  const cfg = (await api(admin, 'GET', `/api/admin/spaces/${spaceId}/config`)).json as { revision: number; config: Record<string, unknown> };
  const put = await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space', toolAllowlist: { member: ['synth_patient_search', 'synth_order_draft'] } } });
  if (put.status !== 200) throw new Error(`config ${put.status}`);
  const s = await api(admin, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
  if (s.status !== 201) throw new Error(`session ${s.status} ${JSON.stringify(s.json)}`);
  sessionId = s.json.id as string;
  const row = (await owner.withOwner((tx) => tx.query<{ instance_id: string; instance_class: string; host_id: string }>('select s.instance_id, i.instance_class, i.host_id from sessions s join kernel_instances i on i.tenant_id = s.tenant_id and i.id = s.instance_id where s.id = $1', [sessionId]))).rows[0]!;
  if (row.instance_class !== 'personal') throw new Error(`instance class ${row.instance_class}`);
  instanceId = row.instance_id;
  hostId = row.host_id;
}, 900_000);

afterAll(async () => {
  docker(['exec', '-i', 'guling-synth-pg-1', 'psql', '-U', 'postgres', '-d', 'synth', '-c', `delete from patients where patient_id = '${SENTINEL}'`]);
  if (memberId !== '') await dropMemberInstances(owner, [memberId], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`)).catch(() => undefined);
  await owner.close();
}, 300_000);

describe('NFR-PRIV-001 个人实例与数据插件链路中哨兵只出现在允许位置（规格 023 AC18）', () => {
  it('NFR-PRIV-001 个人实例与数据插件链路中哨兵只出现在允许位置', async () => {
    // 1. The data plugin result: a dp- handle, never the sentinel.
    const listed = await turnRaw(admin, sessionId, call(`mcp__${SAMPLES.stdio.server}__list_ward_patients`, { ward: WARD }));
    raws.push(listed);
    const handle = /h_[a-z2-7]{20}/.exec(listed)?.[0];
    expect(handle, listed.slice(-500)).toBeDefined();
    // 2. Session route.
    const r1 = await fetch(`${base}/api/sessions/${sessionId}/handle-reveals`, { method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify({ handles: [handle] }) });
    const b1 = await r1.text();
    reveals.push(b1);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(JSON.parse(b1).results[0]).toMatchObject({ status: 'revealed', value: SENTINEL, entityType: 'patient' });
    // 3. The conversation goes on (the model sees handles only).
    raws.push(await turnRaw(admin, sessionId, `[[say:收到，继续]] 请总结 ${handle} 的情况`));
    // 4. A write from the synthetic connector: to-do, reveal through the to-do route, approve.
    const found = await turnRaw(admin, sessionId, call('mcp__guling__synth_patient_search', {}));
    raws.push(found);
    const h2 = /h_[a-z2-7]{20}/.exec(found.replace(handle!, ''))?.[0];
    expect(h2).toBeDefined();
    raws.push(await turnRaw(admin, sessionId, call('mcp__guling__synth_order_draft', { patient: h2, drug: '合成药品', dose: '1g', frequency: 'qd' })));
    const todo = ((await api(admin, 'GET', '/api/approvals')).json as unknown as { id: string; sessionId: string; kind: string }[]).find((a) => a.sessionId === sessionId && a.kind === 'write');
    expect(todo).toBeDefined();
    const r2 = await fetch(`${base}/api/approvals/${todo!.id}/handle-reveals`, { method: 'POST', headers: { cookie: admin } });
    reveals.push(await r2.text());
    expect(r2.status).toBe(200);
    expect((await api(admin, 'POST', `/api/approvals/${todo!.id}/decision`, { action: 'approve' })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5_000));

    // ---- Haystacks. ----
    const haystacks: [string, string][] = [];
    haystacks.push(['session SSE (all turns)', raws.join('\n')]);
    const containers = docker(['ps', '--format', '{{.Names}}']).stdout.split('\n').filter((n) => /^guling-(server|data-plane|model-gateway|relay|data-runner|runtime-personal|sim-model|edge)/.test(n) || n === `guling-${hostId}-1`);
    expect(containers.length).toBeGreaterThan(3);
    for (const c of new Set(containers)) {
      const logs = docker(['logs', '--since', started.toISOString(), c]);
      haystacks.push([`logs ${c} (stdout + stderr)`, `${logs.stdout}\n${logs.stderr}`]);
    }
    const audits = (await owner.withOwner((tx) => tx.query<{ type: string; target: string; payload: string }>('select * from audit_events where tenant_id = $1 and created_at >= $2', [tenantId, started]))).rows;
    expect(audits.some((a) => a.type === 'model.requested')).toBe(true);
    expect(audits.some((a) => a.type === 'handle.revealed')).toBe(true);
    haystacks.push(['audit_events (incl. model.requested)', JSON.stringify(audits)]);
    const tables = (await owner.withOwner((tx) => tx.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public'"))).rows.map((r) => r.t);
    let dbText = '';
    for (const t of tables) dbText += (await owner.withOwner((tx) => tx.query<{ x: string | null }>(`select string_agg(r::text, E'\\n') as x from public."${t}" r`))).rows[0]?.x ?? '';
    haystacks.push(['database rows (every table)', dbText]);
    haystacks.push(['pg_stats', (await owner.withOwner((tx) => tx.query<{ x: string | null }>("select string_agg(coalesce(most_common_vals::text, '') || coalesce(histogram_bounds::text, ''), E'\\n') as x from pg_stats where schemaname = 'public'"))).rows[0]?.x ?? '']);
    const sim = docker(['exec', 'guling-sim-model-1', 'node', '-e', "fetch('http://127.0.0.1:18900/_sim/requests').then(r=>r.text()).then(t=>process.stdout.write(t))"]);
    haystacks.push(['sim-model requests', sim.stdout]);
    // The member's workspace: a tar stream out of the personal host (links stay links), scanned in memory, never on disk
    // (security review L6).
    // Positive control for the scan itself: the scripted turns write nothing into the workspace, so one synthetic file is
    // placed there first (and removed afterwards); the scan must see it.
    const ws = `/var/lib/guling/p/${instanceId}/data/ws`;
    expect(spawnSync('docker', ['exec', `guling-${hostId}-1`, 'sh', '-c', `printf 'synthetic control\\n' > ${ws}/leak-scan-control.txt`]).status).toBe(0);
    const tar = spawnSync('docker', ['exec', `guling-${hostId}-1`, 'tar', '-C', ws, '-cf', '-', '.'], { maxBuffer: 512 * 1024 * 1024, timeout: 120_000 });
    spawnSync('docker', ['exec', `guling-${hostId}-1`, 'rm', '-f', `${ws}/leak-scan-control.txt`]);
    expect(tar.status, String(tar.stderr)).toBe(0);
    const scan = scanTarStream(tar.stdout, variants(SENTINEL));
    expect(scan.hits).toEqual([]);
    expect(scan.files + scan.links).toBeGreaterThan(0);

    // Security review M3 (a)/(b): the isolation profile's test-only recorders (GULING_TEST_RECORDER=isolation, compose-dev).
    const records = (container: string, file: string) =>
      docker(['exec', container, 'cat', file]).stdout.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
    const dp = records('guling-data-plane-1', '/run/guling-record/data-plane.ndjson').filter((r) => r.tenantId === tenantId);
    const relay = dp.filter((r) => r.kind === 'relay-response' && r.sessionId === sessionId);
    const runner = dp.filter((r) => r.kind === 'runner-result');
    const inbound = records('guling-model-gateway-1', '/run/guling-record/model-gateway.ndjson').filter((r) => r.instanceId === instanceId);
    expect(relay.length, 'data plane → relay responses recorded').toBeGreaterThan(0);
    expect(inbound.length, 'model gateway inbound requests recorded').toBeGreaterThan(0);
    haystacks.push(['data plane → relay response bodies (personal MCP)', relay.map((r) => String(r.body)).join('\n')]);
    haystacks.push(['model gateway inbound requests (before EgressGuard)', inbound.map((r) => String(r.body)).join('\n')]);
    // Positive control: the sentinel did travel from the runner to the data plane (the only allowed hop besides reveal).
    expect(runner.some((r) => String(r.body).includes(SENTINEL)), 'runner → data plane result carries the sentinel').toBe(true);
    // Security review M3 (c): no EgressGuard hit and no alias for this instance in the run window — the sentinel never
    // reached the gateway, so there was nothing to stop or to alias.
    const egress = audits.filter((a) => a.type.startsWith('egress.') && a.target === instanceId);
    expect(egress.map((a) => a.type)).toEqual([]);
    const requested = audits.filter((a) => a.type === 'model.requested' && a.target === instanceId);
    expect(requested.length).toBeGreaterThan(0);
    for (const r of requested) {
      const after = (JSON.parse(r.payload) as { after?: Record<string, unknown> }).after;
      const findings = after?.findings;
      expect(findings === undefined || findings === null || (Array.isArray(findings) && findings.length === 0) || (typeof findings === 'object' && Object.keys(findings as object).length === 0), JSON.stringify(findings)).toBe(true);
      expect(after?.route).toBe('domain');
    }

    // Positive control: the sentinel did travel where it is allowed (the reveal responses).
    expect(reveals.join('\n').includes(SENTINEL)).toBe(true);
    const leaks = haystacks.filter(([, text]) => hits(text)).map(([name]) => name);
    expect(leaks).toEqual([]);
  });
});
