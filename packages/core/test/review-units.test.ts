// Spec 022 AC5 (security review H2, low items): review units of a request body or a tool result. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { reviewUnits } from '../src/index.ts';

const texts = (v: unknown) => reviewUnits(v).map((u) => u.text);

describe('REQ-EGR-003 复核单元（规格 022 AC5）', () => {
  it('REQ-EGR-003 复核单元：含字母且长度 ≥ 2 的字符串与键', () => {
    expect(texts({ note: '血压正常', n: 135, id: 'x', ok: true, list: ['ab', '12', '--'] }).toSorted()).toEqual(['ab', 'id', 'list', 'n x', 'note', 'ok', '血压正常'].toSorted());
  });

  it('REQ-EGR-003 复核单元：嵌套 JSON 原文与解析值', () => {
    const raw = '{"name": "张三", "note":"x"}'; // not the canonical serialisation (spaces)
    const t = texts({ arguments: raw });
    expect(t).toContain('张三');
    expect(t).toContain('name');
    expect(t).toContain('note');
    // The raw view: JSON structure characters replaced by spaces.
    expect(t.some((u) => u.includes('name') && u.includes('张三') && !u.includes('{'))).toBe(true);
  });

  it('REQ-EGR-003 复核单元：重复键藏内容被复核', () => {
    const raw = '{"a":"患者李四住幸福路8号","a":"正常"}';
    const t = texts({ arguments: raw });
    // Parsing keeps only the last value; the raw view still carries the hidden one.
    expect(t.some((u) => u.includes('患者李四住幸福路8号'))).toBe(true);
  });

  it('REQ-EGR-003 复核单元：规范序列化例外（原文等于解析值的规范序列化时不另行复核）', () => {
    const raw = JSON.stringify({ name: '张三', note: '血压正常' });
    const t = texts({ arguments: raw });
    expect(t.toSorted()).toEqual(['arguments', 'name', 'note', '张三', '血压正常'].toSorted());
  });

  it('REQ-EGR-003 复核单元：单字符兄弟字段合并', () => {
    const t = texts({ a: ['张', '三', '住', 1, '址'] });
    expect(t).toContain('张 三 住 址');
    const keys = texts({ 张: 1, 三: 2, note: 'ok' });
    expect(keys).toContain('张 三');
  });

  it('REQ-EGR-003 复核单元：超过 2000 字符按 2000 切窗、重叠 200', () => {
    const long = '甲'.repeat(1000) + '乙'.repeat(3000);
    const units = reviewUnits({ s: long }).filter((u) => u.sources.includes(long));
    expect(units.map((u) => u.text.length)).toEqual([2000, 2000, 400]);
    expect(units[1]!.text.slice(0, 200)).toBe(units[0]!.text.slice(1800));
    // Every window records the original string, so a flagged window replaces the whole value.
    expect(units.every((u) => u.sources[0] === long)).toBe(true);
  });

  it('REQ-EGR-003 复核单元：同一内容只出现一次，来源合并', () => {
    const u = reviewUnits({ a: '同一句话', b: ['同一句话'] }).filter((x) => x.text === '同一句话');
    expect(u).toHaveLength(1);
  });

  it('REQ-EGR-003 复核单元：跨容器单字拆分的姓名成为单元', () => {
    expect(texts({ a: { x: '张' }, b: ['三'], c: [{ d: '丰' }] })).toContain('张 三 丰');
    // Nested JSON text: its own single letters in document order, sourced to the outer string.
    const raw = JSON.stringify({ p: ['李'], q: { r: '四' } });
    expect(reviewUnits({ args: raw }).find((u) => u.text === '李 四')?.sources).toEqual([raw]);
  });
});
