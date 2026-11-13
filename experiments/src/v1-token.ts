#!/usr/bin/env node
// V1: can a per-user identity token reach the PEP through DSH without the model seeing it?
// Approach under test: ACP session/new with a per-session Streamable HTTP MCP server + header.
import { allowOnce, agentText } from './acp-harness.ts';
import { startRig, workdir, writeResult } from './common.ts';
import { IDENTITY_HEADER, identityLabel, startStubMcp } from './stub-mcp.ts';

const rig = await startRig();
const stub = await startStubMcp();
rig.dsh.onPermission = allowOnce;
const result: Record<string, unknown> = {};
try {
  const users = [
    { user: 'u-alice', token: 'tok-ALICE-7f3a' },
    { user: 'u-bob', token: 'tok-BOB-91c2' },
  ];
  const sessions = [];
  for (const u of users) {
    const s = await rig.dsh.connection.newSession({
      cwd: workdir(rig.root, u.user),
      mcpServers: [{ type: 'http', name: 'guling', url: stub.url, headers: [{ name: IDENTITY_HEADER, value: u.token }] }],
    });
    sessions.push({ ...u, sessionId: s.sessionId });
  }
  // Run both sessions concurrently in the same DSH process.
  const prompts = await Promise.all(
    sessions.map((s) => rig.dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '我是谁？[[call:*whoami {}]]' }] })),
  );

  const modelPayload = JSON.stringify(rig.sim.requests.map((r) => r.body));
  result.sessions = sessions.map((s, i) => ({
    user: s.user,
    stopReason: prompts[i]!.stopReason,
    reply: agentText(rig.dsh.updates, s.sessionId),
  }));
  result.stubCalls = stub.calls;
  result.permissionRequests = rig.dsh.permissions.map((p) => ({ title: p.toolCall.title, kind: p.toolCall.kind, options: p.options.map((o) => o.kind) }));
  result.toolNamesSeenByModel = [...new Set(rig.sim.requests.flatMap((r) => (r.body.tools ?? []).map((t) => t.function.name)))];
  result.tokenVisibleToModel = users.some((u) => modelPayload.includes(u.token));

  const identities = stub.calls.filter((c) => c.tool === 'whoami').map((c) => c.identity).toSorted();
  const pass =
    identities.length === 2 &&
    identities[0] === 'tok-ALICE-7f3a' &&
    identities[1] === 'tok-BOB-91c2' &&
    result.tokenVisibleToModel === false &&
    (result.sessions as { reply: string }[]).every((s, i) => s.reply.includes(identityLabel(users[i]!.token)));
  result.pass = pass;
} catch (error) {
  result.error = String(error);
  result.stderrTail = rig.dsh.stderr.join('').slice(-3000);
  result.pass = false;
} finally {
  await rig.close();
  await stub.close();
}
writeResult('v1-token', result);
console.log(JSON.stringify(result, null, 2));
process.exit(result.pass ? 0 : 1);
