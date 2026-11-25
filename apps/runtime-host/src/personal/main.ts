// Host process of a personal host (spec 039 design 3.1 step 6): started by the launcher through setpriv as uid 10010
// with no capabilities. Its only link to the launcher is the inherited IPC channel; it never reads the host secret or
// the mTLS key from a file — the launcher's first message carries them (N6).
import { suiteFromEnv } from '@guling/crypto';
import { LauncherLink } from './link.ts';
import { startPersonalHost } from './host.ts';

if (process.send === undefined) {
  console.error('the personal host process must be started by the launcher');
  process.exit(1);
}
const env = process.env;
const link = new LauncherLink((msg) => process.send!(msg));
process.on('message', (msg, handle) => link.receive(msg, handle));
process.on('disconnect', () => {
  link.failAll();
  process.exit(1);
});
const init = await link.init;
const intake = env.HOST_CLASS === 'intake';
// Spec 043 AC2: the non-production personal host (authoring instances; needs the package source upstream).
const nonprod = env.HOST_CLASS === 'personal-nonprod';
const model = env.RELAY_UPSTREAM_MODEL;
const dp = env.RELAY_UPSTREAM_DP;
// Spec 041 AC5: an intake host has no relay upstream at all; setting one is a configuration error.
if (intake && (model !== undefined || dp !== undefined || env.RELAY_UPSTREAM_PKG !== undefined)) {
  console.error('HOST_CLASS=intake must not set any RELAY_UPSTREAM_*');
  process.exit(1);
}
if (!intake && (model === undefined || dp === undefined)) {
  console.error('RELAY_UPSTREAM_MODEL and RELAY_UPSTREAM_DP are required');
  process.exit(1);
}
if (nonprod && env.RELAY_UPSTREAM_PKG === undefined) {
  console.error('HOST_CLASS=personal-nonprod needs RELAY_UPSTREAM_PKG (the author view)');
  process.exit(1);
}
const host = await startPersonalHost({
  // Spec 021 A1: the stamp key follows the suite (the entry point already refused anything but intl in part 1).
  suite: suiteFromEnv(env),
  link,
  init,
  root: '/var/lib/guling/p',
  hostClass: intake ? 'intake' : nonprod ? 'personal-nonprod' : 'personal',
  // An intake host never relays: placeholders that no route reaches (intake hosts refuse /instances).
  upstreams: {
    model: { url: model ?? 'https://intake-host.invalid', ...(env.RELAY_SERVERNAME_MODEL ? { servername: env.RELAY_SERVERNAME_MODEL } : {}) },
    dp: { url: dp ?? 'https://intake-host.invalid', ...(env.RELAY_SERVERNAME_DP ? { servername: env.RELAY_SERVERNAME_DP } : {}) },
    // Spec 040 AC4: the package source, reached only from preparation sandboxes.
    ...(env.RELAY_UPSTREAM_PKG ? { pkg: { url: env.RELAY_UPSTREAM_PKG, ...(env.RELAY_SERVERNAME_PKG ? { servername: env.RELAY_SERVERNAME_PKG } : {}) } } : {}),
  },
  port: Number(env.PORT ?? 7070),
  host: env.HOST ?? '0.0.0.0',
  connMax: (() => {
    const n = Number(env.RELAY_CONN_MAX ?? 16);
    if (!Number.isInteger(n) || n < 1 || n > 256) throw new Error('RELAY_CONN_MAX must be an integer 1–256');
    return n;
  })(),
  dpRpm: (() => {
    const n = Number(env.RELAY_DP_RPM_PER_INSTANCE ?? 600);
    if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new Error('RELAY_DP_RPM_PER_INSTANCE must be a positive integer');
    return n;
  })(),
  onRecycle: () => void host.close().finally(() => process.exit(0)),
});
console.log(JSON.stringify({ msg: 'runtime-host listening', hostClass: intake ? 'intake' : nonprod ? 'personal-nonprod' : 'personal', port: host.port, stampKeyId: host.stampKey.keyId }));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => void host.close().then(() => process.exit(0)));
