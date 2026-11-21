// Single sign-on storage (spec 016, migration 0014). Bindings are written only through `bind_member_idp`; the
// application role has no insert or update privilege on the SSO columns.
import type { SsoMemberRecord, SsoMemberStore, Status, TenantDirectory } from '@guling/core';
import type { Database } from './pool.ts';

/** Tenants by code (platform table, no RLS): login and SSO resolve the tenant before any tenant context exists. */
export class PgTenantDirectory implements TenantDirectory {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async byCode(code: string): Promise<{ id: string; status: Status } | undefined> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ id: string; status: Status }>('select id, status from tenants where code = $1', [code]));
    return rows[0];
  }
}

interface MemberRow {
  id: string;
  login: string;
  status: Status;
  sso_enabled: boolean;
  platform_admin: boolean;
  tenant_roles: string[];
  idp_issuer: string | null;
  idp_subject_hmac: string | null;
  idp_subject_alg: 'sha256' | 'sm3';
}
const COLS = 'id, login, status, sso_enabled, platform_admin, tenant_roles, idp_issuer, idp_subject_hmac, idp_subject_alg';
const toRecord = (r: MemberRow): SsoMemberRecord => ({
  id: r.id,
  login: r.login,
  status: r.status,
  ssoEnabled: r.sso_enabled,
  platformAdmin: r.platform_admin,
  tenantRoles: r.tenant_roles,
  idpIssuer: r.idp_issuer,
  idpSubjectHmac: r.idp_subject_hmac,
  idpSubjectAlg: r.idp_subject_alg,
});

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';

export class PgSsoMemberStore implements SsoMemberStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async findByFoldedLogin(tenantId: string, foldedLogin: string): Promise<SsoMemberRecord[]> {
    // translate() folds ASCII only, independent of the database collation and locale (lower() is not); the caller
    // compares again in the application.
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${COLS} from members where translate(login, $2, $3) = $1`, [foldedLogin, UPPER, LOWER]));
    return rows.map(toRecord);
  }
  /** Spec 021: `alg` names the subject HMAC (HMAC-SHA256 / HMAC-SM3); the database requires the platform suite's. */
  async bind(tenantId: string, memberId: string, issuer: string, subjectHmac: string, alg: 'sha256' | 'sm3' = 'sha256'): Promise<'bound' | 'not-bound' | 'conflict'> {
    try {
      const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select bind_member_idp($1, $2, $3, $4) as ok', [memberId, issuer, subjectHmac, alg]));
      return rows[0]!.ok ? 'bound' : 'not-bound';
    } catch (error) {
      // members_idp_unique: this (issuer, subject) is bound to another member of the tenant.
      if ((error as { code?: string }).code === '23505') return 'conflict';
      throw error;
    }
  }
  /** Spec 021: `rebind_member_idp_alg` (sm only, sha256 → sm3, exact old value). */
  async rebindAlg(tenantId: string, memberId: string, oldHmac: string, newHmac: string): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select rebind_member_idp_alg($1, $2, $3) as ok', [memberId, oldHmac, newHmac]));
    return rows[0]?.ok === true;
  }
  async lockForLogin(tenantId: string, memberId: string): Promise<SsoMemberRecord | undefined> {
    // FOR SHARE conflicts with set_member_sso's FOR NO KEY UPDATE and with role updates (spec 016 review M1).
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${COLS} from members where id = $1 for share`, [memberId]));
    return rows[0] && toRecord(rows[0]);
  }

}
