// Spec 024 AC21 / AC29 / AC31: executor working directories on the executor host's own volume.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clearExecutorWork, prepareExecutorWork, purgeExecutorWork, removeExecutorWork } from '../src/executor-work.ts';

const T = '11111111-1111-4111-8111-111111111111';
const X1 = '00000000-0000-4000-8000-0000000000e1';
const X2 = '00000000-0000-4000-8000-0000000000e2';
const roots: string[] = [];
const fresh = () => {
  const r = mkdtempSync(join(tmpdir(), 'guling-exec-work-'));
  roots.push(r);
  return r;
};
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('REQ-KER-003 执行者工作目录', () => {
  it('REQ-KER-003 执行者 AGENTS.md 只含固定文本（宿主一侧：只写给定说明与根标记）', () => {
    const root = fresh();
    const dir = prepareExecutorWork(root, T, X1, { instructions: '# 古灵执行者\n固定说明', rootMarker: '.guling-root' });
    expect(readdirSync(dir).toSorted()).toEqual(['.guling-root', 'AGENTS.md']);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('# 古灵执行者\n固定说明');
    expect(() => prepareExecutorWork(root, T, X1, { instructions: 'x', rootMarker: '.guling-root' })).toThrow();
    expect(() => prepareExecutorWork(root, '../x', X1, { instructions: 'x', rootMarker: '.guling-root' })).toThrow();
    expect(() => prepareExecutorWork(root, T, X2, { instructions: 'x'.repeat(4097), rootMarker: '.guling-root' })).toThrow();
    expect(() => prepareExecutorWork(root, T, X2, { instructions: 'x', rootMarker: '../AGENTS.md' })).toThrow();
    removeExecutorWork(root, T, X1);
    expect(existsSync(dir)).toBe(false);
    removeExecutorWork(root, T, X1); // idempotent
  });

  it('REQ-KER-003 执行者工作目录的崩溃残留由清理任务删除', () => {
    const root = fresh();
    const outside = fresh();
    writeFileSync(join(outside, 'keep-me'), 'outside');
    prepareExecutorWork(root, T, X1, { instructions: 'a', rootMarker: '.guling-root' });
    prepareExecutorWork(root, T, X2, { instructions: 'b', rootMarker: '.guling-root' });
    // Leftovers: a stray file, a link to a directory outside the volume (removed as a link, never followed), a bad name.
    writeFileSync(join(root, T, 'stray.txt'), 'x');
    symlinkSync(outside, join(root, T, '00000000-0000-4000-8000-0000000000e3'));
    mkdirSync(join(root, 'not-a-tenant'));
    symlinkSync(outside, join(root, '22222222-2222-4222-8222-222222222222'));
    const removed = purgeExecutorWork(root, [{ tenantId: T, executorId: X1 }]);
    expect(removed).toBe(5);
    expect(readdirSync(root)).toEqual([T]);
    expect(readdirSync(join(root, T))).toEqual([X1]);
    expect(lstatSync(join(root, T, X1)).isDirectory()).toBe(true);
    expect(readFileSync(join(outside, 'keep-me'), 'utf8')).toBe('outside');
    // At host start nothing survives.
    expect(clearExecutorWork(root)).toBe(1);
    expect(readdirSync(join(root, T))).toEqual([]);
    expect(purgeExecutorWork(join(root, 'missing'), [])).toBe(0);
  });

  it('REQ-KER-003 清理不删除读取保留清单之后才建的目录（安全审查 L8）', () => {
    const root = fresh();
    prepareExecutorWork(root, T, X1, { instructions: 'a', rootMarker: '.guling-root' });
    const cutoff = lstatSync(join(root, T, X1)).mtimeMs;
    // X1 is not in `keep` (created after the server read it): kept while its mtime is not before the cutoff.
    expect(purgeExecutorWork(root, [], cutoff)).toBe(0);
    expect(readdirSync(join(root, T))).toEqual([X1]);
    expect(purgeExecutorWork(root, [], cutoff + 1)).toBe(1);
    expect(readdirSync(join(root, T))).toEqual([]);
  });

  it('REQ-KER-003 租户目录被换成链接时从不经它写入', () => {
    const root = fresh();
    const outside = fresh();
    symlinkSync(outside, join(root, T));
    expect(() => prepareExecutorWork(root, T, X1, { instructions: 'a', rootMarker: '.guling-root' })).toThrow();
    expect(readdirSync(outside)).toEqual([]);
  });
});
