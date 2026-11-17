import { describe, expect, it } from 'vitest';
import plugin from '../src/main.ts';
import { bmiOf } from '../src/tools.ts';

describe('p-bmi', () => {
  it('computes BMI and its category from the synthetic table', () => {
    expect(bmiOf(170, 65)).toEqual({ bmi: 22.5, category: '正常' });
    expect(bmiOf(160, 45)).toEqual({ bmi: 17.6, category: '偏瘦' });
    expect(bmiOf(175, 80)).toEqual({ bmi: 26.1, category: '超重' });
    expect(bmiOf(165, 90)).toEqual({ bmi: 33.1, category: '肥胖' });
  });

  it('is one read-only L0 tool', () => {
    expect(plugin.name).toBe('p-bmi');
    expect(plugin.tools.map((t) => [t.name, t.kind, t.level])).toEqual([['bmi_category', 'read', 'L0']]);
  });
});
