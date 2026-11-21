// Spec 045 T005 (AC8, design 2.8): the console upload and reassignment pick the fallback reviewer only through the opaque
// `platform-fallback`, only when the tenant has no other active tenant admin; a platform admin's member id is refused; the
// audit records the actually assigned reviewer. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('mfb');
  await s.vulndb();
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const entry = async (who: string, name: string) => (await s.req('POST', '/api/admin/market/entries', s.cookies[who]!, { packageName: name, title: '合成插件', description: '' })).json().entryId as string;
const upload = (who: string, entryId: string, reviewer: string, name: string) => s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${reviewer}`, s.cookies[who]!, archiveOf(skillPlugin(name)));
const lastAudit = async (tenantId: string, type: string, versionId: string) => {
  const r = await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 and target = $3 order by seq desc limit 1', [tenantId, type, versionId]));
  return JSON.parse(r.rows[0]!.payload).after as Record<string, unknown>;
};
const reviewerRow = async (versionId: string) => (await s.owner.withOwner((tx) => tx.query<{ reviewer_id: string | null; fallback_review: boolean; eligible: boolean | null; submitted_by: string }>(
  "select v.reviewer_id, v.fallback_review, v.submitted_by, (m.platform_admin and m.status = 'active' and m.id <> v.submitted_by) as eligible from market_versions v left join members m on m.id = v.reviewer_id where v.id = $1", [versionId]))).rows[0]!;

/** Demotes every platform admin (committed), runs `fn`, and restores exactly those rows. */
async function withoutPlatformAdmins(fn: () => Promise<void>): Promise<void> {
  const ids = (await s.owner.withOwner((tx) => tx.query<{ id: string }>('update members set platform_admin = false where platform_admin returning id'))).rows.map((r) => r.id);
  try {
    await fn();
  } finally {
    await s.owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = any($1)', [ids]));
  }
}

describe('AC8 控制台上传与改派的兜底审核人', () => {
  it('REQ-PLG-004 控制台上传以 platform-fallback 指派兜底审核人，仅当本租户没有其他在职租户管理员', async () => {
    // Tenant U: ua1 is the only tenant admin → the fallback is assigned to an active, non-submitter platform admin.
    const nameU = `@mfb/u-${uniq()}`;
    const eu = await entry('ua1', nameU);
    const ok = await upload('ua1', eu, 'platform-fallback', nameU);
    expect(ok.statusCode, ok.body).toBe(201);
    const v = ok.json() as { versionId: string; fallbackReview: boolean; reviewerId: string | null };
    expect(v.fallbackReview).toBe(true);
    expect(v.reviewerId).toBeNull();
    const row = await reviewerRow(v.versionId);
    expect(row.fallback_review).toBe(true);
    expect(row.eligible).toBe(true);
    const audit = await lastAudit(s.tenantU, 'market.version-submitted', v.versionId);
    expect(audit).toMatchObject({ fallback: true, reviewerId: row.reviewer_id });
    // Tenant T has other tenant admins → 400.
    const nameT = `@mfb/t-${uniq()}`;
    const et = await entry('ta1', nameT);
    const two = await upload('ta1', et, 'platform-fallback', nameT);
    expect([two.statusCode, two.json().code]).toEqual([400, 'reviewer-invalid']);
    // A platform admin's member id from a tenant caller → 400 (both tenants).
    // (p1 / p2 are also tenant admins of T — the bootstrap admins — so T's case uses u0, a platform admin of another tenant.)
    for (const [who, e, n, pa] of [['ua1', eu, `${nameU}-x`, s.members.p2!], ['ta1', et, `${nameT}-x`, s.members.u0!]] as const) {
      const direct = await upload(who, e, pa, n);
      expect([direct.statusCode, direct.json().code], who).toEqual([400, 'reviewer-invalid']);
    }
    // No eligible platform admin → 400 (every platform admin demoted for the duration, then restored).
    const nameN = `@mfb/n-${uniq()}`;
    const en = await entry('ua1', nameN);
    await withoutPlatformAdmins(async () => {
      const none = await upload('ua1', en, 'platform-fallback', nameN);
      expect([none.statusCode, none.json().code]).toEqual([400, 'reviewer-invalid']);
    });
    // Nothing else is accepted as a reviewer reference.
    const bad = await upload('ua1', en, 'fallback', `${nameN}-b`);
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-PLG-004 改派接口同样只以 platform-fallback 兜底（四格）', async () => {
    // A version of tenant U whose submitter is ua1, still checking; reassign with each value.
    const nameU = `@mfb/ru-${uniq()}`;
    const eu = await entry('ua1', nameU);
    const up = await upload('ua1', eu, 'platform-fallback', nameU);
    expect(up.statusCode, up.body).toBe(201);
    const vid = up.json().versionId as string;
    const assign = (who: string, reviewerId: string) => s.req('POST', `/api/admin/market/versions/${vid}/reviewer`, s.cookies[who]!, { reviewerId });
    const r1 = await assign('ua1', 'platform-fallback');
    expect(r1.statusCode, r1.body).toBe(204);
    const row = await reviewerRow(vid);
    expect([row.fallback_review, row.eligible]).toEqual([true, true]);
    expect(await lastAudit(s.tenantU, 'market.reviewer-changed', vid)).toMatchObject({ to: row.reviewer_id, fallback: true });
    expect((await assign('ua1', s.members.p2!)).json().code).toBe('reviewer-invalid');
    await withoutPlatformAdmins(async () => {
      const none = await assign('ua1', 'platform-fallback');
      expect([none.statusCode, none.json().code]).toEqual([400, 'reviewer-invalid']);
    });
    // Tenant T (two other tenant admins): the fallback is refused, a tenant admin is accepted.
    const nameT = `@mfb/rt-${uniq()}`;
    const et = await entry('ta1', nameT);
    const vt = (await upload('ta1', et, s.members.ta2!, nameT)).json().versionId as string;
    const fb = await s.req('POST', `/api/admin/market/versions/${vt}/reviewer`, s.cookies.ta1!, { reviewerId: 'platform-fallback' });
    expect([fb.statusCode, fb.json().code]).toEqual([400, 'reviewer-invalid']);
    const pa = await s.req('POST', `/api/admin/market/versions/${vt}/reviewer`, s.cookies.ta1!, { reviewerId: s.members.u0 });
    expect([pa.statusCode, pa.json().code]).toEqual([400, 'reviewer-invalid']);
    // ta2 cannot hand the review back to the submitter.
    const sub = await s.req('POST', `/api/admin/market/versions/${vt}/reviewer`, s.cookies.ta2!, { reviewerId: s.members.ta1 });
    expect([sub.statusCode, sub.json().code]).toEqual([400, 'reviewer-invalid']);
    expect((await s.req('POST', `/api/admin/market/versions/${vt}/reviewer`, s.cookies.ta1!, { reviewerId: s.members.ta2 })).statusCode).toBe(204);
  });
});
