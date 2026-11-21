// Minimal PostgreSQL client (spec 044 AC16): simple query protocol only, TLS required (SSLRequest, the server name is
// verified against the trusted CAs, NODE_EXTRA_CA_CERTS included), SCRAM-SHA-256 only, text results only. Node built-ins
// only, so the sample has no third-party dependency. Synthetic data only.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const MAX_MESSAGE = 4 * 1024 * 1024;

export class PgError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const int32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const message = (type, payload) => Buffer.concat([Buffer.from(type, 'latin1'), int32(payload.length + 4), payload]);
const cstr = (s) => Buffer.from(`${s}\0`, 'utf8');

/** Reads backend messages from a socket: `next()` resolves to `{ type, body }`. */
function reader(socket) {
  let buf = Buffer.alloc(0);
  const waiting = [];
  let failure;
  const pump = () => {
    while (waiting.length > 0) {
      if (failure) return void waiting.shift().reject(failure);
      if (buf.length < 5) return;
      const len = buf.readInt32BE(1);
      if (len < 4 || len > MAX_MESSAGE) {
        failure = new PgError('protocol', 'bad message length');
        continue;
      }
      if (buf.length < len + 1) return;
      const msg = { type: String.fromCharCode(buf[0]), body: buf.subarray(5, len + 1) };
      buf = buf.subarray(len + 1);
      waiting.shift().resolve(msg);
    }
  };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    pump();
  });
  const end = (e) => {
    failure ??= e ?? new PgError('closed', 'connection closed');
    pump();
  };
  socket.on('error', end);
  socket.on('close', () => end());
  return { next: () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); pump(); }) };
}

function errorFields(body) {
  const out = {};
  let i = 0;
  while (i < body.length && body[i] !== 0) {
    const code = String.fromCharCode(body[i]);
    const end = body.indexOf(0, i + 1);
    out[code] = body.subarray(i + 1, end).toString('utf8');
    i = end + 1;
  }
  return out;
}

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/** SCRAM-SHA-256 (RFC 5802 / 7677) client: returns the two messages and verifies the server signature. */
export function scramClient(password, nonce = randomBytes(18).toString('base64')) {
  const firstBare = `n=*,r=${nonce}`;
  let expectedServerSignature;
  return {
    first: `n,,${firstBare}`,
    final(serverFirst) {
      const attrs = Object.fromEntries(serverFirst.split(',').map((kv) => [kv[0], kv.slice(2)]));
      if (!attrs.r?.startsWith(nonce) || !attrs.s || !/^\d+$/.test(attrs.i ?? '')) throw new PgError('auth', 'bad SCRAM server message');
      const iterations = Number(attrs.i);
      if (iterations < 4096 || iterations > 1_000_000) throw new PgError('auth', 'bad SCRAM iteration count');
      const salted = pbkdf2Sync(password.normalize('NFKC'), Buffer.from(attrs.s, 'base64'), iterations, 32, 'sha256');
      const clientKey = hmac(salted, 'Client Key');
      const storedKey = createHash('sha256').update(clientKey).digest();
      const withoutProof = `c=biws,r=${attrs.r}`;
      const authMessage = `${firstBare},${serverFirst},${withoutProof}`;
      const signature = hmac(storedKey, authMessage);
      const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i]));
      expectedServerSignature = hmac(hmac(salted, 'Server Key'), authMessage);
      return `${withoutProof},p=${proof.toString('base64')}`;
    },
    verify(serverFinal) {
      const v = /^v=([A-Za-z0-9+/=]+)$/.exec(serverFinal.trim());
      const got = v ? Buffer.from(v[1], 'base64') : Buffer.alloc(0);
      if (!expectedServerSignature || got.length !== expectedServerSignature.length || !timingSafeEqual(got, expectedServerSignature)) throw new PgError('auth', 'SCRAM server signature mismatch');
    },
  };
}

/** Opens a TLS connection, authenticates with SCRAM-SHA-256 and returns `{ query, close }`. */
export async function pgConnect({ host, port, user, database, password, servername = host, ca, timeoutMs = 10_000 }) {
  const raw = netConnect({ host, port });
  raw.setTimeout(timeoutMs, () => raw.destroy(new PgError('timeout', 'connect timeout')));
  await new Promise((resolve, reject) => {
    raw.once('connect', resolve);
    raw.once('error', reject);
  });
  raw.write(Buffer.concat([int32(8), int32(80877103)]));
  const answer = await new Promise((resolve, reject) => {
    raw.once('data', (d) => resolve(d));
    raw.once('error', reject);
  });
  if (answer.length !== 1 || answer[0] !== 0x53) {
    raw.destroy();
    throw new PgError('tls', 'server refused TLS');
  }
  const socket = tlsConnect({ socket: raw, servername, ...(ca ? { ca } : {}), minVersion: 'TLSv1.2' });
  await new Promise((resolve, reject) => {
    socket.once('secureConnect', resolve);
    socket.once('error', reject);
  });
  socket.setTimeout(timeoutMs, () => socket.destroy(new PgError('timeout', 'idle timeout')));
  const r = reader(socket);
  const startup = Buffer.concat([int32(196608), cstr('user'), cstr(user), cstr('database'), cstr(database), cstr('client_encoding'), cstr('UTF8'), Buffer.from([0])]);
  socket.write(Buffer.concat([int32(startup.length + 4), startup]));
  let scram;
  for (;;) {
    const m = await r.next();
    if (m.type === 'E') throw new PgError('server', errorFields(m.body).M ?? 'error');
    if (m.type === 'R') {
      const code = m.body.readInt32BE(0);
      if (code === 0) continue;
      if (code === 10) {
        const mechanisms = m.body.subarray(4).toString('utf8').split('\0').filter(Boolean);
        if (!mechanisms.includes('SCRAM-SHA-256')) throw new PgError('auth', 'SCRAM-SHA-256 not offered');
        scram = scramClient(password);
        const data = Buffer.from(scram.first, 'utf8');
        socket.write(message('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(data.length), data])));
      } else if (code === 11 && scram) {
        socket.write(message('p', Buffer.from(scram.final(m.body.subarray(4).toString('utf8')), 'utf8')));
      } else if (code === 12 && scram) {
        scram.verify(m.body.subarray(4).toString('utf8'));
      } else throw new PgError('auth', 'unsupported authentication method');
    } else if (m.type === 'Z') break;
    // S (parameter status), K (backend key), N (notice): ignored.
  }
  if (!scram) {
    socket.destroy();
    throw new PgError('auth', 'server did not authenticate with SCRAM');
  }
  return {
    /** Simple query; text values only. Resolves to `{ fields, rows }` (rows as objects keyed by field name). */
    async query(sql) {
      socket.write(message('Q', cstr(sql)));
      let fields = [];
      const rows = [];
      let error;
      for (;;) {
        const m = await r.next();
        if (m.type === 'T') {
          const n = m.body.readInt16BE(0);
          fields = [];
          let i = 2;
          for (let k = 0; k < n; k++) {
            const end = m.body.indexOf(0, i);
            fields.push(m.body.subarray(i, end).toString('utf8'));
            i = end + 1 + 18;
          }
        } else if (m.type === 'D') {
          const n = m.body.readInt16BE(0);
          const row = {};
          let i = 2;
          for (let k = 0; k < n; k++) {
            const len = m.body.readInt32BE(i);
            i += 4;
            row[fields[k] ?? `c${k}`] = len < 0 ? null : m.body.subarray(i, i + len).toString('utf8');
            if (len > 0) i += len;
          }
          rows.push(row);
        } else if (m.type === 'E') error = new PgError('server', errorFields(m.body).M ?? 'error');
        else if (m.type === 'Z') break;
      }
      if (error) throw error;
      return { fields, rows };
    },
    close() {
      socket.end(message('X', Buffer.alloc(0)));
    },
  };
}
