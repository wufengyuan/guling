// The console's tenant-wide install list (spec 045 AC10, design 2.1 / 2.2, `admin-console.yaml` listTenantInstalls):
// authorisation before any lookup, the caller's visibility as a query predicate independent of the cursor, strict
// keyset cursors, the install state from the same visible set as the member catalog, `canManage` as in `me/plugins`
// (member installs read-only), `latestVersionId` from the visible set and `instancesInUse` as a read-time snapshot.
// Every read error is `plugin-set-unavailable` (503); nothing partial is returned.
import { createHash } from 'node:crypto';
import { canonicalJson, directTransactor, type Transactor } from '../audit.ts';
import { ownsSpace, type Principal } from '../authz.ts';
import { pluginSetUnavailable } from '../dsh-plugins/effective-set.ts';
import { DomainError } from '../errors.ts';
import type { InstallScope } from './effective.ts';
import { compareVersions } from './installs.ts';
import type { CatalogVersion, TenantMarketRepository } from './ports.ts';
import type { MarketSource } from './types.ts';

export const ADMIN_INSTALLS_PAGE = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const SCOPES: readonly InstallScope[] = ['tenant', 'space', 'member'];

export type AdminInstallList = 'installs' | 'disables';
/** Tenant admin: everything; space owner: space-scope rows of the owned spaces and tenant-scope installs. */
export type InstallVisibility = { all: true } | { all: false; spaces: readonly string[] };
/** Sort key (scope, space id or '', root package name, id). */
export type InstallCursorKey = [InstallScope, string, string, string];

export interface AdminInstallFilter {
  list?: AdminInstallList;
  scope?: InstallScope;
  spaceId?: string;
  packageName?: string;
  cursor?: string;
}

/** One `plugin_installs` row as the repository returns it (RLS, the tenant's own rows; names only for display). */
export interface AdminInstallRecord {
  id: string;
  kind: 'install' | 'disable';
  scope: InstallScope;
  spaceId: string | null;
  spaceName: string | null;
  memberId: string | null;
  memberName: string | null;
  source: MarketSource | null;
  entryId: string | null;
  packageName: string;
  versionId: string | null;
  sha256: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: Date;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: Date | null;
  /** Tenant-source installs: the tenant entry's title, kind and the version string (platform: null). */
  tenantTitle: string | null;
  tenantKind: 'dsh' | 'data' | null;
  tenantVersion: string | null;
}

export interface AdminInstallQuery {
  list: AdminInstallList;
  visibility: InstallVisibility;
  scope?: InstallScope;
  spaceId?: string;
  packageName?: string;
  after?: InstallCursorKey;
  limit: number;
}

export interface AdminInstallsRepository {
  /** Rows ordered by the sort key, strictly after `after`, at most `limit`, never outside `visibility`. */
  listForAdmin(tenantId: string, q: AdminInstallQuery): Promise<AdminInstallRecord[]>;
  /** Running personal / authoring instances whose current generation holds each install's archive (owned: only those spaces). */
  instancesInUse(tenantId: string, installIds: readonly string[], owned: readonly string[] | null): Promise<Map<string, number>>;
}

export type TenantInstallState = 'active' | 'withdrawn' | 'revoked' | 'blocked' | 'not-opened' | 'suspended';
const ref = (id: string, name: string | null) => ({ id, displayName: name ?? '' });
const forbidden = () => new DomainError('forbidden', '无权查看安装列表', { publicCode: 'market-forbidden' });
const badCursor = () => new DomainError('invalid', '游标无效', { publicCode: 'invalid' });

/** Spaces the caller owns — `authz.ownsSpace` semantics (regular membership only; security review L3). */
export function ownedSpaces(p: Principal): string[] {
  return [...p.spaceRoles.keys()].filter((s) => ownsSpace(p, s)).toSorted();
}

/** Design 2.1 (security L3): visibility from the role, then the filter checked against it — before any repository call. */
export function installVisibility(p: Principal, f: Pick<AdminInstallFilter, 'scope' | 'spaceId'>): InstallVisibility {
  if (p.tenantRoles.includes('tenant_admin')) return { all: true };
  const owned = ownedSpaces(p);
  if (owned.length === 0) throw forbidden();
  if (f.scope === 'member') throw forbidden();
  if (f.spaceId !== undefined && !owned.includes(f.spaceId)) throw forbidden();
  return { all: false, spaces: owned };
}

/** Canonical digest of the filter a cursor belongs to (16 hex). */
export function installFilterHash(f: { list: AdminInstallList; scope?: string; spaceId?: string; packageName?: string }): string {
  return createHash('sha256').update(canonicalJson({ list: f.list, scope: f.scope ?? null, spaceId: f.spaceId ?? null, packageName: f.packageName ?? null })).digest('hex').slice(0, 16);
}

export function encodeInstallCursor(list: AdminInstallList, f: string, k: InstallCursorKey): string {
  return Buffer.from(JSON.stringify({ v: 1, list, f, k })).toString('base64url');
}

/** Strict parse (design 2.1, security L4): charset, length, re-encoding, key set, version, list, filter and key types. */
export function decodeInstallCursor(raw: string, list: AdminInstallList, f: string): InstallCursorKey {
  if (raw.length === 0 || raw.length > 640 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw badCursor();
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) throw badCursor();
  let o: unknown;
  try {
    o = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw badCursor();
  const c = o as Record<string, unknown>;
  if (Object.keys(c).toSorted().join(',') !== 'f,k,list,v' || c.v !== 1 || c.list !== list || c.f !== f) throw badCursor();
  const k = c.k;
  if (!Array.isArray(k) || k.length !== 4 || !k.every((x) => typeof x === 'string')) throw badCursor();
  const [scope, space, pkg, id] = k as string[];
  if (!SCOPES.includes(scope as InstallScope) || (space !== '' && !UUID.test(space!)) || !NPM.test(pkg!) || pkg!.length > 214 || !UUID.test(id!)) throw badCursor();
  if ((scope === 'space') !== (space !== '')) throw badCursor();
  if (list === 'disables' && scope !== 'space') throw badCursor();
  if (bytes.toString('utf8') !== JSON.stringify({ v: 1, list, f, k })) throw badCursor();
  return [scope as InstallScope, space!, pkg!, id!];
}

/** Design 2.1: the first state that holds, in the order revoked → blocked → not-opened → withdrawn → suspended → active. */
export function installState(r: Pick<AdminInstallRecord, 'source' | 'sha256'>, v: CatalogVersion | undefined, revoked: ReadonlySet<string>): TenantInstallState {
  if (v?.state === 'revoked' || (r.sha256 !== null && revoked.has(r.sha256))) return 'revoked';
  if (v?.blocked === true) return 'blocked';
  if (v === undefined) return r.source === 'platform' ? 'not-opened' : 'revoked';
  if (v.state === 'withdrawn') return 'withdrawn';
  if (v.installSuspended) return 'suspended';
  return 'active';
}

/** `canManage` as in `me/plugins` (spec 042); member installs are read-only in the console (spec 045 decision 5). */
export function consoleCanManage(p: Principal, scope: InstallScope, spaceId: string | null): boolean {
  if (scope === 'member') return false;
  if (p.tenantRoles.includes('tenant_admin')) return true;
  return scope === 'space' && spaceId !== null && (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');
}

/** Design 2.1 (security L2): the newest visible, installable version newer than the current one; null when none or not visible. */
export function latestVisible(catalog: readonly CatalogVersion[], current: CatalogVersion | undefined, revoked: ReadonlySet<string>): CatalogVersion | undefined {
  if (current === undefined || current.blocked) return undefined;
  return catalog
    .filter((v) => v.source === current.source && v.entryId === current.entryId && v.state === 'published' && !v.installSuspended && !v.blocked && !revoked.has(v.sha256) && compareVersions(v.version, current.version) > 0)
    .toSorted((a, b) => compareVersions(b.version, a.version))[0];
}

export interface TenantInstallView {
  installId: string;
  scope: InstallScope;
  spaceId: string | null;
  spaceName: string | null;
  member: { id: string; displayName: string } | null;
  source: MarketSource;
  entryId: string;
  kind: 'dsh' | 'data';
  packageName: string;
  title: string | null;
  versionId: string;
  version: string;
  sha256: string;
  state: TenantInstallState;
  installedBy: { id: string; displayName: string };
  installedAt: string;
  updatedBy: { id: string; displayName: string } | null;
  updatedAt: string | null;
  instancesInUse: number;
  canManage: boolean;
  latestVersionId: string | null;
  latestVersion: string | null;
}

export interface SpaceDisableView {
  disableId: string;
  spaceId: string;
  spaceName: string;
  packageName: string;
  disabledBy: { id: string; displayName: string };
  disabledAt: string;
  canManage: boolean;
}

export class InstallsAdmin {
  private readonly repo: AdminInstallsRepository;
  private readonly market: Pick<TenantMarketRepository, 'catalog' | 'revokedShas'>;
  private readonly tx: Transactor;

  constructor(deps: { repo: AdminInstallsRepository; market: Pick<TenantMarketRepository, 'catalog' | 'revokedShas'>; tx?: Transactor }) {
    this.repo = deps.repo;
    this.market = deps.market;
    this.tx = deps.tx ?? directTransactor;
  }

  async list(p: Principal, f: AdminInstallFilter): Promise<{ installs: TenantInstallView[]; disables: SpaceDisableView[]; nextCursor: string | null }> {
    const list = f.list ?? 'installs';
    const visibility = installVisibility(p, f);
    if (f.spaceId !== undefined && !UUID.test(f.spaceId)) throw badCursor();
    if (f.packageName !== undefined && (!NPM.test(f.packageName) || f.packageName.length > 214)) throw badCursor();
    if (f.scope !== undefined && !SCOPES.includes(f.scope)) throw badCursor();
    const fh = installFilterHash({ list, ...(f.scope === undefined ? {} : { scope: f.scope }), ...(f.spaceId === undefined ? {} : { spaceId: f.spaceId }), ...(f.packageName === undefined ? {} : { packageName: f.packageName }) });
    const after = f.cursor === undefined ? undefined : decodeInstallCursor(f.cursor, list, fh);
    const owned = visibility.all ? null : visibility.spaces;
    let rows: AdminInstallRecord[];
    let catalog: CatalogVersion[] = [];
    let revoked: Set<string> = new Set();
    let inUse = new Map<string, number>();
    try {
      rows = await this.tx.inTenant(p.tenantId, () => this.repo.listForAdmin(p.tenantId, {
        list, visibility, ...(f.scope === undefined ? {} : { scope: f.scope }), ...(f.spaceId === undefined ? {} : { spaceId: f.spaceId }),
        ...(f.packageName === undefined ? {} : { packageName: f.packageName }), ...(after === undefined ? {} : { after }), limit: ADMIN_INSTALLS_PAGE + 1,
      }));
      // Defence in depth: a row outside the caller's visibility is a repository defect, never shown.
      if (!visibility.all) for (const r of rows) if (r.scope === 'member' || (r.scope === 'space' && !visibility.spaces.includes(r.spaceId ?? ''))) throw new Error('row outside visibility');
      if (list === 'installs' && rows.length > 0) {
        const page = rows.slice(0, ADMIN_INSTALLS_PAGE);
        catalog = await this.tx.inTenant(p.tenantId, () => this.market.catalog(p.tenantId));
        const shas = [...new Set(page.flatMap((r) => (r.sha256 === null ? [] : [r.sha256])).concat(catalog.map((v) => v.sha256)))];
        revoked = await this.tx.inTenant(p.tenantId, () => this.market.revokedShas(p.tenantId, shas));
        inUse = await this.tx.inTenant(p.tenantId, () => this.repo.instancesInUse(p.tenantId, page.map((r) => r.id), owned));
      }
    } catch (error) {
      if (error instanceof DomainError && error.publicCode === 'plugin-set-unavailable') throw error;
      throw pluginSetUnavailable(error);
    }
    const more = rows.length > ADMIN_INSTALLS_PAGE;
    const page = rows.slice(0, ADMIN_INSTALLS_PAGE);
    const last = page.at(-1);
    const nextCursor = more && last !== undefined ? encodeInstallCursor(list, fh, [last.scope, last.spaceId ?? '', last.packageName, last.id]) : null;
    if (list === 'disables') {
      return {
        installs: [],
        disables: page.map((r) => ({ disableId: r.id, spaceId: r.spaceId!, spaceName: r.spaceName ?? '', packageName: r.packageName, disabledBy: ref(r.createdBy, r.createdByName), disabledAt: r.createdAt.toISOString(), canManage: consoleCanManage(p, 'space', r.spaceId) })),
        nextCursor,
      };
    }
    const byVersion = new Map(catalog.map((v) => [`${v.source}:${v.versionId}`, v]));
    const installs = page.map((r): TenantInstallView => {
      const v = r.versionId === null || r.source === null ? undefined : byVersion.get(`${r.source}:${r.versionId}`);
      const current = v !== undefined && v.sha256 === r.sha256 ? v : undefined;
      const state = installState(r, current, revoked);
      const latest = state === 'blocked' || state === 'not-opened' ? undefined : latestVisible(catalog, current, revoked);
      return {
        installId: r.id, scope: r.scope, spaceId: r.scope === 'space' ? r.spaceId : null, spaceName: r.scope === 'space' ? r.spaceName : null,
        member: r.scope === 'member' && visibility.all && r.memberId !== null ? ref(r.memberId, r.memberName) : null,
        source: r.source ?? 'tenant', entryId: r.entryId ?? '', kind: current?.kind ?? r.tenantKind ?? 'dsh', packageName: r.packageName,
        title: state === 'not-opened' ? null : (current?.title ?? r.tenantTitle), versionId: r.versionId ?? '', version: current?.version ?? r.tenantVersion ?? '', sha256: r.sha256 ?? '',
        state, installedBy: ref(r.createdBy, r.createdByName), installedAt: r.createdAt.toISOString(),
        updatedBy: r.updatedBy === null ? null : ref(r.updatedBy, r.updatedByName), updatedAt: r.updatedAt?.toISOString() ?? null,
        instancesInUse: inUse.get(r.id) ?? 0, canManage: consoleCanManage(p, r.scope, r.spaceId),
        latestVersionId: latest?.versionId ?? null, latestVersion: latest?.version ?? null,
      };
    });
    return { installs, disables: [], nextCursor };
  }
}
