// Spec 021 review M1 (table A A28): the market audit carries review comments and withdrawal reasons only as tenant
// HMACs (`commentMac` / `reasonMac`, domains `audit-comment:` / `audit-reason:`), the platform table gets no digest, and
// an unavailable HMAC refuses the decision or withdrawal — never a keyless SHA-256. The draft-packed audit's path is a
// tenant HMAC (`pathMac`, domain `audit-path:`). Synthetic ids and text only.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AUDIT_COMMENT_MAC_DOMAIN, AUDIT_NAME_MAC_DOMAIN, AUDIT_PATH_MAC_DOMAIN, AUDIT_REASON_MAC_DOMAIN, KERNEL_INPUT_MAC_DOMAIN, MarketService, RESERVED_MAC_DOMAINS, type AuditEvent, type Principal } from '../src/index.ts';
import { fakeTenantHmac } from './fakes.ts';

const T = randomUUID();
const ME = randomUUID();
const platform: Principal = { tenantId: T, memberId: ME, platformAdmin: true, tenantRoles: [], spaceRoles: new Map() };
const admin: Principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const SHA = 'c'.repeat(64);
const COMMENT = '请补充合成说明';
const REASON = '合成撤回原因';
const mac = (domain: string, text: string, tenant = T) => createHmac('sha256', `test-key:${tenant}`).update(`${domain}${text}`).digest('hex');
const keyless = (text: string) => createHash('sha256').update(text).digest('hex');
const down = { hmac: async () => Promise.reject(new Error('transit unavailable')) };

function stack(hmac: typeof fakeTenantHmac | typeof down) {
  const audits: AuditEvent[] = [];
  const calls: unknown[][] = [];
  const meta = { versionId: 'v1', entryId: 'e1', state: 'pending-review', sha256: SHA, reviewerId: ME, submittedBy: randomUUID(), fallbackReview: false };
  const tenant = {
    version: async () => meta,
    decide: async (...a: unknown[]) => void calls.push(['tenant.decide', ...a]),
    withdraw: async (...a: unknown[]) => (calls.push(['tenant.withdraw', ...a]), { sha256: SHA }),
    lock: async () => undefined,
  };
  const platformRepo = {
    version: async () => meta,
    decide: async (...a: unknown[]) => (calls.push(['platform.decide', ...a]), { blocked: [] }),
    withdraw: async (...a: unknown[]) => (calls.push(['platform.withdraw', ...a]), { sha256: SHA, entryId: 'e1', fromState: 'published' }),
    revocationResolve: async (...a: unknown[]) => void calls.push(['platform.revocationResolve', ...a]),
    openingTenants: async () => [],
  };
  const svc = new MarketService({ hmac, tenant: tenant as never, platform: platformRepo as never, audit: { record: (e: AuditEvent) => void audits.push(e) } as never });
  return { svc, audits, calls, meta };
}

describe('NFR-CMP-001 市场决定意见与撤回原因摘要改为租户 HMAC', () => {
  it('NFR-CMP-001 市场决定意见与撤回原因摘要改为租户 HMAC', async () => {
    const s = stack(fakeTenantHmac);
    await s.svc.decideTenantVersion(admin, 'v1', { decision: 'return', archiveSha256: SHA, comment: COMMENT });
    await s.svc.decidePlatformVersion(platform, 'v1', { decision: 'return', archiveSha256: SHA, comment: COMMENT });
    s.meta.state = 'published';
    await s.svc.withdrawTenantVersion(admin, 'v1', { reason: REASON, security: false });
    await s.svc.withdrawPlatformVersion(platform, 'v1', { reason: REASON, security: true });
    await s.svc.resolveRevocationRequest(platform, SHA, { action: 'revoke', reason: REASON, versionId: 'v1' });
    const decided = s.audits.filter((a) => a.type === 'market.version-decided').map((a) => a.after as Record<string, unknown>);
    expect(decided).toHaveLength(2);
    for (const a of decided) expect(a).toMatchObject({ commentMac: mac(AUDIT_COMMENT_MAC_DOMAIN, COMMENT), macVersion: 1 });
    const withdrawn = s.audits.filter((a) => a.type === 'market.version-withdrawn').map((a) => a.after as Record<string, unknown>);
    expect(withdrawn).toHaveLength(3);
    for (const a of withdrawn) expect(a).toMatchObject({ reasonMac: mac(AUDIT_REASON_MAC_DOMAIN, REASON), macVersion: 1 });
    const text = JSON.stringify(s.audits);
    expect(text).not.toMatch(/commentSha256|reasonSha256/);
    expect(text).not.toContain(keyless(COMMENT));
    expect(text).not.toContain(keyless(REASON));
    // The platform repository (tenantless tables) gets no digest of the reason at all.
    for (const c of s.calls.filter((x) => x[0] === 'platform.withdraw' || x[0] === 'platform.revocationResolve')) expect(JSON.stringify(c)).not.toContain(keyless(REASON));
    expect(s.calls.find((c) => c[0] === 'platform.withdraw')).toHaveLength(5);
    // An approval has no comment: no MAC is computed, the fields are null.
    const a = stack(fakeTenantHmac);
    await a.svc.decideTenantVersion(admin, 'v1', { decision: 'approve', archiveSha256: SHA });
    expect(a.audits[0]!.after).toMatchObject({ commentMac: null, macVersion: null });
    // The domains are reserved (instruction texts cannot start with them, review L1).
    expect([...RESERVED_MAC_DOMAINS].toSorted()).toEqual([AUDIT_COMMENT_MAC_DOMAIN, AUDIT_NAME_MAC_DOMAIN, AUDIT_PATH_MAC_DOMAIN, AUDIT_REASON_MAC_DOMAIN, KERNEL_INPUT_MAC_DOMAIN].toSorted());
  });

  it('NFR-CMP-001 HMAC 不可用即拒绝且不回退（市场决定与撤回）', async () => {
    const s = stack(down);
    await expect(s.svc.decideTenantVersion(admin, 'v1', { decision: 'return', archiveSha256: SHA, comment: COMMENT })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    await expect(s.svc.decidePlatformVersion(platform, 'v1', { decision: 'return', archiveSha256: SHA, comment: COMMENT })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    s.meta.state = 'published';
    await expect(s.svc.withdrawTenantVersion(admin, 'v1', { reason: REASON, security: false })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    await expect(s.svc.withdrawPlatformVersion(platform, 'v1', { reason: REASON, security: true })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    await expect(s.svc.resolveRevocationRequest(platform, SHA, { action: 'revoke', reason: REASON, versionId: 'v1' })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    // Nothing decided, withdrawn or audited.
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([]);
  });
});
