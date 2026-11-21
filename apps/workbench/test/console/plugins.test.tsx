// Spec 038 design 7: the review page shows the source as plain text with invisible and bidi characters escaped.
import { describe, expect, it } from 'vitest';
import { escapeInvisible } from '../../src/console/PluginsPage.tsx';

describe('REQ-FAC-004 插件审核页', () => {
  it('NFR-SEC-001 源码中的不可见与双向控制字符以 \\u 转义显示', () => {
    expect(escapeInvisible('const a = 1;‮ // 注释​')).toBe('const a = 1;\\u{202e} // 注释\\u{200b}');
    expect(escapeInvisible('普通文本\n下一行\t缩进')).toBe('普通文本\n下一行\t缩进');
  });
});
