// Review M3 (ADR-0045 创作实例): in-instance `plugin_manager install_bundle` is approve-to-REQUEST only. The member's
// approval is answered "reject" towards DSH (nothing is installed inside the instance); the host instead packs the draft
// in a preparation sandbox (links refused), re-prepares a fresh profile with it, and restarts the authoring instance
// with that profile mounted read-only entry by entry. Run from experiments/: node px-gates/e5c.ts -> .tmp/px-gates/e5c.json
import type * as acp from '@agentclientprotocol/sdk';
import { authoringPatch, providerPatch, px, rejectAll, save, startInstance, startUpstream } from './lib.ts';

const DSH = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';
const out: Record<string, any> = { date: new Date().toISOString() };
const up = await startUpstream();
const ID = 'e5c-author';
const patches = [providerPatch(), authoringPatch(), '- id: tool-plugin-manager\n  disabled: false\n'];
// the author's draft in the workspace (synthetic: a copy of the probe bundle); mount points must exist in the read-only sandbox root
await px('/exec', { id: ID, args: ['/bin/sh', '-c', 'cp -r /profile /ws/draft && ls /ws/draft'], mounts: [{ src: '/opt/fixtures-probe', dst: '/profile', ro: true }] });
const requests: { toolCallId: string; rawInput: unknown; frozen: string }[] = [];
{
  const inst = await startInstance({ id: ID, keepDirs: true, patches, up });
  try {
    const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
    inst.onPermission = (p: acp.RequestPermissionRequest) => {
      // review L2: exactly one prior tool_call with this id in this session; freeze its rawInput.
      const calls = inst.updates.filter((u) => u.sessionId === p.sessionId && u.update.sessionUpdate === 'tool_call' && (u.update as any).toolCallId === p.toolCall.toolCallId);
      if (calls.length === 1) { const raw = (calls[0]!.update as any).rawInput; requests.push({ toolCallId: p.toolCall.toolCallId, rawInput: raw, frozen: JSON.stringify(raw) }); }
      return rejectAll(p); // never install inside the instance; the approval becomes a host-side request
    };
    await inst.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '[[call:plugin_manager {"action":"install_bundle","target":"/ws/draft"}]]' }] });
    out.before = { tools: (up.sim.requests.at(-1)?.body.tools ?? []).map((t) => t.function.name).filter((n) => n.includes('probe')), toolResult: (up.sim.requests.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 200)) };
  } finally { await inst.close(); }
}
out.requests = requests;
const target = (requests[0]?.rawInput as { target?: string } | undefined)?.target;
out.approvedTarget = target;
// host-run preparation: pack the draft (links refused) and re-prepare a FRESH profile with it
if (target === '/ws/draft') {
  const check = await px('/exec', { id: 'e5c-check', args: ['/usr/local/bin/node', '/opt/px/pack.mjs', 'pack', '/other/draft'], mounts: [{ src: `/var/lib/px/inst/${ID}/data/ws`, dst: '/other', ro: true }] });
  out.packCheck = JSON.parse(String(check.stdout).trim().split('\n').pop()!).ok;
  const prep = await px('/exec', { id: 'e5c-prep', timeoutMs: 300_000, hostUds: 'none', mounts: [{ src: `/var/lib/px/inst/${ID}/data/ws`, dst: '/other', ro: true }],
    args: ['/bin/sh', '-c', `cd /home/u && npm pack /other/draft --pack-destination /home/u --cache /home/u/.npm >/dev/null 2>&1 && node ${DSH} plugin --profile acp add /home/u/$(ls /home/u | grep tgz) --ignore-scripts 2>&1 | tail -2; echo rc=$?`] });
  out.prepare = { code: prep.code, stdout: String(prep.stdout).slice(-400) };
  const src = '/var/lib/px/inst/e5c-prep/data/dsh-home/profiles/acp';
  const RO = ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
  const inst = await startInstance({ id: ID, keepDirs: true, patches, up,
    mounts: [{ src: `${src}/node_modules`, dst: '/dsh-home/profiles/acp/node_modules', ro: true }, ...RO.map((f) => ({ src: `${src}/${f}`, dst: `/dsh-home/profiles/acp/${f}`, ro: true }))],
    precreate: ['dsh-home/profiles/acp/node_modules'], prewrite: Object.fromEntries(RO.map((f) => [`dsh-home/profiles/acp/${f}`, ''])) });
  try {
    const s = await inst.connection.newSession({ cwd: '/ws', mcpServers: [] });
    await inst.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '[[call:*whoami {}]]' }] });
    out.after = { tools: (up.sim.requests.at(-1)?.body.tools ?? []).map((t) => t.function.name).filter((n) => n.includes('probe')), toolResult: (up.sim.requests.at(-1)?.body.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 200)) };
  } finally { await inst.close(); }
}
save('e5c.json', out);
console.log(JSON.stringify(out, null, 1).slice(0, 4000));
await up.close();
process.exit(0);
