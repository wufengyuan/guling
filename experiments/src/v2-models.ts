#!/usr/bin/env node
// V2: (a) do subagents reuse the session-mounted MCP server + identity header?
//     (b) can different sessions / agents use different models through the gateway?
import { allowOnce, agentText } from './acp-harness.ts';
import { startRig, workdir, writeResult } from './common.ts';
import { IDENTITY_HEADER, startStubMcp } from './stub-mcp.ts';

const rig = await startRig();
const stub = await startStubMcp();
rig.dsh.onPermission = allowOnce;
const result: Record<string, unknown> = {};
try {
  const mount = (token: string) => [{ type: 'http' as const, name: 'guling', url: stub.url, headers: [{ name: IDENTITY_HEADER, value: token }] }];

  // (a) subagent identity inheritance
  const parent = await rig.dsh.connection.newSession({ cwd: workdir(rig.root, 'u-carol'), mcpServers: mount('tok-CAROL') });
  const childPrompt = '[[call:*whoami {}]]';
  const stopA = await rig.dsh.connection.prompt({
    sessionId: parent.sessionId,
    prompt: [{ type: 'text', text: `[[call:subagent ${JSON.stringify({ description: '查身份', prompt: childPrompt })}]]` }],
  });
  result.subagent = {
    stopReason: stopA.stopReason,
    reply: agentText(rig.dsh.updates, parent.sessionId),
    stubCalls: stub.calls.map((c) => ({ tool: c.tool, identity: c.identity })),
    childSawTools: rig.sim.requests
      .filter((r) => r.body.messages.some((m) => typeof m.content === 'string' && m.content.includes(childPrompt) && m.role === 'user'))
      .map((r) => (r.body.tools ?? []).map((t) => t.function.name).filter((n) => n.startsWith('mcp__'))),
  };

  // (b) per-session model selection
  const s2 = await rig.dsh.connection.newSession({ cwd: workdir(rig.root, 'u-dave'), mcpServers: mount('tok-DAVE') });
  result.configOptions = s2.configOptions;
  const before = rig.sim.requests.length;
  const modelOption = (s2.configOptions ?? []).find((o) => o.id === 'model' || o.category === 'model');
  let setResult: unknown = 'no model option advertised';
  if (modelOption && modelOption.type === 'select') {
    const flat = modelOption.options.flatMap((o) => ('options' in o ? o.options : [o]));
    const target = flat.find((o) => String(o.value).includes('sim-executor'));
    if (target) {
      setResult = await rig.dsh.connection.setSessionConfigOption({ sessionId: s2.sessionId, configId: modelOption.id, value: target.value });
    } else {
      setResult = { noExecutorChoice: flat.map((o) => o.value) };
    }
  }
  result.setModel = setResult;
  await rig.dsh.connection.prompt({ sessionId: s2.sessionId, prompt: [{ type: 'text', text: '[[say:ok]]' }] });
  result.modelsUsedAfterSwitch = rig.sim.requests.slice(before).map((r) => r.body.model);
  result.modelsUsedOverall = [...new Set(rig.sim.requests.map((r) => r.body.model))];

  const sub = result.subagent as { stubCalls: { identity?: string }[] };
  result.subagentInheritsIdentity = sub.stubCalls.some((c) => c.identity === 'tok-CAROL');
  result.perSessionModel = (result.modelsUsedAfterSwitch as string[]).includes('sim-executor');
  result.pass = result.subagentInheritsIdentity === true;
} catch (error) {
  result.error = String(error);
  result.stderrTail = rig.dsh.stderr.join('').slice(-3000);
  result.pass = false;
} finally {
  await rig.close();
  await stub.close();
}
writeResult('v2-models', result);
console.log(JSON.stringify(result, null, 2).slice(0, 6000));
process.exit(result.pass ? 0 : 1);
