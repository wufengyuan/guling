// KernelDriver over DSH's ACP server (ADR-0011). Permission requests are always rejected (ADR-0013).
import * as acp from '@agentclientprotocol/sdk';
import { KernelError, type HarnessEvent, type KernelDriver, type KernelProfile, type OpenSessionRequest, type StdioChannel, type StopReason, type ToolMount } from '@guling/kernel-port';
import type { DshDialect } from './dialects/types.ts';
import { redactText } from './redact.ts';

const STOP: Record<string, StopReason> = {
  end_turn: 'end_turn',
  cancelled: 'cancelled',
  max_tokens: 'max_tokens',
  max_turn_requests: 'max_tokens',
  refusal: 'refusal',
};

function toAcpServers(mounts: ToolMount[]): acp.McpServer[] {
  return mounts.map((m) => ({ type: 'http', name: m.name, url: m.url, headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) }));
}

/** Picks the reject option; never allows. */
export function rejectPermission(request: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  const reject = request.options.find((o) => o.kind === 'reject_once') ?? request.options.find((o) => o.kind.startsWith('reject'));
  return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
}

export class DshAcpDriver implements KernelDriver {
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private readonly connection: acp.ClientSideConnection;
  private readonly dialect: DshDialect;
  private readonly profile: KernelProfile;
  private readonly channel: StdioChannel;
  private exited = false;
  private readonly exitedSignal: Promise<never>;

  constructor(dialect: DshDialect, profile: KernelProfile, channel: StdioChannel) {
    this.dialect = dialect;
    this.profile = profile;
    this.channel = channel;
    const client: acp.Client = {
      sessionUpdate: async (params) => {
        for (const event of dialect.normalizeEvent(params as never)) this.emit(event);
      },
      requestPermission: async (params) => {
        // Fail closed: no handler, no exceptions, no timeouts can turn this into an allow.
        const response = rejectPermission(params);
        this.emit({
          type: 'permission.requested',
          sessionId: params.sessionId,
          title: redactText(params.toolCall.title ?? ''),
          decision: response.outcome.outcome === 'selected' ? 'rejected' : 'cancelled',
        });
        return response;
      },
    };
    this.connection = new acp.ClientSideConnection(() => client, acp.ndJsonStream(channel.writable, channel.readable));
    this.exitedSignal = channel.exited.then(({ code, signal }) => {
      this.exited = true;
      this.emit({ type: 'instance.exited', sessionId: '*', code, signal });
      throw new KernelError('closed', `instance exited code=${code} signal=${signal}`);
    });
    this.exitedSignal.catch(() => undefined);
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Runs an ACP call; fails with `closed` if the instance exits first, `rpc-failed` (redacted) otherwise. */
  private async call<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (this.exited) throw new KernelError('closed', what);
    try {
      return await Promise.race([run(), this.exitedSignal]);
    } catch (error) {
      if (error instanceof KernelError) throw error;
      // The ACP stream usually closes a moment before the process exit is observed.
      if (this.exited || (await this.exitsSoon())) throw new KernelError('closed', what, { cause: error });
      const message = error instanceof Error ? error.message : JSON.stringify(error);
      throw new KernelError('rpc-failed', `${what}: ${redactText(message)}`);
    }
  }

  private async exitsSoon(ms = 2000): Promise<boolean> {
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref());
    return Promise.race([this.channel.exited.then(() => true), timeout]);
  }

  /** Handshake; returns the agent name the kernel reports (if any). */
  async initialize(): Promise<string | undefined> {
    const res = await this.call('initialize', () => this.connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }));
    return res.agentInfo?.name;
  }

  async openSession(request: OpenSessionRequest): Promise<{ sessionId: string }> {
    const res = await this.call('session/new', () => this.connection.newSession({ cwd: request.workingDirectory, mcpServers: toAcpServers(request.toolMounts) }));
    if (request.model !== undefined && request.model !== this.profile.modelGateway.defaultModel) await this.setModel(res.sessionId, request.model);
    return { sessionId: res.sessionId };
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: StopReason }> {
    const res = await this.call('session/prompt', () => this.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] }));
    const stopReason = STOP[res.stopReason] ?? 'error';
    this.emit({ type: 'turn.end', sessionId, stopReason });
    return { stopReason };
  }

  async cancel(sessionId: string): Promise<void> {
    await this.call('session/cancel', () => this.connection.cancel({ sessionId }));
  }

  async setModel(sessionId: string, model: string): Promise<void> {
    if (!this.profile.modelGateway.models.some((m) => m.id === model)) throw new KernelError('invalid-profile', `unknown model ${model}`);
    const { configId, encode } = this.dialect.driver.modelOption;
    await this.call('session/set_config_option', () =>
      this.connection.setSessionConfigOption({ sessionId, configId, value: encode(this.dialect.modelBinding.providerRoute, model) }),
    );
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.call('session/close', () => this.connection.closeSession({ sessionId }));
  }

  async resumeSession(sessionId: string, request: Omit<OpenSessionRequest, 'model'>): Promise<void> {
    await this.call('session/resume', () => this.connection.resumeSession({ sessionId, cwd: request.workingDirectory, mcpServers: toAcpServers(request.toolMounts) }));
  }

  onEvent(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    await this.channel.kill();
  }
}
