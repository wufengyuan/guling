// Calls the server's internal API (spec 010, ADR-0018) with internal service tokens (aud guling-server).
import { GatewayRefusal, type ApprovalGateway, type CredentialContext, type DecisionEvents, type PepDecisionPayload } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';

export class ServerGateway implements ApprovalGateway, DecisionEvents {
  private readonly baseUrl: string;
  private readonly signer: ServiceTokenSigner;
  constructor(deps: { baseUrl: string; signer: ServiceTokenSigner }) {
    this.baseUrl = deps.baseUrl.replace(/\/+$/, '');
    this.signer = deps.signer;
  }

  private async post(path: string, body: unknown, timeoutMs = 10_000): Promise<Response> {
    const token = this.signer.sign({ sub: 'data-plane', aud: 'guling-server', typ: 'internal', jti: crypto.randomUUID() }, 60);
    return fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async approval(body: unknown): Promise<void> {
    const res = await this.post('/internal/v1/approvals', body);
    if (res.status === 201) return;
    const err = (await res.json().catch(() => ({}))) as { message?: string };
    if ([400, 403, 409, 429].includes(res.status)) throw new GatewayRefusal(res.status === 409 ? 400 : res.status, err.message ?? '请求被拒绝');
    throw new Error(`server internal HTTP ${res.status}`);
  }

  ask(approvalId: string, context: CredentialContext, input: { question: string; options?: string[] }): Promise<void> {
    return this.approval({ approvalId, context, kind: 'question', ...input });
  }

  requestWrite(approvalId: string, context: CredentialContext, input: { connector: string; tool: string; title: string; args: Record<string, unknown> }): Promise<void> {
    return this.approval({ approvalId, context, kind: 'write', ...input });
  }

  async withdraw(tenantId: string, approvalId: string): Promise<void> {
    const res = await this.post(`/internal/v1/approvals/${approvalId}/withdraw`, { tenantId });
    if (res.status !== 204) throw new Error(`server internal HTTP ${res.status}`);
  }

  async emit(tenantId: string, sessionId: string, payload: PepDecisionPayload): Promise<void> {
    const res = await this.post('/internal/v1/events', { tenantId, sessionId, type: 'pep.decision', payload }, 5_000);
    if (res.status !== 204) throw new Error(`server internal HTTP ${res.status}`);
  }
}
