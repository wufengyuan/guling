// Hourly budget in the connector's memory (spec 027 AC7; single replica, reset on restart — the daily caps live in the
// database, AC9). 60-minute sliding windows; counted after parameter validation and before the query, refused calls too.
export const HOURLY = { session: 100, member: 300, narrowPause: 5 } as const;
const WINDOW_MS = 60 * 60_000;
const MAX_KEYS = 10_000;

export class HourlyBudget {
  private readonly windows = new Map<string, number[]>();
  private readonly paused = new Map<string, number>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private hit(key: string, record: boolean): number {
    const now = this.now();
    const recent = (this.windows.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (record) recent.push(now);
    this.windows.delete(key); // LRU: re-inserted at the end
    this.windows.set(key, recent);
    while (this.windows.size > MAX_KEYS) this.windows.delete(this.windows.keys().next().value!);
    return recent.length;
  }

  /** Counts one call; `lake-budget` over the session or member cap, `lake-paused` for a paused member's aggregates. */
  take(tenantId: string, sessionId: string, memberId: string, aggregate: boolean): 'ok' | 'lake-budget' | 'lake-paused' {
    const session = this.hit(`s|${tenantId}|${sessionId}`, true);
    const member = this.hit(`m|${tenantId}|${memberId}`, true);
    if (session > HOURLY.session || member > HOURLY.member) return 'lake-budget';
    const until = this.paused.get(`${tenantId}|${memberId}`);
    if (aggregate && until !== undefined && this.now() < until) return 'lake-paused';
    return 'ok';
  }

  /** A narrow refusal; the fifth within 60 minutes pauses the member's aggregates for 60 minutes. */
  narrow(tenantId: string, memberId: string): void {
    if (this.hit(`n|${tenantId}|${memberId}`, true) >= HOURLY.narrowPause) {
      this.paused.set(`${tenantId}|${memberId}`, this.now() + WINDOW_MS);
      if (this.paused.size > MAX_KEYS) this.paused.delete(this.paused.keys().next().value!);
    }
  }

  get size(): number {
    return this.windows.size;
  }
}
