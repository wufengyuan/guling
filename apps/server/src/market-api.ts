// Spec 041: the market operations the composition root may provide (transport-neutral; see handlers/market.ts).
import type { Principal } from '@guling/core';

export const MARKET_OPERATIONS = [
  'listMarketEntries', 'getMarketEntry', 'getMyPlugins', 'createMarketInstall', 'updateMarketInstall', 'deleteMarketInstall', 'createMarketDisable', 'deleteMarketDisable',
  'createTenantMarketEntry', 'submitTenantMarketVersion', 'listTenantMarketVersions', 'getTenantMarketVersion', 'getTenantMarketVersionFile', 'assignTenantMarketReviewer',
  'decideTenantMarketVersion', 'recheckTenantMarketVersion', 'withdrawTenantMarketVersion', 'promoteTenantMarketVersion', 'listPlatformEntriesForTenant', 'openPlatformEntry',
  'closePlatformOpening', 'importPlatformArchive', 'importRegistryRecords', 'registerVulndbImport', 'listPlatformMarketVersions', 'getPlatformMarketVersion',
  'getPlatformMarketVersionFile', 'assignPlatformMarketReviewer', 'decidePlatformMarketVersion', 'recheckPlatformMarketVersion', 'withdrawPlatformMarketVersion',
  'listPackageRequests', 'listPackageDecisions', 'createPackageDecision', 'confirmPackageDecision', 'revokePackageDecision', 'listRevocationRequests', 'resolveRevocationRequest',
  'listFallbackReviews', 'getFallbackReview', 'getFallbackReviewFile', 'decideFallbackReview',
] as const;
export type MarketOperation = (typeof MARKET_OPERATIONS)[number];

/** What a market operation receives: the session principal (never a caller-supplied actor), path, query and body. */
export interface MarketCall {
  principal: Principal;
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
}
/** A result with an explicit status (201 / 204), or a plain body (200). */
export type MarketResult = { status: number; body?: unknown } | unknown;
export type MarketApi = Partial<Record<MarketOperation, (call: MarketCall) => Promise<MarketResult>>>;

