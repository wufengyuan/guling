// Calls connectors with a per-call service token (spec 010 AC6): 60 s, audience = connector, typ connector.
import type { ConnectorClaims, ConnectorInvoker, ConnectorResult } from '@guling/core';
import type { Ed25519TokenSigner } from '@guling/crypto';
import type { RegistryCatalog } from './catalog.ts';
import { mcpRpc } from './rpc.ts';

export class HttpConnectorInvoker implements ConnectorInvoker {
  private readonly catalog: RegistryCatalog;
  private readonly signer: Ed25519TokenSigner;
  private readonly timeoutMs: number;
  constructor(deps: { catalog: RegistryCatalog; signer: Ed25519TokenSigner; timeoutMs?: number }) {
    this.catalog = deps.catalog;
    this.signer = deps.signer;
    this.timeoutMs = deps.timeoutMs ?? 30_000;
  }

  async call(connector: string, tool: string, args: Record<string, unknown>, claims: ConnectorClaims): Promise<ConnectorResult> {
    const url = this.catalog.urlOf(connector);
    if (url === undefined) throw new Error(`unknown connector ${connector}`);
    // The session credential never leaves the data plane; the connector gets only these claims.
    const token = this.signer.sign({ sub: 'data-plane', aud: connector, typ: 'connector', ...claims }, 60);
    const result = (await mcpRpc(url, token, 'tools/call', { name: tool, arguments: args }, this.timeoutMs)) as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
    const text = (result.content ?? []).map((c) => c.text ?? '').join('');
    return { text, ...(result.structuredContent !== undefined && result.isError !== true ? { structured: result.structuredContent } : {}), ...(result.isError === true ? { isError: true } : {}) };
  }
}
