// Spec 022 AC5 (security review M6): content-addressed caches scoped per (tenant, space) or (tenant, instance), with
// per-scope and global bounds and a lifetime; keys only through the deployment CryptoSuite.
import { describe, expect, it } from 'vitest';
import { INTL, SM, testSuite } from '@guling/crypto';
import { ScopedCache, scopeKey } from '../src/index.ts';

const T1 = '00000000-0000-4000-8000-000000000001';
const T2 = '00000000-0000-4000-8000-000000000002';

describe('REQ-EGR-003 分作用域缓存（规格 022 AC5）', () => {
  it('REQ-EGR-003 作用域隔离（他租户、他空间不命中）', () => {
    const c = new ScopedCache<number>({ suite: testSuite() });
    c.set(scopeKey({ tenantId: T1, spaceId: 's1' }), '内容', 1);
    expect(c.get(scopeKey({ tenantId: T1, spaceId: 's1' }), '内容')).toBe(1);
    expect(c.get(scopeKey({ tenantId: T1, spaceId: 's2' }), '内容')).toBeUndefined();
    expect(c.get(scopeKey({ tenantId: T2, spaceId: 's1' }), '内容')).toBeUndefined();
    expect(c.get(scopeKey({ tenantId: T1, instanceId: 's1' }), '内容')).toBeUndefined();
    expect(scopeKey({ tenantId: T1, instanceId: 'i', backend: 'cloud' })).toBe(`t:${T1}|i:i|b:cloud`);
  });

  it('REQ-EGR-003 上限与淘汰：每个作用域上限、全局满时从条目最多的作用域淘汰最旧的', () => {
    const c = new ScopedCache<number>({ suite: testSuite(), perScope: 3, global: 5 });
    for (let i = 0; i < 4; i++) c.set('a', `a${i}`, i);
    expect(c.get('a', 'a0')).toBeUndefined(); // per-scope bound: oldest out
    expect(c.get('a', 'a3')).toBe(3);
    c.set('b', 'b0', 0);
    c.set('b', 'b1', 1);
    expect(c.size).toBe(5);
    c.set('c', 'c0', 0); // global full: the largest scope (a, 3 entries) loses its oldest
    expect(c.size).toBe(5);
    expect(c.get('a', 'a1')).toBeUndefined();
    expect(c.get('b', 'b0')).toBe(0);
    expect(c.get('c', 'c0')).toBe(0);
  });

  it('REQ-EGR-003 命中即刷新（近似 LRU）', () => {
    const c = new ScopedCache<number>({ suite: testSuite(), perScope: 2 });
    c.set('a', 'x', 1);
    c.set('a', 'y', 2);
    c.get('a', 'x');
    c.set('a', 'z', 3);
    expect(c.get('a', 'x')).toBe(1);
    expect(c.get('a', 'y')).toBeUndefined();
  });

  it('REQ-EGR-003 生存期 24 小时', () => {
    let now = 0;
    const c = new ScopedCache<number>({ suite: testSuite(), now: () => now });
    c.set('a', 'x', 1);
    now = 24 * 3600_000 - 1;
    expect(c.get('a', 'x')).toBe(1);
    now += 24 * 3600_000;
    expect(c.get('a', 'x')).toBeUndefined();
  });

  it('NFR-CMP-001 原语清单：出域复核缓存键', () => {
    // Only digests are kept, computed by the deployment suite (intl SHA-256, sm SM3); never the text.
    for (const suite of [INTL, SM]) {
      const c = new ScopedCache<number>({ suite });
      c.set('a', '张三住幸福路', 1);
      const keys = c.keysForTest('a');
      expect(keys).toEqual([suite.hash.hex(Buffer.from('张三住幸福路', 'utf8'))]);
      expect(keys.join('')).not.toContain('张三');
    }
  });
});
