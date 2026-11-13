#!/usr/bin/env node
// Dumps the tool definitions (name, description, JSON schema) the model receives in a default ACP session.
import { startRig, workdir, writeResult } from './common.ts';

const rig = await startRig();
try {
  const s = await rig.dsh.connection.newSession({ cwd: workdir(rig.root, 'u-dump'), mcpServers: [] });
  await rig.dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '[[say:hi]]' }] });
  const req = rig.sim.requests.at(-1)!.body;
  writeResult('tools-default', { system: req.messages.filter((m) => m.role === 'system').map((m) => m.content), tools: req.tools });
  console.log((req.tools ?? []).map((t) => t.function.name).join(' '));
} finally {
  await rig.close();
}
