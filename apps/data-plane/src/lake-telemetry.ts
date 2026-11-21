// Spec 027 AC16 (T013): lake metrics and events derived by the data plane (the connector exports no telemetry, spec 026).
// Labels and fields are L0 / L1 only: tool, outcome, connector; member and tenant ids only in event fields. Kept
// in-process until step 4.7 exports them (Server-Timing durations arrive with 4.7 as well).
import type { StatisticalObservation } from '@guling/core';

const WINDOW_MS = 10 * 60_000;
const BURST = 5;

export class LakeTelemetry {
  private readonly counters = new Map<string, Map<string, number>>();
  private readonly narrow = new Map<string, number[]>();
  private readonly lastBurst = new Map<string, number>();
  private readonly lastDisabled = new Map<string, number>();
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly now: () => number;

  constructor(deps: { log?: (e: Record<string, unknown>) => void; now?: () => number } = {}) {
    this.log = deps.log ?? (() => undefined);
    this.now = deps.now ?? Date.now;
  }

  private inc(metric: string, labels: string, by = 1): void {
    const m = this.counters.get(metric) ?? new Map<string, number>();
    m.set(labels, (m.get(labels) ?? 0) + by);
    this.counters.set(metric, m);
  }

  observe(o: StatisticalObservation): void {
    const now = this.now();
    if (o.outcome === 'aggregate-violation') this.inc('guling_pep_aggregate_violations_total', `connector=${o.connector}`);
    if (o.connector !== 'lake') return;
    const outcome = o.outcome.startsWith('lake-') ? o.outcome.slice(5) : o.outcome;
    this.inc('guling_lake_queries_total', `tool=${o.tool},outcome=${outcome}`);
    if (o.nullCells !== undefined && o.nullCells > 0) this.inc('guling_lake_cells_suppressed_total', `tool=${o.tool}`, o.nullCells);
    if (o.outcome === 'lake-narrow') {
      const key = `${o.tenantId}|${o.memberId}`;
      const recent = (this.narrow.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
      recent.push(now);
      this.narrow.set(key, recent);
      const last = this.lastBurst.get(key);
      if (recent.length >= BURST && (last === undefined || now - last >= WINDOW_MS)) {
        this.lastBurst.set(key, now);
        this.inc('guling_lake_narrow_bursts_total', '');
        this.log({ level: 'info', event: 'lake.narrow-burst', tenantId: o.tenantId, memberId: o.memberId, count: recent.length });
      }
      if (this.narrow.size > 10_000) this.narrow.clear();
    }
    if (o.outcome === 'lake-source-disabled') {
      const last = this.lastDisabled.get(o.tenantId);
      if (last === undefined || now - last >= WINDOW_MS) {
        this.lastDisabled.set(o.tenantId, now);
        this.log({ level: 'alert', event: 'lake.source-disabled', tenantId: o.tenantId, tool: o.tool });
      }
    }
  }

  /** metric → labels → value (tests; the 4.7 exporter reads the same). */
  snapshot(): Record<string, Record<string, number>> {
    return Object.fromEntries([...this.counters].map(([k, v]) => [k, Object.fromEntries(v)]));
  }
}
