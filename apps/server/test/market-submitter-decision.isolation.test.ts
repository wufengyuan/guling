// Spec 045 T005 (AC6): the submitter can never decide their own version — tenant, platform and fallback decision routes
// all refuse (the version's state is unchanged). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('msd');
  await s.vulndb();
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const stateOf = async (table: 'market_versions' | 'platform_plugin_versions', id: string) => (await s.owner.withOwner((tx) => tx.query<{ state: string }>(`select state from ${table} where id = $1`, [id]))).rows[0]!.state;

describe('AC6 作者不可审', () => {
  it('REQ-PLG-004 提交者的审核按钮不可用且接口拒绝提交者的决定', async () => {
    // Tenant: ta1 submits for ta2; ta1's decision is refused (404, as for anyone who is not the assigned reviewer).
    const nameT = `@msd/t-${uniq()}`;
    const et = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: nameT, title: '合成插件', description: '' })).json().entryId as string;
    const vt = (await s.upload(`/api/admin/market/entries/${et}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(nameT)))).json() as { versionId: string; sha256: string };
    await s.intakeAll();
    expect(await stateOf('market_versions', vt.versionId)).toBe('pending-review');
    for (const decision of ['approve', 'return'] as const) {
      const r = await s.req('POST', `/api/admin/market/versions/${vt.versionId}/decision`, s.cookies.ta1!, { decision, archiveSha256: vt.sha256, ...(decision === 'return' ? { comment: '合成意见' } : {}) });
      expect(r.statusCode, decision).toBe(404);
    }
    expect(await stateOf('market_versions', vt.versionId)).toBe('pending-review');

    // Platform: p1 imports with p2 as reviewer; p1's decision is refused.
    const nameP = `@msd/p-${uniq()}`;
    const bytes = archiveOf(skillPlugin(nameP));
    const imp = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: nameP, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, bytes);
    expect(imp.statusCode, imp.body).toBe(201);
    const pv = imp.json() as { versionId: string; sha256: string };
    await s.intakeAll();
    const pd = await s.req('POST', `/api/platform/market/versions/${pv.versionId}/decision`, s.cookies.p1!, { decision: 'approve', archiveSha256: pv.sha256 });
    expect(pd.statusCode).toBe(404);
    expect(await stateOf('platform_plugin_versions', pv.versionId)).toBe('pending-review');

    // Fallback: a platform admin who submitted in their own single-admin tenant is never the fallback reviewer, and the
    // fallback decision route refuses the submitter (u0 regains the tenant admin role in U only for this setup).
    const nameU = `@msd/u-${uniq()}`;
    const eu = (await s.req('POST', '/api/admin/market/entries', s.cookies.ua1!, { packageName: nameU, title: '合成插件', description: '' })).json().entryId as string;
    const vu = (await s.upload(`/api/admin/market/entries/${eu}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, archiveOf(skillPlugin(nameU)))).json() as { versionId: string; sha256: string };
    await s.intakeAll();
    const reviewer = (await s.owner.withOwner((tx) => tx.query<{ reviewer_id: string; submitted_by: string }>('select reviewer_id, submitted_by from market_versions where id = $1', [vu.versionId]))).rows[0]!;
    expect(reviewer.reviewer_id).not.toBe(reviewer.submitted_by);
    // The submitter (ua1, a tenant admin, not a platform admin) has no fallback route at all; its tenant decision route refuses too.
    expect((await s.req('POST', `/api/platform/market/tenant-reviews/${vu.versionId}/decision`, s.cookies.ua1!, { decision: 'approve', archiveSha256: vu.sha256 })).statusCode).toBe(403);
    expect((await s.req('POST', `/api/admin/market/versions/${vu.versionId}/decision`, s.cookies.ua1!, { decision: 'approve', archiveSha256: vu.sha256 })).statusCode).toBe(404);
    expect(await stateOf('market_versions', vu.versionId)).toBe('pending-review');
  });
});
