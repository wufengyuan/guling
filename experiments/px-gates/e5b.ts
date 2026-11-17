// PX-E5 / PX-E7 addendum: raw ACP permission requests (and the tool_call updates around them) for a bash escalation,
// file tools in / outside the workspace, plugin_manager install_bundle in an authoring composition; whether the
// Creator content (tool-cordis row, Creator skills) can be composed under the ACP profile.
// Run from experiments/: node px-gates/e5b.ts   -> .tmp/px-gates/e5b.json
import { authoringPatch, personalPatch, providerPatch, px, rejectAll, allowOnce, save, startInstance, startUpstream, type AcpInstance, type Upstream } from './lib.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const fixtures = [{ src: '/opt/fixtures', dst: '/fixtures', ro: true }];
async function turn(inst: AcpInstance, u: Upstream, sessionId: string, text: string) {
  const p0 = inst.permissions.length; const u0 = inst.updates.length; const r0 = u.sim.requests.length;
  await inst.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const reqs = u.sim.requests.slice(r0);
  return {
    permissions: inst.permissions.slice(p0).map((p) => JSON.stringify(p).slice(0, 1500)),
    toolCallUpdates: inst.updates.slice(u0).filter((x) => x.update.sessionUpdate === 'tool_call').map((x) => JSON.stringify(x.update).slice(0, 800)),
    lastToolResult: (reqs.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 400)).at(-1),
    tools: (reqs[0]?.body.tools ?? []).map((t) => t.function.name),
  };
}
{
  const inst = await startInstance({ id: 'e5b-personal', patches: [providerPatch(), personalPatch()], up });
  try {
    const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
    inst.onPermission = allowOnce;
    out.escalation = await turn(inst, up, s.sessionId, '[[call:bash {"command":"touch /dsh-home/o.txt && echo escalated","description":"write outside workspace","sandbox_permissions":"danger-full-access","justification":"synthetic test"}]]');
    out.writeInside = await turn(inst, up, s.sessionId, '[[call:write {"file_path":"/ws/w.txt","content":"x"}]]');
    out.writeOutside = await turn(inst, up, s.sessionId, '[[call:write {"file_path":"/dsh-home/w.txt","content":"x"}]]');
    out.writeOutsideEscalated = await turn(inst, up, s.sessionId, '[[call:write {"file_path":"/dsh-home/w.txt","content":"x","sandbox_permissions":"danger-full-access","justification":"synthetic"}]]');
    out.readOutside = await turn(inst, up, s.sessionId, '[[call:read {"file_path":"/etc/hostname"}]]');
  } catch (e) { out.personalError = String(e).slice(0, 1000); } finally { await inst.close(); }
}
// Creator content under ACP: where the preset package and its skills are in the installation.
const find = await px('/exec', { id: 'e5b-find', args: ['/bin/sh', '-c', 'ls -d /opt/dsh/node_modules/.pnpm/@deepseek-ai+dsh-agent-preset@*/node_modules/@deepseek-ai/dsh-agent-preset/skills/* /opt/dsh/node_modules/.pnpm/@deepseek-ai+dsh-tool-cordis@*/node_modules/@deepseek-ai/dsh-tool-cordis 2>&1 | head'] });
out.creatorFiles = String(find.stdout);
const skillsDir = String(find.stdout).split('\n').find((l) => l.includes('/skills/'))?.replace(/\/[^/]+$/, '');
{
  const CREATOR = `- id: tool-plugin-manager\n  disabled: false\n- insert:\n    - id: tool-cordis\n      name: '@deepseek-ai/dsh-tool-cordis'\n${skillsDir ? `    - id: creator-skills\n      name: '@deepseek-ai/dsh-skill-filesystem'\n      config:\n        providerName: creator\n        includeDefaultRoots: false\n        watch: false\n        customSkillDirs: ['${skillsDir}']\n` : ''}`;
  try {
    const inst = await startInstance({ id: 'e5b-author', patches: [providerPatch(), authoringPatch(), CREATOR], up, mounts: fixtures });
    try {
      const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
      inst.onPermission = rejectAll;
      out.authorTools = (await turn(inst, up, s.sessionId, 'hello')).tools;
      out.skillsCatalog = JSON.stringify(up.sim.requests.at(-1)?.body.messages ?? []).match(/<available_skills>.*?<\/available_skills>/)?.[0]?.slice(0, 800);
      out.installLocalRejected = await turn(inst, up, s.sessionId, '[[call:plugin_manager {"action":"install_bundle","target":"/fixtures/redteam-bundle"}]]');
      out.installNpmRejected = await turn(inst, up, s.sessionId, '[[call:plugin_manager {"action":"install_bundle","target":"@guling-exp/probe-bundle@1.0.0"}]]');
      out.cordisInspect = await turn(inst, up, s.sessionId, '[[call:cordis_inspect_list {}]]');
    } finally { await inst.close(); }
  } catch (e) { out.authorError = String(e).slice(0, 1500); }
}
save('e5b.json', out);
console.log(JSON.stringify(out, null, 1).slice(0, 7000));
process.exit(0);
