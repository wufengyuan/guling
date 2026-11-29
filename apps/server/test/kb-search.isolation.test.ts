// Spec 056 P1 (REQ-KB-003): the built-in kb_search end to end — server → data plane PEP → the knowledge base read
// (migration 0065). A session reads only its own space's current versions within the purpose's level (clinical L2,
// research L1); another space's documents never appear; every call is audited as `tool.called`. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessStack, type AccessStack } from './access-stack.ts';

let s: AccessStack;
const doc = async (spaceId: string, title: string, level: string, content: string) => {
  const r = await s.req('POST', `/api/admin/spaces/${spaceId}/kb/documents`, s.cookies.admin!, { title, level, format: 'text', content });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
beforeAll(async () => {
  s = await accessStack('kbs');
  await doc(s.A, '门诊随访规范（合成）', 'L0', '随访电话统一称为随访专线。');
  await doc(s.A, '病区交接要点（合成）', 'L2', '随访专线的病区内部转接说明。');
  await doc(s.B, '他空间文档（合成）', 'L0', '随访专线在他空间的叫法。');
}, 300_000);
afterAll(async () => s?.close());

describe('REQ-KB-003 kb_search 只读本空间知识库（规格 056 P1）', () => {
  it('REQ-KB-003 临床会话读到本空间 L0–L2 的带出处片段，他空间的文档不出现，调用被审计', async () => {
    const p = await s.session(s.cookies.x!, s.A, 'clinical');
    const out = await s.call(s.cookies.x!, p.id, 'kb_search', { query: '随访专线' });
    expect(out).toContain('《门诊随访规范（合成）》第 1 版 · 第 1 段');
    expect(out).toContain('病区交接要点（合成）');
    expect(out).not.toContain('他空间');
    const audits = (await s.toolAudits(p.id)).filter((a) => a.tool === 'kb_search');
    expect(audits).toEqual([expect.objectContaining({ decision: 'allow', level: 'L2' })]);
  });

  it('REQ-KB-003 科研会话（L1）读不到 L2 文档', async () => {
    const p = await s.session(s.cookies.x!, s.A, 'research');
    const out = await s.call(s.cookies.x!, p.id, 'kb_search', { query: '随访专线' });
    expect(out).toContain('门诊随访规范（合成）');
    expect(out).not.toContain('病区交接要点');
  });

  it('REQ-KB-003 模型不能指定其他空间（多余参数被拒）', async () => {
    const p = await s.session(s.cookies.x!, s.A, 'clinical');
    const out = await s.call(s.cookies.x!, p.id, 'kb_search', { query: '随访专线', spaceId: s.B });
    expect(out ?? '').not.toContain('他空间');
  });
});
