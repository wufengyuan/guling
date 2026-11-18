// Host process of a personal host (spec 039 design 3.1 step 6): started by the launcher through setpriv as uid 10010
// with no capabilities. Its only link to the launcher is the inherited IPC channel; it never reads the host secret or
// the mTLS key from a file — the launcher's first message carries them (N6).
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
const model = env.RELAY_UPSTREAM_MODEL;
const dp = env.RELAY_UPSTREAM_DP;
if (model === undefined || dp === undefined) {
  console.error('RELAY_UPSTREAM_MODEL and RELAY_UPSTREAM_DP are required');
  process.exit(1);
}
const host = await startPersonalHost({
  link,
  init,
  root: '/var/lib/guling/p',
  upstreams: {
    model: { url: model, ...(env.RELAY_SERVERNAME_MODEL ? { servername: env.RELAY_SERVERNAME_MODEL } : {}) },
    dp: { url: dp, ...(env.RELAY_SERVERNAME_DP ? { servername: env.RELAY_SERVERNAME_DP } : {}) },
    // Spec 040 AC4: the package source, reached only from preparation sandboxes.
    ...(env.RELAY_UPSTREAM_PKG ? { pkg: { url: env.RELAY_UPSTREAM_PKG, ...(env.RELAY_SERVERNAME_PKG ? { servername: env.RELAY_SERVERNAME_PKG } : {}) } } : {}),
  },
  port: Number(env.PORT ?? 7070),
  host: env.HOST ?? '0.0.0.0',
  connMax: Number(env.RELAY_CONN_MAX ?? 16),
  onRecycle: () => void host.close().finally(() => process.exit(0)),
});
console.log(JSON.stringify({ msg: 'runtime-host listening', hostClass: 'personal', port: host.port, stampKeyId: host.stampKey.keyId }));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => void host.close().then(() => process.exit(0)));
