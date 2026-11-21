// Spec 045 T006 (AC1, security L7): console routes — whitelisted pages, enum sources, UUID ids; anything else is "page not
// found"; the route module refers to no write call.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { consoleHash, parseConsoleHash } from '../../src/console/route.ts';

const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

describe('AC1 控制台子路由', () => {
  it('REQ-CH-009 控制台子路由校验参数、刷新后停留且无权路由不发请求', () => {
    expect(parseConsoleHash('#/console')).toEqual({ kind: 'default' });
    expect(parseConsoleHash('#/console/market-review')).toEqual({ kind: 'page', page: 'market-review' });
    expect(parseConsoleHash(`#/console/review/fallback/${ID}`)).toEqual({ kind: 'review', source: 'fallback', versionId: ID });
    expect(parseConsoleHash(`#/console/data-plugins/${ID}`)).toEqual({ kind: 'data-plugin', installId: ID });
    for (const bad of ['#/console/nope', `#/console/review/other/${ID}`, '#/console/review/tenant/not-a-uuid', `#/console/review/tenant/${ID}/x`, `#/console/review/tenant/${ID.toUpperCase()}`,
      '#/console/review/tenant/..%2F..%2Fapi', `#/console/review/tenant%2F${ID}`, '#/console/data-plugins/%2F', '#/console//members', '#/console/members/', '#/elsewhere', `#/console/data-plugins/${ID}%2Fdelete`]) {
      expect(parseConsoleHash(bad), bad).toEqual({ kind: 'not-found' });
    }
    // A built hash parses back to the same route (refresh stays on the same view).
    for (const r of [{ kind: 'page' as const, page: 'installs' as const }, { kind: 'review' as const, source: 'tenant' as const, versionId: ID }, { kind: 'data-plugin' as const, installId: ID }]) expect(parseConsoleHash(consoleHash(r))).toEqual(r);
    // The route module refers to no API call at all (no write can be triggered by a URL).
    const src = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'console', 'route.ts'), 'utf8');
    expect(src).not.toMatch(/^import /m);
    expect(src).not.toMatch(/fetch\(|request\(|consoleApi|market\.|admin\./);
  });
});
