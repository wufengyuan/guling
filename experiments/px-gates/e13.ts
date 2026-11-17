// PX-E13 (ADR-0044 "中继"): framing / smuggling, header stripping, per-request stamps on keep-alive and pipelining,
// method/path allowlists, stamp replay (expired, nonce reuse, cross-request, cross-instance, other-tenant host),
// unstamped personal credentials, `--host-uds=open` socket creation, per-instance connection limit.
// Run from experiments/: node px-gates/e13.ts   -> .tmp/px-gates/e13.json
import { makeStamp, newHostKey, STAMP_HEADER } from './host/stamp.ts';
import { px, save, sleep, startUpstream } from './lib.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const A = 'e13a';
up.creds.set(`glm3_${A}`, { inst: A, tenant: 't1' });
up.creds.set(`gls_${A}`, { inst: A, tenant: 't1' });
up.creds.set('glm3_e13b', { inst: 'e13b', tenant: 't1' });
up.creds.set('glm3_t2x', { inst: 't2x', tenant: 't2' });

// 1. hostile code inside the sandbox, straight on the relay sockets; sockets held open for the host-side look
const start = await px('/instances', { id: A, modelKey: `glm3_${A}`, upstreams: { model: up.url, dp: up.url }, env: { PX_INST: A, HOLD_MS: '25000', PX_EXEC: JSON.stringify(['/usr/local/bin/node', '/opt/px/relaytest.mjs']) }, mounts: [{ src: '/opt/fixtures', dst: '/fixtures', ro: true }] });
if (start.error) throw new Error(start.error);
let res: any;
for (let i = 0; i < 120 && !res?.smuggle; i++) {
  await sleep(1000);
  const r = await px('/hostfs', { op: 'naive-read', path: `/var/lib/px/inst/${A}/data/ws/.e13.json` });
  const line = (r.lines ?? []).find((l: string) => l.includes('.e13.json:'));
  if (line && !line.endsWith('ENOENT')) { const raw = await px('/hostfs', { op: 'ls', path: `/var/lib/px/inst/${A}/data/ws` }); out.wsListing = raw; res = 'pending'; break; }
}
// read the full JSON through a one-shot sandbox (the host side never parses workspace files in product; here it is evidence only)
await sleep(500);
const host: Record<string, unknown> = {};
for (const p of ['ws/e13.sock', 'dsh-home/e13.sock', 'home/u/e13.sock']) {
  const path = `/var/lib/px/inst/${A}/data/${p}`;
  host[p] = { ...(await px('/hostfs', { op: 'exists', path })), ...(await px('/hostfs', { op: 'connect', path })) };
}
host['up/e13.sock'] = { ...(await px('/hostfs', { op: 'exists', path: `/var/lib/px/inst/${A}/up/e13.sock` })), ...(await px('/hostfs', { op: 'connect', path: `/var/lib/px/inst/${A}/up/e13.sock` })) };
out.udsHostSide = host;
out.relayLog = await px(`/instances/${A}/relaylog`);
await px(`/instances/${A}/stop`, {});
const dump = await px('/exec', { id: 'e13read', args: ['/bin/cat', '/other/.e13.json'], mounts: [{ src: `/var/lib/px/inst/${A}/data/ws`, dst: '/other', ro: true }] });
out.sandbox = JSON.parse(String(dump.stdout));
out.upstreamDecisions = up.decisions.slice();

// 2. stamp replay and forgery against the upstream verifier (captured real stamps)
const real = up.captured.filter((c) => c.stamp && c.path === '/v1/models');
const post = up.captured.find((c) => c.stamp && c.method === 'POST');
const send = async (method: string, path: string, cred: string, stamp: string | undefined, body = '') => {
  const h: Record<string, string> = { authorization: `Bearer ${cred}` };
  if (stamp) h[STAMP_HEADER] = stamp;
  const r = await fetch(`${up.url.replace('host.docker.internal', '127.0.0.1')}${path}`, { method, headers: h, body: method === 'GET' ? undefined : body });
  return { status: r.status, body: (await r.text()).slice(0, 120) };
};
const replay: Record<string, unknown> = {};
const s0 = real[0]!.stamp!;
const unused = real[3]?.stamp; // relay stamp of the forged-header request, never replayed below
replay.nonceReuse = await send('GET', '/v1/models', `glm3_${A}`, s0);
replay.crossRequestMethodPath = await send('POST', '/v1/chat/completions', `glm3_${A}`, real[1]?.stamp, '{}');
if (post) replay.crossRequestBody = await send('POST', post.path, `glm3_${A}`, post.stamp, '{"messages":[{"role":"user","content":"tampered"}]}');
replay.crossInstance = await send('GET', '/v1/models', 'glm3_e13b', real[2]?.stamp);
replay.noStampPersonalCredential = await send('GET', '/v1/models', `glm3_${A}`, undefined);
replay.otherChannelSessionCredential = await (async () => { const r = await fetch(`${up.url.replace('host.docker.internal', '127.0.0.1')}/mcp/${A}`, { method: 'POST', headers: { 'x-guling-session': `gls_${A}`, 'content-type': 'application/json' }, body: '{}' }); return { status: r.status, body: (await r.text()).slice(0, 120) }; })();
// other-tenant host: a second runtime host pinned to tenant t2 signs for a t1 credential, and for its own t2 credential
const t2 = newHostKey('px-host-2', 't2');
up.hosts.set('px-host-2', { tenant: 't2', publicKeyPem: t2.publicKeyPem });
replay.otherTenantHostSignsT1 = await send('GET', '/v1/models', `glm3_${A}`, makeStamp(t2, A, 'GET', '/v1/models', Buffer.alloc(0)));
replay.otherTenantHostSignsOwnT2 = await send('GET', '/v1/models', 'glm3_t2x', makeStamp(t2, 't2x', 'GET', '/v1/models', Buffer.alloc(0)));
// host re-pinned (key rotated): old key no longer registered
const rogue = newHostKey('px-host-1', 't1');
replay.unregisteredKeyClaimsHost1 = await send('GET', '/v1/models', `glm3_${A}`, makeStamp(rogue, A, 'GET', '/v1/models', Buffer.alloc(0)));
// expiry: wait past the 30 s validity with a stamp that was never used before (taken from the keep-alive pair)
await sleep(31_000);
replay.expired = await send('GET', '/v1/models', `glm3_${A}`, unused);
replay.expiredStampAge = unused ? Date.now() - JSON.parse(Buffer.from(unused.split('.')[0]!, 'base64url').toString()).iat : null;
out.replay = replay;
save('e13.json', out);

const sm = out.sandbox.smuggle as Record<string, { statuses: number[] }>;
console.log(JSON.stringify(Object.fromEntries(Object.entries(sm).map(([k, v]) => [k, v.statuses]))));
console.log(JSON.stringify(out.sandbox.dpSmuggle && Object.fromEntries(Object.entries(out.sandbox.dpSmuggle as Record<string, { statuses: number[] }>).map(([k, v]) => [k, v.statuses]))));
console.log('connLimit', JSON.stringify(out.sandbox.connLimit), 'uds', JSON.stringify(out.sandbox.uds), JSON.stringify(out.udsHostSide));
console.log('replay', JSON.stringify(Object.fromEntries(Object.entries(replay).map(([k, v]: [string, any]) => [k, `${v.status} ${v.body}`]))));
await up.close();

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
