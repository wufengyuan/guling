// Spec 045 T005 (decision 14): the existing market lists without a cursor refuse beyond their cap (503 result-too-large)
// instead of truncating silently — tenant and platform versions, package requests and revocation requests. Synthetic
// data only. Platform versions cannot be deleted (state guard), so that list is driven over the cap by a stand-in
// platform repository on the running service; the other platform rows this suite inserts are deleted again.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MarketService } from '@guling/core';
import { marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('mlc');
}, 180_000);
afterAll(async () => s?.close());

const hex = () => randomBytes(5).toString('hex');
const integrity = (x: string) => `sha512-${createHash('sha512').update(x).digest('base64')}`;
const expect503 = async (url: string, who = 'p1') => {
  const r = await s.req('GET', url, s.cookies[who]!);
  expect(r.statusCode, url).toBe(503);
  expect(r.json().code).toBe('result-too-large');
};

describe('既有市场列表不静默截断', () => {
  it('REQ-CH-009 既有市场列表超过上限即 503 不截断', async () => {
    // Tenant versions: 501 rows in this suite's tenant (state checking, no reviewer).
    const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mlc/t-${hex()}`, title: '合成插件', description: '' })).json().entryId as string;
    expect((await s.req('GET', '/api/admin/market/versions', s.cookies.ta1!)).statusCode).toBe(200);
    await s.owner.withOwner(async (tx) => {
      for (let i = 0; i < 501; i++) await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [randomUUID(), s.tenantId, entryId, randomBytes(32), s.members.ta1]);
    });
    await expect503('/api/admin/market/versions', 'ta1');

    // Platform versions: a stand-in repository answering 501 rows on the running service.
    const market = (s.deps.authoring as unknown as { market: MarketService }).market as unknown as { platform: { versions: (...a: unknown[]) => Promise<unknown[]> } };
    const real = market.platform.versions;
    market.platform.versions = async () => Array.from({ length: 501 }, () => ({}));
    try {
      await expect503('/api/platform/market/versions');
    } finally {
      market.platform.versions = real;
    }
    expect((await s.req('GET', '/api/platform/market/versions', s.cookies.p1!)).statusCode).toBe(200);

    // Package requests and revocation requests: up to 501 rows (owner connection), deleted again.
    const reqKeys: [string, string][] = [];
    const shas: Buffer[] = [];
    try {
      await s.owner.withOwner(async (tx) => {
        // Existing requests may be hidden by a decision: 501 of this suite's own.
        for (let i = 0; i < 501; i++) {
          const nm = `@mlc/r-${hex()}`;
          await tx.query("insert into plugin_package_requests (kind, name, version, integrity, detail, detail_sha256) values ('build-approval', $1, '1.0.0', $2, $3, $4)", [nm, integrity(nm), { scripts: ['install'] }, randomBytes(32)]);
          reqKeys.push([nm, integrity(nm)]);
        }
        const m = (await tx.query<{ n: number }>('select count(*)::int as n from platform_revocation_requests')).rows[0]!.n;
        for (let i = m; i < 501; i++) {
          const sha = randomBytes(32);
          await tx.query('insert into platform_revocation_requests (archive_sha256) values ($1)', [sha]);
          shas.push(sha);
        }
      });
      await expect503('/api/platform/market/package-requests');
      await expect503('/api/platform/market/revocation-requests');
    } finally {
      await s.owner.withOwner(async (tx) => {
        for (const [nm, i] of reqKeys) await tx.query('delete from plugin_package_requests where name = $1 and integrity = $2', [nm, i]);
        await tx.query('delete from platform_revocation_requests where archive_sha256 = any($1)', [shas]);
      });
    }
    expect((await s.req('GET', '/api/platform/market/package-requests', s.cookies.p1!)).statusCode).toBe(200);
    expect((await s.req('GET', '/api/platform/market/revocation-requests', s.cookies.p1!)).statusCode).toBe(200);
  });
});
