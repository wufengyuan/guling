#!/usr/bin/env node
// pnpm guling:bootstrap --tenant-code <c> --tenant-name <n> --admin <login> [--password-env VAR]
// Creates the first tenant and its first administrator with the OWNER connection (spec 002 AC5b).
// platform_admin can only be set here: the application role has no write privilege on that column.
import { auditPayload } from '@guling/core';
import { randomBytes } from 'node:crypto';
import { hashPassword } from '@guling/crypto';
import { Database, migrate, type DbConfig } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { readSecret } from './secrets.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

/**
 * Idempotent: an existing tenant/admin is left untouched unless `reset` is set (then the password, lock state,
 * status and platform_admin flag are restored — an explicit break-glass operation).
 */
export async function bootstrap(config: DbConfig, input: { tenantCode: string; tenantName: string; admin: string; password: string; reset?: boolean }): Promise<{ tenantId: string; memberId: string; created: boolean }> {
  const db = new Database(config);
  try {
    await migrate(db);
    return await db.withOwner(async (tx) => {
      // Bootstrap and break-glass resets are the most privileged changes: they enter the audit chain too (spec 005),
      // in the same owner transaction.
      const audit = (tenantId: string, type: string, target: string, after: unknown) =>
        tx.query('insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, $3, $4, $5)', [tenantId, type, 'system', target, auditPayload({ after })]);
      const createdTenant = await tx.query('insert into tenants (code, name) values ($1, $2) on conflict (code) do nothing', [input.tenantCode, input.tenantName]);
      const tenantId = (await tx.query<{ id: string }>('select id from tenants where code = $1', [input.tenantCode])).rows[0]!.id;
      if ((createdTenant.rowCount ?? 0) > 0) await audit(tenantId, 'tenant.bootstrapped', tenantId, { code: input.tenantCode });
      const existing = await tx.query<{ id: string }>('select id from members where tenant_id = $1 and login = $2', [tenantId, input.admin]);
      if (existing.rows[0] !== undefined && !input.reset) return { tenantId, memberId: existing.rows[0].id, created: false };
      const member = await tx.query<{ id: string }>(
        "insert into members (tenant_id, login, display_name, password_hash, tenant_roles, platform_admin) values ($1, $2, $2, $3, '{tenant_admin}', true) on conflict (tenant_id, login) do update set password_hash = excluded.password_hash, platform_admin = true, status = 'active', failed_logins = 0, locked_until = null returning id",
        [tenantId, input.admin, await hashPassword(input.password)],
      );
      const memberId = member.rows[0]!.id;
      await audit(tenantId, existing.rows[0] === undefined ? 'member.bootstrapped' : 'member.break-glass-reset', memberId, { platformAdmin: true });
      return { tenantId, memberId, created: existing.rows[0] === undefined };
    });
  } finally {
    await db.close();
  }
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
  const ids = await bootstrap(ownerUrl ? { appUrl: ownerUrl, ownerUrl } : localDbConfig(), { tenantCode, tenantName: arg('tenant-name') ?? tenantCode, admin, password, reset });
  console.log(ids.created || reset ? `租户 ${tenantCode} 管理员 ${admin} 已${reset ? '重置' : '创建'}。` : `租户 ${tenantCode} 与管理员 ${admin} 已存在，未做修改（如需重置请加 --reset）。`);
  if (!fromEnv && (ids.created || reset)) console.log(`初始密码（只显示一次）：${password}`);
}
