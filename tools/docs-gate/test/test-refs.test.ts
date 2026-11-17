import { describe, expect, it } from 'vitest';
import { declaredTestNames, missingTestRefs, referencedTestNames } from '../src/test-refs.ts';

describe('NFR-SEC-008 红队文件引用的测试必须存在（规格 039 T015）', () => {
  it('finds `covers:` references and reports the ones no test declares', () => {
    const red = "// covers: `A 一` `B 二`\n// not a ref: `C`\nit('X', () => {});";
    expect(referencedTestNames(red)).toEqual(['A 一', 'B 二']);
    expect([...declaredTestNames("it('A 一', () => {});\ntest(\"Z\", () => {});")]).toEqual(['A 一', 'Z']);
    expect(missingTestRefs([{ file: 'e2e/personal/x.isolation.test.ts', source: red }], ["it('A 一', () => {})"])).toEqual(['e2e/personal/x.isolation.test.ts 引用的测试不存在：B 二']);
  });
});
