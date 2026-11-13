import type { HarnessEvent, KernelCapabilities } from '@guling/kernel-port';

/** A raw ACP session notification as received from DSH. */
export interface RawNotification {
  sessionId: string;
  update: { sessionUpdate: string; [key: string]: unknown };
}

/**
 * Everything that differs between DSH versions lives here (ADR-0004). Field names follow
 * docs/02-architecture/kernel-surface.md.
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
    profile: string;
    /** Bin path inside the runtime image. */
    imageBinPath: string;
    /** Isolation env; values may use ${INSTANCE_ROOT}. */
    env: Record<string, string>;
  };
  modelBinding: {
    providerRoute: string;
    displayName: string;
    api: string;
  };
  /** Rows disabled by the security layer (always the last patch). */
  disabledRows: readonly string[];
  /** Full default config of rows the compiler overrides (patches replace whole row configs). */
  rowDefaults: Record<string, Record<string, unknown>>;
  instructions: { row: string; candidates: readonly string[] };
  /** Native tools the model may see in a space instance. */
  toolAllowlist: readonly string[];
  driver: {
    modelOption: { configId: string; encode(provider: string, model: string): string };
  };
  toolName(mount: string, tool: string): string;
  normalizeEvent(notification: RawNotification): HarnessEvent[];
}
