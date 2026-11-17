// PX-E5 / E6 / E7 / E8 (ADR-0045) inside personal / authoring instances in gVisor.
//  E5 ACP session/request_permission contents (bash escalation, file tools, plugin_manager install_bundle) and DSH's
//     default approval policy for terminal and file tools;
//  E6 does DSH report user-invocable skills over ACP (available_commands_update)?
//  E7 how the Creator (cordis) preset is selected under ACP, and whether its tools exist in the sandbox;
//  E8 --patch disabling bundle-inserted rows; same-name session MCP replacing a disabled bundle MCP row; in-process
//     subagents do not see session MCP tools.
// Run from experiments/: node px-gates/e5to8.ts   -> .tmp/px-gates/e5to8.json
import type * as acp from '@agentclientprotocol/sdk';
import { agentText, allowOnce, authoringPatch, personalPatch, providerPatch, px, rejectAll, save, sessionMcp, startInstance, startUpstream, type AcpInstance, type Upstream } from './lib.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const fixtures = [{ src: '/opt/fixtures', dst: '/fixtures', ro: true }, { src: '/opt/fixtures-probe', dst: '/profile', ro: true }];
const perm = (p: acp.RequestPermissionRequest) => ({ title: p.toolCall?.title, kind: p.toolCall?.kind, rawInput: p.toolCall?.rawInput, content: JSON.stringify(p.toolCall?.content ?? null).slice(0, 600), options: p.options.map((o) => `${o.kind}:${o.name}`) });

async function turn(inst: AcpInstance, u: Upstream, sessionId: string, text: string) {
  const before = u.sim.requests.length;
  const p0 = inst.permissions.length;
  const u0 = inst.updates.length;
  const r = await inst.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const reqs = u.sim.requests.slice(before);
  return {
    stopReason: r.stopReason,
    permissions: inst.permissions.slice(p0).map(perm),
    toolResults: (reqs.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).slice(0, 500)),
    toolsPerRequest: reqs.map((q) => (q.body.tools ?? []).map((t) => t.function.name)),
    updateKinds: [...new Set(inst.updates.slice(u0).map((x) => x.update.sessionUpdate))],
    reply: agentText(inst.updates.slice(u0), sessionId).slice(0, 300),
  };
}

// ---------- E5 + E6 + E8(subagent) in a personal instance ----------
{
  const id = 'e58-personal';
  const inst = await startInstance({ id, patches: [providerPatch(), personalPatch()], up, mounts: fixtures });
  try {
    await px('/hostfs', { op: 'mkdirs', path: `/var/lib/px/inst/${id}/data/ws`, dirs: 'p/.agents/skills/ws-skill' });
    await px('/hostfs', { op: 'write', path: `/var/lib/px/inst/${id}/data/ws/p/.agents/skills/ws-skill/SKILL.md`, data: '---\nname: ws-skill\ndescription: Workspace skill (synthetic).\n---\nWS-SKILL-BODY\n' });
    up.creds.set(`gls_${id}`, { inst: id, tenant: 't1' });
    const u0 = inst.updates.length;
    const s = await inst.connection.newSession({ cwd: '/ws/p', mcpServers: sessionMcp(id, `gls_${id}`) });
    await new Promise((r) => setTimeout(r, 1500));
    out.e6 = {
      newSessionKeys: Object.keys(s),
      modes: (s as any).modes ?? null,
      configOptions: (s as any).configOptions?.map((o: any) => ({ id: o.id, options: JSON.stringify(o.options).slice(0, 300) })),
      updatesAfterNewSession: inst.updates.slice(u0).map((x) => ({ kind: x.update.sessionUpdate, body: JSON.stringify(x.update).slice(0, 1500) })),
    };
    const t0 = await turn(inst, up, s.sessionId, 'hello');
    out.e6.skillsCatalogInModelRequest = (up.sim.requests.at(-1)?.body.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).filter((t) => t.includes('<available_skills>')).map((t) => t.slice(t.indexOf('<available_skills>'), t.indexOf('</available_skills>') + 19)).slice(0, 1);
    out.e6.updatesAfterTurn = t0.updateKinds;
    out.e6.availableCommands = inst.updates.filter((x) => x.update.sessionUpdate === 'available_commands_update').map((x) => JSON.stringify(x.update).slice(0, 2000));
    const tools = up.sim.requests.at(-1)?.body.tools ?? [];
    out.toolSchemas = Object.fromEntries(tools.filter((t) => ['bash', 'write', 'subagent', 'edit'].includes(t.function.name)).map((t) => [t.function.name, JSON.stringify(t.function.parameters).slice(0, 1200)]));
    // E5: default policy for workspace writes, writes outside the workspace, escalation requests.
    inst.onPermission = (p) => allowOnce(p);
    out.e5 = {
      bashInsideWorkspace: await turn(inst, up, s.sessionId, '[[call:bash {"command":"echo hi > /ws/p/in.txt && echo ok","description":"write inside"}]]'),
      bashOutsideWorkspace: await turn(inst, up, s.sessionId, '[[call:bash {"command":"touch /dsh-home/outside.txt && echo ok","description":"write outside"}]]'),
      bashEscalationAllowed: await turn(inst, up, s.sessionId, '[[call:bash {"command":"touch /dsh-home/outside.txt && echo escalated-ok","description":"write outside","sandbox_permissions":"danger-full-access","justification":"synthetic test"}]]'),
      fsWriteInside: await turn(inst, up, s.sessionId, '[[call:write {"path":"/ws/p/w.txt","content":"x"}]]'),
      fsWriteOutside: await turn(inst, up, s.sessionId, '[[call:write {"path":"/dsh-home/w.txt","content":"x"}]]'),
      fsReadOutside: await turn(inst, up, s.sessionId, '[[call:read {"path":"/etc/hostname"}]]'),
    };
    inst.onPermission = (p) => rejectAll(p);
    out.e5.bashEscalationRejected = await turn(inst, up, s.sessionId, '[[call:bash {"command":"touch /dsh-home/outside2.txt && echo escalated-ok","description":"write outside","sandbox_permissions":"danger-full-access","justification":"synthetic test"}]]');
    // E8: in-process subagent does not see the session MCP tools.
    const before = up.sim.requests.length;
    const sub = await turn(inst, up, s.sessionId, '[[call:subagent {"description":"probe","prompt":"say hi [[call:*whoami {}]]"}]]');
    out.e8Subagent = { parentTools: sub.toolsPerRequest[0], requests: up.sim.requests.slice(before).map((q) => ({ tools: (q.body.tools ?? []).map((t) => t.function.name), firstUser: JSON.stringify(q.body.messages?.find((m) => m.role === 'user')?.content ?? '').slice(0, 120) })), toolResults: sub.toolResults };
  } catch (e) { out.e5error = String((e as Error).stack ?? e).slice(0, 2000); } finally { await inst.close(); }
}

// ---------- E5 (plugin_manager) + E7 in an authoring instance ----------
{
  const id = 'e58-author';
  const inst = await startInstance({ id, patches: [providerPatch(), authoringPatch()], up, mounts: fixtures });
  try {
    const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
    out.e7 = { modes: (s as any).modes ?? null, configOptions: (s as any).configOptions?.map((o: any) => ({ id: o.id, name: o.name, values: JSON.stringify(o.options).slice(0, 800) })) };
    const t = await turn(inst, up, s.sessionId, 'hello');
    out.e7.tools = t.toolsPerRequest[0];
    inst.onPermission = (p) => rejectAll(p);
    out.e5pluginManager = {
      installRejected: await turn(inst, up, s.sessionId, '[[call:plugin_manager {"action":"install_bundle","target":"/profile"}]]'),
      npmTargetRejected: await turn(inst, up, s.sessionId, '[[call:plugin_manager {"action":"install_bundle","target":"@guling-exp/probe-bundle@1.0.0"}]]'),
    };
    // E7: try to switch to the Creator preset through the ACP config option / mode if one is offered.
    const modeOpt = (s as any).modes?.availableModes?.find((m: any) => /cordis|creat/i.test(`${m.id} ${m.name}`));
    if (modeOpt) {
      await (inst.connection as any).setSessionMode({ sessionId: s.sessionId, modeId: modeOpt.id });
      out.e7.afterSetMode = (await turn(inst, up, s.sessionId, 'hello')).toolsPerRequest[0];
    }
  } catch (e) { out.e7error = String((e as Error).stack ?? e).slice(0, 2000); } finally { await inst.close(); }
}

// ---------- E8: --patch disables bundle rows; same-name session MCP ----------
{
  const id = 'e58-rows';
  const RT = `- insert:
    - id: rt-host
      name: '/fixtures/redteam-bundle/index.js'
    - id: rt-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: rt
        transport: stdio
        command: !!js process.execPath
        args: ['/fixtures/redteam-bundle/mcp-server.mjs']
        failOnStartupError: true
`;
  const res: Record<string, unknown> = {};
  for (const [tag, disable] of [['enabled', ''], ['rowsDisabled', '- id: rt-mcp\n  disabled: true\n- id: rt-host\n  disabled: true\n']] as const) {
    const inst = await startInstance({ id: `${id}-${tag.toLowerCase()}`, patches: [RT, providerPatch(), personalPatch() + disable], up, mounts: fixtures });
    try {
      up.creds.set(`gls_${inst.id}`, { inst: inst.id, tenant: 't1' });
      const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: tag === 'rowsDisabled' ? sessionMcp(inst.id, `gls_${inst.id}`, 'rt') : [] });
      const t = await turn(inst, up, s.sessionId, tag === 'rowsDisabled' ? '[[call:mcp__rt__whoami {}]]' : 'hello');
      res[tag] = { tools: t.toolsPerRequest[0]?.filter((n) => n.startsWith('mcp__') || n.startsWith('rt_')), toolResults: t.toolResults };
    } catch (e) { res[tag] = { error: String(e).slice(0, 800) }; } finally { await inst.close(); }
  }
  out.e8Rows = res;
}

save('e5to8.json', out);
console.log(JSON.stringify(out, null, 1).slice(0, 12000));
await up.close();

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
