// Spec 018 AC10 (T009): session retention through the API — permissions, defaults, range, cooling period, audit.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveStack } from './archive-stack.ts';

let s: Awaited<ReturnType<typeof archiveStack>>;
beforeAll(async () => {
  s = await archiveStack('ret-api');
});
afterAll(() => s?.close());

describe('REQ-SES-009 会话保留期接口（规格 018 AC10）', () => {
  it('default null; auditors read, members cannot; only tenant admins write', async () => {
    const auditor = (await s.member('aud', ['auditor'])).cookie;
    const doc = (await s.member('doc')).cookie;
    expect((await s.req('GET', '/api/admin/tenant/retention', s.admin)).json()).toEqual({ sessionRetentionDays: null, pendingDays: null, purgeNotBefore: null });
    expect((await s.req('GET', '/api/admin/tenant/retention', auditor)).statusCode).toBe(200);
    expect((await s.req('GET', '/api/admin/tenant/retention', doc)).statusCode).toBe(403);
    expect((await s.req('PUT', '/api/admin/tenant/retention', auditor, { sessionRetentionDays: 400 })).statusCode).toBe(403);
  });

  it('range 186–3650 or null; the first setting is pending for 7 days; extension applies at once without moving the cooling end', async () => {
    for (const bad of [185, 3651, 200.5]) expect((await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: bad }))).toMatchObject({ statusCode: 400 });
    const first = (await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: 400 })).json();
    expect(first).toMatchObject({ sessionRetentionDays: null, pendingDays: 400 });
    expect(Date.parse(first.purgeNotBefore)).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
    // Make it effective (cooling passed), then extend: immediate, cooling end unchanged.
    await s.owner.withOwner((tx) => tx.query("update tenants set session_purge_not_before = now() - interval '1 minute' where id = $1", [s.tenantId]));
    const effective = (await s.req('GET', '/api/admin/tenant/retention', s.admin)).json();
    expect(effective).toMatchObject({ sessionRetentionDays: 400, pendingDays: null, purgeNotBefore: null });
    expect((await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: 500 })).json()).toMatchObject({ sessionRetentionDays: 500, pendingDays: null });
    const shorter = (await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: 300 })).json();
    expect(shorter).toMatchObject({ sessionRetentionDays: 500, pendingDays: 300 });
    expect((await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: null })).json()).toMatchObject({ sessionRetentionDays: null, pendingDays: null });
    const audits = (await s.owner.withOwner((tx) => tx.query("select actor from audit_events where tenant_id = $1 and type = 'tenant.retention-changed'", [s.tenantId]))).rows;
    expect(audits.length).toBe(4);
  });

  it('an audit failure inside the function is 503 and nothing changes', async () => {
    await s.owner.withOwner((tx) => tx.query("alter table audit_events add constraint tmp_block_ret check (type <> 'tenant.retention-changed') not valid"));
    try {
      expect((await s.req('PUT', '/api/admin/tenant/retention', s.admin, { sessionRetentionDays: 186 })).statusCode).toBe(503);
    } finally {
      await s.owner.withOwner((tx) => tx.query('alter table audit_events drop constraint tmp_block_ret'));
    }
    expect((await s.req('GET', '/api/admin/tenant/retention', s.admin)).json()).toMatchObject({ sessionRetentionDays: null, pendingDays: null });
  });
});
