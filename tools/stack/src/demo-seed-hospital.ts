// Spec 057 P0 (hospital edition): demo org structure and space hierarchy of the demo tenant (synthetic, idempotent, never
// fatal to the caller). Called by demo-showcase.ts after the demo space exists and before the spaces are routed to a model:
// - org tree: 内科（心内科、内分泌科）、外科、医技、职能（医务部、信息科）;
// - titles: doctor 心内科 · 主治医师, admin 信息科 · 工程师, reviewer 医务部 · 质控专员;
// - spaces: 演示医院 (institution), 心内科 (department bound to 心内科, under 演示医院), 演示内科 classified as the
//   department of 内科 (under 演示医院);
// - the tenant switch for member-created team spaces turned ON in the demo tenant (default off elsewhere), and the doctor's
//   team space 心衰随访小组 under 心内科, created through the member route;
// - spec 057 P0-3: one MDT activity in 心内科 (demo-seed-activities.ts).
// Synthetic names only; no patient data.
import { seedActivityDemo } from './demo-seed-activities.ts';

type Call = (method: string, path: string, body?: unknown) => Promise<Response>;

interface Unit {
  id: string;
  parentId: string | null;
  kind: string;
  name: string;
}
interface SpaceRow {
  id: string;
  name: string;
  status: string;
  kind?: string;
  parentId?: string | null;
  orgUnitId?: string | null;
}

/** The demo tree: [division, departments]. */
export const DEMO_ORG: readonly [string, readonly string[]][] = [
  ['内科', ['心内科', '内分泌科']],
  ['外科', []],
  ['医技', []],
  ['职能', ['医务部', '信息科']],
];
export const DEMO_TITLES: Record<string, [unit: string, title: string]> = { doctor: ['心内科', '主治医师'], admin: ['信息科', '工程师'], reviewer: ['医务部', '质控专员'] };
export const HOSPITAL_SPACE = '演示医院';
export const DEPT_SPACE = '心内科';
export const TEAM_SPACE = '心衰随访小组';

async function ok(r: Response, what: string): Promise<unknown> {
  if (r.status >= 300) throw new Error(`${what}：${r.status} ${(await r.text()).slice(0, 160)}`);
  return r.status === 204 ? undefined : r.json();
}

export async function seedHospitalDemo(admin: Call, doctor: Call, ids: { doctor: string; admin: string; reviewer: string; demoSpace: string }, log: (s: string) => void = console.log): Promise<void> {
  const listed = await admin('GET', '/api/admin/org-units');
  if (listed.status !== 200) return log(`医院版演示跳过：组织架构接口不可用（${listed.status}，可能尚未部署）`);
  const units = (await listed.json()) as Unit[];
  const unit = async (name: string, kind: string, parentId: string | null): Promise<string> => {
    const found = units.find((u) => u.name === name && u.parentId === parentId);
    if (found !== undefined) return found.id;
    const created = (await ok(await admin('POST', '/api/admin/org-units', { parentId, kind, name, sortOrder: units.length }), `组织单元 ${name}`)) as Unit;
    units.push(created);
    return created.id;
  };
  const byName = new Map<string, string>();
  for (const [division, departments] of DEMO_ORG) {
    const d = await unit(division, 'division', null);
    byName.set(division, d);
    for (const dept of departments) byName.set(dept, await unit(dept, 'department', d));
  }
  for (const [login, [unitName, title]] of Object.entries(DEMO_TITLES)) {
    const memberId = ids[login as keyof typeof ids];
    await ok(await admin('PUT', `/api/admin/members/${memberId}/profile`, { orgUnitId: byName.get(unitName)!, title }), `成员 ${login} 的科室与职称`);
  }

  const spaces = async () => (await ok(await admin('GET', '/api/admin/spaces'), '空间列表')) as SpaceRow[];
  const place = async (name: string, kind: string, parentId: string | null, orgUnitId: string | null): Promise<string> => {
    const found = (await spaces()).find((s) => s.name === name);
    if (found === undefined) return ((await ok(await admin('POST', '/api/admin/spaces', { name, kind, parentId, orgUnitId }), `空间 ${name}`)) as SpaceRow).id;
    if (found.kind !== kind || (found.parentId ?? null) !== parentId || (found.orgUnitId ?? null) !== orgUnitId) {
      await ok(await admin('PUT', `/api/admin/spaces/${found.id}/placement`, { name, kind, parentId, orgUnitId }), `空间 ${name} 的类型与层级`);
    }
    return found.id;
  };
  const hospital = await place(HOSPITAL_SPACE, 'institution', null, null);
  const cardio = await place(DEPT_SPACE, 'department', hospital, byName.get('心内科')!);
  // The existing demo space becomes the department space of 内科 (its configuration is unchanged).
  await ok(await admin('PUT', `/api/admin/spaces/${ids.demoSpace}/placement`, { name: '演示内科', kind: 'department', parentId: hospital, orgUnitId: byName.get('内科')! }), '演示内科的类型与层级');
  for (const [spaceId, memberId, roles] of [
    [hospital, ids.admin, ['member', 'space_owner']],
    [hospital, ids.doctor, ['member', 'doctor']],
    [hospital, ids.reviewer, ['member']],
    [cardio, ids.admin, ['member', 'space_owner']],
    [cardio, ids.doctor, ['member', 'doctor']],
  ] as const) {
    await ok(await admin('PUT', `/api/admin/spaces/${spaceId}/members/${memberId}`, { roles }), '空间成员');
  }

  await ok(await admin('PUT', '/api/admin/tenant/team-spaces', { allowed: true }), '团队空间开关');
  if (!(await spaces()).some((s) => s.name === TEAM_SPACE)) {
    await ok(await doctor('POST', '/api/spaces', { name: TEAM_SPACE, parentId: cardio }), `团队空间 ${TEAM_SPACE}`);
  }
  log(`医院版演示：组织架构 ${units.length} 个单元；空间 ${HOSPITAL_SPACE} › ${DEPT_SPACE} › ${TEAM_SPACE}（doctor 自建），演示内科归入内科；本租户已允许成员自建团队空间`);
  // Spec 057 P0-3: one MDT activity in 心内科 (never fatal: the org demo above stays).
  await seedActivityDemo(admin, doctor, { space: cardio, doctor: ids.doctor, admin: ids.admin }, log).catch((error: unknown) => log(`活动演示未就绪：${(error as Error).message}`));
}
