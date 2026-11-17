// Development CA for "relay → personal listener" mTLS (spec 039 design 12): ECDSA P-256 with openssl (already used by
// tools/stack), no new dependency. Host client certificates carry `DNS:<host id>` + clientAuth, upstream server
// certificates their fixed names + serverAuth. Used by tools/stack (deploy/compose/.generated/personal-tls/) and tests.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DevPki {
  dir: string;
  ca: string;
  issue(name: string, sans: string | readonly string[], eku: 'clientAuth' | 'serverAuth', days?: number): { cert: string; key: string; certFile: string; keyFile: string };
}

const SAFE = /^[A-Za-z0-9._-]{1,64}$/;

/** Creates (or reuses, when `<cn>.pem` exists) a CA in `dir`. File names derive from `cn` and the issued names. */
export function devPki(dir: string, cn = 'guling-dev-ca', days = 365): DevPki {
  if (!SAFE.test(cn)) throw new Error('invalid CA name');
  const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  if (!existsSync(join(dir, `${cn}.pem`))) {
    run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${cn}.key`, '-out', `${cn}.pem`, '-days', String(days), '-subj', `/CN=${cn}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
  }
  let n = 0;
  return {
    dir,
    ca: readFileSync(join(dir, `${cn}.pem`), 'utf8'),
    issue(name, sans, eku, leafDays = days) {
      if (!SAFE.test(name)) throw new Error('invalid certificate name');
      const base = `${cn}-${name}-${n++}`;
      const list = (typeof sans === 'string' ? [sans] : [...sans]).map((s) => `DNS:${s}`).join(',');
      writeFileSync(join(dir, `${base}.ext`), `subjectAltName=${list}\nextendedKeyUsage=${eku}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\n`);
      run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${base}.key`, '-out', `${base}.csr`, '-subj', `/CN=${name}`]);
      run(['x509', '-req', '-in', `${base}.csr`, '-CA', `${cn}.pem`, '-CAkey', `${cn}.key`, '-CAcreateserial', '-out', `${base}.pem`, '-days', String(leafDays), '-extfile', `${base}.ext`]);
      return { cert: readFileSync(join(dir, `${base}.pem`), 'utf8'), key: readFileSync(join(dir, `${base}.key`), 'utf8'), certFile: join(dir, `${base}.pem`), keyFile: join(dir, `${base}.key`) };
    },
  };
}
