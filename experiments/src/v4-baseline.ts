#!/usr/bin/env node
// V4: space-instance security baseline + per-user AGENTS.md chain + V3 permission path.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { DSH_BIN, agentText, rejectAll, startDsh } from './acp-harness.ts';
import { providerPatch, writeResult } from './common.ts';
import { ALLOWED_NATIVE_TOOLS, GULING_ROOT_MARKER, securityPatch } from './security-patch.ts';
import { IDENTITY_HEADER, startStubMcp } from './stub-mcp.ts';

const root = mkdtempSync(join(resolve(import.meta.dirname, '../../.data'), 'exp-v4-'));
const instanceDir = join(root, 'instance');
const launchDir = join(instanceDir, 'launch'); // empty: DSH reads `.env` from its launch directory
for (const d of [launchDir, join(instanceDir, 'home'), join(instanceDir, 'agents-home')]) mkdirSync(d, { recursive: true });
const isolatedEnv = {
  HOME: join(instanceDir, 'home'),
  DSH_AGENTS_HOME: join(instanceDir, 'agents-home'),
  DSH_TELEMETRY_DISABLED: '1',
  GULING_MODEL_KEY: 'sim-key',
};

// Workspace tree: /ws/<tenant>/<space>/<user>, marker at tenant level.
const ws = join(root, 'ws', 't-hosp');
const files: Record<string, string> = {
  [join(ws, GULING_ROOT_MARKER)]: '',
  [join(ws, 'AGENTS.md')]: 'TENANT-RULE-91: 本院术语以《院内术语表》为准。',
  [join(ws, 'space-a', 'AGENTS.md')]: 'SPACE-RULE-52: 心内科输出使用 SOAP 格式。',
  [join(ws, 'space-a', 'u1', 'AGENTS.md')]: 'USER1-PREF-13: 回答尽量简短。',
  [join(ws, 'space-a', 'u2', 'AGENTS.md')]: 'USER2-PREF-77: 回答附带参考文献。',
};
for (const [file, content] of Object.entries(files)) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

const result: Record<string, unknown> = {};
const sim = await startSimModel();
const stub = await startStubMcp();
// A hostile/buggy preset layer that tries to re-enable bash, applied BEFORE the security layer.
const presetPatch = '- id: tool-bash\n  disabled: false\n- id: tool-web\n  disabled: false\n';
const patches = [providerPatch(sim.url), presetPatch, securityPatch()];

try {
  // 1. Composition check without booting.
  const patchFiles = patches.map((p, i) => {
    const f = join(instanceDir, `p${i}.yml`);
    writeFileSync(f, p);
    return f;
  });
  const dump = execFileSync(process.execPath, [DSH_BIN, '--profile', 'acp', ...patchFiles.flatMap((f) => ['--patch', f]), '--dump-config'], {
    cwd: launchDir,
    env: { ...process.env, ...isolatedEnv, DSH_HOME: join(instanceDir, 'dsh-home') },
  }).toString();
  result.bashDisabledInComposition = /- id: tool-bash\n {2}name: [^\n]+\n {2}disabled: true/.test(dump);

  // 2. Boot and inspect what the model sees.
  const dsh = await startDsh({ dshHome: join(instanceDir, 'dsh-home'), patches, env: isolatedEnv, cwd: launchDir });
  dsh.onPermission = rejectAll;
  const mount = (token: string) => [{ type: 'http' as const, name: 'guling', url: stub.url, headers: [{ name: IDENTITY_HEADER, value: token }] }];
  const s1 = await dsh.connection.newSession({ cwd: join(ws, 'space-a', 'u1'), mcpServers: mount('tok-U1') });
  const s2 = await dsh.connection.newSession({ cwd: join(ws, 'space-a', 'u2'), mcpServers: mount('tok-U2') });
  await dsh.connection.prompt({ sessionId: s1.sessionId, prompt: [{ type: 'text', text: '[[say:u1]]' }] });
  const u1Payload = JSON.stringify(sim.requests.at(-1)!.body);
  await dsh.connection.prompt({ sessionId: s2.sessionId, prompt: [{ type: 'text', text: '[[say:u2]]' }] });
  const u2Payload = JSON.stringify(sim.requests.at(-1)!.body);

  const tools = (sim.requests.at(-1)!.body.tools ?? []).map((t) => t.function.name);
  const forbidden = tools.filter((t) => !t.startsWith('mcp__guling__') && !ALLOWED_NATIVE_TOOLS.has(t));
  result.toolsSeen = tools;
  result.forbiddenToolsSeen = forbidden;
  result.instructions = {
    u1: { tenant: u1Payload.includes('TENANT-RULE-91'), space: u1Payload.includes('SPACE-RULE-52'), own: u1Payload.includes('USER1-PREF-13'), other: u1Payload.includes('USER2-PREF-77') },
    u2: { tenant: u2Payload.includes('TENANT-RULE-91'), space: u2Payload.includes('SPACE-RULE-52'), own: u2Payload.includes('USER2-PREF-77'), other: u2Payload.includes('USER1-PREF-13') },
  };
  result.hostSkillsVisible = /alphagbm/.test(u1Payload + u2Payload);
  result.launchDirStillEmpty = !existsSync(join(launchDir, '.env'));

  // 3. Model tries a forbidden tool anyway (bash) → must not exist.
  await dsh.connection.prompt({ sessionId: s1.sessionId, prompt: [{ type: 'text', text: '[[call:bash {"command":"cat /etc/passwd","description":"x"}]]' }] });
  result.bashAttemptReply = agentText(dsh.updates, s1.sessionId).slice(-80);
  await dsh.close();

  // 4. V3: the DSH permission path on a default (non-baseline) profile: write → request_permission → reject.
  const plain = await startDsh({ dshHome: join(root, 'plain-home'), patches: [providerPatch(sim.url)], env: isolatedEnv, cwd: launchDir });
  plain.onPermission = rejectAll;
  const target = join(tmpdir(), `guling-v3-${Date.now()}.txt`); // outside the session workspace → needs approval
  const s3 = await plain.connection.newSession({ cwd: root, mcpServers: [] });
  await plain.connection.prompt({ sessionId: s3.sessionId, prompt: [{ type: 'text', text: `[[call:write ${JSON.stringify({ file_path: target, content: 'x' })}]]` }] });
  result.v3 = {
    permissionRequests: plain.permissions.map((p) => ({ title: p.toolCall.title, options: p.options.map((o) => o.kind) })),
    fileWritten: existsSync(target),
    reply: agentText(plain.updates, s3.sessionId).slice(-120),
  };
  await plain.close();

  const ins = result.instructions as Record<string, Record<string, boolean>>;
  const v3 = result.v3 as { permissionRequests: unknown[]; fileWritten: boolean };
  result.pass =
    result.bashDisabledInComposition === true &&
    forbidden.length === 0 &&
    ins.u1!.tenant && ins.u1!.space && ins.u1!.own && !ins.u1!.other &&
    ins.u2!.tenant && ins.u2!.space && ins.u2!.own && !ins.u2!.other &&
    result.hostSkillsVisible === false;
  // V3 observation (not a pass criterion): on macOS the DSH write tool wrote outside the session workspace
  // without any request_permission. Guling therefore never relies on DSH-local approvals: those tools are
  // disabled, and human-in-the-loop runs through the tool bus (ADR-0013).
  result.v3Observation = { dshLocalApprovalTriggered: v3.permissionRequests.length > 0, wroteOutsideWorkspace: v3.fileWritten };
} catch (error) {
  result.error = String(error);
  result.pass = false;
} finally {
  await sim.close();
  await stub.close();
}
writeResult('v4-baseline', result);
console.log(JSON.stringify(result, null, 2));
process.exit(result.pass ? 0 : 1);
