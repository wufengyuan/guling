// Spec 056 package A: the console's governance overview (docs/04-api/openapi/console-governance.yaml). Read-only: the
// access policy as registered, a space's plugin permission matrix composed from the existing services, approval metadata
// (never titles, questions or answers), and the runtime view (kernel versions, their capabilities, per-space versions and
// the configuration Guling derives for a space). Authorisation always runs before any lookup. Nothing here reads
// DSH_HOME or any file the kernel writes: the profile summary comes from Guling's own configuration only.
import type { KernelCapabilities } from '@guling/kernel-port';
import { ACCESS_POLICY, POLICY_PURPOSES, type AccessPolicy } from './access-policy.ts';
import { holdsTenantAdminRole, ownsSpace, type Principal } from './authz.ts';
import { breakGlassCapOf, localToolsOf, memberInstallsOf, spaceConfigOf } from './console.ts';
import { DomainError } from './errors.ts';

export type GovernanceLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type GovernancePurpose = 'clinical' | 'qc_audit' | 'research';
export type RoleSet = string[] | null;

export const APPROVAL_STATUSES = ['pending', 'answered', 'approved', 'rejected', 'expired', 'cancelled'] as const;
export type ApprovalOverviewStatus = (typeof APPROVAL_STATUSES)[number];
/** Newest approval rows returned (counts are always complete). */
export const APPROVALS_OVERVIEW_CAP = 200;
/** Plugin matrix rows; more is 503 (never truncated). */
export const PLUGIN_MATRIX_CAP = 500;
/** Install pages followed per scope before the matrix gives up (100 per page). */
const INSTALL_PAGES = 5;

export interface GovernanceSpace {
  id: string;
  name: string;
  status: 'active' | 'disabled';
  /** Pinned kernel version; undefined = the support matrix production version. */
  kernelVersion?: string;
}

/** Approval metadata only: the store never selects title, question, options or answer. */
export interface ApprovalMetaRow {
  id: string;
  kind: 'question' | 'write';
  status: ApprovalOverviewStatus;
  spaceId: string;
  spaceName: string;
  memberId: string;
  memberName: string;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  overdue: boolean;
}

export interface ApprovalOverviewStore {
  /**
   * `spaceIds` null = every space of the tenant. Returns up to `limit` newest rows (status filter applied), the complete
   * per-status counts and the overdue count over the same spaces (status filter not applied).
   */
  overview(tenantId: string, f: { spaceIds: readonly string[] | null; status?: ApprovalOverviewStatus; limit: number }): Promise<{ rows: ApprovalMetaRow[]; counts: Record<ApprovalOverviewStatus, number>; overdue: number }>;
}

/** The pieces of the market install list the matrix uses (InstallsAdmin.list). */
export interface MatrixInstall {
  installId: string;
  scope: 'tenant' | 'space' | 'member';
  kind: 'dsh' | 'data';
  packageName: string;
  title: string | null;
  version: string;
  state: string;
}
export interface MatrixDisable {
  disableId: string;
  spaceId: string;
  packageName: string;
}
export interface MatrixDataPlugin {
  installId: string;
  title: string | null;
  version: string;
  scope: 'tenant' | 'space';
  sandbox: string;
  /** Spec 056 P1: each tool's role rule (`toolRoles`, null = none) and its effective roles in this space. */
  tools: { server: string; tool: string; level: GovernanceLevel; purposes: GovernancePurpose[]; toolRoles: RoleSet; effectiveRoles: RoleSet }[];
  disabled: boolean;
  disableId: string | null;
  ceilingRoles: RoleSet;
  roles: RoleSet;
  effectiveRoles: RoleSet;
  /** The root package name (from the matching market install), when known. */
  packageName?: string;
}
export interface MatrixConnector {
  id: string;
  name: string;
  title: string;
  status: string;
  currentVersion: { version: number } | null;
}

export interface GovernanceDeps {
  spaces(tenantId: string): Promise<GovernanceSpace[]>;
  spaceConfig(tenantId: string, spaceId: string): Promise<Record<string, unknown> | undefined>;
  approvals: ApprovalOverviewStore;
  kernels(): { production: string; versions: string[] };
  capabilities(version: string): KernelCapabilities | undefined;
  /** Live instances of the tenant (shared and personal); `spaceId` only for personal / authoring instances. */
  instances(tenantId: string): Promise<{ kernelVersion: string; status: string; personal: boolean; spaceId: string | null }[]>;
  /** `SessionConfig.profileFor` of the space: model ids and the default model only. */
  profile(tenantId: string, spaceId: string): Promise<{ models: string[]; defaultModel: string }>;
  instruction(tenantId: string, scope: 'tenant' | 'space', scopeId: string): Promise<string | undefined>;
  /** The personal composition's base row ids of the space's kernel; undefined = no personal composition. */
  baseRows?(tenantId: string, spaceId: string): Promise<string[] | undefined>;
  /** Market installs (absent: the market is not enabled in this deployment). */
  installs?(p: Principal, f: { list: 'installs' | 'disables'; scope?: 'tenant'; spaceId?: string; cursor?: string }): Promise<{ installs: MatrixInstall[]; disables: MatrixDisable[]; nextCursor: string | null }>;
  /** Data plugins covering the space (absent: data plugins are not enabled). */
  dataPlugins?(p: Principal, spaceId: string): Promise<MatrixDataPlugin[]>;
  /** Spec 056 P1: role names defined in the tenant (choices of a data tool's role rule; absent: none offered). */
  roleNames?(tenantId: string): Promise<string[]>;
  /** Connector plugins of the space (absent: none). */
  connectors?(p: Principal, spaceId: string): Promise<MatrixConnector[]>;
}

export interface AccessPolicyView {
  version: number;
  kernelMaxLevel: GovernanceLevel;
  executorMaxLevel: GovernanceLevel;
  l3FreeTextToEgressParent: boolean;
  purposes: { purpose: GovernancePurpose; maxLevel: GovernanceLevel; domainMaxLevel: GovernanceLevel; write: 'needs_approval' | 'deny'; handleArgs: 'allow' | 'deny'; breakGlass: boolean; reveal: 'identifiers' | 'none' }[];
  spaces: { spaceId: string; spaceName: string; status: 'active' | 'disabled'; defaultPurpose: GovernancePurpose; maxLevel: GovernanceLevel; breakGlassMaxMinutes: number; grantRequestsAllowed: boolean }[];
}

export interface PluginPermissionRow {
  kind: 'market' | 'data' | 'connector';
  id: string;
  name: string;
  title: string | null;
  version: string | null;
  scope: 'tenant' | 'space';
  state: string;
  effective: boolean;
  disabled: boolean;
  disableId: string | null;
  ceilingRoles: RoleSet;
  roles: RoleSet;
  effectiveRoles: RoleSet;
  tools: MatrixDataPlugin['tools'];
}

export interface PluginPermissionsView {
  spaceId: string;
  spaceName: string;
  localTools: boolean;
  allowMemberPluginInstalls: boolean;
  sources: { market: 'ok' | 'unavailable'; data: 'ok' | 'unavailable'; connector: 'ok' | 'unavailable' };
  rows: PluginPermissionRow[];
  /** Spec 056 P1: the tenant's role names (the choices of a data tool's role rule) — tenant admins only, others []. */
  roleNames: string[];
}

export interface ApprovalsOverviewView {
  counts: Record<ApprovalOverviewStatus, number>;
  overdue: number;
  items: { id: string; kind: 'question' | 'write'; status: ApprovalOverviewStatus; spaceId: string; spaceName: string; member: { id: string; displayName: string }; createdAt: string; expiresAt: string; decidedAt: string | null; overdue: boolean }[];
  truncated: boolean;
}

export interface RuntimeOverviewView {
  production: string;
  versions: { version: string; production: boolean; capabilities: { name: string; value: boolean | string | number | null }[] }[];
  spaces: { spaceId: string; spaceName: string; status: 'active' | 'disabled'; kernelVersion: string; pinned: boolean; personalInstances: number }[];
  instances: { kernelVersion: string; shared: number; personal: number }[];
}

export interface KernelProfileSummary {
  spaceId: string;
  spaceName: string;
  kernelVersion: string;
  capabilities: string[];
  baseRows: string[] | null;
  plugins: string[];
  models: string[];
  defaultModel: string;
  localTools: boolean;
  instructions: { layer: 'tenant' | 'space'; present: boolean; chars: number }[];
}

const forbidden = () => new DomainError('forbidden', '您没有查看该信息的权限');
const spaceNotFound = () => new DomainError('not-found', '空间不存在', { publicCode: 'space-not-found' });
const unavailable = (cause: unknown) => new DomainError('unavailable', '治理信息暂时读取失败，请稍后再试', { publicCode: 'governance-unavailable', cause });
const isAuditor = (p: Principal) => p.tenantRoles.includes('auditor');
const ownedSpaceIds = (p: Principal) => [...p.spaceRoles.keys()].filter((id) => ownsSpace(p, id));
const LIVE = new Set(['starting', 'ready']);
/** Market install states under which an existing install still takes effect (spec 041 AC15). */
const MARKET_EFFECTIVE = new Set(['active', 'withdrawn', 'suspended']);
/** An AGENTS.md layer: whether it has content and its length in characters (never the text). */
const layer = (layerName: 'tenant' | 'space', text: string | undefined) => ({ layer: layerName, present: (text ?? '').trim() !== '', chars: [...(text ?? '')].length });
/** A capability counts as "enabled" when it is true or names a mode other than `none`. */
const enabled = (v: unknown) => v === true || (typeof v === 'string' && v !== 'none') || (typeof v === 'number' && v > 0);

export class ConsoleGovernanceService {
  private readonly d: GovernanceDeps;
  private readonly policy: AccessPolicy;
  constructor(deps: GovernanceDeps, policy: AccessPolicy = ACCESS_POLICY) {
    this.d = deps;
    this.policy = policy;
  }

  /** Tenant admins, auditors and space owners (owners see their own spaces' purposes only). */
  async accessPolicy(p: Principal): Promise<AccessPolicyView> {
    const admin = holdsTenantAdminRole(p);
    const owned = ownedSpaceIds(p);
    if (!admin && !isAuditor(p) && owned.length === 0) throw forbidden();
    const all = admin || isAuditor(p);
    const view = await this.read(async () => {
      const spaces = (await this.d.spaces(p.tenantId)).filter((s) => all || owned.includes(s.id));
      return Promise.all(spaces.map(async (s) => {
        const raw = (await this.d.spaceConfig(p.tenantId, s.id)) ?? {};
        const cfg = spaceConfigOf(raw);
        return {
          spaceId: s.id, spaceName: s.name, status: s.status, defaultPurpose: cfg.defaultPurpose, maxLevel: this.policy.purposes[cfg.defaultPurpose].maxLevel,
          breakGlassMaxMinutes: breakGlassCapOf(raw), grantRequestsAllowed: cfg.grantRequestsAllowed,
        };
      }));
    });
    return {
      version: this.policy.version, kernelMaxLevel: this.policy.kernelMaxLevel, executorMaxLevel: this.policy.executorMaxLevel, l3FreeTextToEgressParent: this.policy.l3FreeTextToEgressParent,
      purposes: POLICY_PURPOSES.map((purpose) => ({ purpose, ...this.policy.purposes[purpose] })),
      spaces: view,
    };
  }

  /** The space's owner or a tenant admin; authorisation before the space lookup. */
  async pluginPermissions(p: Principal, spaceId: string): Promise<PluginPermissionsView> {
    const space = await this.spaceFor(p, spaceId);
    return this.read(async () => {
      const raw = (await this.d.spaceConfig(p.tenantId, spaceId)) ?? {};
      const market = this.d.installs === undefined ? undefined : await this.marketRows(p, spaceId);
      const data = this.d.dataPlugins === undefined ? undefined : await this.d.dataPlugins(p, spaceId);
      const connectors = this.d.connectors === undefined ? undefined : await this.d.connectors(p, spaceId);
      // Only tenant admins edit tool rules; space owners do not get the tenant's other role names.
      const roleNames = this.d.roleNames === undefined || !holdsTenantAdminRole(p) ? [] : await this.d.roleNames(p.tenantId);
      const rows: PluginPermissionRow[] = [];
      const dataIds = new Set((data ?? []).map((x) => x.installId));
      for (const i of market?.installs ?? []) {
        if (i.scope === 'member' || i.kind === 'data' || dataIds.has(i.installId)) continue;
        const d = market!.disables.find((x) => x.packageName === i.packageName);
        rows.push({
          kind: 'market', id: i.installId, name: i.packageName, title: i.title, version: i.version === '' ? null : i.version, scope: i.scope, state: i.state,
          effective: d === undefined && MARKET_EFFECTIVE.has(i.state), disabled: d !== undefined, disableId: d?.disableId ?? null, ceilingRoles: null, roles: null, effectiveRoles: null, tools: [],
        });
      }
      const packageOf = new Map((market?.installs ?? []).map((i) => [i.installId, i.packageName]));
      for (const x of data ?? []) {
        rows.push({
          kind: 'data', id: x.installId, name: x.packageName ?? packageOf.get(x.installId) ?? x.title ?? x.installId, title: x.title, version: x.version === '' ? null : x.version, scope: x.scope, state: x.sandbox,
          effective: !x.disabled && x.sandbox === 'ready' && (x.effectiveRoles === null || x.effectiveRoles.length > 0), disabled: x.disabled, disableId: x.disableId,
          ceilingRoles: x.ceilingRoles, roles: x.roles, effectiveRoles: x.effectiveRoles, tools: x.tools,
        });
      }
      for (const c of connectors ?? []) {
        rows.push({
          kind: 'connector', id: c.id, name: c.name, title: c.title, version: c.currentVersion === null ? null : String(c.currentVersion.version), scope: 'space', state: c.status,
          effective: c.status === 'active' && c.currentVersion !== null, disabled: false, disableId: null, ceilingRoles: null, roles: null, effectiveRoles: null, tools: [],
        });
      }
      if (rows.length > PLUGIN_MATRIX_CAP) throw new Error('plugin matrix too large');
      return {
        spaceId, spaceName: space.name, localTools: localToolsOf(raw), allowMemberPluginInstalls: memberInstallsOf(raw),
        sources: { market: market === undefined ? 'unavailable' : 'ok', data: data === undefined ? 'unavailable' : 'ok', connector: connectors === undefined ? 'unavailable' : 'ok' },
        rows,
        roleNames: [...roleNames].toSorted(),
      };
    });
  }

  /** Tenant admins: every space; space owners: their spaces. Metadata only. */
  async approvals(p: Principal, f: { status?: ApprovalOverviewStatus; spaceId?: string } = {}): Promise<ApprovalsOverviewView> {
    const admin = holdsTenantAdminRole(p);
    const owned = ownedSpaceIds(p);
    if (!admin && owned.length === 0) throw forbidden();
    if (f.spaceId !== undefined && !admin && !owned.includes(f.spaceId)) throw forbidden();
    if (f.status !== undefined && !(APPROVAL_STATUSES as readonly string[]).includes(f.status)) throw new DomainError('invalid', '状态无效');
    const spaceIds = f.spaceId !== undefined ? [f.spaceId] : admin ? null : owned;
    const r = await this.read(() => this.d.approvals.overview(p.tenantId, { spaceIds, ...(f.status === undefined ? {} : { status: f.status }), limit: APPROVALS_OVERVIEW_CAP + 1 }));
    // Defence in depth: a row outside the caller's spaces is a repository defect, never shown.
    if (spaceIds !== null && r.rows.some((x) => !spaceIds.includes(x.spaceId))) throw unavailable(new Error('approval row outside the caller spaces'));
    const page = r.rows.slice(0, APPROVALS_OVERVIEW_CAP);
    return {
      counts: { ...r.counts }, overdue: r.overdue, truncated: r.rows.length > APPROVALS_OVERVIEW_CAP,
      items: page.map((x) => ({
        id: x.id, kind: x.kind, status: x.status, spaceId: x.spaceId, spaceName: x.spaceName, member: { id: x.memberId, displayName: x.memberName },
        createdAt: x.createdAt.toISOString(), expiresAt: x.expiresAt.toISOString(), decidedAt: x.decidedAt?.toISOString() ?? null, overdue: x.overdue,
      })),
    };
  }

  /** Tenant admins and space owners (owners get their spaces' rows only). */
  async runtime(p: Principal): Promise<RuntimeOverviewView> {
    const admin = holdsTenantAdminRole(p);
    const owned = ownedSpaceIds(p);
    if (!admin && owned.length === 0) throw forbidden();
    return this.read(async () => {
      const k = this.d.kernels();
      const [spaces, instances] = await Promise.all([this.d.spaces(p.tenantId), this.d.instances(p.tenantId)]);
      const live = instances.filter((i) => LIVE.has(i.status));
      const byVersion = new Map<string, { shared: number; personal: number }>();
      for (const i of live) {
        const e = byVersion.get(i.kernelVersion) ?? { shared: 0, personal: 0 };
        if (i.personal) e.personal++;
        else e.shared++;
        byVersion.set(i.kernelVersion, e);
      }
      return {
        production: k.production,
        versions: k.versions.map((version) => ({ version, production: version === k.production, capabilities: capabilityList(this.d.capabilities(version)) })),
        spaces: spaces.filter((s) => admin || owned.includes(s.id)).map((s) => ({
          spaceId: s.id, spaceName: s.name, status: s.status, kernelVersion: s.kernelVersion ?? k.production, pinned: s.kernelVersion !== undefined,
          personalInstances: live.filter((i) => i.personal && i.spaceId === s.id).length,
        })),
        // Owners see per-version counts of their spaces' personal instances only (shared instances are tenant-wide).
        instances: admin ? [...byVersion].toSorted(([a], [b]) => a.localeCompare(b)).map(([kernelVersion, n]) => ({ kernelVersion, ...n })) : [],
      };
    });
  }

  /** The configuration Guling derives for the space — names and counts only, never texts, credentials or paths. */
  async kernelProfile(p: Principal, spaceId: string): Promise<KernelProfileSummary> {
    const space = await this.spaceFor(p, spaceId);
    return this.read(async () => {
      const k = this.d.kernels();
      const kernelVersion = space.kernelVersion ?? k.production;
      const raw = (await this.d.spaceConfig(p.tenantId, spaceId)) ?? {};
      const [profile, tenantText, spaceText, baseRows, plugins] = await Promise.all([
        this.d.profile(p.tenantId, spaceId),
        this.d.instruction(p.tenantId, 'tenant', p.tenantId),
        this.d.instruction(p.tenantId, 'space', spaceId),
        this.d.baseRows === undefined ? Promise.resolve(undefined) : this.d.baseRows(p.tenantId, spaceId),
        this.d.installs === undefined ? Promise.resolve(undefined) : this.marketRows(p, spaceId),
      ]);
      const caps = this.d.capabilities(kernelVersion);
      const disabled = new Set((plugins?.disables ?? []).map((d) => d.packageName));
      return {
        spaceId, spaceName: space.name, kernelVersion,
        capabilities: caps === undefined ? [] : Object.entries(caps).filter(([, v]) => enabled(v)).map(([n]) => n).toSorted(),
        baseRows: baseRows === undefined ? null : [...baseRows].toSorted(),
        plugins: [...new Set((plugins?.installs ?? []).filter((i) => i.scope !== 'member' && MARKET_EFFECTIVE.has(i.state) && !disabled.has(i.packageName)).map((i) => i.packageName))].toSorted(),
        models: [...profile.models], defaultModel: profile.defaultModel, localTools: localToolsOf(raw),
        instructions: [layer('tenant', tenantText), layer('space', spaceText)],
      };
    });
  }

  /** Owner or tenant admin of `spaceId` (before any lookup); then the space (404 for admins only). */
  private async spaceFor(p: Principal, spaceId: string): Promise<GovernanceSpace> {
    if (!holdsTenantAdminRole(p) && !ownsSpace(p, spaceId)) throw forbidden();
    const spaces = await this.read(() => this.d.spaces(p.tenantId));
    const s = spaces.find((x) => x.id === spaceId);
    if (s === undefined) throw spaceNotFound();
    return s;
  }

  /** Tenant-scope and space-scope installs and the space's disables (following cursors; too many is a failure). */
  private async marketRows(p: Principal, spaceId: string): Promise<{ installs: MatrixInstall[]; disables: MatrixDisable[] }> {
    const all = async <T>(f: { list: 'installs' | 'disables'; scope?: 'tenant'; spaceId?: string }, pick: (r: { installs: MatrixInstall[]; disables: MatrixDisable[] }) => T[]) => {
      const out: T[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < INSTALL_PAGES; i++) {
        const r = await this.d.installs!(p, { ...f, ...(cursor === undefined ? {} : { cursor }) });
        out.push(...pick(r));
        if (r.nextCursor === null) return out;
        cursor = r.nextCursor;
      }
      throw new Error('too many installs');
    };
    const [space, tenant, disables] = await Promise.all([
      all({ list: 'installs', spaceId }, (r) => r.installs),
      all({ list: 'installs', scope: 'tenant' }, (r) => r.installs),
      all({ list: 'disables', spaceId }, (r) => r.disables),
    ]);
    return { installs: [...tenant, ...space.filter((i) => i.scope === 'space')], disables: disables.filter((d) => d.spaceId === spaceId) };
  }

  /** Any failure of a source is a 503 (never a partial view); domain refusals raised before reading pass through. */
  private async read<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof DomainError && error.publicCode === 'governance-unavailable') throw error;
      throw unavailable(error);
    }
  }
}

/** Declared capabilities sorted by name (values that are not scalars are null); never branches on a version number. */
export function capabilityList(caps: KernelCapabilities | undefined): { name: string; value: boolean | string | number | null }[] {
  if (caps === undefined) return [];
  const names = Object.keys(caps).toSorted();
  return names.map((name) => {
    const v = (caps as Record<string, unknown>)[name];
    return { name, value: typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' ? v : null };
  });
}
