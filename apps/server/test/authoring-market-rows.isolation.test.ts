// Spec 045 security review M1 (spec 043 revision 2026-11-21): intake records authoring reference rows next to the two
// personal policies, so an authoring instance in a space with a space-scope install, and a reviewer's review trial, both
// reach a successful preparation generation (they failed with `reference-missing` before). Stand-in hosts, the compose
// PostgreSQL. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, KERNEL, marketStack, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
const uniq = () => randomBytes(4).toString('hex');

beforeAll(async () => {
  // The spec 045 cases leave two members' authoring instances running; the spec 049 cases start p2's (tenant quota 4).
  s = await marketStack('amrows', { authoring: true, authoringLimits: { tenantMax: 4, memberMax: 1 } });
  await s.vulndb();
  for (const m of ['ta1', 'ta2'] as const) await s.req('PUT', `/api/admin/spaces/${s.spaceId}/members/${s.members[m]}`, s.cookies.p1!, { roles: ['member'] });
}, 300_000);
afterAll(async () => s?.close());

async function settle(): Promise<void> {
  const svc = s.deps.authoring!.service;
  while (svc.tasks.size > 0) await Promise.all(svc.tasks);
}

/** Uploads a version (submitter ta2, reviewer ta1) and runs intake. */
async function submit(name: string): Promise<{ entryId: string; versionId: string; sha256: string }> {
  const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta2!, { packageName: name, title: '合成插件', description: '' })).json().entryId as string;
  const r = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta1}`, s.cookies.ta2!, archiveOf(skillPlugin(name)));
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const meta = r.json() as { versionId: string; sha256: string };
  return { entryId, ...meta };
}

async function latestPreparation(instanceId: string) {
  return (await s.owner.withOwner((tx) => tx.query<{ plugins: { sha256: string; origin?: string }[]; outcome: string; capability_policy: string }>(
    'select plugins, outcome, capability_policy from profile_preparations where instance_id = $1 order by generation desc, attempt desc limit 1', [instanceId]))).rows[0];
}

describe('规格 045 安全审查 M1：创作实例的参考行', () => {
  it('REQ-PLG-004 入库在同一无网络参考沙箱中记录创作参考行（内核支持创作组合时）', async () => {
    const name = `@mk/arow-${uniq()}`;
    const v = await submit(name);
    const row = (await s.owner.withOwner((tx) => tx.query<{ reference_rows: Record<string, Record<string, { id: string }[]>>; state: string }>('select reference_rows, state from market_versions where id = $1', [v.versionId]))).rows[0]!;
    expect(row.state).toBe('pending-review');
    expect(Object.keys(row.reference_rows[KERNEL]!).toSorted()).toEqual(['authoring', 'personal', 'personal-no-local-tools']);
    // base rows of the authoring policy are not plugin rows
    expect(row.reference_rows[KERNEL]!.authoring).toEqual([{ id: `fx-${name.split('/').pop()}`, bundle: name, enabled: true }]);
  });

  it('REQ-PLG-005 空间里有空间范围安装时创作实例的准备成功', async () => {
    const name = `@mk/aspace-${uniq()}`;
    const v = await submit(name);
    const d = await s.req('POST', `/api/admin/market/versions/${v.versionId}/decision`, s.cookies.ta1!, { decision: 'approve', archiveSha256: v.sha256 });
    expect(d.statusCode, d.body).toBe(204);
    const inst = await s.req('POST', '/api/market/installs', s.cookies.owner!, { scope: 'space', source: 'tenant', entryId: v.entryId, versionId: v.versionId, spaceId: s.spaceId });
    expect(inst.statusCode, inst.body).toBe(201);
    const r = await s.req('POST', '/api/authoring/sessions', s.cookies.a!, { spaceId: s.spaceId });
    expect(r.statusCode, r.body).toBe(201);
    const instanceId = (r.json() as { instanceId: string }).instanceId;
    await expect.poll(async () => (await latestPreparation(instanceId))?.outcome, { timeout: 30_000 }).toBe('ok');
    const rec = (await latestPreparation(instanceId))!;
    expect(rec.capability_policy).toBe('authoring');
    expect(rec.plugins.map((p) => p.sha256)).toContain(v.sha256);
    // the generation is usable: a turn in the authoring session completes
    const sid = (r.json() as { sessionId: string }).sessionId;
    expect((await s.req('POST', `/api/sessions/${sid}/messages`, s.cookies.a!, { text: '你好（合成）' })).statusCode).toBeLessThan(300);
  });

  it('REQ-PLG-004 审核人把带创作参考行的待审版本加入创作实例试用，准备成功', async () => {
    const v = await submit(`@mk/areview-${uniq()}`);
    const r = await s.req('POST', '/api/authoring/review-trials', s.cookies.ta1!, { spaceId: s.spaceId, versionId: v.versionId });
    expect(r.statusCode, r.body).toBe(202);
    await settle();
    const instanceId = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>("select instance_id from authoring_trials where version_id = $1 and origin = 'review'", [v.versionId]))).rows[0]!.instance_id;
    // the pending composition restarts the instance as soon as no turn runs (idle loop, design 2.1)
    await expect.poll(async () => {
      await s.deps.runtime.pool.stopIdlePersonal();
      const rec = await latestPreparation(instanceId);
      return rec?.outcome === 'ok' && rec.plugins.some((p) => p.sha256 === v.sha256 && p.origin === 'review');
    }, { timeout: 30_000 }).toBe(true);
    // the review trial is still current (not removed as unavailable)
    expect((await s.owner.withOwner((tx) => tx.query<{ n: string }>("select count(*) n from authoring_trials where version_id = $1 and origin = 'review'", [v.versionId]))).rows[0]!.n).toBe('1');
  });
});

// ── Spec 049 AC4: platform review items in the reviewer's authoring instance (stand-in hosts, the compose PostgreSQL) ──

/** Imports a platform version (submitter p1, reviewer p2) and runs intake: pending-review with authoring reference rows. */
async function importPlatform(name: string): Promise<{ versionId: string; sha256: string }> {
  const bytes = archiveOf(skillPlugin(name));
  const r = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: name, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, bytes);
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const v = r.json() as { versionId: string; sha256: string };
  expect((await s.owner.withOwner((tx) => tx.query<{ state: string }>('select state from platform_plugin_versions where id = $1', [v.versionId]))).rows[0]!.state).toBe('pending-review');
  return v;
}
/** p2 (platform admin, also the stack's tenant admin) joins the space and the tenant's platform review trial list. */
async function consentP2(): Promise<void> {
  await s.req('PUT', `/api/admin/spaces/${s.spaceId}/members/${s.members.p2}`, s.cookies.p1!, { roles: ['member'] });
  const { platformReviewTrialMembers: list = [], ...cur } = (await s.req('GET', '/api/admin/tenant/personal-instances', s.cookies.p1!)).json() as { platformReviewTrialMembers?: string[] } & Record<string, unknown>;
  if (!list.includes(s.members.p2!)) {
    const r = await s.req('PUT', '/api/admin/tenant/personal-instances', s.cookies.p1!, { ...cur, platformReviewTrialMembers: [...list, s.members.p2] });
    expect(r.statusCode, r.body).toBe(200);
  }
}
const platformTrialInstance = async (versionId: string) => (await s.owner.withOwner((tx) => tx.query<{ instance_id: string; id: string }>('select instance_id, id from authoring_trials where platform_version_id = $1', [versionId]))).rows[0];

describe('规格 049 AC4 平台审核项的组合与准备', () => {
  it('REQ-PLG-005 平台审核项的创作实例准备只从准备视图取得包且可追溯', async () => {
    await consentP2();
    const v = await importPlatform(`@mk/preview-${uniq()}`);
    const r = await s.req('POST', '/api/authoring/review-trials', s.cookies.p2!, { spaceId: s.spaceId, versionId: v.versionId, source: 'platform' });
    expect(r.statusCode, r.body).toBe(202);
    await settle();
    const instanceId = (await platformTrialInstance(v.versionId))!.instance_id;
    await expect.poll(async () => {
      await s.deps.runtime.pool.stopIdlePersonal();
      const rec = await latestPreparation(instanceId);
      return rec?.outcome === 'ok' && rec.plugins.some((p) => p.sha256 === v.sha256 && p.origin === 'review');
    }, { timeout: 30_000 }).toBe(true);
    // traceable: the generation is review-tainted and the archive came only through the preparation view (not the author view,
    // not the tenant's market visibility)
    const rec = (await s.owner.withOwner((tx) => tx.query<{ review_tainted: boolean; generation: number }>("select review_tainted, generation from profile_preparations where instance_id = $1 and outcome = 'ok' order by generation desc, attempt desc limit 1", [instanceId]))).rows[0]!;
    expect(rec.review_tainted).toBe(true);
    const sha = Buffer.from(v.sha256, 'hex');
    expect((await s.owner.withOwner((tx) => tx.query<{ v: boolean }>('select market_archive_visible($1, $2) v', [s.tenantId, sha]))).rows[0]!.v).toBe(false);
    expect((await s.owner.withOwner((tx) => tx.query<{ v: boolean }>('select author_archive_visible($1, $2, $3) v', [s.tenantId, s.members.p2, sha]))).rows[0]!.v).toBe(false);
    expect((await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) ok', [s.tenantId, instanceId, sha]))).rows[0]!.ok).toBe(true);
    // the preparation is recorded with the trial row (origin review) and the item shows as a platform review item
    const sid = (await s.owner.withOwner((tx) => tx.query<{ id: string }>("select id from sessions where instance_id = $1 and session_kind = 'authoring' order by created_at desc limit 1", [instanceId]))).rows[0]?.id;
    if (sid !== undefined) expect((await s.req('GET', `/api/authoring/sessions/${sid}/trials`, s.cookies.p2!)).json().trials).toEqual(expect.arrayContaining([expect.objectContaining({ versionId: v.versionId, reviewSource: 'platform' })]));
  });

  it('REQ-PLG-005 组合时平台标志被去掉或成员停用的平台审核项被移除且组合不失败', async () => {
    await consentP2();
    // installed alongside: a published tenant version in the space, which must stay in the composition
    const installed = await submit(`@mk/pkeep-${uniq()}`);
    expect((await s.req('POST', `/api/admin/market/versions/${installed.versionId}/decision`, s.cookies.ta1!, { decision: 'approve', archiveSha256: installed.sha256 })).statusCode).toBe(204);
    expect((await s.req('POST', '/api/market/installs', s.cookies.p1!, { scope: 'space', source: 'tenant', entryId: installed.entryId, versionId: installed.versionId, spaceId: s.spaceId })).statusCode).toBe(201);
    for (const change of ['flag', 'disabled'] as const) {
      const v = await importPlatform(`@mk/pgone-${change}-${uniq()}`);
      const r = await s.req('POST', '/api/authoring/review-trials', s.cookies.p2!, { spaceId: s.spaceId, versionId: v.versionId, source: 'platform' });
      expect(r.statusCode, r.body).toBe(202);
      await settle();
      const row = (await platformTrialInstance(v.versionId))!;
      // the identity goes away in the middle of a composition (directly in the database: the application has no such path)
      await s.owner.withOwner((tx) => tx.query(change === 'flag' ? 'update members set platform_admin = false where id = $1' : "update members set status = 'disabled' where id = $1", [s.members.p2]));
      try {
        // the composition itself does not fail: the item is removed, the installed archive stays
        await expect(s.deps.sessions.recomposeAuthoring(s.tenantId, s.members.p2!, s.spaceId, row.instance_id)).resolves.toBeUndefined();
        expect((await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*) n from authoring_trials where id = $1', [row.id]))).rows[0]!.n).toBe('0');
        // platform_market_trial_ref answers nothing now (no actor parameter, the judgement in the database)
        expect((await s.owner.withOwner(async (tx) => {
          await tx.query("select set_config('app.tenant_id', $1, true)", [s.tenantId]);
          return tx.query('select * from platform_market_trial_ref($1, $2)', [row.instance_id, row.id]);
        })).rowCount).toBe(0);
      } finally {
        await s.owner.withOwner((tx) => tx.query("update members set platform_admin = true, status = 'active' where id = $1", [s.members.p2]));
      }
      // the next generation (pending composition, restarted when idle) has the installed archive and not the removed item
      await expect.poll(async () => {
        await s.deps.runtime.pool.stopIdlePersonal();
        const rec = await latestPreparation(row.instance_id);
        return rec?.outcome === 'ok' && rec.plugins.some((p) => p.sha256 === installed.sha256) && !rec.plugins.some((p) => p.sha256 === v.sha256);
      }, { timeout: 30_000 }).toBe(true);
    }
  });
});

