// Minimal HTTPS GET for the synthetic FHIR-shaped source (spec 044 AC16): never follows a redirect (a 3xx is an error),
// JSON responses only, size-capped. Node built-ins only; synthetic data only.
import { request } from 'node:https';

const MAX_BYTES = 1024 * 1024;

export class FhirError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function fhirGet(baseUrl, path, { token, ca, timeoutMs = 10_000 } = {}) {
  const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  if (url.protocol !== 'https:') return Promise.reject(new FhirError('config', 'https only'));
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', headers: { accept: 'application/fhir+json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(ca ? { ca } : {}), timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) {
        res.resume();
        return reject(new FhirError('redirect', 'redirects are not followed'));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new FhirError('status', `status ${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) req.destroy(new FhirError('size', 'response too large'));
        else chunks.push(c);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new FhirError('json', 'response is not JSON'));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new FhirError('timeout', 'timeout')));
    req.on('error', reject);
    req.end();
  });
}
