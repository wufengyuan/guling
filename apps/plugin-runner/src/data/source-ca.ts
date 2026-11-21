// Spec 044 (security review L9): the data source CA bundle the data sandboxes trust (NODE_EXTRA_CA_CERTS). The runner
// reads the compose / deployment secret (kept 0600) and writes its own copy under its data directory, 0644, so the
// sandboxes (uid 65534) can read the bind-mounted copy; only certificates, never a private key.
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 1024 * 1024;

/** Copies the CA bundle to `<dataDir>/ds-ca.pem` (0644) and returns that path; throws on anything but certificates. */
export function stageSourceCa(source: string, dataDir: string): string {
  const pem = readFileSync(source);
  const text = pem.toString('utf8');
  if (pem.length === 0 || pem.length > MAX_BYTES || !text.includes('-----BEGIN CERTIFICATE-----') || /PRIVATE KEY/.test(text)) throw new Error('data source CA bundle invalid');
  const dest = join(dataDir, 'ds-ca.pem');
  const tmp = `${dest}.tmp`;
  writeFileSync(tmp, pem, { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, dest);
  return dest;
}
