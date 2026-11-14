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
  shutdown(): Promise<void>;
}

export interface InstanceRequest {
  instanceId: string;
  profile: KernelProfile;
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
  /** Pure: compiles the profile into a launch plan executed by runtime-host. */
  /** The adapter's plan; per-instance secrets are added by the platform (`withInstanceSecrets`, ADR-0020). */
  plan(request: InstanceRequest): AdapterLaunchPlan;
  /** Wraps a running process's stdio into a driver; resolves after the protocol handshake. */
  connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver>;
}
