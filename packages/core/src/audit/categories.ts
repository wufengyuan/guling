// Audit categories of the console's audit page (spec 045 design 2.6, REQ-CH-009 第 7 条): a fixed server-side table of
// type prefixes, exact types and exclusions. The SQL side combines `starts_with(type, $n)` and `type = any($exact)` (never
// LIKE, whose `_` is a wildcard); unknown categories are refused. Coverage over every audit type literal in the code is
// locked by `audit-categories.test.ts`.
import { DomainError } from '../errors.ts';

export const AUDIT_CATEGORIES = ['plugin', 'market', 'data-plugin', 'instance'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export interface AuditCategoryRule {
  /** Types starting with one of these belong to the category… */
  prefixes: readonly string[];
  /** …as do these exact types (equality, not a prefix)… */
  exact: readonly string[];
  /** …unless they start with one of these. */
  exclude: readonly string[];
}

export const AUDIT_CATEGORY_RULES: Readonly<Record<AuditCategory, AuditCategoryRule>> = {
  // DSH plugin installs and disables, member row disables, authoring and review trials, and spec 038 connector plugin events.
  plugin: { prefixes: ['market.install-', 'market.row-', 'plugin.', 'authoring.'], exact: [], exclude: [] },
  market: { prefixes: ['market.'], exact: [], exclude: ['market.install-', 'market.row-'] },
  // Spec 044 type families and three exact `data.` types; other `data.` types (e.g. column re-encryption) are in no category.
  'data-plugin': {
    prefixes: ['data-source.', 'data-binding.', 'data-credential.', 'data-tool.', 'data-plugin.', 'data-allowlist.', 'data-runner.'],
    exact: ['data.called', 'data.calling', 'data.credential-leak'],
    exclude: [],
  },
  instance: { prefixes: ['instance.', 'workspace.'], exact: ['tenant.personal-settings-changed'], exclude: [] },
};

export function isAuditCategory(v: unknown): v is AuditCategory {
  return typeof v === 'string' && (AUDIT_CATEGORIES as readonly string[]).includes(v);
}

/** The rule of a category; an unknown category is a 400 (`invalid`). */
export function auditCategoryRule(category: string): AuditCategoryRule {
  if (!isAuditCategory(category)) throw new DomainError('invalid', '审计类别无效', { publicCode: 'invalid' });
  return AUDIT_CATEGORY_RULES[category];
}

/** The category of an audit type, or undefined when it is in none (each type is in at most one category). */
export function categoryOf(type: string): AuditCategory | undefined {
  for (const c of AUDIT_CATEGORIES) {
    const r = AUDIT_CATEGORY_RULES[c];
    if (r.exclude.some((x) => type.startsWith(x))) continue;
    if (r.exact.includes(type) || r.prefixes.some((x) => type.startsWith(x))) return c;
  }
  return undefined;
}
