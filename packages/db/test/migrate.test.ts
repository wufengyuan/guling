// Spec 020 AC9 (REQ-OPS-004): `migrate --to <version>` applies only up to that version (inclusive). Uses a fake owner
// transaction over a temporary migrations directory (no database).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate, type Database } from '../src/index.ts';

function fakeDb(applied: string[] = []) {
  const ran: string[] = [];
  const db = {
    withOwner: async (fn: (tx: { query: (sql: string, v?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
      fn({
        query: async (sql: string, v?: unknown[]) => {
          if (sql.startsWith('select version')) return { rows: applied.map((version) => ({ version, checksum: 'x' })) };
          if (sql.startsWith('insert into schema_migrations')) applied.push(String(v![0]));
          else if (sql.startsWith('-- m')) ran.push(sql);
          return { rows: [] };
        },
      }),
  } as unknown as Database;
  return { db, ran, applied };
}

describe('REQ-OPS-004 迁移工具 --to', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guling-mig-'));
  for (const v of ['0001_a', '0002_b', '0003_c']) writeFileSync(join(dir, `${v}.sql`), `-- m ${v}\n`);

  it('stops after the given version and continues from there later', async () => {
    const f = fakeDb();
    expect(await migrate(f.db, dir, '0002')).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(await migrate(fakeDb([]).db, dir)).toHaveLength(3);
  });

  it('refuses an unknown or malformed version', async () => {
    await expect(migrate(fakeDb().db, dir, '0009')).rejects.toThrow(/unknown version/);
    await expect(migrate(fakeDb().db, dir, '2')).rejects.toThrow(/four-digit/);
  });
});
