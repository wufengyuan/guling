// Envelope-encryption fixtures for the database tests (spec 020): the real keyring and ColumnCrypto over PgDekStore, with
// an in-memory KEK per test process (the Transit `vault:v<N>:` format). Every test creates its own tenants, so the DEK
// rows of one process are only ever unwrapped by that process. Synthetic values only.
import { randomUUID } from 'node:crypto';
import { TenantKeyring, type DekPurpose } from '@guling/core';
import { MemoryDekWrapper } from '../../core/test/envelope-fakes.ts';
import { ColumnCrypto, Database, PgDekStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';

/** One KEK per series per process (all keyrings of a process unwrap each other's DEKs). */
export const testKeks: Record<DekPurpose, MemoryDekWrapper> = { columns: new MemoryDekWrapper('columns'), handles: new MemoryDekWrapper('handles') };

export function keyringFor(db: Database, purpose: DekPurpose = 'columns', canCreate = true): TenantKeyring {
  return new TenantKeyring({ purpose, store: new PgDekStore(db), wrapper: testKeks[purpose], canCreate, checkTenantStatus: true });
}

/** The server's column helper (guling_app creates columns DEKs). Mode detected from the database. */
export function columnCrypto(db: Database, purpose: DekPurpose = 'columns', canCreate = true): ColumnCrypto {
  return new ColumnCrypto(keyringFor(db, purpose, canCreate), db);
}

let shared: { app: Database; dataPlane: Database; app_cc: ColumnCrypto; dp_handles: ColumnCrypto } | undefined;
/** Lazily opened service-role connections and their helpers (closed by `closeShared`). */
export function sharedCrypto() {
  if (shared === undefined) {
    const app = new Database({ appUrl: localDbConfig('guling_app').appUrl, maxConnections: 2 });
    const dataPlane = new Database({ appUrl: localDbConfig('guling_dataplane').appUrl, maxConnections: 2 });
    shared = { app, dataPlane, app_cc: columnCrypto(app), dp_handles: columnCrypto(dataPlane, 'handles') };
  }
  return shared;
}
export async function closeShared(): Promise<void> {
  if (shared === undefined) return;
  const s = shared;
  shared = undefined;
  await Promise.all([s.app.close(), s.dataPlane.close()]);
}

export interface Seed {
  tenantId: string;
  memberId: string;
  auditorId: string;
  spaceId: string;
  instanceId: string;
}

/** A synthetic tenant with a member, an auditor, a space and a kernel instance (owner inserts; L1 metadata only). */
export async function seedTenant(owner: Database, prefix = 'env'): Promise<Seed> {
  const code = `${prefix}-${randomUUID().slice(0, 8)}`;
  const s: Seed = { tenantId: '', memberId: randomUUID(), auditorId: randomUUID(), spaceId: randomUUID(), instanceId: `env-${randomUUID().slice(0, 12)}` };
  await owner.withOwner(async (tx) => {
    s.tenantId = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code])).rows[0]!.id;
    await tx.query("insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $3, 'doc', '医生（合成）', '{}'), ($2, $3, 'aud', '审计员（合成）', '{auditor}')", [s.memberId, s.auditorId, s.tenantId]);
    await tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'synthetic')", [s.spaceId, s.tenantId]);
    await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [s.tenantId, s.spaceId, s.memberId]);
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host) values ($1, $2, 'k', 'v', 'd', 'h')", [s.instanceId, s.tenantId]);
  });
  return s;
}
