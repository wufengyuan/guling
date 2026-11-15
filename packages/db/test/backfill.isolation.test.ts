// Spec 020 AC8 / AC11 (NFR-SEC-001) in a scratch database at migration 0019: the per-column backfill functions and their
// checks (already, not-terminal, covered, changed, current version), each row written once, backfill_audit, the
// grants of the one-time identity, the session_events guard, and the handle function for the data plane only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COLUMNS, rowKeys } from '@guling/core';
import { ColumnCrypto, type Database } from '../src/index.ts';
import { keyringFor, seedTenant, type Seed } from './envelope-fixtures.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

let x: ScratchDb;
let app: Database;
let dp: Database;
let bf: Database;
let cc: ColumnCrypto;
let hc: ColumnCrypto;
let A: Seed;
let sid = '';
const asOwner = (sql: string, params: unknown[] = []) => x.owner.withOwner((tx) => tx.query(sql, params));
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();
const as = <T extends Record<string, unknown>>(d: Database, sql: string, params: unknown[] = []) => d.withTenant(A.tenantId, (tx) => tx.query<T>(sql, params)).then((r) => r.rows);

beforeAll(async () => {
  x = await scratchDb('0019');
  app = x.as('guling_app');
  dp = x.as('guling_dataplane');
  bf = x.as('guling_backfill');
  cc = new ColumnCrypto(keyringFor(app), app);
  hc = new ColumnCrypto(keyringFor(dp, 'handles'), dp);
  A = await seedTenant(x.owner, 'bfill');
  sid = randomUUID();
  await asOwner("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, title) values ($1, $2, $3, $4, $5, 'clinical', 'active', '合成旧标题')", [sid, A.tenantId, A.spaceId, A.memberId, A.instanceId]);
  for (const seq of [1, 2, 3]) await asOwner("insert into session_events (tenant_id, session_id, seq, type, payload) values ($1, $2, $3, 'user.message', jsonb_build_object('text', '合成旧消息' || $4::text))", [A.tenantId, sid, seq, String(seq)]);
  // Prime the columns DEK (version 1) through the server's keyring.
  await cc.seal1(A.tenantId, COLUMNS.sessionTitle, rowKeys.id(sid), sid, 'x');
}, 120_000);
afterAll(async () => {
  await x?.drop();
});

describe('NFR-SEC-001 回填函数（规格 020 AC8）', () => {
  it('only guling_backfill runs the business-column functions; it has no table grant on audit_events', async () => {
    for (const d of [app, dp, x.as('guling_gateway'), x.as('guling_archiver')]) {
      await expect(as(d, 'select backfill_sessions_title($1, $2, $3)', [sid, sha('x'), Buffer.alloc(40)])).rejects.toThrow(/permission denied/);
      await expect(as(d, "select backfill_audit('sessions', 'title', 1, null, null, '{}')")).rejects.toThrow(/permission denied|may not audit/);
    }
    await expect(as(bf, 'select 1 from audit_events limit 1')).rejects.toThrow(/permission denied/);
    await expect(as(bf, "insert into audit_events (tenant_id, type, actor, target, payload) values (current_setting('app.tenant_id')::uuid, 'x', 'system', 'x', '{}')")).rejects.toThrow(/permission denied/);
    await expect(as(bf, 'update sessions set title = null')).rejects.toThrow(/permission denied/);
  });

  it('expected-hash mismatch → changed; a stale version → refused; then done once, already afterwards', async () => {
    const enc = await cc.seal1(A.tenantId, COLUMNS.sessionTitle, rowKeys.id(sid), sid, '合成旧标题');
    expect((await as<{ r: string }>(bf, 'select backfill_sessions_title($1, $2, $3) as r', [sid, sha('别的标题'), enc]))[0]!.r).toBe('changed');
    // Header naming a version that is not current: refused (L13).
    const stale = Buffer.from(enc);
    stale.writeUInt32BE(9, 2);
    await expect(as(bf, 'select backfill_sessions_title($1, $2, $3)', [sid, sha('合成旧标题'), stale])).rejects.toThrow(/current version/);
    expect((await as<{ r: string }>(bf, 'select backfill_sessions_title($1, $2, $3) as r', [sid, sha('合成旧标题'), enc]))[0]!.r).toBe('done');
    expect((await as<{ r: string }>(bf, 'select backfill_sessions_title($1, $2, $3) as r', [sid, sha('合成旧标题'), enc]))[0]!.r).toBe('already');
    expect((await asOwner('select title, title_enc = $2 as same from sessions where id = $1', [sid, enc])).rows[0]).toEqual({ title: null, same: true });
    expect((await as<{ r: string }>(bf, 'select backfill_sessions_title($1, $2, $3) as r', [randomUUID(), sha('x'), enc]))[0]!.r).toBe('missing');
  });

  it('unfinished to-dos and writes → not-terminal (no write); terminal ones are backfilled', async () => {
    const pending = randomUUID();
    const done = randomUUID();
    for (const [id, status] of [[pending, 'pending'], [done, 'expired']] as const) {
      await asOwner("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title, question, options, status, expires_at) values ($1, $2, $3, $4, $5, 'write', '合成待办', '合成问题？', '[\"是\"]', $6, now() + interval '1 hour')", [id, A.tenantId, sid, A.spaceId, A.memberId, status]);
      await asOwner("insert into tool_writes (tenant_id, approval_id, connector, tool, args, status) values ($1, $2, 'his', 'note_add', '{\"text\": \"合成参数\"}', $3)", [A.tenantId, id, status === 'pending' ? 'awaiting' : 'unknown']);
    }
    const opts = (id: string) => cc.seal1(A.tenantId, COLUMNS.approvalOptions, rowKeys.id(id), sid, ['是']);
    const args = (id: string) => cc.seal1(A.tenantId, COLUMNS.writeArgs, rowKeys.approval(id), sid, { text: '合成参数' });
    const optsHash = sha('["是"]');
    const argsHash = sha('{"text": "合成参数"}');
    expect((await as<{ r: string }>(bf, 'select backfill_approvals_options($1, $2, $3) as r', [pending, optsHash, await opts(pending)]))[0]!.r).toBe('not-terminal');
    expect((await as<{ r: string }>(bf, 'select backfill_tool_writes_args($1, $2, $3) as r', [pending, argsHash, await args(pending)]))[0]!.r).toBe('not-terminal');
    expect((await as<{ r: string }>(bf, 'select backfill_approvals_options($1, $2, $3) as r', [done, optsHash, await opts(done)]))[0]!.r).toBe('done');
    // `unknown` counts as terminal (N3).
    expect((await as<{ r: string }>(bf, 'select backfill_tool_writes_args($1, $2, $3) as r', [done, argsHash, await args(done)]))[0]!.r).toBe('done');
    const counts = (await asOwner('select * from ops_crypto_pending_counts() where tenant_id = $1 order by table_name', [A.tenantId])).rows;
    expect(counts.map((c) => [c.table_name, Number(c.rows)])).toEqual([['approvals', 1], ['tool_writes', 1]]);
  });

  it('session events covered by a leaf → covered unless the transaction flag is set; only the backfill update passes the guard', async () => {
    // A leaf covering seq 1–2 (owner, replica mode: no triggers, no foreign keys — a fixture only).
    await x.owner.withOwner(async (tx) => {
      await tx.query("set local session_replication_role = 'replica'");
      await tx.query("insert into audit_checkpoint_leaves (tenant_id, checkpoint_seq, session_id, from_seq, to_seq, segment_hash, leaf, created_at) values ($1, 1, $2, 0, 2, repeat('a', 64), repeat('b', 64), now())", [A.tenantId, sid]);
    });
    const payload = async (seq: number) => {
      const text = (await asOwner('select payload::text as t from session_events where session_id = $1 and seq = $2', [sid, seq])).rows[0]!.t as string;
      return { hash: sha(text), enc: await cc.seal1(A.tenantId, COLUMNS.eventPayload, rowKeys.event(sid, seq), sid, JSON.parse(text)) };
    };
    const p1 = await payload(1);
    expect((await as<{ r: string }>(bf, 'select backfill_session_events_payload($1, 1, $2, $3) as r', [sid, p1.hash, p1.enc]))[0]!.r).toBe('covered');
    const p3 = await payload(3);
    expect((await as<{ r: string }>(bf, 'select backfill_session_events_payload($1, 3, $2, $3) as r', [sid, p3.hash, p3.enc]))[0]!.r).toBe('done');
    const covered = await bf.withTenant(A.tenantId, async (tx) => {
      await tx.query("select set_config('guling.backfill_allow_covered', 'on', true)");
      return (await tx.query<{ r: string }>('select backfill_session_events_payload($1, 1, $2, $3) as r', [sid, p1.hash, p1.enc])).rows[0]!.r;
    });
    expect(covered).toBe('done');
    // Any other update of session_events stays refused, the owner included; so does a forged backfill marker that changes more.
    await expect(asOwner("update session_events set type = 'x' where session_id = $1 and seq = 2", [sid])).rejects.toThrow(/append-only/);
    await expect(
      x.owner.withOwner(async (tx) => {
        await tx.query("select set_config('guling.backfill', $1, true)", [`${sid}:2`]);
        await tx.query("update session_events set payload = null, payload_enc = $2, type = 'forged' where session_id = $1 and seq = 2", [sid, Buffer.alloc(40, 1)]);
      }),
    ).rejects.toThrow(/append-only/);
  });

  it('backfill_audit writes only data.reencrypted with counts (malformed summaries refused); the data plane audits handles only', async () => {
    await as(bf, "select backfill_audit('sessions', 'title', 3, $1, $2, '{\"done\": 2, \"already\": 1}')", [sid, sid]);
    const row = (await asOwner("select actor, target, payload from audit_events where tenant_id = $1 and type = 'data.reencrypted' order by seq desc limit 1", [A.tenantId])).rows[0]!;
    expect(row).toMatchObject({ actor: 'system', target: 'sessions.title' });
    expect(JSON.parse(row.payload as string)).toEqual({ after: { column: 'title', firstKey: sid, lastKey: sid, outcomes: { already: 1, done: 2 }, rows: 3, table: 'sessions' }, before: null });
    await expect(as(bf, "select backfill_audit('sessions', 'title', 1, null, null, '{\"text\": 1}')")).rejects.toThrow(/malformed/);
    await expect(as(bf, "select backfill_audit('members', 'login', 1, null, null, '{}')")).rejects.toThrow(/unknown column/);
    await expect(as(bf, "select backfill_audit('entity_handles', 'sealed', 1, null, null, '{}')")).rejects.toThrow(/may not audit/);
    await expect(as(dp, "select backfill_audit('sessions', 'title', 1, null, null, '{}')")).rejects.toThrow(/may not audit/);
    await as(dp, "select backfill_audit('entity_handles', 'sealed', 1, null, null, '{\"done\": 1}')");
  });

  it('AC11: backfill_entity_handles_sealed is the data plane\'s only; the expected value is sha256 of the old sealed bytes', async () => {
    const old = Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 7)]);
    await asOwner("insert into entity_handles (tenant_id, handle, namespace, scheme, sealed) values ($1, 'h_aaaaaaaaaaaaaaaaaaaa', 'his:patient', 1, $2)", [A.tenantId, old]);
    const enc = await hc.seal1(A.tenantId, COLUMNS.handleSealed, rowKeys.handle('h_aaaaaaaaaaaaaaaaaaaa', 'his:patient'), null, Buffer.from('SYN00000001'));
    const oldHash = createHash('sha256').update(old).digest();
    for (const d of [app, bf]) await expect(as(d, "select backfill_entity_handles_sealed('h_aaaaaaaaaaaaaaaaaaaa', $1, $2)", [oldHash, enc])).rejects.toThrow(/permission denied/);
    // A columns-series ciphertext is not the current handles version: refused.
    const wrong = await cc.seal1(A.tenantId, COLUMNS.sessionTitle, rowKeys.id(sid), sid, 'x');
    const hdr = Buffer.from(wrong);
    hdr.writeUInt32BE(2, 2);
    await expect(as(dp, "select backfill_entity_handles_sealed('h_aaaaaaaaaaaaaaaaaaaa', $1, $2)", [oldHash, hdr])).rejects.toThrow(/current version/);
    expect((await as<{ r: string }>(dp, "select backfill_entity_handles_sealed('h_aaaaaaaaaaaaaaaaaaaa', $1, $2) as r", [sha('x'), enc]))[0]!.r).toBe('changed');
    expect((await as<{ r: string }>(dp, "select backfill_entity_handles_sealed('h_aaaaaaaaaaaaaaaaaaaa', $1, $2) as r", [oldHash, enc]))[0]!.r).toBe('done');
    expect((await asOwner("select sealed is null as s, sealed_enc is not null as e from entity_handles where handle = 'h_aaaaaaaaaaaaaaaaaaaa'")).rows[0]).toEqual({ s: true, e: true });
  });

  it('ops_crypto_plaintext_counts lists the remaining plaintext per column (owner and the backfill identity only)', async () => {
    const counts = new Map((await as<{ table_name: string; column_name: string; rows: string }>(bf, 'select * from ops_crypto_plaintext_counts()')).map((r) => [`${r.table_name}.${r.column_name}`, Number(r.rows)]));
    expect(counts.size).toBe(12);
    expect(counts.get('sessions.title')).toBe(0);
    expect(counts.get('session_events.payload')).toBe(1);
    await expect(as(app, 'select * from ops_crypto_plaintext_counts()')).rejects.toThrow(/permission denied/);
  });
});

const validUntil = async () => (await asOwner("select rolvaliduntil from pg_roles where rolname = 'guling_backfill'")).rows[0]!.rolvaliduntil as Date | null;

describe('REQ-OPS-004 回填窗口由数据库强制（规格 020 M3）', () => {
  it('ops_backfill_window sets VALID UNTIL on guling_backfill: the deadline on open, the new deadline on extend, the past on close', async () => {
    const until = new Date(Date.now() + 3_600_000);
    until.setMilliseconds(0);
    try {
      await asOwner("select ops_backfill_window('open', $1, 'OPS-VU-1')", [until]);
      expect((await validUntil())?.getTime()).toBe(until.getTime());
      const extended = (await asOwner("select ops_backfill_window('extend', null, 'OPS-VU-2') as u")).rows[0]!.u as Date;
      expect(extended.getTime()).toBeGreaterThan(until.getTime());
      expect((await validUntil())?.getTime()).toBe(extended.getTime());
    } finally {
      await asOwner("select ops_backfill_window('close', null, 'OPS-VU-3')");
    }
    expect((await validUntil())!.getTime()).toBeLessThan(Date.now());
  });
});
