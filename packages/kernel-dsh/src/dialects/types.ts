import type * as acp from '@agentclientprotocol/sdk';
import type { BaseRowShape, McpRowShape } from '../dump-config.ts';
import type { CompositionPolicy, HarnessEvent, InstallTarget, InstanceComposition, KernelCapabilities, KernelProfile, KernelRow, StopReason, ToolMount } from '@guling/kernel-port';

/** Policies every dialect pins; `authoring` only when the dialect has an `authoring` section (spec 043). */
export type PolicyRecord<T> = Readonly<Record<Exclude<CompositionPolicy, 'authoring'>, T>> & { readonly authoring?: T };

/** A raw ACP session notification as received from DSH. */
export interface RawNotification {
  sessionId: string;
  update: { sessionUpdate: string; [key: string]: unknown };
}

/** One entry of a DSH patch layer: targets a row by id. */
export interface PatchEntry {
  id: string;
  disabled?: boolean;
  config?: Record<string, unknown>;
}

/** Spec 051: a patch-layer entry that appends rows (the loader's `insert`); only Guling's own personal / authoring layers. */
export interface InsertEntry {
  insert: readonly { id: string; name: string; config?: Record<string, unknown> }[];
}

export type LayerEntry = PatchEntry | InsertEntry;

/**
 * Everything that differs between DSH versions lives here (ADR-0004). Generic code (compile.ts, driver.ts,
 * adapter.ts) only orchestrates; it must not contain row ids, config keys, CLI flags or protocol constants.
 * Field names follow docs/02-architecture/kernel-surface.md.
 */
export interface DshDialect {
  id: string;
  /** Exact DSH versions this dialect supports. */
  versionRange: readonly string[];
  /** @agentclientprotocol/sdk version DSH itself ships for this range. */
  acpSdkVersion: string;
  /**
   * `agentInfo.name` DSH's ACP bridge reports at initialize. Its `version` is the bridge's own version, not
   * DSH's; the DSH version is pinned by the runtime image and verified by kernel:check (`dsh --version`).
   */
  acpAgentName: string;
  capabilities: KernelCapabilities;
  launch: {
    /** Bin path inside the runtime image. */
    imageBinPath: string;
    /** Command-line after the bin path, given the instance-relative patch file paths (in order). */
    args(patchPaths: string[]): string[];
    /** Flags appearing in args (runtime-host launch policy). */
    flags: readonly string[];
    /** Isolation env; values may use ${INSTANCE_ROOT}. */
    env: Record<string, string>;
    /** Instance-relative directories created before start. */
    dirs: readonly string[];
    /** Kept across in-place restarts (ADR-0017); the kernel's own session state. */
    stateDirs: readonly string[];
  };
  modelBinding: { providerRoute: string };
  /** Provider layer: every model goes through the Guling gateway (kernel-surface #3, #4). */
  providerLayer(profile: KernelProfile): PatchEntry[];
  /** Security layer (ADR-0014): always the LAST patch. */
  securityLayer(profile: KernelProfile): PatchEntry[];
  /**
   * Expected kernel behaviour of the AGENTS.md chain, pinned by contract tests (spec 036 AC4, R83). Business code never
   * branches on these: a DSH upgrade that changes either fails kernel:check, and the preset render layout and budget
   * margin must be reviewed.
   */
  instructionPrecedenceNotice: string;
  /** Over budget, the kernel drops whole levels starting from the broadest (tenant) one. */
  instructionDropOrder: 'broadest-first';
  /** Rows disabled by the security layer. */
  disabledRows: readonly string[];
  /**
   * ADR-0045 personal capability set (spec 040 AC1): rows the personal layer enables (`disabled: false`, PX-E7), the nine
   * built-in command and file tool rows a space can switch off ("本地工具"), and rows that stay disabled. Contract tests
   * assert `personalRows ∪ personalDisabledRows ⊇ disabledRows`.
   */
  personalRows: readonly string[];
  localToolRows: readonly string[];
  personalDisabledRows: readonly string[];
  /** Kept across restarts under a personal composition (HOME, DSH_AGENTS_HOME and DSH_HOME, user decision). */
  personalStateDirs: readonly string[];
  /** Personal layer: always the LAST patch of a personal composition (not a security boundary there, ADR-0045). */
  personalLayer(profile: KernelProfile, composition: InstanceComposition): LayerEntry[];
  /**
   * Spec 043 AC3 (ADR-0045 "创作实例"): present only when the version supports the authoring composition
   * (`capabilities.authoringComposition`). Everything kernel-specific about it lives here: the complete row configuration,
   * the Creator skills and their directory in the image, the row patterns that stay disabled whatever a draft does, the
   * plugin-manager input parser (T001 E1), the package-manager registry variable (E2) and the markers of a plugin directory.
   */
  authoring?: {
    creatorSkills: readonly string[];
    creatorSkillsDir: string;
    /** Always the LAST patch of an authoring composition. */
    layer(profile: KernelProfile, composition: InstanceComposition, creatorSkillsDir: string): LayerEntry[];
    mandatoryDisabledRowPatterns: readonly RegExp[];
    parseInstallTarget(input: unknown): InstallTarget;
    /** T001 E1: every action of the plugin-management tool (each one asks before it runs; contract-pinned). */
    pluginManagerActions: readonly string[];
    registryEnv(registryUrl: string): Record<string, string>;
    /** The variable names `registryEnv` may produce (the launcher's environment allowlist). */
    registryEnvNames: readonly string[];
    /** PACK_SHAPE: the `package.json` key path marking a plugin directory (pack-draft.ts, wsops index-plugins). */
    packShape: { bundleKey: readonly string[] };
    /** Authoring guide appended to the authoring instance's instructions (this version's tool schema DSL; contract-pinned). */
    guide: string;
  };
  /** Profile preparation through `dsh plugin` (ADR-0045 "profile 准备"); spec 040 T001 E9 / E2. */
  profilePreparation: {
    /** Environment of the preparation commands (spec 041 kernel review L1). */
    prepEnv: Readonly<Record<string, string>>;
    addArgs(spec: string, registryUrl: string): string[];
    /** Documented command that initialises an empty profile (T001 E9: `--dump-config` does). */
    bootstrapArgs: readonly string[] | undefined;
    verifyArgs(patchPaths: string[]): string[];
    /** Spec 041 T001 E2: the package manager binary in the sandbox root and its per-package build allowlist argv. */
    buildEntry: string;
    buildArgs(packages: readonly { name: string; version: string }[]): string[];
    /** Spec 041 T001 E4: the `add` refusal when `engines.dsh` excludes this kernel version. */
    engineIncompatible: RegExp;
    layout: {
      profileDir: string;
      readOnlyEntries: readonly { name: string; kind: 'file' | 'dir' }[];
      emptyProfileEntries: readonly string[];
      homePatch: string;
    };
    skillRoots: { dshHome: string; agentsHome: string };
    /** Parses the verify command's stdout into the full row list (`--dump-config`'s format; kernel review L1). */
    parseRowList(stdout: string): KernelRow[];
    /**
     * Spec 044 T001 E1: the MCP client row shape of this kernel version (package, server-name and transport keys, transport
     * spellings). Absent = this version records no MCP definitions (no data plugin intake or mount, kernel L2).
     */
    mcpRows?: McpRowShape;
    /**
     * What the kernel reads from a workspace (kernel review M1): project-level names quarantined on rebuild (AC8) and the
     * project skill directories it indexes (`flatMarkdown`: loose `*.md` files count as skills there). Handed to the
     * workspace sandbox through the image (`WSOPS_SHAPE`, pinned by runtime-images.test.ts).
     */
    workspace: { quarantineNames: readonly string[]; projectSkillDirs: readonly { path: readonly string[]; flatMarkdown?: boolean }[] };
    baseRows: PolicyRecord<readonly KernelRow[]>;
    /**
     * Spec 050 AC2: which packages a plugin row may load. `kernelScope`: the kernel's own package scope; `allowed`: exact
     * module specifiers (T002 E2 decides the agent preset); `nestedRestricted`: T001 E6 (`--dump-config` does not expand
     * group / include entries).
     */
    pluginRowPackages: { kernelScope: RegExp; allowed: readonly string[]; nestedRestricted: boolean };
    /** Row-level keys of the base composition (generated). */
    rowKeys: readonly string[];
    /** Rows whose config Guling's own last layer replaces as a whole, per policy (hand-written; deployment-dependent config). */
    layerOwnedConfigRows: PolicyRecord<readonly string[]>;
    /** Base row id → loaded package (generated; the generator fails on a computed name). */
    basePackages: Readonly<Record<string, string>>;
    /** Base row shapes per policy (generated): row-level keys without `disabled` and the config digest. */
    baseRowShapes: PolicyRecord<Readonly<Record<string, BaseRowShape>>>;
    /** Package names of the kernel's install tree (generated from runtime/dsh-<version>/pnpm-lock.yaml, never DSH_HOME). */
    kernelTreePackages?: ReadonlySet<string>;
  };
  /** Native permission requests (ADR-0045 "内核权限请求"). */
  permission: {
    /** Option kinds "allow once" may select; nothing else is ever selected as an allow. */
    allowOptionKinds: readonly string[];
    pluginManagerTools: readonly string[];
    /** Tool name from the correlated tool_call notification (its title for DSH's built-in tools). */
    toolName(toolCall: { title?: unknown; kind?: unknown; rawInput?: unknown }): string;
  };
  /** Rows reviewed and deliberately left enabled (kernel:check stops flagging them as new). */
  reviewedRows: readonly string[];
  /** Packages that must not be active in a space instance (absent or disabled). */
  forbiddenPackages: readonly string[];
  /** Native tools the model may see in a space instance. */
  toolAllowlist: readonly string[];
  /** Native tool names contract tests try to call; they must not exist. */
  forbiddenToolNames: readonly string[];
  driver: {
    modelOption: { configId: string; encode(provider: string, model: string): string };
    stopReasons: Record<string, StopReason>;
    mcpServer(mount: ToolMount): acp.McpServer;
    /** Permission option kinds that mean "reject", in order of preference. */
    rejectOptionKinds: readonly string[];
  };
  toolName(mount: string, tool: string): string;
  /**
   * Spec 042 T001 E1 / E4 (display only): the kernel's own model-visible tool names per composition policy (MCP resource
   * helpers appear whenever an MCP server is configured), the skill-loading tool, the in-process subagent tools and the
   * input fields naming files. Pinned by tool-events.contract.test.ts.
   */
  tools: {
    builtinNames: PolicyRecord<readonly string[]>;
    mcpHelperNames: readonly string[];
    skillTool: string;
    subagentTools: readonly string[];
    fileFields: Readonly<Record<string, readonly string[]>>;
    /** The MCP server of a model-visible tool name (inverse of `toolName`), or undefined. */
    mcpServerOf(name: string): string | undefined;
    /**
     * Spec 042 T001 E2 (kernel review M2): how a prompt starting with `/<skill name>` reaches the model.
     * `kernel-expands`: the kernel itself expands the skill into the first model request (the workbench inserts
     * `/<name> ` and the server forwards the text unchanged). `none` is the explicit fallback: the kernel does not
     * expand it, and design 3.6 form 2 (a fixed, contract-pinned hint template naming only a validated skill name) must
     * be implemented before such a dialect is supported. Pinned by tool-events.contract.test.ts; re-checked by kernel:check.
     */
    slashSkillInvocation: 'kernel-expands' | 'none';
  };
  normalizeEvent(notification: RawNotification): HarnessEvent[];
  /**
   * Spec 055 (设置 › 内置插件 / Agent 预设): the kernel's own row titles and preset rosters (generated by
   * `pnpm kernel:builtin-meta` from the installed package tree), the base rows a member may switch off, and how each of the
   * kernel's agent presets maps onto Guling's compositions. ACP offers no preset choice (session/new has only `model`), so
   * a `composition` mode is applied through the personal layer's row disables only.
   */
  builtins: {
    rowMeta: Readonly<Record<string, { title: string; description?: string }>>;
    presetRosters: Readonly<Record<string, { order: number; rows: readonly string[] }>>;
    memberToggleableRows: readonly string[];
    modes: readonly { id: string; title: string; description: string; kind: 'composition' | 'authoring' | 'unsupported'; disabledRows: readonly string[]; unsupportedReason?: string }[];
    defaultMode: string;
  };
}
