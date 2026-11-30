// Spec 042 AC1: hash routes of the workbench (pure; the console and factory keep their own `#/console`, `#/factory`).
export type Route =
  | { view: 'chat'; session?: string }
  | { view: 'automation' }
  | { view: 'plugins'; tab: 'installed' | 'discover' }
  | { view: 'plugin'; source: 'platform' | 'tenant'; entryId: string }
  | { view: 'settings' }
  | { view: 'console'; page?: string }
  | { view: 'factory' }
  // Spec 057: the hospital navigation's own pages (placeholders until their plugins and specs land).
  | { view: 'hospital'; page: HospitalPage }
  // Spec 057 P0-3: a space's collaboration view (activities and group chat).
  | { view: 'space'; spaceId: string };

export const HOSPITAL_PAGES = ['patients', 'bookmarks', 'library', 'history', 'agents', 'mdt', 'cockpit'] as const;
export type HospitalPage = (typeof HOSPITAL_PAGES)[number];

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
  const hp = /^\/h\/([a-z]+)$/.exec(h);
  if (hp && (HOSPITAL_PAGES as readonly string[]).includes(hp[1]!)) return { view: 'hospital', page: hp[1] as HospitalPage };
  const sp = /^\/space\/([^/]+)$/.exec(h);
  if (sp && ID.test(sp[1]!)) return { view: 'space', spaceId: sp[1]! };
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
    case 'hospital':
      return `#/h/${r.page}`;
    case 'space':
      return `#/space/${r.spaceId}`;
  }
}
