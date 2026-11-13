#!/usr/bin/env node
// V2b: Guling-managed executor. The orchestrator session (cloud model) calls a delegate tool; Guling opens a
// linked ACP session on the local executor model, mounted with the same identity, and returns its answer.
import { allowOnce, agentText } from './acp-harness.ts';
import { startRig, workdir, writeResult } from './common.ts';
import { IDENTITY_HEADER, startStubMcp, type StubMcp } from './stub-mcp.ts';

const rig = await startRig();
const result: Record<string, unknown> = {};
let stub: StubMcp | undefined;
rig.dsh.onPermission = allowOnce;
try {
  const mount = (token: string) => [{ type: 'http' as const, name: 'guling', url: stub!.url, headers: [{ name: IDENTITY_HEADER, value: token }] }];
  const executorSessions: string[] = [];
  stub = await startStubMcp(0, async (identity, task) => {
    if (identity === undefined) return '拒绝：缺少身份';
    const child = await rig.dsh.connection.newSession({ cwd: workdir(rig.root, 'u-erin-exec'), mcpServers: mount(identity) });
    executorSessions.push(child.sessionId);
    await rig.dsh.connection.setSessionConfigOption({ sessionId: child.sessionId, configId: 'model', value: JSON.stringify(['guling', 'sim-executor']) });
    await rig.dsh.connection.prompt({ sessionId: child.sessionId, prompt: [{ type: 'text', text: task }] });
    return `执行者摘要：${agentText(rig.dsh.updates, child.sessionId)}`;
  });

  const orch = await rig.dsh.connection.newSession({ cwd: workdir(rig.root, 'u-erin'), mcpServers: mount('tok-ERIN') });
  const task = '[[call:*lookup_patient {"handle":"h_42"}]]';
  const res = await rig.dsh.connection.prompt({
    sessionId: orch.sessionId,
    prompt: [{ type: 'text', text: `[[call:*delegate_executor ${JSON.stringify({ task })}]]` }],
  });
  const byModel = (model: string) => rig.sim.requests.filter((r) => r.body.model === model).length;
  result.stopReason = res.stopReason;
  result.orchestratorReply = agentText(rig.dsh.updates, orch.sessionId);
  result.stubCalls = stub.calls.map((c) => ({ tool: c.tool, identity: c.identity }));
  result.requestsByModel = { orchestrator: byModel('sim-orchestrator'), executor: byModel('sim-executor') };
  const lookup = stub.calls.find((c) => c.tool === 'lookup_patient');
  result.pass =
    lookup?.identity === 'tok-ERIN' &&
    (result.requestsByModel as { executor: number }).executor > 0 &&
    String(result.orchestratorReply).includes('patient h_42');
} catch (error) {
  result.error = String(error);
  result.stderrTail = rig.dsh.stderr.join('').slice(-3000);
  result.pass = false;
} finally {
  await rig.close();
  await stub?.close();
}
writeResult('v2b-executor', result);
console.log(JSON.stringify(result, null, 2));
process.exit(result.pass ? 0 : 1);
