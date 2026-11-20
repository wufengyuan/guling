// Spec 043 AC4 (core): the space's authoring tool allow list — kept on save (bound to entry and tool), at most 64 items,
// malformed items refused with `authoring-tool-invalid`, duplicates collapsed. The data plane re-judges every item on each
// list and call (apps/data-plane/test/authoring-tools.isolation.test.ts). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { spaceConfigOf } from '../src/index.ts';

describe('规格 043 AC4 空间的创作工具允许清单', () => {
  it('REQ-PLG-005 允许清单按（条目、工具）保存，缺省为空', () => {
    expect(spaceConfigOf({}).authoringToolAllowlist).toEqual([]);
    expect(spaceConfigOf({ authoringToolAllowlist: [{ entryId: 'synth', tool: 'ward_list' }, { entryId: 'synth', tool: 'ward_list' }] }).authoringToolAllowlist).toEqual([{ entryId: 'synth', tool: 'ward_list' }]);
  });

  it('REQ-PLG-005 格式不合规或超过 64 项即拒绝', () => {
    for (const bad of [{}, 'x', [{ entryId: 'synth' }], [{ entryId: 'synth', tool: 'a b' }], [{ entryId: 'synth', tool: 'x', extra: 1 }], Array.from({ length: 65 }, (_, i) => ({ entryId: 'e', tool: `t${i}` }))]) {
      expect(() => spaceConfigOf({ authoringToolAllowlist: bad })).toThrow(expect.objectContaining({ publicCode: 'authoring-tool-invalid' }));
    }
  });
});
