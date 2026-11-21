// Installs and the effective plugin set from the install table (spec 041 AC14–AC16, design 2.3). Records are range
// level (tenant / space / member) pinned to a version and its hash; narrowing records disable a package in a space or
// for one member. `InstallPluginSet` implements 9.2's `EffectivePluginSetSource`; a read error is
// `plugin-set-unavailable`, never an empty set.
// Spec 042: member row disables (member-wide, AC6), `dryRun` previews of every write (AC7; authorisation and checks run
// first and identically, nothing is written, audited or announced), and the workbench fields of `me/plugins` (AC3, AC4).
import { randomUUID } from 'node:crypto';
import type { CompositionPolicy } from '@guling/kernel-port';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import type { Principal } from '../authz.ts';
import { pluginSetUnavailable, type EffectivePluginSetSource, type PluginArchiveRef } from '../dsh-plugins/effective-set.ts';
import { dataMountsOf, type MountDeclaration } from '../data-plugins/mounts.ts';
import { DomainError } from '../errors.ts';
import type { Purpose } from '../personal-instances.ts';
import { effectiveInstalls, pluginRowsOf, type InstallRow, type InstallScope, type RowDisable, type VersionInfo } from './effective.ts';
import { notesOf } from './market-service.ts';
import type { CatalogVersion, TenantMarketRepository } from './ports.ts';
import type { MarketSource } from './types.ts';

/** Server names a data version declares (empty for `dsh` versions or an unreadable declaration). */
export function dataServerNames(v: Pick<CatalogVersion, 'kind' | 'dataDeclaration'>): string[] {
  if (v.kind !== 'data' || v.dataDeclaration === null || typeof v.dataDeclaration !== 'object') return [];
  const servers = (v.dataDeclaration as { servers?: unknown }).servers;
  return Array.isArray(servers) ? servers.map((x) => (x !== null && typeof x === 'object' ? (x as { serverName?: unknown }).serverName : undefined)).filter((n): n is string => typeof n === 'string') : [];
}

export interface InstallRepository {
  rows(tenantId: string): Promise<InstallRow[]>;
  get(tenantId: string, id: string): Promise<(InstallRow & { createdBy: string }) | undefined>;
  insert(tenantId: string, r: InstallRow & { createdBy: string }): Promise<void>;
  updateVersion(tenantId: string, id: string, versionId: string, sha256: string, actor: string): Promise<void>;
  remove(tenantId: string, id: string): Promise<void>;
}

/** Spec 042 AC6: the member's row disables (migration 0026 `plugin_row_disables`). */
export interface RowDisableRepository {
  list(tenantId: string, memberId: string): Promise<RowDisable[]>;
  get(tenantId: string, id: string): Promise<(RowDisable & { memberId: string }) | undefined>;
  /** Under a per-member advisory lock (security review L3): the existing record, a new one, or `limit`. */
  insert(tenantId: string, r: RowDisable & { memberId: string }, limit: number): Promise<{ id: string; created: boolean } | 'limit'>;
  remove(tenantId: string, id: string): Promise<void>;
}

export interface InstallImpact {
  executable: boolean;
  rebuildOnNextStart: boolean;
}

/** Spec 042: what row checks need about a space for a member (kernel version, policy, the dialect's base rows). */
export interface RowContext {
  kernelVersion: string;
  policy: CompositionPolicy;
  baseRowIds: ReadonlySet<string>;
}

export interface WriteOptions {
  /** Spec 042 AC7: authorise, check and compute the impact; write, audit and announce nothing. */
  dryRun?: boolean;
}

const forbidden = () => new DomainError('forbidden', '无权在该范围安装插件', { publicCode: 'market-forbidden' });
const notInstallable = () => new DomainError('conflict', '该版本不可安装', { publicCode: 'version-not-installable' });
const notFound = () => new DomainError('not-found', '安装记录不存在', { publicCode: 'install-not-found' });
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$/;
export const ROW_DISABLES_PER_MEMBER = 200;

/** `market:<source>/<entry>@<version>` reference of a catalog version (spec 040 port, 9.3 origin). */
export function refOf(v: CatalogVersion, scope: InstallScope): PluginArchiveRef {
  return {
    sha256: v.sha256,
    label: `market:${v.source}/${v.entryId}@${v.version}`,
    root: { name: v.packageName, version: v.version },
    executableStatic: v.executable,
    hasSkills: v.hasSkills,
    skills: v.skills,
    packages: v.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, hasInstallScript: p.hasInstallScript })),
    referenceRows: v.referenceRows,
    kernelVersions: v.kernelVersions,
    origin: { source: v.source, entryId: v.entryId, versionId: v.versionId, scope },
    ...(v.mcpServers === undefined ? {} : { mcpServers: v.mcpServers }),
    ...(v.kind === 'data'
      ? { kind: 'data' as const, dataServers: dataServersOf(v), dataAdmittedKernels: v.dataAdmittedKernels ?? [], dataDeclaration: v.dataDeclaration }
      : {}),
  };
}

/** Spec 044: (row, server name) pairs of a data version's declaration. */
function dataServersOf(v: Pick<CatalogVersion, 'dataDeclaration'>): { row: string; serverName: string }[] {
  const servers = v.dataDeclaration !== null && typeof v.dataDeclaration === 'object' ? (v.dataDeclaration as { servers?: unknown }).servers : undefined;
  if (!Array.isArray(servers)) return [];
  return servers.flatMap((x) => (x !== null && typeof x === 'object' && typeof (x as { row?: unknown }).row === 'string' && typeof (x as { serverName?: unknown }).serverName === 'string' ? [{ row: (x as { row: string }).row, serverName: (x as { serverName: string }).serverName }] : []));
}

const versionInfo = (v: CatalogVersion): VersionInfo => ({ source: v.source, versionId: v.versionId, entryId: v.entryId, entryTitle: v.title, state: v.state, opened: true, blocked: v.blocked, ref: refOf(v, 'tenant') });

/** Numeric dotted comparison of the release part (pre-releases sort before their release); fallback: text. */
const parseVersion = (v: string) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v);
  return m === null ? undefined : { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] };
};

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === undefined || y === undefined) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i]! - y.n[i]!;
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre.localeCompare(y.pre);
}

export class InstallService {
  private readonly repo: InstallRepository;
  private readonly rowRepo: RowDisableRepository | undefined;
  private readonly market: Pick<TenantMarketRepository, 'catalog' | 'revokedShas'>;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly allowMemberInstalls: (tenantId: string, spaceId: string) => Promise<boolean>;
  private readonly tenantKernels: (tenantId: string) => Promise<string[]>;
  private readonly enterSpace: (p: Principal, spaceId: string) => Promise<void>;
  private readonly pendingRebuild: (tenantId: string, memberId: string, spaceId: string, set: readonly PluginArchiveRef[]) => Promise<boolean>;
  private readonly rowContext: ((tenantId: string, spaceId: string) => Promise<RowContext | undefined>) | undefined;
  private readonly runningArchives: (tenantId: string, memberId: string, spaceId: string) => Promise<string[][]>;
  private readonly rowLimit: number;

  constructor(deps: {
    repo: InstallRepository;
    market: Pick<TenantMarketRepository, 'catalog' | 'revokedShas'>;
    audit: AuditSink;
    tx?: Transactor;
    /** SpaceConfig.allowMemberPluginInstalls (default true). */
    allowMemberInstalls: (tenantId: string, spaceId: string) => Promise<boolean>;
    /** Kernel versions of the tenant's active spaces (a version compatible with none is not installable). */
    tenantKernels: (tenantId: string) => Promise<string[]>;
    enterSpace: (p: Principal, spaceId: string) => Promise<void>;
    pendingRebuild?: InstallService['pendingRebuild'];
    /** Spec 042: row disables (absent: row disables are refused as unavailable). */
    rowRepo?: RowDisableRepository;
    /** Spec 042: the space's kernel version and the member's composition policy; undefined when the space has no personal composition. */
    rowContext?: (tenantId: string, spaceId: string) => Promise<RowContext | undefined>;
    /** Spec 042 AC3: archive hashes of the current generation of each running personal instance of (member, space). */
    runningArchives?: InstallService['runningArchives'];
    rowLimit?: number;
  }) {
    this.repo = deps.repo;
    this.rowRepo = deps.rowRepo;
    this.market = deps.market;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.allowMemberInstalls = deps.allowMemberInstalls;
    this.tenantKernels = deps.tenantKernels;
    this.enterSpace = deps.enterSpace;
    this.pendingRebuild = deps.pendingRebuild ?? (async () => false);
    this.rowContext = deps.rowContext;
    this.runningArchives = deps.runningArchives ?? (async () => []);
    this.rowLimit = deps.rowLimit ?? ROW_DISABLES_PER_MEMBER;
  }

  private static mayManage(p: Principal, scope: InstallScope, spaceId: string | null, memberId: string | null): boolean {
    if (p.tenantRoles.includes('tenant_admin')) return scope !== 'member' || memberId === p.memberId;
    if (scope === 'tenant') return false;
    if (scope === 'space') return spaceId !== null && (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');
    return memberId === p.memberId;
  }

  /** The catalog version if installable now (visible, published, not suspended / blocked / revoked, some compatible kernel). */
  private async installable(tenantId: string, source: MarketSource, entryId: string, versionId: string): Promise<CatalogVersion> {
    const v = (await this.market.catalog(tenantId)).find((x) => x.source === source && x.entryId === entryId && x.versionId === versionId);
    if (v === undefined || v.state !== 'published' || v.installSuspended || v.blocked) throw notInstallable();
    if ((await this.market.revokedShas(tenantId, [v.sha256])).size > 0) throw notInstallable();
    const kernels = await this.tenantKernels(tenantId);
    if (!v.kernelVersions.some((k) => kernels.includes(k))) throw notInstallable();
    return v;
  }

  private audited(p: Principal, type: string, r: { scope: InstallScope; spaceId: string | null; memberId: string | null; source?: string | null; entryId?: string | null; versionId?: string | null; sha256?: string | null; packageName: string }, target: string) {
    return this.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after: { scope: r.scope, spaceId: r.spaceId, memberId: r.memberId, source: r.source ?? null, entryId: r.entryId ?? null, versionId: r.versionId ?? null, sha256: r.sha256 ?? null, packageName: r.packageName } });
  }

  /**
   * Spec 044 AC2 / AC10: data plugins only by a tenant admin, scope tenant or space; a data server name already used by
   * another data install whose scope overlaps this one (tenant overlaps everything, space overlaps its space) → 409.
   */
  private async dataInstallRules(p: Principal, v: CatalogVersion, scope: InstallScope, spaceId: string | null, ignoreInstall?: string): Promise<void> {
    if (v.kind !== 'data') return;
    if (!p.tenantRoles.includes('tenant_admin')) throw new DomainError('forbidden', '数据插件只能由租户管理员安装', { publicCode: 'data-plugin-install-forbidden' });
    if (scope === 'member') throw new DomainError('invalid', '数据插件只能安装到租户或空间', { publicCode: 'data-plugin-scope' });
    const names = dataServerNames(v);
    if (names.length === 0) return;
    const catalog = await this.market.catalog(p.tenantId);
    for (const r of await this.repo.rows(p.tenantId)) {
      if (r.kind !== 'install' || r.id === ignoreInstall || r.versionId === null) continue;
      const overlaps = scope === 'tenant' || r.scope === 'tenant' || (r.scope === 'space' && r.spaceId === spaceId);
      if (!overlaps || r.scope === 'member') continue;
      const other = catalog.find((c) => c.versionId === r.versionId);
      if (other === undefined || other.kind !== 'data' || other.packageName === v.packageName) continue;
      if (dataServerNames(other).some((n) => names.includes(n))) throw new DomainError('conflict', '数据插件的服务器名与已安装的数据插件相同', { publicCode: 'data-server-name-conflict' });
    }
  }

  async create(p: Principal, input: { scope: InstallScope; spaceId?: string; source: MarketSource; entryId: string; versionId: string }, o: WriteOptions = {}): Promise<{ installId: string; sha256: string; impact: InstallImpact }> {
    const spaceId = input.scope === 'space' ? (input.spaceId ?? null) : null;
    const memberId = input.scope === 'member' ? p.memberId : null;
    if (input.scope === 'space' && spaceId === null) throw new DomainError('invalid', '请指定空间', { publicCode: 'space-required' });
    // Spec 044 AC2: a data plugin's own rules decide first (a member or space owner gets data-plugin-install-forbidden).
    const candidate = (await this.market.catalog(p.tenantId)).find((x) => x.source === input.source && x.entryId === input.entryId && x.versionId === input.versionId);
    if (candidate?.kind === 'data') await this.dataInstallRules(p, candidate, input.scope, spaceId);
    if (!InstallService.mayManage(p, input.scope, spaceId, memberId)) throw forbidden();
    if (spaceId !== null && !p.tenantRoles.includes('tenant_admin')) await this.enterSpace(p, spaceId);
    // AC14: a space that turned member installs off refuses new member installs made from it.
    if (input.scope === 'member' && input.spaceId !== undefined) {
      await this.enterSpace(p, input.spaceId);
      if (!(await this.allowMemberInstalls(p.tenantId, input.spaceId))) throw new DomainError('forbidden', '该空间不允许成员个人安装插件', { publicCode: 'market-forbidden' });
    }
    const id = randomUUID();
    return this.tx.inTenant(p.tenantId, async () => {
      const v = await this.installable(p.tenantId, input.source, input.entryId, input.versionId);
      const impact = { executable: v.executable, rebuildOnNextStart: false };
      if (o.dryRun === true) return { installId: id, sha256: v.sha256, impact };
      const row = { id, kind: 'install' as const, scope: input.scope, spaceId, memberId, source: input.source, entryId: input.entryId, packageName: v.packageName, versionId: v.versionId, sha256: v.sha256, createdBy: p.memberId };
      await this.repo.insert(p.tenantId, row);
      await this.audited(p, 'market.install-created', row, id);
      return { installId: id, sha256: v.sha256, impact };
    });
  }

  private async own(p: Principal, id: string) {
    const r = await this.repo.get(p.tenantId, id);
    if (r === undefined || !InstallService.mayManage(p, r.scope, r.spaceId, r.memberId)) throw notFound();
    return r;
  }

  private async executableOf(tenantId: string, versionId: string | null): Promise<boolean> {
    if (versionId === null) return false;
    return (await this.market.catalog(tenantId)).find((v) => v.versionId === versionId)?.executable ?? true;
  }

  async update(p: Principal, id: string, versionId: string, o: WriteOptions = {}): Promise<{ installId: string; sha256: string; impact: InstallImpact }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const r = await this.own(p, id);
      if (r.kind !== 'install') throw notFound();
      const v = await this.installable(p.tenantId, r.source!, r.entryId!, versionId);
      await this.dataInstallRules(p, v, r.scope, r.spaceId, r.id);
      const oldExecutable = await this.executableOf(p.tenantId, r.versionId);
      const impact = { executable: v.executable, rebuildOnNextStart: oldExecutable && r.sha256 !== v.sha256 };
      if (o.dryRun === true) return { installId: id, sha256: v.sha256, impact };
      await this.repo.updateVersion(p.tenantId, id, v.versionId, v.sha256, p.memberId);
      await this.audited(p, 'market.install-updated', { ...r, versionId: v.versionId, sha256: v.sha256 }, id);
      return { installId: id, sha256: v.sha256, impact };
    });
  }

  async remove(p: Principal, id: string, o: WriteOptions = {}): Promise<{ impact: InstallImpact }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const r = await this.own(p, id);
      if (r.kind !== 'install') throw notFound();
      const executable = await this.executableOf(p.tenantId, r.versionId);
      const impact = { executable, rebuildOnNextStart: executable };
      if (o.dryRun === true) return { impact };
      await this.repo.remove(p.tenantId, id);
      await this.audited(p, 'market.install-removed', r, id);
      return { impact };
    });
  }

  async disable(p: Principal, input: { scope: 'space' | 'member'; spaceId?: string; packageName: string; rowId?: string }, o: WriteOptions = {}): Promise<{ id: string; impact: InstallImpact; created: boolean }> {
    if (input.rowId !== undefined) return this.disableRow(p, { ...input, rowId: input.rowId }, o);
    const spaceId = input.scope === 'space' ? (input.spaceId ?? null) : null;
    const memberId = input.scope === 'member' ? p.memberId : null;
    if (input.scope === 'space' && spaceId === null) throw new DomainError('invalid', '请指定空间', { publicCode: 'space-required' });
    if (!InstallService.mayManage(p, input.scope, spaceId, memberId)) throw forbidden();
    const id = randomUUID();
    return this.tx.inTenant(p.tenantId, async () => {
      const catalog = await this.market.catalog(p.tenantId);
      const executable = catalog.some((v) => v.packageName === input.packageName && v.executable);
      const impact = { executable, rebuildOnNextStart: executable };
      if (o.dryRun === true) return { id, impact, created: true };
      const row = { id, kind: 'disable' as const, scope: input.scope, spaceId, memberId, source: null, entryId: null, packageName: input.packageName, versionId: null, sha256: null, createdBy: p.memberId };
      await this.repo.insert(p.tenantId, row);
      await this.audited(p, 'market.install-disabled', row, id);
      return { id, impact, created: true };
    });
  }

  /**
   * Spec 042 AC6: a member disables one row of a plugin for themself (member-wide, across spaces). The row must belong to
   * the plugin's effective version in `spaceId` for the space's kernel version and the member's policy, and not be a base row.
   */
  private async disableRow(p: Principal, input: { scope: 'space' | 'member'; spaceId?: string; packageName: string; rowId: string }, o: WriteOptions): Promise<{ id: string; impact: InstallImpact; created: boolean }> {
    if (input.scope !== 'member') throw new DomainError('invalid', '按行停用只能用于本人', { publicCode: 'row-disable-member-only' });
    if (input.spaceId === undefined) throw new DomainError('invalid', '请指定空间', { publicCode: 'space-required' });
    if (!ROW_ID.test(input.rowId)) throw new DomainError('invalid', '插件行不存在', { publicCode: 'row-not-found' });
    await this.enterSpace(p, input.spaceId);
    const repo = this.rowRepo;
    if (repo === undefined || this.rowContext === undefined) throw pluginSetUnavailable();
    const ctx = await this.rowContext(p.tenantId, input.spaceId);
    return this.tx.inTenant(p.tenantId, async () => {
      const { result } = await this.effective(p.tenantId, p.memberId, input.spaceId!);
      const entry = result.effective.find((e) => e.install.packageName === input.packageName);
      const rows = entry === undefined || ctx === undefined ? [] : pluginRowsOf(entry.version.ref, ctx.kernelVersion, ctx.policy, ctx.baseRowIds);
      if (!rows.some((r) => r.id === input.rowId)) throw new DomainError('invalid', '插件行不存在', { publicCode: 'row-not-found' });
      const ref = entry!.version.ref;
      // Conservative preview: an executable archive's row disable rebuilds every instance holding it (ADR-0045 note).
      const impact = { executable: ref.executableStatic, rebuildOnNextStart: ref.executableStatic };
      const id = randomUUID();
      if (o.dryRun === true) {
        const existing = (await repo.list(p.tenantId, p.memberId)).find((d) => d.packageName === input.packageName && d.rowId === input.rowId);
        if (existing === undefined && (await repo.list(p.tenantId, p.memberId)).length >= this.rowLimit) throw rowLimit();
        return { id: existing?.id ?? id, impact, created: existing === undefined };
      }
      const r = await repo.insert(p.tenantId, { id, memberId: p.memberId, packageName: input.packageName, rowId: input.rowId }, this.rowLimit);
      if (r === 'limit') throw rowLimit();
      if (r.created) {
        await this.audit.record({ type: 'market.row-disabled', tenantId: p.tenantId, actor: p.memberId, target: r.id, after: { memberId: p.memberId, spaceId: input.spaceId, packageName: input.packageName, rowId: input.rowId, versionId: entry!.version.versionId, sha256: ref.sha256 } });
      }
      return { id: r.id, impact, created: r.created };
    });
  }

  async enable(p: Principal, id: string, o: WriteOptions = {}): Promise<{ impact: InstallImpact }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const r = await this.repo.get(p.tenantId, id);
      if (r !== undefined) {
        if (!InstallService.mayManage(p, r.scope, r.spaceId, r.memberId) || r.kind !== 'disable') throw notFound();
        // Re-enabling adds a package back: no rebuild.
        const impact = { executable: (await this.market.catalog(p.tenantId)).some((v) => v.packageName === r.packageName && v.executable), rebuildOnNextStart: false };
        if (o.dryRun === true) return { impact };
        await this.repo.remove(p.tenantId, id);
        await this.audited(p, 'market.install-enabled', r, id);
        return { impact };
      }
      // Spec 042: the caller's own row disable (others' are not found).
      const d = this.rowRepo === undefined ? undefined : await this.rowRepo.get(p.tenantId, id);
      if (d === undefined || d.memberId !== p.memberId) throw notFound();
      const impact = { executable: (await this.market.catalog(p.tenantId)).some((v) => v.packageName === d.packageName && v.executable), rebuildOnNextStart: false };
      if (o.dryRun === true) return { impact };
      await this.rowRepo!.remove(p.tenantId, id);
      await this.audit.record({ type: 'market.row-enabled', tenantId: p.tenantId, actor: p.memberId, target: id, after: { memberId: p.memberId, packageName: d.packageName, rowId: d.rowId } });
      return { impact };
    });
  }

  /** The effective result for one member in one space (AC15), read in the tenant's transaction. */
  async effective(tenantId: string, memberId: string, spaceId: string) {
    const [installs, catalog, allow] = await Promise.all([this.repo.rows(tenantId), this.market.catalog(tenantId), this.allowMemberInstalls(tenantId, spaceId)]);
    const versions = new Map(catalog.map((v) => [v.versionId, versionInfo(v)]));
    const revoked = await this.market.revokedShas(tenantId, [...new Set(installs.flatMap((i) => (i.sha256 === null ? [] : [i.sha256])))]);
    return { result: effectiveInstalls({ installs, versions, revokedShas: revoked, memberId, spaceId, allowMemberInstalls: allow }), catalog, installs, allow };
  }

  /** Spec 042 AC7: the install scopes the caller may use in a space. */
  private scopesIn(p: Principal, spaceId: string, allow: boolean): InstallScope[] {
    const out: InstallScope[] = [];
    if (allow) out.push('member');
    if (p.tenantRoles.includes('tenant_admin') || (p.spaceRoles.get(spaceId) ?? []).includes('space_owner')) out.push('space');
    if (p.tenantRoles.includes('tenant_admin')) out.push('tenant');
    return out;
  }

  /** Spec 044: install ids whose data plugin is unavailable now (disabled, sandbox not ready, runner unusable). */
  dataUnavailable?: (tenantId: string) => Promise<Set<string>>;

  async myPlugins(p: Principal, spaceId: string) {
    await this.enterSpace(p, spaceId);
    let r;
    let rowDisables: RowDisable[] = [];
    let ctx: RowContext | undefined;
    let running: string[][] = [];
    try {
      r = await this.tx.inTenant(p.tenantId, () => this.effective(p.tenantId, p.memberId, spaceId));
      if (this.rowRepo !== undefined) rowDisables = await this.tx.inTenant(p.tenantId, () => this.rowRepo!.list(p.tenantId, p.memberId));
      ctx = await this.rowContext?.(p.tenantId, spaceId);
      running = await this.runningArchives(p.tenantId, p.memberId, spaceId);
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
    const catalog = r.catalog;
    const byVersion = new Map(catalog.map((v) => [v.versionId, v]));
    const card = (install: InstallRow, versionId: string | null) => {
      const v = versionId === null ? undefined : byVersion.get(versionId);
      return { entryId: install.entryId ?? '', source: (install.source ?? 'tenant') as MarketSource, versionId: install.versionId ?? '', version: v?.version ?? '', title: v?.title ?? install.packageName, description: v?.description ?? '', canManage: InstallService.mayManage(p, install.scope, install.spaceId, install.memberId) };
    };
    const latestFor = (e: { entryId: string; source: MarketSource; version: string }) => {
      const newer = catalog
        .filter((v) => v.source === e.source && v.entryId === e.entryId && v.state === 'published' && !v.installSuspended && !v.blocked && (ctx === undefined || v.kernelVersions.includes(ctx.kernelVersion)) && compareVersions(v.version, e.version) > 0)
        .toSorted((a, b) => compareVersions(b.version, a.version));
      return newer[0];
    };
    const plugins = r.result.effective.map((e) => {
      const v = byVersion.get(e.version.versionId);
      const latest = latestFor({ entryId: e.version.entryId, source: e.version.source, version: e.version.ref.root.version });
      const status: 'active' | 'pending-restart' = running.every((shas) => shas.includes(e.version.ref.sha256)) ? 'active' : 'pending-restart';
      return {
        installId: e.install.id, scope: e.install.scope, source: e.version.source, entryId: e.version.entryId, versionId: e.version.versionId, packageName: e.install.packageName, version: e.version.ref.root.version, sha256: e.version.ref.sha256, executable: e.version.ref.executableStatic, withdrawn: e.version.state === 'withdrawn',
        title: e.version.entryTitle, description: v?.description ?? '', status, canManage: InstallService.mayManage(p, e.install.scope, e.install.spaceId, e.install.memberId),
        latestVersionId: latest?.versionId ?? null, latestVersion: latest?.version ?? null, contentKinds: v?.contentKinds ?? [], notes: notesOf(v?.hints ?? []),
        rows: ctx === undefined ? [] : pluginRowsOf(e.version.ref, ctx.kernelVersion, ctx.policy, ctx.baseRowIds).map((row) => ({ id: row.id, defaultEnabled: row.enabled })),
        skills: e.version.ref.skills.map((s) => s.name),
      };
    });
    const set = r.result.effective.map((e) => ({ ...e.version.ref, origin: { ...e.version.ref.origin!, scope: e.install.scope, installId: e.install.id } }));
    // Spec 042 (docs review M1): installs hidden by a member disable or a space disable keep their card.
    const disabledNames = new Map(r.result.disabled.map((d) => [d.packageName, d]));
    const effectiveNames = new Set(r.result.effective.map((e) => e.install.packageName));
    const disabledPlugins = r.installs
      .filter((i) => i.kind === 'install' && disabledNames.has(i.packageName) && !effectiveNames.has(i.packageName)
        && (i.scope === 'tenant' || (i.scope === 'space' && i.spaceId === spaceId) || (i.scope === 'member' && i.memberId === p.memberId)))
      .map((i) => {
        const d = disabledNames.get(i.packageName)!;
        return { installId: i.id, scope: i.scope, packageName: i.packageName, ...card(i, i.versionId), canManage: InstallService.mayManage(p, d.scope, d.spaceId, d.memberId), disabledBy: d.scope === 'member' ? ('member' as const) : ('space' as const), disableId: d.id };
      });
    const pluginRows = new Map(plugins.map((x) => [x.packageName, new Set(x.rows.map((row) => row.id))]));
    // Spec 044 AC10: each data plugin's servers and their mount state in the member's personal instance (read only).
    const dataState = ctx === undefined ? undefined : dataMountsOf(set.filter((x) => x.origin?.installId !== undefined).map((x) => ({
      installId: x.origin!.installId!, kind: x.kind ?? 'dsh', rootName: x.root.name, versionSource: x.origin!.source, versionId: x.origin!.versionId, archiveSha256: x.sha256,
      mcpServers: x.mcpServers ?? {}, ...(x.kind === 'data' ? { declaration: (x.dataDeclaration ?? null) as MountDeclaration | null, admittedKernels: x.dataAdmittedKernels ?? [] } : {}),
    })), ctx.kernelVersion);
    const unavailable = this.dataUnavailable === undefined ? new Set<string>() : await this.dataUnavailable(p.tenantId).catch(() => new Set(plugins.map((x) => x.installId)));
    for (const x of plugins as (typeof plugins[number] & { dataServers?: { serverName: string; mount: string }[] })[]) {
      const e = r.result.effective.find((y) => y.install.id === x.installId);
      if (e?.version.ref.kind !== 'data') continue;
      const conflict = dataState?.conflicts.find((c) => c.installId === x.installId);
      x.dataServers = (e.version.ref.dataServers ?? []).slice(0, 4).map((srv) => ({
        serverName: srv.serverName,
        mount: dataState === undefined || conflict?.reason === 'kernel-unsupported' ? 'kernel-unsupported' : conflict !== undefined ? 'name-conflict' : unavailable.has(x.installId) ? 'unavailable' : x.status === 'pending-restart' ? 'restart-required' : 'mounted',
      }));
    }
    return {
      spaceId,
      plugins,
      // A platform install whose entry is no longer opened is absent from the tenant's projection: `not-opened` (AC2).
      overridden: r.result.overridden
        .map((o) => ({ ...o, reason: o.reason === 'unavailable' && o.install.source === 'platform' ? ('not-opened' as const) : o.reason }))
        .filter((o) => o.reason !== 'unavailable')
        .map((o) => ({ installId: o.install.id, scope: o.install.scope, packageName: o.install.packageName, reason: o.reason, ...card(o.install, o.install.versionId) })),
      disabled: r.result.disabled.map((d) => ({ id: d.id, scope: d.scope, packageName: d.packageName, canManage: InstallService.mayManage(p, d.scope, d.spaceId, d.memberId) })),
      disabledPlugins,
      disabledRows: rowDisables.map((d) => ({ id: d.id, packageName: d.packageName, rowId: d.rowId, active: pluginRows.get(d.packageName)?.has(d.rowId) === true })),
      installScopes: this.scopesIn(p, spaceId, r.allow),
      pendingRebuild: await this.pendingRebuild(p.tenantId, p.memberId, spaceId, set).catch(() => false),
    };
  }

  /** Spec 042 AC4: per-entry install state of the catalog for a member in a space. */
  async installStates(p: Principal, spaceId: string, entries: readonly { source: MarketSource; entryId: string; packageName: string }[]): Promise<Map<string, 'install' | 'installed' | 'update' | 'incompatible'>> {
    await this.enterSpace(p, spaceId);
    let r;
    let ctx: RowContext | undefined;
    try {
      r = await this.tx.inTenant(p.tenantId, () => this.effective(p.tenantId, p.memberId, spaceId));
      ctx = await this.rowContext?.(p.tenantId, spaceId);
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
    const disabled = new Set(r.result.disabled.map((d) => d.packageName));
    const mine = (i: InstallRow) => i.kind === 'install' && (i.scope === 'tenant' || (i.scope === 'space' && i.spaceId === spaceId) || (i.scope === 'member' && i.memberId === p.memberId));
    const out = new Map<string, 'install' | 'installed' | 'update' | 'incompatible'>();
    for (const e of entries) {
      const installable = r.catalog.filter((v) => v.source === e.source && v.entryId === e.entryId && v.state === 'published' && !v.installSuspended && !v.blocked && ctx !== undefined && v.kernelVersions.includes(ctx.kernelVersion));
      const eff = r.result.effective.find((x) => x.install.packageName === e.packageName);
      const key = `${e.source}:${e.entryId}`;
      if (installable.length === 0) out.set(key, 'incompatible');
      else if (eff !== undefined) out.set(key, installable.some((v) => compareVersions(v.version, eff.version.ref.root.version) > 0) ? 'update' : 'installed');
      else if (disabled.has(e.packageName) && r.installs.some((i) => mine(i) && i.packageName === e.packageName)) out.set(key, 'installed');
      else out.set(key, 'install');
    }
    return out;
  }
}

const rowLimit = () => new DomainError('conflict', '按行停用的数量已达上限', { publicCode: 'row-disable-limit' });

/** `EffectivePluginSetSource` over the install table (AC15). The purpose does not narrow installs. */
export class InstallPluginSet implements EffectivePluginSetSource {
  private readonly installs: InstallService;
  private readonly rows: RowDisableRepository;
  private readonly tx: Transactor;
  constructor(installs: InstallService, rows: RowDisableRepository, tx: Transactor = directTransactor) {
    this.installs = installs;
    this.rows = rows;
    this.tx = tx;
  }

  async resolve(tenantId: string, memberId: string, spaceId: string, _purpose: Purpose): Promise<PluginArchiveRef[]> {
    try {
      const r = await this.tx.inTenant(tenantId, () => this.installs.effective(tenantId, memberId, spaceId));
      return r.result.effective.map((e) => ({ ...e.version.ref, origin: { ...e.version.ref.origin!, scope: e.install.scope, installId: e.install.id } })).toSorted((a, b) => a.sha256.localeCompare(b.sha256));
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
  }

  /** Spec 042 (security review M6): unreadable → `plugin-set-unavailable`, never an empty list. */
  async rowDisables(tenantId: string, memberId: string): Promise<RowDisable[]> {
    try {
      return await this.tx.inTenant(tenantId, () => this.rows.list(tenantId, memberId));
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
  }
}

/** Development form (spec 040 AC20): installs ∪ fixtures, de-duplicated by hash; a fixture yields to an install of the same root package. */
export class UnionPluginSet implements EffectivePluginSetSource {
  private readonly primary: EffectivePluginSetSource;
  private readonly fixtures: EffectivePluginSetSource;
  private readonly log: (e: Record<string, unknown>) => void;
  constructor(primary: EffectivePluginSetSource, fixtures: EffectivePluginSetSource, log: (e: Record<string, unknown>) => void = () => undefined) {
    this.primary = primary;
    this.fixtures = fixtures;
    this.log = log;
  }

  async resolve(tenantId: string, memberId: string, spaceId: string, purpose: Purpose): Promise<PluginArchiveRef[]> {
    const [a, b] = await Promise.all([this.primary.resolve(tenantId, memberId, spaceId, purpose), this.fixtures.resolve(tenantId, memberId, spaceId, purpose)]);
    const out = new Map(a.map((r) => [r.sha256, r]));
    const names = new Set(a.map((r) => r.root.name));
    for (const r of b) {
      if (out.has(r.sha256)) continue;
      if (names.has(r.root.name)) {
        this.log({ level: 'warn', event: 'plugin.fixture-shadowed', tenantId, fixture: r.label });
        continue;
      }
      out.set(r.sha256, r);
    }
    return [...out.values()].toSorted((x, y) => x.sha256.localeCompare(y.sha256));
  }

  /** Row disables are the install table's (fixtures have none). */
  rowDisables(tenantId: string, memberId: string): Promise<RowDisable[]> {
    return this.primary.rowDisables(tenantId, memberId);
  }
}
