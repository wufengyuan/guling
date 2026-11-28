// Spec 056 package B: demo knowledge base of the demo space 演示内科 (tenant DEMO_TENANT_CODE, default demo-hospital),
// written through the server's knowledge routes as the tenant administrator `admin` (idempotent; never fatal for the
// stack). Three SYNTHETIC documents: 门诊随访规范（合成） with a second version (the first stays viewable but out of search),
// 高血压用药指引（合成） and 糖尿病健康教育要点（合成）. No real patients, numbers or identifiers; no secret is printed.
// Wired by the coordinator after `seedDemo` (tools/stack/src/demo-seed.ts): `await seedKnowledgeDemo(env, log)`.

export const KB_DEMO_SPACE = '演示内科';

const FOLLOW_UP_V1 = `# 门诊随访规范（合成）

本文为演示用的合成规范，不对应任何真实机构或患者。

## 随访频率

高血压患者每月随访一次，记录诊室血压、家庭自测血压与当前用药。

糖尿病患者每三个月复查糖化血红蛋白，每年做一次眼底与足部检查。

## 随访方式

优先电话随访，统一称"随访专线"；连续两次联系不上时改为门诊复诊提醒。

## 记录要求

随访记录写明随访日期、方式、主要指标与下一次随访时间，不记录与随访无关的个人信息。`;

const FOLLOW_UP_V2 = FOLLOW_UP_V1.replace('高血压患者每月随访一次', '高血压患者血压未达标时每两周随访一次，达标后每月随访一次');

/** The demo documents (title, level, format, versions in order). */
export const KB_DEMO_DOCS: { title: string; level: 'L0' | 'L1' | 'L2'; format: 'markdown' | 'text'; versions: string[] }[] = [
  { title: '门诊随访规范（合成）', level: 'L1', format: 'markdown', versions: [FOLLOW_UP_V1, FOLLOW_UP_V2] },
  {
    title: '高血压用药指引（合成）',
    level: 'L1',
    format: 'markdown',
    versions: [
      `# 高血压用药指引（合成）

## 起始治疗

无禁忌时首选长效制剂，每日一次，从小剂量开始。

## 调整原则

用药两到四周后评估血压；未达标时先加量或联合用药，不要同时更换多种药物。

## 注意事项

出现头晕、乏力等不适时及时复诊；不要自行停药。`,
    ],
  },
  {
    title: '糖尿病健康教育要点（合成）',
    level: 'L0',
    format: 'text',
    versions: [
      `糖尿病健康教育要点（合成，演示用）

饮食：定时定量，主食粗细搭配，少吃含糖饮料。

运动：每周至少五天、每天三十分钟中等强度运动，运动前后注意监测血糖。

监测：按医嘱自测血糖并记录，复诊时带上记录本。`,
    ],
  },
];

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown; text: string }>;

async function login(base: string, tenantCode: string, user: string, password: string): Promise<Call> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login: user, password }), signal: AbortSignal.timeout(30_000) });
  const cookie = r.headers.getSetCookie().find((x) => x.startsWith('guling_session='))?.split(';')[0];
  if (cookie === undefined) throw new Error(`登录 ${tenantCode}/${user} 失败（${r.status}）`);
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  };
}

/** Writes the demo documents into 演示内科 through the API (skips documents whose title already exists). */
export async function seedKnowledge(call: Call, log: (s: string) => void = console.log): Promise<void> {
  const spaces = (await call('GET', '/api/admin/spaces')).json as { id: string; name: string; status: string }[] | undefined;
  const space = spaces?.find((s) => s.name === KB_DEMO_SPACE && s.status === 'active');
  if (space === undefined) return log(`演示知识库：没有空间 ${KB_DEMO_SPACE}，跳过（先运行 demo-showcase）`);
  const list = await call('GET', `/api/admin/spaces/${space.id}/kb/documents`);
  if (list.status !== 200) throw new Error(`知识库列表：${list.status} ${list.text.slice(0, 160)}`);
  const have = new Set((list.json as { title: string; status: string }[]).filter((d) => d.status === 'active').map((d) => d.title));
  let added = 0;
  for (const doc of KB_DEMO_DOCS) {
    if (have.has(doc.title)) continue;
    const created = await call('POST', `/api/admin/spaces/${space.id}/kb/documents`, { title: doc.title, level: doc.level, format: doc.format, content: doc.versions[0] });
    if (created.status !== 201) throw new Error(`入库 ${doc.title}：${created.status} ${created.text.slice(0, 160)}`);
    const id = (created.json as { document: { id: string } }).document.id;
    for (const content of doc.versions.slice(1)) {
      const v = await call('POST', `/api/admin/kb/documents/${id}/versions`, { format: doc.format, content });
      if (v.status !== 201) throw new Error(`新版本 ${doc.title}：${v.status} ${v.text.slice(0, 160)}`);
    }
    added++;
  }
  log(`演示知识库：${KB_DEMO_SPACE} 新增 ${added} 个合成文档（共 ${KB_DEMO_DOCS.length} 个）`);
}

/** Logs in as the demo tenant's administrator and seeds the knowledge base (call after `seedDemo`). */
export async function seedKnowledgeDemo(env: Record<string, string>, log: (s: string) => void = console.log): Promise<void> {
  const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
  const call = await login(base, env.DEMO_TENANT_CODE ?? 'demo-hospital', 'admin', env.DEMO_ADMIN_PASSWORD!);
  await seedKnowledge(call, log);
}
