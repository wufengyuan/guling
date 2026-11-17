// Spec 039 T015: a red-team file may delegate cases to other tests by name ("covered by …"). Every name it references
// (backticked on a `// covers:` comment line) must be the exact name of an `it(…)` / `test(…)` somewhere in the repository.

/** Backticked names on `// covers:` lines. */
export function referencedTestNames(source: string): string[] {
  const out: string[] = [];
  for (const line of source.split('\n')) {
    const m = /^\s*\/\/\s*covers:\s*(.*)$/.exec(line);
    if (m === null) continue;
    for (const n of m[1]!.matchAll(/`([^`]+)`/g)) out.push(n[1]!);
  }
  return out;
}

/** Test names declared with a string literal (`it('…'`, `it("…"`, `test('…'`, `it.each(…)('…'` not included). */
export function declaredTestNames(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(/\b(?:it|test)\(\s*(['"`])((?:(?!\1).)+)\1/g)) out.add(m[2]!);
  return out;
}

export function missingTestRefs(referencing: { file: string; source: string }[], allTests: string[]): string[] {
  const declared = new Set<string>();
  for (const s of allTests) for (const n of declaredTestNames(s)) declared.add(n);
  return referencing.flatMap(({ file, source }) => referencedTestNames(source).filter((n) => !declared.has(n)).map((n) => `${file} 引用的测试不存在：${n}`));
}
