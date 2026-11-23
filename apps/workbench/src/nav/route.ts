// Spec 042 AC1: hash routes of the workbench (pure; the console and factory keep their own `#/console`, `#/factory`).
export type Route =
  | { view: 'chat'; session?: string }
  | { view: 'automation' }
  | { view: 'plugins'; tab: 'installed' | 'discover' }
  | { view: 'plugin'; source: 'platform' | 'tenant'; entryId: string }
  | { view: 'settings' }
  | { view: 'console'; page?: string }
  | { view: 'factory' };

const ID = /^[0-9a-f-]{36}$/;

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h.startsWith('/console')) {
    const page = h.slice('/console'.length).replace(/^\//, '');
    return page === '' ? { view: 'console' } : { view: 'console', page };
  }
  if (h.startsWith('/factory')) return { view: 'factory' };
  if (h === '/settings') return { view: 'settings' };
  // Spec 042 2026-11-23: "自动化任务" (coming soon) and a session's shareable link (opens only for its own member).
  if (h === '/automation') return { view: 'automation' };
  const s = /^\/s\/([^/]+)$/.exec(h);
  if (s && ID.test(s[1]!)) return { view: 'chat', session: s[1]! };
  if (h === '/plugins' || h === '/plugins/installed') return { view: 'plugins', tab: 'installed' };
  if (h === '/plugins/discover') return { view: 'plugins', tab: 'discover' };
  const m = /^\/plugins\/(platform|tenant)\/([^/]+)$/.exec(h);
  if (m && ID.test(m[2]!)) return { view: 'plugin', source: m[1] as 'platform' | 'tenant', entryId: m[2]! };
  return { view: 'chat' };
}

export function formatRoute(r: Route): string {
  switch (r.view) {
    case 'chat':
      return r.session === undefined ? '#/' : `#/s/${r.session}`;
    case 'automation':
      return '#/automation';
    case 'plugins':
      return r.tab === 'discover' ? '#/plugins/discover' : '#/plugins/installed';
    case 'plugin':
      return `#/plugins/${r.source}/${r.entryId}`;
    case 'settings':
      return '#/settings';
    case 'console':
      return `#/console${r.page ? `/${r.page}` : ''}`;
    case 'factory':
      return '#/factory';
  }
}
