// Image check (spec 038 design 3 "OCI 规格", AC5): runsc is started through `choom -n 1000 --`; the Sentry and the
// gofer (host processes) inherit oom_score_adj 1000.
import { describe, expect, it } from 'vitest';
import { checkEnv, directSandboxScript, execNode } from './helpers.ts';

const env = checkEnv();

describe('plugin-runner image: oom_score_adj', () => {
  it('REQ-FAC-004 Sentry 与 gofer 继承 choom 设置的 oom_score_adj 1000', () => {
    const r = execNode(env.runner, directSandboxScript({ input: { op: 'list', name: 'p-none' }, holdMs: 1500 }));
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { oom: { comm: string; cmd: string; adj: string }[] };
    const sandboxProcs = out.oom.filter((p) => /runsc|gofer|sentry|exe/i.test(`${p.comm} ${p.cmd}`));
    expect(sandboxProcs.length).toBeGreaterThan(0);
    for (const p of sandboxProcs) expect(p.adj, `${p.comm} ${p.cmd}`).toBe('1000');
  });
});
