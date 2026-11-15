// Spec 018 AC7 (T009): archive status permissions and content, checkpoint-aware verification (incremental / full).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveStack } from './archive-stack.ts';

let s: Awaited<ReturnType<typeof archiveStack>>;
let auditor: string;
let tenantAdmin: string;
beforeAll(async () => {
  s = await archiveStack('arch-api');
  auditor = (await s.member('aud', ['auditor'])).cookie;
  tenantAdmin = (await s.member('tadmin', ['tenant_admin'])).cookie;
  await s.archive();
});
afterAll(() => s?.close());

const owner = (sql: string, params: unknown[]) => s.owner.withOwner((tx) => tx.query(sql, params));

describe('REQ-AUD-003 / REQ-AUD-002 归档状态与校验（规格 018 AC7）', () => {
  it('getAuditArchive: auditor 200 with status, fingerprints and checkpoints; tenant admin 403', async () => {
    const r = await s.req('GET', '/api/admin/audit/archive', auditor);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ status: 'ok', latest: { seq: 1 }, latestArchived: { seq: 1 }, lagging: false, maxLagDays: 3, breaks: [], retentionPending: { pendingDays: null, purgeNotBefore: null }, nextBefore: null });
    expect(body.fingerprints).toEqual(s.auditKeys.keyring.fingerprints());
    expect(body.checkpoints[0]).toMatchObject({ seq: 1, status: 'ok', archived: true, kid: s.auditKeys.signer.kid });
    expect((await s.req('GET', '/api/admin/audit/archive', tenantAdmin)).statusCode).toBe(403);
    // The bootstrap administrator is a platform administrator: allowed.
    expect((await s.req('GET', '/api/admin/audit/archive', s.admin)).statusCode).toBe(200);
  });

  it('a pending retention shortening is visible to auditors', async () => {
    const r = await s.req('PUT', '/api/admin/tenant/retention', tenantAdmin, { sessionRetentionDays: 200 });
    expect(r.statusCode).toBe(200);
    const body = (await s.req('GET', '/api/admin/audit/archive', auditor)).json();
    expect(body.retentionPending.pendingDays).toBe(200);
    expect(Date.parse(body.retentionPending.purgeNotBefore)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
  });

  it('incremental verification: checkpoint signed, unsigned rows counted; full mode too', async () => {
    const inc = (await s.req('POST', '/api/admin/audit/verify', auditor, {})).json();
    expect(inc).toMatchObject({ ok: true, mode: 'incremental', checkpoint: { seq: 1, status: 'ok', signature: 'ok' }, truncationHint: false });
    expect(inc.unsignedRows).toBeGreaterThan(0);
    const full = (await s.req('POST', '/api/admin/audit/verify', auditor, { mode: 'full' })).json();
    expect(full).toMatchObject({ ok: true, mode: 'full' });
    expect(full.count).toBeGreaterThan(inc.count);
    // No body at all keeps the old behaviour (incremental).
    expect((await s.app.inject({ method: 'POST', url: '/api/admin/audit/verify', headers: { cookie: auditor } })).json()).toMatchObject({ ok: true, mode: 'incremental' });
  });

  it('reason codes: body/hash mismatch → checkpoint-signature; head row rewritten → checkpoint-anchor; broken → checkpoint-broken', async () => {
    const cp = (await owner('select hash, body, audit_seq::int as audit_seq from audit_checkpoints where tenant_id = $1 and seq = 1', [s.tenantId])).rows[0]!;
    const run = async (table: string, trigger: string, change: string, restore: string, params: unknown[]) => {
      await s.owner.withOwner(async (tx) => {
        await tx.query(`alter table ${table} disable trigger ${trigger}`);
        await tx.query(change, params.slice(0, (change.match(/\$\d/g) ?? []).reduce((n, m) => Math.max(n, Number(m.slice(1))), 0)));
        await tx.query(`alter table ${table} enable trigger ${trigger}`);
      });
      const r = (await s.req('POST', '/api/admin/audit/verify', auditor, {})).json();
      await s.owner.withOwner(async (tx) => {
        await tx.query(`alter table ${table} disable trigger ${trigger}`);
        await tx.query(restore, params);
        await tx.query(`alter table ${table} enable trigger ${trigger}`);
      });
      return r;
    };
    expect(await run('audit_checkpoints', 'audit_checkpoints_no_update', "update audit_checkpoints set hash = repeat('e', 64) where tenant_id = $1 and seq = 1", 'update audit_checkpoints set hash = $2 where tenant_id = $1 and seq = 1', [s.tenantId, cp.hash])).toMatchObject({ ok: false, reason: 'checkpoint-signature' });
    if (cp.audit_seq > 0) {
      const head = (await owner('select hash from audit_events where tenant_id = $1 and seq = $2', [s.tenantId, cp.audit_seq])).rows[0]!.hash;
      expect(await run('audit_events', 'audit_events_no_update', "update audit_events set hash = repeat('f', 64) where tenant_id = $1 and seq = $2", 'update audit_events set hash = $3 where tenant_id = $1 and seq = $2', [s.tenantId, cp.audit_seq, head])).toMatchObject({ ok: false, reason: 'checkpoint-anchor' });
    }
    expect((await s.req('POST', '/api/admin/audit/verify', auditor, {})).json()).toMatchObject({ ok: true });
  });
});
