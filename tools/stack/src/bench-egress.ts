// Spec 022 AC15 (coordinator decision 3): the NFR-PERF-003 load generator's test host is registered ONLY here — the ops
// function ops_bench_host_pin over the owner connection (no server route, no NODE_ENV switch). Fixed row: host id with
// the bench- prefix, the benchmark tenant, the benchmark's own Ed25519 stamp public key. Synthetic material only.
import { BaoError, ownerSql, type Runner } from './openbao.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const quote = (v: string) => `'${v.replaceAll("'", "''")}'`;

/** The SQL of one registration (validated: the function validates again). */
export function benchHostPinSql(hostId: string, tenantId: string, publicKeyPem: string, keyId: string): string {
  if (!/^bench-[a-z0-9-]{1,56}$/.test(hostId)) throw new BaoError('bench host id must start with bench-');
  if (!UUID.test(tenantId)) throw new BaoError('invalid tenant id');
  if (!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n?$/.test(publicKeyPem) || publicKeyPem.length > 512) throw new BaoError('stamp public key must be an SPKI PEM');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(keyId)) throw new BaoError('invalid stamp key id');
  return `select ops_bench_host_pin(${quote(hostId)}, ${quote(tenantId)}::uuid, ${quote(publicKeyPem)}, ${quote(keyId)});\n`;
}

/** Registers the benchmark host through the owner connection of the local stack. */
export function registerBenchHost(r: Runner, hostId: string, tenantId: string, publicKeyPem: string, keyId: string): void {
  ownerSql(r, benchHostPinSql(hostId, tenantId, publicKeyPem, keyId));
}
