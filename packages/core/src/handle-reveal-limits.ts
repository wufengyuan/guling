// Reveal rate limits, budgets and anomaly signals (spec 023 AC9, design "限流"; security review H2 / M3). All in the data
// plane. Request-rate buckets live in memory only and are keyed by verified identities; the distinct-handle budgets are
// persisted (handle_reveal_budget, written before the in-memory mirror) and rebuilt at start. Bounded maps that refuse new
// keys when full and never evict. Constants, not configuration (spec "不做").
import { systemClock, type Clock } from './clock.ts';

export const REVEAL_LIMITS = {
  tenantPrecheck: { capacity: 300, refillPerSecond: 10, maxBuckets: 10_000 },
  memberRequests: { capacity: 20, refillPerSecond: 1 / 3, maxBucketsPerTenant: 5_000 },
  memberHour: 100,
  memberDay: 300,
  tenantHour: 2_000,
  anomaly: { burst: 50, probing: 10, tenantVolume: 200, windowSeconds: 600, quietSeconds: 3_600 },
  limitHitQuietSeconds: 600,
} as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface RevealBudgetStore {
  /** Upserts `counted_at = now()` for each (tenant, member, handle); throws on failure (the caller refuses). */
  record(tenantId: string, memberId: string, handles: readonly string[]): Promise<void>;
  /** Rows of the last 24 hours (database time), for the start-up rebuild. */
  snapshot(tenantId: string): Promise<{ memberId: string; handle: string; countedAt: number }[]>;
  /** Deletes the tenant's rows older than 24 hours; returns the number deleted. */
  purge(tenantId: string): Promise<number>;
}

export type RevealBudgetName = 'request-rate' | 'member-hour' | 'member-day' | 'tenant-hour' | 'bucket-full';
export type RevealAnomaly = 'burst' | 'probing' | 'tenant-volume' | 'no-human-turn';

class Bucket {
  tokens: number;
  at: number;
  constructor(capacity: number, at: number) {
    this.tokens = capacity;
    this.at = at;
  }
  /** Takes one token (refilled since the last take); the seconds until one is available when empty. */
  take(capacity: number, refill: number, now: number): { ok: true } | { ok: false; retryAfter: number } {
    this.tokens = Math.min(capacity, this.tokens + ((now - this.at) / 1000) * refill);
    this.at = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - this.tokens) / refill)) };
  }
}

interface TenantState {
  requests: Map<string, Bucket>;
  /** member → handle → counted at (ms): the persisted budget's mirror (24 hours). */
  counted: Map<string, Map<string, number>>;
  /** member → withheld timestamps in the anomaly window (bounded). */
  withheld: Map<string, number[]>;
}

export class RevealLimiter {
  private readonly clock: Clock;
  private readonly store: RevealBudgetStore;
  private readonly prechecks = new Map<string, Bucket>();
  private readonly tenants = new Map<string, TenantState>();
  /** `(kind, tenant, member?)` → last alert (ms): at most one per quiet period. */
  private readonly alerted = new Map<string, number>();
  private readonly maxPrecheck: number;
  private readonly maxPerTenant: number;

  constructor(deps: { store: RevealBudgetStore; clock?: Clock; maxPrecheckBuckets?: number; maxBucketsPerTenant?: number }) {
    this.store = deps.store;
    this.clock = deps.clock ?? systemClock;
    this.maxPrecheck = deps.maxPrecheckBuckets ?? REVEAL_LIMITS.tenantPrecheck.maxBuckets;
    this.maxPerTenant = deps.maxBucketsPerTenant ?? REVEAL_LIMITS.memberRequests.maxBucketsPerTenant;
  }

  private now(): number {
    return this.clock.now().getTime();
  }

  private tenant(tenantId: string): TenantState {
    let t = this.tenants.get(tenantId);
    if (t === undefined) {
      t = { requests: new Map(), counted: new Map(), withheld: new Map() };
      this.tenants.set(tenantId, t);
    }
    return t;
  }

  /** Tenants with in-memory state (maintenance purges these). */
  knownTenants(): string[] {
    return [...this.tenants.keys()];
  }

  /**
   * Token-tenant pre-check (security re-review, low): before the body is read and before any database access. A full
   * bucket map refuses new keys and never evicts.
   */
  precheck(tenantId: string): { ok: true } | { ok: false; retryAfter: number } {
    const c = REVEAL_LIMITS.tenantPrecheck;
    const now = this.now();
    let b = this.prechecks.get(tenantId);
    if (b === undefined) {
      if (this.prechecks.size >= this.maxPrecheck) return { ok: false, retryAfter: 60 };
      b = new Bucket(c.capacity, now);
      this.prechecks.set(tenantId, b);
    }
    return b.take(c.capacity, c.refillPerSecond, now);
  }

  /** Per verified member request rate (call only after the identity checks): bounded per tenant, never evicting. */
  request(tenantId: string, memberId: string): { ok: true } | { ok: false; budget: RevealBudgetName; retryAfter: number } {
    const c = REVEAL_LIMITS.memberRequests;
    const now = this.now();
    const t = this.tenant(tenantId);
    let b = t.requests.get(memberId);
    if (b === undefined) {
      if (t.requests.size >= this.maxPerTenant) return { ok: false, budget: 'bucket-full', retryAfter: 60 };
      b = new Bucket(c.capacity, now);
      t.requests.set(memberId, b);
    }
    const r = b.take(c.capacity, c.refillPerSecond, now);
    return r.ok ? r : { ok: false, budget: 'request-rate', retryAfter: r.retryAfter };
  }

  private prune(t: TenantState, now: number): void {
    for (const [m, hs] of t.counted) {
      for (const [h, at] of hs) if (at <= now - DAY) hs.delete(h);
      if (hs.size === 0) t.counted.delete(m);
    }
  }

  private tenantHourCount(t: TenantState, now: number): number {
    let n = 0;
    for (const hs of t.counted.values()) for (const at of hs.values()) if (at > now - HOUR) n++;
    return n;
  }

  /**
   * Distinct-handle budgets for one request. Any budget short → nothing is counted (no partial deduction). Otherwise the
   * new counts are written to the table first (throws on failure: the caller answers `unavailable`), then mirrored.
   */
  async reveal(tenantId: string, memberId: string, handles: readonly string[]): Promise<{ ok: true } | { ok: false; budget: RevealBudgetName; retryAfter: number }> {
    // Security review L3: a tenant not rebuilt at start (inactive then, or new) is rebuilt from the table first.
    if (!this.rebuilt.has(tenantId)) await this.ensureRebuilt(tenantId);
    const now = this.now();
    const t = this.tenant(tenantId);
    this.prune(t, now);
    const mine = t.counted.get(memberId) ?? new Map<string, number>();
    const unique = [...new Set(handles)];
    const newHour = unique.filter((h) => !((mine.get(h) ?? 0) > now - HOUR));
    const newDay = unique.filter((h) => !mine.has(h));
    const hourCount = [...mine.values()].filter((at) => at > now - HOUR).length;
    const oldest = (window: number, within: number[]) => (within.length === 0 ? 60 : Math.max(1, Math.ceil((Math.min(...within) + window - now) / 1000)));
    if (hourCount + newHour.length > REVEAL_LIMITS.memberHour) return { ok: false, budget: 'member-hour', retryAfter: oldest(HOUR, [...mine.values()].filter((at) => at > now - HOUR)) };
    if (mine.size + newDay.length > REVEAL_LIMITS.memberDay) return { ok: false, budget: 'member-day', retryAfter: oldest(DAY, [...mine.values()]) };
    const tenantHour = this.tenantHourCount(t, now);
    if (tenantHour + newHour.length > REVEAL_LIMITS.tenantHour) {
      const all: number[] = [];
      for (const hs of t.counted.values()) for (const at of hs.values()) if (at > now - HOUR) all.push(at);
      return { ok: false, budget: 'tenant-hour', retryAfter: oldest(HOUR, all) };
    }
    if (newHour.length > 0) {
      // Security review M1: reserve in the mirror synchronously (no await between the check and the reservation, so
      // concurrent requests see each other's counts), then write the table; a failed write releases the reservation.
      const before = new Map(newHour.map((h) => [h, mine.get(h)]));
      for (const h of newHour) mine.set(h, now);
      t.counted.set(memberId, mine);
      try {
        await this.store.record(tenantId, memberId, newHour);
      } catch (error) {
        for (const [h, at] of before) {
          if (mine.get(h) !== now) continue;
          if (at === undefined) mine.delete(h);
          else mine.set(h, at);
        }
        if (mine.size === 0) t.counted.delete(memberId);
        throw error;
      }
    }
    return { ok: true };
  }

  private readonly rebuilt = new Set<string>();
  private readonly rebuilding = new Map<string, Promise<void>>();

  private ensureRebuilt(tenantId: string): Promise<void> {
    let p = this.rebuilding.get(tenantId);
    if (p === undefined) {
      p = this.store.snapshot(tenantId).then(
        (rows) => {
          if (!this.rebuilt.has(tenantId)) this.rebuild(tenantId, rows);
        },
        (error: unknown) => {
          this.rebuilding.delete(tenantId);
          throw error;
        },
      );
      this.rebuilding.set(tenantId, p);
    }
    return p;
  }

  /** Start-up rebuild from the table (rows of the last 24 hours). */
  rebuild(tenantId: string, rows: readonly { memberId: string; handle: string; countedAt: number }[]): void {
    this.rebuilt.add(tenantId);
    const t = this.tenant(tenantId);
    t.counted.clear();
    const now = this.now();
    for (const r of rows) {
      if (!(r.countedAt > now - DAY)) continue;
      const hs = t.counted.get(r.memberId) ?? new Map<string, number>();
      hs.set(r.handle, Math.max(hs.get(r.handle) ?? 0, r.countedAt));
      t.counted.set(r.memberId, hs);
    }
  }

  /** Reads the table for each tenant and rebuilds the mirrors; throws when any read fails (the reveal route stays 503). */
  async rebuildAll(tenantIds: readonly string[]): Promise<void> {
    for (const id of tenantIds) this.rebuild(id, await this.store.snapshot(id));
  }

  /** Maintenance: deletes rows older than 24 hours for the tenants this process knows; prunes the mirrors. */
  async purge(tenantIds: readonly string[] = this.knownTenants()): Promise<number> {
    let n = 0;
    for (const id of tenantIds) n += await this.store.purge(id);
    const now = this.now();
    for (const t of this.tenants.values()) {
      this.prune(t, now);
      for (const [m, ws] of t.withheld) {
        const kept = ws.filter((at) => at > now - REVEAL_LIMITS.anomaly.windowSeconds * 1000);
        if (kept.length === 0) t.withheld.delete(m);
        else t.withheld.set(m, kept);
      }
    }
    return n;
  }

  /**
   * After a request: the anomaly kinds to report now (`burst`, `probing`, `tenant-volume`), each at most once per hour
   * per key. `no-human-turn` comes from the service and goes through `shouldAlert` as well.
   */
  observe(tenantId: string, memberId: string, withheld: number): RevealAnomaly[] {
    const a = REVEAL_LIMITS.anomaly;
    const now = this.now();
    const t = this.tenant(tenantId);
    const window = now - a.windowSeconds * 1000;
    if (withheld > 0) {
      const ws = (t.withheld.get(memberId) ?? []).filter((at) => at > window);
      for (let i = 0; i < withheld && ws.length < 1_000; i++) ws.push(now);
      t.withheld.set(memberId, ws);
    }
    const out: RevealAnomaly[] = [];
    const recent = [...(t.counted.get(memberId)?.values() ?? [])].filter((at) => at > window).length;
    if (recent >= a.burst && this.shouldAlert('burst', tenantId, memberId)) out.push('burst');
    if ((t.withheld.get(memberId)?.length ?? 0) >= a.probing && this.shouldAlert('probing', tenantId, memberId)) out.push('probing');
    if (this.tenantHourCount(t, now) >= a.tenantVolume && this.shouldAlert('tenant-volume', tenantId)) out.push('tenant-volume');
    return out;
  }

  /** At most one alert per `(kind, tenant, member?)` per quiet period (default one hour). */
  shouldAlert(kind: string, tenantId: string, memberId?: string, quietSeconds: number = REVEAL_LIMITS.anomaly.quietSeconds): boolean {
    const key = `${kind}|${tenantId}|${memberId ?? ''}`;
    const now = this.now();
    const last = this.alerted.get(key);
    if (last !== undefined && last > now - quietSeconds * 1000) return false;
    if (this.alerted.size >= 50_000) {
      for (const [k, at] of this.alerted) if (at <= now - REVEAL_LIMITS.anomaly.quietSeconds * 1000) this.alerted.delete(k);
      if (this.alerted.size >= 50_000) return false;
    }
    this.alerted.set(key, now);
    return true;
  }
}
