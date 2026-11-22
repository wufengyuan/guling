// Data sources and tenant bindings (spec 027 AC2, NFR-SEC-001 / 003): `LAKE_SOURCES` (no passwords) and `LAKE_TENANTS`.
// Synthetic sources and the wildcard binding only with LAKE_ALLOW_SYNTHETIC=1; a non-synthetic source serves one tenant
// with row scope `none` only. Anything else refuses to start.
import { SCHEMA } from './compile.ts';

export interface LakeSource {
  name: string;
  synthetic: boolean;
  host: string;
  port: number;
  database: string;
  /** One dataset per source: `svc_<dataset>`. */
  schema: string;
  /** Required unless synthetic (TLS 1.3, host name checked). */
  tls: null | { caFile: string; servername: string };
  /** This dataset's own login roles; L3 optional (then L2 serves and L3 columns count as invisible). */
  roles: { L1: string; L2: string; L3?: string };
}

export type RowScope = 'none' | 'space-only' | 'synthetic-team';
export interface Binding {
  tenant: string;
  source: string;
  rowScope: RowScope;
}

export interface Bindings {
  sources: Map<string, LakeSource>;
  /** The binding of a tenant (exact first, then `*`), or undefined (unbound). */
  bindingFor(tenantId: string): { source: LakeSource; rowScope: RowScope } | undefined;
}

const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const ROLE = /^[a-z][a-z0-9_]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function source(raw: unknown, allowSynthetic: boolean): LakeSource {
  if (!isObj(raw)) throw new Error('LAKE_SOURCES: each source is an object');
  const name = String(raw.name);
  if (!NAME.test(name)) throw new Error('LAKE_SOURCES: bad name');
  for (const k of Object.keys(raw)) if (!['name', 'synthetic', 'host', 'port', 'database', 'schema', 'tls', 'roles'].includes(k)) throw new Error(`LAKE_SOURCES ${name}: unknown key ${k}`);
  if (typeof raw.synthetic !== 'boolean') throw new Error(`LAKE_SOURCES ${name}: synthetic must be boolean`);
  if (raw.synthetic && !allowSynthetic) throw new Error(`LAKE_SOURCES ${name}: synthetic sources need LAKE_ALLOW_SYNTHETIC=1 (local development only)`);
  if (typeof raw.host !== 'string' || !HOST.test(raw.host)) throw new Error(`LAKE_SOURCES ${name}: bad host`);
  if (!Number.isSafeInteger(raw.port) || (raw.port as number) < 1 || (raw.port as number) > 65535) throw new Error(`LAKE_SOURCES ${name}: bad port`);
  if (typeof raw.database !== 'string' || !ROLE.test(raw.database)) throw new Error(`LAKE_SOURCES ${name}: bad database`);
  if (typeof raw.schema !== 'string' || !SCHEMA.test(raw.schema)) throw new Error(`LAKE_SOURCES ${name}: bad schema`);
  let tls: LakeSource['tls'] = null;
  if (raw.tls !== null && raw.tls !== undefined) {
    if (!isObj(raw.tls) || typeof raw.tls.caFile !== 'string' || raw.tls.caFile === '' || typeof raw.tls.servername !== 'string' || !HOST.test(raw.tls.servername)) throw new Error(`LAKE_SOURCES ${name}: bad tls`);
    tls = { caFile: raw.tls.caFile, servername: raw.tls.servername };
  }
  const r = raw.roles;
  if (!isObj(r) || typeof r.L1 !== 'string' || !ROLE.test(r.L1) || typeof r.L2 !== 'string' || !ROLE.test(r.L2) || (r.L3 !== undefined && (typeof r.L3 !== 'string' || !ROLE.test(r.L3)))) throw new Error(`LAKE_SOURCES ${name}: bad roles`);
  const roles = { L1: r.L1, L2: r.L2, ...(r.L3 === undefined ? {} : { L3: r.L3 as string }) };
  if (new Set(Object.values(roles)).size !== Object.values(roles).length) throw new Error(`LAKE_SOURCES ${name}: roles must be distinct`);
  return { name, synthetic: raw.synthetic, host: raw.host, port: raw.port as number, database: raw.database, schema: raw.schema, tls, roles };
}

export function parseBindings(sourcesJson: string, tenantsJson: string, allowSynthetic: boolean): Bindings {
  const rawSources = JSON.parse(sourcesJson) as unknown;
  const rawTenants = JSON.parse(tenantsJson) as unknown;
  if (!Array.isArray(rawSources) || rawSources.length === 0 || rawSources.length > 16) throw new Error('LAKE_SOURCES must be an array of 1–16 sources');
  if (!Array.isArray(rawTenants) || rawTenants.length > 256) throw new Error('LAKE_TENANTS must be an array');
  const sources = new Map<string, LakeSource>();
  const roleOwners = new Map<string, string>();
  for (const s of rawSources.map((x) => source(x, allowSynthetic))) {
    if (sources.has(s.name)) throw new Error(`LAKE_SOURCES: duplicate ${s.name}`);
    // Each dataset has its own roles: never shared between sources.
    for (const role of Object.values(s.roles)) {
      const key = `${s.host}:${s.port}/${s.database}/${role}`;
      if (roleOwners.has(key)) throw new Error(`LAKE_SOURCES ${s.name}: role ${role} shared with ${roleOwners.get(key)}`);
      roleOwners.set(key, s.name);
    }
    sources.set(s.name, s);
  }
  const bindings = new Map<string, Binding>();
  const tenantsOf = new Map<string, number>();
  for (const raw of rawTenants as unknown[]) {
    if (!isObj(raw)) throw new Error('LAKE_TENANTS: each binding is an object');
    const tenant = String(raw.tenant);
    const s = sources.get(String(raw.source));
    if (tenant !== '*' && !UUID.test(tenant)) throw new Error('LAKE_TENANTS: tenant must be a uuid or *');
    if (s === undefined) throw new Error('LAKE_TENANTS: unknown source');
    const rowScope = (raw.rowScope ?? 'none') as RowScope;
    if (!['none', 'space-only', 'synthetic-team'].includes(rowScope)) throw new Error('LAKE_TENANTS: bad rowScope');
    if (bindings.has(tenant)) throw new Error('LAKE_TENANTS: a tenant is bound once');
    if (tenant === '*' && (!allowSynthetic || !s.synthetic)) throw new Error('LAKE_TENANTS: the wildcard binds only a synthetic source with LAKE_ALLOW_SYNTHETIC=1');
    if (rowScope !== 'none' && !s.synthetic) throw new Error(`LAKE_TENANTS: rowScope ${rowScope} only for synthetic sources (a non-synthetic source is none)`);
    if (!s.synthetic) {
      tenantsOf.set(s.name, (tenantsOf.get(s.name) ?? 0) + 1);
      if (tenantsOf.get(s.name)! > 1) throw new Error(`LAKE_TENANTS: non-synthetic source ${s.name} serves one tenant only`);
    }
    bindings.set(tenant, { tenant, source: s.name, rowScope });
  }
  return {
    sources,
    bindingFor(tenantId) {
      const b = bindings.get(tenantId) ?? bindings.get('*');
      return b === undefined ? undefined : { source: sources.get(b.source)!, rowScope: b.rowScope };
    },
  };
}
