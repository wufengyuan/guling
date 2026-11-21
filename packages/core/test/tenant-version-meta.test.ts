// Spec 045 T004 (AC4, design 2.9): one mapping of tenant version metadata; a fallback reviewer's id only for that reviewer.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { toTenantVersionMeta, type VersionMeta } from '../src/index.ts';

const meta = (o: Partial<VersionMeta>): VersionMeta => ({ source: 'tenant', versionId: randomUUID(), entryId: randomUUID(), entryTitle: '合成', packageName: 'p', version: '1.0.0', state: 'pending-review', rejectCode: null, installSuspended: false, submittedBy: randomUUID(), reviewerId: randomUUID(), fallbackReview: false, createdAt: new Date(0), decidedAt: null, sha256: '0'.repeat(64), ...o });

describe('AC4 兜底审核人标识隐藏', () => {
  it('REQ-PLG-004 兜底且调用者不是审核人时 reviewerId 为 null', () => {
    const pa = randomUUID();
    const m = meta({ reviewerId: pa, fallbackReview: true });
    expect(toTenantVersionMeta(m, randomUUID()).reviewerId).toBeNull();
    expect(toTenantVersionMeta(m, m.submittedBy).reviewerId).toBeNull();
    expect(toTenantVersionMeta(m, pa).reviewerId).toBe(pa);
    const n = meta({ fallbackReview: false });
    expect(toTenantVersionMeta(n, randomUUID()).reviewerId).toBe(n.reviewerId);
    // The input is not mutated.
    expect(m.reviewerId).toBe(pa);
  });

  it('REQ-PLG-004 租户版本元数据只经映射函数返回（静态检查）', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'market', 'market-service.ts'), 'utf8');
    const body = (name: string) => {
      const start = src.indexOf(`  async ${name}(`);
      expect(start, name).toBeGreaterThan(0);
      const next = src.indexOf('\n  async ', start + 10);
      return src.slice(start, next === -1 ? undefined : next);
    };
    for (const fn of ['listTenantVersions', 'getTenantVersion', 'submitTenantVersion']) expect(body(fn), fn).toMatch(/toTenantVersionMeta\(/);
    // Every `return { status: …, meta: … }` of the tenant upload goes through the mapping.
    for (const m of body('submitTenantVersion').matchAll(/status: 20[01] as const, meta: ([^}]+)\}/g)) expect(m[1]).toMatch(/^toTenantVersionMeta\(/);
    // The author's own views hide the fallback reviewer too.
    expect(body('authorVersions')).toMatch(/fallbackReview \? null/);
  });
});
