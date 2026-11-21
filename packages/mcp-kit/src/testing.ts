// Test stubs for connector authors and platform tests: a bus-side signer and a one-call connector starter.
import { generateServiceTokenSigner, serviceTokenSignerFromPem, testSuite, type ServiceTokenSigner } from '@guling/crypto';

type TestSigner = ServiceTokenSigner & { exportPem(): { privatePem: string | undefined; publicPem: string } };
import { createConnector, type CallerContext, type ConnectorTool, type RunningConnector } from './connector.ts';

export const BUS_KID = 'data-plane-test';

/** A signer standing in for the tool bus (it holds the private key; connectors get the public half). */
/** The run's suite decides the algorithm (spec 021 T014: EdDSA under intl, SM2SM3 under sm). */
export function testSigner(): TestSigner {
  return generateServiceTokenSigner(testSuite(), BUS_KID);
}

/** Starts a connector on a random local port. */
export async function startTestConnector(name: string, tools: ConnectorTool[], signer = testSigner()): Promise<RunningConnector & { signer: TestSigner }> {
  const { publicPem } = signer.exportPem();
  const running = await createConnector({ name, verifier: serviceTokenSignerFromPem(testSuite(), signer.kid, undefined, publicPem), tools }).listen();
  return { ...running, signer };
}

/** A call token like the bus signs it (60 s, typ connector, bound to `<connector>_<tool>`). */
export function callToken(signer: ServiceTokenSigner, connector: string, tool: string, context: CallerContext): string {
  return signer.sign({ sub: 'data-plane', aud: connector, typ: 'connector', tool: `${connector}_${tool}`, ...context }, 60);
}

export function catalogToken(signer: ServiceTokenSigner, connector: string): string {
  return signer.sign({ sub: 'data-plane', aud: connector, typ: 'catalog' }, 60);
}

/** Raw JSON-RPC over the stateless transport, as the bus calls it. */
export async function rpc(url: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
}
