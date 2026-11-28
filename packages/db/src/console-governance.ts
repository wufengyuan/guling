// Spec 056 package A: approval metadata for the console's overview. Runs under the tenant's RLS context; selects only
// metadata columns — never title, question, options or answer (L3).
import type { ApprovalMetaRow, ApprovalOverviewStatus, ApprovalOverviewStore } from '@guling/core';
import type { Database } from './pool.ts';

const STATUSES: readonly ApprovalOverviewStatus[] = ['pending', 'answered', 'approved', 'rejected', 'expired', 'cancelled'];

export class PgApprovalOverviewStore implements ApprovalOverviewStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async overview(tenantId: string, f: { spaceIds: readonly string[] | null; status?: ApprovalOverviewStatus; limit: number }): Promise<{ rows: ApprovalMetaRow[]; counts: Record<ApprovalOverviewStatus, number>; overdue: number }> {
    const spaces = f.spaceIds === null ? null : [...f.spaceIds];
    return this.db.withTenant(tenantId, async (tx) => {
      const list = await tx.query<{ id: string; kind: 'question' | 'write'; status: ApprovalOverviewStatus; space_id: string; space_name: string; member_id: string; member_name: string; created_at: Date; expires_at: Date; decided_at: Date | null; overdue: boolean }>(
        `select a.id, a.kind, a.status, a.space_id, s.name as space_name, a.member_id, m.display_name as member_name, a.created_at, a.expires_at, a.decided_at,
                (a.status = 'pending' and a.expires_at < now()) as overdue
           from approvals a
           join spaces s on s.tenant_id = a.tenant_id and s.id = a.space_id
           join members m on m.tenant_id = a.tenant_id and m.id = a.member_id
          where a.tenant_id = $1 and ($2::uuid[] is null or a.space_id = any($2::uuid[])) and ($3::text is null or a.status = $3)
          order by a.created_at desc, a.id desc
          limit $4`,
        [tenantId, spaces, f.status ?? null, f.limit],
      );
      const agg = await tx.query<{ status: ApprovalOverviewStatus; n: string; overdue: string }>(
        `select status, count(*) as n, count(*) filter (where status = 'pending' and expires_at < now()) as overdue
           from approvals where tenant_id = $1 and ($2::uuid[] is null or space_id = any($2::uuid[])) group by status`,
        [tenantId, spaces],
      );
      const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<ApprovalOverviewStatus, number>;
      let overdue = 0;
      for (const r of agg.rows) {
        if (STATUSES.includes(r.status)) counts[r.status] = Number(r.n);
        overdue += Number(r.overdue);
      }
      return {
        counts, overdue,
        rows: list.rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status, spaceId: r.space_id, spaceName: r.space_name, memberId: r.member_id, memberName: r.member_name, createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at, overdue: r.overdue })),
      };
    });
  }
}
