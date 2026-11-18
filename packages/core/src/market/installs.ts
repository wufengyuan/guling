// Installs and the effective plugin set from the install table (spec 041 AC14–AC16, design 2.3). Records are range
// level (tenant / space / member) pinned to a version and its hash; narrowing records disable a package in a space or
// for one member. `InstallPluginSet` implements 9.2's `EffectivePluginSetSource`; a read error is
// `plugin-set-unavailable`, never an empty set.
import { randomUUID } from 'node:crypto';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import type { Principal } from '../authz.ts';
import { pluginSetUnavailable, type EffectivePluginSetSource, type PluginArchiveRef } from '../dsh-plugins/effective-set.ts';
import { DomainError } from '../errors.ts';
import type { Purpose } from '../personal-instances.ts';
import { effectiveInstalls, type InstallRow, type InstallScope, type VersionInfo } from './effective.ts';
import type { CatalogVersion, TenantMarketRepository } from './ports.ts';
import type { MarketSource } from './types.ts';

export interface InstallRepository {
  rows(tenantId: string): Promise<InstallRow[]>;
  get(tenantId: string, id: string): Promise<(InstallRow & { createdBy: string }) | undefined>;
  insert(tenantId: string, r: InstallRow & { createdBy: string }): Promise<void>;
  updateVersion(tenantId: string, id: string, versionId: string, sha256: string, actor: string): Promise<void>;
  remove(tenantId: string, id: string): Promise<void>;
}

export interface InstallImpact {
  executable: boolean;
  rebuildOnNextStart: boolean;
}

const forbidden = () => new DomainError('forbidden', '无权在该范围安装插件', { publicCode: 'market-forbidden' });
const notInstallable = () => new DomainError('conflict', '该版本不可安装', { publicCode: 'version-not-installable' });
const notFound = () => new DomainError('not-found', '安装记录不存在', { publicCode: 'install-not-found' });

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
  };
}

const versionInfo = (v: CatalogVersion): VersionInfo => ({ source: v.source, versionId: v.versionId, entryId: v.entryId, entryTitle: v.title, state: v.state, opened: true, blocked: v.blocked, ref: refOf(v, 'tenant') });

export class InstallService {
  private readonly repo: InstallRepository;
  private readonly market: Pick<TenantMarketRepository, 'catalog' | 'revokedShas'>;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly allowMemberInstalls: (tenantId: string, spaceId: string) => Promise<boolean>;
  private readonly tenantKernels: (tenantId: string) => Promise<string[]>;
  private readonly enterSpace: (p: Principal, spaceId: string) => Promise<void>;
  private readonly pendingRebuild: (tenantId: string, memberId: string, spaceId: string, set: readonly PluginArchiveRef[]) => Promise<boolean>;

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
  }) {
    this.repo = deps.repo;
    this.market = deps.market;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.allowMemberInstalls = deps.allowMemberInstalls;
    this.tenantKernels = deps.tenantKernels;
    this.enterSpace = deps.enterSpace;
    this.pendingRebuild = deps.pendingRebuild ?? (async () => false);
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

  async create(p: Principal, input: { scope: InstallScope; spaceId?: string; source: MarketSource; entryId: string; versionId: string }): Promise<{ installId: string; sha256: string; impact: InstallImpact }> {
    const spaceId = input.scope === 'space' ? (input.spaceId ?? null) : null;
    const memberId = input.scope === 'member' ? p.memberId : null;
    if (input.scope === 'space' && spaceId === null) throw new DomainError('invalid', '请指定空间', { publicCode: 'space-required' });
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
      const row = { id, kind: 'install' as const, scope: input.scope, spaceId, memberId, source: input.source, entryId: input.entryId, packageName: v.packageName, versionId: v.versionId, sha256: v.sha256, createdBy: p.memberId };
      await this.repo.insert(p.tenantId, row);
      await this.audited(p, 'market.install-created', row, id);
      return { installId: id, sha256: v.sha256, impact: { executable: v.executable, rebuildOnNextStart: false } };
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

  async update(p: Principal, id: string, versionId: string): Promise<{ installId: string; sha256: string; impact: InstallImpact }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const r = await this.own(p, id);
      if (r.kind !== 'install') throw notFound();
      const v = await this.installable(p.tenantId, r.source!, r.entryId!, versionId);
      const oldExecutable = await this.executableOf(p.tenantId, r.versionId);
      await this.repo.updateVersion(p.tenantId, id, v.versionId, v.sha256, p.memberId);
      await this.audited(p, 'market.install-updated', { ...r, versionId: v.versionId, sha256: v.sha256 }, id);
      return { installId: id, sha256: v.sha256, impact: { executable: v.executable, rebuildOnNextStart: oldExecutable && r.sha256 !== v.sha256 } };
    });
  }

  async remove(p: Principal, id: string): Promise<{ impact: InstallImpact }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const r = await this.own(p, id);
      if (r.kind !== 'install') throw notFound();
      const executable = await this.executableOf(p.tenantId, r.versionId);
      await this.repo.remove(p.tenantId, id);
      await this.audited(p, 'market.install-removed', r, id);
      return { impact: { executable, rebuildOnNextStart: executable } };
    });
  }

  async disable(p: Principal, input: { scope: 'space' | 'member'; spaceId?: string; packageName: string }): Promise<{ id: string; impact: InstallImpact }> {
    const spaceId = input.scope === 'space' ? (input.spaceId ?? null) : null;
    const memberId = input.scope === 'member' ? p.memberId : null;
    if (input.scope === 'space' && spaceId === null) throw new DomainError('invalid', '请指定空间', { publicCode: 'space-required' });
    if (!InstallService.mayManage(p, input.scope, spaceId, memberId)) throw forbidden();
    const id = randomUUID();
    return this.tx.inTenant(p.tenantId, async () => {
      const row = { id, kind: 'disable' as const, scope: input.scope, spaceId, memberId, source: null, entryId: null, packageName: input.packageName, versionId: null, sha256: null, createdBy: p.memberId };
      await this.repo.insert(p.tenantId, row);
      await this.audited(p, 'market.install-disabled', row, id);
      const catalog = await this.market.catalog(p.tenantId);
      const executable = catalog.some((v) => v.packageName === input.packageName && v.executable);
      return { id, impact: { executable, rebuildOnNextStart: executable } };
    });
  }

  async enable(p: Principal, id: string): Promise<void> {
    await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.own(p, id);
      if (r.kind !== 'disable') throw notFound();
      await this.repo.remove(p.tenantId, id);
      await this.audited(p, 'market.install-enabled', r, id);
    });
  }

  /** The effective result for one member in one space (AC15), read in the tenant's transaction. */
  async effective(tenantId: string, memberId: string, spaceId: string) {
    const [installs, catalog, allow] = await Promise.all([this.repo.rows(tenantId), this.market.catalog(tenantId), this.allowMemberInstalls(tenantId, spaceId)]);
    const versions = new Map(catalog.map((v) => [v.versionId, versionInfo(v)]));
    const revoked = await this.market.revokedShas(tenantId, [...new Set(installs.flatMap((i) => (i.sha256 === null ? [] : [i.sha256])))]);
    return { result: effectiveInstalls({ installs, versions, revokedShas: revoked, memberId, spaceId, allowMemberInstalls: allow }), catalog };
  }

  async myPlugins(p: Principal, spaceId: string) {
    await this.enterSpace(p, spaceId);
    let r;
    try {
      r = await this.tx.inTenant(p.tenantId, () => this.effective(p.tenantId, p.memberId, spaceId));
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
    const plugins = r.result.effective.map((e) => ({ installId: e.install.id, scope: e.install.scope, source: e.version.source, entryId: e.version.entryId, versionId: e.version.versionId, packageName: e.install.packageName, version: e.version.ref.root.version, sha256: e.version.ref.sha256, executable: e.version.ref.executableStatic, withdrawn: e.version.state === 'withdrawn' }));
    const set = r.result.effective.map((e) => ({ ...e.version.ref, origin: { ...e.version.ref.origin!, scope: e.install.scope } }));
    return {
      spaceId,
      plugins,
      // A platform install whose entry is no longer opened is absent from the tenant's projection: `not-opened` (AC2).
      overridden: r.result.overridden.map((o) => ({ ...o, reason: o.reason === 'unavailable' && o.install.source === 'platform' ? ('not-opened' as const) : o.reason })).filter((o) => o.reason !== 'unavailable').map((o) => ({ installId: o.install.id, scope: o.install.scope, packageName: o.install.packageName, reason: o.reason })),
      disabled: r.result.disabled.map((d) => ({ id: d.id, scope: d.scope, packageName: d.packageName })),
      pendingRebuild: await this.pendingRebuild(p.tenantId, p.memberId, spaceId, set).catch(() => false),
    };
  }
}

/** `EffectivePluginSetSource` over the install table (AC15). The purpose does not narrow installs. */
export class InstallPluginSet implements EffectivePluginSetSource {
  private readonly installs: InstallService;
  private readonly tx: Transactor;
  constructor(installs: InstallService, tx: Transactor = directTransactor) {
    this.installs = installs;
    this.tx = tx;
  }

  async resolve(tenantId: string, memberId: string, spaceId: string, _purpose: Purpose): Promise<PluginArchiveRef[]> {
    try {
      const r = await this.tx.inTenant(tenantId, () => this.installs.effective(tenantId, memberId, spaceId));
      return r.result.effective.map((e) => ({ ...e.version.ref, origin: { ...e.version.ref.origin!, scope: e.install.scope } })).toSorted((a, b) => a.sha256.localeCompare(b.sha256));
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
}
