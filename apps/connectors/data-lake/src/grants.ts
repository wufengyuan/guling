// Grant self-check (spec 027 AC4, NFR-SEC-003): at start and every 10 minutes each role of each source is compared with
// the catalog. A source starts disabled, is enabled after its first clean check, and is disabled again on any problem
// (calls then fail with `lake-source-disabled`), recovering once consistent.
import type { LakeSource } from './bindings.ts';
import { expectedGrants, type Catalog } from './catalog.ts';
import type { GrantFacts, LakeDriver, Role } from './driver.ts';

export type GrantProblem = 'superuser' | 'membership' | 'database' | 'write' | 'schema-usage' | 'extension' | 'column-over' | 'column-under' | 'missing-column' | 'connect' | 'session-settings';

/** Problems of one role's facts against the catalog (deduplicated, stable order). */
export function grantProblems(catalog: Catalog, role: Role, facts: GrantFacts): GrantProblem[] {
  const out = new Set<GrantProblem>();
  if (facts.superuser || facts.bypassRls) out.add('superuser');
  if (facts.memberships > 0) out.add('membership');
  if (facts.dbCreate || facts.dbTemp) out.add('database');
  if (facts.writableViews.length > 0 || facts.schemaCreate) out.add('write');
  if (facts.otherSchemas.length > 0) out.add('schema-usage');
  if (facts.extensions.length > 0) out.add('extension');
  for (const [name, view] of Object.entries(catalog.views)) {
    const readable = new Set(expectedGrants(view)[role]);
    const actual = new Map(facts.columns.filter((c) => c.view === name).map((c) => [c.column, c.select]));
    for (const column of Object.keys(view.columns)) {
      if (!actual.has(column)) out.add('missing-column');
      else if (actual.get(column) && !readable.has(column)) out.add('column-over');
      else if (!actual.get(column) && readable.has(column)) out.add('column-under');
    }
    // A column the catalog does not know but the role can read is over-granted as well.
    for (const [column, select] of actual) if (select && !Object.hasOwn(view.columns, column)) out.add('column-over');
  }
  return [...out];
}

/** Which sources are enabled; runs the checks. */
export class SourceMonitor {
  private readonly enabled = new Set<string>();
  private readonly catalog: Catalog;
  private readonly driver: LakeDriver;
  private readonly sources: readonly LakeSource[];
  private readonly log: (e: Record<string, unknown>) => void;
  private timer: NodeJS.Timeout | undefined;

  constructor(deps: { catalog: Catalog; driver: LakeDriver; sources: readonly LakeSource[]; log?: (e: Record<string, unknown>) => void }) {
    this.catalog = deps.catalog;
    this.driver = deps.driver;
    this.sources = deps.sources;
    this.log = deps.log ?? (() => undefined);
  }

  isEnabled(source: string): boolean {
    return this.enabled.has(source);
  }

  /** One check of one source over all its configured roles; returns the problems found (empty = enabled). */
  async check(source: LakeSource): Promise<GrantProblem[]> {
    const problems = new Set<GrantProblem>();
    const views = Object.keys(this.catalog.views);
    for (const role of ['L1', 'L2', 'L3'] as const) {
      if (source.roles[role] === undefined) continue;
      try {
        for (const p of grantProblems(this.catalog, role, await this.driver.grantFacts(source, role, views))) problems.add(p);
      } catch (error) {
        // The driver logs a settings mismatch; both a refused login and a mismatch keep the source disabled.
        problems.add((error as { reason?: string }).reason === 'session-settings' ? 'session-settings' : 'connect');
      }
    }
    const list = [...problems];
    if (list.length === 0) {
      if (!this.enabled.has(source.name)) this.log({ level: 'info', event: 'lake.source-enabled', source: source.name });
      this.enabled.add(source.name);
    } else {
      this.enabled.delete(source.name);
      this.log({ level: 'alert', event: 'lake.source-check-failed', source: source.name, problems: list });
    }
    return list;
  }

  async checkAll(): Promise<void> {
    for (const s of this.sources) await this.check(s);
  }

  start(intervalMs = 10 * 60_000): void {
    this.timer ??= setInterval(() => void this.checkAll(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
