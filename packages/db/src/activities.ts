// Spec 057 P0-3 (migration 0073): space activities, their members, group messages and favourites. Every query runs under
// the tenant's RLS; core decides who may read or write. Message bodies are sealed with the tenant column key before they
// reach the database (row key = message id) and opened only after core has checked the reader.
import { randomUUID } from 'node:crypto';
import { ACTIVITY_MESSAGE_BODY, rowKeys, type ActivityListItem, type ActivityMember, type ActivityMessage, type ActivityRecord, type ActivityRole, type ActivityStore, type FavoriteMessage, type SpacePerson } from '@guling/core';
import type { ColumnCrypto } from './envelope.ts';
import type { Database } from './pool.ts';

interface ActivityRow {
  id: string;
  tenant_id: string;
  space_id: string;
  title: string;
  kind: ActivityRecord['kind'];
  status: ActivityRecord['status'];
  lead_member_id: string;
  secretary_member_id: string;
  created_by: string;
  summary_session_id: string | null;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}
interface MessageRow {
  id: string;
  seq: string;
  activity_id: string;
  author_id: string;
  author_name: string | null;
  kind: ActivityMessage['kind'];
  body_enc: Buffer;
  source_session_id: string | null;
  source_seq: string | null;
  created_at: Date;
  favorite?: boolean;
  activity_title?: string;
}

const ACTIVITY_COLS = 'a.id, a.tenant_id, a.space_id, a.title, a.kind, a.status, a.lead_member_id, a.secretary_member_id, a.created_by, a.summary_session_id, a.created_at, a.updated_at, a.closed_at';
const toActivity = (r: ActivityRow): ActivityRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  title: r.title,
  kind: r.kind,
  status: r.status,
  leadMemberId: r.lead_member_id,
  secretaryMemberId: r.secretary_member_id,
  createdBy: r.created_by,
  summarySessionId: r.summary_session_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  closedAt: r.closed_at,
});
const MESSAGE_COLS = 'x.id, x.seq::text as seq, x.activity_id, x.author_id, m.display_name as author_name, x.kind, x.body_enc, x.source_session_id, x.source_seq::text as source_seq, x.created_at';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgActivityStore implements ActivityStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }

  private async open(tenantId: string, r: MessageRow): Promise<ActivityMessage> {
    const body = await this.crypto.open<string>(tenantId, ACTIVITY_MESSAGE_BODY, rowKeys.id(r.id), null, r.body_enc);
    return {
      id: r.id,
      seq: Number(r.seq),
      activityId: r.activity_id,
      authorId: r.author_id,
      ...(r.author_name === null ? {} : { authorName: r.author_name }),
      kind: r.kind,
      body: body ?? '',
      sourceSessionId: r.source_session_id,
      sourceSeq: r.source_seq === null ? null : Number(r.source_seq),
      createdAt: r.created_at,
      ...(r.favorite === undefined ? {} : { favorite: r.favorite }),
    };
  }

  async spacePeople(tenantId: string, spaceId: string): Promise<SpacePerson[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; login: string; display_name: string; title: string | null; org_unit_id: string | null; org_unit_name: string | null; status: SpacePerson['status'] }>(
        `select m.id, m.login, m.display_name, m.title, m.org_unit_id, u.name as org_unit_name, m.status
           from space_members sm
           join members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id
           left join org_units u on u.tenant_id = m.tenant_id and u.id = m.org_unit_id
          where sm.tenant_id = $1 and sm.space_id = $2
          order by u.name nulls last, m.display_name`,
        [tenantId, spaceId],
      ),
    );
    return rows.map((r) => ({ memberId: r.id, login: r.login, displayName: r.display_name, title: r.title, orgUnitId: r.org_unit_id, orgUnitName: r.org_unit_name, status: r.status }));
  }

  async create(tenantId: string, a: Pick<ActivityRecord, 'spaceId' | 'title' | 'kind' | 'leadMemberId' | 'secretaryMemberId' | 'createdBy'>, members: readonly { memberId: string; role: ActivityRole }[]): Promise<ActivityRecord> {
    return this.db.withTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<ActivityRow>(
        `insert into space_activities as a (tenant_id, space_id, title, kind, lead_member_id, secretary_member_id, created_by)
         values ($1, $2, $3, $4, $5, $6, $7) returning ${ACTIVITY_COLS}`,
        [tenantId, a.spaceId, a.title, a.kind, a.leadMemberId, a.secretaryMemberId, a.createdBy],
      );
      const created = toActivity(rows[0]!);
      for (const m of members) {
        await tx.query('insert into activity_members (tenant_id, activity_id, member_id, role, invited_by) values ($1, $2, $3, $4, $5)', [tenantId, created.id, m.memberId, m.role, a.createdBy]);
      }
      return created;
    });
  }

  async get(tenantId: string, id: string): Promise<ActivityRecord | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ActivityRow>(`select ${ACTIVITY_COLS} from space_activities a where a.tenant_id = $1 and a.id = $2`, [tenantId, id]));
    return rows[0] === undefined ? undefined : toActivity(rows[0]);
  }

  async listForMember(tenantId: string, spaceId: string, memberId: string): Promise<ActivityListItem[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ActivityRow & { my_role: ActivityRole; member_count: string; favorite: boolean }>(
        `select ${ACTIVITY_COLS}, me.role as my_role,
                (select count(*) from activity_members c where c.tenant_id = a.tenant_id and c.activity_id = a.id)::text as member_count,
                exists (select 1 from activity_favorites f where f.tenant_id = a.tenant_id and f.member_id = $3 and f.activity_id = a.id and f.message_id is null) as favorite
           from space_activities a
           join activity_members me on me.tenant_id = a.tenant_id and me.activity_id = a.id and me.member_id = $3
          where a.tenant_id = $1 and a.space_id = $2
          order by a.status = 'open' desc, a.created_at desc
          limit 200`,
        [tenantId, spaceId, memberId],
      ),
    );
    return rows.map((r) => ({ ...toActivity(r), myRole: r.my_role, memberCount: Number(r.member_count), favorite: r.favorite }));
  }

  async members(tenantId: string, activityId: string): Promise<ActivityMember[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ member_id: string; role: ActivityRole; invited_at: Date; joined_at: Date | null; display_name: string; title: string | null; org_unit_name: string | null }>(
        `select am.member_id, am.role, am.invited_at, am.joined_at, m.display_name, m.title, u.name as org_unit_name
           from activity_members am
           join members m on m.tenant_id = am.tenant_id and m.id = am.member_id
           left join org_units u on u.tenant_id = m.tenant_id and u.id = m.org_unit_id
          where am.tenant_id = $1 and am.activity_id = $2
          order by case am.role when 'lead' then 0 when 'secretary' then 1 else 2 end, m.display_name`,
        [tenantId, activityId],
      ),
    );
    return rows.map((r) => ({ memberId: r.member_id, role: r.role, invitedAt: r.invited_at, joinedAt: r.joined_at, displayName: r.display_name, title: r.title, orgUnitName: r.org_unit_name }));
  }

  async roleOf(tenantId: string, activityId: string, memberId: string): Promise<ActivityRole | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ role: ActivityRole }>('select role from activity_members where tenant_id = $1 and activity_id = $2 and member_id = $3', [tenantId, activityId, memberId]));
    return rows[0]?.role;
  }

  async addMembers(tenantId: string, activityId: string, memberIds: readonly string[], invitedBy: string): Promise<number> {
    return this.db.withTenant(tenantId, async (tx) => {
      let added = 0;
      for (const id of memberIds) {
        const r = await tx.query("insert into activity_members (tenant_id, activity_id, member_id, role, invited_by) values ($1, $2, $3, 'member', $4) on conflict do nothing", [tenantId, activityId, id, invitedBy]);
        added += r.rowCount ?? 0;
      }
      return added;
    });
  }

  async markJoined(tenantId: string, activityId: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update activity_members set joined_at = now() where tenant_id = $1 and activity_id = $2 and member_id = $3 and joined_at is null', [tenantId, activityId, memberId]));
  }

  async close(tenantId: string, id: string): Promise<ActivityRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ActivityRow>(`update space_activities a set status = 'closed', closed_at = now(), updated_at = now() where a.tenant_id = $1 and a.id = $2 and a.status = 'open' returning ${ACTIVITY_COLS}`, [tenantId, id]),
    );
    return rows[0] === undefined ? undefined : toActivity(rows[0]);
  }

  async setSummarySession(tenantId: string, id: string, sessionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update space_activities set summary_session_id = $3, updated_at = now() where tenant_id = $1 and id = $2', [tenantId, id, sessionId]));
  }

  async clearSummarySession(tenantId: string, id: string, sessionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update space_activities set summary_session_id = null, updated_at = now() where tenant_id = $1 and id = $2 and summary_session_id = $3', [tenantId, id, sessionId]));
  }

  async addSummarySession(tenantId: string, s: { sessionId: string; activityId: string; requestedBy: string; promptNonce: string }): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('insert into activity_summary_sessions (tenant_id, session_id, activity_id, requested_by, prompt_nonce) values ($1, $2, $3, $4, $5)', [tenantId, s.sessionId, s.activityId, s.requestedBy, s.promptNonce]));
  }

  async summarySession(tenantId: string, sessionId: string): Promise<{ activityId: string; promptNonce: string } | undefined> {
    if (!UUID.test(sessionId)) return undefined;
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ activity_id: string; prompt_nonce: string }>('select activity_id, prompt_nonce from activity_summary_sessions where tenant_id = $1 and session_id = $2', [tenantId, sessionId]));
    return rows[0] === undefined ? undefined : { activityId: rows[0].activity_id, promptNonce: rows[0].prompt_nonce };
  }

  /** Security review H1: the tool bus and the permission handler refuse every tool call of a summary session. */
  async isSummarySession(tenantId: string, sessionId: string): Promise<boolean> {
    return (await this.summarySession(tenantId, sessionId)) !== undefined;
  }

  async latestMessages(tenantId: string, activityId: string, limit: number): Promise<ActivityMessage[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MessageRow>(
        `select ${MESSAGE_COLS} from activity_messages x left join members m on m.tenant_id = x.tenant_id and m.id = x.author_id
          where x.tenant_id = $1 and x.activity_id = $2 order by x.seq desc limit $3`,
        [tenantId, activityId, limit],
      ),
    );
    return Promise.all(rows.map((r) => this.open(tenantId, r)));
  }

  async messageCount(tenantId: string, activityId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: string }>('select count(*)::text as n from activity_messages where tenant_id = $1 and activity_id = $2', [tenantId, activityId]));
    return Number(rows[0]!.n);
  }

  async insertMessage(tenantId: string, m: Pick<ActivityMessage, 'activityId' | 'authorId' | 'kind' | 'body' | 'sourceSessionId' | 'sourceSeq'>): Promise<ActivityMessage | 'duplicate'> {
    const id = randomUUID();
    // Sealed before the insert (the DEK reservation commits on its own connection, spec 020).
    const sealed = await this.crypto.seal1(tenantId, ACTIVITY_MESSAGE_BODY, rowKeys.id(id), null, m.body);
    try {
      const { rows } = await this.db.withTenant(tenantId, (tx) =>
        tx.query<MessageRow>(
          `with x as (insert into activity_messages (id, tenant_id, activity_id, author_id, kind, body_enc, source_session_id, source_seq)
                      values ($1, $2, $3, $4, $5, $6, $7, $8) returning *)
           select ${MESSAGE_COLS} from x left join members m on m.tenant_id = x.tenant_id and m.id = x.author_id`,
          [id, tenantId, m.activityId, m.authorId, m.kind, sealed, m.sourceSessionId, m.sourceSeq],
        ),
      );
      return { ...(await this.open(tenantId, rows[0]!)), favorite: false };
    } catch (error) {
      if ((error as { code?: string }).code === '23505' && m.kind === 'summary') return 'duplicate';
      throw error;
    }
  }

  async messages(tenantId: string, activityId: string, afterSeq: number, limit: number, memberId: string): Promise<ActivityMessage[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MessageRow>(
        `select ${MESSAGE_COLS},
                exists (select 1 from activity_favorites f where f.tenant_id = x.tenant_id and f.member_id = $5 and f.message_id = x.id) as favorite
           from activity_messages x left join members m on m.tenant_id = x.tenant_id and m.id = x.author_id
          where x.tenant_id = $1 and x.activity_id = $2 and x.seq > $3
          order by x.seq limit $4`,
        [tenantId, activityId, afterSeq, limit, memberId],
      ),
    );
    return Promise.all(rows.map((r) => this.open(tenantId, r)));
  }

  async messageExists(tenantId: string, activityId: string, messageId: string): Promise<boolean> {
    if (!UUID.test(messageId)) return false;
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query('select 1 from activity_messages where tenant_id = $1 and activity_id = $2 and id = $3', [tenantId, activityId, messageId]));
    return rows.length > 0;
  }

  async setFavorite(tenantId: string, memberId: string, activityId: string, messageId: string | null, on: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      on
        ? tx.query('insert into activity_favorites (tenant_id, member_id, activity_id, message_id) values ($1, $2, $3, $4) on conflict do nothing', [tenantId, memberId, activityId, messageId])
        : tx.query('delete from activity_favorites where tenant_id = $1 and member_id = $2 and activity_id = $3 and message_id is not distinct from $4', [tenantId, memberId, activityId, messageId]),
    );
  }

  async favoriteMessages(tenantId: string, memberId: string, spaceId: string): Promise<FavoriteMessage[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MessageRow>(
        `select ${MESSAGE_COLS}, true as favorite, a.title as activity_title
           from activity_favorites f
           join space_activities a on a.tenant_id = f.tenant_id and a.id = f.activity_id
           join activity_members me on me.tenant_id = f.tenant_id and me.activity_id = f.activity_id and me.member_id = f.member_id
           join activity_messages x on x.tenant_id = f.tenant_id and x.id = f.message_id
           left join members m on m.tenant_id = x.tenant_id and m.id = x.author_id
          where f.tenant_id = $1 and f.member_id = $2 and a.space_id = $3 and f.message_id is not null
          order by f.created_at desc limit 100`,
        [tenantId, memberId, spaceId],
      ),
    );
    return Promise.all(rows.map(async (r) => ({ ...(await this.open(tenantId, r)), activityTitle: r.activity_title! })));
  }
}

/**
 * Spec 057 P0-3 (security review H1): whether a session was opened for an activity summary — the data plane's tool bus
 * refuses every tool call of such a session. Reads only (tenant_id, session_id) (the data plane's column grant).
 */
export class PgToolFreeSessions {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async isToolFree(tenantId: string, sessionId: string): Promise<boolean> {
    if (!UUID.test(sessionId)) return true;
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query('select 1 from activity_summary_sessions where tenant_id = $1 and session_id = $2', [tenantId, sessionId]));
    return rows.length > 0;
  }
}
