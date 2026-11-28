// Spec 056 package C: demo memory items in the demo space (synthetic, idempotent, never fatal to the caller).
// - tenant and space items added by the administrator (confirmed at once);
// - two space candidates proposed by the doctor, left for the administrator to confirm in 控制台 › 记忆管理 › 空间
//   (one of them is the "随访专线" item of the spec's verification walk-through);
// - one personal item of the doctor (the member tab shows its count only).
// Called by demo-showcase.ts with the administrator's and the doctor's callers.
/** The shape of data-plugin-checks.ts `caller(base, cookie)`. */
type Call = (method: string, path: string, body?: unknown) => Promise<Response>;

interface Item {
  who: 'admin' | 'doctor';
  scope: 'tenant' | 'space' | 'member';
  content: string;
}

export const DEMO_MEMORY: readonly Item[] = [
  { who: 'admin', scope: 'tenant', content: '回复默认使用简体中文，药品名称使用通用名（合成演示）' },
  { who: 'admin', scope: 'space', content: '病程记录按 SOAP 格式书写（合成演示）' },
  { who: 'doctor', scope: 'space', content: "本科室随访电话统一称'随访专线'" },
  { who: 'doctor', scope: 'space', content: '出院小结末尾附复诊提醒（合成演示）' },
  { who: 'doctor', scope: 'member', content: '我习惯先看检验结果再看影像（合成演示）' },
];

export async function seedMemoryDemo(admin: Call, doctor: Call, spaceId: string, log: (s: string) => void = console.log): Promise<void> {
  let added = 0;
  for (const it of DEMO_MEMORY) {
    const call = it.who === 'admin' ? admin : doctor;
    const listed = await call('GET', `/api/memory?scope=${it.scope}${it.scope === 'space' ? `&spaceId=${spaceId}` : ''}`);
    if (listed.status !== 200) return log(`演示记忆跳过：读取失败 ${listed.status}（记忆接口可能尚未部署）`);
    const have = (await listed.json()) as { content: string }[];
    // The doctor's candidate may have been confirmed (or rejected) in an earlier demo: confirmed ones show up here.
    if (have.some((h) => h.content === it.content)) continue;
    const r = await call('POST', '/api/memory', { scope: it.scope, content: it.content, ...(it.scope === 'space' ? { spaceId } : {}) });
    if (r.status !== 201) {
      log(`演示记忆未添加：${r.status} ${(await r.text()).slice(0, 160)}`);
      continue;
    }
    added++;
  }
  log(added > 0 ? `演示记忆：新增 ${added} 条（医生提出的空间候选待管理员在 控制台 › 记忆管理 › 空间 确认）` : '演示记忆已就绪');
}
