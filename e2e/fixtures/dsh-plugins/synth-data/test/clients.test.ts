// Spec 044 AC16 (sample unit, T012): the synthetic sample's minimal PostgreSQL client (TLS + SCRAM-SHA-256, simple query)
// and its HTTPS client, against stand-in servers on loopback with a throw-away test CA. Synthetic credentials and data only.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { testPki } from '../../../../../packages/secrets/test/test-pki.ts';
// @ts-expect-error -- plain ES module of the fixture (no type declarations)
import { pgConnect } from '../server/pg.mjs';
// @ts-expect-error -- plain ES module of the fixture (no type declarations)
import { fhirGet } from '../server/fhir.mjs';

const pki = testPki('synth-test-ca');
const leaf = pki.leaf({ cn: 'synth-pg', dns: ['localhost'], ips: ['127.0.0.1'] });
const PASSWORD = `synthetic-${randomBytes(8).toString('hex')}`;
const servers: (Server | HttpsServer)[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const msg = (type: string, payload: Buffer) => Buffer.concat([Buffer.from(type, 'latin1'), int32(payload.length + 4), payload]);
const hmac = (k: Buffer, d: string) => createHmac('sha256', k).update(d).digest();

const field = (name: string) => Buffer.concat([Buffer.from(`${name}\0`), Buffer.alloc(18)]);
const cell = (v: string) => Buffer.concat([int32(Buffer.byteLength(v)), Buffer.from(v)]);
const row = (a: string, b: string) => msg('D', Buffer.concat([Buffer.from([0, 2]), cell(a), cell(b)]));

type Mode = 'ok' | 'no-tls' | 'md5' | 'bad-signature';
/** A stand-in PostgreSQL server: SSLRequest → TLS, SCRAM-SHA-256 (RFC 7677) with `PASSWORD`, one simple query answer. */
function pgServer(mode: Mode): Promise<number> {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(PASSWORD, salt, iterations, 32, 'sha256');
  const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const server = createServer((raw: Socket) => {
    raw.once('data', (first) => {
      if (first.readInt32BE(4) !== 80877103) return void raw.destroy();
      if (mode === 'no-tls') return void raw.end(Buffer.from('N'));
      raw.write(Buffer.from('S'));
      const tls = new TLSSocket(raw, { isServer: true, secureContext: createSecureContext({ key: leaf.keyPem, cert: leaf.certPem }) });
      let buf = Buffer.alloc(0);
      let started = false;
      let clientFirstBare = '';
      let serverFirst = '';
      tls.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (!started) {
            if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
            buf = buf.subarray(buf.readInt32BE(0));
            started = true;
            if (mode === 'md5') tls.write(msg('R', Buffer.concat([int32(5), randomBytes(4)])));
            else tls.write(msg('R', Buffer.concat([int32(10), Buffer.from('SCRAM-SHA-256\0\0')])));
            continue;
          }
          if (buf.length < 5 || buf.length < buf.readInt32BE(1) + 1) return;
          const type = String.fromCharCode(buf[0]!);
          const body = buf.subarray(5, buf.readInt32BE(1) + 1);
          buf = buf.subarray(buf.readInt32BE(1) + 1);
          if (type === 'p' && clientFirstBare === '') {
            const end = body.indexOf(0);
            const data = body.subarray(end + 5).toString('utf8');
            clientFirstBare = data.replace(/^n,,/, '');
            const nonce = /r=([^,]+)/.exec(clientFirstBare)![1]!;
            serverFirst = `r=${nonce}${randomBytes(12).toString('base64')},s=${salt.toString('base64')},i=${iterations}`;
            tls.write(msg('R', Buffer.concat([int32(11), Buffer.from(serverFirst)])));
          } else if (type === 'p') {
            const final = body.toString('utf8');
            const withoutProof = final.replace(/,p=.*$/, '');
            const proof = Buffer.from(/p=([^,]+)$/.exec(final)![1]!, 'base64');
            const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
            const sig = hmac(storedKey, authMessage);
            const clientKey = Buffer.from(proof.map((b, i) => b ^ sig[i]!));
            if (!createHash('sha256').update(clientKey).digest().equals(storedKey)) {
              tls.end(msg('E', Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed\0\0')));
              return;
            }
            const serverSig = mode === 'bad-signature' ? randomBytes(32) : hmac(hmac(salted, 'Server Key'), authMessage);
            tls.write(Buffer.concat([msg('R', Buffer.concat([int32(12), Buffer.from(`v=${serverSig.toString('base64')}`)])), msg('R', int32(0)), msg('Z', Buffer.from('I'))]));
          } else if (type === 'Q') {
            tls.write(Buffer.concat([msg('T', Buffer.concat([Buffer.from([0, 2]), field('ward'), field('count')])), row('W1', '7'), row('W2', '13'), msg('C', Buffer.from('SELECT 2\0')), msg('Z', Buffer.from('I'))]));
          } else if (type === 'X') tls.end();
        }
      });
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}
const connectTo = (port: number, password = PASSWORD) => pgConnect({ host: '127.0.0.1', servername: 'localhost', port, user: 'synth_ro', database: 'synth', password, ca: pki.ca.certPem, timeoutMs: 5000 });

describe('AC16 合成样例的最小客户端（替身服务器）', () => {
  it('REQ-DP-009 最小 PostgreSQL 客户端以 TLS 与 SCRAM 连接合成数据源', async () => {
    const db = await connectTo(await pgServer('ok'));
    const r = await db.query('select ward, count(*) from patients group by ward');
    db.close();
    expect(r).toEqual({ fields: ['ward', 'count'], rows: [{ ward: 'W1', count: '7' }, { ward: 'W2', count: '13' }] });
  });

  it('REQ-DP-009 最小 PostgreSQL 客户端在拒绝 TLS、非 SCRAM、口令错误与服务器签名不符时失败', async () => {
    await expect(connectTo(await pgServer('no-tls'))).rejects.toMatchObject({ code: 'tls' });
    await expect(connectTo(await pgServer('md5'))).rejects.toMatchObject({ code: 'auth' });
    await expect(connectTo(await pgServer('ok'), 'synthetic-wrong-password')).rejects.toMatchObject({ code: 'server' });
    await expect(connectTo(await pgServer('bad-signature'))).rejects.toMatchObject({ code: 'auth' });
    // A certificate the client does not trust: the TLS handshake fails (no CA given → system roots only).
    const port = await pgServer('ok');
    await expect(pgConnect({ host: '127.0.0.1', servername: 'localhost', port, user: 'synth_ro', database: 'synth', password: PASSWORD, timeoutMs: 5000 })).rejects.toBeDefined();
  });

  it('REQ-DP-009 HTTPS 客户端带令牌取回 JSON，从不跟随重定向', async () => {
    const seen: (string | undefined)[] = [];
    const server = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
      seen.push(req.headers.authorization);
      if (req.url?.startsWith('/fhir/redirect')) return void res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' }).end();
      res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'Bundle', total: 0, entry: [] }));
    });
    servers.push(server);
    const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
    const baseUrl = `https://localhost:${port}/fhir`;
    expect(await fhirGet(baseUrl, 'Observation?subject=Patient/P0001', { token: 'synthetic-token-0001', ca: pki.ca.certPem })).toEqual({ resourceType: 'Bundle', total: 0, entry: [] });
    expect(seen).toEqual(['Bearer synthetic-token-0001']);
    await expect(fhirGet(baseUrl, 'redirect', { ca: pki.ca.certPem })).rejects.toMatchObject({ code: 'redirect' });
    await expect(fhirGet(`http://localhost:${port}/fhir`, 'x', {})).rejects.toMatchObject({ code: 'config' });
  });
});
