// Spec 038 design 5 (AC9, AC11): calls a plugin tool on its runner. In order: argument check (≤ 16 KiB, no handle-shaped
// values), one call per runner at a time, a per-call token (aud = plugin uuid, bound to runner, bundle, tenant and
// tool, 60 s), the call (no redirects, streamed 256 KiB limit, 15 s), the supervisor's verify after every call (not
// clean or another instance → out of the catalog; the server's poll recycles it), then the result check (identifier
// rules and the token itself). Refusals carry fixed texts; nothing the plugin said reaches logs or audit.
import { pluginArgsProblem, pluginResultProblem, ToolCallRefusal, type AuditSink, type ConnectorClaims, type ConnectorResult, type SupervisorClient, type ToolDescriptor } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';
import type { PluginCatalog } from './plugin-catalog.ts';
import { RpcError } from './rpc.ts';

export const PLUGIN_TEXT = {
  unavailable: '插件暂不可用',
  busy: '插件繁忙，请稍后再试',
  tooLarge: '插件返回内容过大',
  handleArgs: '插件参数不能包含句柄',
  blocked: '插件返回了不允许的内容，已拦截',
  trialGone: '插件暂不可用，请重新开始试跑',
} as const;

export const PLUGIN_CALL_TIMEOUT_MS = 15_000;
export const PLUGIN_RESPONSE_LIMIT = 256 * 1024;

type Rpc = (url: string, token: string, method: string, params: Record<string, unknown>, timeoutMs: number, limitBytes: number, signal?: AbortSignal) => Promise<unknown>;

export class PluginInvoker {
  private readonly catalog: PluginCatalog;
  private readonly signer: ServiceTokenSigner;
  private readonly rpc: Rpc;
  private readonly supervisors: ReadonlyMap<string, SupervisorClient>;
  private readonly audit: AuditSink;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly timeoutMs: number;

  constructor(deps: { catalog: PluginCatalog; signer: ServiceTokenSigner; rpc: Rpc; supervisors: ReadonlyMap<string, SupervisorClient>; audit: AuditSink; log?: (e: Record<string, unknown>) => void; timeoutMs?: number }) {
    this.catalog = deps.catalog;
    this.signer = deps.signer;
    this.rpc = deps.rpc;
    this.supervisors = deps.supervisors;
    this.audit = deps.audit;
    this.log = deps.log ?? (() => undefined);
    this.timeoutMs = deps.timeoutMs ?? PLUGIN_CALL_TIMEOUT_MS;
  }

  private async auditQuietly(type: string, claims: ConnectorClaims, after: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.record({ type, tenantId: claims.tenantId, actor: claims.memberId, target: claims.sessionId, after });
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', auditType: type, tenantId: claims.tenantId });
      throw new ToolCallRefusal('服务暂不可用');
    }
  }

  async call(tool: ToolDescriptor, args: Record<string, unknown>, claims: ConnectorClaims): Promise<ConnectorResult> {
    const ref = tool.plugin;
    if (ref === undefined) throw new Error('not a plugin tool');
    // The entry must belong to the caller's tenant and space (defence in depth: entries() already scopes them).
    if (ref.tenantId !== claims.tenantId || ref.spaceId !== claims.spaceId) throw new ToolCallRefusal(PLUGIN_TEXT.unavailable);
    const base = { tool: tool.name, runnerId: ref.runnerId, plugin: { id: ref.pluginId, ...(ref.draftId ? { draftId: ref.draftId } : {}), ...(ref.versionId ? { versionId: ref.versionId } : {}), bundleHash: ref.bundleHash }, ...(ref.trial ? { trial: true } : {}) };
    // 1. Arguments.
    const argsProblem = pluginArgsProblem(args);
    if (argsProblem !== undefined) {
      await this.auditQuietly('tool.plugin-args-blocked', claims, { ...base, reason: argsProblem });
      throw new ToolCallRefusal(argsProblem === 'plugin-args-handle' ? PLUGIN_TEXT.handleArgs : '插件参数过大');
    }
    const live = this.catalog.live(ref.runnerId);
    if (live === undefined || live.assignment.bundleHash !== ref.bundleHash || live.assignment.pluginId !== ref.pluginId) {
      await this.auditQuietly('tool.plugin-unavailable', claims, { ...base, reason: 'not-in-catalog' });
      throw new ToolCallRefusal(ref.trial ? PLUGIN_TEXT.trialGone : PLUGIN_TEXT.unavailable);
    }
    // 2. One call per runner (PLUGIN_INFLIGHT = 1): the supervisor's baseline between calls is strict.
    if (this.catalog.inflightCount(ref.runnerId) > 0) throw new ToolCallRefusal(PLUGIN_TEXT.busy);
    const abort = this.catalog.begin(ref.runnerId);
    if (abort === undefined) throw new ToolCallRefusal(PLUGIN_TEXT.unavailable);
    let token = '';
    try {
      // 3. Per-call token; never given to the sandbox (the runner verifies it).
      token = this.signer.sign({ sub: 'data-plane', aud: ref.pluginId, typ: 'connector', runner: ref.runnerId, bundle: ref.bundleHash, ...claims }, 60);
      let raw: unknown;
      let failure: unknown;
      let verified = false;
      try {
        raw = await this.rpc(live.url, token, 'tools/call', { name: tool.tool, arguments: args }, this.timeoutMs, PLUGIN_RESPONSE_LIMIT, abort.signal);
      } catch (error) {
        failure = error;
      } finally {
        // 4b. Always, before any audit (independent review L1): an audit failure can never skip the supervisor's
        // verify or the durable anomaly mark.
        verified = await this.verifyAfter(ref.runnerId, live.assignment.runnerInstance, claims.tenantId);
      }
      if (failure !== undefined) {
        const tooLarge = failure instanceof RpcError && failure.reason === 'too-large';
        await this.auditQuietly('tool.plugin-unavailable', claims, { ...base, reason: tooLarge ? 'too-large' : 'call-failed' });
        throw new ToolCallRefusal(tooLarge ? PLUGIN_TEXT.tooLarge : PLUGIN_TEXT.unavailable);
      }
      if (!verified) {
        await this.auditQuietly('tool.plugin-unavailable', claims, { ...base, reason: 'verify-failed' });
        throw new ToolCallRefusal(PLUGIN_TEXT.unavailable);
      }
      const result = raw as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
      // 5. Identifier rules and the token: the whole result is blocked (rule name only in the audit).
      const rule = pluginResultProblem(result, token);
      if (rule !== undefined) {
        await this.auditQuietly('tool.plugin-result-blocked', claims, { ...base, rule });
        throw new ToolCallRefusal(PLUGIN_TEXT.blocked);
      }
      const text = (result.content ?? []).map((c) => c.text ?? '').join('');
      return { text, ...(result.structuredContent !== undefined && result.isError !== true ? { structured: result.structuredContent } : {}), ...(result.isError === true ? { isError: true } : {}) };
    } finally {
      this.catalog.end(ref.runnerId, abort);
    }
  }

  /** True when the supervisor answers clean on the assignment's instance; otherwise the runner leaves the catalog. */
  private async verifyAfter(runnerId: string, expected: string | null, tenantId: string): Promise<boolean> {
    const s = this.supervisors.get(runnerId);
    let reason: string | undefined;
    if (s === undefined) reason = 'no-supervisor';
    else {
      try {
        const v = await s.verify();
        if (!v.clean) reason = 'residue';
        else if (expected === null || v.runnerInstance !== expected) reason = 'instance-changed';
      } catch {
        reason = 'supervisor-unreachable';
      }
    }
    if (reason === undefined) return true;
    await this.catalog.anomaly(runnerId);
    this.log({ level: 'alert', event: 'plugin.runner-anomaly', tenantId, runnerId, reason });
    return false;
  }
}

/** Routes plugin tools to the plugin invoker and everything else to the operator connectors. */
export function routingInvoker(connectors: { call(c: string, t: string, a: Record<string, unknown>, claims: ConnectorClaims): Promise<ConnectorResult> }, plugins: PluginInvoker | undefined) {
  return {
    call(connector: string, tool: string, args: Record<string, unknown>, claims: ConnectorClaims, descriptor?: ToolDescriptor): Promise<ConnectorResult> {
      if (descriptor?.plugin !== undefined) {
        if (plugins === undefined) return Promise.reject(new ToolCallRefusal(PLUGIN_TEXT.unavailable));
        return plugins.call(descriptor, args, claims);
      }
      // A plugin-namespace name without a plugin entry never reaches an operator connector.
      if (connector.startsWith('p-')) return Promise.reject(new ToolCallRefusal(PLUGIN_TEXT.unavailable));
      return connectors.call(connector, tool, args, claims);
    },
  };
}
