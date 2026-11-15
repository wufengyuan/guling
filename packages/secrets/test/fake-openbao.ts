// In-process fake OpenBao over HTTPS (test CA from test-pki.ts) for the client's unit tests (spec 019 design "测试替身"):
// injectable sys/health status, lookup-self status, delays, redirects, error bodies, AppRole TTLs, KV, Transit, static creds.
// Spec 020: aes256-gcm96 keys with datakey/plaintext, decrypt, hmac, rotate, min_decryption_version and metadata (the
// O1–O5 / O9 shapes of T001), a per-request override hook, and AppRole secret_id_ttl / secret_id_num_uses / token_ttl /
// token_max_ttl on a mock clock (stricter than OpenBao for secret_id_ttl, which T001 O10 found to lag by up to ~60 s).
import { createCipheriv, createDecipheriv, createHmac, createPublicKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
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
  /** aes256-gcm96 keys: version → { key, hmacKey, created (s) }; `min` is min_decryption_version. */
  aes: Map<string, FakeAesKey>;
  /** Answers a request before the routes (after the token check) when it returns a response — fault injection. */
  override: ((req: { method: string; path: string; body: unknown }) => { status: number; json?: unknown } | undefined) | undefined;
  /** Mock clock (ms) for AppRole / token TTLs. */
  now: () => number;
  /** AppRoles by name; the default role `guling-test` holds roleId / secretId (no TTLs enforced unless set). */
  approles: Map<string, FakeAppRole>;
  requests: { method: string; path: string; token: string | undefined; body: unknown }[];
  logins: number;
}

export interface FakeAesKey {
  versions: Map<number, { key: Buffer; hmacKey: Buffer; created: number }>;
  min: number;
}

export interface FakeAppRole {
  roleId: string;
  /** Seconds; 0 = no expiry. Checked strictly at login. */
  secretIdTtl: number;
  /** 0 = unlimited. */
  secretIdNumUses: number;
  /** Seconds; undefined = state.loginTtl. */
  tokenTtl: number | undefined;
  /** Seconds; 0 = no maximum. */
  tokenMaxTtl: number;
  /** Tokens expire (403) at their TTL / max TTL on the mock clock; off for the default role (spec 019 tests). */
  enforceTokenTtl: boolean;
  secretIds: Map<string, { accessor: string; issuedAt: number; uses: number }>;
}

interface FakeToken {
  role: string;
  issuedAt: number;
  expiresAt: number;
  maxAt: number;
  enforce: boolean;
}

export interface FakeOpenBao {
  url: string;
  pki: TestPki;
  state: FakeState;
  roleId: string;
  secretId: string;
  addKey(name: string): void;
  rotateKey(name: string): void;
  /** Creates an aes256-gcm96 key (version 1) if absent. */
  addAesKey(name: string): void;
  /** A new AppRole (token TTLs enforced) with one issued secret_id. */
  addAppRole(name: string, opts?: Partial<Pick<FakeAppRole, 'secretIdTtl' | 'secretIdNumUses' | 'tokenTtl' | 'tokenMaxTtl'>>): { roleId: string; secretId: string };
  issueSecretId(role: string): { secretId: string; accessor: string };
  destroySecretId(role: string, accessor: string): void;
  close(): Promise<void>;
}

const aesVersion = () => ({ key: randomBytes(32), hmacKey: randomBytes(32), created: Math.floor(Date.now() / 1000) });
const WRAPPED = /^vault:v([0-9]+):([A-Za-z0-9+/]+={0,2})$/;

const privOf = (k: { privateKey: KeyObject }) => k.privateKey;

const aesEncrypt = (k: FakeAesKey, v: number, plaintext: Buffer) => {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k.versions.get(v)!.key, nonce);
  return `vault:v${v}:${Buffer.concat([nonce, c.update(plaintext), c.final(), c.getAuthTag()]).toString('base64')}`;
};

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
    aes: new Map(),
    override: undefined,
    now: Date.now,
    approles: new Map(),
    requests: [],
    logins: 0,
  };
  state.approles.set('guling-test', { roleId, secretIdTtl: 0, secretIdNumUses: 0, tokenTtl: undefined, tokenMaxTtl: 0, enforceTokenTtl: false, secretIds: new Map([[secretId, { accessor: 'sid-0', issuedAt: Date.now(), uses: 0 }]]) });
  const tokens = new Map<string, FakeToken>();
  let accessorSeq = 0;
  const issueSecretId = (name: string) => {
    const role = state.approles.get(name);
    if (!role) throw new Error(`no AppRole ${name}`);
    const sid = randomBytes(16).toString('hex');
    const accessor = `sid-${++accessorSeq}`;
    role.secretIds.set(sid, { accessor, issuedAt: state.now(), uses: 0 });
    return { secretId: sid, accessor };
  };
  const api: FakeOpenBao = {
    url: '',
    pki,
    state,
    roleId,
    secretId,
    addKey(name) {
      state.transit.set(name, { versions: new Map([[1, privOf(generateKeyPairSync('ed25519'))]]), min: 1 });
    },
    rotateKey(name) {
      const a = state.aes.get(name);
      if (a) return void a.versions.set(Math.max(...a.versions.keys()) + 1, aesVersion());
      const k = state.transit.get(name)!;
      k.versions.set(Math.max(...k.versions.keys()) + 1, privOf(generateKeyPairSync('ed25519')));
    },
    addAesKey(name) {
      if (!state.aes.has(name)) state.aes.set(name, { versions: new Map([[1, aesVersion()]]), min: 1 });
    },
    addAppRole(name, opts = {}) {
      state.approles.set(name, { roleId: randomBytes(8).toString('hex'), secretIdTtl: opts.secretIdTtl ?? 0, secretIdNumUses: opts.secretIdNumUses ?? 0, tokenTtl: opts.tokenTtl, tokenMaxTtl: opts.tokenMaxTtl ?? 0, enforceTokenTtl: true, secretIds: new Map() });
      return { roleId: state.approles.get(name)!.roleId, secretId: issueSecretId(name).secretId };
    },
    issueSecretId,
    destroySecretId(role, accessor) {
      const r = state.approles.get(role);
      for (const [sid, x] of r?.secretIds ?? []) if (x.accessor === accessor) r!.secretIds.delete(sid);
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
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
        const b = (body ?? {}) as { role_id?: string; secret_id?: string };
        const now = state.now();
        const entry = [...state.approles].find(([, r]) => r.roleId === b.role_id);
        const role = entry?.[1];
        const sid = role && typeof b.secret_id === 'string' ? role.secretIds.get(b.secret_id) : undefined;
        if (sid && role && role.secretIdTtl > 0 && now >= sid.issuedAt + role.secretIdTtl * 1000) role.secretIds.delete(b.secret_id!);
        const valid = sid !== undefined && role !== undefined && role.secretIds.has(b.secret_id!);
        if (state.loginStatus !== 200 || !valid) return send(state.loginStatus === 200 ? 400 : state.loginStatus, { errors: ['invalid role or secret ID'] });
        sid.uses++;
        if (role.secretIdNumUses > 0 && sid.uses >= role.secretIdNumUses) role.secretIds.delete(b.secret_id!);
        state.logins++;
        const t = `s.${randomBytes(12).toString('hex')}`;
        const ttl = role.tokenTtl ?? state.loginTtl;
        const maxAt = role.tokenMaxTtl > 0 ? now + role.tokenMaxTtl * 1000 : Number.POSITIVE_INFINITY;
        tokens.set(t, { role: entry![0], issuedAt: now, expiresAt: Math.min(now + ttl * 1000, maxAt), maxAt, enforce: role.enforceTokenTtl });
        return send(200, { auth: { client_token: t, accessor: `acc-${state.logins}`, lease_duration: Math.floor((Math.min(now + ttl * 1000, maxAt) - now) / 1000), renewable: true, policies: [entry![0]] } });
      }
      const tok = token === undefined ? undefined : tokens.get(token);
      if (tok && tok.enforce && state.now() >= tok.expiresAt) tokens.delete(token!);
      if (token === undefined || !tokens.has(token)) return send(403, { errors: ['permission denied'] });
      if (path === 'auth/token/lookup-self') return send(state.lookupStatus, state.lookupStatus === 200 ? { data: { accessor: 'x' } } : { errors: ['permission denied'] });
      if (path === 'auth/token/renew-self') {
        if (state.renewStatus !== 200) return send(state.renewStatus, { errors: ['permission denied'] });
        const now = state.now();
        const role = state.approles.get(tok!.role);
        const ttl = role?.tokenTtl ?? state.loginTtl;
        tok!.expiresAt = Math.min(now + ttl * 1000, tok!.maxAt);
        return send(200, { auth: { lease_duration: state.renewLease ?? Math.floor((tok!.expiresAt - now) / 1000) } });
      }
      const forced = state.override?.({ method: req.method ?? '', path, body });
      if (forced) return send(forced.status, forced.json);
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
      m = /^transit\/datakey\/plaintext\/([^/]+)$/.exec(path);
      if (m && req.method === 'POST') {
        const k = state.aes.get(m[1]!);
        if (!k) return send(400, { errors: ['encryption key not found'] });
        const v = Math.max(...k.versions.keys());
        const dek = randomBytes(((body as { bits?: number } | undefined)?.bits ?? 256) / 8);
        return send(200, { data: { plaintext: dek.toString('base64'), ciphertext: aesEncrypt(k, v, dek), key_version: v } });
      }
      m = /^transit\/decrypt\/([^/]+)$/.exec(path);
      if (m && req.method === 'POST') {
        const k = state.aes.get(m[1]!);
        if (!k) return send(400, { errors: ['encryption key not found'] });
        const w = WRAPPED.exec(String((body as { ciphertext?: unknown } | undefined)?.ciphertext ?? ''));
        const v = Number(w?.[1]);
        if (!w || !k.versions.has(v) || v < k.min) return send(400, { errors: ['invalid ciphertext: no prefix / version'] });
        const blob = Buffer.from(w[2]!, 'base64');
        try {
          const d = createDecipheriv('aes-256-gcm', k.versions.get(v)!.key, blob.subarray(0, 12));
          d.setAuthTag(blob.subarray(blob.length - 16));
          const pt = Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]);
          return send(200, { data: { plaintext: pt.toString('base64') } });
        } catch {
          return send(400, { errors: ['cipher: message authentication failed'] });
        }
      }
      m = /^transit\/hmac\/([^/]+)\/sha2-256$/.exec(path);
      if (m && req.method === 'POST') {
        const k = state.aes.get(m[1]!);
        if (!k) return send(400, { errors: ['encryption key not found'] });
        const b = (body ?? {}) as { input?: string; key_version?: number };
        const v = b.key_version ?? Math.max(...k.versions.keys());
        if (!k.versions.has(v) || v < k.min) return send(400, { errors: ['invalid key version'] });
        const mac = createHmac('sha256', k.versions.get(v)!.hmacKey).update(Buffer.from(b.input ?? '', 'base64')).digest();
        return send(200, { data: { hmac: `vault:v${v}:${mac.toString('base64')}` } });
      }
      m = /^transit\/keys\/([^/]+)\/rotate$/.exec(path);
      if (m && req.method === 'POST') {
        if (!state.aes.has(m[1]!) && !state.transit.has(m[1]!)) return send(400, { errors: ['key not found'] });
        api.rotateKey(m[1]!);
        return send(200, { data: {} });
      }
      m = /^transit\/keys\/([^/]+)\/config$/.exec(path);
      if (m && req.method === 'POST') {
        const k = state.aes.get(m[1]!) ?? state.transit.get(m[1]!);
        if (!k) return send(400, { errors: ['key not found'] });
        const min = (body as { min_decryption_version?: number } | undefined)?.min_decryption_version;
        if (min !== undefined) {
          if (!k.versions.has(min)) return send(400, { errors: ['invalid min_decryption_version'] });
          k.min = min;
        }
        return send(200, { data: {} });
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
      if (m && req.method === 'GET' && state.aes.has(m[1]!)) {
        // O5: metadata only — version → creation time; versions below min_decryption_version are not listed (O9).
        const k = state.aes.get(m[1]!)!;
        const keys: Record<string, number> = {};
        for (const [v, x] of k.versions) if (v >= k.min) keys[String(v)] = x.created;
        return send(200, { data: { name: m[1], type: 'aes256-gcm96', keys, min_decryption_version: k.min, min_encryption_version: 0, latest_version: Math.max(...k.versions.keys()), exportable: false, deletion_allowed: false, supports_encryption: true, supports_decryption: true } });
      }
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
        if ((body as { type?: string } | undefined)?.type === 'aes256-gcm96' && !state.transit.has(m[1]!)) api.addAesKey(m[1]!);
        return send(200, { data: { name: m[1], type: 'aes256-gcm96' } });
      }
      return send(404, { errors: [] });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  api.url = `https://127.0.0.1:${port}`;
  return api;
}
