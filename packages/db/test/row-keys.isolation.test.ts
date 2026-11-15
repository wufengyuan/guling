// Spec 020 AC2 (REQ-OPS-004): row keys come from the application — inserts without an id are refused; two writers
// appending to one session get contiguous sequence numbers and every row's ciphertext is bound to its own seq.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ColumnCrypto, Database, migrate, PgEventStore, PgSessionStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { closeShared, keyringFor, seedTenant, sharedCrypto, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
let A: Seed;
beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'rk');
});
afterAll(async () => {
  await closeShared();
  await owner.close();
});

describe('REQ-OPS-004 行键由应用生成（规格 020 AC2）', () => {
  it('sessions, space_grants and break_glass have no id default any more', async () => {
    const { app } = sharedCrypto();
    const sid = randomUUID();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (tenant_id, space_id, member_id, instance_id, purpose) values ($1, $2, $3, $4, 'clinical')", [A.tenantId, A.spaceId, A.memberId, A.instanceId]))).rejects.toMatchObject({ code: '23502' });
    await app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose) values ($5, $1, $2, $3, $4, 'clinical')", [A.tenantId, A.spaceId, A.memberId, A.instanceId, sid]));
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('insert into space_grants (tenant_id, space_id, member_id, reason_enc, duration_minutes) values ($1, $2, $3, $4, 60)', [A.tenantId, A.spaceId, A.memberId, Buffer.alloc(40, 1)]))).rejects.toMatchObject({ code: '23502' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into break_glass (tenant_id, session_id, space_id, member_id, reason_enc, minutes, expires_at) values ($1, $2, $3, $4, $5, 10, now())", [A.tenantId, sid, A.spaceId, A.memberId, Buffer.alloc(40, 1)]))).rejects.toMatchObject({ code: '23502' });
  });

  it('two writers append concurrently: seq contiguous, no duplicates, each row opens under its own row key', async () => {
    const { app, app_cc } = sharedCrypto();
    const sid = randomUUID();
    await new PgSessionStore(app, app_cc).insert({ id: sid, tenantId: A.tenantId, spaceId: A.spaceId, memberId: A.memberId, instanceId: A.instanceId, purpose: 'clinical', preset: null });
    const other = new Database({ appUrl: localDbConfig('guling_app').appUrl, maxConnections: 2 });
    try {
      const w1 = new PgEventStore(app, app_cc);
      const w2 = new PgEventStore(other, new ColumnCrypto(keyringFor(other), other));
      const run = async (w: PgEventStore, tag: string) => {
        // Interleaved with jitter (a real turn yields between events); each conflict re-reads and retries, at most 3 times.
        for (let i = 0; i < 10; i++) {
          await w.append(A.tenantId, sid, 'message.delta', { text: `${tag}-${i}` });
          await new Promise((r) => setTimeout(r, 20 + Math.random() * 40));
        }
      };
      await Promise.all([run(w1, 'a'), run(w2, 'b')]);
      const events = await w1.after(A.tenantId, sid, 0, 100);
      expect(events.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(new Set(events.map((e) => String(e.payload.text))).size).toBe(20);
      // Swapping two rows' ciphertexts breaks both: the row key `<session>:<seq>` is bound in.
      await owner.withOwner(async (tx) => {
        await tx.query('alter table session_events disable trigger session_events_guard');
        await tx.query('update session_events e set payload_enc = o.payload_enc from session_events o where e.session_id = $1 and o.session_id = $1 and e.seq = 1 and o.seq = 2', [sid]);
        await tx.query('alter table session_events enable trigger session_events_guard');
      });
      await expect(w1.after(A.tenantId, sid, 0, 1)).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    } finally {
      await other.close();
    }
  });
});
