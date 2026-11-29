import { testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import { CredentialService, DomainError, TenancyService, WebSessionService, type AuditEvent, type Member, type Principal, type Space, type TenancyRepo } from '../src/index.ts';
import { MemoryCredentialStore, MemoryWebSessionStore } from './fakes.ts';

class MemoryTenancy implements TenancyRepo {
  members = new Map<string, Member>();
  spaces = new Map<string, Space>();
  roles = new Map<string, string[]>(); // `${space}/${member}`
  async listTenants() { return []; }
  async createTenant(id: string, code: string, name: string) { return { id, code, name, status: 'active' as const }; }
  async getMember(_t: string, id: string) { const m = this.members.get(id); return m && { ...m }; }
  async listMembers() { return [...this.members.values()]; }
  async createMember(tenantId: string, i: { login: string; displayName: string; tenantRoles: string[] }) {
    const m: Member = { id: `m-${this.members.size + 1}`, tenantId, login: i.login, displayName: i.displayName, tenantRoles: i.tenantRoles, platformAdmin: false, status: 'active', ssoEnabled: false };
    this.members.set(m.id, m);
    return m;
  }
  async setMemberStatus(_t: string, id: string, status: 'active' | 'disabled') { const m = this.members.get(id); if (m) m.status = status; return m; }
  async setMemberTenantRoles(_t: string, id: string, roles: string[]) { const m = this.members.get(id); if (m) m.tenantRoles = roles; return m; }
  bound = new Set<string>();
  async setMemberSso(_t: string, id: string, enabled: boolean) {
    const m = this.members.get(id);
    if (m === undefined) return 'not-found' as const;
    if (enabled && (m.platformAdmin || m.tenantRoles.includes('tenant_admin'))) return 'privileged' as const;
    const before = m.ssoEnabled;
    const cleared = !enabled && this.bound.delete(id);
    m.ssoEnabled = enabled;
    return { before, cleared };
  }
  async countActiveTenantAdmins() { return [...this.members.values()].filter((m) => m.status === 'active' && m.tenantRoles.includes('tenant_admin')).length; }
  async getSpace(_t: string, id: string) { return this.spaces.get(id); }
  async listSpaces() { return [...this.spaces.values()]; }
  async createSpace(tenantId: string, name: string) { const s: Space = { id: `s-${this.spaces.size + 1}`, tenantId, name, status: 'active', configRevision: 1 }; this.spaces.set(s.id, s); return s; }
  async setSpaceStatus(_t: string, id: string, status: 'active' | 'disabled') { const s = this.spaces.get(id); if (s) s.status = status; return s; }
  async setSpaceKernel(_t: string, id: string, v: string | null) {
    const s = this.spaces.get(id);
    if (s && v === null) delete s.kernelVersion;
    else if (s) s.kernelVersion = v!;
    return s;
  }
  async spaceAccessOf(_t: string, memberId: string) {
    const roles = new Map<string, string[]>();
    for (const [k, v] of this.roles) { const [s, m] = k.split('/'); if (m === memberId) roles.set(s!, v); }
    return { roles, memberships: new Set(roles.keys()), grants: new Map() };
  }
  async listSpaceMembers(_t: string, spaceId: string) { return [...this.roles].filter(([k]) => k.startsWith(`${spaceId}/`)).map(([k, roles]) => ({ spaceId, memberId: k.split('/')[1]!, roles })); }
  async putSpaceMember(_t: string, spaceId: string, memberId: string, roles: string[]) { this.roles.set(`${spaceId}/${memberId}`, roles); return { spaceId, memberId, roles }; }
}

const setup = () => {
  const repo = new MemoryTenancy();
  const sessionStore = new MemoryWebSessionStore();
  const credStore = new MemoryCredentialStore();
  const events: { type: string }[] = [];
  const svc = new TenancyService({ suite: testSuite(), repo, sessions: new WebSessionService(sessionStore, undefined, testSuite()), credentials: new CredentialService(credStore, testSuite()), audit: { record: (e) => void events.push(e) } });
  const admin: Principal = { tenantId: 't1', memberId: 'admin', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
  return { repo, svc, admin, sessionStore, credStore, events };
};

describe('REQ-TEN-001 / REQ-TEN-002 租户管理用例', () => {
  it('REQ-SES-008 固定的内核版本可以改回跟随生产版本（null），审计记 after: null', async () => {
    const { svc, admin, events } = setup();
    const s = await svc.createSpace(admin, 'cardio');
    expect((await svc.setSpaceKernel(admin, s.id, '0.9.0')).kernelVersion).toBe('0.9.0');
    expect((await svc.setSpaceKernel(admin, s.id, null)).kernelVersion).toBeUndefined();
    expect(events.filter((e) => e.type === 'space.kernel').at(-1)).toMatchObject({ after: null });
  });

  it('disabling a member revokes all of their web sessions and kernel credentials (AC4c)', async () => {
    const { svc, admin, sessionStore, credStore, events } = setup();
    const m = await svc.createMember(admin, { login: 'bob', displayName: 'Bob', password: 'long enough pw' });
    await new WebSessionService(sessionStore, undefined, testSuite()).issue('t1', m.id);
    const cred = await new CredentialService(credStore, testSuite()).issue({ tenantId: 't1', memberId: m.id, spaceId: 's', sessionId: 'x', instanceId: 'i', parentSessionId: null });
    await svc.setMemberStatus(admin, m.id, 'disabled');
    expect([...sessionStore.rows.values()].every((r) => r.revoked)).toBe(true);
    expect((await new CredentialService(credStore, testSuite()).verify(cred, 'i')).ok).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['member.created', 'member.disabled']);
  });

  it('refuses to grant platform_admin and returns a Chinese 403 error', async () => {
    const { svc, admin } = setup();
    const m = await svc.createMember(admin, { login: 'eve', displayName: 'Eve' });
    await expect(svc.setMemberTenantRoles(admin, m.id, ['platform_admin'])).rejects.toMatchObject({ status: 403, message: '没有权限执行该操作' });
  });

  it('space owners manage their own space only; members cannot enter spaces they do not belong to', async () => {
    const { svc, admin, repo } = setup();
    const s1 = await svc.createSpace(admin, 'cardio');
    const s2 = await svc.createSpace(admin, 'icu');
    const owner = await svc.createMember(admin, { login: 'olga', displayName: 'Olga' });
    const doc = await svc.createMember(admin, { login: 'dan', displayName: 'Dan' });
    await svc.putSpaceMember(admin, s1.id, owner.id, ['space_owner']);
    const ownerP = await svc.principal('t1', owner.id);
    await expect(svc.putSpaceMember(ownerP, s1.id, doc.id, ['member', 'doctor'])).resolves.toMatchObject({ roles: ['member', 'doctor'] });
    await expect(svc.putSpaceMember(ownerP, s2.id, doc.id, ['member'])).rejects.toBeInstanceOf(DomainError);
    const docP = await svc.principal('t1', doc.id);
    expect((await svc.mySpaces(docP)).map((s) => s.name)).toEqual(['cardio']);
    await expect(svc.assertCanEnterSpace(docP, s2.id)).rejects.toMatchObject({ status: 403 });
    await svc.setSpaceStatus(admin, s1.id, 'disabled');
    await expect(svc.assertCanEnterSpace(docP, s1.id)).rejects.toMatchObject({ status: 403 });
    expect(repo.spaces.get(s1.id)!.status).toBe('disabled');
  });

  it('REQ-TEN-002 租户管理员可改带平台标志成员的租户角色、不能改其状态，最后一个租户管理员不可移除', async () => {
    const { svc, admin, repo, events } = setup();
    repo.members.set('admin', { id: 'admin', tenantId: 't1', login: 'admin', displayName: 'A', tenantRoles: ['tenant_admin'], platformAdmin: false, status: 'active', ssoEnabled: false });
    repo.members.set('root', { id: 'root', tenantId: 't1', login: 'root', displayName: 'R', tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active', ssoEnabled: false });
    // Status: platform.admin-member.status (spec 048 D7) — a tenant admin alone cannot disable a platform-flagged member.
    await expect(svc.setMemberStatus(admin, 'root', 'disabled')).rejects.toMatchObject({ status: 403 });
    // Tenant roles: the tenant governs them (D7), audited as member.tenant-roles.
    const rootBefore = await svc.principal('t1', 'root');
    await expect(svc.listMembers(rootBefore)).resolves.toHaveLength(2);
    await expect(svc.setMemberTenantRoles(admin, 'root', [])).resolves.toMatchObject({ tenantRoles: [], platformAdmin: true });
    expect(events.at(-1)).toMatchObject({ type: 'member.tenant-roles', target: 'root', before: ['tenant_admin'], after: [] });
    // The principal is rebuilt per request: the demoted platform admin is refused tenant governance at once.
    const rootAfter = await svc.principal('t1', 'root');
    await expect(svc.listMembers(rootAfter)).rejects.toMatchObject({ status: 403 });
    await expect(svc.createSpace(rootAfter, 'icu')).rejects.toMatchObject({ status: 403 });
    // …and cannot give the role back to themselves (no self-change, no member.tenant-roles without the role).
    await expect(svc.setMemberTenantRoles(rootAfter, 'root', ['tenant_admin'])).rejects.toMatchObject({ status: 403 });
    // The last active tenant admin cannot be removed, whoever asks.
    repo.members.set('ta2', { id: 'ta2', tenantId: 't1', login: 'ta2', displayName: 'T', tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active', ssoEnabled: false });
    await svc.setMemberTenantRoles(admin, 'ta2', []);
    await expect(svc.setMemberTenantRoles({ ...admin, memberId: 'ta3' }, 'admin', [])).rejects.toMatchObject({ status: 400, message: '不能移除最后一个租户管理员' });
    // A member holding both roles changes a platform-flagged member's status (unchanged behaviour).
    repo.members.set('root2', { id: 'root2', tenantId: 't1', login: 'root2', displayName: 'R2', tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active', ssoEnabled: false });
    const both: Principal = { ...admin, memberId: 'root2', platformAdmin: true };
    await expect(svc.setMemberStatus(both, 'root', 'disabled')).resolves.toMatchObject({ status: 'disabled' });
  });

  it('REQ-TEN-002 只有平台身份的主体调用成员与空间用例被拒', async () => {
    const { svc, admin } = setup();
    const s1 = await svc.createSpace(admin, 'cardio');
    const m = await svc.createMember(admin, { login: 'pat', displayName: 'P' });
    const platform: Principal = { tenantId: 't1', memberId: 'p0', platformAdmin: true, tenantRoles: [], spaceRoles: new Map() };
    const calls: [string, () => Promise<unknown>][] = [
      ['listMembers', () => svc.listMembers(platform)],
      ['createMember', () => svc.createMember(platform, { login: 'x', displayName: 'X' })],
      ['setMemberStatus', () => svc.setMemberStatus(platform, m.id, 'disabled')],
      ['setMemberSso', () => svc.setMemberSso(platform, m.id, true)],
      ['setMemberTenantRoles', () => svc.setMemberTenantRoles(platform, m.id, ['auditor'])],
      ['listSpaces', () => svc.listSpaces(platform)],
      ['createSpace', () => svc.createSpace(platform, 'x')],
      ['setSpaceStatus', () => svc.setSpaceStatus(platform, s1.id, 'disabled')],
      ['setSpaceKernel', () => svc.setSpaceKernel(platform, s1.id, '0.0.0')],
      ['listSpaceMembers', () => svc.listSpaceMembers(platform, s1.id)],
      ['putSpaceMember', () => svc.putSpaceMember(platform, s1.id, m.id, ['member'])],
    ];
    for (const [name, call] of calls) await expect(call(), name).rejects.toMatchObject({ status: 403 });
    await expect(svc.listTenants(platform)).resolves.toEqual([]);
  });

  it('separation of duties: nobody changes their own tenant roles; tenant admin and auditor are exclusive (H1)', async () => {
    const { svc, admin, repo, events } = setup();
    repo.members.set('admin', { id: 'admin', tenantId: 't1', login: 'admin', displayName: 'A', tenantRoles: ['tenant_admin'], platformAdmin: false, status: 'active', ssoEnabled: false });
    await expect(svc.setMemberTenantRoles(admin, 'admin', ['tenant_admin', 'auditor'])).rejects.toMatchObject({ status: 400 });
    await expect(svc.setMemberTenantRoles(admin, 'admin', ['auditor'])).rejects.toMatchObject({ status: 403 });
    // The check uses the stored id: another spelling of one's own id (the repository resolves it) is still oneself.
    const lookup = repo.getMember.bind(repo);
    repo.getMember = async (t: string, id: string) => lookup(t, id.toLowerCase());
    await expect(svc.setMemberTenantRoles(admin, 'ADMIN', ['auditor'])).rejects.toMatchObject({ status: 403 });
    await expect(svc.setMemberStatus(admin, 'ADMIN', 'disabled')).rejects.toMatchObject({ status: 400 });
    await expect(svc.createMember(admin, { login: 'both', displayName: 'B', tenantRoles: ['tenant_admin', 'auditor'] })).rejects.toMatchObject({ status: 400 });
    // Spec 048: no platform exemption — a platform admin holding the tenant admin role cannot change their own roles either.
    repo.members.set('root', { id: 'root', tenantId: 't1', login: 'root', displayName: 'R', tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active', ssoEnabled: false });
    const root: Principal = { ...admin, memberId: 'root', platformAdmin: true };
    await expect(svc.setMemberTenantRoles(root, 'root', ['tenant_admin'])).rejects.toMatchObject({ status: 403 });
    const m = await svc.createMember(admin, { login: 'carol', displayName: 'C', tenantRoles: ['auditor'] });
    await expect(svc.setMemberTenantRoles(admin, m.id, ['auditor', 'tenant_admin'])).rejects.toMatchObject({ status: 400 });
    await expect(svc.setMemberTenantRoles(admin, m.id, ['tenant_admin'])).resolves.toMatchObject({ tenantRoles: ['tenant_admin'] });
    // The audit payload carries ids and roles only (L4).
    expect(events.find((e) => e.type === 'member.created')).not.toHaveProperty('after.login');
  });

  it('disabled members are not authenticated principals', async () => {
    const { svc, admin } = setup();
    const m = await svc.createMember(admin, { login: 'zed', displayName: 'Zed' });
    await svc.setMemberStatus(admin, m.id, 'disabled');
    await expect(svc.principal('t1', m.id)).rejects.toMatchObject({ status: 401 });
  });
});

describe('REQ-TEN-003 成员单点登录开关（规格 016 AC6）', () => {
  it('REQ-TEN-003 tenant admins enable SSO for non-privileged members only; switching off revokes sessions and credentials, audited', async () => {
    const { svc, admin, repo, sessionStore, credStore, events } = setup();
    const m = await svc.createMember(admin, { login: 'sso-doc', displayName: 'D' });
    await expect(svc.setMemberSso(admin, m.id, true)).resolves.toMatchObject({ ssoEnabled: true });
    repo.bound.add(m.id);
    await new WebSessionService(sessionStore, undefined, testSuite()).issue('t1', m.id);
    const cred = await new CredentialService(credStore, testSuite()).issue({ tenantId: 't1', memberId: m.id, spaceId: 's', sessionId: 'x', instanceId: 'i', parentSessionId: null });
    await expect(svc.setMemberSso(admin, m.id, false)).resolves.toMatchObject({ ssoEnabled: false });
    expect([...sessionStore.rows.values()].every((r) => r.revoked)).toBe(true);
    expect((await new CredentialService(credStore, testSuite()).verify(cred, 'i')).ok).toBe(false);
    expect(events.filter((e) => e.type === 'member.sso-changed').map((e) => [(e as AuditEvent).before, (e as AuditEvent).after])).toEqual([
      [{ ssoEnabled: false }, { ssoEnabled: true, bindingCleared: false, reason: 'admin' }],
      [{ ssoEnabled: true }, { ssoEnabled: false, bindingCleared: true, reason: 'admin' }],
    ]);
    // Privileged members: 409; members cannot switch it themselves; unknown members: 404.
    const boss = await svc.createMember(admin, { login: 'boss', displayName: 'B', tenantRoles: ['tenant_admin'] });
    await expect(svc.setMemberSso(admin, boss.id, true)).rejects.toMatchObject({ status: 409 });
    await expect(svc.setMemberSso({ ...admin, memberId: m.id, tenantRoles: [] }, m.id, true)).rejects.toMatchObject({ status: 403 });
    await expect(svc.setMemberSso(admin, 'missing', true)).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-TEN-003 关闭本就未开启的单位账号登录不改变任何东西、不写审计（规格 048 文档审查）', async () => {
    const { svc, admin, repo, sessionStore, events } = setup();
    // A platform-flagged member never has SSO on (trigger members_privileged_no_sso): switching it off is a no-op.
    repo.members.set('root', { id: 'root', tenantId: 't1', login: 'root', displayName: 'R', tenantRoles: [], platformAdmin: true, status: 'active', ssoEnabled: false });
    await new WebSessionService(sessionStore, undefined, testSuite()).issue('t1', 'root');
    const before = events.length;
    await expect(svc.setMemberSso(admin, 'root', false)).resolves.toMatchObject({ ssoEnabled: false });
    expect(events.length).toBe(before);
    expect([...sessionStore.rows.values()].some((r) => r.revoked)).toBe(false);
    const m = await svc.createMember(admin, { login: 'plain', displayName: 'P' });
    const n = events.length;
    await svc.setMemberSso(admin, m.id, false);
    expect(events.length).toBe(n);
  });

  it('REQ-TEN-003 granting tenant_admin to an SSO member switches SSO off and revokes its sessions in the same transaction', async () => {
    const { svc, admin, repo, sessionStore, events } = setup();
    const m = await svc.createMember(admin, { login: 'sso-up', displayName: 'U' });
    await svc.setMemberSso(admin, m.id, true);
    repo.bound.add(m.id);
    await new WebSessionService(sessionStore, undefined, testSuite()).issue('t1', m.id);
    await svc.setMemberTenantRoles(admin, m.id, ['tenant_admin']);
    expect(repo.members.get(m.id)).toMatchObject({ ssoEnabled: false, tenantRoles: ['tenant_admin'] });
    expect([...sessionStore.rows.values()].every((r) => r.revoked)).toBe(true);
    expect(events.filter((e) => e.type === 'member.sso-changed').at(-1)).toMatchObject({ before: { ssoEnabled: true }, after: { ssoEnabled: false, bindingCleared: true, reason: 'privileged-role' } });
    // Granting auditor (not privileged) leaves SSO alone.
    const a = await svc.createMember(admin, { login: 'sso-aud', displayName: 'A' });
    await svc.setMemberSso(admin, a.id, true);
    await svc.setMemberTenantRoles(admin, a.id, ['auditor']);
    expect(repo.members.get(a.id)!.ssoEnabled).toBe(true);
  });
});

describe('REQ-TEN-006 正式成员关系取代临时授权（规格 017 AC10）', () => {
  it('REQ-TEN-006 putSpaceMember ends the open grant in the same transaction and audits space-grant.superseded; credentials stay', async () => {
    const repo = new MemoryTenancy();
    const events: AuditEvent[] = [];
    const ended: string[] = [];
    const notified: string[] = [];
    const credStore = new MemoryCredentialStore();
    const svc = new TenancyService({ suite: testSuite(),
      repo,
      sessions: new WebSessionService(new MemoryWebSessionStore(), undefined, testSuite()),
      credentials: new CredentialService(credStore, testSuite()),
      audit: { record: (e) => void events.push(e) },
      grants: { endActiveFor: async (_t, s, m) => (ended.push(`${s}/${m}`), [{ id: 'g-1' }]) },
    });
    svc.onGrantsSuperseded((_t, s, m) => void notified.push(`${s}/${m}`));
    const admin: Principal = { tenantId: 't1', memberId: 'admin', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
    const space = await svc.createSpace(admin, 'cardio');
    const m = await svc.createMember(admin, { login: 'bob', displayName: 'Bob' });
    const cred = await new CredentialService(credStore, testSuite()).issue({ tenantId: 't1', memberId: m.id, spaceId: space.id, sessionId: 'x', instanceId: 'i', parentSessionId: null });
    await svc.putSpaceMember(admin, space.id, m.id, ['doctor']);
    expect(ended).toEqual([`${space.id}/${m.id}`]);
    expect(events.at(-1)).toMatchObject({ type: 'space-grant.superseded', actor: 'admin', target: 'g-1', after: { endReason: 'superseded' } });
    expect(notified).toEqual([`${space.id}/${m.id}`]);
    expect((await new CredentialService(credStore, testSuite()).verify(cred, 'i')).ok).toBe(true);
  });

  it('REQ-TEN-006 an audit failure of the supersession fails the whole change (general rule)', async () => {
    const repo = new MemoryTenancy();
    const svc = new TenancyService({ suite: testSuite(),
      repo,
      sessions: new WebSessionService(new MemoryWebSessionStore(), undefined, testSuite()),
      credentials: new CredentialService(new MemoryCredentialStore(), testSuite()),
      audit: { record: (e) => { if (e.type === 'space-grant.superseded') throw new DomainError('unavailable', '审计暂不可用'); } },
      grants: { endActiveFor: async () => [{ id: 'g-1' }] },
    });
    const admin: Principal = { tenantId: 't1', memberId: 'admin', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
    const space = await svc.createSpace(admin, 'cardio');
    const m = await svc.createMember(admin, { login: 'bob', displayName: 'Bob' });
    await expect(svc.putSpaceMember(admin, space.id, m.id, ['doctor'])).rejects.toMatchObject({ status: 503 });
  });
});

const make = (create: (id: string) => Promise<void>) => {
  const repo = new MemoryTenancy();
  const events: { type: string }[] = [];
  const created: string[] = [];
  const svc = new TenancyService({ suite: testSuite(), repo, sessions: new WebSessionService(new MemoryWebSessionStore(), undefined, testSuite()), credentials: new CredentialService(new MemoryCredentialStore(), testSuite()), audit: { record: (e) => void events.push(e) }, tenantKeys: { create: async (id) => (created.push(id), create(id)) } });
  return { svc, events, created };
};


describe('REQ-OPS-004 创建租户时创建租户 KEK（规格 019 AC3）', () => {
  const platform: Principal = { tenantId: 't0', memberId: 'p', platformAdmin: true, tenantRoles: [], spaceRoles: new Map() };
  it('creates guling-tenant-<id> for the new tenant id before the tenant row', async () => {
    const { svc, created, events } = make(async () => undefined);
    const t = await svc.createTenant(platform, 'kek-hospital', 'KEK');
    expect(created).toEqual([t.id]);
    expect(events.map((e) => e.type)).toEqual(['tenant.created']);
  });

  it('spec 020 AC3: after the commit, the onTenantCreated listeners run (DEK version 1); their failure never fails the tenant', async () => {
    const { svc } = make(async () => undefined);
    const seen: string[] = [];
    svc.onTenantCreated(async (id) => void seen.push(id));
    svc.onTenantCreated(() => Promise.reject(new Error('transit unavailable')));
    const t = await svc.createTenant(platform, 'kek-dek', 'DEK');
    expect(seen).toEqual([t.id]);
  });

  it('a failed key creation fails the tenant with 503 and writes nothing', async () => {
    const { svc, events } = make(() => Promise.reject(new Error('sealed')));
    await expect(svc.createTenant(platform, 'kek-fail', 'KEK')).rejects.toMatchObject({ status: 503 });
    expect(events).toEqual([]);
  });
});
