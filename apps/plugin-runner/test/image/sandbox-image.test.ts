// Image check (spec 038 AC5): the dedicated sandbox root, the read-only compile cache and the runner's self-check
// probe, against the built image and the real runsc. Run only by `pnpm plugin-runner:image:check`.
import { describe, expect, it } from 'vitest';
import { callBmi, checkEnv, control, directSandboxScript, ensureLoaded, execNode, exec, verdict } from './helpers.ts';

const env = checkEnv();

describe('plugin-runner image: sandbox root', () => {
  it('NFR-SEC-001 沙箱根顶层清单与登记一致，不含 /run/secrets、/run/plugin、两个卷、运行器代码与 mcp-kit 主入口，预建 /plugin', () => {
    const manifest = JSON.parse(exec(env.runner, ['cat', '/opt/plugin-sandbox/manifest.json']).stdout) as { topLevel: string[] };
    expect(manifest.topLevel).toContain('plugin');
    for (const forbidden of ['run', 'app']) expect(manifest.topLevel).not.toContain(forbidden);
    const r = execNode(env.runner, directSandboxScript({ probe: true, input: { op: 'probe' } }));
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { code: number; stdout: string };
    expect(out.code).toBe(0);
    const report = JSON.parse(out.stdout) as { uid: number; root: string[]; present: string[]; interfaces: string[]; writes: Record<string, string> };
    expect(report.root).toEqual(manifest.topLevel.toSorted());
    expect(report.present).toEqual([]);
    expect(report.uid).toBe(65534);
    expect(report.interfaces).toEqual(['lo']);
    for (const dir of ['/', '/tmp', '/dev/shm', '/dev', '/plugin', '/opt/app', '/opt/app/compile-cache']) expect(report.writes[dir]).not.toBe('writable');
    // mcp-kit main entry (node:http) is not in the sandbox root.
    const kit = exec(env.runner, ['ls', '/opt/plugin-sandbox/rootfs/opt/app/node_modules/@guling/mcp-kit']);
    expect(kit.stdout.split('\n').filter(Boolean).toSorted()).toEqual(['package.json', 'plugin.js']);
  });

  it('REQ-FAC-004 只读编译缓存可用且不影响运行', async () => {
    const cache = exec(env.runner, ['sh', '-c', 'ls /opt/plugin-sandbox/rootfs/opt/app/compile-cache | head -1; stat -c %u:%a /opt/plugin-sandbox/rootfs/opt/app/compile-cache']);
    const [entry, owner] = cache.stdout.trim().split('\n');
    expect(entry).toBeTruthy();
    expect(owner).toBe('0:755');
    await ensureLoaded(env);
    const res = await callBmi(env, 170, 65);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('structuredContent');
  });

  it('NFR-SEC-001 自检探针确认沙箱内看不到密钥、卷与运行器代码', async () => {
    const state = await control(env, 'GET', '/state');
    expect(state.status).toBe(200);
    expect(state.body.sandbox).toBe('gvisor');
    const v = await verdict(env);
    expect(v.clean).toBe(true);
  });
});
