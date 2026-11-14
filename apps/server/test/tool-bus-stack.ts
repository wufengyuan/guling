// Tests that exercise `guling` tools run the real tool bus: the server's internal API plus an in-process data plane
// (spec 010). Each test gets its own key pairs and ports.
import { randomBytes } from 'node:crypto';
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

export const busPorts = async (): Promise<BusPorts> => ({ mcp: await freePort(), dataPlaneInternal: await freePort(), serverInternal: await freePort() });

/** The RuntimeConfig fields that point the server at the bus. */
/** Instance-bound model credentials in tests: the scripted model ignores them (spec 013). */
export const MODEL_TOKEN_KEY = randomBytes(32);

export const busRuntime = (keys: BusKeys, ports: BusPorts) => ({
  toolBusUrl: `http://127.0.0.1:${ports.mcp}/mcp`,
  dataPlaneInternalUrl: `http://127.0.0.1:${ports.dataPlaneInternal}`,
  serverSigningKeyPem: keys.server.privatePem,
  dataPlanePublicKeyPem: keys.dataPlane.publicPem,
  modelTokenKey: MODEL_TOKEN_KEY,
});

export async function startBus(deps: ServerDeps, keys: BusKeys, ports: BusPorts, connectors: { name: string; url: string }[] = []) {
  const internal: FastifyInstance = await buildInternalApp(deps, { logLevel: 'silent' });
  await internal.listen({ port: ports.serverInternal, host: '127.0.0.1' });
  const dp = composeDataPlane({
    db: { appUrl: localDbConfig().appUrl },
    serverInternalUrl: `http://127.0.0.1:${ports.serverInternal}`,
    connectors,
    signingKeyPem: keys.dataPlane.privatePem,
    serverPublicKeyPem: keys.server.publicPem,
    mcp: { host: '127.0.0.1', port: ports.mcp },
    internal: { host: '127.0.0.1', port: ports.dataPlaneInternal },
    // The compose database has the local stack's key fingerprint registered: use the same key (spec 012).
    handleMasterKey: localHandleMasterKey(),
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
