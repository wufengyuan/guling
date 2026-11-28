// Spec 056 package B: the demo knowledge base seed — every document is accepted by the intake rules (no sensitive
// identifiers, L0–L2, chunks with headings), the seed writes the second version of the follow-up guide, and a second run
// adds nothing. Fake HTTP calls; synthetic documents only.
import { describe, expect, it } from 'vitest';
import { prepareContent } from '../../../packages/core/src/knowledge/index.ts';
import { KB_DEMO_DOCS, seedKnowledge } from '../src/demo-seed-knowledge.ts';

describe('REQ-KB-002 演示知识库种子（规格 056 包 B）', () => {
  it('REQ-KB-002 每个合成文档都通过入库检查且版本内容不同', () => {
    for (const d of KB_DEMO_DOCS) {
      expect(d.title).toContain('合成');
      const shas = d.versions.map((v) => prepareContent(v, d.format, d.title).sha);
      expect(new Set(shas).size).toBe(shas.length);
    }
    expect(prepareContent(KB_DEMO_DOCS[0]!.versions[1]!, 'markdown').chunks.some((c) => c.heading === '门诊随访规范（合成） › 随访频率' && c.text.includes('每两周'))).toBe(true);
  });

  it('REQ-KB-002 写入演示内科并上传第 2 版；再次运行不重复写入', async () => {
    const titles: string[] = [];
    const calls: string[] = [];
    const call = async (method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`);
      if (path === '/api/admin/spaces') return { status: 200, json: [{ id: 's1', name: '演示内科', status: 'active' }], text: '' };
      if (method === 'GET') return { status: 200, json: titles.map((title) => ({ title, status: 'active' })), text: '' };
      if (path.endsWith('/kb/documents')) {
        titles.push((body as { title: string }).title);
        return { status: 201, json: { document: { id: `d${titles.length}` } }, text: '' };
      }
      return { status: 201, json: {}, text: '' };
    };
    const logs: string[] = [];
    await seedKnowledge(call, (s) => logs.push(s));
    expect(titles).toEqual(KB_DEMO_DOCS.map((d) => d.title));
    expect(calls.filter((c) => c === 'POST /api/admin/kb/documents/d1/versions')).toHaveLength(1);
    const before = calls.length;
    await seedKnowledge(call, (s) => logs.push(s));
    expect(calls.slice(before).every((c) => c.startsWith('GET'))).toBe(true);
    expect(logs.at(-1)).toContain('新增 0 个');
  });
});
