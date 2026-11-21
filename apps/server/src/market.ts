// Spec 041: binds the market operations (internal.yaml tag `market`) to the market service. Transport only: parameter
// shaping and status codes. The actor is always the session principal (R122).
import type { Readable } from 'node:stream';
import { DomainError, reviewerRef, type InstallService, type MarketService, type MarketSource } from '@guling/core';
import type { MarketApi, MarketCall } from './market-api.ts';

const s = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** Reads an `application/octet-stream` body up to `max` bytes; beyond it 413 `archive-too-large` at once. */
export async function readArchiveBody(body: unknown, max: number): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    if (body.length > max) throw tooLarge();
    return body;
  }
  const stream = body as Readable | undefined;
  if (stream === undefined || typeof (stream as { on?: unknown }).on !== 'function') throw new DomainError('invalid', '请上传归档', { publicCode: 'archive-invalid' });
  const parts: Buffer[] = [];
  let n = 0;
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    n += b.length;
    if (n > max) {
      stream.destroy();
      throw tooLarge();
    }
    parts.push(b);
  }
  return Buffer.concat(parts);
}
const fileQuery = (c: MarketCall) => ({ package: s(c.query.package)!, version: s(c.query.version)!, path: s(c.query.path)! });
const body = <T>(c: MarketCall) => c.body as T;
const tooLarge = () => new DomainError('too-large', '插件归档超过大小上限', { publicCode: 'archive-too-large' });

export function marketApi(market: MarketService, installs?: MarketApi, states?: Pick<InstallService, 'installStates'>): MarketApi {
  return {
    ...installs,
    listMarketEntries: async (c) => {
      const page = await market.listEntries(c.principal, { q: s(c.query.q), source: s(c.query.source) as MarketSource | undefined, category: s(c.query.category), label: s(c.query.label), sort: s(c.query.sort) as 'updated' | 'title' | undefined, cursor: s(c.query.cursor) } as never);
      // Spec 042 AC4: with a space, each entry's install state for the caller there.
      const spaceId = s(c.query.spaceId);
      if (spaceId === undefined || states === undefined) return page;
      const st = await states.installStates(c.principal, spaceId, page.entries);
      return { ...page, entries: page.entries.map((e) => ({ ...e, installState: st.get(`${e.source}:${e.entryId}`) ?? 'install' })) };
    },
    getMarketEntry: (c) => market.getEntry(c.principal, c.params.source as MarketSource, c.params.entryId!),
    createTenantMarketEntry: async (c) => ({ status: 201, body: await market.createTenantEntry(c.principal, { categories: [], labels: [], description: '', ...body<Record<string, unknown>>(c), kind: (body<{ kind?: string }>(c).kind ?? 'dsh') } as never) }),
    submitTenantMarketVersion: async (c) =>
      market.withUploadSlot(c.principal, 'tenant', async () => {
        const bytes = await readArchiveBody(c.body, market.archiveMaxBytes);
        const r = await market.submitTenantVersion(c.principal, c.params.entryId!, reviewerRef(s(c.query.reviewerId) ?? ''), bytes);
        return { status: r.status, body: r.meta };
      }),
    listTenantMarketVersions: (c) => market.listTenantVersions(c.principal, s(c.query.state)),
    getTenantMarketVersion: (c) => market.getTenantVersion(c.principal, c.params.versionId!),
    getTenantMarketVersionFile: (c) => market.getTenantVersionFile(c.principal, c.params.versionId!, fileQuery(c)),
    // Spec 045 decision 7: `ReviewerRef` — a member id, or `platform-fallback` (the database's null branch).
    assignTenantMarketReviewer: async (c) => (await market.assignTenantReviewer(c.principal, c.params.versionId!, reviewerRef(body<{ reviewerId: string }>(c).reviewerId)), { status: 204 }),
    decideTenantMarketVersion: async (c) => (await market.decideTenantVersion(c.principal, c.params.versionId!, body(c)), { status: 204 }),
    recheckTenantMarketVersion: async (c) => (await market.recheckTenantVersion(c.principal, c.params.versionId!), { status: 204 }),
    withdrawTenantMarketVersion: async (c) => (await market.withdrawTenantVersion(c.principal, c.params.versionId!, body(c)), { status: 204 }),
    promoteTenantMarketVersion: async (c) => ({ status: 201, body: await market.promoteTenantVersion(c.principal, c.params.versionId!, body(c)) }),
    listPlatformEntriesForTenant: (c) => market.listPlatformEntriesForTenant(c.principal),
    openPlatformEntry: async (c) => ({ status: 201, body: await market.openPlatformEntry(c.principal, body(c)) }),
    closePlatformOpening: async (c) => (await market.closePlatformOpening(c.principal, c.params.openingId!), { status: 204 }),
    importPlatformArchive: async (c) =>
      market.withUploadSlot(c.principal, 'platform', async () => {
        const bytes = await readArchiveBody(c.body, market.archiveMaxBytes);
        const r = await market.importPlatformArchive(c.principal, { expectSha256: s(c.query.expectSha256)!, entry: s(c.query.entry)!, reviewerId: s(c.query.reviewerId)! }, bytes);
        return { status: r.status, body: r.meta };
      }),
    importRegistryRecords: (c) => market.importRegistryRecords(c.principal, body(c)),
    registerVulndbImport: async (c) => ({ status: 201, body: await market.registerVulndbImport(c.principal, { digest: body<{ digest: string }>(c).digest, updatedAt: new Date(body<{ updatedAt: string }>(c).updatedAt) }) }),
    listPlatformMarketVersions: (c) => market.listPlatformVersions(c.principal, s(c.query.state)),
    getPlatformMarketVersion: (c) => market.getPlatformVersion(c.principal, c.params.versionId!),
    getPlatformMarketVersionFile: (c) => market.getPlatformVersionFile(c.principal, c.params.versionId!, fileQuery(c)),
    assignPlatformMarketReviewer: async (c) => (await market.assignPlatformReviewer(c.principal, c.params.versionId!, body<{ reviewerId: string }>(c).reviewerId), { status: 204 }),
    decidePlatformMarketVersion: async (c) => (await market.decidePlatformVersion(c.principal, c.params.versionId!, body(c)), { status: 204 }),
    recheckPlatformMarketVersion: async (c) => (await market.recheckPlatformVersion(c.principal, c.params.versionId!), { status: 204 }),
    withdrawPlatformMarketVersion: async (c) => (await market.withdrawPlatformVersion(c.principal, c.params.versionId!, body(c)), { status: 204 }),
    listPackageRequests: (c) => market.listPackageRequests(c.principal),
    // Spec 045 design 2.4: established decisions (the document's schema serialises only its fields).
    listPackageDecisions: async (c) => (await market.listPackageDecisions(c.principal)).map((d) => ({
      id: d.id, kind: d.kind, name: d.name, version: d.version, integrity: d.integrity, detail: d.detail, reason: d.reason, compensatingControl: d.compensatingControl, severity: d.severity,
      expiresAt: d.expiresAt?.toISOString() ?? null, decidedBy: d.decidedBy, decidedAt: d.decidedAt.toISOString(), secondApprover: d.secondApprover, secondApprovedAt: d.secondApprovedAt?.toISOString() ?? null,
      revokedAt: d.revokedAt?.toISOString() ?? null, status: d.status,
    })),
    createPackageDecision: async (c) => {
      const b = body<{ kind: 'build-approval'; name: string; version: string; integrity: string; detail: Record<string, unknown>; reason: string; compensatingControl?: string; expiresAt?: string }>(c);
      return { status: 201, body: await market.createPackageDecision(c.principal, { ...b, ...(b.expiresAt === undefined ? {} : { expiresAt: new Date(b.expiresAt) }) } as never) };
    },
    confirmPackageDecision: async (c) => (await market.confirmPackageDecision(c.principal, c.params.decisionId!), { status: 204 }),
    revokePackageDecision: async (c) => (await market.revokePackageDecision(c.principal, c.params.decisionId!), { status: 204 }),
    listRevocationRequests: (c) => market.listRevocationRequests(c.principal),
    resolveRevocationRequest: async (c) => (await market.resolveRevocationRequest(c.principal, c.params.sha256!, body(c)), { status: 204 }),
    listFallbackReviews: (c) => market.listFallbackReviews(c.principal),
    getFallbackReview: (c) => market.getFallbackReview(c.principal, c.params.versionId!),
    getFallbackReviewFile: (c) => market.getFallbackReviewFile(c.principal, c.params.versionId!, fileQuery(c)),
    decideFallbackReview: async (c) => (await market.decideFallbackReview(c.principal, c.params.versionId!, body(c)), { status: 204 }),
  };
}
