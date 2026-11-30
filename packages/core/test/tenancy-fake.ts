// In-memory TenancyRepo for core unit tests (spec 002; org units and space placement, spec 057).
import type { Member, OrgUnit, OrgUnitInput, Space, SpacePlacement, TenancyRepo } from '../src/index.ts';

export class MemoryTenancy implements TenancyRepo {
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
  async getSpace(_t: string, id: string) { const s = this.spaces.get(id); return s && { ...s }; }
  async listSpaces() { return [...this.spaces.values()]; }
  async createSpace(tenantId: string, name: string, placement?: SpacePlacement & { createdBy: string | null }) {
    if ([...this.spaces.values()].some((x) => x.name === name)) throw Object.assign(new Error('duplicate'), { code: '23505' });
    const s: Space = { id: `s-${this.spaces.size + 1}`, tenantId, name, status: 'active', configRevision: 1, kind: placement?.kind ?? 'general', parentId: placement?.parentId ?? null, orgUnitId: placement?.orgUnitId ?? null, createdBy: placement?.createdBy ?? null };
    this.spaces.set(s.id, s);
    return s;
  }
  async updateSpacePlacement(_t: string, id: string, i: SpacePlacement & { name: string }) {
    const s = this.spaces.get(id);
    if (s === undefined) return undefined;
    Object.assign(s, { name: i.name, kind: i.kind, parentId: i.parentId, orgUnitId: i.orgUnitId });
    return { ...s };
  }
  async departmentSpaceOf(_t: string, unitId: string) { return [...this.spaces.values()].find((s) => s.kind === 'department' && s.orgUnitId === unitId); }
  async countTeamSpacesCreatedBy(_t: string, memberId: string) { return [...this.spaces.values()].filter((s) => s.kind === 'team' && s.createdBy === memberId).length; }
  units = new Map<string, OrgUnit>();
  async listOrgUnits() { return [...this.units.values()]; }
  async getOrgUnit(_t: string, id: string) { return this.units.get(id); }
  async createOrgUnit(tenantId: string, i: OrgUnitInput) { const u: OrgUnit = { id: `u-${this.units.size + 1}`, tenantId, ...i }; this.units.set(u.id, u); return u; }
  async updateOrgUnit(_t: string, id: string, i: OrgUnitInput) { const u = this.units.get(id); if (u === undefined) return undefined; Object.assign(u, i); return { ...u }; }
  async deleteOrgUnit(_t: string, id: string) {
    if (!this.units.has(id)) return 'not-found' as const;
    const used = [...this.units.values()].some((u) => u.parentId === id) || [...this.members.values()].some((m) => m.orgUnitId === id) || [...this.spaces.values()].some((s) => s.orgUnitId === id);
    if (used) return 'in-use' as const;
    this.units.delete(id);
    return 'deleted' as const;
  }
  async setMemberProfile(_t: string, id: string, i: { orgUnitId: string | null; title: string | null }) { const m = this.members.get(id); if (m === undefined) return undefined; m.orgUnitId = i.orgUnitId; m.title = i.title; return { ...m }; }
  teamSwitch = false;
  async teamSpacesAllowed() { return this.teamSwitch; }
  async beginTeamSpaceCreation() { return this.teamSwitch; }
  async setTeamSpacesAllowed(_t: string, allowed: boolean) { const before = this.teamSwitch; this.teamSwitch = allowed; return before; }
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
    return { roles, memberships: new Set(roles.keys()), grants: new Map(), teamSpaces: new Set([...roles.keys()].filter((id) => this.spaces.get(id)?.kind === 'team')) };
  }
  async listSpaceMembers(_t: string, spaceId: string) { return [...this.roles].filter(([k]) => k.startsWith(`${spaceId}/`)).map(([k, roles]) => ({ spaceId, memberId: k.split('/')[1]!, roles })); }
  async putSpaceMember(_t: string, spaceId: string, memberId: string, roles: string[]) { this.roles.set(`${spaceId}/${memberId}`, roles); return { spaceId, memberId, roles }; }
}
