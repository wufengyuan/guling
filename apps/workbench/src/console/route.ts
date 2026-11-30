// Spec 045 AC1 (design 4, security L7): console routes `#/console/<page>[/<a>[/<b>]]`. Page names come from a whitelist,
// the review source from an enum and ids must be UUIDs; anything else is "page not found" and no request is made. A route
// only chooses which page is shown — this module refers to no write call at all (static test), so opening any URL never
// approves, revokes, opens or deletes anything.

export const TENANT_PAGES = [
  'members', 'spaces', 'grants', 'permissions', 'market-review', 'installs', 'platform-openings', 'plugins', 'data-plugins', 'data-sources', 'space-data-plugins',
  'instances', 'models', 'presets', 'tenant', 'audit', 'break-glass',
  // Spec 056: the control plane overview and the governance pages (package A); knowledge, memory, evaluation and
  // artifacts (packages B / C / D).
  'overview', 'data-policy', 'plugin-permissions', 'approvals', 'runtime', 'knowledge', 'memory', 'evaluation', 'artifacts',
  // Spec 057 P0: the org structure (units, members' unit and title, the team-space switch).
  'org',
] as const;
export const PLATFORM_PAGES = ['tenants', 'platform-review', 'fallback-reviews', 'package-decisions', 'revocation-requests', 'allowlist', 'data-runners'] as const;
export type ConsolePage = (typeof TENANT_PAGES)[number] | (typeof PLATFORM_PAGES)[number];
export type ReviewSource = 'tenant' | 'platform' | 'fallback';

export type ConsoleRoute =
  | { kind: 'page'; page: ConsolePage }
  | { kind: 'review'; source: ReviewSource; versionId: string }
  | { kind: 'data-plugin'; installId: string }
  | { kind: 'default' }
  | { kind: 'not-found' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGES: readonly string[] = [...TENANT_PAGES, ...PLATFORM_PAGES];
const SOURCES: readonly string[] = ['tenant', 'platform', 'fallback'];

/** Parses `location.hash`; segments are taken raw (an encoded `/` such as `%2F` never becomes a separator or a valid id). */
export function parseConsoleHash(hash: string): ConsoleRoute {
  const m = /^#\/console(?:\/(.*))?$/.exec(hash);
  if (m === null) return { kind: 'not-found' };
  const rest = m[1] ?? '';
  if (rest === '') return { kind: 'default' };
  const parts = rest.split('/');
  if (parts.some((p) => p === '')) return { kind: 'not-found' };
  const [a, b, c] = parts;
  if (parts.length === 1) return PAGES.includes(a!) ? { kind: 'page', page: a as ConsolePage } : { kind: 'not-found' };
  if (a === 'review' && parts.length === 3 && SOURCES.includes(b!) && UUID.test(c!)) return { kind: 'review', source: b as ReviewSource, versionId: c! };
  if (a === 'data-plugins' && parts.length === 2 && UUID.test(b!)) return { kind: 'data-plugin', installId: b! };
  return { kind: 'not-found' };
}

export function consoleHash(r: Exclude<ConsoleRoute, { kind: 'not-found' } | { kind: 'default' }>): string {
  if (r.kind === 'page') return `#/console/${r.page}`;
  if (r.kind === 'review') return `#/console/review/${encodeURIComponent(r.source)}/${encodeURIComponent(r.versionId)}`;
  return `#/console/data-plugins/${encodeURIComponent(r.installId)}`;
}
