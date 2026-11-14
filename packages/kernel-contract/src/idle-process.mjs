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
process.stdout.write(`${JSON.stringify({ type: 'state', sessions })}\n`);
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
