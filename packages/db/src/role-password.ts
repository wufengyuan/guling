// Role passwords set once from a client-computed SCRAM-SHA-256 verifier (spec 018 design "部署"): the plaintext never
// reaches the database, its logs or pg_stat_statements. Step 4.3a hands guling_archiver to an OpenBao static role.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type { Tx } from './pool.ts';

const ITERATIONS = 4096;
const VERIFIER = /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/;

/** `SCRAM-SHA-256$4096:<salt>$<StoredKey>:<ServerKey>` (RFC 5802 / 7677; PostgreSQL's stored form). ASCII passwords only. */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  if (!/^[\x21-\x7e]{16,}$/.test(password)) throw new Error('role passwords must be at least 16 printable ASCII characters');
  const salted = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return ['SCRAM-SHA-256', '$', String(ITERATIONS), ':', salt.toString('base64'), '$', storedKey.toString('base64'), ':', serverKey.toString('base64')].join('');
}

/** Whether the role exists and has no password yet (needs a superuser owner: pg_authid). */
export async function roleWithoutPassword(tx: Tx, role: string): Promise<boolean> {
  const { rows } = await tx.query<{ unset: boolean }>('select rolpassword is null as unset from pg_authid where rolname = $1', [role]);
  if (rows[0] === undefined) throw new Error(`role ${role} does not exist (run the migrations first)`);
  return rows[0].unset;
}

/**
 * Sets `role`'s password to the verifier of `password` and allows login — only when it has none. Returns whether it set
 * it. The statement carries the verifier, never the plaintext.
 */
export async function setRolePasswordOnce(tx: Tx, role: 'guling_archiver', password: string): Promise<boolean> {
  if (!(await roleWithoutPassword(tx, role))) return false;
  const verifier = scramVerifier(password);
  if (!VERIFIER.test(verifier)) throw new Error('unexpected verifier format');
  await tx.query(`alter role ${role} login password '${verifier}'`);
  return true;
}
