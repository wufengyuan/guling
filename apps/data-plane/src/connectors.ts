// Calls connectors with a per-call service token (spec 010 AC6): 60 s, audience = connector, typ connector.
import { CONNECTOR_ERROR_CODE, SOURCE_ROLES, type ConnectorClaims, type ConnectorInvoker, type ConnectorResult } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';
import type { RegistryCatalog } from './catalog.ts';
import { mcpRpc } from './rpc.ts';

export class HttpConnectorInvoker implements ConnectorInvoker {
  private readonly catalog: RegistryCatalog;
  private readonly signer: ServiceTokenSigner;
  private readonly timeoutMs: number;
  constructor(deps: { catalog: RegistryCatalog; signer: ServiceTokenSigner; timeoutMs?: number }) {
    this.catalog = deps.catalog;
    this.signer = deps.signer;
    this.timeoutMs = deps.timeoutMs ?? 30_000;
  }

  async call(connector: string, tool: string, args: Record<string, unknown>, claims: ConnectorClaims): Promise<ConnectorResult> {
    const url = this.catalog.urlOf(connector);
    if (url === undefined) throw new Error(`unknown connector ${connector}`);
    // The session credential never leaves the data plane; the connector gets only these claims.
    const token = this.signer.sign({ sub: 'data-plane', aud: connector, typ: 'connector', ...claims }, 60);
    const result = (await mcpRpc(url, token, 'tools/call', { name: tool, arguments: args }, this.timeoutMs)) as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean; _meta?: { guling?: { errorCode?: unknown; sourceRole?: unknown } } };
    const text = (result.content ?? []).map((c) => c.text ?? '').join('');
    // Spec 027 AC6 / AC10: result metadata, checked here; anything else is dropped (the PEP then refuses where required).
    const meta = result._meta?.guling;
    const errorCode = typeof meta?.errorCode === 'string' && CONNECTOR_ERROR_CODE.test(meta.errorCode) ? meta.errorCode : undefined;
    const sourceRole = (SOURCE_ROLES as readonly unknown[]).includes(meta?.sourceRole) ? (meta!.sourceRole as string) : undefined;
    return {
      text,
      ...(result.structuredContent !== undefined && result.isError !== true ? { structured: result.structuredContent } : {}),
      ...(result.isError === true ? { isError: true } : {}),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(sourceRole === undefined ? {} : { sourceRole }),
    };
  }
}
