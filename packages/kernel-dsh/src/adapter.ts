import { KernelError, type InstanceRequest, type KernelAdapter, type KernelCapabilities, type KernelDescriptor, type KernelDriver, type KernelProfile, type StdioChannel, type AdapterLaunchPlan } from '@guling/kernel-port';
import { compilePatches } from './compile.ts';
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
  private readonly dialect: DshDialect;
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
  }

  mountedToolName(mount: string, tool: string): string {
    return this.dialect.toolName(mount, tool);
  }

  plan(request: InstanceRequest): AdapterLaunchPlan {
    const patches = compilePatches(this.dialect, request.profile);
    return {
      instanceId: request.instanceId,
      command: this.nodeCommand,
      args: [this.binPath, ...this.dialect.launch.args(patches.map((p) => p.name))],
      env: { ...this.dialect.launch.env },
      files: patches.map((p) => ({ path: p.name, content: p.content })),
      launchDir: 'launch',
      dirs: [...this.dialect.launch.dirs],
      stateDirs: [...this.dialect.launch.stateDirs],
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
