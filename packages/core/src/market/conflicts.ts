// `name@version` conflicts (spec 041 AC6): one comparison-set definition for intake, opening a platform entry and
// publishing a platform version; conflict locks taken in one order (platform first, then tenants by id).
import { createHash } from 'node:crypto';
import type { Triple } from './types.ts';

export { COMPARISON_STATES } from './types.ts';

/** `name@version` pairs of the candidate that the set has with a different integrity value (sorted, unique). */
export function nameVersionConflicts(candidate: readonly Triple[], set: readonly Triple[]): string[] {
  const byKey = new Map<string, Set<string>>();
  for (const t of set) byKey.set(`${t.name}@${t.version}`, (byKey.get(`${t.name}@${t.version}`) ?? new Set()).add(t.integrity));
  const out = new Set<string>();
  for (const c of candidate) {
    const k = `${c.name}@${c.version}`;
    const s = byKey.get(k);
    if (s !== undefined && [...s].some((i) => i !== c.integrity)) out.add(k);
  }
  return [...out].toSorted();
}

/** Two archives' own packages: the same name@version with two integrity values inside one archive. */
export function internalConflicts(packages: readonly Triple[]): string[] {
  const byKey = new Map<string, Set<string>>();
  for (const t of packages) byKey.set(`${t.name}@${t.version}`, (byKey.get(`${t.name}@${t.version}`) ?? new Set()).add(t.integrity));
  return [...byKey.entries()].filter(([, s]) => s.size > 1).map(([k]) => k).toSorted();
}

const key = (s: string) => createHash('sha256').update(s).digest().readBigInt64BE(0);
export const PLATFORM_LOCK = key('guling:market-conflict:platform');
export const tenantLock = (tenantId: string) => key(`guling:market-conflict:tenant:${tenantId}`);

/** Advisory lock keys in acquisition order: the platform lock first (when needed), then tenants sorted by id. */
export function lockOrder(tenantIds: readonly string[], platform: boolean): bigint[] {
  const tenants = [...new Set(tenantIds)].toSorted().map(tenantLock);
  return platform ? [PLATFORM_LOCK, ...tenants] : tenants;
}
