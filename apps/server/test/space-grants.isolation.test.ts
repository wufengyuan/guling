// Spec 017 AC7–AC10 (REQ-TEN-006, NFR-SEC-001, NFR-SEC-003) against the compose PostgreSQL: temporary grants end to end
// (server → data plane PEP → recording connector), database constraints, conditional updates, expiry by database time.
import { localDbConfig } from '@guling/db/local';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '@guling/crypto';
import { Database, PgSpaceGrantStore, PgToolContextSource } from '@guling/db';
import { accessStack, type AccessStack } from './access-stack.ts';

// auth_tool_context belongs to the data plane's role (spec 019).
const dataPlaneDb = new Database(localDbConfig('guling_dataplane'));

let s: AccessStack;
const REASON = '会诊需要查看心内科检验结果，合成理由';
beforeAll(async () => {
  s = await accessStack('grant');
});
afterAll(async () => {
  await dataPlaneDb.close();
  await s?.close();
});
// Each test starts without open grants of its own (a failed test must not cascade).
beforeEach(async () => {
  await s.owner.withOwner((tx) =>
    tx.query(
      "update space_grants set status = 'ended', end_reason = case when starts_at is null then 'withdrawn' else 'revoked' end, ended_at = now() where tenant_id = $1 and status in ('pending', 'approved')",
      [s.tenantId],
    ),
  );
  // …and the daily request limit (5 per member and space) counts from scratch.
  await s.owner.withOwner((tx) =>
    tx.query("update space_grants set requested_at = requested_at - interval '25 hours', request_expires_at = request_expires_at - interval '25 hours' where tenant_id = $1 and status in ('ended', 'rejected')", [s.tenantId]),
  );
});

const request = (cookie: string, over: Record<string, unknown> = {}) => s.req('POST', '/api/space-grants', cookie, { spaceId: s.B, reason: REASON, durationMinutes: 60, ...over });
/** Moves a grant's validity window into the past (as the table owner), keeping the duration constraint. */
const expireGrant = (id: string) =>
  s.owner.withOwner((tx) => tx.query("update space_grants set starts_at = starts_at - interval '2 days', expires_at = expires_at - interval '2 days' where id = $1", [id]));
const check = async (literal: string) => (await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>(`select valid_grant_roles(${literal}) as ok`))).rows[0]!.ok;
const approvedGrant = async () => {
  const g = (await request(s.cookies.x!)).json();
  expect((await s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] })).statusCode).toBe(200);
  return g.id as string;
};
const grantRow = async (id: string) => (await s.owner.withOwner((tx) => tx.query<{ status: string; end_reason: string | null }>('select status, end_reason from space_grants where id = $1', [id]))).rows[0]!;
const unrevoked = async (memberId: string, spaceId: string) =>
  Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*) as n from kernel_credentials where member_id = $1 and space_id = $2 and revoked_at is null', [memberId, spaceId]))).rows[0]!.n);

describe('REQ-TEN-006 数据库约束与列权限（规格 017 迁移 0015）', () => {
  it('REQ-TEN-006 valid_grant_roles: an allow rule on format and count, privileged roles excluded, NULL elements refused', async () => {
    expect(await check("'{doctor,nurse}'::text[]")).toBe(true);
    for (const bad of ["array['doctor', null]::text[]", "'{}'::text[]", `'{${Array.from({ length: 9 }, (_, i) => `r${i}x`).join(',')}}'::text[]`, "'{{doctor},{nurse}}'::text[]", "'{space_owner}'::text[]", "'{developer}'::text[]", "'{Doctor}'::text[]", 'null::text[]']) {
      expect(await check(bad), bad).toBe(false);
    }
  });

  it('REQ-TEN-006 constraints refuse privileged or malformed roles, self-approval, a window that does not match the duration', async () => {
    const insert = (cols: string, values: string) =>
      s.db.withTenant(s.tenantId, (tx) => tx.query(`insert into space_grants (id, tenant_id, space_id, member_id, reason_enc, duration_minutes, ${cols}) values (gen_random_uuid(), $1, $2, $3, decode(repeat('01', 40), 'hex'), 60, ${values})`, [s.tenantId, s.B, s.ids.y]));
    const approved = (roles: string, decidedBy = '$3', window = "now(), now() + interval '60 minutes'") => insert('status, roles, decided_by, decided_at, starts_at, expires_at', `'approved', ${roles}, ${decidedBy}, now(), ${window}`);
    for (const roles of ["'{space_owner}'", "'{developer}'", "'{Doctor}'", "array['nurse', null]::text[]", "'{}'"]) await expect(approved(roles, `'${s.ids.ob}'`), roles).rejects.toMatchObject({ code: '23514' });
    await expect(approved("'{nurse}'")).rejects.toMatchObject({ code: '23514' }); // decided_by = member_id
    await expect(approved("'{nurse}'", `'${s.ids.ob}'`, "now(), now() + interval '61 minutes'")).rejects.toMatchObject({ code: '23514' });
    await expect(insert('status', "'approved'")).rejects.toMatchObject({ code: '23514' });
    await expect(s.db.withTenant(s.tenantId, (tx) => tx.query("insert into space_grants (id, tenant_id, space_id, member_id, reason_enc, duration_minutes) values (gen_random_uuid(), $1, $2, $3, decode(repeat('01', 40), 'hex'), 14)", [s.tenantId, s.B, s.ids.y]))).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-TEN-006 the application role cannot update the reason, duration or member, cannot delete, and sees only its tenant', async () => {
    const r = await request(s.cookies.y!);
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id as string;
    for (const sql of ["update space_grants set reason_enc = decode(repeat('01', 40), 'hex') where id = $1", 'update space_grants set duration_minutes = 4320 where id = $1', 'update space_grants set member_id = member_id where id = $1', 'delete from space_grants where id = $1']) {
      await expect(s.db.withTenant(s.tenantId, (tx) => tx.query(sql.replace("'x'.repeat(20)", "'xxxxxxxxxxxxxxxxxxxx'"), [id]))).rejects.toMatchObject({ code: '42501' });
    }
    expect((await s.db.withTenant(s.otherTenantId, (tx) => tx.query('select 1 from space_grants where id = $1', [id]))).rows).toEqual([]);
    expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.y!)).statusCode).toBe(204);
  });
});

describe('REQ-TEN-006 申请与审批（规格 017 AC7/AC8）', () => {
  it('REQ-TEN-006 grantable spaces list only opted-in spaces with an owner where the member is not a member; others are 404', async () => {
    const list = (await s.req('GET', '/api/space-grants/spaces', s.cookies.x!)).json() as { id: string; name: string }[];
    expect(list.map((x) => x.id)).toEqual([s.B]);
    expect((await request(s.cookies.ob!)).json().code).toBe('already-member');
    expect((await request(s.cookies.ob!, { spaceId: s.A })).statusCode).toBe(404); // A has grantRequestsAllowed off
    expect((await request(s.cookies.x!, { spaceId: s.A })).statusCode).toBe(404); // not opted in: no hint that x is a member
    expect((await request(s.cookies.x!, { spaceId: s.ids.otherSpace })).statusCode).toBe(404); // another tenant's space
    const leaked = await request(s.cookies.x!, { reason: '会诊病人身份证 11010519900307001X 合成' });
    expect([leaked.statusCode, leaked.json().code]).toEqual([400, 'reason-has-identifier']);
    expect(leaked.body).not.toContain('11010519900307001X');
    expect(s.logs.join('\n')).not.toContain('11010519900307001X');
  });

  it('REQ-TEN-006 concurrent decisions succeed exactly once; non-owners (tenant admin included) get 404; other tenants 404', async () => {
    const g = (await request(s.cookies.x!)).json();
    for (const cookie of [s.cookies.admin!, s.cookies.oa!, s.cookies.y!, s.cookies.x!, s.cookies.aud!, s.cookies.otherAdmin!]) {
      expect((await s.req('POST', `/api/space-grants/${g.id}/decision`, cookie, { action: 'reject' })).statusCode).toBe(404);
    }
    const bad = await s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['developer'] });
    expect(bad.statusCode).toBe(400);
    const results = await Promise.all([
      s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] }),
      s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob2!, { action: 'approve', roles: ['nurse'] }),
    ]);
    expect(results.map((r) => r.statusCode).toSorted()).toEqual([200, 409]);
    const approved = results.find((r) => r.statusCode === 200)!.json();
    expect(approved).toMatchObject({ status: 'approved', roles: ['nurse'], reason: REASON });
    expect(new Date(approved.expiresAt).getTime() - new Date(approved.startsAt).getTime()).toBe(60 * 60_000);
    expect((await s.audits('space-grant.approved')).at(-1)).toMatchObject({ target: g.id, after: { roles: ['nurse'] } });
    expect(JSON.stringify(await s.audits('space-grant.requested'))).not.toContain(REASON);
    // The repository re-checks the owner inside the statement: a non-owner decider changes nothing.
    const g2 = (await request(s.cookies.y!)).json();
    expect(await new PgSpaceGrantStore(s.db, s.columns).decide(s.tenantId, g2.id, s.ids.oa!, 'approve', ['nurse'])).toBeUndefined();
    expect((await grantRow(g2.id)).status).toBe('pending');
    // Tenant admin: metadata only (no reason) in the managed view.
    const managed = (await s.req('GET', '/api/space-grants?view=managed', s.cookies.admin!)).json() as { id: string; reason: string | null }[];
    expect(managed.find((x) => x.id === g.id)!.reason).toBeNull();
    const ownerView = (await s.req('GET', '/api/space-grants?view=managed&status=pending', s.cookies.ob!)).json() as { id: string; reason: string; grantableRoles: string[] }[];
    expect(ownerView.find((x) => x.id === g2.id)).toMatchObject({ reason: REASON, grantableRoles: ['doctor', 'member', 'nurse'] });
    expect((await s.req('POST', `/api/space-grants/${g2.id}/revoke`, s.cookies.y!)).statusCode).toBe(204);
    expect((await s.req('POST', `/api/space-grants/${g.id}/revoke`, s.cookies.admin!)).statusCode).toBe(204);
  });
});

describe('NFR-SEC-001 授权的效果与同租户隔离（规格 017 AC9）', () => {
  it('NFR-SEC-001 before approval: no entry, no tools; after: session, grant roles on the allowlist, default scope; others unaffected', async () => {
    expect((await s.req('PUT', '/api/me/space', s.cookies.x!, { spaceId: s.B })).statusCode).toBe(403);
    expect((await s.req('POST', '/api/sessions', s.cookies.x!, { spaceId: s.B, purpose: 'clinical' })).statusCode).toBe(403);
    const inA = await s.session(s.cookies.x!, s.A);
    const credentialA = await s.deps.credentials.issue({ tenantId: s.tenantId, memberId: s.ids.x!, spaceId: s.A, sessionId: inA.id, instanceId: inA.instanceId, parentSessionId: null });
    const lookup = new PgToolContextSource(dataPlaneDb);
    const beforeA = await lookup.lookup(sha256Hex(credentialA));

    const g = (await request(s.cookies.x!)).json();
    expect((await s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] })).statusCode).toBe(200);
    const me = (await s.req('GET', '/api/me', s.cookies.x!)).json();
    const item = me.spaces.find((x: { id: string }) => x.id === s.B);
    expect(item).toMatchObject({ roles: ['nurse'], defaultPurpose: 'clinical', defaultScope: 'own' });
    expect(item.grantExpiresAt).not.toBeNull();
    expect(me.spaces.find((x: { id: string }) => x.id === s.A).grantExpiresAt).toBeNull();
    expect((await s.req('PUT', '/api/me/space', s.cookies.x!, { spaceId: s.B })).statusCode).toBe(204);
    const inB = await s.session(s.cookies.x!, s.B);
    // Grant roles on the allowlist: nurse may use rec_rows, not rec_l3.
    expect(JSON.parse((await s.call(s.cookies.x!, inB.id, 'rec_rows'))!)).toMatchObject({ scope: 'own', rows: 4 });
    const l3Before = s.seen.filter((c) => c.tool === 'l3').length;
    expect(String(await s.call(s.cookies.x!, inB.id, 'rec_l3'))).not.toContain('合成姓名甲');
    expect(s.seen.filter((c) => c.tool === 'l3').length).toBe(l3Before);
    const audits = await s.toolAudits(inB.id);
    expect(audits[0]).toMatchObject({ tool: 'rec_rows', decision: 'allow', scope: 'own', policy: 2, grantId: g.id });
    expect(audits[0]).not.toHaveProperty('breakGlassId');
    // A grant session cannot start break-glass.
    await s.setConfig(s.B, { breakGlassMaxMinutes: 30 });
    const bg = await s.req('POST', `/api/sessions/${inB.id}/break-glass`, s.cookies.x!, { reason: '急诊抢救需要全部患者，合成理由', minutes: 10 });
    expect([bg.statusCode, bg.json().code]).toEqual([403, 'break-glass-grant-only']);
    await s.setConfig(s.B, { breakGlassMaxMinutes: 0 });
    // Same tenant isolation: the grant to B does not change x's credential in A, nor y's access to B.
    expect(await lookup.lookup(sha256Hex(credentialA))).toEqual(beforeA);
    expect((await s.req('POST', '/api/sessions', s.cookies.y!, { spaceId: s.B, purpose: 'clinical' })).statusCode).toBe(403);
    // The one-round-trip context and the slow path agree.
    const credentialB = await s.deps.credentials.issue({ tenantId: s.tenantId, memberId: s.ids.x!, spaceId: s.B, sessionId: inB.id, instanceId: inB.instanceId, parentSessionId: null });
    const fast = (await lookup.lookup(sha256Hex(credentialB)))!;
    const p = await s.deps.tenancy.principal(s.tenantId, s.ids.x!);
    expect([fast.spaceRoles, fast.grantId, fast.regularMember]).toEqual([p.spaceRoles.get(s.B), p.spaceGrants!.get(s.B)!.grantId, p.memberships!.has(s.B)]);
    expect(fast.regularMember).toBe(false);

    // AC10: expiry by database time takes effect on the next request, before any sweep.
    await expireGrant(g.id);
    // The kernel's next tool call with the session credential is refused (sending a message is refused already).
    expect(await s.bus.dp.bus.call(inB.instanceId, credentialB, 'rec_rows', {})).toEqual({ isError: true, text: '身份校验失败' });
    expect((await s.req('POST', `/api/sessions/${inB.id}/messages`, s.cookies.x!, { text: '继续' })).statusCode).toBe(403);
    expect((await s.req('GET', `/api/sessions/${inB.id}`, s.cookies.x!)).statusCode).toBe(403);
    expect((await s.req('POST', '/api/sessions', s.cookies.x!, { spaceId: s.B, purpose: 'clinical' })).statusCode).toBe(403);
    expect(await lookup.lookup(sha256Hex(credentialB))).toBeUndefined();
    // The sweep then ends it, revokes the credentials in B and closes exactly those sessions (not x's session in A).
    expect(await s.deps.access.grants.sweep()).toBeGreaterThanOrEqual(1);
    expect(await grantRow(g.id)).toEqual({ status: 'ended', end_reason: 'expired' });
    expect(await unrevoked(s.ids.x!, s.B)).toBe(0);
    await expect.poll(async () => (await s.eventsOf(inB.id)).map((e) => e.type)).toContain('session.closed');
    expect((await s.eventsOf(inA.id)).map((e) => e.type)).not.toContain('session.closed');
    expect((await s.audits('space-grant.expired')).at(-1)).toMatchObject({ actor: 'system', target: g.id });
    expect((await s.req('DELETE', `/api/sessions/${inA.id}`, s.cookies.x!)).statusCode).toBe(204);
  });

  it('REQ-TEN-006 a write to-do created during the grant fails its pre-check after expiry (not executed)', async () => {
    const g = (await request(s.cookies.x!)).json();
    await s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] });
    const inB = await s.session(s.cookies.x!, s.B);
    expect(await s.call(s.cookies.x!, inB.id, 'rec_note_save', { text: '合成备注' })).toContain('已提交审批');
    const approvalId = (await s.toolAudits(inB.id)).at(-1)!.approvalId as string;
    expect((await s.toolAudits(inB.id)).at(-1)).toMatchObject({ decision: 'needs_approval', scope: 'own', grantId: g.id });
    await s.owner.withOwner((tx) => tx.query("update tool_writes set status = 'approved' where approval_id = $1", [approvalId]));
    await expireGrant(g.id);
    const before = s.seen.filter((c) => c.tool === 'note_save').length;
    expect(await s.bus.dp.bus.executeWrite(s.tenantId, approvalId)).toEqual({ status: 'failed', text: '执行前校验未通过，未执行' });
    expect(s.seen.filter((c) => c.tool === 'note_save').length).toBe(before);
    expect((await s.audits('tool.write-started')).at(-1)).toMatchObject({ target: approvalId, after: { policy: 2 } });
    await s.deps.access.grants.sweep();
  });
});

describe('REQ-TEN-006 申请频率与会话清扫（安全审查 L4、L5）', () => {
  it('REQ-TEN-006 at most five requests per member and space in 24 hours, also when sent concurrently; the excess → 429 and limit-hit', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => request(s.cookies.y!)));
    // One can be pending at a time (409 grant-exists), so withdraw and retry sequentially as well.
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    let created = 1;
    let limited = 0;
    for (let i = 0; i < 6; i++) {
      const open = ((await s.req('GET', '/api/space-grants?view=mine&status=pending', s.cookies.y!)).json() as { id: string }[])[0];
      if (open) await s.req('POST', `/api/space-grants/${open.id}/revoke`, s.cookies.y!);
      const r = await request(s.cookies.y!);
      if (r.statusCode === 201) created++;
      else if (r.statusCode === 429) {
        expect(r.json().code).toBe('grant-rate-limited');
        limited++;
      }
    }
    expect([created, limited]).toEqual([5, 2]);
    expect((await s.audits('space-grant.limit-hit')).at(-1)).toMatchObject({ actor: s.ids.y, target: s.B, after: { spaceId: s.B, limit: 5 } });
    const count = Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>("select count(*) as n from space_grants where member_id = $1 and requested_at > now() - interval '24 hours'", [s.ids.y]))).rows[0]!.n);
    expect(count).toBe(5);
  });

  it('REQ-TEN-006 the session sweeper closes sessions of members who can no longer enter the space (no grant sweep needed)', async () => {
    const id = await approvedGrant();
    const inB = await s.session(s.cookies.x!, s.B);
    await expireGrant(id);
    // Other test runs may have left due sessions in the shared database: sweep until ours is reached.
    await expect.poll(async () => (await s.deps.sessions.sweep(1000), (await s.eventsOf(inB.id)).map((e) => e.type)), { timeout: 30_000 }).toContain('session.closed');
    expect(await grantRow(id)).toEqual({ status: 'approved', end_reason: null }); // the grant sweep has not run
    // A membership removed directly: the session in that space is closed too.
    const m = await s.req('POST', '/api/admin/members', s.cookies.admin!, { login: `gone-${crypto.randomUUID().slice(0, 6)}`, displayName: '合成离开者', password: 'member-password-1' });
    const gone = m.json();
    await s.req('PUT', `/api/admin/spaces/${s.A}/members/${gone.id}`, s.cookies.admin!, { roles: ['member'] });
    const cookie = await s.login(gone.login);
    const inA = await s.session(cookie, s.A);
    await s.owner.withOwner((tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [s.A, gone.id]));
    await expect.poll(async () => (await s.deps.sessions.sweep(1000), (await s.eventsOf(inA.id)).map((e) => e.type)), { timeout: 30_000 }).toContain('session.closed');
  });
});

describe('REQ-TEN-006 结束、收回与取代（规格 017 AC10）', () => {

  it('REQ-TEN-006 relinquish takes effect even when its audit fails (alert); withdraw of a pending request too', async () => {
    const id = await approvedGrant();
    const inB = await s.session(s.cookies.x!, s.B);
    s.failAudit.add('space-grant.withdrawn');
    try {
      expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.x!)).statusCode).toBe(204);
      expect(await grantRow(id)).toEqual({ status: 'ended', end_reason: 'relinquished' });
      expect(await unrevoked(s.ids.x!, s.B)).toBe(0);
      await expect.poll(async () => (await s.eventsOf(inB.id)).map((e) => e.type)).toContain('session.closed');
      expect(s.logs.some((l) => l.includes('audit.write-failed') && l.includes('space-grant.withdrawn'))).toBe(true);
      const pending = (await request(s.cookies.x!)).json();
      expect((await s.req('POST', `/api/space-grants/${pending.id}/revoke`, s.cookies.x!)).statusCode).toBe(204);
      expect(await grantRow(pending.id)).toEqual({ status: 'ended', end_reason: 'withdrawn' });
    } finally {
      s.failAudit.delete('space-grant.withdrawn');
    }
    expect((await s.audits('space-grant.withdrawn')).map((a) => a.after.endReason)).toContain('withdrawn');
  });

  it('REQ-TEN-006 an owner revoke whose audit fails is 503 and the grant stays valid; then succeeds; others 404', async () => {
    const id = await approvedGrant();
    expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.y!)).statusCode).toBe(404);
    s.failAudit.add('space-grant.revoked');
    try {
      expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.ob!)).statusCode).toBe(503);
      expect((await grantRow(id)).status).toBe('approved');
    } finally {
      s.failAudit.delete('space-grant.revoked');
    }
    expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.ob!)).statusCode).toBe(204);
    expect(await grantRow(id)).toEqual({ status: 'ended', end_reason: 'revoked' });
    expect((await s.audits('space-grant.revoked')).at(-1)).toMatchObject({ actor: s.ids.ob, target: id, after: { by: 'owner' } });
    expect((await s.req('POST', `/api/space-grants/${id}/revoke`, s.cookies.ob!)).statusCode).toBe(409);
  });

  it('REQ-TEN-006 a stale request ends by the sweep (request-expired)', async () => {
    const g = (await request(s.cookies.y!)).json();
    await s.owner.withOwner((tx) => tx.query("update space_grants set requested_at = requested_at - interval '25 hours', request_expires_at = request_expires_at - interval '25 hours' where id = $1", [g.id]));
    expect((await s.req('POST', `/api/space-grants/${g.id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] })).statusCode).toBe(409);
    await s.deps.access.grants.sweep();
    expect(await grantRow(g.id)).toEqual({ status: 'ended', end_reason: 'request-expired' });
  });

  it('REQ-TEN-006 membership supersedes the grant in the same transaction (audited); credentials are not revoked', async () => {
    const id = await approvedGrant();
    const inB = await s.session(s.cookies.x!, s.B);
    expect((await s.req('PUT', `/api/admin/spaces/${s.B}/members/${s.ids.x}`, s.cookies.ob!, { roles: ['nurse'] })).statusCode).toBe(200);
    expect(await grantRow(id)).toEqual({ status: 'ended', end_reason: 'superseded' });
    expect((await s.audits('space-grant.superseded')).at(-1)).toMatchObject({ actor: s.ids.ob, target: id });
    expect(await unrevoked(s.ids.x!, s.B)).toBeGreaterThan(0);
    expect(JSON.parse((await s.call(s.cookies.x!, inB.id, 'rec_rows'))!)).toMatchObject({ scope: 'own' });
    await s.req('DELETE', `/api/sessions/${inB.id}`, s.cookies.x!);
  });
});
