// Spec 027 AC7: the connector's hourly budget (session and member caps, narrow pause, LRU bound).
import { describe, expect, it } from 'vitest';
import { HOURLY, HourlyBudget } from '../src/budget.ts';

describe('REQ-TEN-005 成员过窄查询达到阈值后暂停统计查询', () => {
  it('the fifth narrow refusal within 60 minutes pauses aggregates for 60 minutes; row and dictionary templates go on', () => {
    let now = 0;
    const b = new HourlyBudget(() => now);
    for (let i = 0; i < 4; i++) b.narrow('t', 'm');
    expect(b.take('t', 's', 'm', true)).toBe('ok');
    b.narrow('t', 'm');
    expect(b.take('t', 's', 'm', true)).toBe('lake-paused');
    expect(b.take('t', 's', 'm', false)).toBe('ok');
    now += 61 * 60_000;
    expect(b.take('t', 's', 'm', true)).toBe('ok');
  });

  it('session ≤ 100 and member ≤ 300 calls per 60 minutes (refused calls count too)', () => {
    let now = 0;
    const b = new HourlyBudget(() => now);
    for (let i = 0; i < HOURLY.session; i++) expect(b.take('t', 's1', 'm', false)).toBe('ok');
    expect(b.take('t', 's1', 'm', false)).toBe('lake-budget');
    for (let i = 0; i < HOURLY.member - HOURLY.session - 1; i++) b.take('t', `s-${i}`, 'm', false);
    expect(b.take('t', 'fresh', 'm', false)).toBe('lake-budget');
    expect(b.take('t', 'fresh', 'other', false)).toBe('ok');
    now += 61 * 60_000;
    expect(b.take('t', 's1', 'm', false)).toBe('ok');
  });

  it('keys are bounded (LRU)', () => {
    const b = new HourlyBudget();
    for (let i = 0; i < 6000; i++) b.take('t', `s-${i}`, `m-${i}`, false);
    expect(b.size).toBeLessThanOrEqual(10_000);
  });
});
