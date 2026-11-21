// Process 1 of a data sandbox (spec 044 design 4.3; T001 E4; spec 046 design 4.7). Never imports runner code; holds no
// secret beyond what it passes on. In order: (1) loopback forwarders 127.0.0.<2+index>:<sandbox port> → /run/ds/<index>.sock
// (the runner's relays, bind-mounted); (2) the credential JSON read once from fd 3, which is then closed; (3) the declared
// server `node <cwd>/<entry> <args>` under /pkg/node_modules/<root package>.
//   stdio (no `mode` in GULING_LAUNCH): the server's stdin / stdout are this process's stdio (MCP), its stderr discarded.
//   http (`mode: 'http'`, spec 046): the server's stdin / stdout / stderr are all /dev/null; once 127.0.0.1:<port> accepts a
//   connection (≤ 15 s, else exit 72), GULING_TUNNEL_IDLE idle connections to the runner's tunnel /run/mcp/t.sock are kept;
//   a tunnel's first byte opens a fresh TCP connection to 127.0.0.1:<port> and the two are spliced byte for byte (nothing is
//   parsed, changed or recorded); either end closing closes both, and another tunnel is dialled ≥ 50 ms later.
// The server's environment: the platform variables, the declared literals, GULING_CLAIMS_KEYS and the credentials — never
// any other GULING_* variable (security L6). This process writes nothing to its stdout in HTTP mode.
import { spawn } from 'node:child_process';
import { closeSync, readFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join, normalize } from 'node:path';

const fail = (code: number): never => process.exit(code);
let forwards: { index: number; port: number }[];
let launch: { entry: string; args: string[]; cwd: string; rootPackage: string; mode?: unknown; port?: unknown };
try {
  forwards = JSON.parse(process.env.GULING_DS_FORWARDS ?? '[]') as typeof forwards;
  launch = JSON.parse(process.env.GULING_LAUNCH ?? 'null') as typeof launch;
} catch {
  fail(64);
}
if ((launch! as unknown) === null || typeof launch! !== 'object' || !Array.isArray(forwards!)) fail(64);
// Security L6: a `mode` other than http (when present) or an HTTP port outside 1024–65535 never starts anything.
const http = Object.hasOwn(launch!, 'mode');
if (http && launch!.mode !== 'http') fail(64);
const port = launch!.port;
if (http && (!Number.isInteger(port) || (port as number) < 1024 || (port as number) > 65535)) fail(64);
const idleTunnels = Number(process.env.GULING_TUNNEL_IDLE ?? '5');
if (http && (!Number.isInteger(idleTunnels) || idleTunnels < 1 || idleTunnels > 33)) fail(64);

for (const f of forwards!) {
  if (!Number.isInteger(f.index) || f.index < 0 || f.index > 7 || !Number.isInteger(f.port) || f.port < 1 || f.port > 65535) fail(64);
  await new Promise<void>((resolve) => {
    const server = createServer((c) => {
      const u = connect(`/run/ds/${f.index}.sock`);
      c.pipe(u);
      u.pipe(c);
      c.on('error', () => u.destroy());
      u.on('error', () => c.destroy());
    });
    server.on('error', () => fail(65));
    server.listen(f.port, `127.0.0.${2 + f.index}`, () => resolve());
  });
}

let credentials: Record<string, string> = {};
try {
  const raw = readFileSync(3, 'utf8');
  credentials = raw === '' ? {} : (JSON.parse(raw) as Record<string, string>);
} catch {
  fail(66);
} finally {
  try {
    closeSync(3);
  } catch {
    // already closed
  }
}

const root = join('/pkg/node_modules', launch!.rootPackage);
const cwd = normalize(join(root, launch!.cwd));
// The entry is relative to the root package (intake checked it is one of its regular files).
const entry = normalize(join(root, launch!.entry));
const inside = (p: string) => p === root || p.startsWith(`${root}/`);
if (!inside(cwd) || !entry.startsWith(`${root}/`)) fail(67);
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (!k.startsWith('GULING_') || k === 'GULING_CLAIMS_KEYS')) env[k] = v;
for (const [k, v] of Object.entries(credentials)) if (typeof v === 'string') env[k] = v;
credentials = {};

if (!http) {
  const child = spawn(process.execPath, [entry, ...launch!.args], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.on('exit', (code) => process.exit(code ?? 70));
  child.on('error', () => process.exit(71));
} else {
  const serverPort = port as number;
  const child = spawn(process.execPath, [entry, ...launch!.args], { cwd, env, stdio: ['ignore', 'ignore', 'ignore'] });
  child.on('exit', (code) => process.exit(code ?? 70));
  child.on('error', () => process.exit(71));
  // stdin is the runner's pipe (never written): drained so it never fills.
  process.stdin.resume();

  const reachable = () =>
    new Promise<boolean>((resolve) => {
      const s = connect(serverPort, '127.0.0.1');
      s.once('connect', () => (s.destroy(), resolve(true)));
      s.once('error', () => (s.destroy(), resolve(false)));
    });
  const started = Date.now();
  while (!(await reachable())) {
    if (Date.now() - started >= 15_000) {
      child.kill('SIGKILL');
      fail(72);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  /** One idle tunnel: dialled into the runner, spliced to the server on its first byte, replaced when it ends. */
  const tunnel = (backoffMs = 50): void => {
    const t = connect('/run/mcp/t.sock');
    let upstream: Socket | undefined;
    let done = false;
    let connected = false;
    const end = () => {
      if (done) return;
      done = true;
      t.destroy();
      upstream?.destroy();
      // A used or dropped tunnel is replaced ≥ 50 ms later; a failed dial backs off up to 1 s.
      setTimeout(() => tunnel(connected ? 50 : Math.min(backoffMs * 2, 1_000)), connected ? 50 : backoffMs);
    };
    t.once('connect', () => (connected = true));
    t.once('data', (first: Buffer) => {
      t.pause();
      upstream = connect(serverPort, '127.0.0.1');
      upstream.on('error', end);
      upstream.on('close', end);
      upstream.write(first);
      t.pipe(upstream);
      upstream.pipe(t);
      t.resume();
    });
    t.on('error', end);
    t.on('close', end);
  };
  for (let i = 0; i < idleTunnels; i++) tunnel();
}
