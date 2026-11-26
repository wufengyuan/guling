// In-domain backend addresses and DNS pinning (spec 022 AC1, security review H3). An `egress: false` backend must
// resolve only to loopback or private addresses (or, for a host on IN_DOMAIN_HOSTS, also the shared range 100.64/10);
// link-local (cloud metadata), unspecified and public addresses never qualify, allow list or not. The check runs at
// start-up (refuse to start) and again on every connection: the socket only gets an address that was just checked, so
// a later DNS change (rebinding) cannot send the supervisor's view of raw content outside. Requests to backends use
// node:http(s) (not global fetch, whose agent cannot pin) and never follow redirects.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export type AddressClass = 'loopback' | 'private' | 'shared' | 'link-local' | 'unspecified' | 'public';

const blocks = (list: [string, number, 'ipv4' | 'ipv6'][]) => {
  const b = new BlockList();
  for (const [net, prefix, type] of list) b.addSubnet(net, prefix, type);
  return b;
};
const LOOPBACK = blocks([['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']]);
const PRIVATE = blocks([['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['fc00::', 7, 'ipv6']]);
const SHARED = blocks([['100.64.0.0', 10, 'ipv4']]);
const LINK_LOCAL = blocks([['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6']]);
const UNSPECIFIED = blocks([['0.0.0.0', 8, 'ipv4'], ['::', 128, 'ipv6']]);

/** The class of a literal IP address (IPv4-mapped IPv6 judged by its IPv4 part). */
export function classifyAddress(ip: string): AddressClass {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const addr = mapped ? mapped[1]! : ip;
  const family = isIP(addr);
  if (family === 0) return 'public';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (UNSPECIFIED.check(addr, type)) return 'unspecified';
  if (LINK_LOCAL.check(addr, type)) return 'link-local';
  if (LOOPBACK.check(addr, type)) return 'loopback';
  if (PRIVATE.check(addr, type)) return 'private';
  if (SHARED.check(addr, type)) return 'shared';
  return 'public';
}

/** An address an in-domain backend may use; `listed`: the host name is on IN_DOMAIN_HOSTS. */
export function inDomainAddress(ip: string, listed: boolean): boolean {
  const c = classifyAddress(ip);
  return c === 'loopback' || c === 'private' || (listed && c === 'shared');
}

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** IN_DOMAIN_HOSTS: comma-separated host names, at most 20. */
export function parseInDomainHosts(raw: string | undefined): ReadonlySet<string> {
  const list = (raw ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== '');
  if (list.length > 20) throw new Error('IN_DOMAIN_HOSTS: at most 20 host names');
  for (const h of list) if (!HOST.test(h)) throw new Error(`IN_DOMAIN_HOSTS: bad host name ${h.slice(0, 40)}`);
  return new Set(list);
}

export type Resolver = (host: string) => Promise<LookupAddress[]>;
const systemResolver: Resolver = (host) => new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))));

export class InDomainAddressError extends Error {
  override name = 'InDomainAddressError';
}

/** The checked addresses of a backend host; throws when any address is not in-domain (start-up and every connection). */
export async function checkedAddresses(host: string, allow: ReadonlySet<string>, resolve: Resolver = systemResolver): Promise<LookupAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  const listed = allow.has(bare.toLowerCase());
  const addrs = isIP(bare) === 0 ? await resolve(bare) : [{ address: bare, family: isIP(bare) }];
  if (addrs.length === 0) throw new InDomainAddressError(`backend host ${bare.slice(0, 60)}: no address`);
  for (const a of addrs) if (!inDomainAddress(a.address, listed)) throw new InDomainAddressError(`backend host ${bare.slice(0, 60)}: address ${classifyAddress(a.address)} is not in the domain`);
  return addrs;
}

/** A `lookup` for node:http(s): resolves again, checks every address, hands the socket only checked ones. */
export function pinnedLookup(allow: ReadonlySet<string>, resolve: Resolver = systemResolver): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    checkedAddresses(hostname, allow, resolve).then(
      (addrs) => (options.all === true ? callback(null, addrs) : callback(null, addrs[0]!.address, addrs[0]!.family)),
      (err: Error) => callback(err, ''),
    );
  }) as LookupFunction;
}

/**
 * Spec 054: an address a tenant provider (always egress) may use — public only; `allowPrivate` (compose-dev, synthetic
 * data only) also accepts loopback, private and shared addresses. Link-local (cloud metadata) and unspecified never.
 */
/** Security review L4: special-use ranges a tenant provider never gets (translation, benchmark, reserved, multicast). */
const SPECIAL = blocks([['64:ff9b::', 96, 'ipv6'], ['64:ff9b:1::', 48, 'ipv6'], ['2002::', 16, 'ipv6'], ['::', 96, 'ipv6'], ['ff00::', 8, 'ipv6'], ['2001:db8::', 32, 'ipv6'], ['192.0.0.0', 24, 'ipv4'], ['192.0.2.0', 24, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['198.51.100.0', 24, 'ipv4'], ['203.0.113.0', 24, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4']]);
const special = (ip: string): boolean => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const addr = mapped ? mapped[1]! : ip;
  const family = isIP(addr);
  return family !== 0 && SPECIAL.check(addr, family === 4 ? 'ipv4' : 'ipv6');
};

export function providerAddress(ip: string, allowPrivate: boolean): boolean {
  const c = classifyAddress(ip);
  if (c === 'public' && special(ip)) return false;
  return c === 'public' || (allowPrivate && (c === 'loopback' || c === 'private' || c === 'shared'));
}

/** Spec 054: the checked addresses of a tenant provider host (every connection); throws when any is refused. */
export async function providerAddresses(host: string, allowPrivate: boolean, resolve: Resolver = systemResolver): Promise<LookupAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  const addrs = isIP(bare) === 0 ? await resolve(bare) : [{ address: bare, family: isIP(bare) }];
  if (addrs.length === 0) throw new InDomainAddressError('provider host: no address');
  for (const a of addrs) if (!providerAddress(a.address, allowPrivate)) throw new InDomainAddressError(`provider host: address ${classifyAddress(a.address)} is refused`);
  return addrs;
}

function providerLookup(allowPrivate: boolean, resolve?: Resolver): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    providerAddresses(hostname, allowPrivate, resolve).then(
      (addrs) => (options.all === true ? callback(null, addrs) : callback(null, addrs[0]!.address, addrs[0]!.family)),
      (err: Error) => callback(err, ''),
    );
  }) as LookupFunction;
}

export interface BackendRequest {
  method: 'POST' | 'GET';
  headers: OutgoingHttpHeaders;
  body?: string;
  signal: AbortSignal;
  /** In-domain backends: pin to checked addresses (IN_DOMAIN_HOSTS). */
  inDomain?: { allow: ReadonlySet<string>; resolve?: Resolver };
  /** PEM of the only CA trusted for this backend. */
  ca?: string;
  /** Spec 054: a tenant provider — every connection resolves again and uses only checked (public) addresses. */
  provider?: { allowPrivate: boolean; resolve?: Resolver };
}

/**
 * One request to a backend: the response (any status — the caller treats non-2xx as an error, redirects included,
 * since node:http never follows them). Literal-IP in-domain URLs are checked here (no lookup happens for them).
 */
export async function backendRequest(url: string, o: BackendRequest): Promise<IncomingMessage> {
  const u = new URL(url);
  if (o.inDomain !== undefined && isIP(u.hostname.replace(/^\[|\]$/g, '')) !== 0) await checkedAddresses(u.hostname, o.inDomain.allow, o.inDomain.resolve);
  if (o.provider !== undefined && isIP(u.hostname.replace(/^\[|\]$/g, '')) !== 0) await providerAddresses(u.hostname, o.provider.allowPrivate, o.provider.resolve);
  const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
    method: o.method,
    headers: { ...o.headers, ...(o.body === undefined ? {} : { 'content-length': Buffer.byteLength(o.body) }) },
    signal: o.signal,
    // In-domain: a fresh connection per request (no keep-alive pool), so every request resolves and checks again.
    ...(o.inDomain === undefined ? {} : { lookup: pinnedLookup(o.inDomain.allow, o.inDomain.resolve), agent: false }),
    ...(o.provider === undefined ? {} : { lookup: providerLookup(o.provider.allowPrivate, o.provider.resolve), agent: false }),
    ...(o.ca === undefined ? {} : { ca: o.ca }),
  });
  return new Promise<IncomingMessage>((resolve, reject) => {
    req.once('response', resolve);
    req.once('error', reject);
    req.end(o.body);
  });
}

/** The whole body of a response, at most `limit` bytes. */
export async function readBody(res: IncomingMessage, limit: number, touch?: () => void): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    touch?.();
    size += (chunk as Buffer).length;
    if (size > limit) {
      res.destroy();
      throw new Error('response too large');
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
