// Spec 048 AC7 (D5): the platform market and data network entry points go through `can(p, 'platform.…')`; only the
// platform flag opens them, a tenant admin alone is refused, and the public error codes stay the same. Synthetic ids.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeTenantHmac } from './fakes.ts';
import { DataPluginService, MarketService, type Principal } from '../src/index.ts';

const T = randomUUID();
const base: Principal = { tenantId: T, memberId: randomUUID(), platformAdmin: false, tenantRoles: [], spaceRoles: new Map() };
const tenantAdmin: Principal = { ...base, tenantRoles: ['tenant_admin'] };
const platform: Principal = { ...base, platformAdmin: true };

const market = () => {
  const calls: string[] = [];
  const record = (name: string) => async () => (calls.push(name), []);
  const platformRepo = { versions: record('versions'), packageRequests: record('packageRequests'), packageDecisions: record('packageDecisions'), revocationRequests: record('revocationRequests'), fallbackReviews: record('fallbackReviews') };
  const svc = new MarketService({ hmac: fakeTenantHmac, tenant: { versions: record('tenantVersions') } as never, platform: platformRepo as never, audit: { record: () => undefined } as never });
  return { svc, calls };
};

describe('REQ-TEN-002 平台市场与数据网络动作只授予平台身份（规格 048 AC7）', () => {
  it('REQ-TEN-002 平台市场与数据网络动作只授予平台身份、公开错误码不变（市场）', async () => {
    const { svc, calls } = market();
    const entries: [string, (p: Principal) => Promise<unknown>][] = [
      ['listPlatformVersions', (p) => svc.listPlatformVersions(p)],
      ['getPlatformVersion', (p) => svc.getPlatformVersion(p, randomUUID())],
      ['assignPlatformReviewer', (p) => svc.assignPlatformReviewer(p, randomUUID(), randomUUID())],
      ['listPackageRequests', (p) => svc.listPackageRequests(p)],
      ['listPackageDecisions', (p) => svc.listPackageDecisions(p)],
      ['confirmPackageDecision', (p) => svc.confirmPackageDecision(p, randomUUID())],
      ['listRevocationRequests', (p) => svc.listRevocationRequests(p)],
      ['listFallbackReviews', (p) => svc.listFallbackReviews(p)],
      ['getFallbackReview', (p) => svc.getFallbackReview(p, randomUUID())],
      ['registerVulndbImport', (p) => svc.registerVulndbImport(p, { digest: 'a'.repeat(64), updatedAt: new Date(0) })],
      ['withUploadSlot(platform)', (p) => svc.withUploadSlot(p, 'platform', async () => calls.push('upload'))],
    ];
    for (const who of [base, tenantAdmin]) {
      for (const [name, call] of entries) await expect(call(who), name).rejects.toMatchObject({ status: 403, publicCode: 'market-forbidden' });
    }
    expect(calls).toEqual([]);
    // The platform flag passes the gate (the stub repositories answer the list calls).
    await expect(svc.listPlatformVersions(platform)).resolves.toEqual([]);
    await expect(svc.withUploadSlot(platform, 'platform', async () => 'ran')).resolves.toBe('ran');
    // …and never opens the tenant market (tenant admin role only).
    await expect(svc.listTenantVersions(platform)).rejects.toMatchObject({ status: 403, publicCode: 'market-forbidden' });
    await expect(svc.withUploadSlot(platform, 'tenant', async () => 'ran')).rejects.toMatchObject({ status: 403, publicCode: 'market-forbidden' });
  });

  it('REQ-TEN-002 平台市场与数据网络动作只授予平台身份、公开错误码不变（数据网络）', async () => {
    const calls: string[] = [];
    const repo = { allowlistList: async () => (calls.push('allowlistList'), []) };
    const svc = new DataPluginService({
      repo: repo as never, installs: async () => [], runners: [], control: {} as never, supervisors: new Map(), credentialExists: async () => false, claimsKeys: async () => ({}),
      deploymentDenied: [], audit: { record: () => undefined } as never, tx: { inTenant: async (_t: string, fn: () => Promise<unknown>) => fn() } as never, clock: { now: () => new Date() } as never,
    } as never);
    const entries: [string, (p: Principal) => Promise<unknown>][] = [
      ['listAllowlist', (p) => svc.listAllowlist(p, T)],
      ['createAllowlistEntry', (p) => svc.createAllowlistEntry(p, { tenantId: T, cidr: '10.0.0.0/24', ports: [5432] })],
      ['deleteAllowlistEntry', (p) => svc.deleteAllowlistEntry(p, randomUUID())],
      ['listRunners', (p) => svc.listRunners(p)],
    ];
    for (const who of [base, tenantAdmin]) {
      for (const [name, call] of entries) await expect(call(who), name).rejects.toMatchObject({ status: 403, publicCode: 'data-plugin-forbidden' });
    }
    expect(calls).toEqual([]);
    await expect(svc.listAllowlist(platform, T)).resolves.toEqual([]);
    await expect(svc.listRunners(platform)).resolves.toEqual([]);
  });
});
