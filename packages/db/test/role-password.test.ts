// Spec 018 (T002): guling_archiver's password is set from a client-side SCRAM-SHA-256 verifier, only while the role has
// none; the plaintext never appears in the executed SQL.
import { describe, expect, it } from 'vitest';
import { scramVerifier, setRolePasswordOnce } from '../src/role-password.ts';

const PASSWORD = 'synthetic-archiver-password-0001';

describe('REQ-AUD-003 / NFR-SEC-005 角色口令（SCRAM 校验值，只设置一次）', () => {
  it('produces PostgreSQL\'s SCRAM-SHA-256 stored form, deterministic for a given salt', () => {
    const v = scramVerifier(PASSWORD, Buffer.alloc(16, 7));
    expect(v).toMatch(/^SCRAM-SHA-256\$4096:BwcHBwcHBwcHBwcHBwcHBw==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/);
    expect(scramVerifier(PASSWORD, Buffer.alloc(16, 7))).toBe(v);
    expect(scramVerifier(`${PASSWORD}x`, Buffer.alloc(16, 7))).not.toBe(v);
    expect(() => scramVerifier('short')).toThrow(/at least 16/);
  });

  it('sets it only while the role has no password; the SQL carries the verifier, never the plaintext', async () => {
    const executed: string[] = [];
    const tx = (unset: boolean) => ({
      query: async (sql: string) => {
        executed.push(sql);
        return { rows: sql.includes('pg_authid') ? [{ unset }] : [] } as never;
      },
    });
    expect(await setRolePasswordOnce(tx(true), 'guling_archiver', PASSWORD)).toBe(true);
    expect(executed.at(-1)).toMatch(/^alter role guling_archiver login password 'SCRAM-SHA-256\$4096:/);
    expect(executed.join('\n')).not.toContain(PASSWORD);
    executed.length = 0;
    expect(await setRolePasswordOnce(tx(false), 'guling_archiver', PASSWORD)).toBe(false);
    expect(executed.some((s) => s.startsWith('alter role'))).toBe(false);
  });
});
