import { authoringPrerequisitesMissing, KernelError, type AgentModeInfo, type BuiltinCatalog, type BuiltinRowInfo, type InstallTarget, type InstanceRequest, type KernelAdapter, type KernelCapabilities, type KernelDescriptor, type KernelDriver, type KernelProfile, type ProfilePreparation, type StdioChannel, type AdapterLaunchPlan, type CompositionPolicy, type ToolOrigin } from '@guling/kernel-port';
import { compilePatches } from './compile.ts';
import { parseMcpServers, restrictedRows, type RowPackageRule } from './dump-config.ts';
import { configAdmissible, parseSettingsRecord, PLUGIN_SETTINGS_RECORD_PATH } from './plugin-settings.ts';
import { DIALECTS, dialectFor } from './dialects/index.ts';
import type { DshDialect } from './dialects/types.ts';
import { DshAcpDriver } from './driver.ts';

export interface DshAdapterOptions {
  /** DSH version this adapter targets (the runtime image's version). */
  version: string;
  /** Override the bin path (local development and contract tests); defaults to the image path. */
  binPath?: string;
  /** Command that runs the bin (defaults to `node` inside the image). */
  nodeCommand?: string;
  /** Spec 043: the Creator skill directory (local contract runs; default the image path from the dialect). */
  creatorSkillsDir?: string;
  /**
   * Force a dialect for a version it does not list yet. Only kernel:check uses this, to probe whether a new
   * DSH version is an L0 upgrade of an existing dialect.
   */
  probeDialect?: string;
}

export class DshAdapter implements KernelAdapter {
  readonly descriptor: KernelDescriptor;
  readonly capabilities: KernelCapabilities;
  readonly nativeTools: readonly string[];
  readonly profilePreparation?: ProfilePreparation;
  readonly permissionTools: { pluginManager: readonly string[]; parseInstallTarget?(input: unknown): InstallTarget };
  readonly authoringEnv?: (registryUrl: string) => Record<string, string>;
  readonly authoringInstructions?: string;
  private readonly dialect: DshDialect;
  private readonly creatorSkillsDir: string | undefined;
  private readonly binPath: string;
  private readonly nodeCommand: string;

  constructor(options: DshAdapterOptions) {
    const dialect = options.probeDialect !== undefined ? DIALECTS.find((d) => d.id === options.probeDialect) : dialectFor(options.version);
    if (dialect === undefined) throw new KernelError('unsupported-version', `DSH ${options.version}`);
    this.dialect = dialect;
    this.descriptor = { kind: 'dsh', version: options.version, dialect: dialect.id };
    this.capabilities = dialect.capabilities;
    this.nativeTools = dialect.toolAllowlist;
    this.binPath = options.binPath ?? dialect.launch.imageBinPath;
    this.nodeCommand = options.nodeCommand ?? 'node';
    this.creatorSkillsDir = options.creatorSkillsDir;
    // Spec 043 AC3: the capability, the dialect's authoring section and its prerequisites go together (fail at construction).
    const authoring = dialect.authoring;
    if (dialect.capabilities.authoringComposition !== (authoring !== undefined)) throw new KernelError('unsupported-version', `dialect ${dialect.id}: authoring capability and section disagree`);
    if (dialect.capabilities.authoringComposition && authoringPrerequisitesMissing(dialect.capabilities).length > 0) throw new KernelError('unsupported-version', `dialect ${dialect.id}: authoring prerequisites missing`);
    this.permissionTools = authoring === undefined
      ? { pluginManager: dialect.permission.pluginManagerTools }
      : { pluginManager: dialect.permission.pluginManagerTools, parseInstallTarget: (input) => authoring.parseInstallTarget(input) };
    if (authoring !== undefined) {
      this.authoringEnv = (registryUrl) => authoring.registryEnv(registryUrl);
      this.authoringInstructions = authoring.guide;
    }
    if (dialect.capabilities.profilePreparation === 'dsh-plugin-cli') this.profilePreparation = this.preparation(dialect);
  }

  private preparation(dialect: DshDialect): ProfilePreparation {
    const prep = dialect.profilePreparation;
    const entry = dialect.launch.imageBinPath;
    // Spec 050 AC3: the dialect's row-package rule (scope, allowlist, generated base shapes, install tree).
    const rule: RowPackageRule = {
      ...prep.pluginRowPackages,
      rowKeys: prep.rowKeys,
      layerOwnedConfigRows: prep.layerOwnedConfigRows,
      basePackages: prep.basePackages,
      baseRowShapes: prep.baseRowShapes,
      ...(prep.kernelTreePackages === undefined ? {} : { kernelTreePackages: prep.kernelTreePackages }),
    };
    return {
      prepEnv: { ...prep.prepEnv },
      addCommand: (pkg, registryUrl) => ({ entry, args: prep.addArgs(`${pkg.name}@${pkg.version}`, registryUrl) }),
      bootstrapCommand: () => (prep.bootstrapArgs === undefined ? undefined : { entry, args: [...prep.bootstrapArgs] }),
      verifyCommand: (patchPaths) => ({ entry, args: prep.verifyArgs(patchPaths) }),
      buildCommand: (packages) => ({ entry: prep.buildEntry, args: prep.buildArgs(packages) }),
      engineIncompatible: (output) => prep.engineIncompatible.test(output),
      layout: prep.layout,
      skillRoots: prep.skillRoots,
      parseRowList: (stdout) => prep.parseRowList(stdout),
      ...(prep.mcpRows === undefined ? {} : { mcpServersOf: (text: string) => parseMcpServers(text, prep.mcpRows!) }),
      baseRows: (policy) => {
        const rows = prep.baseRows[policy];
        if (rows === undefined) throw new KernelError('invalid-profile', `no base rows for ${policy}`);
        return rows.map((r) => ({ ...r }));
      },
      restrictedPluginRows: (text, policy, ownPackages) => restrictedRows(text, rule, policy, ownPackages),
      kernelScopePackage: (name) => prep.pluginRowPackages.kernelScope.test(name),
      ...(dialect.authoring === undefined ? {} : { mandatoryDisabledRow: (id: string) => dialect.authoring!.mandatoryDisabledRowPatterns.some((p) => p.test(id)) }),
      // Spec 051 revision 2026-11-29: the config-editor shim's record and the step-4 rule for saved configs.
      ...(dialect.capabilities.pluginSettings === true
        ? { pluginSettings: { recordPath: PLUGIN_SETTINGS_RECORD_PATH, parseRecord: (body: unknown) => parseSettingsRecord(body, rule.kernelScope), admissible: (config: unknown) => configAdmissible(config, rule) } }
        : {}),
    };
  }

  /** Spec 055: built-in rows (all policies' base rows, with the kernel's own titles) and agent modes; display and toggles. */
  builtinCatalog(): BuiltinCatalog {
    const b = this.dialect.builtins;
    const ids = new Set(Object.values(this.dialect.profilePreparation.baseRows).flatMap((list) => (list ?? []).map((r) => r.id)));
    const session = new Set(Object.values(b.presetRosters).flatMap((r) => r.rows));
    const toggleable = new Set(b.memberToggleableRows);
    const rows: BuiltinRowInfo[] = [...ids].map((id) => {
      const m = b.rowMeta[id];
      return { id, title: m?.title ?? id, ...(m?.description === undefined ? {} : { description: m.description }), session: session.has(id), memberToggleable: toggleable.has(id) };
    });
    const modes: AgentModeInfo[] = b.modes.map((m) => ({ ...m, disabledRows: [...m.disabledRows], order: b.presetRosters[m.id]?.order ?? 99 })).toSorted((x, y) => x.order - y.order);
    return { rows, modes, defaultMode: b.defaultMode };
  }

  mountedToolName(mount: string, tool: string): string {
    return this.dialect.toolName(mount, tool);
  }

  toolOrigin(name: string, policy: CompositionPolicy): ToolOrigin {
    const t = this.dialect.tools;
    if ((t.builtinNames[policy] ?? []).includes(name) || t.mcpHelperNames.includes(name)) return { kind: 'builtin' };
    const server = t.mcpServerOf(name);
    return server === undefined ? { kind: 'other' } : { kind: 'mcp', server };
  }

  plan(request: InstanceRequest): AdapterLaunchPlan {
    const personal = request.composition !== undefined && request.composition.policy !== 'baseline';
    if (personal && !this.capabilities.personalComposition) throw new KernelError('invalid-profile', 'personal composition unsupported');
    if (request.composition?.policy === 'authoring' && !this.capabilities.authoringComposition) throw new KernelError('invalid-profile', 'authoring composition unsupported');
    // Spec 051 revision 2026-11-29: saved plugin settings only where the kernel version supports them (never silently dropped).
    if ((request.composition?.pluginConfigs ?? []).length > 0 && (this.capabilities.pluginSettings !== true || !personal)) throw new KernelError('invalid-profile', 'plugin settings unsupported');
    const patches = compilePatches(this.dialect, request.profile, request.composition, this.creatorSkillsDir === undefined ? {} : { creatorSkillsDir: this.creatorSkillsDir });
    return {
      instanceId: request.instanceId,
      command: this.nodeCommand,
      args: [this.binPath, ...this.dialect.launch.args(patches.map((p) => p.name))],
      env: { ...this.dialect.launch.env },
      files: patches.map((p) => ({ path: p.name, content: p.content })),
      launchDir: 'launch',
      dirs: [...this.dialect.launch.dirs],
      stateDirs: [...(personal ? this.dialect.personalStateDirs : this.dialect.launch.stateDirs)],
      secretEnv: [request.profile.modelGateway.apiKeyEnv],
    };
  }

  async connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver> {
    const driver = new DshAcpDriver(this.dialect, profile, channel);
    const agentName = await driver.initialize();
    if (agentName !== this.dialect.acpAgentName) {
      await driver.shutdown();
      throw new KernelError('unsupported-version', `kernel reports agent ${String(agentName)}, dialect ${this.dialect.id} expects ${this.dialect.acpAgentName}`);
    }
    return driver;
  }
}
