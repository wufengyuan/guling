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

/** Drives one running kernel instance (many sessions). */
export interface KernelDriver {
  openSession(request: OpenSessionRequest): Promise<{ sessionId: string }>;
  /** Resolves when the kernel finished the activity started by this prompt. */
  prompt(sessionId: string, text: string): Promise<{ stopReason: StopReason }>;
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
export type CompositionPolicy = 'baseline' | 'personal' | 'personal-no-local-tools';

export interface InstanceComposition {
  policy: CompositionPolicy;
  /** Rows a member disabled (ADR-0045 per-member disable); empty until 9.3 / 9.7. */
  memberDisabledRows: readonly string[];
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
  /** Rows of an empty profile under this policy (pinned by contract tests). */
  baseRows(policy: CompositionPolicy): KernelRow[];
}

export type ToolOrigin = { kind: 'builtin' } | { kind: 'mcp'; server: string } | { kind: 'other' };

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
  /** Tool names the platform's automatic permission rules recognise (core never knows kernel tool names). */
  readonly permissionTools: { pluginManager: readonly string[] };
  /** Wraps a running process's stdio into a driver; resolves after the protocol handshake. */
  connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver>;
}
