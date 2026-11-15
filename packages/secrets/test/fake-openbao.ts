// In-process fake OpenBao over HTTPS (test CA from test-pki.ts) for the client's unit tests (spec 019 design "测试替身"):
// injectable sys/health status, lookup-self status, delays, redirects, error bodies, AppRole TTLs, KV, Transit, static creds.
import { createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { testPki, type TestPki } from './test-pki.ts';

export interface FakeState {
  health: number;
  lookupStatus: number;
  renewStatus: number;
  /** lease_duration returned by renew-self (default: the login TTL). */
  renewLease: number | undefined;
  loginTtl: number;
  loginStatus: number;
  delayMs: number;
  redirect: boolean;
  /** Return 500 with a body for every non-health request. */
  failAll: boolean;
  kv: Map<string, Record<string, string>>;
  creds: Map<string, string>;
  transit: Map<string, { versions: Map<number, KeyObject>; min: number }>;
  tenantKeys: Set<string>;
  requests: { method: string; path: string; token: string | undefined; body: unknown }[];
  logins: number;
}

export interface FakeOpenBao {
  url: string;
  pki: TestPki;
  state: FakeState;
  roleId: string;
  secretId: string;
  addKey(name: string): void;
  rotateKey(name: string): void;
  close(): Promise<void>;
}

const privOf = (k: { privateKey: KeyObject }) => k.privateKey;

export async function startFakeOpenBao(): Promise<FakeOpenBao> {
  const pki = testPki('fake-openbao-ca');
  const leaf = pki.leaf({ ips: ['127.0.0.1'], cn: 'fake-openbao' });
  const roleId = randomBytes(8).toString('hex');
  const secretId = randomBytes(16).toString('hex');
  const state: FakeState = {
    health: 200,
    lookupStatus: 200,
    renewStatus: 200,
    renewLease: undefined,
    loginTtl: 3600,
    loginStatus: 200,
    delayMs: 0,
    redirect: false,
    failAll: false,
    kv: new Map(),
    creds: new Map(),
    transit: new Map(),
    tenantKeys: new Set(),
    requests: [],
    logins: 0,
  };
  const tokens = new Set<string>();
  const server = https.createServer({ cert: leaf.certPem, key: leaf.keyPem, minVersion: 'TLSv1.3' }, (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '').replace(/^\/v1\//, '');
      const token = req.headers['x-vault-token'] as string | undefined;
      let body: unknown;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = undefined;
      }
      state.requests.push({ method: req.method ?? '', path, token, body });
      const send = (status: number, json?: unknown) =>
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(json === undefined ? '' : JSON.stringify(json));
        }, state.delayMs);
      if (state.redirect) {
        res.writeHead(307, { location: 'https://127.0.0.1:1/' });
        res.end();
        return;
      }
      if (path.startsWith('sys/health')) return send(state.health, { initialized: state.health !== 501, sealed: state.health === 503 });
      if (state.failAll) return send(500, { errors: ['internal error'] });
      if (path === 'auth/approle/login') {
        const b = body as { role_id?: string; secret_id?: string };
        if (state.loginStatus !== 200 || b.role_id !== roleId || b.secret_id !== secretId) return send(state.loginStatus === 200 ? 400 : state.loginStatus, { errors: ['invalid role or secret ID'] });
        state.logins++;
        const t = `s.${randomBytes(12).toString('hex')}`;
        tokens.add(t);
        return send(200, { auth: { client_token: t, accessor: `acc-${state.logins}`, lease_duration: state.loginTtl, renewable: true, policies: ['guling-test'] } });
      }
      if (token === undefined || !tokens.has(token)) return send(403, { errors: ['permission denied'] });
      if (path === 'auth/token/lookup-self') return send(state.lookupStatus, state.lookupStatus === 200 ? { data: { accessor: 'x' } } : { errors: ['permission denied'] });
      if (path === 'auth/token/renew-self') return send(state.renewStatus, state.renewStatus === 200 ? { auth: { lease_duration: state.renewLease ?? state.loginTtl } } : { errors: ['permission denied'] });
      let m = /^(platform|kv)\/data\/(.+)$/.exec(path);
      if (m && req.method === 'GET') {
        const v = state.kv.get(`${m[1]}/${m[2]}`);
        return v ? send(200, { data: { data: v, metadata: { version: 1 } } }) : send(404, { errors: [] });
      }
      m = /^database\/static-creds\/(.+)$/.exec(path);
      if (m) {
        const p = state.creds.get(m[1]!);
        return p ? send(200, { data: { username: m[1], password: p, ttl: 1000 } }) : send(400, { errors: ['unknown role'] });
      }
      m = /^transit\/sign\/(.+)$/.exec(path);
      if (m) {
        const k = state.transit.get(m[1]!);
        if (!k) return send(400, { errors: ['signing key not found'] });
        const wanted = (body as { key_version?: number }).key_version;
        const v = wanted ?? Math.max(...k.versions.keys());
        if (!k.versions.has(v) || v < k.min) return send(400, { errors: ['requested version is not available'] });
        const sig = sign(null, Buffer.from((body as { input: string }).input, 'base64'), k.versions.get(v)!);
        return send(200, { data: { signature: `vault:v${v}:${sig.toString('base64')}`, key_version: v } });
      }
      m = /^transit\/keys\/([^/]+)$/.exec(path);
      if (m && req.method === 'GET') {
        const k = state.transit.get(m[1]!);
        if (!k) return send(404, { errors: [] });
        const keys: Record<string, { public_key: string }> = {};
        for (const [v, pk] of k.versions) {
          if (v < k.min) continue;
          const spki = createPublicKey(pk).export({ type: 'spki', format: 'der' });
          keys[String(v)] = { public_key: spki.subarray(spki.length - 32).toString('base64') };
        }
        return send(200, { data: { type: 'ed25519', keys, min_decryption_version: k.min, latest_version: Math.max(...k.versions.keys()) } });
      }
      if (m && req.method === 'POST') {
        state.tenantKeys.add(m[1]!);
        return send(200, { data: { name: m[1], type: 'aes256-gcm96' } });
      }
      return send(404, { errors: [] });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://127.0.0.1:${port}`,
    pki,
    state,
    roleId,
    secretId,
    addKey(name) {
      state.transit.set(name, { versions: new Map([[1, privOf(generateKeyPairSync('ed25519'))]]), min: 1 });
    },
    rotateKey(name) {
      const k = state.transit.get(name)!;
      k.versions.set(Math.max(...k.versions.keys()) + 1, privOf(generateKeyPairSync('ed25519')));
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
