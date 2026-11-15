// Spec 020 AC12 / L11 (NFR-SEC-005): the checkpoint body version never goes back (trigger), and the real archiver over the
// real adapters records the tenant's DEK versions with their full KCV, detects an owner's KCV substitution and resolves
// it with an `audit:ack --dek` acknowledgement. Synthetic tenants only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCheckpointBody } from '@guling/core';
import { FakeS3 } from '../../core/test/archive-fakes.ts';
import { AckError, migrate, PgCheckpointStore, registerAck } from '../src/index.ts';
import { addEvent, archiver, archiverDb, db, keys, newSession, newTenant, owner, tamper, type Fixture } from './archive-fixtures.ts';
import { closeShared } from './envelope-fixtures.ts';

const adb = archiverDb();
const k = keys();
const s3 = new FakeS3();
let A: Fixture;

/** Moves the tenant's rows of `table` back in time (owner, triggers disabled) so they precede the instant cutoff. */
const backdate = (table: string, triggers: string[], f: Fixture) => tamper(table, triggers, `update ${table} set created_at = created_at - interval '10 minutes' where tenant_id = $1`, [f.tenantId]);
const round = async (f: Fixture) => {
  await archiver(adb, s3, [f.tenantId], k).service.runOnce({ cutoffNow: true });
  const cp = (await new PgCheckpointStore(adb).latest(f.tenantId, 1))[0]!;
  return parseCheckpointBody(cp.body)!;
};

beforeAll(async () => {
  await migrate(db);
  A = await newTenant('cpv');
  const s = await newSession(A);
  await addEvent(A, s); // creates columns DEK version 1 through dek_insert (+ crypto.dek-created)
  await backdate('session_events', ['session_events_guard'], A);
  await backdate('tenant_data_keys', ['tenant_data_keys_guard'], A);
});
afterAll(async () => {
  await closeShared();
  await adb.close();
  await db.close();
});

describe('NFR-SEC-005 检查点 v2 与 v 单调（规格 020 AC12、L11）', () => {
  it('the first v2 checkpoint records the columns DEK with the full 32-byte KCV; v cannot go back to 1', async () => {
    const b = await round(A);
    expect(b.v).toBe(2);
    const kcv = ((await owner("select kcv from tenant_data_keys where tenant_id = $1 and purpose = 'columns' and version = 1", [A.tenantId])).rows[0]!.kcv as Buffer).toString('hex');
    expect(b.keys).toEqual([{ alg: 1, kcv, purpose: 'columns', version: 1 }]);
    expect(b.status).toBe('ok');
    // The trigger refuses a v1 body after a v2 one (owner insert, all other triggers satisfied up to that point).
    const last = (await owner('select seq, body from audit_checkpoints where tenant_id = $1 order by seq desc limit 1', [A.tenantId])).rows[0]!;
    const v1 = (last.body as string).replace('"v":2', '"v":1');
    await expect(
      owner(
        `insert into audit_checkpoints (tenant_id, seq, cutoff, status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, prev_hash, body, hash, kid, signature)
         select tenant_id, seq + 1, cutoff + interval '1 second', status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, hash, $2, encode(sha256(convert_to($2, 'UTF8')), 'hex'), kid, signature
           from audit_checkpoints where tenant_id = $1 and seq = $3`,
        [A.tenantId, v1, last.seq],
      ),
    ).rejects.toThrow(/version must not go back/);
  });

  it('an owner substituting the KCV gives dek-mismatch; audit:ack --dek re-establishes the baseline (resolved: ack)', async () => {
    await tamper('tenant_data_keys', ['tenant_data_keys_guard'], "update tenant_data_keys set kcv = decode(repeat('ab', 32), 'hex') where tenant_id = $1 and purpose = 'columns' and version = 1", [A.tenantId]);
    const broken = await round(A);
    expect(broken.status).toBe('broken');
    expect(broken.breaks).toEqual([{ auditSeq: broken.audit.seq, dekPurpose: 'columns', dekVersion: 1, detectedAt: broken.seq, reason: 'dek-mismatch' }]);
    await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'dek', purpose: 'columns', version: 0 }, code: 'restored-from-backup', ticket: 'OPS-7' })).rejects.toBeInstanceOf(AckError);
    const ack = await registerAck(db, { tenantCode: A.code, target: { kind: 'dek', purpose: 'columns', version: 1 }, code: 'restored-from-backup', ticket: 'OPS-7' });
    const row = (await owner('select kind, dek_purpose, dek_version, dek_alg, dek_kcv from audit_break_acks where id = $1', [ack.id])).rows[0]!;
    expect(row).toMatchObject({ kind: 'dek', dek_purpose: 'columns', dek_version: 1, dek_alg: 1 });
    expect((row.dek_kcv as Buffer).toString('hex')).toBe('ab'.repeat(32));
    // The trigger refuses a baseline that differs from the table.
    await expect(
      owner("insert into audit_break_acks (tenant_id, id, seq, kind, code, ticket, body, hash, dek_purpose, dek_version, dek_alg, dek_kcv) values ($1, gen_random_uuid(), 0, 'dek', 'x-code', 'T-1', 'b', encode(sha256('b'), 'hex'), 'columns', 1, 1, decode(repeat('cd', 32), 'hex'))", [A.tenantId]),
    ).rejects.toThrow(/dek baseline must equal/);
    const resolved = await round(A);
    expect(resolved.status).toBe('ok');
    expect(resolved.acks).toEqual([expect.objectContaining({ ackId: ack.id, kind: 'dek', dekPurpose: 'columns', dekVersion: 1, alg: 1, kcv: 'ab'.repeat(32) })]);
    expect(resolved.resolved).toEqual([{ ackId: ack.id, dekPurpose: 'columns', dekVersion: 1, detectedAt: broken.seq, how: 'ack', reason: 'dek-mismatch' }]);
  });
});
