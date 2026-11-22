// Tests that exercise `guling` tools run the real tool bus: the server's internal API plus an in-process data plane
// (spec 010). Each test gets its own key pairs and ports.
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { Ed25519TokenSigner } from '@guling/crypto';
import { composeDataPlane } from '@guling/data-plane';
import { localDbConfig, localHandleMasterKey } from '@guling/db/local';
import type { ServerDeps } from '../src/context.ts';
import { buildInternalApp } from '../src/internal.ts';

export interface BusKeys {
  server: { privatePem: string; publicPem: string };
  dataPlane: { privatePem: string; publicPem: string };
}
export interface BusPorts {
  mcp: number;
  /** Spec 038 design 8: the data plane's kernel-np MCP listener (trial instances). */
  mcpNonprod: number;
  dataPlaneInternal: number;
  serverInternal: number;
}

const pem = (s: Ed25519TokenSigner) => {
  const { privatePem, publicPem } = s.exportPem();
  return { privatePem: privatePem!, publicPem };
};
export const testKeys = (): BusKeys => ({ server: pem(Ed25519TokenSigner.generate('server')), dataPlane: pem(Ed25519TokenSigner.generate('data-plane')) });

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as { port: number };
  await new Promise((r) => s.close(r));
  return port;
}

export const busPorts = async (): Promise<BusPorts> => ({ mcp: await freePort(), mcpNonprod: await freePort(), dataPlaneInternal: await freePort(), serverInternal: await freePort() });

/** The RuntimeConfig fields that point the server at the bus. */
/**
 * Instance-bound model credentials in tests (spec 019 v3): a local Ed25519 key standing in for Transit
 * `guling-model-token` version 1. The scripted model ignores them; the gateway verifies them with `MODEL_TOKEN_PUBLIC`.
 */
const modelTokenPair = generateKeyPairSync('ed25519');
export const MODEL_TOKEN_PRIVATE = modelTokenPair.privateKey;
export const MODEL_TOKEN_PUBLIC = (v: number) => (v === 1 ? modelTokenPair.publicKey : undefined);
export const testModelTokens = {
  sign: async (message: Uint8Array) => ({ version: 1, signature: sign(null, message, MODEL_TOKEN_PRIVATE) }),
  publicKey: MODEL_TOKEN_PUBLIC,
};

export const busRuntime = (keys: BusKeys, ports: BusPorts) => ({
  toolBusUrl: `http://127.0.0.1:${ports.mcp}/mcp`,
  dataPlaneInternalUrl: `http://127.0.0.1:${ports.dataPlaneInternal}`,
  serverSigningKeyPem: keys.server.privatePem,
  dataPlanePublicKeyPem: keys.dataPlane.publicPem,
  modelTokens: testModelTokens,
});

export async function startBus(deps: ServerDeps, keys: BusKeys, ports: BusPorts, connectors: { name: string; url: string; domain?: 'in-domain' | 'external' }[] = [], options: { backends?: ReadonlyMap<string, { egress: boolean }> } = {}) {
  const internal: FastifyInstance = await buildInternalApp(deps, { logLevel: 'silent' });
  await internal.listen({ port: ports.serverInternal, host: '127.0.0.1' });
  const dp = composeDataPlane({
    db: { appUrl: localDbConfig('guling_dataplane').appUrl },
    serverInternalUrl: `http://127.0.0.1:${ports.serverInternal}`,
    connectors,
    signingKeyPem: keys.dataPlane.privatePem,
    serverPublicKeyPem: keys.server.publicPem,
    mcp: { host: '127.0.0.1', port: ports.mcp },
    mcpNonprod: { host: '127.0.0.1', port: ports.mcpNonprod },
    internal: { host: '127.0.0.1', port: ports.dataPlaneInternal },
    // The compose database has the local stack's key fingerprint registered: use the same key (spec 012).
    handleMasterKey: localHandleMasterKey(),
    // Spec 024 AC6: the deployment's backends (tests that exercise executors pass them; otherwise every catalog model may leave the domain).
    ...(options.backends === undefined ? {} : { backends: options.backends }),
  });
  await dp.start();
  return {
    dp,
    internal,
    async close() {
      await dp.close();
      await internal.close();
    },
  };
}
