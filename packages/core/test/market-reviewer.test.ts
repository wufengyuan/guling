// Spec 045 T004 (AC8, design 2.8): the tenant market's reviewer parameter — `platform-fallback` maps to the repository's
// null branch, a member id passes through, anything else is refused; the audit records the actually assigned reviewer.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeTenantHmac } from './fakes.ts';
import { MarketService, PLATFORM_FALLBACK, reviewerRef, type Principal, type VersionMeta } from '../src/index.ts';

const T = randomUUID();
const admin: Principal = { tenantId: T, memberId: randomUUID(), platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const PA = randomUUID();

function setup(o: { refuse?: boolean } = {}) {
  const assigned: (string | null)[] = [];
  const audits: { type: string; after: Record<string, unknown> }[] = [];
  let meta: VersionMeta | undefined;
  const tenant = {
    entry: async () => ({ status: 'active' }),
    versionBySha: async () => meta,
    insertVersion: async (_t: string, v: { id: string; entryId: string; sha256: string; submittedBy: string }) => {
      meta = { source: 'tenant', versionId: v.id, entryId: v.entryId, entryTitle: '合成', packageName: 'p', version: null, state: 'checking', rejectCode: null, installSuspended: false, submittedBy: v.submittedBy, reviewerId: null, fallbackReview: false, createdAt: new Date(0), decidedAt: null, sha256: v.sha256 };
    },
    assignReviewer: async (_t: string, _a: string, _v: string, r: string | null) => {
      if (o.refuse) throw new Error('reviewer-invalid');
      assigned.push(r);
      meta = { ...meta!, reviewerId: r ?? PA, fallbackReview: r === null };
      return r === null;
    },
    version: async () => (meta === undefined ? undefined : { ...meta, content: null, promotedVersionId: null }),
  };
  const svc = new MarketService({ hmac: fakeTenantHmac, tenant: tenant as never, platform: {} as never, audit: { record: async (e: { type: string; after: Record<string, unknown> }) => void audits.push(e) } as never });
  return { svc, assigned, audits };
}

describe('AC8 platform-fallback 的映射', () => {
  it('REQ-PLG-004 ReviewerRef 映射：platform-fallback 为 null，成员 id 原样，其他拒绝', () => {
    expect(PLATFORM_FALLBACK).toBe('platform-fallback');
    expect(reviewerRef('platform-fallback')).toBeNull();
    const id = randomUUID();
    expect(reviewerRef(id)).toBe(id);
    for (const bad of ['', 'PLATFORM-FALLBACK', 'fallback', `${id}x`, 'null']) expect(() => reviewerRef(bad), bad).toThrow(/审核人不符合要求/);
  });

  it('REQ-PLG-004 上传以 null 指派兜底，审计记录实际指派的审核人，响应对提交者隐藏兜底审核人', async () => {
    const { svc, assigned, audits } = setup();
    const r = await svc.submitTenantVersion(admin, randomUUID(), null, Buffer.from('synthetic archive'));
    expect(assigned).toEqual([null]);
    expect(r.status).toBe(201);
    expect(r.meta.fallbackReview).toBe(true);
    expect(r.meta.reviewerId).toBeNull();
    const a = audits.find((x) => x.type === 'market.version-submitted')!;
    expect(a.after).toMatchObject({ reviewerId: PA, fallback: true });
    // Same hash again: 200 with the same hiding.
    const again = await svc.submitTenantVersion(admin, randomUUID(), null, Buffer.from('synthetic archive'));
    expect(again.status).toBe(200);
    expect(again.meta.reviewerId).toBeNull();
  });

  it('REQ-PLG-004 改派以 null 指派兜底并记录实际审核人；数据库拒绝映射为 reviewer-invalid', async () => {
    const { svc, audits } = setup();
    const v = await svc.submitTenantVersion(admin, randomUUID(), randomUUID(), Buffer.from('another synthetic archive'));
    await svc.assignTenantReviewer(admin, v.meta.versionId, null);
    expect(audits.find((x) => x.type === 'market.reviewer-changed')!.after).toMatchObject({ to: PA, fallback: true });
    const refused = setup({ refuse: true });
    await expect(refused.svc.submitTenantVersion(admin, randomUUID(), null, Buffer.from('x'))).rejects.toMatchObject({ status: 400, publicCode: 'reviewer-invalid' });
    // The submitter as reviewer is refused before the repository.
    await expect(setup().svc.submitTenantVersion(admin, randomUUID(), admin.memberId, Buffer.from('y'))).rejects.toMatchObject({ publicCode: 'reviewer-invalid' });
  });
});
