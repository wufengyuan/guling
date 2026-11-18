// Placeholder process for the in-process fake kernel: lives until stdin closes. It also plays the kernel's own
// session store (ADR-0017): state lives in <instance>/state/sessions.json, reported once at start on stdout and
// rewritten on every `save` line from the driver. Kept across an in-place restart only if `state` is a state dir.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = '../state/sessions.json'; // cwd is the launch directory
let sessions = {};
try {
  if (existsSync(file)) sessions = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  sessions = {};
}
// Like a real kernel, the model credential comes from the environment (spec 013): report the injected secrets
// (everything but the launcher's own variables) so the in-process driver can send them to the model endpoint.
const own = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ']);
// Only *_KEY variables (the model credential), not the whole environment.
const secrets = Object.fromEntries(Object.entries(process.env).filter(([k]) => !own.has(k) && /^[A-Z][A-Z0-9_]*_KEY$/.test(k)));
// A personal-composition plan carries a patch argument: the driver then offers its native permission-asking tool.
const personal = process.argv.slice(2).some((a) => a === '--patch' || a === 'fake-personal');
process.stdout.write(`${JSON.stringify({ type: 'state', sessions, secrets, personal })}\n`);
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString();
  for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    try {
      const message = JSON.parse(line);
      if (message.type === 'save') {
        sessions[message.session.id] = message.session;
        writeFileSync(file, JSON.stringify(sessions));
      }
    } catch {
      // not a save line (or no state directory): ignore
    }
  }
});
process.stdin.on('end', () => process.exit(0));
