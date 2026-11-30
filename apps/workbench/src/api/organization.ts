// Spec 057 P0 (docs/04-api/openapi/organization.yaml): org units, member profiles, space placement, the team-space switch
// and member-created team spaces. The server decides everything; the UI only reflects its answers.
import type { OrganizationComponents } from '@guling/contracts';
import { request } from './client.ts';

type S = OrganizationComponents['schemas'];
export type OrgUnit = S['OrgUnit'];
export type OrgUnitInput = S['OrgUnitInput'];
export type OrgUnitKind = S['OrgUnitKind'];
export type SpaceKind = S['SpaceKind'];
export type SpaceSummary = S['SpaceSummary'];
export type MemberProfile = S['MemberProfile'];

const enc = encodeURIComponent;

export const ORG_UNIT_KIND_TEXT: Record<OrgUnitKind, string> = { campus: '院区', division: '系统', department: '科室', ward: '病区' };
export const SPACE_KIND_TEXT: Record<SpaceKind, string> = { institution: '机构空间', department: '科室空间', team: '团队空间', general: '其他空间' };

export const organization = {
  units: () => request<OrgUnit[]>('GET', '/api/admin/org-units'),
  createUnit: (input: OrgUnitInput) => request<OrgUnit>('POST', '/api/admin/org-units', input),
  updateUnit: (id: string, input: OrgUnitInput) => request<OrgUnit>('PUT', `/api/admin/org-units/${enc(id)}`, input),
  deleteUnit: (id: string) => request<void>('DELETE', `/api/admin/org-units/${enc(id)}`),
  setMemberProfile: (memberId: string, input: { orgUnitId: string | null; title: string | null }) => request<MemberProfile>('PUT', `/api/admin/members/${enc(memberId)}/profile`, input),
  setSpacePlacement: (spaceId: string, input: { name: string; kind: SpaceKind; parentId: string | null; orgUnitId: string | null }) => request<SpaceSummary>('PUT', `/api/admin/spaces/${enc(spaceId)}/placement`, input),
  createSpace: (input: { name: string; kind: SpaceKind; parentId: string | null; orgUnitId: string | null }) => request<SpaceSummary>('POST', '/api/admin/spaces', input),
  teamSpaces: () => request<{ allowed: boolean }>('GET', '/api/admin/tenant/team-spaces'),
  setTeamSpaces: (allowed: boolean) => request<{ allowed: boolean }>('PUT', '/api/admin/tenant/team-spaces', { allowed }),
  /** A member's own team space (needs the tenant switch). */
  createTeamSpace: (input: { name: string; parentId: string | null }) => request<SpaceSummary>('POST', '/api/spaces', input),
};

/** The org units as a tree (children sorted as the server listed them), for antd Tree / TreeSelect. */
export interface UnitNode {
  unit: OrgUnit;
  children: UnitNode[];
}
export function unitTree(units: readonly OrgUnit[]): UnitNode[] {
  const nodes = new Map(units.map((u) => [u.id, { unit: u, children: [] as UnitNode[] }]));
  const roots: UnitNode[] = [];
  for (const u of units) {
    const node = nodes.get(u.id)!;
    const parent = u.parentId === null ? undefined : nodes.get(u.parentId);
    (parent?.children ?? roots).push(node);
  }
  return roots;
}

/** "内科 / 心内科": the unit's path from the root (for selects and member rows). */
export function unitPath(units: readonly OrgUnit[], id: string | null | undefined): string {
  if (id === null || id === undefined) return '';
  const byId = new Map(units.map((u) => [u.id, u]));
  const parts: string[] = [];
  for (let at = byId.get(id), guard = 0; at !== undefined && guard < 8; at = at.parentId === null ? undefined : byId.get(at.parentId), guard++) parts.unshift(at.name);
  return parts.join(' / ');
}
