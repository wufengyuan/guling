// Spec 045 security review M1 (spec 043 revision 2026-11-21): intake records authoring reference rows next to the two
// personal policies, so an authoring instance in a space with a space-scope install, and a reviewer's review trial, both
// reach a successful preparation generation (they failed with `reference-missing` before). Stand-in hosts, the compose
// PostgreSQL. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, KERNEL, marketStack, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
const uniq = () => randomBytes(4).toString('hex');

beforeAll(async () => {
  s = await marketStack('amrows', { authoring: true });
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
