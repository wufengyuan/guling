import { describe, expect, it } from 'vitest';
import plugin from '../src/main.ts';
import { interpret } from '../src/tools.ts';

describe('p-template', () => {
  it('judges a value against the synthetic reference range', () => {
    expect(interpret('demo-glu', 5.0).status).toBe('正常');
    expect(interpret('demo-glu', 7.2).status).toBe('偏高');
    expect(interpret('demo-hb', 100).status).toBe('偏低');
    expect(() => interpret('unknown', 1)).toThrow('未知的检验项目');
  });

  it('declares read-only tools at L0', () => {
    expect(plugin.tools.every((t) => t.kind === 'read' && t.level === 'L0')).toBe(true);
  });
});
