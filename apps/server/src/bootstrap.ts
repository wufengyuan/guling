#!/usr/bin/env node
// pnpm guling:bootstrap --tenant-code <c> --tenant-name <n> --admin <login> [--password-env VAR] [--sso-member <login>] [--tenant-admin-only]
// Creates the first tenant and its first administrator with the OWNER connection (spec 002 AC5b). Optionally
// (`--sso-member` or DEMO_SSO_MEMBER, spec 016) provisions a non-privileged, passwordless, SSO-enabled demo member.
// platform_admin can only be set here: the application role has no write privilege on that column. `--tenant-admin-only`
// (prototype P0-2: the second demo tenant) creates a pure tenant administrator — never a platform administrator.
import { auditPayload } from '@guling/core';
import { randomBytes } from 'node:crypto';
import { hashPassword, suiteFromEnv } from '@guling/crypto';
import { Database, migrate, type DbConfig, type Tx } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { readSecret } from './secrets.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

/**
 * Idempotent: an existing tenant/admin is left untouched unless `reset` is set (then the password, lock state,
 * status, platform_admin flag and the tenant roles `{tenant_admin}` are restored — an explicit break-glass operation,
 * audited with the values before and after; spec 048 D7, R152).
 */
export async function bootstrap(
  config: DbConfig,
  input: { tenantCode: string; tenantName: string; admin: string; password: string; reset?: boolean; ssoMember?: string; migrateTo?: string; tenantAdminOnly?: boolean },
): Promise<{ tenantId: string; memberId: string; created: boolean; ssoMemberId?: string }> {
  if (input.ssoMember !== undefined && (!/^[A-Za-z0-9._@-]{2,64}$/.test(input.ssoMember) || input.ssoMember === input.admin)) throw new Error('the SSO demo member needs its own valid login');
  const db = new Database(config);
  try {
    // Spec 020: an existing volume stops at 0019 (backfill window) until the backfill is done; then 0020.
    await migrate(db, undefined, input.migrateTo);
    return await db.withOwner(async (tx) => {
      // Bootstrap and break-glass resets are the most privileged changes: they enter the audit chain too (spec 005),
      // in the same owner transaction.
      const audit = (tenantId: string, type: string, target: string, after: unknown, before?: unknown) =>
        tx.query('insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, $3, $4, $5)', [tenantId, type, 'system', target, auditPayload({ before, after })]);
      const createdTenant = await tx.query('insert into tenants (code, name) values ($1, $2) on conflict (code) do nothing', [input.tenantCode, input.tenantName]);
      const tenantId = (await tx.query<{ id: string }>('select id from tenants where code = $1', [input.tenantCode])).rows[0]!.id;
      if ((createdTenant.rowCount ?? 0) > 0) await audit(tenantId, 'tenant.bootstrapped', tenantId, { code: input.tenantCode });
      const ssoMemberId = input.ssoMember === undefined ? undefined : await provisionSsoMember(tx, tenantId, input.ssoMember, audit);
      const existing = await tx.query<{ id: string; sso_enabled: boolean; idp_issuer: string | null; tenant_roles: string[]; platform_admin: boolean; status: string }>(
        'select id, sso_enabled, idp_issuer, tenant_roles, platform_admin, status from members where tenant_id = $1 and login = $2',
        [tenantId, input.admin],
      );
      const old = existing.rows[0];
      if (old !== undefined && !input.reset) return { tenantId, memberId: old.id, created: false, ...(ssoMemberId ? { ssoMemberId } : {}) };
      const member = await tx.query<{ id: string }>(
        // Spec 048 D7: a reset restores exactly {tenant_admin} (an auditor role is dropped: separation of duties).
        "insert into members (tenant_id, login, display_name, password_hash, tenant_roles, platform_admin) values ($1, $2, $2, $3, '{tenant_admin}', $4) on conflict (tenant_id, login) do update set password_hash = excluded.password_hash, tenant_roles = '{tenant_admin}', platform_admin = excluded.platform_admin, status = 'active', failed_logins = 0, locked_until = null returning id",
        [tenantId, input.admin, await hashPassword(input.password, suiteFromEnv(process.env)), input.tenantAdminOnly !== true],
      );
      const memberId = member.rows[0]!.id;
      if (old === undefined) await audit(tenantId, 'member.bootstrapped', memberId, { platformAdmin: input.tenantAdminOnly !== true });
      else {
        // Spec 048 (security review L2): a reset always ends every web session and kernel credential of the member in this
        // transaction — whoever held the lost account keeps nothing; the restored account starts from a fresh login. (An
        // SSO member made privileged here also loses its SSO sessions this way, spec 016 AC6.)
        const sessions = await tx.query('update web_sessions set revoked_at = now() where tenant_id = $1 and member_id = $2 and revoked_at is null', [tenantId, memberId]);
        const credentials = await tx.query('update kernel_credentials set revoked_at = now() where tenant_id = $1 and member_id = $2 and revoked_at is null', [tenantId, memberId]);
        await audit(
          tenantId,
          'member.break-glass-reset',
          memberId,
          { tenantRoles: ['tenant_admin'], platformAdmin: input.tenantAdminOnly !== true, status: 'active', sessionsRevoked: sessions.rowCount ?? 0, credentialsRevoked: credentials.rowCount ?? 0 },
          { tenantRoles: old.tenant_roles, platformAdmin: old.platform_admin, status: old.status },
        );
      }
      if (old?.sso_enabled) {
        // The reset made an SSO member privileged: the trigger (migration 0014) switched SSO off (sessions revoked above).
        await tx.query('insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, $3, $4, $5)', [
          tenantId,
          'member.sso-changed',
          'system',
          memberId,
          auditPayload({ before: { ssoEnabled: true }, after: { ssoEnabled: false, bindingCleared: old.idp_issuer !== null, reason: 'privileged-role' } }),
        ]);
      }
      return { tenantId, memberId, created: old === undefined, ...(ssoMemberId ? { ssoMemberId } : {}) };
    });
  } finally {
    await db.close();
  }
}

/** Spec 016 demo: a non-privileged member without a password whose only way in is SSO. Idempotent. */
async function provisionSsoMember(tx: Tx, tenantId: string, login: string, audit: (tenantId: string, type: string, target: string, after: unknown) => Promise<unknown>): Promise<string> {
  const inserted = await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name, password_hash, tenant_roles) values ($1, $2, $2, null, '{}') on conflict (tenant_id, login) do nothing returning id", [
    tenantId,
    login,
  ]);
  if (inserted.rows[0] !== undefined) await audit(tenantId, 'member.bootstrapped', inserted.rows[0].id, { platformAdmin: false, password: false });
  const row = (await tx.query<{ id: string; sso_enabled: boolean; platform_admin: boolean; tenant_roles: string[] }>('select id, sso_enabled, platform_admin, tenant_roles from members where tenant_id = $1 and login = $2', [tenantId, login])).rows[0]!;
  if (row.platform_admin || row.tenant_roles.includes('tenant_admin')) throw new Error(`the SSO demo member ${login} is privileged: refused`);
  if (!row.sso_enabled) {
    await tx.query('update members set sso_enabled = true where tenant_id = $1 and id = $2', [tenantId, row.id]);
    await audit(tenantId, 'member.sso-changed', row.id, { ssoEnabled: true, bindingCleared: false, reason: 'bootstrap' });
  }
  return row.id;
}

if (import.meta.main) {
  const tenantCode = arg('tenant-code');
  const admin = arg('admin');
  if (tenantCode === undefined || admin === undefined) {
    console.error('用法：pnpm guling:bootstrap --tenant-code <代码> --tenant-name <名称> --admin <登录名> [--password-env 变量名]');
    process.exit(2);
  }
  const fromEnv = arg('password-env');
  const reset = process.argv.includes('--reset');
  const password = fromEnv ? readSecret(fromEnv) : randomBytes(12).toString('base64url');
  if (password === undefined) {
    console.error(`环境变量 ${fromEnv} 未设置`);
    process.exit(2);
  }
  const ownerUrl = readSecret('DATABASE_URL_OWNER');
  const ssoMember = arg('sso-member') ?? process.env.DEMO_SSO_MEMBER;
  const ids = await bootstrap(ownerUrl ? { appUrl: ownerUrl, ownerUrl } : localDbConfig(), { tenantCode, tenantName: arg('tenant-name') ?? tenantCode, admin, password, reset, ...(ssoMember ? { ssoMember } : {}), ...(process.env.GULING_MIGRATE_TO ? { migrateTo: process.env.GULING_MIGRATE_TO } : {}), ...(process.argv.includes('--tenant-admin-only') ? { tenantAdminOnly: true } : {}) });
  console.log(ids.created || reset ? `租户 ${tenantCode} 管理员 ${admin} 已${reset ? '重置' : '创建'}。` : `租户 ${tenantCode} 与管理员 ${admin} 已存在，未做修改（如需重置请加 --reset）。`);
  if (!fromEnv && (ids.created || reset)) console.log(`初始密码（只显示一次）：${password}`);
  if (ssoMember) console.log(`单位账号登录演示成员 ${ssoMember} 已开通（无口令，已开启单位账号登录）。`);
}
