// Listener class check of the tool bus (spec 038 design 5 and 8, ADR-0043): the data plane has one MCP listener on the
// kernel network (space instances) and one on kernel-np (trial instances on the non-production runtime host). After the
// credential is resolved and before the PDP, the credential's instance class (`kernel_instances.trial`, from
// auth_tool_context) must equal the listener's; otherwise the call fails with "身份校验失败", is alerted and audited as
// `tool.identity-mismatch { kind: 'listener' }`.
import { auditOrAlert, type AuditSink, type ToolContext, type ToolContextSource } from '@guling/core';

export type ListenerClass = 'production' | 'nonprod' | 'personal' | 'authoring';

/**
 * Wraps the bus's context source for one listener: a context of the other class (or of unknown class) is treated as
 * an unknown credential — the bus then answers "身份校验失败" (tools/call) or an empty list (tools/list).
 */
export function listenerContexts(inner: ToolContextSource, listener: ListenerClass, audit: AuditSink, log: (e: Record<string, unknown>) => void): ToolContextSource {
  return {
    async lookup(credentialHash: string): Promise<ToolContext | undefined> {
      const found = await inner.lookup(credentialHash);
      if (found === undefined) return undefined;
      // Spec 039: personal credentials only on the personal listener, and only personal credentials there.
      // Spec 043 AC2: authoring credentials only on the authoring listener (kernel-pn1), and only those there.
      const instanceClass: ListenerClass | undefined = found.instanceClass === 'personal' ? 'personal' : found.instanceClass === 'authoring' ? 'authoring' : found.instanceTrial === true ? 'nonprod' : found.instanceTrial === false ? 'production' : undefined;
      if (instanceClass === listener) return found;
      const { ctx } = found;
      log({ level: 'alert', event: 'tool.identity-mismatch', kind: 'listener', tenantId: ctx.tenantId, instanceId: ctx.instanceId, listener, instanceClass: instanceClass ?? 'unknown' });
      // The call is refused whatever happens to the audit write (a failed write only alerts).
      await auditOrAlert(audit, { type: 'tool.identity-mismatch', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { kind: 'listener', listener, instanceClass: instanceClass ?? 'unknown' } }, log);
      return undefined;
    },
  };
}
