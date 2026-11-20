// Spec 043 server (T009): authoring sessions on the non-production personal host, the caller-only visibility of every
// authoring interface (other members and administrators: 404), trial packing → real intake script → decision, a draft
// with a sensitive hit never producing chunk rows nor echoing the hit, submission as an authored market version, the
// opaque reviewer candidates, and grant audits failing closed. Stand-in hosts, the real intake script (market stack),
// the compose PostgreSQL. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveBytes, packFiles } from '@guling/core/archive-build';
import { marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
const PHONE = '13800138000';

function draftArchive(name: string, extra: { path: string; data: Buffer }[] = []) {
  const manifest = { name, version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } };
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

beforeAll(async () => {
  // One open submission and one reset per member per hour, so the caps are reachable in a test.
  s = await marketStack('authoring', { authoring: true, authoringLimits: { openSubmissionsMax: 1, resetsPerHour: 1 } });
}, 240_000);
afterAll(async () => {
  await s?.close();
});

describe('规格 043 server：创作会话与可见性', () => {
  let sessionId: string;
  let submitted: string;
  it('REQ-PLG-005 创作会话运行在非生产个人宿主的创作实例上，其他成员与管理员一律 404', async () => {
    const r = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: s.spaceId });
    expect(r.statusCode, r.body).toBe(201);
    const body = r.json() as { sessionId: string; kind: string; instanceClass: string; instanceId: string; label: string };
    expect(body).toMatchObject({ kind: 'authoring', instanceClass: 'authoring', label: '创作（仅你可见）' });
    sessionId = body.sessionId;
    expect(s.deps.runtime.pool.instanceClassOf(body.instanceId)).toBe('personal-nonprod');
    const live = s.deps.runtime.pool.personalLive(s.tenantId).find((x) => x.id === body.instanceId)!;
    expect(live.host.startsWith('pn-')).toBe(true);
    // the session list carries the kind
    const list = (await s.req('GET', '/api/sessions', s.cookies.a!)).json() as { id: string; kind?: string }[] | { items: { id: string; kind?: string }[] };
    const items = Array.isArray(list) ? list : list.items;
    expect(items.find((x) => x.id === sessionId)?.kind).toBe('authoring');
    for (const who of ['b', 'p1', 'ta1'] as const) {
      expect((await s.req('GET', `/api/authoring/sessions/${sessionId}/trials`, s.cookies[who]!)).statusCode).toBe(404);
      expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies[who]!, { path: 'draft' })).statusCode).toBe(404);
      expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies[who]!, { confirm: true })).statusCode).toBe(404);
    }
    // the standard create-session interface does not take authoring parameters
    expect((await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'research', kind: 'authoring' })).statusCode).toBe(400);
  });

  it('REQ-PLG-005 试用：打包 → 入库脚本扫描 → 判定通过，字节写入分块，试用集出现该项', async () => {
    const a = draftArchive('@guling-e2e/solo-ok');
    s.hosts.packs.set('draft-ok', { ok: true, bytes: a.bytes, served: [] });
    const r = await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!, { path: 'draft-ok' });
    expect(r.statusCode, r.body).toBe(202);
    const id = (r.json() as { id: string }).id;
    await settle();
    const d = (await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!)).json() as { state: string; codes: string[]; sha256: string; rootName: string };
    expect(d, JSON.stringify(d)).toMatchObject({ state: 'ready', rootName: '@guling-e2e/solo-ok', sha256: a.sha256 });
    const chunks = (await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [id]))).rows[0]!.n;
    expect(Number(chunks)).toBeGreaterThan(0);
    const trials = (await s.req('GET', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!)).json() as { trials: { draftId?: string; origin: string }[] };
    expect(trials.trials.some((t) => t.draftId === id && t.origin === 'draft')).toBe(true);
    // the draft is invisible to everyone else
    expect((await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.b!)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.p1!)).statusCode).toBe(404);
  });

  it('NFR-SEC-010 有敏感数据命中的草稿从不产生分块行，接口不回显命中文本', async () => {
    const a = draftArchive('@guling-e2e/solo-hit', [{ path: 'notes.txt', data: Buffer.from(`联系电话 ${PHONE}\n`) }]);
    s.hosts.packs.set('draft-hit', { ok: true, bytes: a.bytes, served: [] });
    const r = await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!, { path: 'draft-hit' });
    expect(r.statusCode, r.body).toBe(202);
    const id = (r.json() as { id: string }).id;
    await settle();
    const res = await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!);
    const d = res.json() as { state: string; codes: string[]; skills?: unknown; rootName?: string };
    expect(d.state).toBe('rejected');
    expect(d.codes).toContain('sensitive-root');
    expect(d.skills).toBeUndefined();
    expect(res.body).not.toContain(PHONE);
    const chunks = (await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [id]))).rows[0]!.n;
    expect(chunks).toBe('0');
    const row = (await s.owner.withOwner((tx) => tx.query('select * from authoring_drafts where id = $1', [id]))).rows[0]!;
    expect(JSON.stringify(row)).not.toContain(PHONE);
  });

  it('REQ-PLG-005 打包失败的原因码原样返回，不留字节', async () => {
    s.hosts.packs.set('draft-out', { ok: false, code: 'pack-outside-workspace', items: [] });
    const r = await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!, { path: 'draft-out' });
    const id = (r.json() as { id: string }).id;
    await settle();
    expect((await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!)).json()).toMatchObject({ state: 'rejected', codes: ['pack-outside-workspace'] });
    expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!, { path: '../escape' })).statusCode).toBe(400);
  });

  it('REQ-PLG-004 提交到市场：审核人候选不透明，本人的提交以作者身份进入租户市场', async () => {
    const c = (await s.req('GET', `/api/authoring/reviewer-candidates?spaceId=${s.spaceId}`, s.cookies.a!)).json() as { candidates: { candidateId: string; fallback: boolean }[] };
    expect(c.candidates.length).toBeGreaterThan(0);
    const reviewer = c.candidates.find((x) => !x.fallback)?.candidateId ?? 'platform-fallback';
    const a = draftArchive('@guling-e2e/solo-submit');
    s.hosts.packs.set('draft-submit', { ok: true, bytes: a.bytes, served: [] });
    const r = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId, path: 'draft-submit', entry: { title: '合成插件', description: '合成描述' }, reviewer });
    expect(r.statusCode, r.body).toBe(202);
    const id = (r.json() as { id: string }).id;
    await settle();
    const d = (await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!)).json() as { state: string; versionId?: string };
    expect(d, JSON.stringify(d)).toMatchObject({ state: 'submitted' });
    submitted = d.versionId!;
    const list = (await s.req('GET', '/api/authoring/submissions', s.cookies.a!)).json() as { submissions: { versionId: string }[] };
    expect(list.submissions.some((x) => x.versionId === d.versionId)).toBe(true);
    expect((await s.req('GET', `/api/authoring/submissions/${d.versionId}`, s.cookies.a!)).statusCode).toBe(200);
    expect((await s.req('GET', `/api/authoring/submissions/${d.versionId}`, s.cookies.b!)).statusCode).toBe(404);
    // entry text with a sensitive hit is refused before anything is packed
    expect((await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId, path: 'draft-submit', entry: { title: `合成 ${PHONE}`, description: 'x' }, reviewer })).statusCode).toBe(400);
  });

  it('REQ-AUD-001 打包开始的授予性审计写入失败即 503 且不生效', async () => {
    s.failAudit.add('authoring.draft-packed');
    try {
      const before = (await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_drafts where tenant_id = $1', [s.tenantId]))).rows[0]!.n;
      expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.a!, { path: 'draft-ok' })).statusCode).toBe(503);
      const after = (await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_drafts where tenant_id = $1', [s.tenantId]))).rows[0]!.n;
      expect(after).toBe(before);
    } finally {
      s.failAudit.delete('authoring.draft-packed');
    }
  });

  it('REQ-PLG-005 server 重启时进行中的草稿由对账标为 pack-interrupted', async () => {
    const id = crypto.randomUUID();
    const inst = s.deps.runtime.pool.personalLive(s.tenantId).find((r) => r.instanceClass === 'authoring')!.id;
    await s.owner.withOwner((tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'draft-x')", [id, s.tenantId, s.members.a, s.spaceId, inst]));
    expect(await s.deps.authoring!.service.reconcile({ startup: true })).toBeGreaterThan(0);
    expect((await s.req('GET', `/api/authoring/drafts/${id}`, s.cookies.a!)).json()).toMatchObject({ state: 'rejected', codes: ['pack-interrupted'] });
  });

  it('REQ-PLG-004 只有被分配的审核人能在创作实例中试用待审版本', async () => {
    // the version is still being checked (and b is not its reviewer): refused
    expect((await s.req('POST', '/api/authoring/review-trials', s.cookies.b!, { spaceId: s.spaceId, versionId: submitted })).json()).toMatchObject({ code: 'review-trial-forbidden' });
    expect((await s.req('POST', '/api/authoring/review-trials', s.cookies.a!, { spaceId: s.spaceId, versionId: submitted })).json()).toMatchObject({ code: 'review-trial-forbidden' });
    expect((await s.req('DELETE', `/api/authoring/review-trials/${crypto.randomUUID()}`, s.cookies.b!)).statusCode).toBe(404);
  });

  it('REQ-PLG-005 每成员未决的创作提交有上限（429 submission-quota，打包之前）', async () => {
    const before = s.hosts.calls.filter((c) => c.startsWith('pack ')).length;
    const r = await s.req('POST', '/api/authoring/submissions', s.cookies.a!, { sessionId, path: 'draft-submit', entry: { title: '合成插件二', description: '合成描述' }, reviewer: s.members.ta1 });
    expect(r.statusCode, r.body).toBe(429);
    expect(r.json()).toMatchObject({ code: 'submission-quota' });
    expect(s.hosts.calls.filter((c) => c.startsWith('pack ')).length).toBe(before);
  });

  it('NFR-SEC-008 作者离开空间后对账停止其创作实例并删除实例数据与草稿', async () => {
    const inst = s.deps.runtime.pool.personalLive(s.tenantId).find((r) => r.instanceClass === 'authoring' && r.personal?.memberId === s.members.a)!.id;
    await s.owner.withOwner((tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [s.spaceId, s.members.a]));
    expect(await s.deps.authoring!.service.reconcile({ force: true })).toBeGreaterThan(0);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((r) => r.id === inst)).toBe(false);
    expect(s.hosts.calls).toContain(`remove ${inst} keep=false`);
    const left = (await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_drafts where member_id = $1 and space_id = $2', [s.members.a, s.spaceId]))).rows[0]!.n;
    expect(left).toBe('0');
    const row = (await s.owner.withOwner((tx) => tx.query<{ data_retained: boolean; status: string }>('select data_retained, status from kernel_instances where id = $1', [inst]))).rows[0]!;
    expect(row).toMatchObject({ data_retained: false, status: 'stopped' });
  });
});

const count = async (sql: string, args: unknown[]) => Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>(sql, args))).rows[0]!.n);

describe('规格 043 server：重置、保留期与租户下线（AC9 条件 5、6）', () => {
  let sessionId: string;
  let instanceId: string;
  let draftId: string;

  it('REQ-PLG-005 重置只对本人创作会话，进行中 409，按成员限速', async () => {
    const r = await s.req('POST', '/api/authoring/sessions', s.cookies.b!, { spaceId: s.spaceId });
    expect(r.statusCode, r.body).toBe(201);
    ({ sessionId, instanceId } = r.json() as { sessionId: string; instanceId: string });
    const a = draftArchive('@guling-e2e/reset-kept');
    s.hosts.packs.set('draft-b', { ok: true, bytes: a.bytes, served: [] });
    const t = await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.b!, { path: 'draft-b' });
    expect(t.statusCode, t.body).toBe(202);
    draftId = (t.json() as { id: string }).id;
    await settle();
    expect((await s.req('GET', `/api/authoring/drafts/${draftId}`, s.cookies.b!)).json()).toMatchObject({ state: 'ready' });
    // not the session's owner: 404 (an administrator included); no confirmation: refused
    for (const who of ['ta1', 'p1'] as const) expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies[who]!, { confirm: true })).statusCode).toBe(404);
    expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies.b!, {})).statusCode).toBe(400);
    // a pack in progress: 409 state-conflict
    const busy = crypto.randomUUID();
    await s.owner.withOwner((tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'draft-busy')", [busy, s.tenantId, s.members.b, s.spaceId, instanceId]));
    const conflict = await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies.b!, { confirm: true });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json()).toMatchObject({ code: 'state-conflict' });
    await s.owner.withOwner((tx) => tx.query('delete from authoring_drafts where id = $1', [busy]));
  });

  it('REQ-PLG-005 重置创作实例删除 DSH_HOME 与 HOME 并隔离工作区配置，保留试用集', async () => {
    const ok = await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies.b!, { confirm: true });
    expect(ok.statusCode, ok.body).toBe(202);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((r) => r.id === instanceId)).toBe(false);
    // the trial set is kept
    expect(await count('select count(*)::text n from authoring_trials where draft_id = $1', [draftId])).toBe(1);
    // one reset per hour in this stack: the second is 429
    const again = await s.req('POST', `/api/authoring/sessions/${sessionId}/reset`, s.cookies.b!, { confirm: true });
    expect(again.statusCode, again.body).toBe(429);
    expect(again.json()).toMatchObject({ code: 'rate-limited' });
    // the next start rebuilds the kernel home and HOME from empty (member-reset) before preparing
    const callsBefore = s.hosts.calls.length;
    const r = await s.req('POST', '/api/authoring/sessions', s.cookies.b!, { spaceId: s.spaceId });
    expect(r.statusCode, r.body).toBe(201);
    const next = r.json() as { instanceId: string; sessionId: string };
    sessionId = next.sessionId;
    instanceId = next.instanceId;
    const after = s.hosts.calls.slice(callsBefore);
    expect(after, JSON.stringify(after)).toContain(`rebuild ${instanceId}`);
    expect(after.indexOf(`rebuild ${instanceId}`)).toBeLessThan(after.findIndex((c) => c.startsWith(`prepare ${instanceId}`)));
    const audits = await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.reset'", [s.tenantId]);
    expect(audits).toBe(1);
  });

  it('REQ-PLG-005 草稿数量与保留期清理（不在试用集中且超过保留期的草稿被删除）', async () => {
    await s.owner.withOwner((tx) => tx.query('delete from authoring_trials where draft_id = $1', [draftId]));
    await s.owner.withOwner((tx) => tx.query("update authoring_drafts set last_used_at = now() - interval '31 days' where id = $1", [draftId]));
    expect(await s.deps.authoring!.service.reconcile({ force: true })).toBeGreaterThan(0);
    expect(await count('select count(*)::text n from authoring_drafts where id = $1', [draftId])).toBe(0);
    expect(await count('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [draftId])).toBe(0);
  });

  it('REQ-PLG-005 租户下线即停止创作实例、删除 DSH_HOME 与 HOME 并删除草稿', async () => {
    const a = draftArchive('@guling-e2e/offboard');
    s.hosts.packs.set('draft-off', { ok: true, bytes: a.bytes, served: [] });
    expect((await s.req('POST', `/api/authoring/sessions/${sessionId}/trials`, s.cookies.b!, { path: 'draft-off' })).statusCode).toBe(202);
    await settle();
    expect(await count('select count(*)::text n from authoring_drafts where tenant_id = $1 and member_id = $2', [s.tenantId, s.members.b])).toBeGreaterThan(0);
    await s.owner.withOwner((tx) => tx.query("update tenants set status = 'disabled' where id = $1", [s.tenantId]));
    try {
      expect(await s.deps.authoring!.service.reconcile({ force: true })).toBeGreaterThan(0);
      expect(s.deps.runtime.pool.personalLive(s.tenantId).some((r) => r.id === instanceId)).toBe(false);
      expect(s.hosts.calls).toContain(`remove ${instanceId} keep=false`);
      expect(await count('select count(*)::text n from authoring_drafts where tenant_id = $1', [s.tenantId])).toBe(0);
      expect(await count('select count(*)::text n from authoring_trials where tenant_id = $1', [s.tenantId])).toBe(0);
      const row = (await s.owner.withOwner((tx) => tx.query<{ data_retained: boolean; status: string }>('select data_retained, status from kernel_instances where id = $1', [instanceId]))).rows[0]!;
      expect(row).toMatchObject({ data_retained: false, status: 'stopped' });
    } finally {
      await s.owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = $1", [s.tenantId]));
    }
  });
});
