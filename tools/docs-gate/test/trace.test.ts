import { describe, expect, it } from 'vitest';
import { checkAdrIndex, checkTrace, expandRefs } from '../src/trace.ts';

const prd = `
### REQ-KER-001 契约
- **优先级**：P0 · **步骤**：1.7
### REQ-KER-002 令牌
- **优先级**：P0 · **步骤**：1.2、1.9
### NFR-PERF-001 网关
### NFR-PERF-002 PEP
`;

const roadmap = `
| 步骤 | 内容 | REQ | 完成标准 | 状态 |
|---|---|---|---|---|
| 1.2 ∥ | V1 | REQ-KER-002 | x | todo |
| 1.7 | port | REQ-KER-001 | x | todo |
| 1.9 | dsh | REQ-KER-002/005 | x | todo |
| 4.9 ◆ | 验收 | NFR-PERF-* | x | todo |
`;

describe('docs-gate 追溯检查', () => {
  it('expands slash and wildcard shorthand', () => {
    expect(expandRefs('REQ-KER-002/005, NFR-PERF-*', ['NFR-PERF-001', 'NFR-PERF-002'])).toEqual([
      'REQ-KER-002',
      'REQ-KER-005',
      'NFR-PERF-001',
      'NFR-PERF-002',
    ]);
  });

  it('flags undefined references only, when everything else is consistent', () => {
    const problems = checkTrace([prd], roadmap);
    expect(problems).toEqual([{ kind: 'undefined-id', id: 'REQ-KER-005', detail: '路线图引用了不存在的编号' }]);
  });

  it('flags requirements no step references and steps that do not list a claiming requirement', () => {
    const problems = checkTrace([prd + '\n### REQ-KER-003 孤儿\n- **步骤**：1.7\n'], roadmap);
    expect(problems.map((p) => `${p.kind}:${p.id}`)).toEqual(
      expect.arrayContaining(['unplanned-id:REQ-KER-003', 'step-not-listing-id:REQ-KER-003']),
    );
  });

  it('flags a claimed step that does not exist', () => {
    const problems = checkTrace(['### REQ-X-001 a\n- **步骤**：9.9\n'], '| 9.1 | x | REQ-X-001 | x | todo |');
    expect(problems).toContainEqual({ kind: 'step-missing', id: 'REQ-X-001', detail: '需求声明的步骤 9.9 不在路线图中' });
  });

  it('checks ADR index both ways', () => {
    expect(checkAdrIndex('[A](0001-a.md) [B](0002-b.md)', ['0001-a.md', '0003-c.md'])).toEqual([
      'ADR 文件未登记到索引：0003-c.md',
      'ADR 索引引用了不存在的文件：0002-b.md',
    ]);
  });
});
