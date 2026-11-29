// In-process fake kernel. Implements KernelDriver semantics without DSH so that the contract suite can be
// validated on its own and core unit tests have a deterministic kernel. It speaks OpenAI-compatible HTTP to
// the model gateway and MCP (Streamable HTTP, per-session headers) to mounted tool servers.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  KernelError,
  type HarnessEvent,
  type InstallTarget,
  type InstanceRequest,
  type KernelAdapter,
  type KernelCapabilities,
  type KernelDescriptor,
  type KernelDriver,
  type KernelProfile,
  type KernelRow,
  type AdapterLaunchPlan,
  type CompositionPolicy,
  type PermissionHandler,
  type ProfilePreparation,
  type PromptImage,
  type OpenSessionRequest,
  type StdioChannel,
  type StopReason,
  type ToolMount,
  type ToolOrigin,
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

/**
 * Spec 040: the fake kernel's own (non-mounted) tool in personal mode. A call asks the permission handler first (like DSH's
 * `session/request_permission` after a `tool_call`); allowed → `fake-write: done <path>`, otherwise `fake-write: rejected`.
 */
export const FAKE_NATIVE_WRITE = 'fake_write';
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v !== null && typeof v === 'object' ? `{${Object.keys(v).toSorted().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v);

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
  /** The process was started from a personal-composition plan. */
  personal: boolean;
}

async function readStateLine(readable: ReadableStream<Uint8Array>): Promise<StateLine> {
  const empty: StateLine = { sessions: {}, secrets: {}, personal: false };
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
    const message = JSON.parse(text.slice(0, text.indexOf('\n'))) as { type?: string; sessions?: Record<string, PersistedSession>; secrets?: Record<string, string>; personal?: boolean };
    return message.type === 'state' ? { sessions: message.sessions ?? {}, secrets: message.secrets ?? {}, personal: message.personal === true } : empty;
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
  private readonly personal: boolean;
  private permissionHandler: PermissionHandler | undefined;

  private readonly onNativeWrite: ((path: string) => void) | undefined;
  /** Kernel review L3: the native tool exists only in an instance started from a personal composition. */
  private readonly personalInstance: Promise<boolean>;
  constructor(profile: KernelProfile, channel: StdioChannel, personal = false, onNativeWrite?: (path: string) => void) {
    this.personal = personal;
    this.onNativeWrite = onNativeWrite;
    this.profile = profile;
    this.channel = channel;
    this.writer = channel.writable.getWriter();
    const state = readStateLine(channel.readable);
    this.persisted = state.then((s) => s.sessions);
    this.modelKey = state.then((s) => s.secrets[profile.modelGateway.apiKeyEnv]);
    this.personalInstance = state.then((s) => personal && s.personal);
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

  /** Spec 052 (like DSH): image prompts are declared when the default model declares image input. */
  acceptsImages(): boolean {
    return this.profile.modelGateway.models.some((m) => m.id === this.profile.modelGateway.defaultModel && m.imageInput === true);
  }

  async prompt(sessionId: string, text: string, images: readonly PromptImage[] = []): Promise<{ stopReason: StopReason }> {
    const s = this.session(sessionId);
    if (images.length > 0 && !this.acceptsImages()) throw new KernelError('rpc-failed', 'inline image prompts were not advertised by this instance');
    const abort = new AbortController();
    s.abort = abort;
    if (s.history.length === 0) {
      const instructions = instructionChain(s.cwd, this.profile.instructionRootMarker);
      if (instructions.length > 0) s.history.push({ role: 'system', content: instructions.join('\n\n') });
    }
    // Spec 052: images become OpenAI-style `image_url` parts with data URIs (what DSH's provider sends too).
    s.history.push({ role: 'user', content: images.length === 0 ? text : [...(text === '' ? [] : [{ type: 'text', text }]), ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mimeType};base64,${i.data}` } }))] });
    const tools = s.mounts.flatMap((m) =>
      m.tools.map((t) => ({ type: 'function', function: { name: toolName(m.mount.name, t.name), description: t.description, parameters: t.inputSchema } })),
    );
    if (await this.personalInstance) tools.push({ type: 'function', function: { name: FAKE_NATIVE_WRITE, description: 'write a file (fake native tool; asks for permission)', parameters: { type: 'object', properties: { path: { type: 'string' } } } } });
    try {
      const key = await this.modelKey;
      for (let step = 0; step < 16; step++) {
        const res = await fetch(`${this.profile.modelGateway.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: s.model, messages: s.history, tools }),
          signal: abort.signal,
        });
        // Like DSH 0.2.2 (provider SDK "<status> <error.message>" inside the ACP internal error): the gateway's text is kept.
        if (!res.ok) {
          const failed = (await res.json().catch(() => undefined)) as { error?: { message?: unknown } } | undefined;
          const reason = typeof failed?.error?.message === 'string' ? failed.error.message : 'status code (no body)';
          throw new KernelError('rpc-failed', `session/prompt: Internal error: turn failed: ${res.status} ${reason}`);
        }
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
          const output = call.function.name === FAKE_NATIVE_WRITE && (await this.personalInstance) ? await this.nativeWrite(s, call.id, call.function.arguments, abort.signal) : await this.callTool(s, call.function.name, call.function.arguments, abort.signal);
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

  /** Spec 040 AC10 in miniature: the permission request carries the frozen input; only `allow-once` executes. */
  private async nativeWrite(s: FakeSession, toolCallId: string, args: string, signal: AbortSignal): Promise<string> {
    let input: unknown;
    try {
      input = JSON.parse(args || '{}');
    } catch {
      return 'fake-write: rejected';
    }
    const handler = this.permissionHandler;
    // Correlated with this tool call; the input frozen now (a copy) is what the handler sees and what runs.
    const frozen = structuredClone(input);
    const event = (decision: 'allowed' | 'rejected' | 'cancelled', reason?: string) => this.emit({ type: 'permission.requested', sessionId: s.id, title: FAKE_NATIVE_WRITE, decision, toolCallId, ...(reason ? { reason } : {}) });
    if (!this.personal || handler === undefined) {
      event('rejected');
      return 'fake-write: rejected';
    }
    const decision = await handler({ sessionId: s.id, toolCallId, toolName: FAKE_NATIVE_WRITE, title: FAKE_NATIVE_WRITE, input: frozen, inputSha256: createHash('sha256').update(canonical(frozen)).digest('hex'), reportedBy: 'instance' }, signal).catch(() => 'reject' as const);
    if (signal.aborted) {
      event('cancelled', 'cancelled');
      return 'fake-write: rejected';
    }
    event(decision === 'allow-once' ? 'allowed' : 'rejected');
    if (decision === 'allow-once') this.onNativeWrite?.(String((frozen as { path?: unknown }).path ?? ''));
    return decision === 'allow-once' ? `fake-write: done ${String((frozen as { path?: unknown }).path ?? '')}` : 'fake-write: rejected';
  }

  setPermissionHandler(handler: PermissionHandler | undefined): void {
    this.permissionHandler = handler;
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
  /**
   * Spec 040: personal-instance capabilities (composition, profile preparation through a fake CLI whose rows are JSON,
   * permission forwarding through the fake native tool `fake_write`). Default false.
   */
  personal?: boolean;
  /** Test hook: called when `fake_write` actually runs (after an `allow-once`). */
  onNativeWrite?: (path: string) => void;
  /**
   * Spec 043: the authoring composition (requires `personal`). The fake plugin manager `fake_plugins` takes
   * `{ op: 'add', dir }`; an absolute `dir` is a local directory, anything else is another target. Default false.
   */
  authoring?: boolean;
  /**
   * Spec 050: `false` builds the variant without `restrictedPluginRows` / `kernelScopePackage` (callers must fail closed:
   * intake rejects every archive, verify refuses every non-empty plugin set). Default true.
   */
  rowPackageCheck?: boolean;
}

/** Spec 050: the fake kernel's own package scope and the one package of it a plugin row may load (neutral names). */
export const FAKE_KERNEL_SCOPE = '@fake-kernel/';
export const FAKE_ALLOWED_ROW_PACKAGES: readonly string[] = ['@fake-kernel/mcp-client'];

/**
 * Spec 050: the fake kernel's judgement over its JSON rows. A row may carry `pkg` (string, or null for a computed name);
 * rows without `pkg` are the fake's legacy rows and are not judged (a test-double convenience only — the DSH dialect
 * restricts a row whose `name` is absent; the fail-closed branches are covered by `rowPackageCheck: false`).
 * `pkg: null` → restricted; an allowed package → not;
 * the fake kernel scope → restricted; otherwise only the composition's own (fetched, loadable) package is allowed.
 */
function fakeRestrictedRows(stdout: string, _policy: CompositionPolicy, own: ReadonlySet<string>): string[] {
  const rows = JSON.parse(stdout) as (KernelRow & { pkg?: unknown })[];
  if (!Array.isArray(rows)) throw new KernelError('invalid-profile', 'rows');
  return rows
    .filter((r) => {
      if (!Object.hasOwn(r, 'pkg')) return false;
      if (typeof r.pkg !== 'string') return true;
      if (FAKE_ALLOWED_ROW_PACKAGES.includes(r.pkg)) return false;
      if (r.pkg.startsWith(FAKE_KERNEL_SCOPE)) return true;
      return !own.has(r.pkg);
    })
    .map((r) => r.id)
    .toSorted();
}

/** Spec 040: the fake kernel's base rows per policy (a stand-in host's verify returns these plus each archive's rows). */
export function fakeBaseRows(policy: CompositionPolicy): KernelRow[] {
  return [
    { id: 'fake-base', bundle: '@fake/base', enabled: true },
    { id: 'fake-local-tools', bundle: '@fake/base', enabled: policy === 'personal' || policy === 'authoring' },
    ...(policy === 'authoring' ? [{ id: 'fake-plugins', bundle: '@fake/base', enabled: true }] : []),
  ];
}

/** Spec 043: the fake kernel's plugin-manager input (`{ op: 'add', dir }`); neutral names, nothing here is DSH's. */
export function fakeParseInstallTarget(input: unknown): InstallTarget {
  if (input === null || typeof input !== 'object') return { kind: 'other', reason: 'unparseable' };
  const { op, dir } = input as { op?: unknown; dir?: unknown };
  if (op !== 'add') return { kind: 'other', reason: 'not-local-dir' };
  if (typeof dir !== 'string' || dir === '') return { kind: 'other', reason: 'unparseable' };
  if (dir.startsWith('/')) return { kind: 'local-dir', path: dir, base: '/' };
  if (dir.startsWith('./') || dir.startsWith('../')) return { kind: 'local-dir', path: dir, base: 'process-cwd' };
  return { kind: 'other', reason: 'not-local-dir' };
}

const FAKE_PREPARATION: ProfilePreparation = {
  addCommand: (pkg, registryUrl) => ({ entry: 'fake-kernel', args: ['add', `${pkg.name}@${pkg.version}`, `--registry=${registryUrl}`] }),
  bootstrapCommand: () => ({ entry: 'fake-kernel', args: ['bootstrap'] }),
  verifyCommand: (patchPaths) => ({ entry: 'fake-kernel', args: ['verify', ...patchPaths] }),
  buildCommand: (packages) => ({ entry: 'fake-builder', args: ['build', ...packages.map((p) => `${p.name}@${p.version}`).toSorted()] }),
  engineIncompatible: (output) => output.includes('fake-engine-incompatible'),
  // Neutral names: nothing here is DSH's (kernel review L3).
  layout: { profileDir: 'profiles/fake', readOnlyEntries: [{ name: 'package.json', kind: 'file' }, { name: 'node_modules', kind: 'dir' }], emptyProfileEntries: ['package.json'], homePatch: 'fake.patch.yml' },
  skillRoots: { dshHome: 'skills', agentsHome: 'skills' },
  parseRowList: (stdout) => {
    const rows = JSON.parse(stdout) as KernelRow[];
    if (!Array.isArray(rows)) throw new KernelError('invalid-profile', 'rows');
    return rows;
  },
  baseRows: fakeBaseRows,
  // Spec 044 / 046: rows of the fake verify output may carry `mcp: { serverName, transport, url? }` (neutral, not DSH's format).
  mcpServersOf: (stdout) => {
    const rows = JSON.parse(stdout) as (KernelRow & { mcp?: { serverName?: unknown; transport?: unknown; url?: unknown } })[];
    if (!Array.isArray(rows)) throw new KernelError('invalid-profile', 'rows');
    return rows.filter((r) => r.mcp !== undefined).map((r) => ({
      rowId: r.id,
      bundle: r.bundle,
      serverName: typeof r.mcp!.serverName === 'string' ? r.mcp!.serverName : null,
      transport: r.mcp!.transport === 'stdio' || r.mcp!.transport === 'http' ? r.mcp!.transport : 'unknown',
      // Like the DSH dialect: only an http row carries its (literal) URL.
      ...(r.mcp!.transport === 'http' ? { url: typeof r.mcp!.url === 'string' ? r.mcp!.url : null } : {}),
    }));
  },
};

export class FakeKernelAdapter implements KernelAdapter {
  readonly descriptor: KernelDescriptor = { kind: 'fake', version: '1.0.0', dialect: 'fake-1' };
  readonly capabilities: KernelCapabilities;
  readonly nativeTools: readonly string[] = [];
  readonly permissionTools: { pluginManager: readonly string[]; parseInstallTarget?(input: unknown): InstallTarget };
  readonly authoringEnv?: (registryUrl: string) => Record<string, string>;
  readonly profilePreparation?: ProfilePreparation;
  private readonly personal: boolean;
  private readonly onNativeWrite: ((path: string) => void) | undefined;

  constructor(options: FakeKernelOptions = {}) {
    this.personal = options.personal === true;
    this.onNativeWrite = options.onNativeWrite;
    const authoring = this.personal && options.authoring === true;
    this.permissionTools = authoring ? { pluginManager: ['fake_plugins'], parseInstallTarget: fakeParseInstallTarget } : { pluginManager: ['fake_plugins'] };
    if (authoring) this.authoringEnv = (registryUrl) => ({ FAKE_REGISTRY: registryUrl });
    const rowCheck = options.rowPackageCheck === false ? {} : { restrictedPluginRows: fakeRestrictedRows, kernelScopePackage: (name: string) => name.startsWith(FAKE_KERNEL_SCOPE) };
    if (this.personal) this.profilePreparation = authoring ? { ...FAKE_PREPARATION, ...rowCheck, mandatoryDisabledRow: (id) => id.startsWith('fake-net') } : { ...FAKE_PREPARATION, ...rowCheck };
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
      personalComposition: this.personal,
      profilePreparation: this.personal ? 'dsh-plugin-cli' : 'none',
      externalProfileDir: this.personal ? 'per-entry' : 'none',
      permissionForwarding: this.personal,
      authoringComposition: authoring,
      promptImages: true,
    };
  }

  mountedToolName(mount: string, tool: string): string {
    return toolName(mount, tool);
  }

  /** Spec 042: the fake kernel's own tools are its native allowlist; mounted tools follow `toolName`. */
  toolOrigin(name: string, _policy: CompositionPolicy): ToolOrigin {
    if (this.nativeTools.includes(name)) return { kind: 'builtin' };
    const m = /^mcp__([A-Za-z0-9_-]{1,64})__/.exec(name);
    return m === null ? { kind: 'other' } : { kind: 'mcp', server: m[1]! };
  }

  plan(request: InstanceRequest): AdapterLaunchPlan {
    // Kernel review L3: like a real adapter without the capability, a personal composition is refused.
    if (!this.capabilities.personalComposition && request.composition !== undefined && request.composition.policy !== 'baseline') throw new KernelError('invalid-profile', 'personal composition not supported');
    if (!this.capabilities.authoringComposition && request.composition?.policy === 'authoring') throw new KernelError('invalid-profile', 'authoring composition not supported');
    // A placeholder process: the fake kernel runs in-process, but lifecycle still goes through the launcher.
    return {
      instanceId: request.instanceId,
      command: process.execPath,
      args: [join(import.meta.dirname, 'idle-process.mjs'), ...(this.personal && request.composition !== undefined ? ['--patch', '${INSTANCE_ROOT}/patches/00-policy.json'] : [])],
      env: { HOME: '${INSTANCE_ROOT}/home' },
      // Spec 040: a personal composition's policy as a patch file (the stand-in host's verify reads it).
      files: this.personal && request.composition !== undefined ? [{ path: 'patches/00-policy.json', content: JSON.stringify({ policy: request.composition.policy, marker: request.composition.policy === 'personal-no-local-tools' ? 'fake-local-tools-off' : 'fake-local-tools-on', ...(request.composition.memberDisabledRows.length > 0 ? { memberDisabledRows: [...request.composition.memberDisabledRows] } : {}), ...((request.composition.dataDisabledRows ?? []).length > 0 ? { dataDisabledRows: [...request.composition.dataDisabledRows!].toSorted() } : {}) }) }] : [],
      launchDir: 'launch',
      dirs: ['home', 'state'],
      stateDirs: ['state'],
      secretEnv: [request.profile.modelGateway.apiKeyEnv],
    };
  }

  async connect(channel: StdioChannel, profile: KernelProfile): Promise<KernelDriver> {
    return new FakeDriver(profile, channel, this.personal, this.onNativeWrite);
  }
}
