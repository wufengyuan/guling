// Process 1 of a data sandbox (spec 044 design 4.3; T001 E4). Never imports runner code; holds no secret beyond what it
// passes on. In order: (1) loopback forwarders 127.0.0.<2+index>:<sandbox port> → /run/ds/<index>.sock (the runner's
// relays, bind-mounted); (2) the credential JSON read once from fd 3, which is then closed; (3) the declared server
// `node <cwd>/<entry> <args>` under /pkg/node_modules/<root package>, its stdin / stdout being this process's stdio (MCP),
// its stderr discarded. The server's environment: the platform variables, the declared literals, GULING_CLAIMS_KEYS and the
// credentials — never this script's own GULING_* control variables.
import { spawn } from 'node:child_process';
import { closeSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join, normalize } from 'node:path';

const fail = (code: number): never => process.exit(code);
let forwards: { index: number; port: number }[];
let launch: { entry: string; args: string[]; cwd: string; rootPackage: string };
try {
  forwards = JSON.parse(process.env.GULING_DS_FORWARDS ?? '[]') as typeof forwards;
  launch = JSON.parse(process.env.GULING_LAUNCH ?? 'null') as typeof launch;
} catch {
  fail(64);
}
if ((launch! as unknown) === null || !Array.isArray(forwards!)) fail(64);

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
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'GULING_DS_FORWARDS' && k !== 'GULING_LAUNCH') env[k] = v;
for (const [k, v] of Object.entries(credentials)) if (typeof v === 'string') env[k] = v;
credentials = {};
const child = spawn(process.execPath, [entry, ...launch!.args], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.on('exit', (code) => process.exit(code ?? 70));
child.on('error', () => process.exit(71));
