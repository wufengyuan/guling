// Spec 045 T005 (AC14, design 2.6): `searchAudit?category=` — the fixed category table on the server, intersected with
// type, actor and time filters; `data.reencrypted` and look-alike types never match; unknown categories 400; tenant
// admins 403 (separation of duties unchanged). Synthetic audit rows through the server's own audit sink.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
let auditor: string;
beforeAll(async () => {
  s = await marketStack('acat');
  const login = `acat-aud-${randomUUID().slice(0, 6)}`;
  expect((await s.req('POST', '/api/admin/members', s.cookies.p1!, { login, displayName: '审计员（合成）', password: 'market-password-1', tenantRoles: ['auditor'] })).statusCode).toBe(201);
  const code = (await s.owner.withOwner((tx) => tx.query<{ code: string }>('select code from tenants where id = $1', [s.tenantId]))).rows[0]!.code;
  const r = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: code, login, password: 'market-password-1' } });
  auditor = `guling_session=${r.cookies.find((c) => c.name === 'guling_session')!.value}`;
}, 180_000);
afterAll(async () => s?.close());

const TYPES: Record<string, string> = {
  'market.install-created': 'plugin', 'market.row-disabled': 'plugin', 'plugin.approved': 'plugin', 'authoring.trial-added': 'plugin',
  'market.version-decided': 'market', 'market.platform-opened': 'market',
  'data-source.registered': 'data-plugin', 'data-allowlist.changed': 'data-plugin', 'data.called': 'data-plugin', 'data.calling': 'data-plugin', 'data.credential-leak': 'data-plugin',
  'instance.stopped': 'instance', 'workspace.reset': 'instance', 'tenant.personal-settings-changed': 'instance',
  // In no category.
  'data.reencrypted': '', 'tenant.personal-settings-changed-x': '', 'space.config': '', 'marketxinstall-x': '',
};

describe('AC14 审计按类别检索', () => {
  it('REQ-AUD-002 审计检索按类别过滤且与类型和时间筛选取交集', async () => {
    const tag = randomUUID();
    const before = new Date(Date.now() - 1000);
    for (const type of Object.keys(TYPES)) if (type !== 'data.reencrypted') await s.deps.audit.record({ type, tenantId: s.tenantId, actor: s.members.ta1!, target: tag, after: { synthetic: true } });
    // `data.reencrypted` is written only by the table owner (spec 020's backfill, function since dropped): a legacy-shaped row.
    await s.owner.withOwner((tx) => tx.query(`insert into public.audit_events (tenant_id, type, actor, target, payload) values ($1, 'data.reencrypted', 'system', 'sessions.title', '{"after":{"rows":0},"before":null}')`, [s.tenantId]));
    const search = async (q: string, cookie = auditor) => {
      const r = await s.req('GET', `/api/admin/audit?limit=100&from=${encodeURIComponent(before.toISOString())}${q}`, cookie);
      expect(r.statusCode, `${q} ${r.body}`).toBe(200);
      return (r.json() as { type: string; target: string }[]).filter((x) => x.target === tag).map((x) => x.type).toSorted();
    };
    for (const c of ['plugin', 'market', 'data-plugin', 'instance']) {
      expect(await search(`&category=${c}`), c).toEqual(Object.entries(TYPES).filter(([, v]) => v === c).map(([k]) => k).toSorted());
    }
    const any = async (q: string) => ((await s.req('GET', `/api/admin/audit?limit=100&from=${encodeURIComponent(before.toISOString())}${q}`, auditor)).json() as { type: string }[]).map((x) => x.type);
    expect(await any('&type=data.reencrypted')).toContain('data.reencrypted');
    expect(await any('&category=data-plugin')).not.toContain('data.reencrypted');
    // Intersections: with a type prefix, an actor and a time window; disjoint filters give an empty result (not an error).
    expect(await search('&category=data-plugin&type=data.')).toEqual(['data.called', 'data.calling', 'data.credential-leak']);
    expect(await search('&category=market&type=market.install-')).toEqual([]);
    expect(await search(`&category=instance&actor=${s.members.ta1}`)).toEqual(['instance.stopped', 'tenant.personal-settings-changed', 'workspace.reset']);
    expect(await search(`&category=instance&actor=${s.members.ta2}`)).toEqual([]);
    expect(await search(`&category=plugin&to=${encodeURIComponent(before.toISOString())}`)).toEqual([]);
    // The platform admin may search too; a tenant admin may not; an unknown category is 400.
    expect((await search('&category=market', s.cookies.p1!)).length).toBe(2);
    expect((await s.req('GET', '/api/admin/audit?category=market', s.cookies.ta1!)).statusCode).toBe(403);
    expect((await s.req('GET', '/api/admin/audit?category=plugins', auditor)).statusCode).toBe(400);
    expect((await s.req('GET', '/api/admin/audit?category=', auditor)).statusCode).toBe(400);
  });
});
