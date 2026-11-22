// Spec 049 (server, T007): platform review trials against the real database — the per-member consent list (grant with its
// audit in one transaction, removal protective and stopping at once), the escalation chain a platform-only member cannot
// open, the creation order of POST /api/authoring/review-trials { source: 'platform' }, the tenant path unchanged, review
// hooks and reconciliation (stop on consent / role, restart otherwise) and the audits. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveBytes, packFiles } from '@guling/core/archive-build';
import { KERNEL, marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
/** pr / pr2: platform admins of the stack's tenant with no tenant role, ordinary members of the main space. */
let pr = '';
let pr2 = '';
let otherSpace = '';

const count = async (sql: string, args: unknown[]) => Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>(sql, args))).rows[0]!.n);
const svc = () => s.deps.authoring!.service;
const settings = async (cookie = s.cookies.p1!) => (await s.req('GET', '/api/admin/tenant/personal-instances', cookie)).json() as { tenantMax: number | null; memberMax: number; idleMinutes: number; diskQuotaMiB: number | null; platformReviewTrialMembers: string[] };
const putList = async (list: string[], cookie = s.cookies.p1!) => {
  const { platformReviewTrialMembers: _old, ...cur } = await settings();
  return s.req('PUT', '/api/admin/tenant/personal-instances', cookie, { ...cur, platformReviewTrialMembers: list });
};
/** The public error (code and message); the trace id differs per request. */
const body = (r: { json(): unknown }) => { const { traceId: _t, ...rest } = r.json() as Record<string, unknown>; return rest; };
const trialRequest = (cookie: string, versionId: string, spaceId = s.spaceId, source: 'platform' | 'tenant' | undefined = 'platform') =>
  s.req('POST', '/api/authoring/review-trials', cookie, { spaceId, versionId, ...(source === undefined ? {} : { source }) });

/** A platform-only member of the stack's tenant (synthetic: the owner connection sets the flag; no API grants it). */
async function platformOnly(name: string): Promise<string> {
  const m = (await s.req('POST', '/api/admin/members', s.cookies.p1!, { login: `mk-${name}`, displayName: `mk-${name}`, password: 'market-password-1', tenantRoles: [] })).json() as { id: string };
  await s.owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [m.id]));
  await s.req('PUT', `/api/admin/spaces/${s.spaceId}/members/${m.id}`, s.cookies.p1!, { roles: ['member'] });
  const res = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: (await s.owner.withOwner((tx) => tx.query<{ code: string }>('select code from tenants where id = $1', [s.tenantId]))).rows[0]!.code, login: `mk-${name}`, password: 'market-password-1' } });
  s.cookies[name] = `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
  s.members[name] = m.id;
  return m.id;
}

/** A pending-review platform version (submitter p2) assigned to `reviewer`, with authoring reference rows for KERNEL. */
async function pver(reviewer: string, o: { packages?: unknown[]; rows?: Record<string, unknown> } = {}): Promise<{ id: string; sha: Buffer; name: string }> {
  const id = randomUUID();
  const sha = randomBytes(32);
  const name = `@guling-e2e/pr-${id.slice(0, 6)}`;
  const row = [{ id: `fx-${name.split('/').pop()!}`, bundle: name, enabled: true }];
  await s.owner.withOwner(async (tx) => {
    await tx.query("select set_config('app.tenant_id', $1, true)", [s.tenantId]);
    const e = (await tx.query<{ entry_id: string }>('select entry_id from platform_market_ensure_entry($1, $2)', [s.members.p2, { packageName: name, title: '平台插件（合成）' }])).rows[0]!.entry_id;
    await tx.query('select platform_market_import_version($1, $2, $3, $4, 10, $5)', [s.members.p2, e, id, sha, reviewer]);
    await tx.query('select platform_market_put_chunk($1, $2, 0, $3)', [s.members.p2, sha, Buffer.from('plat0')]);
    await tx.query('select platform_intake_finish($1, $2, null, $3)', [id, 'pending-review', {
      version: '1.0.0', kernelVersions: [KERNEL], referenceRows: o.rows ?? { [KERNEL]: { personal: row, 'personal-no-local-tools': row, authoring: row } },
      packages: o.packages ?? [{ name, version: '1.0.0', integrity: `sha512-${'P'.repeat(86)}==`, file: 'p-1.0.0.tgz', offset: 0, length: 4, hasInstallScript: false }],
    }]);
  });
  return { id, sha, name };
}
const trialRows = (versionId: string) => count('select count(*)::text n from authoring_trials where platform_version_id = $1', [versionId]);
const instanceOf = async (versionId: string) => (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from authoring_trials where platform_version_id = $1', [versionId]))).rows[0]?.instance_id;
/** Marks the instance's mounted generation as holding the platform review item (what the preparation pipeline records). */
async function mount(instanceId: string, sha: Buffer): Promise<void> {
  await s.owner.withOwner(async (tx) => {
    const g = 900_000 + Math.floor(Math.random() * 90_000);
    const id = randomUUID();
    await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted, outcome, finished_at)
      values ($1, $2, $3, $4, 1, $5, 'authoring', $6, $7, true, 'ok', now())`, [id, s.tenantId, instanceId, g, KERNEL, randomBytes(32), JSON.stringify([{ sha256: sha.toString('hex'), origin: 'review' }])]);
    await tx.query('update kernel_instances set profile_generation = $2 where id = $1', [instanceId, g]);
  });
}
const closedAudits = (instanceId: string, reason: string) => count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.closed' and target = $2 and payload like $3", [s.tenantId, instanceId, `%${reason}%`]);

beforeAll(async () => {
  s = await marketStack('platform-review', { authoring: true, authoringLimits: { tenantMax: 4, memberMax: 1 } });
  pr = await platformOnly('pr');
  pr2 = await platformOnly('pr2');
  otherSpace = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: '平台审核人未加入（合成）' })).json().id as string;
  await s.req('PUT', `/api/admin/spaces/${otherSpace}/kernel`, s.cookies.p1!, { kernelVersion: KERNEL });
}, 300_000);
afterAll(async () => {
  await s?.close();
});

describe('规格 049 AC1 平台审核试用名单', () => {
  it('REQ-PLG-004 平台审核试用名单缺省为空，只有租户管理员能加入平台管理员且写审计', async () => {
    expect((await settings()).platformReviewTrialMembers).toEqual([]);
    expect((await putList([pr], s.cookies.pr!)).statusCode).toBe(403);
    const bad = await putList([s.members.a!]);
    expect(bad.statusCode, bad.body).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'personal-settings-invalid' });
    const before = await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed' and payload like '%platform-review-trial-members%'", [s.tenantId]);
    const ok = await putList([pr]);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ platformReviewTrialMembers: [pr] });
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed' and payload like '%\"op\": \"grant\"%'", [s.tenantId])).toBe(before + 1);
    // the audit row fails: 503 and not added
    const fn = `prt_fail_${randomUUID().slice(0, 6)}`;
    await s.owner.withOwner((tx) => tx.query(`create function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'audit down (test)'; end $$`));
    await s.owner.withOwner((tx) => tx.query(`create trigger ${fn} before insert on audit_events for each row when (new.type = 'tenant.personal-settings-changed' and new.payload like '%platform-review-trial-members%') execute function ${fn}()`));
    try {
      const r = await putList([pr, pr2]);
      expect(r.statusCode, r.body).toBe(503);
      expect(r.json()).toMatchObject({ code: 'audit-unavailable' });
      expect((await settings()).platformReviewTrialMembers).toEqual([pr]);
    } finally {
      await s.owner.withOwner((tx) => tx.query(`drop trigger ${fn} on audit_events; drop function ${fn}()`));
    }
  });

  it('REQ-TEN-002 只有平台身份的成员不能为平台审核试用自行打通前提：自授租户角色、加入空间、开启本地工具、加入同意名单一律 403', async () => {
    const snapshot = async () => JSON.stringify((await s.owner.withOwner((tx) => tx.query(
      `select (select tenant_roles from members where id = $1) r, (select count(*) from space_members where space_id = $2 and member_id = $1) sm,
              (select config_revision from spaces where id = $2) cfg, (select platform_review_trial_members from tenants where id = $3) l,
              (select count(*) from audit_events where tenant_id = $3) a`, [pr2, otherSpace, s.tenantId]))).rows[0]);
    const cfg = (await s.req('GET', `/api/admin/spaces/${otherSpace}/config`, s.cookies.p1!)).json() as { revision: number; config: Record<string, unknown> };
    const steps: [string, () => Promise<{ statusCode: number }>][] = [
      ['setMemberTenantRoles', () => s.req('PUT', `/api/admin/members/${pr2}/roles`, s.cookies.pr2!, { tenantRoles: ['tenant_admin'] })],
      ['putSpaceMember', () => s.req('PUT', `/api/admin/spaces/${otherSpace}/members/${pr2}`, s.cookies.pr2!, { roles: ['member'] })],
      ['putSpaceConfig', () => s.req('PUT', `/api/admin/spaces/${otherSpace}/config`, s.cookies.pr2!, { revision: cfg.revision, config: { ...cfg.config, localTools: true } })],
      ['setTenantPersonalSettings', () => putList([pr, pr2], s.cookies.pr2!)],
    ];
    for (const [op, call] of steps) {
      const before = await snapshot();
      expect((await call()).statusCode, op).toBe(403);
      expect(await snapshot(), op).toBe(before);
    }
  });
});

describe('规格 049 AC2 创建平台审核试用', () => {
  it('REQ-PLG-004 平台版本的被分配审核人能把待审平台版本装进本人创作实例试用', async () => {
    const v = await pver(pr);
    const r = await trialRequest(s.cookies.pr!, v.id);
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json()).toMatchObject({ origin: 'review', reviewSource: 'platform', versionId: v.id, rootName: v.name, sha256: v.sha.toString('hex') });
    const inst = await instanceOf(v.id);
    expect(inst).toBeDefined();
    expect(s.deps.runtime.pool.instanceClassOf(inst!)).toBe('personal-nonprod');
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, inst, v.sha]))).rows[0]!.ok).toBe(true);
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.trial-added' and actor = $2 and payload like '%\"source\":\"platform\"%'", [s.tenantId, pr])).toBeGreaterThan(0);
    // the session's trial list marks it as a platform review item
    const sid = (await s.owner.withOwner((tx) => tx.query<{ id: string }>("select id from sessions where instance_id = $1 and session_kind = 'authoring' order by created_at desc limit 1", [inst]))).rows[0]?.id;
    if (sid !== undefined) expect((await s.req('GET', `/api/authoring/sessions/${sid}/trials`, s.cookies.pr!)).json().trials).toEqual(expect.arrayContaining([expect.objectContaining({ versionId: v.id, reviewSource: 'platform' })]));
  });

  it('REQ-PLG-004 非平台管理员、非当前审核人、非待审与他人改派后的平台版本不能试用且不暴露存在性', async () => {
    const v = await pver(pr2);
    const missing = await trialRequest(s.cookies.pr!, randomUUID());
    const notMine = await trialRequest(s.cookies.pr!, v.id);
    for (const r of [missing, notMine]) expect(r.statusCode, r.body).toBe(403);
    expect(body(missing)).toEqual(body(notMine));
    expect(notMine.json()).toMatchObject({ code: 'review-trial-forbidden' });
    expect((await trialRequest(s.cookies.a!, v.id)).json()).toMatchObject({ code: 'review-trial-forbidden' });
    const returned = await pver(pr);
    await s.owner.withOwner((tx) => tx.query("select * from platform_market_decide($1, $2, 'return', $3, '合成退回意见')", [pr, returned.id, returned.sha]));
    expect(body(await trialRequest(s.cookies.pr!, returned.id))).toEqual(body(notMine));
    for (const id of [v.id, returned.id]) expect(await trialRows(id)).toBe(0);
  });

  it('REQ-PLG-004 不在同意名单、需要构建、缺少创作参考行、包决定被撤销或与本租户可见范围冲突的平台版本不能试用', async () => {
    const notListed = await pver(pr2);
    expect((await trialRequest(s.cookies.pr2!, notListed.id)).json()).toMatchObject({ code: 'review-trial-not-allowed' });
    const build = await pver(pr, { packages: [{ name: '@guling-e2e/pr-build', version: '1.0.0', integrity: `sha512-${'Q'.repeat(86)}==`, file: 'b-1.0.0.tgz', offset: 0, length: 4, hasInstallScript: true }] });
    expect((await trialRequest(s.cookies.pr!, build.id)).json()).toMatchObject({ code: 'review-trial-build-required' });
    const noRows = await pver(pr, { rows: { [KERNEL]: { personal: [] } } });
    expect((await trialRequest(s.cookies.pr!, noRows.id)).json()).toMatchObject({ code: 'review-trial-unavailable' });
    const revoked = await pver(pr);
    const pkg = (await s.owner.withOwner((tx) => tx.query<{ p: { name: string; version: string; integrity: string }[] }>('select packages p from platform_plugin_versions where id = $1', [revoked.id]))).rows[0]!.p[0]!;
    await s.owner.withOwner((tx) => tx.query("insert into plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, decided_by, revoked_by, revoked_at) values ($1, 'build-approval', $2, $3, $4, '{}', $5, '合成理由', $6, $6, now())", [randomUUID(), pkg.name, pkg.version, pkg.integrity, randomBytes(32), s.members.p2]));
    expect((await trialRequest(s.cookies.pr!, revoked.id)).json()).toMatchObject({ code: 'review-trial-forbidden' });
    // a tenant version with the same name@version and another integrity
    const shared = '@guling-e2e/pr-shared';
    const tv = randomUUID();
    const te = randomUUID();
    await s.owner.withOwner(async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [te, s.tenantId, `@guling-e2e/pr-t-${te.slice(0, 6)}`, '合成插件', s.members.p1]);
      await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [tv, s.tenantId, te, randomBytes(32), s.members.p1]);
      await tx.query("update market_versions set reviewer_id = $2, state = 'pending-review', version = '1.0.0', packages = $3, kernel_versions = $4 where id = $1", [tv, s.members.ta1, JSON.stringify([{ name: shared, version: '1.0.0', integrity: `sha512-${'R'.repeat(86)}==`, file: 's.tgz', offset: 0, length: 4 }]), [KERNEL]]);
    });
    const conflict = await pver(pr, { packages: [{ name: shared, version: '1.0.0', integrity: `sha512-${'S'.repeat(86)}==`, file: 's.tgz', offset: 0, length: 4, hasInstallScript: false }] });
    const cr = await trialRequest(s.cookies.pr!, conflict.id);
    expect(cr.statusCode, cr.body).toBe(409);
    expect(cr.json()).toMatchObject({ code: 'review-trial-conflict', details: [`${shared}@1.0.0`] });
    for (const v of [notListed, build, noRows, revoked, conflict]) expect(await trialRows(v.id)).toBe(0);
  });

  it('REQ-TEN-002 平台审核试用不授予任何租户角色：空间访问、本地工具与名额按成员本人', async () => {
    const v = await pver(pr);
    const r = await trialRequest(s.cookies.pr!, v.id, otherSpace);
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json()).toMatchObject({ code: 'authoring-forbidden' });
    expect(await trialRows(v.id)).toBe(0);
  });

  it('REQ-PLG-004 租户审核试用的行为不变', async () => {
    // a tenant version the platform reviewer is not assigned to: the spec 043 path answers as before
    const r = await trialRequest(s.cookies.pr!, randomUUID(), s.spaceId, undefined);
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json()).toMatchObject({ code: 'review-trial-forbidden' });
  });
});

describe('规格 049 AC5、AC7 状态变化、停止、对账与审计', () => {
  it('REQ-PLG-004 平台版本的决定与改派立即重启受影响的创作实例', async () => {
    const v = await pver(pr);
    expect((await trialRequest(s.cookies.pr!, v.id)).statusCode).toBe(202);
    const inst = (await instanceOf(v.id))!;
    await mount(inst, v.sha);
    const r = await s.req('POST', `/api/platform/market/versions/${v.id}/reviewer`, s.cookies.p2!, { reviewerId: s.members.p1 });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await expect.poll(() => trialRows(v.id), { timeout: 15_000 }).toBe(0);
    await expect.poll(() => closedAudits(inst, 'review-item-invalid'), { timeout: 15_000 }).toBeGreaterThan(0);
  });

  it('REQ-PLG-004 移出平台审核试用名单立即生效、停止受影响的创作实例且不因审计失败而拒绝', async () => {
    const v = await pver(pr);
    expect((await trialRequest(s.cookies.pr!, v.id)).statusCode).toBe(202);
    const inst = (await instanceOf(v.id))!;
    await mount(inst, v.sha);
    s.failAudit.add('tenant.personal-settings-changed');
    try {
      const r = await putList([]);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ platformReviewTrialMembers: [] });
    } finally {
      s.failAudit.delete('tenant.personal-settings-changed');
    }
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, inst, v.sha]))).rows[0]!.ok).toBe(false);
    await expect.poll(() => closedAudits(inst, 'platform-review-consent-removed'), { timeout: 15_000 }).toBeGreaterThan(0);
    expect(s.deps.runtime.pool.personalLive(s.tenantId).some((x) => x.id === inst && x.status === 'ready')).toBe(false);
    // the protective audit was queued and is written on retry
    expect(svc().pendingAuditCount()).toBeGreaterThan(0);
    await svc().retryAudits();
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed' and payload like '%\"op\":\"revoke\"%'", [s.tenantId])).toBeGreaterThan(0);
    expect((await putList([pr])).statusCode).toBe(200);
  });

  it('REQ-PLG-004 平台重新检查、撤回请求处理、包决定撤销与同意名单修改触发对账', async () => {
    const { REVIEW_CHANGING_OPS } = await import('../src/composition.ts');
    expect(REVIEW_CHANGING_OPS).toEqual(expect.arrayContaining(['recheckPlatformMarketVersion', 'resolveRevocationRequest', 'revokePackageDecision', 'decidePlatformMarketVersion', 'assignPlatformMarketReviewer', 'withdrawPlatformMarketVersion']));
    let forced = 0;
    const original = svc().reconcile.bind(svc());
    svc().reconcile = async (o) => {
      if (o?.force === true) forced++;
      return original(o);
    };
    try {
      await putList([pr, pr2]);
      await putList([pr]);
      expect(forced).toBeGreaterThan(0);
    } finally {
      svc().reconcile = original;
    }
  });

  it('REQ-PLG-004 平台标志在应用外被去掉后对账停止受影响的创作实例', async () => {
    const v = await pver(pr);
    expect((await trialRequest(s.cookies.pr!, v.id)).statusCode).toBe(202);
    const inst = (await instanceOf(v.id))!;
    await mount(inst, v.sha);
    await s.owner.withOwner((tx) => tx.query('update members set platform_admin = false where id = $1', [pr]));
    try {
      s.clock.advance(11 * 60_000);
      await svc().reconcile({ force: true });
      expect(await closedAudits(inst, 'platform-role-removed')).toBeGreaterThan(0);
    } finally {
      await s.owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [pr]));
    }
  });

  it('REQ-PLG-004 对账移除失效的平台审核项', async () => {
    const v = await pver(pr);
    expect((await trialRequest(s.cookies.pr!, v.id)).statusCode).toBe(202);
    await s.owner.withOwner((tx) => tx.query("select * from platform_market_decide($1, $2, 'return', $3, '合成退回意见')", [pr, v.id, v.sha]));
    await svc().reconcile({ force: true });
    expect(await trialRows(v.id)).toBe(0);
    expect(await count("select count(*)::text n from audit_events where tenant_id = $1 and type = 'authoring.trial-removed' and payload like '%not-admissible%' and payload like '%\"source\":\"platform\"%'", [s.tenantId])).toBeGreaterThan(0);
  });

  it('REQ-AUD-001 平台审核试用的审计写入失败即不生效，移除、移出名单与停止照常执行', async () => {
    const v = await pver(pr);
    s.failAudit.add('authoring.trial-added');
    try {
      expect((await trialRequest(s.cookies.pr!, v.id)).statusCode).toBe(503);
    } finally {
      s.failAudit.delete('authoring.trial-added');
    }
    expect(await trialRows(v.id)).toBe(0);
    const ok = await trialRequest(s.cookies.pr!, v.id);
    expect(ok.statusCode).toBe(202);
    s.failAudit.add('authoring.trial-removed');
    try {
      expect((await s.req('DELETE', `/api/authoring/review-trials/${(ok.json() as { id: string }).id}`, s.cookies.pr!)).statusCode).toBe(204);
    } finally {
      s.failAudit.delete('authoring.trial-removed');
    }
    expect(await trialRows(v.id)).toBe(0);
    await svc().retryAudits();
  });

  it('REQ-PLG-005 平台审核项离开并重建后打包的草稿仍带污染标记，直到重置工作区', async () => {
    const v = await pver(pr);
    const t = await trialRequest(s.cookies.pr!, v.id);
    expect(t.statusCode, t.body).toBe(202);
    const inst = (await instanceOf(v.id))!;
    await mount(inst, v.sha);
    expect((await s.owner.withOwner((tx) => tx.query<{ t: boolean }>('select workspace_review_tainted t from kernel_instances where id = $1', [inst]))).rows[0]!.t).toBe(true);
    // the item leaves and a clean generation is mounted (a rebuild)
    expect((await s.req('DELETE', `/api/authoring/review-trials/${(t.json() as { id: string }).id}`, s.cookies.pr!)).statusCode).toBe(204);
    await s.owner.withOwner(async (tx) => {
      const g = 990_000 + Math.floor(Math.random() * 9_000);
      const id = randomUUID();
      await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted, rebuilt, rebuild_reason, outcome, finished_at)
        values ($1, $2, $3, $4, 1, $5, 'authoring', $6, '[]', false, true, 'executable-left', 'ok', now())`, [id, s.tenantId, inst, g, KERNEL, randomBytes(32)]);
      await tx.query('update kernel_instances set profile_generation = $2 where id = $1', [inst, g]);
    });
    const sid = (await s.owner.withOwner((tx) => tx.query<{ id: string }>("select id from sessions where instance_id = $1 and session_kind = 'authoring' and status = 'active' order by created_at desc limit 1", [inst]))).rows[0]!.id;
    const pack = async (path: string) => {
      s.hosts.packs.set(path, { ok: false, code: 'pack-failed', items: [] });
      const r = await s.req('POST', `/api/authoring/sessions/${sid}/trials`, s.cookies.pr!, { path });
      expect(r.statusCode, r.body).toBe(202);
      while (svc().tasks.size > 0) await Promise.all(svc().tasks);
      return (await s.owner.withOwner((tx) => tx.query<{ t: boolean }>('select review_tainted t from authoring_drafts where id = $1', [(r.json() as { id: string }).id]))).rows[0]!.t;
    };
    expect(await pack('plugins/after-rebuild')).toBe(true);
    // the workspace reset (the member's own endpoint) clears it: later drafts are clean
    const reset = await s.req('POST', `/api/me/instances/${inst}/workspace/reset`, s.cookies.pr!, { confirm: true });
    expect(reset.statusCode, reset.body).toBe(204);
    expect((await s.owner.withOwner((tx) => tx.query<{ t: boolean }>('select workspace_review_tainted t from kernel_instances where id = $1', [inst]))).rows[0]!.t).toBe(false);
    expect(await pack('plugins/after-reset')).toBe(false);
  });

  it('REQ-PLG-005 审核污染期间打包的草稿与其提交的版本带污染标记', async () => {
    const v = await pver(pr);
    const t = await trialRequest(s.cookies.pr!, v.id);
    expect(t.statusCode, t.body).toBe(202);
    const inst = (await instanceOf(v.id))!;
    // the mounted generation holds the platform review item: the instance is review-tainted
    await mount(inst, v.sha);
    const sid = (await s.owner.withOwner((tx) => tx.query<{ id: string }>("select id from sessions where instance_id = $1 and session_kind = 'authoring' and status = 'active' order by created_at desc limit 1", [inst]))).rows[0]!.id;
    const name = `@guling-e2e/tainted-${randomUUID().slice(0, 6)}`;
    const manifest = { name, version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } };
    const root = packFiles(manifest, [
      { path: 'package.json', data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'index.js', data: Buffer.from('export const tool = () => "合成";\n') },
      { path: 'cordis.patch.yml', data: Buffer.from('[]\n') },
    ]);
    s.hosts.packs.set('plugins/tainted', { ok: true, bytes: archiveBytes(root, []).bytes, served: [] });
    const r = await s.req('POST', '/api/authoring/submissions', s.cookies.pr!, { sessionId: sid, path: 'plugins/tainted', entry: { title: '合成', description: '合成' }, reviewer: s.members.ta1 });
    expect(r.statusCode, r.body).toBe(202);
    while (svc().tasks.size > 0) await Promise.all(svc().tasks);
    const draftId = (r.json() as { id: string }).id;
    expect((await s.owner.withOwner((tx) => tx.query<{ t: boolean }>('select review_tainted t from authoring_drafts where id = $1', [draftId]))).rows[0]!.t).toBe(true);
    const ver = (await s.owner.withOwner((tx) => tx.query<{ t: boolean; origin: string }>('select source_review_tainted t, origin from market_versions where source_draft_id = $1', [draftId]))).rows[0];
    expect(ver).toEqual({ t: true, origin: 'authoring' });
    // the tenant review page's metadata carries the marker
    const meta = (await s.req('GET', `/api/admin/market/versions/${(await s.owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_versions where source_draft_id = $1', [draftId]))).rows[0]!.id}`, s.cookies.ta1!)).json() as { meta: { sourceReviewTainted?: boolean } };
    expect(meta.meta.sourceReviewTainted).toBe(true);
  });
});

