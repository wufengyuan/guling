// Spec 039 design 11 / 12: the development CA for "relay → personal listener" mTLS, per-host client certificates, the
// upstream server certificates, the Valkey ACL and the personal host manifest, all in deploy/compose/.generated/
// (gitignored). The manifest and RUNTIME_HOSTS_PERSONAL come from the same host list, per compose profile (N3).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { devPki } from '@guling/relay-stamp';

export interface PersonalHostDef {
  id: string;
  network: string;
  /** Host address on its own network (runtime-dsh-pN .20; model gateway .40, data plane .30 on the same network). */
  subnet: string;
  /** External supervisor address (its own network). */
  supervisor: string;
}

/** Default profile: p1, p2. `isolation` profile: plus the red-team host prt on its own network (N3). */
export const PERSONAL_HOSTS: readonly PersonalHostDef[] = [
  { id: 'runtime-dsh-p1', network: 'kernel-p1', subnet: '172.30.22', supervisor: 'http://172.30.125.10:9444' },
  { id: 'runtime-dsh-p2', network: 'kernel-p2', subnet: '172.30.23', supervisor: 'http://172.30.126.10:9444' },
];
export const REDTEAM_HOST: PersonalHostDef = { id: 'runtime-dsh-prt', network: 'kernel-prt', subnet: '172.30.24', supervisor: 'http://172.30.127.10:9444' };

/**
 * Spec 043 AC2: the non-production personal host (authoring instances only) on its own network kernel-pn1; its manifest
 * class is `personal-nonprod` (the three authoring listeners' only client, the personal listeners refuse it).
 */
export const AUTHORING_HOST: PersonalHostDef = { id: 'runtime-dsh-pn1', network: 'kernel-pn1', subnet: '172.30.26', supervisor: 'http://172.30.128.10:9444' };

/** Spec 041: the intake host (personal image, HOST_CLASS=intake) on its own network; never in the personal host manifest (no relay). */
export const INTAKE_HOST: PersonalHostDef = { id: 'runtime-dsh-pi', network: 'kernel-pi', subnet: '172.30.25', supervisor: '' };

export const personalHostsFor = (profiles: string): PersonalHostDef[] => (profiles.split(',').map((s) => s.trim()).includes('isolation') ? [...PERSONAL_HOSTS, AUTHORING_HOST, REDTEAM_HOST] : [...PERSONAL_HOSTS, AUTHORING_HOST]);

export const tlsDirOf = (composeDir: string) => join(composeDir, '.generated', 'personal-tls');

/** Creates whatever is missing (never rewrites an existing key) and writes the manifest of `hosts`. */
export function ensurePersonalTls(composeDir: string, hosts: readonly PersonalHostDef[]): string {
  const dir = tlsDirOf(composeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const pki = devPki(dir, 'guling-dev-personal-ca', 365);
  // A certificate is re-issued only when its SAN list changed (spec 043 added kernel-pn1 to the upstreams' names).
  const fixed = (name: string, sans: string[], eku: 'clientAuth' | 'serverAuth') => {
    const sanFile = join(dir, `${name}.sans`);
    const same = existsSync(sanFile) && readFileSync(sanFile, 'utf8') === sans.join(',');
    if (existsSync(join(dir, `${name}.crt`)) && existsSync(join(dir, `${name}.key`)) && (same || (!existsSync(sanFile) && eku === 'clientAuth'))) return;
    const c = pki.issue(name, sans, eku);
    copyFileSync(c.certFile, join(dir, `${name}.crt`));
    copyFileSync(c.keyFile, join(dir, `${name}.key`));
    writeFileSync(sanFile, sans.join(','), { mode: 0o600 });
  };
  const all = [...PERSONAL_HOSTS, AUTHORING_HOST, REDTEAM_HOST];
  for (const h of all) fixed(h.id, [h.id], 'clientAuth');
  // The launcher reads a relay certificate at start even on an intake host (no upstream ever accepts it: not in the manifest).
  fixed(INTAKE_HOST.id, [INTAKE_HOST.id], 'clientAuth');
  fixed('model-gateway', all.map((h) => `model-gateway.${h.network}`), 'serverAuth');
  fixed('data-plane', all.map((h) => `data-plane.${h.network}`), 'serverAuth');
  // Spec 040 design 5.1: the package source listens on every personal network (.50).
  fixed('package-source', all.map((h) => `package-source.${h.network}`), 'serverAuth');
  copyFileSync(join(dir, 'guling-dev-personal-ca.pem'), join(dir, 'ca.crt'));
  writeFileSync(join(dir, 'personal-hosts.json'), `${JSON.stringify({ v: 1, hosts: hosts.map((h) => ({ id: h.id, network: h.network, ...(h.id === REDTEAM_HOST.id ? { placement: false } : {}), ...(h.id === AUTHORING_HOST.id ? { class: 'personal-nonprod' } : {}) })) }, null, 2)}\n`, { mode: 0o644 });
  return dir;
}

/** Environment the compose file interpolates (server, gateway, data plane all see the same host list). */
export function personalComposeEnv(hosts: readonly PersonalHostDef[], dshVersion: string): Record<string, string> {
  // Security review L5: the red-team host is never used for real placement (the red-team driver uses it directly); the
  // upstreams still accept it (its certificate and stamps are part of the suite).
  const placed = hosts.filter((h) => h.id !== REDTEAM_HOST.id && h.id !== AUTHORING_HOST.id);
  // Spec 043 AC2: the authoring host has its own variables; its listeners (.40 / .30 / .50 on kernel-pn1) accept only it.
  const nonprod = hosts.filter((h) => h.id === AUTHORING_HOST.id);
  const personalNets = hosts.filter((h) => h.id !== AUTHORING_HOST.id);
  return {
    RUNTIME_HOSTS_INTAKE: `${INTAKE_HOST.id}=${dshVersion}@http://${INTAKE_HOST.subnet}.20:7070`,
    PERSONAL_HOSTS: hosts.map((h) => h.id).join(','),
    RUNTIME_HOSTS_PERSONAL: placed.map((h) => `${h.id}=${dshVersion}@http://${h.subnet}.20:7070`).join(','),
    RUNTIME_HOST_SUPERVISOR_PERSONAL: placed.map((h) => `${h.id}=${h.supervisor}`).join(','),
    RUNTIME_HOSTS_AUTHORING: nonprod.map((h) => `${h.id}=${dshVersion}@http://${h.subnet}.20:7070`).join(','),
    RUNTIME_HOST_SUPERVISOR_AUTHORING: nonprod.map((h) => `${h.id}=${h.supervisor}`).join(','),
    MODEL_GATEWAY_HOSTS_P: personalNets.map((h) => `${h.subnet}.40`).join(','),
    MCP_HOSTS_P: personalNets.map((h) => `${h.subnet}.30`).join(','),
    PACKAGE_SOURCE_HOSTS: personalNets.map((h) => `${h.subnet}.50`).join(','),
    MODEL_GATEWAY_HOSTS_PN: nonprod.map((h) => `${h.subnet}.40`).join(','),
    MCP_HOSTS_PN: nonprod.map((h) => `${h.subnet}.30`).join(','),
    PACKAGE_SOURCE_AUTHOR_HOSTS: nonprod.map((h) => `${h.subnet}.50`).join(','),
    // AC20: the red-team fixture only in the isolation profile's artifacts.
    PLUGIN_FIXTURES_PROFILE: hosts.some((h) => h.id === REDTEAM_HOST.id) ? 'isolation' : 'default',
  };
}

/** Valkey ACL (design 6): `stamp` may only SET stamp:* and PING; the default user holds no key at all (NL4). */
export function writeValkeyAcl(composeDir: string, env: Record<string, string>): void {
  const dir = join(composeDir, '.generated', 'valkey');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'users.acl');
  // Security reviews L3 / NL4: the default user only serves the healthcheck (PING) and INFO; it has no key or channel
  // (so it can neither read nor pre-claim stamp:* nonces) and no dangerous, configuration or flush command.
  writeFileSync(path, `user default on >${env.VALKEY_PASSWORD} resetkeys resetchannels -@all +ping +info\nuser stamp on >${env.VALKEY_STAMP_PASSWORD} resetkeys ~stamp:* resetchannels -@all +set +ping\nuser pkgstamp on >${env.VALKEY_PKGSTAMP_PASSWORD} resetkeys ~pkgstamp:* resetchannels -@all +set +ping\nuser dgate on >${env.VALKEY_DGATE_PASSWORD} resetkeys ~dg:* resetchannels -@all +incr +expire +set +get +sadd +spop +srem +smembers +rename +del +ping\n`, { mode: 0o644 });
  chmodSync(path, 0o644);
}
