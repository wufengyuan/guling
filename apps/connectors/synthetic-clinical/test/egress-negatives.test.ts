// Spec 013 approval condition 2: the egress rules must not fire on ordinary clinical output (no false positives
// from the "compacted" view that drops separators between digits).
import { describe, expect, it } from 'vitest';
import { scanRequest } from '@guling/core';
import { generate } from '../src/data.ts';

const TENANTS = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);

describe('REQ-EGR-002 出域规则不误报合成临床结果（规格 013 复审条件 2）', () => {
  it('labs, vitals and orders of 20 synthetic tenants (without record numbers and names) raise nothing', () => {
    for (const t of TENANTS) {
      const shown = generate(t).patients.map(({ bed, ward, sex, age, admittedOn, diagnosis, labs, orders, vitals }) => ({ bed, ward, sex, age, admittedOn, diagnosis, labs, orders, vitals }));
      expect(scanRequest({ messages: [{ role: 'tool', content: JSON.stringify(shown) }] }, [])).toEqual([]);
    }
  });

  it('timestamps, tool call ids, decimals and lab series raise nothing', () => {
    const text = [
      '2026-01-03 06:05 2026-01-03 14:05 2026-01-03T22:05:00.000Z 1767225600000',
      'call_12_0 call_133_1 toolu_01AbCdEf 3fa85f64-5717-4562-b3fc-2c963f66afa6',
      'K 3.2 3.5 4.1 4.8 5.6；Na 137 139 141 143；BP 128/76 132/80；HR 88 92 104',
      '血糖 6.1 7.8 11.2 13.5 mmol/L，HbA1c 7.2%，剂量 0.5 g tid × 3 天，输液 100 mL/h',
      '金额 1,234,567.89 元；编号 2026-0001-0002-0003',
    ].join('\n');
    expect(scanRequest({ text }, [])).toEqual([]);
  });
});
