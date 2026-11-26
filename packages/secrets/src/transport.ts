// HTTPS to OpenBao over node:https (not the global fetch): the OpenBao CA is passed as this connection's `ca` only —
// never NODE_EXTRA_CA_CERTS or any global trust store — TLS 1.3, 5 s timeout, no redirects, 64 KiB response cap.
// Errors carry the status and a category, never a request or response body.
import https from 'node:https';

export interface BaoResponse {
  status: number;
  body: unknown;
}

export class BaoTransportError extends Error {
  readonly category: 'network' | 'timeout' | 'tls' | 'redirect' | 'too-large' | 'malformed';
  constructor(category: BaoTransportError['category'], message: string) {
    super(message);
    this.category = category;
  }
}

export interface Transport {
  request(method: 'GET' | 'POST' | 'LIST' | 'DELETE', path: string, token: string | undefined, body?: unknown): Promise<BaoResponse>;
}

const MAX_BODY = 64 * 1024;
const TLS_CODES = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME|ALTNAME|EPROTO/;

export function httpsTransport(addr: string, caPem: string, timeoutMs = 5000): Transport {
  const base = new URL(addr);
  return {
    request(method, path, token, body) {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            protocol: 'https:',
            hostname: base.hostname,
            port: base.port === '' ? 443 : Number(base.port),
            method,
            path: `/v1/${path}`,
            ca: caPem,
            minVersion: 'TLSv1.3',
            timeout: timeoutMs,
            agent: false,
            headers: { ...(token === undefined ? {} : { 'x-vault-token': token }), ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) },
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
              res.resume();
              reject(new BaoTransportError('redirect', `OpenBao answered ${status} (redirects are not followed)`));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (c: Buffer) => {
              size += c.length;
              if (size > MAX_BODY) {
                req.destroy(new BaoTransportError('too-large', 'OpenBao response exceeds 64 KiB'));
                return;
              }
              chunks.push(c);
            });
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              if (text === '') return resolve({ status, body: undefined });
              try {
                resolve({ status, body: JSON.parse(text) as unknown });
              } catch {
                reject(new BaoTransportError('malformed', `OpenBao answered ${status} with a non-JSON body`));
              }
            });
            res.on('error', (e) => reject(e instanceof BaoTransportError ? e : new BaoTransportError('network', 'response error')));
          },
        );
        req.on('timeout', () => req.destroy(new BaoTransportError('timeout', 'OpenBao request timed out')));
        req.on('error', (e: Error & { code?: string }) => {
          if (e instanceof BaoTransportError) return reject(e);
          reject(new BaoTransportError(TLS_CODES.test(e.code ?? '') || TLS_CODES.test(e.message) ? 'tls' : 'network', `OpenBao unreachable (${e.code ?? 'error'})`));
        });
        if (payload) req.write(payload);
        req.end();
      });
    },
  };
}
