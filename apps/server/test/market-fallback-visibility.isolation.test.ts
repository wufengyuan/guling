// Spec 045 T005 (AC4, design 2.9): a fallback reviewer's identity only for that reviewer — every tenant response (list,
// detail, upload 201, same-hash 200, reads after a reassignment) gives `reviewerId: null` to everyone else; the fallback
// reviewer sees the assignment in the platform area; the audit chain keeps the actual reviewer's id. Synthetic only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('mfv');
  await s.vulndb();
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
interface Meta { versionId: string; reviewerId: string | null; fallbackReview: boolean }

describe('AC4 兜底审核人标识隐藏', () => {
  it('REQ-PLG-004 兜底审核人的标识只对其本人返回', async () => {
    const name = `@mfv/u-${uniq()}`;
    const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ua1!, { packageName: name, title: '合成插件', description: '' })).json().entryId as string;
    const bytes = archiveOf(skillPlugin(name));
    const up = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, bytes);
    expect(up.statusCode, up.body).toBe(201);
    const created = up.json() as Meta;
    expect([created.fallbackReview, created.reviewerId]).toEqual([true, null]);
    // The audit chain keeps the actually assigned reviewer.
    const assigned = (await s.owner.withOwner((tx) => tx.query<{ reviewer_id: string }>('select reviewer_id from market_versions where id = $1', [created.versionId]))).rows[0]!.reviewer_id;
    const audit = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'market.version-submitted' and target = $2", [s.tenantU, created.versionId]))).rows[0]!;
    expect(JSON.parse(audit.payload).after.reviewerId).toBe(assigned);
    // Same hash again: 200, hidden as well.
    const again = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, bytes);
    expect(again.statusCode).toBe(200);
    expect((again.json() as Meta).reviewerId).toBeNull();
    await s.pinFallbackReviewer(s.tenantU, created.versionId, s.members.p1!);
    await s.intakeAll();
    // A tenant admin added after the assignment (edge case of the spec) and the submitter: list and detail hide the id.
    const extra = (await s.req('POST', '/api/admin/members', s.cookies.ua1!, { login: `mfv-ta-${uniq()}`, displayName: '新租户管理员（合成）', password: 'market-password-1', tenantRoles: ['tenant_admin'] })).json() as { id: string; login: string };
    const loginRes = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: await tenantCodeOf(s.tenantU), login: extra.login, password: 'market-password-1' } });
    const extraCookie = `guling_session=${loginRes.cookies.find((c) => c.name === 'guling_session')!.value}`;
    for (const cookie of [s.cookies.ua1!, extraCookie]) {
      const list = (await s.req('GET', '/api/admin/market/versions', cookie)).json() as Meta[];
      expect(list.find((x) => x.versionId === created.versionId)?.reviewerId).toBeNull();
      const detail = (await s.req('GET', `/api/admin/market/versions/${created.versionId}`, cookie)).json() as { meta: Meta };
      expect(detail.meta.reviewerId).toBeNull();
      expect(detail.meta.fallbackReview).toBe(true);
    }
    // The fallback reviewer sees the assignment in the platform area; another platform admin does not.
    const mine = (await s.req('GET', '/api/platform/market/tenant-reviews', s.cookies.p1!)).json() as Meta[];
    expect(mine.find((x) => x.versionId === created.versionId)?.reviewerId).toBe(s.members.p1);
    const other = (await s.req('GET', '/api/platform/market/tenant-reviews', s.cookies.p2!)).json() as Meta[];
    expect(other.some((x) => x.versionId === created.versionId)).toBe(false);
    expect((await s.req('GET', `/api/platform/market/tenant-reviews/${created.versionId}`, s.cookies.p2!)).statusCode).toBe(404);
    // After a reassignment to the new tenant admin (no longer a fallback), the id is visible again; back to the fallback: hidden.
    expect((await s.req('POST', `/api/admin/market/versions/${created.versionId}/reviewer`, s.cookies.ua1!, { reviewerId: extra.id })).statusCode).toBe(204);
    expect(((await s.req('GET', `/api/admin/market/versions/${created.versionId}`, s.cookies.ua1!)).json() as { meta: Meta }).meta.reviewerId).toBe(extra.id);
    await s.owner.withOwner((tx) => tx.query("update members set tenant_roles = '{}' where id = $1", [extra.id]));
    expect((await s.req('POST', `/api/admin/market/versions/${created.versionId}/reviewer`, s.cookies.ua1!, { reviewerId: 'platform-fallback' })).statusCode).toBe(204);
    const after = (await s.req('GET', `/api/admin/market/versions/${created.versionId}`, s.cookies.ua1!)).json() as { meta: Meta };
    expect([after.meta.fallbackReview, after.meta.reviewerId]).toEqual([true, null]);
    const changed = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'market.reviewer-changed' and target = $2 order by seq desc limit 1", [s.tenantU, created.versionId]))).rows[0]!;
    const actual = (await s.owner.withOwner((tx) => tx.query<{ reviewer_id: string }>('select reviewer_id from market_versions where id = $1', [created.versionId]))).rows[0]!.reviewer_id;
    expect(JSON.parse(changed.payload).after).toMatchObject({ to: actual, fallback: true });
  });
});

async function tenantCodeOf(tenantId: string): Promise<string> {
  return (await s.owner.withOwner((tx) => tx.query<{ code: string }>('select code from tenants where id = $1', [tenantId]))).rows[0]!.code;
}
