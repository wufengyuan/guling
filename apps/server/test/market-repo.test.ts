import { createHmac } from 'node:crypto';
// Spec 041 AC12 (design 6, R122): in a fallback review the repository view is bound to the assignment row's single
// version — every other query throws. Pure unit test over a recording stand-in repository.
import { describe, expect, it } from 'vitest';
import { fallbackScope, type TenantMarketRepository } from '@guling/core';

const T = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const SHA = 'a'.repeat(64);

function recording() {
  const calls: string[] = [];
  const repo = {
    version: async (t: string, v: string) => (calls.push(`version ${t} ${v}`), { versionId: v, sha256: SHA }),
    archive: async (t: string, sha: string) => (calls.push(`archive ${t} ${sha}`), Buffer.from('x')),
    decide: async (t: string, v: string) => void calls.push(`decide ${t} ${v}`),
  } as unknown as TenantMarketRepository;
  return { calls, repo };
}

describe('兜底审核的仓储范围', () => {
  it('REQ-PLG-004 兜底上下文中仓储拒绝该版本以外的一切查询', async () => {
    const { calls, repo } = recording();
    const scoped = fallbackScope(repo, { tenantId: T, versionId: V });
    await expect(scoped.archive(T, SHA)).rejects.toMatchObject({ publicCode: 'version-not-found' });
    await expect(scoped.version(T, OTHER)).rejects.toMatchObject({ publicCode: 'version-not-found' });
    await expect(scoped.version(OTHER, V)).rejects.toMatchObject({ publicCode: 'version-not-found' });
    expect(await scoped.version(T, V)).toMatchObject({ versionId: V });
    await expect(scoped.archive(T, 'b'.repeat(64))).rejects.toMatchObject({ publicCode: 'version-not-found' });
    await expect(scoped.archive(OTHER, SHA)).rejects.toMatchObject({ publicCode: 'version-not-found' });
    expect((await scoped.archive(T, SHA)).toString()).toBe('x');
    await expect(scoped.decide(T, OTHER, 'm', 'approve', null)).rejects.toMatchObject({ publicCode: 'version-not-found' });
    await scoped.decide(T, V, 'm', 'approve', null);
    expect(Object.keys(scoped).toSorted()).toEqual(['archive', 'decide', 'otherTenantAdmins', 'version']);
    expect(calls).toEqual([`version ${T} ${V}`, `archive ${T} ${SHA}`, `decide ${T} ${V}`]);
  });
});

describe('冲突锁的取得顺序（安全复审 L4）', () => {
  it('REQ-PLG-004 开放与发布都先取平台锁，再按租户 id 取租户锁', async () => {
    const { MarketService, PLATFORM_LOCK, tenantLock } = await import('@guling/core');
    const locks: bigint[][] = [];
    const tenant = {
      lock: async (k: readonly bigint[]) => void locks.push([...k]),
      openingConflicts: async () => [],
      open: async (_t: string, id: string) => id,
      platformOffer: async () => [],
    } as unknown as TenantMarketRepository;
    const platform = {
      version: async () => ({ versionId: V, entryId: 'e', reviewerId: 'p2', state: 'pending-review', sha256: SHA, content: null }),
      openingTenants: async () => [OTHER, T],
      decide: async () => ({ entryId: 'e', blocked: [] }),
    };
    const svc = new MarketService({ hmac: { hmac: async (_t: string, d: Uint8Array) => ({ mac: createHmac('sha256', 'test').update(d).digest(), kekVersion: 1 }) }, tenant, platform: platform as never, audit: { record: () => undefined } });
    const admin = { tenantId: T, memberId: 'm', platformAdmin: true, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
    await svc.openPlatformEntry(admin, { entryId: V });
    await svc.openPlatformEntry(admin, { all: true, confirm: true });
    await svc.decidePlatformVersion({ ...admin, memberId: 'p2' }, V, { decision: 'approve', archiveSha256: SHA });
    expect(locks[0]).toEqual([PLATFORM_LOCK, tenantLock(T)]);
    expect(locks[1]).toEqual([PLATFORM_LOCK, tenantLock(T)]);
    expect(locks.slice(2)).toEqual([[PLATFORM_LOCK], [T, OTHER].toSorted().map(tenantLock)]);
  });
});
