// Statistical disclosure control (spec 027 AC7, security review H1), pure: complete grid, query-set and complement
// protection, cell suppression (0 and 1–9 look the same), rounding, total suppression, top-coded averages.
import type { AggregateTemplate, Catalog } from './catalog.ts';
import { monthsOf } from './compile.ts';
import { lakeFailure } from './errors.ts';

/** One row of the cells query: dimension values `d0`, `d1`, the person count `n` and metrics `m0`… */
export type CellRow = Record<string, unknown>;

export interface Disclosed {
  cells: Record<string, string | number | null>[];
  total: number | null;
}

/** Every combination of dimension values: eq-filtered dimensions collapse to the argument, months follow the range. */
export function expandGrid(catalog: Catalog, name: string, args: Record<string, unknown>): string[][] {
  const t = catalog.templates[name] as AggregateTemplate;
  const view = catalog.views[t.view]!;
  const months = monthsOf(t, args);
  const domains = t.dims.map((d) => {
    if (d.months !== undefined) return months!;
    const collapsing = t.filters.find((f) => f.op === 'eq' && f.column === d.column);
    const v = collapsing === undefined ? undefined : args[collapsing.param];
    return typeof v === 'string' && v !== '' ? [v] : [...view.columns[d.column]!.values!];
  });
  return domains.reduce<string[][]>((acc, values) => acc.flatMap((prefix) => values.map((v) => [...prefix, v])), [[]]);
}

const key = (values: unknown[]) => JSON.stringify(values);
export const roundTo = (n: number, base: number): number => Math.floor(n / base + 0.5) * base;
const round1 = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/**
 * The disclosed table, or a refusal (`lake-narrow`, `lake-too-large`). `outOfDomain`: rows whose dimension values are
 * outside the registered domain (counted in the population, never in the grid; logged by the caller).
 */
export function disclose(catalog: Catalog, name: string, args: Record<string, unknown>, q: { rows: CellRow[]; population: number; universe: number }): Disclosed & { suppressed: number; outOfDomain: number } {
  const t = catalog.templates[name] as AggregateTemplate;
  const grid = expandGrid(catalog, name, args);
  if (grid.length > t.maxCells) throw lakeFailure('lake-too-large');
  const complement = q.universe - q.population;
  if (q.population < t.minCell || (complement > 0 && complement < t.minCell)) throw lakeFailure('lake-narrow');
  const allowed = new Set(grid.map(key));
  const byKey = new Map<string, CellRow>();
  let outOfDomain = 0;
  for (const r of q.rows) {
    const k = key(t.dims.map((_, i) => r[`d${i}`]));
    if (allowed.has(k)) byKey.set(k, r);
    else outOfDomain++;
  }
  const metricKeys = Object.keys(t.metrics);
  let suppressed = 0;
  const cells = grid.map((values) => {
    const cell: Record<string, string | number | null> = Object.fromEntries(t.dims.map((d, i) => [d.key, values[i]!]));
    const r = byKey.get(key(values));
    const n = typeof r?.n === 'number' ? r.n : 0; // a missing combination is 0 people
    if (n < t.minCell) {
      suppressed++;
      cell.n = null;
      for (const m of metricKeys) cell[m] = null;
      return cell;
    }
    cell.n = roundTo(n, t.base);
    metricKeys.forEach((m, i) => (cell[m] = round1(r![`m${i}`])));
    return cell;
  });
  return { cells, total: suppressed > 0 ? null : roundTo(q.population, t.base), suppressed, outOfDomain };
}
