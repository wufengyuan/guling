// Spec 017 AC7–AC10 (REQ-TEN-006, REQ-APR-001, REQ-AUD-001): temporary grants against an in-memory store that mimics
// the conditional SQL (the real statements are covered by apps/server/test/space-grants.isolation.test.ts).
import { describe, expect, it } from 'vitest';
import { DomainError, SpaceGrantService, grantableRolesOf, type AuditEvent, type Principal, type SpaceGrantEndReason, type SpaceGrantRecord, type SpaceGrantStatus, type SpaceGrantStore } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ALICE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BOB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ADMIN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const principal = (memberId: string, spaces: Record<string, string[]> = {}, tenantRoles: string[] = []): Principal => ({
  tenantId: T,
  memberId,
  platformAdmin: false,
  tenantRoles,
  spaceRoles: new Map(Object.entries(spaces)),
  memberships: new Set(Object.keys(spaces)),
  spaceGrants: new Map(),
});
const owner = principal(OWNER, { [S]: ['space_owner'] });
const alice = principal(ALICE);
const bob = principal(BOB);
const admin = principal(ADMIN, {}, ['tenant_admin']);

class MemoryGrants implements SpaceGrantStore {
  rows = new Map<string, SpaceGrantRecord>();
  owners = new Set([OWNER]);
  members = new Set<string>([OWNER]);
  now = Date.now();
  private next = 0;
  async lockAndCountRecent(_t: string, spaceId: string, memberId: string) {
    return [...this.rows.values()].filter((r) => r.spaceId === spaceId && r.memberId === memberId && r.requestedAt.getTime() > this.now - 24 * 3600_000).length;
  }
  async insert(tenantId: string, g: { spaceId: string; memberId: string; reason: string; durationMinutes: number }) {
    if ([...this.rows.values()].some((r) => r.spaceId === g.spaceId && r.memberId === g.memberId && (r.status === 'pending' || r.status === 'approved'))) return 'exists' as const;
    const id = `00000000-0000-4000-8000-${String(++this.next).padStart(12, '0')}`;
    const at = new Date(this.now);
    const r: SpaceGrantRecord = { id, tenantId, spaceId: g.spaceId, spaceName: '心内科', memberId: g.memberId, memberLogin: 'x', memberDisplayName: 'X', reason: g.reason, durationMinutes: g.durationMinutes, status: 'pending', endReason: null, roles: null, requestedAt: at, requestExpiresAt: new Date(this.now + 24 * 3600_000), decidedBy: null, decidedAt: null, startsAt: null, expiresAt: null, endedAt: null, requestExpired: false };
    this.rows.set(id, r);
    return { ...r };
  }
  async get(_t: string, id: string) {
    const r = this.rows.get(id);
    return r && { ...r, requestExpired: r.status === 'pending' && r.requestExpiresAt.getTime() <= this.now };
  }
  async listForMember(_t: string, memberId: string, status?: SpaceGrantStatus) {
    return [...this.rows.values()].filter((r) => r.memberId === memberId && (status === undefined || r.status === status));
  }
  async listManaged(_t: string, spaceIds: readonly string[] | 'all', status?: SpaceGrantStatus) {
    return [...this.rows.values()].filter((r) => (spaceIds === 'all' || spaceIds.includes(r.spaceId)) && (status === undefined || r.status === status));
  }
  async decide(_t: string, id: string, deciderId: string, action: 'approve' | 'reject', roles: readonly string[] | null) {
    const r = this.rows.get(id);
    if (r === undefined || r.status !== 'pending' || r.requestExpiresAt.getTime() <= this.now || deciderId === r.memberId || !this.owners.has(deciderId) || this.members.has(r.memberId)) return undefined;
    Object.assign(r, action === 'approve' ? { status: 'approved', roles: [...roles!], startsAt: new Date(this.now), expiresAt: new Date(this.now + r.durationMinutes * 60_000) } : { status: 'rejected' });
    Object.assign(r, { decidedBy: deciderId, decidedAt: new Date(this.now) });
    return { ...r };
  }
  async end(_t: string, id: string, from: readonly SpaceGrantStatus[], endReason: SpaceGrantEndReason, _by: string | null) {
    const r = this.rows.get(id);
    if (r === undefined || !from.includes(r.status)) return undefined;
    if (endReason === 'expired' && r.expiresAt!.getTime() > this.now) return undefined;
    if (endReason === 'request-expired' && r.requestExpiresAt.getTime() > this.now) return undefined;
    Object.assign(r, { status: 'ended', endReason, endedAt: new Date(this.now) });
    return { memberId: r.memberId, spaceId: r.spaceId };
  }
  async endActiveFor(_t: string, spaceId: string, memberId: string, endReason: 'superseded') {
    const out: { id: string }[] = [];
    for (const r of this.rows.values()) if (r.spaceId === spaceId && r.memberId === memberId && (r.status === 'pending' || r.status === 'approved')) {
      Object.assign(r, { status: 'ended', endReason, endedAt: new Date(this.now) });
      out.push({ id: r.id });
    }
    return out;
  }
  async grantableSpaces() {
    return [{ id: S, name: '心内科' }];
  }
}

function setup(o: { grantRequestsAllowed?: boolean; auditFails?: (e: AuditEvent) => boolean; spaceStatus?: 'active' | 'disabled' } = {}) {
  const store = new MemoryGrants();
  const audits: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  const revoked: string[][] = [];
  const closed: string[][] = [];
  const signals: string[] = [];
  const credentialSessions = ['s-1', 's-2'];
  // Mimics the ambient transaction: a thrown error restores the rows.
  const tx = {
    inTenant: async <R>(_t: string, fn: () => Promise<R>) => {
      const snapshot = new Map([...store.rows].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn();
      } catch (error) {
        store.rows = snapshot;
        throw error;
      }
    },
  };
  const svc = new SpaceGrantService({
    store,
    spaces: { getSpace: async (_t, id) => (id === S ? { id: S, tenantId: T, name: '心内科', status: o.spaceStatus ?? 'active', configRevision: 1 } : undefined) },
    configs: { read: async (_t, id) => (id === S ? { raw: { toolAllowlist: { doctor: ['his_q'], nurse: ['his_q'], space_owner: ['his_q'], developer: ['his_q'] }, grantRequestsAllowed: o.grantRequestsAllowed ?? true }, revision: 1 } : undefined) },
    credentials: {
      revokeForMemberSpace: async (_t, m, s) => {
        revoked.push([m, s]);
        return credentialSessions;
      },
    },
    sessions: { closeSessions: async (_t, ids) => (closed.push([...ids]), ids.length) },
    owners: { spaceOwners: async () => [...store.owners] },
    notifier: { grantChanged: async (_t, s, m) => void signals.push(`${s}:${m}`) },
    sweepSource: { toExpire: async () => [...store.rows.values()].filter((r) => (r.status === 'approved' && r.expiresAt!.getTime() <= store.now) || (r.status === 'pending' && r.requestExpiresAt.getTime() <= store.now)).map((r) => ({ tenantId: T, id: r.id, kind: r.status === 'approved' ? ('expired' as const) : ('request-expired' as const) })) },
    audit: {
      record: (e) => {
        if (o.auditFails?.(e)) throw new DomainError('unavailable', '审计暂不可用');
        audits.push(e);
      },
    },
    tx,
    log: (e) => void logs.push(e),
  });
  return { svc, store, audits, logs, revoked, closed, signals };
}

const REASON = '会诊需要查看检验结果，合成理由';
const request = (s: ReturnType<typeof setup>, p = alice, over: Partial<{ reason: string; durationMinutes: number; spaceId: string }> = {}) => s.svc.request(p, { spaceId: S, reason: REASON, durationMinutes: 60, ...over });

describe('REQ-TEN-006 临时授权申请（规格 017 AC7）', () => {
  it('REQ-TEN-006 a request is stored with its audit, the owners and the requester are signalled', async () => {
    const s = setup();
    const g = await request(s);
    expect(g).toMatchObject({ status: 'pending', reason: REASON, spaceId: S, memberId: ALICE });
    expect(s.audits).toEqual([expect.objectContaining({ type: 'space-grant.requested', actor: ALICE, target: g.id, after: { spaceId: S, durationMinutes: 60 } })]);
    expect(JSON.stringify(s.audits)).not.toContain(REASON);
    expect(s.signals).toEqual([`${S}:${ALICE}`]);
  });

  it('REQ-TEN-006 duration and reason rules; an identifier in the reason is refused without echoing it', async () => {
    const s = setup();
    for (const durationMinutes of [14, 4321, 30.5]) await expect(request(s, alice, { durationMinutes })).rejects.toMatchObject({ status: 400 });
    for (const reason of ['太短了', 'x'.repeat(501)]) await expect(request(s, alice, { reason })).rejects.toMatchObject({ status: 400 });
    for (const reason of ['会诊：身份证 11010519900307001X 的病人', '请联系 13800000000 会诊病人', '会诊 病历号: SYN12345 的病人']) {
      const error = await request(s, alice, { reason }).catch((e: unknown) => e as DomainError);
      expect(error).toMatchObject({ status: 400, publicCode: 'reason-has-identifier' });
      expect((error as DomainError).message).not.toMatch(/11010519900307001X|13800000000|SYN12345/);
    }
    expect(s.store.rows.size).toBe(0);
  });

  it('REQ-TEN-006 a space without grantRequestsAllowed, a disabled or an unknown space is 404', async () => {
    await expect(request(setup({ grantRequestsAllowed: false }))).rejects.toMatchObject({ status: 404 });
    await expect(request(setup({ spaceStatus: 'disabled' }))).rejects.toMatchObject({ status: 404 });
    await expect(request(setup(), alice, { spaceId: '99999999-9999-4999-8999-999999999999' })).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-TEN-006 already a member (409 already-member); no other active owner (409 grant-no-owner); duplicate (409 grant-exists)', async () => {
    const s = setup();
    await expect(request(s, owner)).rejects.toMatchObject({ status: 409, publicCode: 'already-member' });
    // Unknown membership counts as membership (fail closed).
    await expect(request(s, { ...alice, memberships: undefined })).rejects.toMatchObject({ publicCode: 'already-member' });
    await request(s);
    await expect(request(s)).rejects.toMatchObject({ status: 409, publicCode: 'grant-exists' });
    s.store.owners.clear();
    await expect(request(s, bob)).rejects.toMatchObject({ status: 409, publicCode: 'grant-no-owner' });
  });

  it('REQ-TEN-006 at most five requests per member and space in 24 hours: the sixth → 429 with a limit-hit audit (alert if it fails)', async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) await s.svc.revoke(alice, (await request(s)).id);
    await expect(request(s)).rejects.toMatchObject({ status: 429, publicCode: 'grant-rate-limited' });
    expect(s.audits.at(-1)).toMatchObject({ type: 'space-grant.limit-hit', actor: ALICE, after: { spaceId: S, limit: 5 } });
    expect([...s.store.rows.values()]).toHaveLength(5);
    const failing = setup({ auditFails: (e) => e.type === 'space-grant.limit-hit' });
    failing.store.rows = s.store.rows;
    await expect(request(failing)).rejects.toMatchObject({ status: 429 });
    expect(failing.logs).toContainEqual(expect.objectContaining({ level: 'alert', auditType: 'space-grant.limit-hit' }));
    s.store.now += 24 * 3600_000 + 1;
    await expect(request(s)).resolves.toMatchObject({ status: 'pending' });
  });

  it('REQ-TEN-006 an audit failure → 503 and no request left', async () => {
    const s = setup({ auditFails: (e) => e.type === 'space-grant.requested' });
    await expect(request(s)).rejects.toMatchObject({ status: 503 });
    expect(s.store.rows.size).toBe(0);
  });
});

describe('REQ-TEN-006 审批（规格 017 AC8）', () => {
  it('REQ-TEN-006 the owner approves with grantable roles; times come from the store; audited', async () => {
    const s = setup();
    const g = await request(s);
    const d = await s.svc.decide(owner, g.id, { action: 'approve', roles: ['doctor'] });
    expect(d).toMatchObject({ status: 'approved', roles: ['doctor'] });
    expect(d.expiresAt!.getTime() - d.startsAt!.getTime()).toBe(60 * 60_000);
    expect(s.audits.at(-1)).toMatchObject({ type: 'space-grant.approved', actor: OWNER, target: g.id, after: { roles: ['doctor'] } });
  });

  it('REQ-TEN-006 non-owners — tenant admin, requester, other member, other space — get 404', async () => {
    const s = setup();
    const g = await request(s);
    for (const p of [admin, alice, bob, principal(BOB, { '44444444-4444-4444-8444-444444444444': ['space_owner'] })]) await expect(s.svc.decide(p, g.id, { action: 'reject' })).rejects.toMatchObject({ status: 404 });
    await expect(s.svc.decide(owner, '99999999-9999-4999-8999-999999999999', { action: 'reject' })).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-TEN-006 grantable roles: allowlist keys minus space_owner and developer; 1–8 roles', async () => {
    expect(grantableRolesOf({ doctor: [], nurse: [], space_owner: [], developer: [], Bad: [] })).toEqual(['doctor', 'nurse']);
    const s = setup();
    const g = await request(s);
    for (const roles of [[], ['space_owner'], ['developer'], ['pharmacist'], ['doctor', 'doctor'], Array.from({ length: 9 }, () => 'doctor')]) {
      await expect(s.svc.decide(owner, g.id, { action: 'approve', roles })).rejects.toMatchObject({ status: 400 });
    }
    await expect(s.svc.decide(owner, g.id, { action: 'approve' })).rejects.toMatchObject({ status: 400 });
    await expect(s.svc.decide(owner, g.id, { action: 'reject', roles: ['doctor'] })).rejects.toMatchObject({ status: 400 });
    expect((await s.store.get(T, g.id))!.status).toBe('pending');
  });

  it('REQ-TEN-006 only pending and not expired; the requester became a member meanwhile → 409', async () => {
    const s = setup();
    const g = await request(s);
    await s.svc.decide(owner, g.id, { action: 'reject' });
    await expect(s.svc.decide(owner, g.id, { action: 'reject' })).rejects.toMatchObject({ status: 409 });
    const s2 = setup();
    const g2 = await request(s2);
    s2.store.now += 25 * 3600_000;
    await expect(s2.svc.decide(owner, g2.id, { action: 'approve', roles: ['doctor'] })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('过期') });
    const s3 = setup();
    const g3 = await request(s3);
    s3.store.members.add(ALICE);
    await expect(s3.svc.decide(owner, g3.id, { action: 'approve', roles: ['doctor'] })).rejects.toMatchObject({ status: 409 });
  });

  it('REQ-TEN-006 an audit failure → 503 and the decision does not take effect', async () => {
    const s = setup({ auditFails: (e) => e.type === 'space-grant.approved' });
    const g = await request(s);
    await expect(s.svc.decide(owner, g.id, { action: 'approve', roles: ['doctor'] })).rejects.toMatchObject({ status: 503 });
    expect((await s.store.get(T, g.id))!.status).toBe('pending');
  });

  it('REQ-TEN-006 lists: mine (with reason), managed for owners (reason, grantable roles), admins see metadata only', async () => {
    const s = setup();
    await request(s);
    expect((await s.svc.list(alice, 'mine'))[0]).toMatchObject({ reason: REASON });
    expect((await s.svc.list(owner, 'managed'))[0]).toMatchObject({ reason: REASON, grantableRoles: ['doctor', 'nurse'] });
    const adminView = (await s.svc.list(admin, 'managed'))[0]!;
    expect(adminView.reason).toBeNull();
    expect(adminView).not.toHaveProperty('grantableRoles');
    expect(await s.svc.list(bob, 'managed')).toEqual([]);
    expect(await s.svc.list(bob, 'mine')).toEqual([]);
  });
});

const approved = async (s: ReturnType<typeof setup>) => {
  const g = await request(s);
  await s.svc.decide(owner, g.id, { action: 'approve', roles: ['doctor'] });
  return g.id;
};

describe('REQ-TEN-006 结束、收回与取代（规格 017 AC10）', () => {

  it('REQ-TEN-006 the requester withdraws a pending request: no credentials touched, audit with endReason', async () => {
    const s = setup();
    const g = await request(s);
    await s.svc.revoke(alice, g.id);
    expect((await s.store.get(T, g.id))!).toMatchObject({ status: 'ended', endReason: 'withdrawn' });
    expect(s.revoked).toEqual([]);
    expect(s.audits.at(-1)).toMatchObject({ type: 'space-grant.withdrawn', actor: ALICE, after: { endReason: 'withdrawn' } });
  });

  it('REQ-TEN-006 relinquish: revokes, closes only the revoked sessions; still takes effect when the audit fails (alert)', async () => {
    const s = setup({ auditFails: (e) => e.type === 'space-grant.withdrawn' });
    const id = await approved(s);
    await s.svc.revoke(alice, id);
    expect((await s.store.get(T, id))!).toMatchObject({ status: 'ended', endReason: 'relinquished' });
    expect(s.revoked).toEqual([[ALICE, S]]);
    expect(s.closed).toEqual([['s-1', 's-2']]);
    expect(s.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'audit.write-failed', auditType: 'space-grant.withdrawn' }));
  });

  it('REQ-TEN-006 owner or tenant admin revokes; an audit failure → 503 and the grant stays valid; others 404; ended 409', async () => {
    const s = setup({ auditFails: (e) => e.type === 'space-grant.revoked' });
    const id = await approved(s);
    await expect(s.svc.revoke(owner, id)).rejects.toMatchObject({ status: 503 });
    expect((await s.store.get(T, id))!.status).toBe('approved');
    expect(s.closed).toEqual([]);
    const ok = setup();
    const id2 = await approved(ok);
    await expect(ok.svc.revoke(bob, id2)).rejects.toMatchObject({ status: 404 });
    await ok.svc.revoke(admin, id2);
    expect(ok.audits.at(-1)).toMatchObject({ type: 'space-grant.revoked', actor: ADMIN, after: { by: 'admin' } });
    expect(ok.closed).toEqual([['s-1', 's-2']]);
    await expect(ok.svc.revoke(admin, id2)).rejects.toMatchObject({ status: 409 });
    await expect(ok.svc.revoke(alice, id2)).rejects.toMatchObject({ status: 409 });
  });

  it('REQ-TEN-002 只有平台身份的主体：管理视图为空、撤销被拒（规格 048）', async () => {
    const s = setup();
    const id = await approved(s);
    const platform: Principal = { ...principal('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), platformAdmin: true };
    expect(await s.svc.list(platform, 'managed')).toEqual([]);
    // Refused like any other non-owner (404, spec 017 AC10: existence is not revealed).
    await expect(s.svc.revoke(platform, id)).rejects.toMatchObject({ status: 404 });
    expect((await s.store.get(T, id))!.status).toBe('approved');
    // A platform admin holding the tenant admin role keeps the tenant admin view (the role decides).
    const both: Principal = { ...admin, platformAdmin: true };
    expect(await s.svc.list(both, 'managed')).toHaveLength(1);
  });

  it('REQ-TEN-006 sweep: expired grants end with revocation and session close; stale requests end; alerts never stop the loop', async () => {
    const s = setup({ auditFails: (e) => e.type === 'space-grant.expired' });
    const id = await approved(s);
    const pending = await request(s, bob);
    s.store.now += 25 * 3600_000;
    expect(await s.svc.sweep()).toBe(2);
    expect((await s.store.get(T, id))!).toMatchObject({ status: 'ended', endReason: 'expired' });
    expect((await s.store.get(T, pending.id))!).toMatchObject({ status: 'ended', endReason: 'request-expired' });
    expect(s.closed).toEqual([['s-1', 's-2']]);
    expect(s.audits.some((a) => a.type === 'space-grant.request-expired' && a.actor === 'system')).toBe(true);
    expect(s.logs.some((l) => l.event === 'audit.write-failed')).toBe(true);
    expect(await s.svc.sweep()).toBe(0);
  });
});
