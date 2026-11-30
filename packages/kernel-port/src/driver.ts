import type { KernelCapabilities, KernelDescriptor } from './capabilities.ts';
import type { HarnessEvent } from './events.ts';
import type { AdapterLaunchPlan, StdioChannel } from './launch.ts';
import type { KernelProfile, ToolMount } from './profile.ts';

export interface OpenSessionRequest {
  /** Absolute working directory (the user's workspace, ADR-0014 layout). */
  workingDirectory: string;
  toolMounts: ToolMount[];
  /** Model id from the profile; default model when omitted. */
  model?: string;
}

export type StopReason = 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal' | 'error';

/** Spec 052: the image types a prompt may carry. */
export const PROMPT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type PromptImageType = (typeof PROMPT_IMAGE_TYPES)[number];
/** Spec 052: one inline prompt image; `data` is canonical base64. */
export interface PromptImage {
  mimeType: PromptImageType;
  data: string;
}

/** Drives one running kernel instance (many sessions). */
export interface KernelDriver {
  openSession(request: OpenSessionRequest): Promise<{ sessionId: string }>;
  /**
   * Resolves when the kernel finished the activity started by this prompt. `images` (spec 052) only when
   * `capabilities.promptImages` and `acceptsImages()` are true; otherwise the driver rejects them (`rpc-failed`).
   */
  prompt(sessionId: string, text: string, images?: readonly PromptImage[]): Promise<{ stopReason: StopReason }>;
  /** Spec 052: whether this instance declared image prompts in its handshake. Absent = false. */
  acceptsImages?(): boolean;
  cancel(sessionId: string): Promise<void>;
  setModel(sessionId: string, model: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  resumeSession(sessionId: string, request: Omit<OpenSessionRequest, 'model'>): Promise<void>;
  onEvent(listener: (event: HarnessEvent) => void): () => void;
  /**
   * Cheap round trip proving the kernel still answers. Present only when `capabilities.healthCheck` is true
   * (ADR-0004: callers branch on the capability, never on the kernel version).
   */
  healthCheck?(timeoutMs: number): Promise<void>;
  /**
   * Hands native permission requests to the platform (ADR-0045). Present only when `capabilities.permissionForwarding` is
   * true. Without a handler the driver rejects every request (ADR-0013).
   */
  setPermissionHandler?(handler: PermissionHandler | undefined): void;
  shutdown(): Promise<void>;
}

/** Launch composition policy (ADR-0014 baseline, ADR-0045 personal capability set). */
export type CompositionPolicy = 'baseline' | 'personal' | 'personal-no-local-tools' | 'authoring';

/**
 * Spec 043 AC6: what a plugin-manager install request targets, parsed by the dialect from the frozen raw input. `local-dir`:
 * a directory path and the base it is resolved against (`/` for an absolute path; `process-cwd` for a relative one, which the
 * kernel resolves against its own start directory, never the workspace — T001 E1). `other`: a closed, neutral reason.
 */
/**
 * A plugin-manager request in an authoring instance: an install of a local directory (a trial request), a read-only listing
 * of the instance's own profile (the kernel's native way to see whether a plugin loaded; answered without asking), or
 * anything else (refused).
 */
export type InstallTarget = { kind: 'local-dir'; path: string; base: '/' | 'process-cwd' } | { kind: 'read-only' } | { kind: 'other'; reason: 'not-local-dir' | 'unparseable' };

export interface InstanceComposition {
  policy: CompositionPolicy;
  /** Rows a member disabled (ADR-0045 per-member disable); empty until 9.3 / 9.7. */
  memberDisabledRows: readonly string[];
  /**
   * Spec 044 (kernel L1): the data MCP rows of the instance's data plugins, disabled in the last patch layer (same mechanism as
   * `memberDisabledRows`; part of the composition hash). Sorted. Absent = none.
   */
  dataDisabledRows?: readonly string[];
  /**
   * Spec 051 revision 2026-11-29: settings a member saved on a plugin's settings page, per plugin row (never a base row),
   * written into the last patch layer; the dialect points the row's model endpoints at the gateway. Plain JSON data, no
   * credentials. Sorted by row id; part of the composition hash. Absent = none.
   */
  pluginConfigs?: readonly PluginRowConfig[];
}

/** One plugin row's saved settings (spec 051 revision 2026-11-29). */
export interface PluginRowConfig {
  rowId: string;
  config: Readonly<Record<string, unknown>>;
}

export interface InstanceRequest {
  instanceId: string;
  profile: KernelProfile;
  /** Absent = baseline (shared instances). */
  composition?: InstanceComposition;
}

/** A native permission request after correlation with the kernel's tool call (spec 040 AC10). */
export interface KernelPermissionRequest {
  sessionId: string;
  toolCallId: string;
  /** From the correlated tool call (dialect mapping); empty when the kernel did not name it. */
  toolName: string;
  /** Redacted. */
  title: string;
  /** The frozen raw input (value at request time), redacted for display. Reported by the instance (R104). */
  input: unknown;
  /** SHA-256 (hex) of the canonical JSON of the frozen raw input. */
  inputSha256: string;
  reportedBy: 'instance';
}
export type PermissionHandler = (request: KernelPermissionRequest, signal: AbortSignal) => Promise<'allow-once' | 'reject'>;

/** A command for a preparation or verify sandbox: an allowed entry plus fixed-shape arguments. */
export interface ExecSpec {
  entry: string;
  args: string[];
}

/** One row of a kernel's resolved configuration: id, owning bundle, enabled. */
export interface KernelRow {
  id: string;
  bundle: string;
  enabled: boolean;
  /** An opaque `disabled:` expression (e.g. `!!js …`), never evaluated; compared as text. */
  condition?: string;
}

/**
 * Spec 044 (kernel M2, design 3): one MCP server row of a resolved configuration, statically extracted from the verify
 * command's output (never evaluated). The kernel's transport spelling maps to this enum in the dialect; fields that cannot
 * be determined statically are `null` / `'unknown'`.
 */
export interface McpServerDef {
  rowId: string;
  bundle: string | null;
  serverName: string | null;
  transport: 'stdio' | 'http' | 'unknown';
  /**
   * Spec 046 (security L9): the row's literal URL when the transport is `http` (the dialect owns the config key); `null`
   * when computed (`!!js`), absent or not a string. Optional: records made before spec 046 have none (never matches).
   */
  url?: string | null;
}

/** Spec 041 (kernel review L5): the most packages one approved build may name (launcher, dialect and pipeline share it). */
export const MAX_BUILD_PACKAGES = 32;
/** Spec 040 / 041 (kernel review L2): the loopback address of the package view inside preparation and intake sandboxes. */
export const PACKAGE_VIEW_URL = 'http://127.0.0.1:18082/';

/** Profile preparation through the kernel's documented CLI (ADR-0045). Present only when `profilePreparation` is not `none`. */
export interface ProfilePreparation {
  /** Environment the kernel's preparation commands need (e.g. the package manager's notifier switch; kernel review L1). */
  prepEnv?: Readonly<Record<string, string>>;
  addCommand(pkg: { name: string; version: string }, registryUrl: string): ExecSpec;
  /** Documented command that initialises an empty profile, or undefined (then `layout.emptyProfileEntries` is empty). */
  bootstrapCommand(): ExecSpec | undefined;
  /** Prints the full resolved configuration; `patchPaths` are the plan's profile files as the sandbox sees them. */
  verifyCommand(patchPaths: string[]): ExecSpec;
  /**
   * Approved dependency builds of a prepared generation (spec 041 AC13): a fixed-shape command run in the generation's
   * profile directory without any network, upstream or credential. `packages` are exactly the approved name@version pairs.
   */
  buildCommand(packages: readonly { name: string; version: string }[]): ExecSpec;
  /** Whether an `addCommand` failure's output is the kernel's engine-incompatibility refusal (intake reference, AC11). */
  engineIncompatible(output: string): boolean;
  layout: {
    /** Profile directory relative to the kernel home. */
    profileDir: string;
    /** Entries mounted read-only one by one (PX-E12). */
    readOnlyEntries: readonly { name: string; kind: 'file' | 'dir' }[];
    /** Entries a bootstrapped empty profile has; the rest are mounted as read-only empty placeholders. */
    emptyProfileEntries: readonly string[];
    /** The kernel home's own patch file, held by a read-only empty patch. */
    homePatch: string;
  };
  /** Skill roots inside the kernel home and the agents home (relative), indexed read-only in the workspace sandbox. */
  skillRoots: { dshHome: string; agentsHome: string };
  /** Parses `verifyCommand` stdout into the full row list; throws on anything it cannot recognise. */
  parseRowList(stdout: string): KernelRow[];
  /** Rows of an empty profile under this policy (pinned by contract tests). Throws for `authoring` without the capability. */
  baseRows(policy: CompositionPolicy): KernelRow[];
  /**
   * Spec 043 AC9: whether a row id belongs to a category that must stay disabled in an authoring instance (network, the
   * vendor's outbound services, the plugin market bundle, the composition tool). Present only with `authoringComposition`.
   */
  mandatoryDisabledRow?(rowId: string): boolean;
  /**
   * Spec 044 (kernel L2): the MCP server rows of `verifyCommand` stdout (static literals only, never evaluated). Optional: a
   * kernel version without it accepts no data plugin intake and mounts no data plugin.
   */
  mcpServersOf?(dumpConfigText: string): McpServerDef[];
  /**
   * Spec 050: ids of rows in `verifyCommand` stdout a plugin composition may not have (sorted): rows loading a package the
   * kernel version does not allow, non-pristine base rows, unknown row shapes. Optional: without it callers reject every
   * archive at intake and refuse every non-empty plugin set at verify (fail closed). Throws `invalid-profile` on output it
   * cannot parse. `ownPackages`: names of the composition's packages that were actually fetched and are statically loadable.
   */
  restrictedPluginRows?(dumpConfigText: string, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): string[];
  /** Spec 050: whether a package name is in the kernel's own scope. Optional: absent → every package counts as in scope. */
  kernelScopePackage?(name: string): boolean;
  /** Spec 051 revision 2026-11-29: present only with the `pluginSettings` capability. */
  pluginSettings?: PluginSettingsFacet;
}

/**
 * Spec 051 revision 2026-11-29: how a plugin's saved settings travel between an instance and the platform. The instance
 * records them on a loopback path of its web server (read through the app tunnel; the record is untrusted: anything in the
 * member's sandbox can answer it); the platform stores plain data only and hands back `PluginRowConfig`s.
 */
export interface PluginSettingsFacet {
  /** Loopback path of the record (an exact path, never reachable from a plugin frame). */
  recordPath: string;
  /** The rows of a record body, shape-checked (kernel and platform rows dropped); `packageName` is the row module's package. */
  parseRecord(body: unknown): { rowId: string; packageName: string; config: unknown }[];
  /** Whether a saved config may enter the last layer (no expression, no nested entry the row rules would restrict). */
  admissible(config: unknown): boolean;
}

export type ToolOrigin = { kind: 'builtin' } | { kind: 'mcp'; server: string } | { kind: 'other' };

/** Spec 055 (设置 › 内置插件): one of the kernel's built-in rows, as the kernel's own package data describes it. */
export interface BuiltinRowInfo {
  id: string;
  title: string;
  description?: string;
  /** Composed per session by the kernel's agent presets (the kernel's "会话插件" group); otherwise a global row. */
  session: boolean;
  /**
   * A member may switch it off in the last layer of a personal composition (`memberDisabledRows`): only rows whose removal
   * takes model capabilities away and never a security, provider or instruction row.
   */
  memberToggleable: boolean;
}

/** Spec 055 (设置 › Agent 预设): one of the kernel's own agent modes and how the platform can apply it. */
export interface AgentModeInfo {
  id: string;
  title: string;
  description: string;
  order: number;
  /**
   * `composition`: applied by switching rows off in the personal composition (`disabledRows`, member-toggleable rows only);
   * `authoring`: the authoring composition (an authoring session); `unsupported`: shown, never applied (`unsupportedReason`).
   */
  kind: 'composition' | 'authoring' | 'unsupported';
  disabledRows: readonly string[];
  unsupportedReason?: string;
}

export interface BuiltinCatalog {
  rows: readonly BuiltinRowInfo[];
  modes: readonly AgentModeInfo[];
  /** The mode a member has before choosing one. */
  defaultMode: string;
}

/** One kernel family/version. Registered only in composition roots (ADR-0004). */
export interface KernelAdapter {
  readonly descriptor: KernelDescriptor;
  readonly capabilities: KernelCapabilities;
  /**
   * Native (non-mounted) tools the model may see in a space instance. Owned by the adapter/dialect, never by
   * callers (ADR-0014); mounted tools appear as `mountedToolName(mount, tool)`.
   */
  readonly nativeTools: readonly string[];
  /** Model-facing name of a tool from a mounted tool server. */
  mountedToolName(mount: string, tool: string): string;
  /**
   * Spec 042 (display only): whether a model-visible tool name is one of the kernel's own tools under a composition policy,
   * a tool of a named MCP server, or anything else. Callers never compare kernel tool names themselves.
   */
  toolOrigin(name: string, policy: CompositionPolicy): ToolOrigin;
  /** Pure: compiles the profile into a launch plan executed by runtime-host. */
  /** The adapter's plan; per-instance secrets are added by the platform (`withInstanceSecrets`, ADR-0020). */
  plan(request: InstanceRequest): AdapterLaunchPlan;
  /** Present only when `capabilities.profilePreparation !== 'none'`. */
  readonly profilePreparation?: ProfilePreparation;
  /**
   * Tool names the platform's automatic permission rules recognise (core never knows kernel tool names). Spec 043:
   * `parseInstallTarget` exists only when `capabilities.authoringComposition` is true.
   */
  readonly permissionTools: { pluginManager: readonly string[]; parseInstallTarget?(input: unknown): InstallTarget };
  /**
   * Spec 043 (kernel review L1): environment variables that point the authoring instance's package manager at the given
   * registry (the sandbox's loopback relay). Present only when `capabilities.authoringComposition` is true.
   */
  authoringEnv?(registryUrl: string): Record<string, string>;
  /**
   * Authoring guidance text (Markdown) the platform appends to an authoring instance's instruction chain: how a plugin
   * for this kernel version must declare tools so that it loads. Present only when `capabilities.authoringComposition`.
   */
  readonly authoringInstructions?: string;
  /**
   * Spec 055: the kernel's built-in rows (display data and which ones a member may switch off) and agent modes. Present
   * only with `personalComposition`; absent → the settings sections show nothing and members switch nothing off.
   */
  builtinCatalog?(): BuiltinCatalog;
  /** Wraps a running process's stdio into a driver; resolves after the protocol handshake. */
  connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver>;
}
