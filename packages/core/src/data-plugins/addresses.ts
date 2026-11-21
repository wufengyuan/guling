// Data source addresses (spec 044 design 2.2, AC3): hostname rules, the always-denied ranges, allowlist entry rules, the
// resolution judgement and the relay's re-check of pinned addresses. Pure functions over IP text (no DNS, no sockets).

export interface Cidr {
  family: 4 | 6;
  /** Network address as a 32- or 128-bit integer. */
  net: bigint;
  prefix: number;
  text: string;
}

export interface AllowlistEntry {
  id: string;
  cidr: string;
  ports: readonly number[];
  hostSuffix?: string | null;
}

export type ResolutionReason = 'resolve-failed' | 'always-denied' | 'outside-allowlist' | 'mixed';
export type Resolution = { ok: true; entryId: string; pins: string[] } | { ok: false; reason: ResolutionReason };

const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function parseV4(s: string): bigint | undefined {
  if (!V4.test(s)) return undefined;
  return s.split('.').reduce((acc, p) => (acc << 8n) | BigInt(Number(p)), 0n);
}

function parseV6(s: string): bigint | undefined {
  if (s.length > 45 || !/^[0-9a-fA-F:.]+$/.test(s)) return undefined;
  let head = s;
  let tail4: bigint | undefined;
  const lastColon = s.lastIndexOf(':');
  if (s.includes('.')) {
    tail4 = parseV4(s.slice(lastColon + 1));
    if (tail4 === undefined) return undefined;
    head = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const dbl = head.split('::');
  if (dbl.length > 2) return undefined;
  const left = dbl[0] === '' ? [] : dbl[0]!.split(':');
  const right = dbl.length === 2 ? (dbl[1] === '' ? [] : dbl[1]!.split(':')) : [];
  if ([...left, ...right].some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
  const missing = 8 - left.length - right.length;
  if (dbl.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...left, ...Array<string>(dbl.length === 2 ? missing : 0).fill('0'), ...right];
  let v = groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
  if (tail4 !== undefined) v = (v & ~0xffffffffn) | tail4;
  return v;
}

/** Parses an IP address; IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:7f00:1`) is judged as IPv4. */
export function parseIp(text: string): { family: 4 | 6; value: bigint } | undefined {
  if (typeof text !== 'string' || text.length === 0 || text.length > 45) return undefined;
  const v4 = parseV4(text);
  if (v4 !== undefined) return { family: 4, value: v4 };
  const v6 = parseV6(text.includes('%') ? '' : text);
  if (v6 === undefined) return undefined;
  if (v6 >> 32n === 0xffffn) return { family: 4, value: v6 & 0xffffffffn };
  return { family: 6, value: v6 };
}

export function parseCidr(text: string): Cidr | undefined {
  if (typeof text !== 'string') return undefined;
  const [addr, len, extra] = text.split('/');
  if (addr === undefined || extra !== undefined) return undefined;
  const v4 = parseV4(addr);
  const v6 = v4 === undefined ? parseV6(addr) : undefined;
  if (v4 === undefined && v6 === undefined) return undefined;
  const family: 4 | 6 = v4 !== undefined ? 4 : 6;
  const bits = family === 4 ? 32 : 128;
  const prefix = len === undefined ? bits : /^\d{1,3}$/.test(len) ? Number(len) : NaN;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return undefined;
  const value = (v4 ?? v6)!;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
  return { family, net: value & mask, prefix, text };
}

export function inCidr(ip: { family: 4 | 6; value: bigint }, c: Cidr): boolean {
  if (ip.family !== c.family) return false;
  const bits = c.family === 4 ? 32 : 128;
  const shift = BigInt(bits - c.prefix);
  return c.prefix === 0 || ip.value >> shift === c.net >> shift;
}

/** Two CIDRs of the same family overlap when one contains the other's network address. */
export function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  if (a.family !== b.family) return false;
  return inCidr({ family: a.family, value: a.net }, b) || inCidr({ family: b.family, value: b.net }, a);
}

/** Security L5: constant always-denied ranges (IPv4-mapped IPv6 is converted to IPv4 before judging). */
export const ALWAYS_DENIED: readonly string[] = [
  '0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '192.0.0.0/24', '192.0.2.0/24', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '192.168.65.0/24',
  '::/128', '::1/128', '::/96', '::ffff:0:0/96', '::ffff:0:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/32', '2001:db8::/32',
  '2002::/16', 'fe80::/10', 'fec0::/10', 'ff00::/8',
];
const ALWAYS_DENIED_CIDRS = ALWAYS_DENIED.map((c) => parseCidr(c)!);

/**
 * The full denied set: constants ∪ the deployment's explicitly listed service ranges and host addresses (`DATA_ALWAYS_DENY`)
 * ∪ the runner's own interface addresses ∪ its control network subnets (security M6). An unparseable deployment item
 * throws (configuration error, startup fails).
 */
export function deniedSet(deployment: readonly string[] = [], runnerAddresses: readonly string[] = [], controlSubnets: readonly string[] = []): Cidr[] {
  const out = [...ALWAYS_DENIED_CIDRS];
  for (const item of [...deployment, ...controlSubnets]) {
    const c = parseCidr(item);
    if (c === undefined) throw new Error(`invalid denied range ${JSON.stringify(item).slice(0, 60)}`);
    out.push(c);
  }
  for (const a of runnerAddresses) {
    const ip = parseIp(a.split('%')[0] ?? '');
    if (ip !== undefined) out.push({ family: ip.family, net: ip.value, prefix: ip.family === 4 ? 32 : 128, text: a });
  }
  return out;
}

export function isDenied(ip: string, denied: readonly Cidr[]): boolean {
  const p = parseIp(ip);
  return p === undefined || denied.some((c) => inCidr(p, c));
}

/** `DATA_ALWAYS_DENY`: comma-separated CIDRs or addresses, each listed explicitly (never "everything except"). */
export function parseDeniedList(raw: string | undefined): string[] {
  const items = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const i of items) if (parseCidr(i) === undefined) throw new Error('DATA_ALWAYS_DENY: invalid item');
  return items;
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const INET_ATON = /^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}$/i;

/** A registrable DNS name: ≥ two labels, last label not all digits, no IP literal, no localhost (design 2.2). */
export function validHostname(h: string): boolean {
  if (typeof h !== 'string' || h.length < 3 || h.length > 253 || h !== h.toLowerCase()) return false;
  if (INET_ATON.test(h) || parseIp(h) !== undefined || h.includes(':')) return false;
  const labels = h.split('.');
  if (labels.length < 2 || labels.some((l) => !LABEL.test(l))) return false;
  if (/^\d+$/.test(labels.at(-1)!)) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || labels[0] === 'localhost') return false;
  return true;
}

const hostMatchesSuffix = (host: string, suffix: string | null | undefined) =>
  suffix === null || suffix === undefined || suffix === '' || host === suffix || host.endsWith(`.${suffix}`);

/** Problem of an allowlist entry, or undefined (design 2.2). */
export function allowlistEntryProblem(e: { cidr: string; ports: readonly number[]; hostSuffix?: string | null }, denied: readonly Cidr[] = ALWAYS_DENIED_CIDRS): string | undefined {
  const c = parseCidr(e.cidr);
  if (c === undefined) return 'cidr-invalid';
  if (c.family === 4 ? c.prefix < 16 : c.prefix < 48) return 'too-wide';
  if (denied.some((d) => cidrsOverlap(c, d))) return 'always-denied-overlap';
  if (!Array.isArray(e.ports) || e.ports.length < 1 || e.ports.length > 32 || e.ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) return 'ports-invalid';
  if (e.hostSuffix !== undefined && e.hostSuffix !== null && e.hostSuffix !== '' && !(validHostname(`x.${e.hostSuffix}`) && !e.hostSuffix.startsWith('.'))) return 'host-suffix-invalid';
  return undefined;
}

/**
 * Whole-group judgement of a registration or refresh (design 2.2): empty → resolve-failed; any denied address →
 * always-denied; every address must fall in one and the same allowlist entry (CIDR, port, host suffix), otherwise
 * mixed (some covered) or outside-allowlist (none).
 */
export function judgeResolution(input: { hostname: string; port: number; a: readonly string[]; aaaa: readonly string[] }, allowlist: readonly AllowlistEntry[], denied: readonly Cidr[]): Resolution {
  const all = [...input.a, ...input.aaaa];
  if (all.length === 0 || all.length > 32) return { ok: false, reason: 'resolve-failed' };
  const parsed = all.map((a) => parseIp(a));
  if (parsed.some((p) => p === undefined)) return { ok: false, reason: 'resolve-failed' };
  if (parsed.some((p) => denied.some((c) => inCidr(p!, c)))) return { ok: false, reason: 'always-denied' };
  const usable = allowlist.filter((e) => e.ports.includes(input.port) && hostMatchesSuffix(input.hostname, e.hostSuffix)).map((e) => ({ e, c: parseCidr(e.cidr) })).filter((x) => x.c !== undefined);
  const whole = usable.find((x) => parsed.every((p) => inCidr(p!, x.c!)));
  if (whole !== undefined) return { ok: true, entryId: whole.e.id, pins: [...new Set(all)].toSorted() };
  const some = parsed.some((p) => usable.some((x) => inCidr(p!, x.c!)));
  return { ok: false, reason: some ? 'mixed' : 'outside-allowlist' };
}

/** The relay's re-check before every connection (design 2.2): a pinned list with any denied or unparseable address. */
export function pinsProblem(pins: readonly string[], denied: readonly Cidr[]): string | undefined {
  if (!Array.isArray(pins) || pins.length === 0 || pins.length > 32) return 'pins-invalid';
  for (const p of pins) {
    if (parseIp(p) === undefined) return 'pins-invalid';
    if (isDenied(p, denied)) return 'pins-denied';
  }
  return undefined;
}

export type Deployment = 'compose-dev' | 'compose-prod' | 'k8s';

/**
 * Startup gate (security M6): `GULING_DEPLOYMENT` is required; the development carve-out marker is accepted only in
 * `compose-dev`. Returns the deployment or throws (the process must not start).
 */
export function deploymentGate(env: Readonly<Record<string, string | undefined>>): { deployment: Deployment; devCarveout: boolean } {
  const d = env.GULING_DEPLOYMENT;
  if (d !== 'compose-dev' && d !== 'compose-prod' && d !== 'k8s') throw new Error('GULING_DEPLOYMENT must be compose-dev, compose-prod or k8s');
  const marker = env.GULING_DEV_DATA_CARVEOUT;
  if (marker !== undefined && marker !== '') {
    if (d !== 'compose-dev') throw new Error('GULING_DEV_DATA_CARVEOUT is only allowed with GULING_DEPLOYMENT=compose-dev');
    if (marker !== '1') throw new Error('GULING_DEV_DATA_CARVEOUT must be 1');
  }
  return { deployment: d, devCarveout: marker === '1' };
}

/** Sandbox port (security L12): a registered port ≥ 1024 as is, otherwise 10000 + port. */
export const sandboxPortOf = (registeredPort: number): number => (registeredPort >= 1024 ? registeredPort : 10000 + registeredPort);

export interface DataRunnerRef {
  runnerId: string;
  tenantId: string;
  url: string;
}

/**
 * `DATA_RUNNERS=<runnerId>:<tenantId>@<https url>,…` (design 6, security L1): every runner statically pinned to one
 * tenant. Duplicates, non-https URLs or malformed items throw (configuration error).
 */
export function parseDataRunners(raw: string | undefined): DataRunnerRef[] {
  const out: DataRunnerRef[] = [];
  for (const item of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z0-9][a-z0-9-]{1,62}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@(https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)\/?$/.exec(item);
    if (m === null) throw new Error('DATA_RUNNERS: each item must be <runnerId>:<tenantId>@https://<host>[:port]');
    if (out.some((r) => r.runnerId === m[1])) throw new Error('DATA_RUNNERS: duplicate runner');
    out.push({ runnerId: m[1]!, tenantId: m[2]!, url: m[3]! });
  }
  return out;
}

/** The SAN DNS name carrying a data runner's pinned tenant in its server certificate (security L1). */
export const runnerTenantSan = (tenantId: string): string => `tenant-${tenantId}.data-runner`;
