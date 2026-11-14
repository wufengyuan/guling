// Spec 011 AC2/AC3: deterministic, per-tenant, obviously synthetic data; care teams partition the patients.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BEDS_PER_WARD, WARDS, generate, teamOf } from '../src/data.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('REQ-DP-008 合成数据（规格 011 AC2）', () => {
  afterEach(() => vi.useRealTimers());

  it('is deterministic per tenant and never reads the clock', () => {
    const first = generate(A);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2031-06-30T12:00:00Z'));
    expect(generate(A)).toEqual(first);
  });

  it('differs between tenants', () => {
    const a = new Set(generate(A).patients.map((p) => p.mrn));
    const b = generate(B).patients.map((p) => p.mrn);
    expect(b.filter((m) => a.has(m)).length).toBeLessThan(b.length / 2);
  });

  it('looks synthetic at a glance and carries no ID card, phone or address patterns', () => {
    const data = generate(A);
    const mrns = data.patients.map((p) => p.mrn);
    expect(new Set(mrns).size).toBe(mrns.length);
    for (const p of data.patients) {
      expect(p.mrn).toMatch(/^SYN\d{8}$/);
      expect(p.name).toMatch(/^测试[甲乙丙丁戊己庚辛壬癸]\d{2}$/);
      expect(p.bed).toMatch(/^(C3|R2|E5)-\d{2}$/);
      expect(p.bed.startsWith(`${p.ward}-`)).toBe(true);
      expect(p.age).toBeGreaterThanOrEqual(18);
      expect(p.age).toBeLessThanOrEqual(90);
      expect(p.labs.length).toBeGreaterThanOrEqual(4);
      expect(p.labs.length).toBeLessThanOrEqual(6);
      expect(p.orders.length).toBeGreaterThanOrEqual(2);
      expect(p.orders.length).toBeLessThanOrEqual(4);
      expect(p.vitals).toHaveLength(3);
    }
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/\d{17}[\dXx]/); // resident ID card
    expect(text).not.toMatch(/(?<!\d)1[3-9]\d{9}(?!\d)/); // mobile phone
    expect(text).not.toMatch(/省|市|区\d|路|街|号楼/); // addresses
    // Every date derives from the fixed base date 2026-01-01.
    for (const date of text.match(/\d{4}-\d{2}-\d{2}/g) ?? []) expect(date.startsWith('2026-01')).toBe(true);
  });

  it('wards hold 8–11 of their 12 beds; the census matches the patients', () => {
    const data = generate(A);
    expect(data.census.map((w) => w.code)).toEqual(WARDS.map((w) => w.code));
    for (const w of data.census) {
      expect(w.beds).toBe(BEDS_PER_WARD);
      expect(w.occupied).toBeGreaterThanOrEqual(8);
      expect(w.occupied).toBeLessThanOrEqual(11);
      expect(data.patients.filter((p) => p.ward === w.code)).toHaveLength(w.occupied);
    }
  });
});

describe('REQ-TEN-006 诊疗组（规格 011 AC3）', () => {
  it('every patient belongs to exactly one of three teams, and members are spread over all three', () => {
    const data = generate(A);
    for (const p of data.patients) expect([0, 1, 2]).toContain(p.team);
    const teams = new Set(Array.from({ length: 30 }, (_, i) => teamOf(A, `member-${i}`)));
    expect([...teams].toSorted()).toEqual([0, 1, 2]);
    expect(teamOf(A, 'member-1')).toBe(teamOf(A, 'member-1'));
  });
});
