#!/usr/bin/env node
// pnpm guling:bootstrap --tenant-code <c> --tenant-name <n> --admin <login> [--password-env VAR]
// Creates the first tenant and its first administrator with the OWNER connection (spec 002 AC5b).
// platform_admin can only be set here: the application role has no write privilege on that column.
import { randomBytes } from 'node:crypto';
import { hashPassword } from '@guling/crypto';
import { Database, migrate, type DbConfig } from '@guling/db';
import { localDbConfig } from '@guling/db/local';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

export async function bootstrap(config: DbConfig, input: { tenantCode: string; tenantName: string; admin: string; password: string }): Promise<{ tenantId: string; memberId: string }> {
  const db = new Database(config);
  try {
    await migrate(db);
    return await db.withOwner(async (tx) => {
      const tenant = await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $2) on conflict (code) do update set name = excluded.name returning id', [input.tenantCode, input.tenantName]);
      const tenantId = tenant.rows[0]!.id;
      const member = await tx.query<{ id: string }>(
        "insert into members (tenant_id, login, display_name, password_hash, tenant_roles, platform_admin) values ($1, $2, $2, $3, '{tenant_admin}', true) on conflict (tenant_id, login) do update set password_hash = excluded.password_hash, platform_admin = true, status = 'active', failed_logins = 0, locked_until = null returning id",
        [tenantId, input.admin, await hashPassword(input.password)],
      );
      return { tenantId, memberId: member.rows[0]!.id };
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
  const password = fromEnv ? process.env[fromEnv] : randomBytes(12).toString('base64url');
  if (password === undefined) {
    console.error(`环境变量 ${fromEnv} 未设置`);
    process.exit(2);
  }
  const ids = await bootstrap(process.env.DATABASE_URL_OWNER ? { appUrl: process.env.DATABASE_URL_OWNER, ownerUrl: process.env.DATABASE_URL_OWNER } : localDbConfig(), { tenantCode, tenantName: arg('tenant-name') ?? tenantCode, admin, password });
  console.log(`租户 ${tenantCode}（${ids.tenantId}）管理员 ${admin} 已就绪。`);
  if (!fromEnv) console.log(`初始密码（只显示一次）：${password}`);
}
