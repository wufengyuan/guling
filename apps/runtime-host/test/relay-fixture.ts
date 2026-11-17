// Test fixture of the relay (spec 039 AC4): a throwaway development PKI made with openssl, a recording mTLS upstream
// and a relay on Unix sockets in a temporary `up/`. Synthetic data only.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer, Agent, type Server } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { devPki, newStampKey, type DevPki, type StampKey } from '@guling/relay-stamp';
import { InstanceRelays, type RelayConfig, type UpstreamTarget } from '../src/relay/relay.ts';
import { DP_UPSTREAM, MODEL_UPSTREAM, type UpstreamRule } from '../src/relay/upstreams.ts';

export const TMP_ROOT = join(import.meta.dirname, '../../../.tmp');

export type Pki = DevPki;
export const makePki = (dir: string, cn = 'test-ca'): Pki => devPki(dir, cn, 2);

export interface Received {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  clientSan: string | undefined;
}

export interface Upstream {
  url: string;
  received: Received[];
  tlsSessions: number;
  close(): Promise<void>;
}

export async function startUpstream(o: { ca: string; cert: string; key: string; maxVersion?: 'TLSv1.2' | 'TLSv1.3' }): Promise<Upstream> {
  const received: Received[] = [];
  const state = { tlsSessions: 0 };
  const server: Server = createHttpsServer({ ca: o.ca, cert: o.cert, key: o.key, requestCert: true, rejectUnauthorized: true, minVersion: o.maxVersion === 'TLSv1.2' ? 'TLSv1.2' : 'TLSv1.3', maxVersion: o.maxVersion ?? 'TLSv1.3' }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const peer = (req.socket as TLSSocket).getPeerCertificate();
      received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString(), clientSan: peer.subjectaltname });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, n: received.length }));
    });
  });
  server.on('secureConnection', () => state.tlsSessions++);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `https://127.0.0.1:${port}`,
    received,
    get tlsSessions() {
      return state.tlsSessions;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export const INST = 'pi-relay-test';
export const TENANT = '11111111-1111-4111-8111-111111111111';
export const HOST_ID = 'runtime-dsh-p1';
export const SERVERNAME = 'model-gateway.kernel-p1';

export interface RelayRig {
  upDir: string;
  key: StampKey;
  relays: InstanceRelays;
  logs: Record<string, unknown>[];
  agent: Agent;
  close(): Promise<void>;
}

export async function startRelay(o: { dir: string; upstreamUrl: string; ca: string; client: { cert: string; key: string }; servername?: string; rules?: UpstreamRule[]; extra?: Partial<RelayConfig> }): Promise<RelayRig> {
  const upDir = mkdtempSync(join(o.dir, 'up-'));
  const key = newStampKey();
  const logs: Record<string, unknown>[] = [];
  const agent = new Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, ca: o.ca, cert: o.client.cert, key: o.client.key, minVersion: 'TLSv1.3' });
  const upstreams: UpstreamTarget[] = (o.rules ?? [MODEL_UPSTREAM, DP_UPSTREAM]).map((rule) => ({ rule, url: new URL(o.upstreamUrl), servername: o.servername ?? SERVERNAME, agent }));
  const relays = new InstanceRelays({ hostId: HOST_ID, tenantId: TENANT, instanceId: INST, upDir, key, upstreams, log: (e) => logs.push(e), ...o.extra });
  await relays.start();
  return {
    upDir,
    key,
    relays,
    logs,
    agent,
    async close() {
      await relays.close();
      agent.destroy();
      rmSync(upDir, { recursive: true, force: true });
    },
  };
}

/** Writes raw bytes to a relay socket; resolves with every status code seen once the relay closes or `ms` passes. */
export function raw(sock: string, bytes: string, ms = 2500): Promise<{ statuses: number[]; text: string }> {
  return new Promise((resolve) => {
    const s = connect(sock);
    let buf = '';
    const done = () => resolve({ statuses: [...buf.matchAll(/HTTP\/1\.1 (\d{3})[^\r]*\r\n/g)].map((m) => Number(m[1])), text: buf });
    const timer = setTimeout(() => {
      s.destroy();
      done();
    }, ms);
    s.on('data', (d) => (buf += d.toString('latin1')));
    s.on('error', () => undefined);
    s.on('close', () => {
      clearTimeout(timer);
      done();
    });
    s.on('connect', () => s.write(bytes, 'latin1'));
  });
}
