// Spec 042 AC5 (design 2.3): the restricted Markdown renderer only produces text nodes and whitelisted elements.
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { inline, MD_MAX_BYTES, parseBlocks, SafeMarkdown } from '../src/components/SafeMarkdown.tsx';

describe('规格 042 受限 Markdown', () => {
  it('REQ-CH-008 受限 Markdown 渲染不产生链接、图片、脚本或原始 HTML', () => {
    const input = [
      '# 标题',
      '<script>alert(1)</script>',
      '[点我](javascript:alert(1)) 与 ![图](https://example.invalid/x.png)',
      '<img src=x onerror=alert(1)>',
      '<div onclick="x">原始 HTML 块</div>',
      '- 列表 **粗体** `代码`',
      '| 列 | 值 |',
      '|---|---|',
      '| a | b |',
      '```',
      '<b>代码块</b>',
      '```',
      `超长行 ${'x'.repeat(5000)}`,
      '隐藏\u202e字符\u200b',
    ].join('\n');
    const { container } = render(<SafeMarkdown text={input} />);
    expect(container.querySelector('script, a, img, iframe, object, embed, [onclick], [onerror], div[onclick]')).toBeNull();
    expect(container.querySelectorAll('[href], [src]').length).toBe(0);
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.textContent).toContain('点我（javascript:alert(1');
    expect(container.querySelector('h3')?.textContent).toBe('标题');
    expect(container.querySelector('strong')?.textContent).toBe('粗体');
    expect([...container.querySelectorAll('table td')].map((td) => td.textContent)).toEqual(['列', '值', 'a', 'b']);
    expect(container.querySelector('pre')?.textContent).toBe('<b>代码块</b>');
    expect(container.textContent).not.toMatch(/[\u202e\u200b]/);
  });

  it('REQ-CH-008 受限 Markdown 按 UTF-8 字节截断（安全审查 I2）', () => {
    // 3-byte characters: a UTF-16 cut at 64 Ki units would keep ~192 KiB.
    const r = parseBlocks('合'.repeat(MD_MAX_BYTES));
    expect(r.truncated).toBe(true);
    const kept = r.blocks.map((b) => ('text' in b ? b.text : '')).join('');
    expect(new TextEncoder().encode(kept).length).toBeLessThanOrEqual(MD_MAX_BYTES);
    expect(kept.length).toBeGreaterThan(20_000);
    expect(kept).not.toContain('\uFFFD');
    expect(parseBlocks('短文本').truncated).toBe(false);
  });

  it('REQ-CH-008 受限 Markdown 解析在病态输入上为线性时间', () => {
    const cases = ['['.repeat(60_000), '`'.repeat(60_001), '*a'.repeat(30_000), `${'[x]('.repeat(15_000)}`, '_'.repeat(60_000)];
    for (const c of cases) {
      const t0 = performance.now();
      for (const b of parseBlocks(c).blocks) if ('text' in b) inline(b.text, 'k');
      // A quadratic scan of 60 000 characters takes seconds; linear stays far below this bound even on a loaded machine.
      expect(performance.now() - t0, c.slice(0, 8)).toBeLessThan(2000);
    }
  });
});
