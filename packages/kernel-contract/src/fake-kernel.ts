// In-process fake kernel. Implements KernelDriver semantics without DSH so that the contract suite can be
// validated on its own and core unit tests have a deterministic kernel. It speaks OpenAI-compatible HTTP to
// the model gateway and MCP (Streamable HTTP, per-session headers) to mounted tool servers.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  KernelError,
  type HarnessEvent,
  type InstanceRequest,
  type KernelAdapter,
  type KernelCapabilities,
  type KernelDescriptor,
  type KernelDriver,
  type KernelProfile,
  type AdapterLaunchPlan,
  type OpenSessionRequest,
  type StdioChannel,
  type StopReason,
  type ToolMount,
} from '@guling/kernel-port';

interface Mounted {
  mount: ToolMount;
  client: Client;
  tools: { name: string; description?: string; inputSchema: unknown }[];
}

interface FakeSession {
  id: string;
  cwd: string;
  model: string;
  mounts: Mounted[];
  history: unknown[];
  abort?: AbortController;
  closed: boolean;
}

/** AGENTS.md chain from the directory holding `marker` (or cwd itself) down to cwd, widest first. */
export function instructionChain(cwd: string, marker: string): string[] {
  let root = cwd;
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, marker))) {
      root = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  const parts = relative(root, cwd).split('/').filter(Boolean);
  const dirs = [root, ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1)))];
  return dirs.map((d) => join(d, 'AGENTS.md')).filter((f) => existsSync(f)).map((f) => readFileSync(f, 'utf8'));
}

const toolName = (mount: string, tool: string): string => `mcp__${mount}__${tool}`;

interface PersistedSession {
  id: string;
  cwd: string;
  model: string;
  history: unknown[];
  closed: boolean;
}

/** First stdout line of the placeholder process; empty after 3 s (in-memory test channels print nothing). */
interface StateLine {
  sessions: Record<string, PersistedSession>;
  secrets: Record<string, string>;
}

async function readStateLine(readable: ReadableStream<Uint8Array>): Promise<StateLine> {
  const empty: StateLine = { sessions: {}, secrets: {} };
  const reader = readable.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((r) => {
    timer = setTimeout(() => r(undefined), 3000);
    timer.unref();
  });
  try {
    while (!text.includes('\n')) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk === undefined || chunk.done) return empty;
      text += decoder.decode(chunk.value, { stream: true });
    }
    const message = JSON.parse(text.slice(0, text.indexOf('\n'))) as { type?: string; sessions?: Record<string, PersistedSession>; secrets?: Record<string, string> };
    return message.type === 'state' ? { sessions: message.sessions ?? {}, secrets: message.secrets ?? {} } : empty;
  } catch {
    return empty;
  } finally {
    clearTimeout(timer);
    // Keep draining so the placeholder process never blocks on a full pipe.
    void (async () => {
      try {
        for (;;) if ((await reader.read()).done) return;
      } catch {
        // channel gone
      }
    })();
  }
}

class FakeDriver implements KernelDriver {
  private readonly sessions = new Map<string, FakeSession>();
  private readonly listeners = new Set<(event: HarnessEvent) => void>();
  private exited = false;

  private readonly profile: KernelProfile;
  private readonly channel: StdioChannel;

  /** Sessions the placeholder process reported from the instance directory at start (ADR-0017). */
  private readonly persisted: Promise<Record<string, PersistedSession>>;
  /** The model credential from the process environment (spec 013), sent as the bearer to the model endpoint. */
  private readonly modelKey: Promise<string | undefined>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;

  constructor(profile: KernelProfile, channel: StdioChannel) {
    this.profile = profile;
    this.channel = channel;
    this.writer = channel.writable.getWriter();
    const state = readStateLine(channel.readable);
    this.persisted = state.then((s) => s.sessions);
    this.modelKey = state.then((s) => s.secrets[profile.modelGateway.apiKeyEnv]);
    void channel.exited.then(({ code, signal }) => this.onExit(code, signal));
  }

  /** Hands the session to the placeholder process, which keeps it in the instance's state directory. */
  private save(s: FakeSession): void {
    const session: PersistedSession = { id: s.id, cwd: s.cwd, model: s.model, history: s.history, closed: s.closed };
    void this.writer.write(new TextEncoder().encode(`${JSON.stringify({ type: 'save', session })}\n`)).catch(() => undefined);
  }

  private emit(event: HarnessEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private onExit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const s of this.sessions.values()) {
      s.closed = true;
      s.abort?.abort();
    }
    this.emit({ type: 'instance.exited', sessionId: '*', code, signal });
  }

  private session(id: string): FakeSession {
    const s = this.sessions.get(id);
    if (s === undefined || s.closed || this.exited) throw new KernelError('closed', `session ${id}`);
    return s;
  }

  private async mount(mounts: ToolMount[]): Promise<Mounted[]> {
    return Promise.all(
      mounts.map(async (mount) => {
        const client = new Client({ name: 'guling-fake-kernel', version: '0.1.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(mount.url), { requestInit: { headers: mount.headers } }));
        const { tools } = await client.listTools();
        return { mount, client, tools };
      }),
    );
  }

  async openSession(request: OpenSessionRequest): Promise<{ sessionId: string }> {
    if (this.exited) throw new KernelError('closed');
    if (!isAbsolute(request.workingDirectory)) throw new KernelError('rpc-failed', 'workingDirectory must be absolute');
    const model = request.model ?? this.profile.modelGateway.defaultModel;
    this.assertModel(model);
    const id = randomUUID();
    const session: FakeSession = { id, cwd: request.workingDirectory, model, mounts: await this.mount(request.toolMounts), history: [], closed: false };
    this.sessions.set(id, session);
    this.save(session);
    return { sessionId: id };
  }

  private assertModel(model: string): void {
    if (!this.profile.modelGateway.models.some((m) => m.id === model)) throw new KernelError('invalid-profile', `unknown model ${model}`);
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: StopReason }> {
    const s = this.session(sessionId);
    const abort = new AbortController();
    s.abort = abort;
    if (s.history.length === 0) {
      const instructions = instructionChain(s.cwd, this.profile.instructionRootMarker);
      if (instructions.length > 0) s.history.push({ role: 'system', content: instructions.join('\n\n') });
    }
    s.history.push({ role: 'user', content: text });
    const tools = s.mounts.flatMap((m) =>
      m.tools.map((t) => ({ type: 'function', function: { name: toolName(m.mount.name, t.name), description: t.description, parameters: t.inputSchema } })),
    );
    try {
      const key = await this.modelKey;
      for (let step = 0; step < 16; step++) {
        const res = await fetch(`${this.profile.modelGateway.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: s.model, messages: s.history, tools }),
          signal: abort.signal,
        });
        if (!res.ok) throw new KernelError('rpc-failed', `model gateway HTTP ${res.status}`);
        const body = (await res.json()) as { choices: { message: { content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[] };
        const message = body.choices[0]!.message;
        s.history.push(message);
        if (!message.tool_calls?.length) {
          this.emit({ type: 'message.delta', sessionId, text: message.content ?? '' });
          this.emit({ type: 'turn.end', sessionId, stopReason: 'end_turn' });
          return { stopReason: 'end_turn' };
        }
        for (const call of message.tool_calls) {
          this.emit({ type: 'tool.call', sessionId, toolCallId: call.id, title: call.function.name, toolName: call.function.name, status: 'in_progress' });
          const output = await this.callTool(s, call.function.name, call.function.arguments, abort.signal);
          this.emit({ type: 'tool.update', sessionId, toolCallId: call.id, status: 'completed', output });
          s.history.push({ role: 'tool', tool_call_id: call.id, content: output });
        }
      }
      throw new KernelError('rpc-failed', 'too many steps');
    } catch (error) {
      if (this.exited) throw new KernelError('closed', 'instance exited during prompt', { cause: error });
      if (abort.signal.aborted) {
        this.emit({ type: 'turn.end', sessionId, stopReason: 'cancelled' });
        return { stopReason: 'cancelled' };
      }
      throw error;
    } finally {
      s.abort = undefined;
      if (!this.exited) this.save(s);
    }
  }

  private async callTool(s: FakeSession, name: string, args: string, signal: AbortSignal): Promise<string> {
    for (const m of s.mounts) {
      const tool = m.tools.find((t) => toolName(m.mount.name, t.name) === name);
      if (tool === undefined) continue;
      const result = await m.client.callTool({ name: tool.name, arguments: JSON.parse(args || '{}') as Record<string, unknown> }, undefined, { signal });
      return (result.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('');
    }
    return `tool not found: ${name}`;
  }

  async cancel(sessionId: string): Promise<void> {
    this.session(sessionId).abort?.abort();
  }

  async setModel(sessionId: string, model: string): Promise<void> {
    this.assertModel(model);
    this.session(sessionId).model = model;
  }

  async closeSession(sessionId: string): Promise<void> {
    const s = this.session(sessionId);
    s.closed = true;
    this.save(s);
    s.abort?.abort();
    await Promise.all(s.mounts.map((m) => m.client.close()));
  }

  async resumeSession(sessionId: string, request: Omit<OpenSessionRequest, 'model'>): Promise<void> {
    if (this.exited) throw new KernelError('closed', `session ${sessionId}`);
    let s = this.sessions.get(sessionId);
    if (s === undefined) {
      // After an in-place restart the session exists only in the instance's state directory.
      const p = (await this.persisted)[sessionId];
      if (p === undefined || p.closed) throw new KernelError('closed', `session ${sessionId}`);
      s = { id: p.id, cwd: p.cwd, model: p.model, history: p.history, mounts: [], closed: false };
      this.sessions.set(sessionId, s);
    }
    await Promise.all(s.mounts.map((m) => m.client.close()));
    s.mounts = await this.mount(request.toolMounts);
    s.cwd = request.workingDirectory;
    s.closed = false;
  }

  async healthCheck(): Promise<void> {
    if (this.exited) throw new KernelError('closed', 'instance exited');
  }

  onEvent(listener: (event: HarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    for (const s of this.sessions.values()) if (!s.closed) await this.closeSession(s.id).catch(() => undefined);
    await this.channel.kill();
  }
}

export interface FakeKernelOptions {
  /** Declared AGENTS.md chain budget (spec 036); `null` declares none (the capability is optional). Default 65,536. */
  instructionBudgetBytes?: number | null;
  /** Override for capability-branch tests (spec 036 4.5); default true. */
  perSessionModel?: boolean;
}

export class FakeKernelAdapter implements KernelAdapter {
  readonly descriptor: KernelDescriptor = { kind: 'fake', version: '1.0.0', dialect: 'fake-1' };
  readonly capabilities: KernelCapabilities;
  readonly nativeTools: readonly string[] = [];

  constructor(options: FakeKernelOptions = {}) {
    const budget = options.instructionBudgetBytes === undefined ? 65_536 : options.instructionBudgetBytes;
    this.capabilities = {
      perSessionWorkingDirectory: true,
      contextPropagation: 'session-tool-headers',
      perSessionModel: options.perSessionModel ?? true,
      cancel: true,
      resume: true,
      externalPermissionRequests: false,
      subagentsInheritSessionTools: false,
      instructionFiles: true,
      healthCheck: true,
      ...(budget === null ? {} : { instructionBudgetBytes: budget }),
    };
  }

  mountedToolName(mount: string, tool: string): string {
    return toolName(mount, tool);
  }

  plan(request: InstanceRequest): AdapterLaunchPlan {
    // A placeholder process: the fake kernel runs in-process, but lifecycle still goes through the launcher.
    return {
      instanceId: request.instanceId,
      command: process.execPath,
      args: [join(import.meta.dirname, 'idle-process.mjs')],
      env: { HOME: '${INSTANCE_ROOT}/home' },
      files: [],
      launchDir: 'launch',
      dirs: ['home', 'state'],
      stateDirs: ['state'],
      secretEnv: [request.profile.modelGateway.apiKeyEnv],
    };
  }

  async connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver> {
    return new FakeDriver(profile, channel);
  }
}
