// KernelDriver over DSH's ACP server (ADR-0011). Permission requests are always rejected (ADR-0013).
import * as acp from '@agentclientprotocol/sdk';
import { KernelError, type HarnessEvent, type KernelDriver, type KernelProfile, type OpenSessionRequest, type StdioChannel, type StopReason } from '@guling/kernel-port';
import type { DshDialect } from './dialects/types.ts';
import { redactText } from './redact.ts';

/** Picks a reject option (dialect preference order); never allows. Falls back to cancelled. */
export function rejectPermission(dialect: DshDialect, request: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
  for (const kind of dialect.driver.rejectOptionKinds) {
    const option = request.options.find((o) => o.kind === kind);
    if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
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
        const response = rejectPermission(dialect, params);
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
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A failing listener must not change kernel-facing behaviour (e.g. turn a reject into an RPC error).
      }
    }
  }

  /** Runs an ACP call; fails with `closed` if the instance exits first, `rpc-failed` (redacted) otherwise. */
  private async call<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (this.exited) throw new KernelError('closed', what);
    try {
      return await Promise.race([run(), this.exitedSignal]);
    } catch (error) {
      if (error instanceof KernelError) throw error;
      // The ACP stream usually closes a moment before the process exit is observed.
      // No `cause`: the raw error may carry request data (mount headers).
      if (this.exited || (await this.exitsSoon())) throw new KernelError('closed', what);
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
    const res = await this.call('session/new', () => this.connection.newSession({ cwd: request.workingDirectory, mcpServers: request.toolMounts.map(this.dialect.driver.mcpServer) }));
    if (request.model !== undefined && request.model !== this.profile.modelGateway.defaultModel) await this.setModel(res.sessionId, request.model);
    return { sessionId: res.sessionId };
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: StopReason }> {
    const res = await this.call('session/prompt', () => this.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] }));
    const stopReason: StopReason = this.dialect.driver.stopReasons[res.stopReason] ?? 'error';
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
    await this.call('session/resume', () => this.connection.resumeSession({ sessionId, cwd: request.workingDirectory, mcpServers: request.toolMounts.map(this.dialect.driver.mcpServer) }));
  }

  /** ACP `session/list` (one page) as a liveness probe; a hung kernel fails with `timeout`. */
  async healthCheck(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new KernelError('timeout', `health check exceeded ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      await Promise.race([this.call('session/list', () => this.connection.listSessions({})), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  onEvent(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    await this.channel.kill();
  }
}
