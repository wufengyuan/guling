// Workspace persistence (2026-11-29, prototype period): with a keep root (WORKSPACE_KEEP_DIR) each instance's `data/ws` is
// a bind mount of `<keep>/<T>/<S>/<M>/<P>`, so a member's workspace (authoring drafts included) survives rebuilds, host
// container restarts and redeploys. Privileged operations are faked; paths, ownership and ordering run for real.
import { afterEach, describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LauncherError } from '../src/launcher-protocol.ts';
import { safeRemove } from '../src/launcher/fsops.ts';
import { handOverPlan } from '../src/launcher/paths.ts';
import type { LauncherSys } from '../src/launcher/launcher.ts';
import { launcherRig, M, M2, params, S, T, type Rig } from './launcher-fixture.ts';

const rigs: Rig[] = [];
const rig = (keep: string | undefined) => {
  const r = launcherRig(keep === undefined ? {} : { workspaceKeep: keep });
  rigs.push(r);
  return r;
};
const extra: string[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.launcher.shutdownAll();
    rmSync(r.dir, { recursive: true, force: true });
  }
  for (const d of extra.splice(0)) rmSync(d, { recursive: true, force: true });
});
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof LauncherError ? e.code : String(e)));

function keepRoot(): string {
  const base = join(import.meta.dirname, '../../../.tmp/runtime-host-test');
  mkdirSync(base, { recursive: true });
  const k = join(base, `keep-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(k, { mode: 0o711 });
  extra.push(k);
  return k;
}

describe('工作区持久化（原型期 2026-11-29）', () => {
  it('实例的 data/ws 绑定到持久卷上按 租户/空间/成员/用途 的目录（逐级 lstat，叶子交给沙箱用户 0700）', async () => {
    const keep = keepRoot();
    const r = rig(keep);
    r.launcher.pin(T);
    await r.launcher.create(params());
    const leaf = join(keep, T, S, M, 'clinical');
    expect(r.calls.binds).toEqual([{ source: leaf, target: join(r.root, 'pi-abc123', 'data', 'ws') }]);
    expect(lstatSync(leaf).isDirectory()).toBe(true);
    expect(r.calls.chown).toContainEqual({ path: leaf, uid: 65534, mode: 0o700 });
    expect(r.calls.chown).toContainEqual({ path: join(r.root, 'pi-abc123', 'data', 'ws'), uid: 65534, mode: 0o700 });
    // The bind comes right after the tmpfs and before anything is created in the workspace.
    expect(r.calls.order[0]).toBe(`bind ${join(r.root, 'pi-abc123', 'data', 'ws')}`);
  });

  it('删除实例（不保留数据）先解除工作区绑定再清空实例数据：持久工作区（草稿）不被清空', async () => {
    const keep = keepRoot();
    const r = rig(keep);
    r.launcher.pin(T);
    await r.launcher.create(params());
    const leaf = join(keep, T, S, M, 'clinical');
    mkdirSync(join(leaf, 'my-plugin-0.1.4'));
    writeFileSync(join(leaf, 'my-plugin-0.1.4', 'package.json'), '{"name":"my-plugin","version":"0.1.4"}');
    await r.launcher.stop('pi-abc123', false);
    const ws = join(r.root, 'pi-abc123', 'data', 'ws');
    const data = join(r.root, 'pi-abc123', 'data');
    expect(r.calls.order.indexOf(`umount ${ws}`)).toBeGreaterThan(-1);
    expect(r.calls.order.indexOf(`umount ${ws}`)).toBeLessThan(r.calls.order.indexOf(`empty ${data}`));
    expect(readFileSync(join(leaf, 'my-plugin-0.1.4', 'package.json'), 'utf8')).toContain('my-plugin');
  });

  it('宿主容器重启（shutdownAll）后，新实例 id 绑定回同一持久工作区；重建只清 home 目录', async () => {
    const keep = keepRoot();
    const first = rig(keep);
    first.launcher.pin(T);
    await first.launcher.create(params({ id: 'pi-old111' }));
    const leaf = join(keep, T, S, M, 'clinical');
    writeFileSync(join(leaf, 'draft.txt'), 'synthetic');
    await first.launcher.rebuild('pi-old111');
    expect(first.calls.fsops.filter((f) => f.op === 'safe-rm').map((f) => f.path.split('/').at(-1)).toSorted()).toEqual(['agents-home', 'dsh-home', 'home']);
    await first.launcher.shutdownAll();
    expect(first.calls.order.slice(-2)).toEqual([`umount ${join(first.root, 'pi-old111', 'data', 'ws')}`, `umount ${join(first.root, 'pi-old111', 'data')}`]);
    // A fresh host process (empty tmpfs root), a new instance row of the same member and purpose.
    const second = rig(keep);
    second.launcher.pin(T);
    await second.launcher.create(params({ id: 'pi-new222' }));
    expect(second.calls.binds).toEqual([{ source: leaf, target: join(second.root, 'pi-new222', 'data', 'ws') }]);
    expect(readFileSync(join(leaf, 'draft.txt'), 'utf8')).toBe('synthetic');
  });

  it('同一工作区只绑定给一个实例：保留数据的旧实例让出，运行中的拒绝；其他成员各自独立', async () => {
    const keep = keepRoot();
    const r = rig(keep);
    r.launcher.pin(T);
    await r.launcher.create(params({ id: 'pi-one111' }));
    await r.launcher.start('pi-one111', 1);
    expect(await code(r.launcher.create(params({ id: 'pi-two222' })))).toBe('exists');
    await r.launcher.stop('pi-one111', true);
    await r.launcher.create(params({ id: 'pi-two222' }));
    expect(r.calls.umounts).toContain(join(r.root, 'pi-one111', 'data', 'ws'));
    await r.launcher.create(params({ id: 'pi-three33', memberId: M2 }));
    expect(r.calls.binds.map((b) => b.source)).toEqual([join(keep, T, S, M, 'clinical'), join(keep, T, S, M, 'clinical'), join(keep, T, S, M2, 'clinical')]);
  });

  it('让出绑定的保留实例在再次使用工作区前重新绑定（不静默使用空的 tmpfs 目录）', async () => {
    const keep = keepRoot();
    const r = rig(keep);
    r.launcher.pin(T);
    await r.launcher.create(params({ id: 'pi-one111' }));
    await r.launcher.stop('pi-one111', true);
    await r.launcher.create(params({ id: 'pi-two222' }));
    await r.launcher.stop('pi-two222', true);
    await r.launcher.workspace('pi-one111', 'index-plugins');
    expect(r.calls.binds.map((b) => b.target.split('/').at(-3))).toEqual(['pi-one111', 'pi-two222', 'pi-one111']);
    expect(r.calls.umounts.filter((u) => u.endsWith('/data/ws')).map((u) => u.split('/').at(-3))).toEqual(['pi-one111', 'pi-two222']);
  });

  it('持久卷剩余空间不足即拒绝绑定（无按工作区配额时的原型期缓解）', async () => {
    const keep = keepRoot();
    const r = rig(keep);
    (r.launcher as unknown as { cfg: { sys: LauncherSys } }).cfg.sys.statfs = () => ({ usedBytes: 0, freeBytes: 100 * 1024 * 1024 });
    r.launcher.pin(T);
    expect(await code(r.launcher.create(params()))).toBe('data-budget-exceeded');
    expect(r.calls.binds).toEqual([]);
  });

  it('清空实例数据时不跨入另一设备上的目录（仍挂着的持久工作区）：失败而不是删除', () => {
    const d = keepRoot();
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub', 'f'), 'x');
    const dev = lstatSync(d).dev;
    expect(() => safeRemove(join(d, 'sub'), dev + 1)).toThrow('mount point below');
    expect(readFileSync(join(d, 'sub', 'f'), 'utf8')).toBe('x');
    safeRemove(join(d, 'sub'), dev);
    expect(() => lstatSync(join(d, 'sub'))).toThrow();
  });

  it('持久卷中的路径遇到符号链接即拒绝，不挂载', async () => {
    const keep = keepRoot();
    const elsewhere = keepRoot();
    symlinkSync(elsewhere, join(keep, T));
    const r = rig(keep);
    r.launcher.pin(T);
    expect(await code(r.launcher.create(params()))).toBe('launch-invalid');
    expect(r.calls.binds).toEqual([]);
    expect(r.launcher.health().instances).toBe(0);
  });

  it('没有持久卷时行为不变（工作区在实例 tmpfs 中）', async () => {
    const r = rig(undefined);
    r.launcher.pin(T);
    await r.launcher.create(params());
    expect(r.calls.binds).toEqual([]);
  });
});

// 2026-11-30 (test server): the host has no CAP_FOWNER, so handing the same keep leaf over again after a restart failed
// with EPERM (fchmod on a directory the sandbox user already owns) and every personal instance start was refused.
describe('工作区持久卷：再次交出已交给沙箱用户的目录（2026-11-30）', () => {
  it('已归沙箱用户且权限正确的目录保持不动；仍归 root 的照常交出；归其他用户的拒绝', () => {
    expect(handOverPlan({ uid: 65534, mode: 0o40700 }, 65534, 0o700)).toBe('keep');
    expect(handOverPlan({ uid: 0, mode: 0o40711 }, 65534, 0o700)).toBe('apply');
    expect(handOverPlan({ uid: 65534, mode: 0o40755 }, 65534, 0o700)).toBe('refuse');
    expect(handOverPlan({ uid: 1000, mode: 0o40700 }, 65534, 0o700)).toBe('refuse');
  });
});
