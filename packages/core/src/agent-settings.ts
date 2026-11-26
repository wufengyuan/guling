// Spec 055 (原型期): 设置 › 内置插件 and Agent 预设. A member's view of the kernel's built-in rows under their personal
// composition policy in a space (titles from the kernel's own package data, via the adapter's catalogue), the rows they
// switched off, and their default preset for new sessions. Switching off is limited to the rows the adapter lists as
// member-toggleable; a row the platform keeps disabled can never be switched on here (fail closed). The effect reaches the
// kernel only through `memberDisabledRows` of the personal composition (see `builtinDisabledRows`).
import type { AgentModeInfo, BuiltinCatalog, CompositionPolicy, KernelAdapter, KernelRow } from '@guling/kernel-port';
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import type { Principal } from './authz.ts';
import { compositionPolicyFor } from './dsh-plugins/preparation.ts';
import { DomainError } from './errors.ts';

/** `standard` / `minimal` (kernel modes applied through the composition) or `preset:<name>` (a published space preset). */
export const DEFAULT_PRESET = /^(standard|minimal|preset:[a-z0-9][a-z0-9_-]{0,47})$/;
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;

export interface AgentSettingsRecord {
  defaultPreset: string | null;
  disabledRows: string[];
}

export interface AgentSettingsStore {
  get(tenantId: string, memberId: string, spaceId: string): Promise<AgentSettingsRecord | undefined>;
  setRows(tenantId: string, memberId: string, spaceId: string, rows: readonly string[]): Promise<void>;
  setDefaultPreset(tenantId: string, memberId: string, spaceId: string, preset: string | null): Promise<void>;
}

export type BuiltinRowState = 'enabled' | 'conditional' | 'platform-disabled' | 'member-disabled' | 'preset-disabled';
/** Why a row cannot be switched: the platform keeps it off, the space turned local tools off, or it is not member-toggleable. */
export type BuiltinLockReason = 'platform' | 'local-tools-off' | 'fixed';

export interface BuiltinRowView {
  id: string;
  title: string;
  description?: string;
  session: boolean;
  state: BuiltinRowState;
  toggleable: boolean;
  lockedReason?: BuiltinLockReason;
}

export interface AgentModeView {
  id: string;
  title: string;
  description: string;
  kind: AgentModeInfo['kind'];
  disabledRows: string[];
  unsupportedReason?: string;
}

export interface AgentSettingsView {
  /** The member's personal composition policy in the space; null when the space's kernel has no personal composition. */
  policy: CompositionPolicy | null;
  defaultPreset: string;
  modes: AgentModeView[];
  rows: BuiltinRowView[];
}

export interface AgentSettingsDeps {
  store: AgentSettingsStore;
  audit: AuditSink;
  tx?: Transactor;
  tenancy: { assertCanEnterSpace(p: Principal, spaceId: string): Promise<unknown> };
  /** The adapter of the space's kernel version for personal instances (undefined: not configured). */
  adapterFor(tenantId: string, spaceId: string): Promise<KernelAdapter | undefined>;
  /** The space's "本地工具" switch (spec 040 AC2). */
  localTools(tenantId: string, spaceId: string): Promise<boolean>;
  /** The space's published presets the caller may select (spec 036); absent → custom presets cannot be defaults. */
  spacePresets?(p: Principal, spaceId: string): Promise<{ name: string; available: boolean }[]>;
}

const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const unavailable = () => new DomainError('unavailable', '内置插件设置暂不可用，请稍后再试', { publicCode: 'agent-settings-unavailable' });

/**
 * The rows a member's settings switch off in effect for a policy: their stored rows and the default mode's rows, each kept
 * only when the catalogue lists it as member-toggleable and the policy's base rows have it enabled. Sorted, de-duplicated.
 */
export function builtinDisabledRows(catalog: BuiltinCatalog, base: readonly KernelRow[], settings: AgentSettingsRecord | undefined): string[] {
  if (settings === undefined) return [];
  const toggleable = new Set(catalog.rows.filter((r) => r.memberToggleable).map((r) => r.id));
  const on = new Set(base.filter((r) => r.enabled).map((r) => r.id));
  const mode = catalog.modes.find((m) => m.id === (settings.defaultPreset ?? catalog.defaultMode));
  const fromMode = mode?.kind === 'composition' ? mode.disabledRows : [];
  return [...new Set([...settings.disabledRows, ...fromMode])].filter((id) => toggleable.has(id) && on.has(id)).toSorted();
}

export class AgentSettingsService {
  private readonly d: AgentSettingsDeps;
  private readonly tx: Transactor;
  constructor(deps: AgentSettingsDeps) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
  }

  private async record(p: Principal, type: string, target: string, after: Record<string, unknown>): Promise<void> {
    try {
      await this.d.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after });
    } catch {
      throw auditFailed();
    }
  }

  /** The adapter's catalogue and the member's policy in the space; undefined when the kernel has neither. */
  private async context(tenantId: string, spaceId: string): Promise<{ catalog: BuiltinCatalog; policy: CompositionPolicy; base: KernelRow[]; personalBase: KernelRow[] } | undefined> {
    const adapter = await this.d.adapterFor(tenantId, spaceId);
    if (adapter?.builtinCatalog === undefined || adapter.profilePreparation === undefined || !adapter.capabilities.personalComposition) return undefined;
    const policy = compositionPolicyFor(adapter.capabilities, await this.d.localTools(tenantId, spaceId));
    if (policy === 'baseline') return undefined;
    return { catalog: adapter.builtinCatalog(), policy, base: adapter.profilePreparation.baseRows(policy), personalBase: adapter.profilePreparation.baseRows('personal') };
  }

  async view(p: Principal, spaceId: string): Promise<AgentSettingsView> {
    await this.d.tenancy.assertCanEnterSpace(p, spaceId);
    const [ctx, settings] = await Promise.all([this.context(p.tenantId, spaceId), this.d.store.get(p.tenantId, p.memberId, spaceId)]);
    if (ctx === undefined) return { policy: null, defaultPreset: settings?.defaultPreset ?? 'standard', modes: [], rows: [] };
    const { catalog, policy, base, personalBase } = ctx;
    const byId = new Map(base.map((r) => [r.id, r]));
    const personalOn = new Set(personalBase.filter((r) => r.enabled).map((r) => r.id));
    const mine = new Set(settings?.disabledRows ?? []);
    const preset = settings?.defaultPreset ?? catalog.defaultMode;
    const mode = catalog.modes.find((m) => m.id === preset);
    const byMode = new Set(mode?.kind === 'composition' ? mode.disabledRows : []);
    const rows: BuiltinRowView[] = [];
    for (const info of catalog.rows) {
      const row = byId.get(info.id);
      if (row === undefined) continue;
      let state: BuiltinRowState;
      let lockedReason: BuiltinLockReason | undefined;
      if (!row.enabled) {
        state = 'platform-disabled';
        lockedReason = policy === 'personal-no-local-tools' && personalOn.has(info.id) ? 'local-tools-off' : 'platform';
      } else if (info.memberToggleable && mine.has(info.id)) state = 'member-disabled';
      else if (info.memberToggleable && byMode.has(info.id)) state = 'preset-disabled';
      else state = row.condition !== undefined ? 'conditional' : 'enabled';
      if (lockedReason === undefined && !info.memberToggleable) lockedReason = 'fixed';
      rows.push({ id: info.id, title: info.title, ...(info.description === undefined ? {} : { description: info.description }), session: info.session, state, toggleable: lockedReason === undefined, ...(lockedReason === undefined ? {} : { lockedReason }) });
    }
    const modes = catalog.modes.map((m) => ({ id: m.id, title: m.title, description: m.description, kind: m.kind, disabledRows: [...m.disabledRows], ...(m.unsupportedReason === undefined ? {} : { unsupportedReason: m.unsupportedReason }) }));
    return { policy, defaultPreset: preset, modes, rows };
  }

  /** Switches one built-in row on or off for the caller in the space (member-toggleable rows the platform keeps on only). */
  async setRow(p: Principal, spaceId: string, rowId: string, enabled: boolean): Promise<AgentSettingsView> {
    await this.d.tenancy.assertCanEnterSpace(p, spaceId);
    if (!ROW_ID.test(rowId)) throw new DomainError('invalid', '插件行无效', { publicCode: 'invalid' });
    const ctx = await this.context(p.tenantId, spaceId);
    if (ctx === undefined) throw unavailable();
    const info = ctx.catalog.rows.find((r) => r.id === rowId);
    const row = ctx.base.find((r) => r.id === rowId);
    if (info === undefined || row === undefined) throw new DomainError('not-found', '内置插件不存在', { publicCode: 'not-found' });
    // Removing one's own stored disable is always allowed (it never switches anything on the platform keeps off).
    const stored = (await this.d.store.get(p.tenantId, p.memberId, spaceId))?.disabledRows ?? [];
    if (enabled && stored.includes(rowId)) {
      await this.tx.inTenant(p.tenantId, async () => {
        await this.record(p, 'agent-settings.row-enabled', spaceId, { rowId });
        await this.d.store.setRows(p.tenantId, p.memberId, spaceId, stored.filter((id) => id !== rowId));
      });
      return this.view(p, spaceId);
    }
    if (!row.enabled) throw new DomainError('conflict', '该插件已由平台停用，不能在这里开启', { publicCode: 'row-platform-disabled' });
    if (!info.memberToggleable) throw new DomainError('conflict', '该插件是平台固定的组成部分，不能停用', { publicCode: 'row-not-toggleable' });
    await this.tx.inTenant(p.tenantId, async () => {
      const current = (await this.d.store.get(p.tenantId, p.memberId, spaceId))?.disabledRows ?? [];
      const next = enabled ? current.filter((id) => id !== rowId) : [...new Set([...current, rowId])].toSorted();
      // Audit first: a failed audit refuses before anything is written (and rolls back with the transaction).
      await this.record(p, enabled ? 'agent-settings.row-enabled' : 'agent-settings.row-disabled', spaceId, { rowId });
      await this.d.store.setRows(p.tenantId, p.memberId, spaceId, next);
    });
    return this.view(p, spaceId);
  }

  /** The caller's default preset for new sessions in the space. */
  async setDefaultPreset(p: Principal, spaceId: string, preset: string): Promise<AgentSettingsView> {
    await this.d.tenancy.assertCanEnterSpace(p, spaceId);
    if (!DEFAULT_PRESET.test(preset)) throw new DomainError('invalid', '该预设不能设为新任务默认', { publicCode: 'preset-not-selectable' });
    if (preset.startsWith('preset:')) {
      const name = preset.slice('preset:'.length);
      const listed = this.d.spacePresets === undefined ? [] : await this.d.spacePresets(p, spaceId);
      if (!listed.some((x) => x.name === name && x.available)) throw new DomainError('invalid', '该预设在本空间不可用', { publicCode: 'preset-not-selectable' });
    } else {
      const ctx = await this.context(p.tenantId, spaceId);
      const mode = ctx?.catalog.modes.find((m) => m.id === preset);
      if (mode?.kind !== 'composition') throw new DomainError('invalid', '该预设不能设为新任务默认', { publicCode: 'preset-not-selectable' });
    }
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'agent-settings.default-preset', spaceId, { preset });
      await this.d.store.setDefaultPreset(p.tenantId, p.memberId, spaceId, preset);
    });
    return this.view(p, spaceId);
  }

  /**
   * Session start: the member's built-in row disables in effect for a policy (stored ∪ the default mode's, member-toggleable
   * and enabled in the policy's base rows). Read failures throw (the instance does not start: fail closed).
   */
  async disabledRowsFor(tenantId: string, memberId: string, spaceId: string, adapter: KernelAdapter, policy: CompositionPolicy): Promise<string[]> {
    if (policy === 'baseline' || policy === 'authoring' || adapter.builtinCatalog === undefined || adapter.profilePreparation === undefined) return [];
    let settings: AgentSettingsRecord | undefined;
    try {
      settings = await this.d.store.get(tenantId, memberId, spaceId);
    } catch {
      throw unavailable();
    }
    return builtinDisabledRows(adapter.builtinCatalog(), adapter.profilePreparation.baseRows(policy), settings);
  }

  /** Session start: the published preset the member chose as default in the space, if any (else the plain default). */
  async defaultSpacePreset(tenantId: string, memberId: string, spaceId: string): Promise<string | undefined> {
    const s = await this.d.store.get(tenantId, memberId, spaceId).catch(() => undefined);
    return s?.defaultPreset?.startsWith('preset:') === true ? s.defaultPreset.slice('preset:'.length) : undefined;
  }
}
