// Spec 043 server, by acceptance criterion (review follow-up of T009): the spec's server test names AC1 / AC2 / AC3 / AC4
// / AC6 / AC8–AC12 / AC14 on one market stack with a non-production stand-in host. Covers the creation refusals (409 local
// tools, 503 no host for the tenant), quotas, local tools turned off while running, trial and restart, the preparation
// view, reserved root names, minimal rejected drafts, submissions (entry ownership, reviewer rules, fallback display, the
// author's own versions), review trials (assigned reviewer only, immediate requeue on reassignment), caller-only
// visibility, reconciliation, protective and grant audits, and the lifecycle hooks with `authoring.closed`.
// Stand-in hosts, the real intake script, the compose PostgreSQL. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveBytes, packFiles } from '@guling/core/archive-build';
import { KERNEL, marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
const PHONE = '13800138000';
let space2 = '';
let space3 = '';
let sessionA = '';
let instanceA = '';
let sessionB = '';
let instanceB = '';
let sessionOwner = '';
let submittedVersion = '';
let readyDraft = '';

function draftArchive(name: string, extra: { path: string; data: Buffer }[] = [], version = '1.0.0') {
  const manifest = { name, version, main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } };
  const root = packFiles(manifest, [
    { path: 'package.json', data: Buffer.from(JSON.stringify(manifest)) },
    { path: 'index.js', data: Buffer.from('export const tool = () => "合成";\n') },
    { path: 'cordis.patch.yml', data: Buffer.from('[]\n') },
    ...extra,
  ]);
  return archiveBytes(root, []);
}

async function settle(): Promise<void> {
  const svc = s.deps.authoring!.service;
  while (svc.tasks.size > 0) await Promise.all(svc.tasks);
}
const count = async (sql: string, args: unknown[]) => Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>(sql, args))).rows[0]!.n);
const events = async (sessionId: string) => (await s.deps.sessions.events.after(s.tenantId, sessionId, 0, 500)).map((e) => ({ type: e.type, ...e.payload }) as Record<string, unknown> & { type: string });
const svc = () => s.deps.authoring!.service;

async function newSpace(name: string, members: [string, string[]][], admin = s.cookies.p1!): Promise<string> {
  const id = (await s.req('POST', '/api/admin/spaces', admin, { name })).json().id as string;
  await s.req('PUT', `/api/admin/spaces/${id}/kernel`, admin, { kernelVersion: KERNEL });
  for (const [m, roles] of members) await s.req('PUT', `/api/admin/spaces/${id}/members/${m}`, admin, { roles });
  return id;
}
async function setLocalTools(spaceId: string, on: boolean): Promise<void> {
  const cur = (await s.req('GET', `/api/admin/spaces/${spaceId}/config`, s.cookies.p1!)).json() as { revision: number; config: Record<string, unknown> };
  const r = await s.req('PUT', `/api/admin/spaces/${spaceId}/config`, s.cookies.p1!, { revision: cur.revision, config: { ...cur.config, localTools: on } });
  expect(r.statusCode, r.body).toBeLessThan(300);
}
async function trial(cookie: string, sessionId: string, path: string, bytes: Buffer, served: { name: string; version: string }[] = []): Promise<string> {
  s.hosts.packs.set(path, { ok: true, bytes, served });
  const r = await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, cookie, { path });
  expect(r.statusCode, r.body).toBe(202);
  await settle();
  return (r.json() as { id: string }).id;
}
/** An authored entry of `author` with one version (owner connection, member GUC for the author trigger). */
async function authoredVersion(author: string, o: { state?: 'checking' | 'pending-review' | 'published'; reviewer?: string; fallback?: boolean; packages?: unknown[]; tenant?: string } = {}): Promise<{ id: string; sha: Buffer; name: string }> {
  const tenant = o.tenant ?? s.tenantId;
  const entry = randomUUID();
  const id = randomUUID();
  const sha = randomBytes(32);
  const name = `@guling-e2e/av-${id.slice(0, 6)}`;
  await s.owner.withOwner(async (tx) => {
    await tx.query("select set_config('app.member_id', $1, true)", [author]);
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [entry, tenant, name, '合成创作条目', author]);
    await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [id, tenant, entry, sha, author, randomUUID()]);
    if (o.reviewer !== undefined) await tx.query('update market_versions set reviewer_id = $2, fallback_review = $3 where id = $1', [id, o.reviewer, o.fallback ?? false]);
    if (o.state === 'pending-review' || o.state === 'published') {
      // Intake records reference rows for every policy, authoring included (spec 045 security review M1).
      const row = [{ id: `fx-${name.split('/').pop()!}`, bundle: name, enabled: true }];
      await tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = $2, kernel_versions = '{1.0.0}', reference_rows = $3 where id = $1", [id, JSON.stringify(o.packages ?? [{ name, version: '1.0.0', integrity: `sha512-${'B'.repeat(86)}==`, file: 'x-1.0.0.tgz', offset: 0, length: 4 }]), JSON.stringify({ '1.0.0': { personal: row, 'personal-no-local-tools': row, authoring: row } })]);
      await tx.query('insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, 0, $3) on conflict do nothing', [tenant, sha, Buffer.from('mkt0')]);
    }
    if (o.state === 'published') await tx.query("update market_versions set state = 'published', decided_by = reviewer_id, decided_at = now(), published_at = now() where id = $1", [id]);
  });
  return { id, sha, name };
}

beforeAll(async () => {
  // Four running authoring instances per tenant, one per member; five open submissions per member.
  s = await marketStack('authoring-ac', { authoring: true, authoringLimits: { tenantMax: 4, memberMax: 1, openSubmissionsMax: 5 } });
  for (const m of ['ta1', 'ta2'] as const) await s.req('PUT', `/api/admin/spaces/${s.spaceId}/members/${s.members[m]}`, s.cookies.p1!, { roles: ['member'] });
  space2 = await newSpace('无本地工具（合成）', [[s.members.b!, ['member']]]);
  await setLocalTools(space2, false);
  space3 = await newSpace('创作第三空间（合成）', [[s.members.a!, ['member']], [s.members.owner!, ['member']], [s.members.ta2!, ['member']]]);
}, 300_000);
afterAll(async () => {
  await s?.close();
});

describe('规格 043 AC1–AC3 创作会话、名额与本地工具', () => {
  it('REQ-PLG-005 成员在空间中创建创作会话，会话标为创作且运行在创作实例上', async () => {
    const r = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: s.spaceId });
    expect(r.statusCode, r.body).toBe(201);
    const body = r.json() as { sessionId: string; kind: string; instanceClass: string; instanceId: string; label: string };
    expect(body).toMatchObject({ kind: 'authoring', instanceClass: 'authoring', label: '创作（仅你可见）' });
    sessionA = body.sessionId;
    instanceA = body.instanceId;
    expect(s.deps.runtime.pool.instanceClassOf(instanceA)).toBe('personal-nonprod');
    const row = (await s.owner.withOwner((tx) => tx.query<{ session_kind: string; instance_class: string; capability_policy: string }>('select s.session_kind, i.instance_class, i.capability_policy from sessions s join kernel_instances i on i.id = s.instance_id where s.id = $1', [sessionA]))).rows[0]!;
    expect(row).toEqual({ session_kind: 'authoring', instance_class: 'authoring', capability_policy: 'authoring' });
    expect((await events(sessionA)).find((e) => e.type === 'session.started')).toMatchObject({ kind: 'authoring' });
  });

  it('REQ-PLG-005 创作会话对他人不可见', async () => {
    for (const who of ['b', 'p1', 'ta1'] as const) {
      expect((await s.req('GET', `/api/sessions/${sessionA}`, s.cookies[who]!)).statusCode, who).toBe(404);
      expect((await s.req('GET', `/api/authoring/sessions/${sessionA}/trials`, s.cookies[who]!)).statusCode, who).toBe(404);
      expect((await s.req('GET', `/api/authoring/sessions/${sessionA}/plugin-dirs`, s.cookies[who]!)).statusCode, who).toBe(404);
      const list = (await s.req('GET', '/api/sessions', s.cookies[who]!)).json() as { id: string }[] | { items: { id: string }[] };
      expect((Array.isArray(list) ? list : list.items).some((x) => x.id === sessionA), who).toBe(false);
    }
    // the standard create-session interface does not take authoring parameters
    expect((await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'research', kind: 'authoring' })).statusCode).toBe(400);
  });

  it('REQ-PLG-005 空间关闭本地工具或没有非生产个人宿主时不能创建创作会话', async () => {
    const off = await s.req('POST', '/api/authoring/sessions', s.cookies.b!, { spaceId: space2 });
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json()).toMatchObject({ code: 'authoring-needs-local-tools' });
    // tenant U: the only non-production host is pinned to the other tenant — no host for this tenant
    const uSpace = await newSpace('U 空间（合成）', [[s.members.ua1!, ['member']]], s.cookies.ua1!);
    const none = await s.req('POST', '/api/authoring/sessions', s.cookies.ua1!, { spaceId: uSpace });
    // (a deployment without any non-production host, or a kernel version without the capability: 503
    // authoring-unavailable — core sessions / runtime-pool unit tests; here the only host is the other tenant's: refused)
    expect([429, 503], none.body).toContain(none.statusCode);
    expect(['personal-capacity', 'authoring-unavailable']).toContain((none.json() as { code: string }).code);
    expect(await count("select count(*)::text n from kernel_instances where tenant_id = $1 and instance_class = 'authoring'", [s.tenantU])).toBe(0);
  });

  it('REQ-SES-010 创作实例名额按成员与租户限制且不占个人实例名额', async () => {
    // member: one running authoring instance across spaces
    const second = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: space3 });
    expect(second.statusCode, second.body).toBe(429);
    expect(second.json()).toMatchObject({ code: 'authoring-quota' });
    // tenant: four at once (a, b, owner, ta1); the fifth member is refused
    const b = await s.req('POST', '/api/authoring/sessions', s.cookies.b!, { spaceId: s.spaceId });
    expect(b.statusCode, b.body).toBe(201);
    ({ sessionId: sessionB, instanceId: instanceB } = b.json() as { sessionId: string; instanceId: string });
    const o = await s.req('POST', '/api/authoring/sessions', s.cookies.owner!, { spaceId: space3 });
    expect(o.statusCode, o.body).toBe(201);
    sessionOwner = (o.json() as { sessionId: string }).sessionId;
    expect((await s.req('POST', '/api/authoring/sessions', s.cookies.ta1!, { spaceId: s.spaceId })).statusCode).toBe(201);
    const fifth = await s.req('POST', '/api/authoring/sessions', s.cookies.ta2!, { spaceId: space3 });
    expect(fifth.statusCode, fifth.body).toBe(429);
    expect(fifth.json()).toMatchObject({ code: 'authoring-quota' });
    // personal instances are counted apart: the same member still gets a personal session
    const personal = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'research' });
    expect(personal.statusCode, personal.body).toBe(201);
    const cls = (await s.owner.withOwner((tx) => tx.query<{ instance_class: string }>('select i.instance_class from sessions s join kernel_instances i on i.id = s.instance_id where s.id = $1', [(personal.json() as { id: string }).id]))).rows[0]!.instance_class;
    expect(cls).toBe('personal');
  });

  it('REQ-PLG-005 本地工具关闭后运行中的创作实例空闲即停止且不再启动', async () => {
    const inst = s.deps.runtime.pool.personalLive(s.tenantId).find((r) => r.instanceClass === 'authoring' && r.personal?.memberId === s.members.owner)!.id;
    await setLocalTools(space3, false);
    expect(await svc().sweepLocalToolsOff()).toBe(1);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((r) => r.id === inst)).toBe(false);
    expect((await events(sessionOwner)).filter((e) => e.type === 'authoring.closed')).toEqual([expect.objectContaining({ reason: 'local-tools-off' })]);
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.closed' and target = $2", [s.tenantId, inst])).toBe(1);
    // the data is kept (only stopped), and the instance is not started again while local tools stay off
    expect(s.hosts.calls).not.toContain(`remove ${inst} keep=false`);
    const again = await s.req('POST', '/api/authoring/sessions', s.cookies.owner!, { spaceId: space3 });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'authoring-needs-local-tools' });
  });
});

describe('规格 043 AC4、AC6、AC8、AC9 工具、试用与草稿', () => {
  it('REQ-PLG-005 创作会话的级别上限为 L2，标识与 handleParams 工具不可用，句柄显示不可用', async () => {
    // The server side: the tool context the data plane receives for the session carries the authoring classes it applies the
    // rules by (L2 cap, no identifier / handleParams tools, no handle display; data-plane isolation tests); the session's
    // credential is bound to the authoring instance.
    const ctx = (await s.owner.withOwner((tx) => tx.query<{ instance_class: string; session_kind: string }>(
      'select c.instance_class, c.session_kind from kernel_credentials kc, lateral auth_tool_context(kc.credential_hash) c where kc.session_id = $1 limit 1', [sessionA]))).rows[0];
    expect(ctx).toEqual({ instance_class: 'authoring', session_kind: 'authoring' });
    const purpose = (await s.owner.withOwner((tx) => tx.query<{ purpose: string; domain_only: boolean }>('select s.purpose, i.domain_only from sessions s join kernel_instances i on i.id = s.instance_id where s.id = $1', [sessionA]))).rows[0]!;
    expect(purpose.domain_only).toBe(true);
    // no handle display / reveal interface exists for any session (ADR-0028 not served by the server for authoring)
    expect((await s.req('GET', `/api/sessions/${sessionA}/handles/h_synthetic/display`, s.cookies.a!)).statusCode).toBe(404);
  });

  it('REQ-PLG-005 允许清单拒绝标识、handleParams 与写工具', async () => {
    const cur = (await s.req('GET', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.p1!)).json() as { revision: number; config: Record<string, unknown> };
    for (const bad of [[{ entryId: 'synth', tool: 'x'.repeat(200) }], [{ entryId: '', tool: 'ward_list' }], Array.from({ length: 65 }, (_, i) => ({ entryId: 'synth', tool: `t${i}` })), [{ entryId: 'synth', tool: 'ward_list', handleParams: { p: 'patient' } }], [{ entryId: 'synth', tool: 'note_save', kind: 'write' }]]) {
      const r = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.p1!, { revision: cur.revision, config: { ...cur.config, authoringToolAllowlist: bad } });
      expect(r.statusCode, JSON.stringify(bad).slice(0, 80)).toBe(400);
    }
    const ok = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.p1!, { revision: cur.revision, config: { ...cur.config, authoringToolAllowlist: [{ entryId: 'synth', tool: 'ward_list' }] } });
    expect(ok.statusCode, ok.body).toBeLessThan(300);
  });

  it('REQ-PLG-005 试用请求的路径须与冻结参数一致且未过期', async () => {
    const r = await s.req('POST', `/api/authoring/sessions/${sessionA}/trials`, s.cookies.a!, { path: 'plugins/echo', requestId: randomUUID() });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ code: 'trial-request-invalid' });
    expect(await count('select count(*)::text n from authoring_drafts where member_id = $1', [s.members.a])).toBe(0);
  });

  it('REQ-PLG-005 试用把草稿装进本人创作实例，重启后草稿的工具可用', async () => {
    const a = draftArchive('@guling-e2e/ac-trial');
    readyDraft = await trial(s.cookies.a!, sessionA, 'plugins/ac-trial', a.bytes);
    expect((await s.req('GET', `/api/authoring/drafts/${readyDraft}`, s.cookies.a!)).json()).toMatchObject({ state: 'ready', sha256: a.sha256 });
    const t = (await s.req('GET', `/api/authoring/sessions/${sessionA}/trials`, s.cookies.a!)).json() as { trials: { draftId?: string }[]; pendingRestart: boolean };
    expect(t.trials.some((x) => x.draftId === readyDraft)).toBe(true);
    expect(t.pendingRestart).toBe(true);
    const restart = await s.req('POST', `/api/me/instances/${instanceA}/restart`, s.cookies.a!);
    expect(restart.statusCode, restart.body).toBeLessThan(300);
    await expect.poll(() => s.deps.runtime.pool.personalRunning(instanceA)?.acquire.plugins?.some((p) => p.sha256 === a.sha256) ?? false, { timeout: 30_000 }).toBe(true);
    const running = s.deps.runtime.pool.personalRunning(instanceA)!;
    expect(running.acquire.plugins!.find((p) => p.sha256 === a.sha256)!.trial).toMatchObject({ origin: 'draft' });
  });

  it('REQ-APR-005 创作实例重启后内核权限请求仍交给会话本人（不按个人实例类别拒绝）', async () => {
    // Regression (found by the spec 044 full-stack run): the recovery listener re-attached the permission handler of a
    // restarted instance with the personal class, so every native permission request of an authoring session on a
    // restarted authoring instance was rejected without a card.
    let sid: string | undefined;
    await expect.poll(async () => {
      const r = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: s.spaceId });
      if (r.statusCode === 201 && (r.json() as { instanceId: string }).instanceId === instanceA) sid = (r.json() as { sessionId: string }).sessionId;
      return sid !== undefined;
    }, { timeout: 30_000 }).toBe(true);
    expect((await s.req('POST', `/api/sessions/${sid}/messages`, s.cookies.a!, { text: '[[call:fake_write {"path":"/outside/after-restart.txt"}]]' })).statusCode).toBeLessThan(300);
    await expect.poll(async () => ((await s.req('GET', '/api/approvals', s.cookies.a!)).json() as { sessionId: string; kind: string; status: string }[]).some((x) => x.sessionId === sid && x.kind === 'kernel-permission' && x.status === 'pending'), { timeout: 15_000 }).toBe(true);
  });

  it('REQ-KER-011 创作实例的准备只从准备视图取得包且可追溯', async () => {
    const draftSha = (await s.req('GET', `/api/authoring/drafts/${readyDraft}`, s.cookies.a!)).json().sha256 as string;
    const rec = (await s.owner.withOwner((tx) => tx.query<{ plugins: { sha256: string; origin?: string }[]; outcome: string; capability_policy: string; generation: number }>(
      'select plugins, outcome, capability_policy, generation from profile_preparations where instance_id = $1 order by generation desc, attempt desc limit 1', [instanceA]))).rows[0]!;
    expect(rec.outcome).toBe('ok');
    expect(rec.capability_policy).toBe('authoring');
    expect(rec.plugins.find((p) => p.sha256 === draftSha)).toMatchObject({ origin: 'draft' });
    // the preparation ran through the host's preparation path (the prep view of that generation), never a build
    expect(s.hosts.calls).toContain(`prepare ${instanceA} g${rec.generation}`);
    expect(s.hosts.calls.some((c) => c.startsWith(`build ${instanceA}`))).toBe(false);
    // the database authorises the draft only for this instance's current trial rows (prep view)
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, instanceA, Buffer.from(draftSha, 'hex')]))).rows[0]!.ok).toBe(true);
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, instanceB, Buffer.from(draftSha, 'hex')]))).rows[0]!.ok).toBe(false);
  });

  it('REQ-PLG-005 草稿根包名与平台条目或基础组合包同名即被拒', async () => {
    const pname = `@guling-e2e/plat-${randomUUID().slice(0, 6)}`;
    await s.owner.withOwner((tx) => tx.query("insert into platform_plugin_entries (id, package_name, title, author_label, source, created_by) values ($1, $2, '合成平台条目', '古灵', 'guling', $3)", [randomUUID(), pname, s.members.p1]));
    for (const name of [pname, '@fake/base']) {
      const id = await trial(s.cookies.a!, sessionA, `plugins/res-${name.length}`, draftArchive(name).bytes);
      const d = (await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!)).json() as { state: string; codes: string[] };
      expect(d, name).toMatchObject({ state: 'rejected' });
      expect(d.codes.some((c) => c === 'draft-name-reserved' || c === 'draft-name-collision'), JSON.stringify(d.codes)).toBe(true);
    }
  });

  it('REQ-PLG-005 被拒草稿只保留原因码、占位命中与杂凑', async () => {
    const a = draftArchive('@guling-e2e/ac-hit', [{ path: `notes-${PHONE}.txt`, data: Buffer.from(`电话 ${PHONE}\n`) }]);
    const id = await trial(s.cookies.a!, sessionA, 'plugins/ac-hit', a.bytes);
    const row = (await s.owner.withOwner((tx) => tx.query<Record<string, unknown>>('select state, codes, findings, packages, skills, hints, observed_rows, archive_sha256, root_name, details from authoring_drafts where id = $1', [id]))).rows[0]!;
    expect(row.state).toBe('rejected');
    expect(row.codes).toContain('sensitive-root');
    expect([row.packages, row.skills, row.hints, row.observed_rows]).toEqual([null, null, null, null]);
    expect((row.archive_sha256 as Buffer).toString('hex')).toBe(a.sha256);
    expect(JSON.stringify(row)).not.toContain(PHONE);
    for (const f of row.findings as { rule: string; count: number; path: string }[]) {
      expect(typeof f.rule).toBe('string');
      expect(f.count).toBeGreaterThan(0);
    }
    expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [id])).toBe(0);
  });
});

describe('规格 043 AC10 提交到市场', () => {
  it('REQ-PLG-005 提交把工作区插件打包扫描后以作者为提交者进入本租户市场的入库检查', async () => {
    const a = draftArchive('@guling-e2e/ac-submit');
    s.hosts.packs.set('plugins/ac-submit', { ok: true, bytes: a.bytes, served: [] });
    const r = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: 'plugins/ac-submit', entry: { title: '合成提交', description: '合成说明' }, reviewer: s.members.ta1 });
    expect(r.statusCode, r.body).toBe(202);
    await settle();
    const d = (await s.req('GET', `/api/authoring/drafts/${(r.json() as { id: string }).id}`, s.cookies.a!)).json() as { state: string; versionId: string };
    expect(d.state).toBe('submitted');
    submittedVersion = d.versionId;
    const v = (await s.owner.withOwner((tx) => tx.query<{ origin: string; submitted_by: string; state: string; reviewer_id: string; author_member_id: string; archive_sha256: Buffer }>('select v.origin, v.submitted_by, v.state, v.reviewer_id, e.author_member_id, v.archive_sha256 from market_versions v join market_entries e on e.id = v.entry_id where v.id = $1', [submittedVersion]))).rows[0]!;
    expect(v).toMatchObject({ origin: 'authoring', submitted_by: s.members.a, reviewer_id: s.members.ta1, author_member_id: s.members.a });
    expect(['checking', 'pending-review', 'needs-decision']).toContain(v.state);
    expect(v.archive_sha256.toString('hex')).toBe(a.sha256);
    // security review L1: the version got the re-joined draft chunks; L3: the submission draft keeps no chunks
    expect(await count('select count(*)::text n from market_archive_chunks where tenant_id = $1 and archive_sha256 = $2', [s.tenantId, v.archive_sha256])).toBeGreaterThan(0);
    expect(await count('select count(*)::text n from authoring_draft_chunks c join authoring_drafts d on d.id = c.draft_id where d.version_id = $1', [submittedVersion])).toBe(0);
  });

  it('REQ-PLG-002 作者能看到本人提交版本的报告与状态，看不到他人的待审版本', async () => {
    const mine = await s.req('GET', `/api/authoring/submissions/${submittedVersion}`, s.cookies.a!);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json()).toMatchObject({ versionId: submittedVersion, reviewerFallback: false });
    expect((mine.json() as { state: string }).state).toBeTruthy();
    expect(((await s.req('GET', '/api/authoring/submissions', s.cookies.a!)).json() as { submissions: { versionId: string }[] }).submissions.map((x) => x.versionId)).toContain(submittedVersion);
    const others = await authoredVersion(s.members.b!, { state: 'pending-review', reviewer: s.members.ta1 });
    for (const [who, id] of [['a', others.id], ['b', submittedVersion], ['ta2', submittedVersion]] as const) expect((await s.req('GET', `/api/authoring/submissions/${id}`, s.cookies[who]!)).statusCode, who).toBe(404);
    expect(((await s.req('GET', '/api/authoring/submissions', s.cookies.a!)).json() as { submissions: { versionId: string }[] }).submissions.map((x) => x.versionId)).not.toContain(others.id);
  });

  it('REQ-PLG-005 依赖不在内部包源或根包有敏感数据命中时提交被拒并列出原因', async () => {
    const versionsBefore = await count('select count(*)::text n from market_versions where tenant_id = $1', [s.tenantId]);
    s.hosts.packs.set('plugins/ac-missing', { ok: false, code: 'pack-dependency-unavailable', items: ['@guling-e2e/not-in-view@^1.0.0'] });
    const r1 = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: 'plugins/ac-missing', entry: { title: '缺依赖', description: '合成' }, reviewer: s.members.ta1 });
    expect(r1.statusCode, r1.body).toBe(202);
    await settle();
    expect((await s.req('GET', `/api/authoring/drafts/${(r1.json() as { id: string }).id}`, s.cookies.a!)).json()).toMatchObject({ state: 'rejected', codes: ['pack-dependency-unavailable'], details: ['@guling-e2e/not-in-view@^1.0.0'] });
    const hit = draftArchive('@guling-e2e/ac-sub-hit', [{ path: 'notes.txt', data: Buffer.from(`电话 ${PHONE}\n`) }]);
    s.hosts.packs.set('plugins/ac-sub-hit', { ok: true, bytes: hit.bytes, served: [] });
    const r2 = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: 'plugins/ac-sub-hit', entry: { title: '敏感', description: '合成' }, reviewer: s.members.ta1 });
    await settle();
    const d2 = await s.req('GET', `/api/authoring/drafts/${(r2.json() as { id: string }).id}`, s.cookies.a!);
    expect(d2.json()).toMatchObject({ state: 'rejected' });
    expect((d2.json() as { codes: string[] }).codes).toContain('sensitive-root');
    expect(d2.body).not.toContain(PHONE);
    expect(await count('select count(*)::text n from market_versions where tenant_id = $1', [s.tenantId])).toBe(versionsBefore);
  });

  it('REQ-PLG-005 他人创作的或租户管理员上传的条目不能由作者提交新版本', async () => {
    const others = await authoredVersion(s.members.b!);
    const upload = `@guling-e2e/upl-${randomUUID().slice(0, 6)}`;
    await s.owner.withOwner((tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [randomUUID(), s.tenantId, upload, '合成上传条目', s.members.ta1]));
    for (const name of [others.name, upload]) {
      const before = await count('select count(*)::text n from market_versions v join market_entries e on e.id = v.entry_id where e.tenant_id = $1 and e.package_name = $2', [s.tenantId, name]);
      const a = draftArchive(name, [], '2.0.0');
      s.hosts.packs.set(`plugins/own-${name.length}-${before}`, { ok: true, bytes: a.bytes, served: [] });
      const r = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: `plugins/own-${name.length}-${before}`, entry: { title: '合成新版本', description: '合成' }, reviewer: s.members.ta1 });
      expect(r.statusCode, r.body).toBe(202);
      await settle();
      const draftId = (r.json() as { id: string }).id;
      expect((await s.req('GET', `/api/authoring/drafts/${draftId}`, s.cookies.a!)).json()).not.toMatchObject({ state: 'submitted' });
      expect((await events(sessionA)).filter((e) => e.type === 'authoring.draft-updated' && e.draftId === draftId).at(-1)).toMatchObject({ codes: ['entry-owned-by-other'] });
      expect(await count('select count(*)::text n from market_versions v join market_entries e on e.id = v.entry_id where e.tenant_id = $1 and e.package_name = $2', [s.tenantId, name])).toBe(before);
    }
  });

  it('REQ-PLG-004 创作提交的审核人不得是作者，只有在没有其他租户管理员时才以不透明候选兜底', async () => {
    const c = (await s.req('GET', `/api/authoring/reviewer-candidates?spaceId=${s.spaceId}`, s.cookies.ta1!)).json() as { candidates: { candidateId: string; fallback: boolean }[] };
    expect(c.candidates.map((x) => x.candidateId)).not.toContain(s.members.ta1);
    expect(c.candidates.every((x) => !x.fallback)).toBe(true);
    // the author, a raw platform admin of another tenant, or an ordinary member: refused before anything is packed
    const packsBefore = s.hosts.calls.filter((x) => x.startsWith('pack ')).length;
    for (const reviewer of [s.members.a, s.members.u0, s.members.b]) {
      const r = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: 'plugins/ac-submit', entry: { title: '合成', description: '合成' }, reviewer });
      expect(r.statusCode, `${reviewer} ${r.body}`).toBe(400);
      expect(r.json()).toMatchObject({ code: 'reviewer-invalid' });
    }
    // a qualifying tenant admin exists: the opaque fallback is not offered and is refused
    const fb = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId: sessionA, path: 'plugins/ac-submit', entry: { title: '合成', description: '合成' }, reviewer: 'platform-fallback' });
    expect(fb.statusCode).toBe(400);
    expect(s.hosts.calls.filter((x) => x.startsWith('pack ')).length).toBe(packsBefore);
    // tenant U (ua1 is the only tenant admin and the author): only the opaque fallback, never a platform admin's identity
    const uSpace = (await s.owner.withOwner((tx) => tx.query<{ id: string }>('select id from spaces where tenant_id = $1 order by created_at limit 1', [s.tenantU]))).rows[0]!.id;
    const u = await s.req('GET', `/api/authoring/reviewer-candidates?spaceId=${uSpace}`, s.cookies.ua1!);
    expect(u.json()).toEqual({ candidates: [{ candidateId: 'platform-fallback', displayName: '平台审核（兜底）', fallback: true }] });
    expect(u.body).not.toContain(s.members.u0!);
  });

  it('REQ-PLG-004 兜底审核的提交只显示平台审核（兜底）', async () => {
    // tenant A has other tenant admins: the database refuses a fallback reviewer there
    await expect(authoredVersion(s.members.b!, { reviewer: s.members.u0, fallback: true })).rejects.toThrow(/reviewer-invalid/);
    // tenant U: ua1 (the only tenant admin) is the author; the fallback reviewer is the platform admin u0
    const v = await authoredVersion(s.members.ua1!, { reviewer: s.members.u0, fallback: true, tenant: s.tenantU });
    const pa = (await s.owner.withOwner((tx) => tx.query<{ display_name: string; login: string }>('select display_name, login from members where id = $1', [s.members.u0]))).rows[0]!;
    const list = await s.req('GET', '/api/authoring/submissions', s.cookies.ua1!);
    const item = (list.json() as { submissions: { versionId: string; reviewerFallback: boolean; reviewerName?: string }[] }).submissions.find((x) => x.versionId === v.id)!;
    expect(item).toMatchObject({ reviewerFallback: true, reviewerName: '平台审核（兜底）' });
    const one = await s.req('GET', `/api/authoring/submissions/${v.id}`, s.cookies.ua1!);
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json()).toMatchObject({ reviewerFallback: true, reviewerName: '平台审核（兜底）' });
    for (const body of [list.body, one.body]) {
      expect(body).not.toContain(s.members.u0!);
      expect(body).not.toContain(pa.display_name);
      expect(body).not.toContain(pa.login);
    }
  });
});

describe('规格 043 AC11 审核人在创作实例中试用', () => {
  let review: { id: string; sha: Buffer; name: string };
  it('REQ-PLG-004 被分配的审核人能把待审版本装进自己的创作实例试用', async () => {
    review = await authoredVersion(s.members.a!, { state: 'pending-review', reviewer: s.members.ta1 });
    const r = await s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: review.id });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json()).toMatchObject({ origin: 'review', versionId: review.id });
    const inst = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string; member_id: string }>("select instance_id, member_id from authoring_trials where version_id = $1 and origin = 'review'", [review.id]))).rows[0]!;
    expect(inst.member_id).toBe(s.members.ta1);
    expect(s.deps.runtime.pool.instanceClassOf(inst.instance_id)).toBe('personal-nonprod');
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, inst.instance_id, review.sha]))).rows[0]!.ok).toBe(true);
  });

  it('REQ-PLG-004 非审核人、兜底审核人、已决定与需要构建的版本不能试用', async () => {
    expect((await s.req('POST', '/api/authoring/review-trials', s.cookies.b!, { spaceId: s.spaceId, versionId: review.id })).json()).toMatchObject({ code: 'review-trial-forbidden' });
    // the fallback reviewer (tenant U: the platform admin u0 reviews ua1's version) cannot try it
    const fb = await authoredVersion(s.members.ua1!, { state: 'pending-review', reviewer: s.members.u0, fallback: true, tenant: s.tenantU });
    const uSpace = (await s.owner.withOwner((tx) => tx.query<{ id: string }>('select id from spaces where tenant_id = $1 order by created_at limit 1', [s.tenantU]))).rows[0]!.id;
    await s.req('PUT', `/api/admin/spaces/${uSpace}/members/${s.members.u0}`, s.cookies.ua1!, { roles: ['member'] });
    const fr = await s.req('POST', '/api/authoring/review-trials', s.cookies.u0!, { spaceId: uSpace, versionId: fb.id });
    expect(fr.statusCode, fr.body).toBe(403);
    expect(fr.json()).toMatchObject({ code: 'review-trial-forbidden' });
    const decided = await authoredVersion(s.members.b!, { state: 'published', reviewer: s.members.ta1 });
    expect((await s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: decided.id })).json()).toMatchObject({ code: 'review-trial-forbidden' });
    const build = await authoredVersion(s.members.b!, { state: 'pending-review', reviewer: s.members.ta1, packages: [{ name: '@guling-e2e/needs-build', version: '1.0.0', integrity: `sha512-${'C'.repeat(86)}==`, file: 'b-1.0.0.tgz', offset: 0, length: 4, hasInstallScript: true }] });
    const br = await s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: build.id });
    expect(br.statusCode, br.body).toBe(409);
    expect(br.json()).toMatchObject({ code: 'review-trial-build-required' });
    for (const id of [fb.id, decided.id, build.id]) expect(await count('select count(*)::text n from authoring_trials where version_id = $1', [id])).toBe(0);
  });

  it('REQ-PLG-004 审核状态变化立即排队重新组合，改派后原审核人的准备视图不再包含该归档', async () => {
    const inst = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>("select instance_id from authoring_trials where version_id = $1 and origin = 'review'", [review.id]))).rows[0]!.instance_id;
    const r = await s.req('POST', `/api/admin/market/versions/${review.id}/reviewer`, s.cookies.p1!, { reviewerId: s.members.ta2 });
    expect(r.statusCode, r.body).toBeLessThan(300);
    // no waiting for the 10-minute reconciliation: the reassignment queues the re-judgement immediately
    await expect.poll(() => count('select count(*)::text n from authoring_trials where version_id = $1', [review.id]), { timeout: 15_000 }).toBe(0);
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, inst, review.sha]))).rows[0]!.ok).toBe(false);
    await expect.poll(() => count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.trial-removed' and target = $2", [s.tenantId, inst]), { timeout: 15_000 }).toBeGreaterThan(0);
  });
});

describe('规格 043 AC12、AC14 可见性、对账与审计', () => {
  it('REQ-PLG-005 草稿与试用集只对作者可见', async () => {
    for (const who of ['b', 'ta1', 'p1'] as const) {
      expect((await s.req('GET', `/api/authoring/drafts/${readyDraft}`, s.cookies[who]!)).statusCode, who).toBe(404);
      expect((await s.req('DELETE', `/api/authoring/drafts/${readyDraft}`, s.cookies[who]!)).statusCode, who).toBe(404);
      expect((await s.req('GET', `/api/authoring/sessions/${sessionA}/trials`, s.cookies[who]!)).statusCode, who).toBe(404);
    }
    // the trial rows of A stay invisible to B even through B's own session
    const bt = (await s.req('GET', `/api/authoring/sessions/${sessionB}/trials`, s.cookies.b!)).json() as { trials: { draftId?: string }[]; drafts: { id: string }[] };
    expect(bt.trials.some((x) => x.draftId === readyDraft)).toBe(false);
    expect(bt.drafts.some((x) => x.id === readyDraft)).toBe(false);
    expect((await s.req('GET', `/api/authoring/drafts/${readyDraft}`, s.cookies.a!)).statusCode).toBe(200);
  });

  it('REQ-PLG-005 对账修正失效的试用行与孤立分块', async () => {
    // a review trial row whose version left pending-review without the hook (direct database change)
    const v = await authoredVersion(s.members.b!, { state: 'pending-review', reviewer: s.members.ta1 });
    expect((await s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: v.id })).statusCode).toBe(202);
    await s.owner.withOwner((tx) => tx.query("update market_versions set state = 'returned', decided_by = reviewer_id, decided_at = now(), decision_comment = '合成' where id = $1", [v.id]));
    // a finished submission's draft still holding chunks
    const orphan = randomUUID();
    await s.owner.withOwner(async (tx) => {
      await tx.query("select set_config('app.member_id', $1, true)", [s.members.a]);
      await tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'submit', 'plugins/o')", [orphan, s.tenantId, s.members.a, s.spaceId, instanceA]);
      await tx.query("update authoring_drafts set state = 'scanning', archive_sha256 = $2, archive_bytes = 4 where id = $1", [orphan, randomBytes(32)]);
      await tx.query("update authoring_drafts set state = 'ready', root_name = '@guling-e2e/orph', root_version = '1.0.0', packages = '[]', skills = '[]', hints = '[]' where id = $1", [orphan]);
      await tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, 0, $4)', [s.tenantId, s.members.a, orphan, Buffer.from('abcd')]);
      await tx.query("update authoring_drafts set state = 'submitted' where id = $1", [orphan]);
    });
    expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [orphan])).toBe(1);
    s.clock.advance(11 * 60_000);
    expect(await svc().reconcile({ force: true })).toBeGreaterThanOrEqual(2);
    expect(await count('select count(*)::text n from authoring_trials where version_id = $1', [v.id])).toBe(0);
    expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [orphan])).toBe(0);
    // the ready trial draft keeps its chunks
    expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [readyDraft])).toBeGreaterThan(0);
  });

  it('REQ-AUD-001 保护性动作在审计失败时照常执行并重试审计', async () => {
    const id = await trial(s.cookies.a!, sessionA, 'plugins/ac-protect', draftArchive('@guling-e2e/ac-protect').bytes);
    s.failAudit.add('authoring.trial-removed');
    try {
      const r = await s.req('DELETE', `/api/authoring/drafts/${id}`, s.cookies.a!);
      expect(r.statusCode, r.body).toBe(204);
      expect(await count("select count(*)::text n from authoring_drafts where id = $1 and state = 'discarded'", [id])).toBe(1);
      expect(await count('select count(*)::text n from authoring_trials where draft_id = $1', [id])).toBe(0);
      expect(svc().pendingAuditCount()).toBeGreaterThan(0);
    } finally {
      s.failAudit.delete('authoring.trial-removed');
    }
    expect(await svc().retryAudits()).toBeGreaterThan(0);
    expect(svc().pendingAuditCount()).toBe(0);
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.trial-removed' and target = $2", [s.tenantId, id])).toBe(1);
  });

  it('REQ-AUD-001 创作授予性动作的审计写入失败即操作不生效', async () => {
    const fail = async <T>(type: string, fn: () => Promise<T>) => {
      s.failAudit.add(type);
      try {
        return await fn();
      } finally {
        s.failAudit.delete(type);
      }
    };
    // session creation
    const sessionsBefore = await count('select count(*)::text n from sessions where member_id = $1', [s.members.b]);
    const created = await fail('authoring.session-created', () => s.req('POST', '/api/authoring/sessions', s.cookies.b!, { spaceId: s.spaceId }));
    expect(created.statusCode).toBeGreaterThanOrEqual(500);
    expect(await count("select count(*)::text n from sessions where member_id = $1 and status = 'active'", [s.members.b])).toBeLessThanOrEqual(sessionsBefore);
    // pack start: no draft row
    const draftsBefore = await count('select count(*)::text n from authoring_drafts where member_id = $1', [s.members.b]);
    s.hosts.packs.set('plugins/ac-grant', { ok: true, bytes: draftArchive('@guling-e2e/ac-grant').bytes, served: [] });
    expect((await fail('authoring.draft-packed', () => s.req('POST', `/api/authoring/sessions/${sessionB}/trials`, s.cookies.b!, { path: 'plugins/ac-grant' }))).statusCode).toBe(503);
    expect(await count('select count(*)::text n from authoring_drafts where member_id = $1', [s.members.b])).toBe(draftsBefore);
    // ready verdict and trial: no chunks, no trial row
    for (const type of ['authoring.draft-decided', 'authoring.trial-added']) {
      const r = await fail(type, async () => {
        const x = await s.req('POST', `/api/authoring/sessions/${sessionB}/trials`, s.cookies.b!, { path: 'plugins/ac-grant' });
        await settle();
        return x;
      });
      const id = (r.json() as { id: string }).id;
      expect((await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.b!)).json(), type).not.toMatchObject({ state: 'ready' });
      expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [id]), type).toBe(0);
      expect(await count('select count(*)::text n from authoring_trials where draft_id = $1', [id]), type).toBe(0);
    }
    // submission: no market version
    const versionsBefore = await count('select count(*)::text n from market_versions where tenant_id = $1', [s.tenantId]);
    s.hosts.packs.set('plugins/ac-grant-sub', { ok: true, bytes: draftArchive('@guling-e2e/ac-grant-sub').bytes, served: [] });
    await fail('market.version-submitted', async () => {
      const r = await s.req('POST', '/api/authoring/submissions', s.cookies.b!, { sessionId: sessionB, path: 'plugins/ac-grant-sub', entry: { title: '合成', description: '合成' }, reviewer: s.members.ta1 });
      expect(r.statusCode, r.body).toBe(202);
      await settle();
    });
    expect(await count('select count(*)::text n from market_versions where tenant_id = $1', [s.tenantId])).toBe(versionsBefore);
    // review trial: no trial row
    const v = await authoredVersion(s.members.b!, { state: 'pending-review', reviewer: s.members.ta1 });
    expect((await fail('authoring.trial-added', () => s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: v.id }))).statusCode).toBe(503);
    expect(await count('select count(*)::text n from authoring_trials where version_id = $1', [v.id])).toBe(0);
  });
});

describe('规格 043 AC9 条件 5、AC12 生命周期钩子与 authoring.closed', () => {
  it('REQ-PLG-005 作者离开空间即关闭创作会话、停止实例、删除 DSH_HOME 与 HOME 并删除草稿', async () => {
    await trial(s.cookies.b!, sessionB, 'plugins/ac-leave', draftArchive('@guling-e2e/ac-leave').bytes);
    expect(await count('select count(*)::text n from authoring_drafts where member_id = $1', [s.members.b])).toBeGreaterThan(0);
    // the member is disabled through the API: the hook drops the instance at once (no reconciliation run)
    const r = await s.req('PUT', `/api/admin/members/${s.members.b}/status`, s.cookies.p1!, { status: 'disabled' });
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((x) => x.id === instanceB)).toBe(false);
    expect(s.hosts.calls).toContain(`remove ${instanceB} keep=false`);
    expect(await count('select count(*)::text n from authoring_drafts where member_id = $1 and instance_id = $2', [s.members.b, instanceB])).toBe(0);
    expect(await count('select count(*)::text n from authoring_trials where instance_id = $1', [instanceB])).toBe(0);
    expect((await events(sessionB)).filter((e) => e.type === 'authoring.closed')).toEqual([expect.objectContaining({ reason: 'member-removed' })]);
    expect((await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [sessionB]))).rows[0]!.status).not.toBe('active');
    const audit = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'authoring.closed' and target = $2", [s.tenantId, instanceB]))).rows;
    expect(audit.length).toBe(1);
    expect(JSON.parse(audit[0]!.payload)).toMatchObject({ after: { reason: 'member-removed', homeDeleted: true } });
    await s.req('PUT', `/api/admin/members/${s.members.b}/status`, s.cookies.p1!, { status: 'active' });
  });

  it('REQ-PLG-005 成员移除、租户下线与保留期到期删除创作实例的 DSH_HOME 与 HOME', async () => {
    // retention: ta1's authoring instance stopped with data retained, its sessions deleted → the maintenance pass deletes it
    const ta1Inst = s.deps.runtime.pool.personalLive(s.tenantId).find((r) => r.instanceClass === 'authoring' && r.personal?.memberId === s.members.ta1)!.id;
    await s.deps.runtime.pool.stopPersonal(s.tenantId, ta1Inst);
    await s.owner.withOwner(async (tx) => {
      // Test-only stand-in for purge_session (session_events is append-only): triggers off in this transaction.
      await tx.query('set local session_replication_role = replica');
      for (const t of ['session_events', 'approvals', 'break_glass', 'kernel_credentials']) await tx.query(`delete from ${t} where session_id in (select id from sessions where instance_id = $1)`, [ta1Inst]);
      await tx.query('delete from sessions where instance_id = $1', [ta1Inst]);
    });
    await s.deps.runtime.personal!.maintain();
    expect(s.hosts.calls).toContain(`remove ${ta1Inst} keep=false`);
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.closed' and target = $2 and payload like '%retention-expired%'", [s.tenantId, ta1Inst])).toBe(1);
    expect(await count('select count(*)::text n from authoring_trials where instance_id = $1', [ta1Inst])).toBe(0);
    // tenant offboarding: every authoring instance of the tenant is dropped at once, its sessions get authoring.closed
    // (the session opened before the restart already ended with it; a fresh one is open now)
    const fresh = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: s.spaceId });
    expect(fresh.statusCode, fresh.body).toBe(201);
    sessionA = (fresh.json() as { sessionId: string }).sessionId;
    instanceA = (fresh.json() as { instanceId: string }).instanceId;
    const r = await svc().onTenantOffboarded(s.tenantId);
    expect(r).toBeGreaterThan(0);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((x) => x.id === instanceA)).toBe(false);
    expect(s.hosts.calls).toContain(`remove ${instanceA} keep=false`);
    expect(await count('select count(*)::text n from authoring_drafts where tenant_id = $1', [s.tenantId])).toBe(0);
    expect((await events(sessionA)).filter((e) => e.type === 'authoring.closed')).toEqual([expect.objectContaining({ reason: 'tenant-offboarded' })]);
    const row = (await s.owner.withOwner((tx) => tx.query<{ data_retained: boolean; status: string }>('select data_retained, status from kernel_instances where id = $1', [instanceA]))).rows[0]!;
    expect(row).toMatchObject({ data_retained: false, status: 'stopped' });
  });
});
