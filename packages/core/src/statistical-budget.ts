// Daily caps of statistical connectors (spec 027 AC9, security review M5): counted in the database by one statement per
// call, before the connector is called; a counting failure refuses the call (fail closed).

/** The data plane's `connector_usage` table (migration 0036). */
export interface ConnectorUsageStore {
  /** +1 for the tenant row and the member row of today (UTC); returns both rows after the increment. */
  count(tenantId: string, connector: string, memberId: string): Promise<{ memberCalls: number; memberNarrow: number; tenantCalls: number }>;
  /** +1 narrow query on the member row of today (after a `<connector>-narrow` answer). */
  narrow(tenantId: string, connector: string, memberId: string): Promise<void>;
}

export const DAILY_LIMITS = { memberCalls: 300, tenantCalls: 5000, memberNarrow: 10 } as const;
export const DAILY_BUDGET_TEXT = '今日数据湖查询已达上限';
export const DAILY_PAUSED_TEXT = '今日过窄查询次数过多，统计查询已暂停';

export type DailyRefusal = { code: 'budget-daily'; text: typeof DAILY_BUDGET_TEXT } | { code: 'paused-daily'; text: typeof DAILY_PAUSED_TEXT };

/** Applies the caps to the counted rows: undefined = within the caps. */
export function dailyRefusal(r: { memberCalls: number; memberNarrow: number; tenantCalls: number }, aggregateTool: boolean): DailyRefusal | undefined {
  if (!(r.memberCalls <= DAILY_LIMITS.memberCalls && r.tenantCalls <= DAILY_LIMITS.tenantCalls)) return { code: 'budget-daily', text: DAILY_BUDGET_TEXT };
  if (aggregateTool && !(r.memberNarrow < DAILY_LIMITS.memberNarrow)) return { code: 'paused-daily', text: DAILY_PAUSED_TEXT };
  return undefined;
}

/** In-memory store with the same semantics (tests; one process). */
export class MemoryConnectorUsageStore implements ConnectorUsageStore {
  private readonly rows = new Map<string, { calls: number; narrow: number }>();
  private key(tenantId: string, connector: string, subject: string) {
    return `${tenantId}|${connector}|${new Date().toISOString().slice(0, 10)}|${subject}`;
  }
  get(tenantId: string, connector: string, subject: string): { calls: number; narrow: number } | undefined {
    return this.rows.get(this.key(tenantId, connector, subject));
  }
  set(tenantId: string, connector: string, subject: string, row: { calls: number; narrow: number }): void {
    this.rows.set(this.key(tenantId, connector, subject), { ...row });
  }
  async count(tenantId: string, connector: string, memberId: string) {
    const bump = (subject: string) => {
      const r = this.get(tenantId, connector, subject) ?? { calls: 0, narrow: 0 };
      r.calls++;
      this.set(tenantId, connector, subject, r);
      return r;
    };
    const tenant = bump('tenant');
    const member = bump(`member:${memberId}`);
    return { memberCalls: member.calls, memberNarrow: member.narrow, tenantCalls: tenant.calls };
  }
  async narrow(tenantId: string, connector: string, memberId: string) {
    const subject = `member:${memberId}`;
    const r = this.get(tenantId, connector, subject) ?? { calls: 0, narrow: 0 };
    r.narrow++;
    this.set(tenantId, connector, subject, r);
  }
}
