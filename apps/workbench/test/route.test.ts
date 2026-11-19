// Spec 042 AC1: hash routes (pure).
import { describe, expect, it } from 'vitest';
import { formatRoute, parseRoute } from '../src/nav/route.ts';

describe('规格 042 路由', () => {
  it('REQ-CH-008 哈希路由在刷新后停留在同一视图', () => {
    const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    for (const r of [{ view: 'chat' }, { view: 'plugins', tab: 'installed' }, { view: 'plugins', tab: 'discover' }, { view: 'plugin', source: 'tenant', entryId: id }, { view: 'settings' }, { view: 'factory' }, { view: 'console', page: 'members' }] as const) {
      expect(parseRoute(formatRoute(r))).toEqual(r);
    }
    expect(parseRoute('#/plugins')).toEqual({ view: 'plugins', tab: 'installed' });
    expect(parseRoute('#/plugins/tenant/not-an-id')).toEqual({ view: 'chat' });
    expect(parseRoute('#/plugins/other/' + id)).toEqual({ view: 'chat' });
    expect(parseRoute('')).toEqual({ view: 'chat' });
  });
});
