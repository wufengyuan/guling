#!/usr/bin/env node
// Debug: which configuration makes AGENTS.md reach the model?
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { startDsh } from './acp-harness.ts';
import { providerPatch } from './common.ts';
import { securityPatch } from './security-patch.ts';

const sim = await startSimModel();
const variants: Record<string, string[]> = {
  plain: [],
  markerOnly: ["- id: agent-instructions\n  config:\n    projectRootMarkers: ['.guling-root']\n"],
  security: [securityPatch()],
};
for (const [name, extra] of Object.entries(variants)) {
  const root = mkdtempSync(join(resolve(import.meta.dirname, '../../.data'), 'dbg-'));
  const user = join(root, 't', 's', 'u');
  mkdirSync(user, { recursive: true });
  writeFileSync(join(root, 't', '.guling-root'), '');
  writeFileSync(join(root, 't', 'AGENTS.md'), 'TENANT-X');
  writeFileSync(join(user, 'AGENTS.md'), 'USER-X');
  const dsh = await startDsh({ dshHome: join(root, 'home'), patches: [providerPatch(sim.url), ...extra], env: { GULING_MODEL_KEY: 'k', HOME: join(root, 'h'), DSH_AGENTS_HOME: join(root, 'ah') } });
  const s = await dsh.connection.newSession({ cwd: user, mcpServers: [] });
  await dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '[[say:x]]' }] });
  const p = JSON.stringify(sim.requests.at(-1)!.body);
  console.log(name, { tenant: p.includes('TENANT-X'), user: p.includes('USER-X') }, dsh.stderr.join('').split('\n').filter((l) => /instruction|AGENTS/i.test(l)).slice(0, 3));
  await dsh.close();
}
await sim.close();
