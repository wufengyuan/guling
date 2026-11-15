#!/usr/bin/env node
// pnpm db:migrate — applies pending migrations using the owner connection.
import { Database } from './pool.ts';
import { migrate } from './migrate.ts';
import { localDbConfig } from './local.ts';

const i = process.argv.indexOf('--to');
const to = i === -1 ? undefined : process.argv[i + 1];
const db = new Database(localDbConfig());
try {
  const applied = await migrate(db, undefined, to);
  console.log(applied.length === 0 ? '数据库已是最新' : `已应用迁移：${applied.join(', ')}`);
} finally {
  await db.close();
}
