// KernelDriver over DSH's ACP server (ADR-0011). Permission requests are rejected (ADR-0013) unless a platform handler
// is set (personal instances, ADR-0045): then each request is correlated with exactly one earlier tool_call of the same
// id, its raw input frozen at request time, and only an `allow_once` option is ever selected (spec 040 AC10).
import { createHash } from 'node:crypto';
import * as acp from '@agentclientprotocol/sdk';
import { KernelError, type HarnessEvent, type KernelDriver, type KernelProfile, type OpenSessionRequest, type PermissionHandler, type PromptImage, type StdioChannel, type StopReason } from '@guling/kernel-port';
import type { DshDialect } from './dialects/types.ts';
import { displayText, redact, redactText } from './redact.ts';

/** Canonical JSON (sorted keys) of a raw tool input. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).toSorted().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
}
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Per-session correlation table limits (R104): evicted ids stay as tombstones so they can never become "exactly one" again. */
export const PERMISSION_TABLE_MAX = 1024;
export const PERMISSION_TOMBSTONES_MAX = 8192;

interface CallEntry {
  count: number;
  title: unknown;
  kind: unknown;
  rawInput: unknown;
  frozenSha?: string;
  changed?: boolean;
}
interface SessionCalls {
  calls: Map<string, CallEntry>;
  tombstones: Set<string>;
  /**
   * Ids whose request completed (released from `calls` so long sessions do not fill the table). Never "exactly one"
   * again (kernel review L5). Bounded like `tombstones`: at the bound the session saturates (re-review N3), nothing is
   * ever forgotten.
   */
  completed: Set<string>;
  /** Tombstone capacity exhausted: every later request in this session is rejected. */
  saturated: boolean;
  pending: Set<AbortController>;
}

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
  /** Spec 052: `promptCapabilities.image` from the handshake. */
  private imagePrompts = false;
  private readonly exitedSignal: Promise<never>;
  private handler: PermissionHandler | undefined;
  private readonly sessions = new Map<string, SessionCalls>();

  constructor(dialect: DshDialect, profile: KernelProfile, channel: StdioChannel) {
    this.dialect = dialect;
    this.profile = profile;
    this.channel = channel;
    const client: acp.Client = {
      sessionUpdate: async (params) => {
        this.track(params as never);
        for (const event of dialect.normalizeEvent(params as never)) this.emit(event);
      },
      requestPermission: async (params) => this.onPermission(params),
    };
    this.connection = new acp.ClientSideConnection(() => client, acp.ndJsonStream(channel.writable, channel.readable));
    this.exitedSignal = channel.exited.then(({ code, signal }) => {
      this.exited = true;
      for (const id of this.sessions.keys()) this.dropSession(id);
      this.emit({ type: 'instance.exited', sessionId: '*', code, signal });
      throw new KernelError('closed', `instance exited code=${code} signal=${signal}`);
    });
    this.exitedSignal.catch(() => undefined);
  }

  setPermissionHandler(handler: PermissionHandler | undefined): void {
    this.handler = handler;
  }

  private session(sessionId: string): SessionCalls {
    let s = this.sessions.get(sessionId);
    if (s === undefined) {
      s = { calls: new Map(), tombstones: new Set(), completed: new Set(), saturated: false, pending: new Set() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  private dropSession(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s === undefined) return;
    for (const c of s.pending) c.abort();
    this.sessions.delete(sessionId);
  }

  /** Correlation state from tool_call / tool_call_update (ACP: a present field replaces the previous value). */
  private track(n: { sessionId: string; update: { sessionUpdate: string; toolCallId?: unknown; title?: unknown; kind?: unknown; rawInput?: unknown } }): void {
    const u = n.update;
    if ((u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') || typeof u.toolCallId !== 'string') return;
    const s = this.session(n.sessionId);
    const id = u.toolCallId;
    const entry = s.calls.get(id);
    if (u.sessionUpdate === 'tool_call') {
      if (s.tombstones.has(id) || s.completed.has(id) || entry !== undefined) {
        if (entry) {
          entry.count += 1;
          // Kernel review L5: a duplicate tool_call after the freeze changes what was approved.
          if (entry.frozenSha !== undefined) entry.changed = true;
        }
        return;
      }
      if (s.calls.size >= PERMISSION_TABLE_MAX) this.evict(s);
      s.calls.set(id, { count: 1, title: u.title, kind: u.kind, rawInput: u.rawInput });
      return;
    }
    if (entry === undefined || !Object.hasOwn(u, 'rawInput')) return;
    if (entry.frozenSha === undefined) entry.rawInput = u.rawInput;
    else if (sha256(canonicalJson(u.rawInput)) !== entry.frozenSha) entry.changed = true;
  }

  private evict(s: SessionCalls): void {
    for (const [id, e] of s.calls) {
      if (e.frozenSha !== undefined) continue;
      s.calls.delete(id);
      if (s.tombstones.size >= PERMISSION_TOMBSTONES_MAX) s.saturated = true;
      else s.tombstones.add(id);
      return;
    }
    // Every entry frozen: refuse to grow, and refuse later requests.
    s.saturated = true;
  }

  private async onPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const reject = (reason?: string): acp.RequestPermissionResponse => {
      // Fail closed: no handler, no exceptions, no timeouts can turn this into an allow.
      const response = rejectPermission(this.dialect, params);
      this.emit({
        type: 'permission.requested',
        sessionId: params.sessionId,
        title: displayText(params.toolCall?.title),
        decision: response.outcome.outcome === 'selected' ? 'rejected' : 'cancelled',
        ...(reason ? { reason } : {}),
        ...(typeof params.toolCall?.toolCallId === 'string' ? { toolCallId: params.toolCall.toolCallId } : {}),
      });
      return response;
    };
    const handler = this.handler;
    if (handler === undefined) return reject();
    const toolCallId = params.toolCall?.toolCallId;
    const s = this.sessions.get(params.sessionId);
    if (typeof toolCallId !== 'string' || s === undefined) return reject('uncorrelated');
    if (s.saturated) return reject('ambiguous');
    const entry = s.calls.get(toolCallId);
    if (s.tombstones.has(toolCallId) || s.completed.has(toolCallId)) return reject('ambiguous');
    if (entry === undefined) return reject('uncorrelated');
    if (entry.count !== 1 || entry.frozenSha !== undefined) return reject('ambiguous');
    const inputSha256 = sha256(canonicalJson(entry.rawInput));
    // Security review L5: the request's own raw input, when present, must be what the tool call said.
    const own = params.toolCall as { rawInput?: unknown } | undefined;
    if (own !== undefined && Object.hasOwn(own, 'rawInput') && sha256(canonicalJson(own.rawInput)) !== inputSha256) return reject('input-changed');
    entry.frozenSha = inputSha256;
    try {
      return await this.decideFrozen(params, s, toolCallId, entry, inputSha256, reject);
    } finally {
      // Kernel review L5: release the frozen entry once its request is answered.
      s.calls.delete(toolCallId);
      if (s.completed.size >= PERMISSION_TOMBSTONES_MAX) s.saturated = true;
      else s.completed.add(toolCallId);
    }
  }

  private async decideFrozen(params: acp.RequestPermissionRequest, s: SessionCalls, toolCallId: string, entry: CallEntry, inputSha256: string, reject: (reason?: string) => acp.RequestPermissionResponse): Promise<acp.RequestPermissionResponse> {
    const handler = this.handler;
    if (handler === undefined) return reject();
    const controller = new AbortController();
    s.pending.add(controller);
    let decision: 'allow-once' | 'reject';
    try {
      decision = await handler(
        {
          sessionId: params.sessionId,
          toolCallId,
          toolName: displayText(this.dialect.permission.toolName(entry)),
          title: displayText(entry.title),
          input: redact(entry.rawInput),
          inputSha256,
          reportedBy: 'instance',
        },
        controller.signal,
      );
    } catch {
      return reject('handler-error');
    } finally {
      s.pending.delete(controller);
    }
    if (controller.signal.aborted) return reject('cancelled');
    if (entry.changed) return reject('input-changed');
    if (decision !== 'allow-once') return reject();
    const option = params.options.find((o) => this.dialect.permission.allowOptionKinds.includes(o.kind));
    if (option === undefined) return reject('no-allow-option');
    this.emit({ type: 'permission.requested', sessionId: params.sessionId, title: displayText(entry.title), decision: 'allowed', toolCallId });
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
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
    // Spec 052: whether the instance admits inline image prompts (its default model declares image input).
    this.imagePrompts = res.agentCapabilities?.promptCapabilities?.image === true;
    return res.agentInfo?.name;
  }

  async openSession(request: OpenSessionRequest): Promise<{ sessionId: string }> {
    const res = await this.call('session/new', () => this.connection.newSession({ cwd: request.workingDirectory, mcpServers: request.toolMounts.map(this.dialect.driver.mcpServer) }));
    if (request.model !== undefined && request.model !== this.profile.modelGateway.defaultModel) await this.setModel(res.sessionId, request.model);
    return { sessionId: res.sessionId };
  }

  acceptsImages(): boolean {
    return this.imagePrompts;
  }

  async prompt(sessionId: string, text: string, images: readonly PromptImage[] = []): Promise<{ stopReason: StopReason }> {
    if (images.length > 0 && !this.imagePrompts) throw new KernelError('rpc-failed', 'session/prompt: the instance did not declare image prompts');
    // Spec 052: text first, then the images in order (ACP image blocks, canonical base64).
    const prompt: acp.ContentBlock[] = [...(text === '' && images.length > 0 ? [] : [{ type: 'text' as const, text }]), ...images.map((i) => ({ type: 'image' as const, mimeType: i.mimeType, data: i.data }))];
    const res = await this.call('session/prompt', () => this.connection.prompt({ sessionId, prompt }));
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
    this.dropSession(sessionId);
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
    for (const id of this.sessions.keys()) this.dropSession(id);
    await this.channel.kill();
  }
}
