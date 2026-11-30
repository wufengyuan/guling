// Spec 057 P0-3 (hospital edition): a demo activity in the 心内科 space (synthetic, idempotent, never fatal to the caller).
// Called by demo-seed-hospital.ts once 心内科 exists and doctor and admin are its members: one MDT activity with doctor
// as LEAD and admin as secretary, and a few synthetic messages (no patient identifiers; a pseudonymous label only).
type Call = (method: string, path: string, body?: unknown) => Promise<Response>;

export const DEMO_ACTIVITY = '心衰 MDT · 合成病例讨论';
const MESSAGES: [who: 'doctor' | 'admin', text: string][] = [
  ['doctor', '今天讨论合成病例「患者甲」：72 岁，射血分数降低的心衰，近两周活动后气促加重。请大家先看一下用药与随访安排。'],
  ['admin', '已收到。信息科这边确认随访数据接入正常，随访表单近 30 天回收率约 80%（合成数据）。'],
  ['doctor', '倾向：继续目前的指南导向药物治疗，两周后门诊复查合成指标；护理侧加强出院宣教与体重日记。请秘书长会后请古灵汇总纪要。'],
];

async function ok(r: Response, what: string): Promise<unknown> {
  if (r.status >= 300) throw new Error(`${what}：${r.status} ${(await r.text()).slice(0, 160)}`);
  return r.status === 204 ? undefined : r.json();
}

export async function seedActivityDemo(admin: Call, doctor: Call, ids: { space: string; doctor: string; admin: string }, log: (s: string) => void = console.log): Promise<void> {
  const listed = await doctor('GET', `/api/spaces/${ids.space}/activities`);
  if (listed.status !== 200) return log(`活动演示跳过：空间协作接口不可用（${listed.status}，可能尚未部署）`);
  const existing = ((await listed.json()) as { activities: { id: string; title: string }[] }).activities.find((a) => a.title === DEMO_ACTIVITY);
  if (existing !== undefined) return log(`活动演示：「${DEMO_ACTIVITY}」已存在`);
  const created = (await ok(await doctor('POST', `/api/spaces/${ids.space}/activities`, { title: DEMO_ACTIVITY, kind: 'mdt', leadMemberId: ids.doctor, secretaryMemberId: ids.admin, memberIds: [] }), '演示活动')) as { id: string };
  const as = { doctor, admin };
  for (const [who, text] of MESSAGES) await ok(await as[who]('POST', `/api/activities/${created.id}/messages`, { text }), '演示发言');
  log(`活动演示：心内科「${DEMO_ACTIVITY}」（LEAD doctor，秘书长 admin，${MESSAGES.length} 条合成发言）`);
}
