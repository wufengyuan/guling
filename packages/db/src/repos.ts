// PostgreSQL implementations of core storage ports (spec 002). Lookups without tenant context go through the
// security definer functions; everything else runs inside withTenant (RLS). Parameterised SQL only.
import type {
  CredentialContext,
  CredentialStore,
  LoginRecord,
  LoginStore,
  Member,
  OrgUnit,
  OrgUnitInput,
  Space,
  SpaceKind,
  SpacePlacement,
  SpaceAccess,
  SpaceMember,
  Status,
  TenancyRepo,
  Tenant,
  WebSessionRecord,
  WebSessionStore,
} from '@guling/core';
import type { Database } from './pool.ts';

interface MemberRow {
  id: string;
  tenant_id: string;
  login: string;
  display_name: string;
  tenant_roles: string[];
  platform_admin: boolean;
  status: Status;
  sso_enabled: boolean;
  org_unit_id: string | null;
  title: string | null;
}
const MEMBER_COLS = 'id, tenant_id, login, display_name, tenant_roles, platform_admin, status, sso_enabled, org_unit_id, title';
const toMember = (r: MemberRow): Member => ({ id: r.id, tenantId: r.tenant_id, login: r.login, displayName: r.display_name, tenantRoles: r.tenant_roles, platformAdmin: r.platform_admin, status: r.status, ssoEnabled: r.sso_enabled, orgUnitId: r.org_unit_id, title: r.title });

interface SpaceRow {
  id: string;
  tenant_id: string;
  name: string;
  status: Status;
  config_revision: number;
  kernel_version: string | null;
  kind: SpaceKind;
  parent_space_id: string | null;
  org_unit_id: string | null;
  created_by: string | null;
}
const SPACE_COLS = "id, tenant_id, name, status, config_revision, config->>'kernelVersion' as kernel_version, kind, parent_space_id, org_unit_id, created_by";
const toSpace = (r: SpaceRow): Space => ({
  id: r.id,
  tenantId: r.tenant_id,
  name: r.name,
  status: r.status,
  configRevision: r.config_revision,
  ...(r.kernel_version ? { kernelVersion: r.kernel_version } : {}),
  kind: r.kind,
  parentId: r.parent_space_id,
  orgUnitId: r.org_unit_id,
  createdBy: r.created_by,
});

interface OrgUnitRow {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  kind: OrgUnit['kind'];
  name: string;
  code: string | null;
  sort_order: number;
}
const ORG_COLS = 'id, tenant_id, parent_id, kind, name, code, sort_order';
const toOrgUnit = (r: OrgUnitRow): OrgUnit => ({ id: r.id, tenantId: r.tenant_id, parentId: r.parent_id, kind: r.kind, name: r.name, code: r.code, sortOrder: r.sort_order });

export class PgLoginStore implements LoginStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async lookup(tenantCode: string, login: string): Promise<LoginRecord | undefined> {
    const { rows } = await this.db.withPlatform((tx) =>
      tx.query<{ tenant_id: string; member_id: string; password_hash: string | null; status: string; locked_until: Date | null; failed_logins: number }>(
        'select tenant_id, member_id, password_hash, status, locked_until, failed_logins from auth_login_lookup($1, $2)',
        [tenantCode, login],
      ),
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, memberId: r.member_id, passwordHash: r.password_hash, status: r.status, lockedUntil: r.locked_until, failedLogins: r.failed_logins };
  }
  async recordFailure(tenantId: string, memberId: string, maxFailures: number, lockMinutes: number): Promise<void> {
    // One statement: concurrent failures each increment; reaching the limit locks and resets the counter.
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update members set
           locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end,
           failed_logins = case when failed_logins + 1 >= $2 then 0 else failed_logins + 1 end
         where id = $1`,
        [memberId, maxFailures, lockMinutes],
      ),
    );
  }
  async recordMiss(): Promise<void> {
    await this.db.withPlatform((tx) => tx.query('select 1'));
  }
  async recordSuccess(tenantId: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update members set failed_logins = 0, locked_until = null where id = $1', [memberId]));
  }
  async updatePasswordHash(tenantId: string, memberId: string, oldHash: string, newHash: string): Promise<boolean> {
    // Compare-and-set on the hash the login verified: a password changed or cleared meanwhile is never overwritten.
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query('update members set password_hash = $3 where id = $1 and password_hash = $2', [memberId, oldHash, newHash]));
    return rowCount === 1;
  }
}

export class PgWebSessionStore implements WebSessionStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(tokenHash: string, tenantId: string, memberId: string, expiresAt: Date): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('insert into web_sessions (token_hash, tenant_id, member_id, expires_at) values ($1, $2, $3, $4)', [tokenHash, tenantId, memberId, expiresAt]));
  }
  async lookup(tokenHash: string): Promise<WebSessionRecord | undefined> {
    const { rows } = await this.db.withPlatform((tx) =>
      tx.query<{ tenant_id: string; member_id: string; current_space_id: string | null; last_seen_at: Date; expires_at: Date }>(
        'select tenant_id, member_id, current_space_id, last_seen_at, expires_at from auth_web_session($1)',
        [tokenHash],
      ),
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, memberId: r.member_id, currentSpaceId: r.current_space_id, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at };
  }
  async touch(tenantId: string, tokenHash: string, at: Date): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update web_sessions set last_seen_at = $2 where token_hash = $1', [tokenHash, at]));
  }
  async setSpace(tenantId: string, tokenHash: string, spaceId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update web_sessions set current_space_id = $2 where token_hash = $1', [tokenHash, spaceId]));
  }
  async revoke(tenantId: string, tokenHash: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update web_sessions set revoked_at = now() where token_hash = $1 and revoked_at is null', [tokenHash]));
  }
  async revokeAllForMember(tenantId: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update web_sessions set revoked_at = now() where member_id = $1 and revoked_at is null', [memberId]));
  }
}

export class PgCredentialStore implements CredentialStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(hash: string, c: CredentialContext, expiresAt?: Date): Promise<void> {
    await this.db.withTenant(c.tenantId, (tx) =>
      // Spec 024 AC4: an executor credential expires at its deadline (otherwise the column default).
      tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, parent_session_id, expires_at) values ($1, $2, $3, $4, $5, $6, $7, coalesce($8, now() + interval \'7 days\'))', [
        hash,
        c.tenantId,
        c.memberId,
        c.spaceId,
        c.sessionId,
        c.instanceId,
        c.parentSessionId,
        expiresAt ?? null,
      ]),
    );
  }
  async lookup(hash: string): Promise<CredentialContext | undefined> {
    const { rows } = await this.db.withPlatform((tx) =>
      tx.query<{ tenant_id: string; member_id: string; space_id: string; session_id: string; instance_id: string; parent_session_id: string | null }>(
        'select tenant_id, member_id, space_id, session_id, instance_id, parent_session_id from auth_kernel_credential($1)',
        [hash],
      ),
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, memberId: r.member_id, spaceId: r.space_id, sessionId: r.session_id, instanceId: r.instance_id, parentSessionId: r.parent_session_id };
  }
  async revoke(tenantId: string, hash: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_credentials set revoked_at = now() where credential_hash = $1 and revoked_at is null', [hash]));
  }
  async revokeSession(tenantId: string, sessionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_credentials set revoked_at = now() where (session_id = $1 or parent_session_id = $1) and revoked_at is null', [sessionId]));
  }
  async revokeAllForMember(tenantId: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_credentials set revoked_at = now() where member_id = $1 and revoked_at is null', [memberId]));
  }
  async revokeForMemberSpace(tenantId: string, memberId: string, spaceId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string; parent_session_id: string | null }>(
        'update kernel_credentials set revoked_at = now() where member_id = $1 and space_id = $2 and revoked_at is null returning session_id, parent_session_id',
        [memberId, spaceId],
      ),
    );
    return [...new Set(rows.map((r) => r.parent_session_id ?? r.session_id))];
  }
}

export class PgTenancyRepo implements TenancyRepo {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async listTenants(): Promise<Tenant[]> {
    return (await this.db.withPlatform((tx) => tx.query<Tenant>('select id, code, name, status from tenants order by created_at'))).rows;
  }
  async createTenant(id: string, code: string, name: string): Promise<Tenant> {
    return (await this.db.withPlatform((tx) => tx.query<Tenant>('insert into tenants (id, code, name) values ($1, $2, $3) returning id, code, name, status', [id, code, name]))).rows[0]!;
  }
  async getMember(tenantId: string, memberId: string): Promise<Member | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${MEMBER_COLS} from members where id = $1`, [memberId]));
    return rows[0] && toMember(rows[0]);
  }
  async listMembers(tenantId: string): Promise<Member[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${MEMBER_COLS} from members order by login`))).rows.map(toMember);
  }
  async createMember(tenantId: string, i: { login: string; displayName: string; passwordHash: string | null; tenantRoles: string[] }): Promise<Member> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MemberRow>(`insert into members (tenant_id, login, display_name, password_hash, tenant_roles) values ($1, $2, $3, $4, $5) returning ${MEMBER_COLS}`, [
        tenantId,
        i.login,
        i.displayName,
        i.passwordHash,
        i.tenantRoles,
      ]),
    );
    return toMember(rows[0]!);
  }
  async setMemberStatus(tenantId: string, memberId: string, status: Status): Promise<Member | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`update members set status = $2 where id = $1 returning ${MEMBER_COLS}`, [memberId, status]));
    return rows[0] && toMember(rows[0]);
  }
  async setMemberTenantRoles(tenantId: string, memberId: string, roles: string[]): Promise<Member | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`update members set tenant_roles = $2 where id = $1 returning ${MEMBER_COLS}`, [memberId, roles]));
    return rows[0] && toMember(rows[0]);
  }
  async setMemberSso(tenantId: string, memberId: string, enabled: boolean): Promise<{ before: boolean; cleared: boolean } | 'not-found' | 'privileged'> {
    try {
      const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ before: boolean; cleared: boolean }>('select before, cleared from set_member_sso($1, $2)', [memberId, enabled]));
      return rows[0]!;
    } catch (error) {
      // Raised by the function (migration 0014): P0002 = no such member in this tenant, P0001 = privileged member.
      const code = (error as { code?: string }).code;
      if (code === 'P0002') return 'not-found';
      if (code === 'P0001') return 'privileged';
      throw error;
    }
  }
  async countActiveTenantAdmins(tenantId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: string }>("select count(*) as n from members where status = 'active' and 'tenant_admin' = any(tenant_roles)"));
    return Number(rows[0]!.n);
  }
  async getSpace(tenantId: string, spaceId: string): Promise<Space | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SpaceRow>(`select ${SPACE_COLS} from spaces where id = $1`, [spaceId]));
    return rows[0] && toSpace(rows[0]);
  }
  async listSpaces(tenantId: string): Promise<Space[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<SpaceRow>(`select ${SPACE_COLS} from spaces order by name`))).rows.map(toSpace);
  }
  async createSpace(tenantId: string, name: string, placement?: SpacePlacement & { createdBy: string | null }): Promise<Space> {
    if (placement === undefined) return toSpace((await this.db.withTenant(tenantId, (tx) => tx.query<SpaceRow>(`insert into spaces (tenant_id, name) values ($1, $2) returning ${SPACE_COLS}`, [tenantId, name]))).rows[0]!);
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<SpaceRow>(`insert into spaces (tenant_id, name, kind, parent_space_id, org_unit_id, created_by) values ($1, $2, $3, $4, $5, $6) returning ${SPACE_COLS}`, [
        tenantId,
        name,
        placement.kind,
        placement.parentId,
        placement.orgUnitId,
        placement.createdBy,
      ]),
    );
    return toSpace(rows[0]!);
  }
  async updateSpacePlacement(tenantId: string, spaceId: string, i: SpacePlacement & { name: string }): Promise<Space | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<SpaceRow>(`update spaces set name = $2, kind = $3, parent_space_id = $4, org_unit_id = $5 where id = $1 returning ${SPACE_COLS}`, [spaceId, i.name, i.kind, i.parentId, i.orgUnitId]),
    );
    return rows[0] && toSpace(rows[0]);
  }
  async departmentSpaceOf(tenantId: string, orgUnitId: string): Promise<Space | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SpaceRow>(`select ${SPACE_COLS} from spaces where kind = 'department' and org_unit_id = $1`, [orgUnitId]));
    return rows[0] && toSpace(rows[0]);
  }
  async countTeamSpacesCreatedBy(tenantId: string, memberId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: string }>("select count(*) as n from spaces where kind = 'team' and created_by = $1", [memberId]));
    return Number(rows[0]!.n);
  }
  async listOrgUnits(tenantId: string): Promise<OrgUnit[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<OrgUnitRow>(`select ${ORG_COLS} from org_units order by sort_order, name`))).rows.map(toOrgUnit);
  }
  async getOrgUnit(tenantId: string, unitId: string): Promise<OrgUnit | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<OrgUnitRow>(`select ${ORG_COLS} from org_units where id = $1`, [unitId]));
    return rows[0] && toOrgUnit(rows[0]);
  }
  async createOrgUnit(tenantId: string, i: OrgUnitInput): Promise<OrgUnit> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<OrgUnitRow>(`insert into org_units (tenant_id, parent_id, kind, name, code, sort_order) values ($1, $2, $3, $4, $5, $6) returning ${ORG_COLS}`, [tenantId, i.parentId, i.kind, i.name, i.code, i.sortOrder]),
    );
    return toOrgUnit(rows[0]!);
  }
  async updateOrgUnit(tenantId: string, unitId: string, i: OrgUnitInput): Promise<OrgUnit | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<OrgUnitRow>(`update org_units set parent_id = $2, kind = $3, name = $4, code = $5, sort_order = $6 where id = $1 returning ${ORG_COLS}`, [unitId, i.parentId, i.kind, i.name, i.code, i.sortOrder]),
    );
    return rows[0] && toOrgUnit(rows[0]);
  }
  async deleteOrgUnit(tenantId: string, unitId: string): Promise<'deleted' | 'not-found' | 'in-use'> {
    return this.db.withTenant(tenantId, async (tx) => {
      const used = await tx.query<{ used: boolean }>(
        `select exists (select 1 from org_units where parent_id = $1)
             or exists (select 1 from members where org_unit_id = $1)
             or exists (select 1 from spaces where org_unit_id = $1) as used`,
        [unitId],
      );
      if (used.rows[0]!.used) return 'in-use';
      // A concurrent insert that refers to the unit makes the delete fail on the foreign key (23503): still "in use".
      try {
        const { rowCount } = await tx.query('delete from org_units where id = $1', [unitId]);
        return rowCount === 1 ? 'deleted' : 'not-found';
      } catch (error) {
        if ((error as { code?: string }).code === '23503') return 'in-use';
        throw error;
      }
    });
  }
  async setMemberProfile(tenantId: string, memberId: string, i: { orgUnitId: string | null; title: string | null }): Promise<Member | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`update members set org_unit_id = $2, title = $3 where id = $1 returning ${MEMBER_COLS}`, [memberId, i.orgUnitId, i.title]));
    return rows[0] && toMember(rows[0]);
  }
  async teamSpacesAllowed(tenantId: string): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ allowed: boolean }>('select team_spaces_allowed as allowed from tenants where id = $1', [tenantId]));
    // No row (unknown tenant): not allowed.
    return rows[0]?.allowed === true;
  }
  async beginTeamSpaceCreation(tenantId: string, memberId: string): Promise<boolean> {
    return this.db.withTenant(tenantId, async (tx) => {
      // Serialises one member's creations (the per-member limit) for the rest of the transaction.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('guling.team-space:' || $1::text || ':' || $2::text, 0))", [tenantId, memberId]);
      const { rows } = await tx.query<{ allowed: boolean }>('select team_spaces_allowed as allowed from tenants where id = $1 for share', [tenantId]);
      return rows[0]?.allowed === true;
    });
  }
  async setTeamSpacesAllowed(tenantId: string, allowed: boolean): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ before: boolean }>('select set_tenant_team_spaces($1) as before', [allowed]));
    return rows[0]!.before;
  }
  async setSpaceStatus(tenantId: string, spaceId: string, status: Status): Promise<Space | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SpaceRow>(`update spaces set status = $2 where id = $1 returning ${SPACE_COLS}`, [spaceId, status]));
    return rows[0] && toSpace(rows[0]);
  }
  async setSpaceKernel(tenantId: string, spaceId: string, kernelVersion: string | null): Promise<Space | undefined> {
    // null removes the reserved key: the space follows the production version again.
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<SpaceRow>(
        `update spaces set config = case when $2::text is null then config - 'kernelVersion' else jsonb_set(config, '{kernelVersion}', to_jsonb($2::text)) end, config_revision = config_revision + 1 where id = $1 returning ${SPACE_COLS}`,
        [spaceId, kernelVersion],
      ),
    );
    return rows[0] && toSpace(rows[0]);
  }
  /** Member roles ∪ roles of valid grants (database time); one round trip (spec 017). */
  async spaceAccessOf(tenantId: string, memberId: string): Promise<SpaceAccess> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ space_id: string; roles: string[]; member: boolean; grant_id: string | null; expires_at: Date | null; team: boolean }>(
        // Spec 057: whether each space is a team space (authz withholds owner powers there); a space that cannot be read
        // counts as one (fail closed: fewer powers).
        `select x.space_id, x.roles, x.member, x.grant_id, x.expires_at, coalesce(s.kind = 'team', true) as team from (
           select space_id, roles, true as member, null::uuid as grant_id, null::timestamptz as expires_at from space_members where member_id = $1
           union all
           select space_id, roles, false, id, expires_at from space_grants
            where member_id = $1 and status = 'approved' and starts_at <= now() and expires_at > now()
         ) x left join spaces s on s.id = x.space_id`,
        [memberId],
      ),
    );
    const roles = new Map<string, string[]>();
    const memberships = new Set<string>();
    const grants = new Map<string, { grantId: string; expiresAt: Date }>();
    const teamSpaces = new Set<string>();
    for (const r of rows) {
      roles.set(r.space_id, [...new Set([...(roles.get(r.space_id) ?? []), ...r.roles])]);
      if (r.member) memberships.add(r.space_id);
      else if (r.grant_id !== null && r.expires_at !== null) grants.set(r.space_id, { grantId: r.grant_id, expiresAt: r.expires_at });
      if (r.team) teamSpaces.add(r.space_id);
    }
    return { roles, memberships, grants, teamSpaces };
  }
  async listSpaceMembers(tenantId: string, spaceId: string): Promise<SpaceMember[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ space_id: string; member_id: string; roles: string[]; login: string; display_name: string }>(
        'select sm.space_id, sm.member_id, sm.roles, m.login, m.display_name from space_members sm join members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id where sm.space_id = $1 order by m.login',
        [spaceId],
      ),
    );
    return rows.map((r) => ({ spaceId: r.space_id, memberId: r.member_id, roles: r.roles, login: r.login, displayName: r.display_name }));
  }
  async putSpaceMember(tenantId: string, spaceId: string, memberId: string, roles: string[]): Promise<SpaceMember> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query('insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, $4) on conflict (space_id, member_id) do update set roles = excluded.roles', [tenantId, spaceId, memberId, roles]),
    );
    return { spaceId, memberId, roles };
  }
}
