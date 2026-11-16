import type * as acp from '@agentclientprotocol/sdk';
import type { HarnessEvent, KernelCapabilities, KernelProfile, StopReason, ToolMount } from '@guling/kernel-port';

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
  normalizeEvent(notification: RawNotification): HarnessEvent[];
}
