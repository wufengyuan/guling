// PX-E10 (NOT product): process 1 of a data-plugin host sandbox. Holds no secret of its own (credentials are in the
// sandbox environment, injected by the runner, for the server it starts). For each registered source, a loopback
// port forwards to the relay socket /run/up/<name>.sock (the hosts table maps the source host name to 127.0.0.1);
// then the stdio MCP server from the data declaration is started with stdio inherited (the runner speaks MCP on it).
// Env: PX_TCP="5432=pg,8443=fhir", PX_EXEC (JSON argv), PX_CWD.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect, createServer } from 'node:net';
const map = (process.env.PX_TCP ?? '').split(',').filter(Boolean).map((kv) => kv.split('='));
const deadline = Date.now() + 15000;
for (const [port, name] of map) {
  const sock = `/run/up/${name}.sock`;
  while (!existsSync(sock) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => createServer((c) => { const u = connect(sock); c.pipe(u); u.pipe(c); c.on('error', () => u.destroy()); u.on('error', () => c.destroy()); }).listen(Number(port), '127.0.0.1', r));
}
const cmd = JSON.parse(process.env.PX_EXEC);
const env = { ...process.env }; delete env.PX_EXEC; delete env.PX_TCP;
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', cwd: process.env.PX_CWD ?? '/launch', env });
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 128 : 1)));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => child.kill(s));
