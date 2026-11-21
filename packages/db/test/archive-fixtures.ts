// Shared fixtures for the spec 018 database tests: synthetic tenants, sessions and events in the compose PostgreSQL, and
// the archiver role reached from the owner connection (`role=guling_archiver`: grants and RLS apply, no password needed).
import { randomUUID } from 'node:crypto';
import { CheckpointKeyring, Ed25519CheckpointSigner, Sm2CheckpointSigner, Sm2PrivateKey, testSuite } from '@guling/crypto';
import { ArchiveService, type ArchiveStore } from '@guling/core';
import { generateKeyPairSync } from 'node:crypto';
import { COLUMNS, rowKeys } from '@guling/core';
import { Database, PgArchiveTenants, PgAuditRangeReader, PgAuditSink, PgCheckpointStore, PgDekLedger, PgRetentionStore, PgSessionEventSource, PgTenantLock } from '../src/index.ts';
import { sharedCrypto } from './envelope-fixtures.ts';
import { localDbConfig } from '../src/local.ts';

export const cfg = localDbConfig();
export const db = new Database(cfg);
/** Same database, as guling_archiver (owner connection switched to the role at startup). */
export const archiverDb = () => new Database({ appUrl: localDbConfig('guling_archiver').appUrl, maxConnections: 4 });

export interface Fixture {
  tenantId: string;
  code: string;
  adminId: string;
  memberId: string;
  spaceId: string;
}

export async function newTenant(prefix: string): Promise<Fixture> {
  const code = `${prefix}-${randomUUID().slice(0, 8)}`;
  const f = { code, tenantId: '', adminId: randomUUID(), memberId: randomUUID(), spaceId: randomUUID() };
  await db.withOwner(async (tx) => {
    f.tenantId = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code])).rows[0]!.id;
    await tx.query("insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, 'admin', '管理员（合成）', '{tenant_admin}'), ($3, $2, 'doc', '医生（合成）', '{}')", [f.adminId, f.tenantId, f.memberId]);
    await tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'synthetic')", [f.spaceId, f.tenantId]);
  });
  await new PgAuditSink(db).record({ type: 'tenant.created', tenantId: f.tenantId, actor: 'system', target: f.tenantId, after: { code } });
  return f;
}

export async function newSession(f: Fixture): Promise<string> {
  const instance = `arc-${randomUUID().slice(0, 12)}`;
  const id = randomUUID();
  await db.withTenant(f.tenantId, async (tx) => {
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host) values ($1, $2, 'k', 'v', 'd', 'h')", [instance, f.tenantId]);
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose) values ($1, $2, $3, $4, $5, 'clinical')", [id, f.tenantId, f.spaceId, f.memberId, instance]);
  });
  return id;
}

/** The application's own append (PgEventStore, spec 020): seq = max + 1 chosen by the writer, payload sealed, created_at by the database. */
export async function addEvent(f: Fixture, sessionId: string, text = '合成事件'): Promise<void> {
  const seq = Number((await db.withTenant(f.tenantId, (tx) => tx.query<{ n: string }>('select (coalesce(max(seq), 0) + 1)::text as n from session_events where session_id = $1', [sessionId]))).rows[0]!.n);
  const enc = await sharedCrypto().app_cc.seal1(f.tenantId, COLUMNS.eventPayload, rowKeys.event(sessionId, seq), sessionId, { text });
  await db.withTenant(f.tenantId, (tx) => tx.query("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, $3, 'message.delta', $4)", [f.tenantId, sessionId, seq, enc]));
}

/** A pre-4.3b row (plaintext payload, as on an old volume): the owner only — no service role may write plaintext any more. */
export async function addLegacyEvent(f: Fixture, sessionId: string, text = '合成事件'): Promise<void> {
  await db.withOwner((tx) =>
    tx.query("insert into session_events (tenant_id, session_id, seq, type, payload) select $1, $2, coalesce(max(seq), 0) + 1, 'message.delta', $3 from session_events where session_id = $2", [f.tenantId, sessionId, JSON.stringify({ text })]),
  );
}

export const closeSession = (f: Fixture, sessionId: string, status: 'closed' | 'interrupted' = 'closed') => db.withTenant(f.tenantId, (tx) => tx.query('update sessions set status = $2 where id = $1', [sessionId, status]));

export const owner = (sql: string, params: unknown[] = []) => db.withOwner((tx) => tx.query(sql, params));

/** Owner tampering with triggers disabled, in ONE transaction (other sessions never see them disabled). */
export const tamper = (table: string, triggers: string[], sql: string, params: unknown[] = []) =>
  db.withOwner(async (tx) => {
    for (const t of triggers) await tx.query(`alter table ${table} disable trigger ${t}`);
    await tx.query(sql, params);
    for (const t of triggers) await tx.query(`alter table ${table} enable trigger ${t}`);
  });

/** Checkpoint keys of the test run's suite (spec 021: Ed25519 under intl, SM2 under sm). */
export function keys(): { pub: string; keyring: CheckpointKeyring; signer: Ed25519CheckpointSigner | Sm2CheckpointSigner } {
  if (testSuite().checkpoint.sigAlg === 'SM2') {
    const k = Sm2PrivateKey.generate();
    const pub = k.publicKey.pem();
    const keyring = CheckpointKeyring.fromPemBundle(pub);
    return { pub, keyring, signer: Sm2CheckpointSigner.fromPem(k.pem(), keyring, []) };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyring = CheckpointKeyring.fromPemBundle(pub);
  return { pub, keyring, signer: Ed25519CheckpointSigner.fromPem(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keyring, []) };
}

/** The real service over the real adapters, as guling_archiver, limited to the given tenants. */
export function archiver(adb: Database, s3: ArchiveStore, tenantIds: string[], k = keys(), logs: Record<string, unknown>[] = []) {
  const tenants = new PgArchiveTenants(adb);
  const service = new ArchiveService({
    tenants: { list: async () => (await tenants.list()).filter((t) => tenantIds.includes(t.id)) },
    lock: new PgTenantLock(adb),
    checkpoints: new PgCheckpointStore(adb),
    audit: new PgAuditRangeReader(adb),
    events: new PgSessionEventSource(adb),
    deks: new PgDekLedger(adb),
    retention: new PgRetentionStore(adb),
    archive: s3,
    signer: k.signer,
    keys: k.keyring,
    publicKeysPem: new Map([[k.signer.kid, k.pub]]),
    config: { retentionDays: 186, maxLagDays: 3 },
    suite: testSuite(),
    log: (e) => logs.push(e),
  });
  return { service, keys: k, logs };
}
