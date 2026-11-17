// Spec 039 AC2 / design 3.5: the personal host process over a direct launcher link (same messages as the IPC channel,
// JSON round-tripped). The launcher's privileged operations are faked as in launcher.test.ts.
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { parseLauncherRequest, type LauncherEvent } from '../src/launcher-protocol.ts';
import { LauncherLink } from '../src/personal/link.ts';
import { startPersonalHost, type PersonalHost } from '../src/personal/host.ts';
import { launcherRig, params, T, type Rig } from './launcher-fixture.ts';

const SECRET = 'synthetic-host-secret-0123456789';
const auth = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).toReversed()) await c();
});

async function start(o: { sandboxOk?: boolean } = {}): Promise<{ rig: Rig; host: PersonalHost; base: string }> {
  let link!: LauncherLink;
  const rig = launcherRig({ sandboxOk: o.sandboxOk ?? true, emit: (event: LauncherEvent, handle) => link.receive(event, handle) });
  link = new LauncherLink((msg) => {
    void rig.launcher.handle(parseLauncherRequest(JSON.parse(JSON.stringify(msg)))).then((res) => link.receive(JSON.parse(JSON.stringify(res))));
  });
  const host = await startPersonalHost({
    link,
    init: { ev: 'init', hostId: 'runtime-dsh-p1', hostSecret: SECRET, tls: { ca: '', cert: '', key: '' } },
    root: rig.root,
    upstreams: { model: { url: 'https://model-gateway.kernel-p1:8093' }, dp: { url: 'https://data-plane.kernel-p1:8094' } },
    log: () => undefined,
    onRecycle: () => undefined,
  });
  cleanup.push(async () => {
    await host.close();
    await rig.launcher.shutdownAll();
    rmSync(rig.dir, { recursive: true, force: true });
  });
  return { rig, host, base: host.url };
}
const launch = (p = params()) => {
  const { id, ...rest } = p;
  return { instanceId: id, kernelVersion: '0.2.2-rc.1', ...rest };
};

describe('NFR-SEC-008 个人宿主进程（规格 039 第 3.5 节）', () => {
  it('NFR-SEC-008 自检不符即不接新实例', async () => {
    const { base } = await start({ sandboxOk: false });
    const health = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, class: 'personal', sandbox: 'unavailable', form: 'dev', checks: { userns: false, yama: false, nsdelegate: false } });
    // Security review L1: without the host secret, neither the pinned tenant nor the stamp key is disclosed.
    for (const k of ['pinnedTenant', 'stampKeyId', 'stampPublicKey']) expect(health).not.toHaveProperty(k);
    expect(await (await fetch(`${base}/healthz`, { headers: auth })).json()).toMatchObject({ pinnedTenant: null });
    expect(await (await fetch(`${base}/host/pin`, { method: 'POST', headers: auth, body: JSON.stringify({ tenantId: T }) })).json()).toMatchObject({ tenantId: T });
    const r = await fetch(`${base}/instances`, { method: 'POST', headers: auth, body: JSON.stringify(launch()) });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'sandbox-unavailable' });
  });

  it('REQ-SES-010 个人宿主固定、启动、stdio、保留数据停止与回收', async () => {
    const { rig, base, host } = await start();
    expect((await fetch(`${base}/instances`, { method: 'POST', headers: { authorization: 'Bearer wrong-secret-0000000' }, body: '{}' })).status).toBe(401);
    // Not pinned yet.
    expect((await fetch(`${base}/instances`, { method: 'POST', headers: auth, body: JSON.stringify(launch()) })).status).toBe(409);
    const pin = await fetch(`${base}/host/pin`, { method: 'POST', headers: auth, body: JSON.stringify({ tenantId: T }) });
    expect(await pin.json()).toEqual({ tenantId: T, stampKeyId: host.stampKey.keyId, stampPublicKey: host.stampKey.publicKeyPem });
    expect((await fetch(`${base}/host/pin`, { method: 'POST', headers: auth, body: JSON.stringify({ tenantId: T }) })).status).toBe(409);
    // A LaunchPlan is refused on a personal host.
    const plan = await fetch(`${base}/instances`, { method: 'POST', headers: auth, body: JSON.stringify({ instanceId: 'pi-abc123', command: 'node', args: [], env: {}, files: [], launchDir: 'launch', secretEnv: [] }) });
    expect(plan.status).toBe(400);
    expect(await plan.json()).toMatchObject({ code: 'launch-invalid' });
    const created = await fetch(`${base}/instances`, { method: 'POST', headers: auth, body: JSON.stringify(launch()) });
    expect(created.status).toBe(201);
    const { attachToken } = (await created.json()) as { attachToken: string };
    const up = join(rig.root, 'pi-abc123', 'up');
    for (const s of ['model.sock', 'dp.sock']) expect(lstatSync(join(up, s)).isSocket()).toBe(true);
    const ws = new WebSocket(`${base.replace('http', 'ws')}/instances/pi-abc123/stdio`, { headers: { authorization: `Bearer ${SECRET}`, 'x-attach-token': attachToken } });
    await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
    const echoed = new Promise<string>((r) => ws.once('message', (d: Buffer) => r(d.toString())));
    ws.send('{"jsonrpc":"2.0","id":1}\n');
    expect(await echoed).toBe('{"jsonrpc":"2.0","id":1}\n');
    const health = (await (await fetch(`${base}/healthz`, { headers: auth })).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ pinnedTenant: T, stampKeyId: host.stampKey.keyId, sandbox: 'available', draining: false, dataBudget: { usedMiB: 512, totalMiB: 2048 }, instances: 1 });
    expect(String(health.stampPublicKey)).toContain('BEGIN PUBLIC KEY');
    // NL1: the retained-only delete refuses a running instance and leaves it untouched.
    const busy = await fetch(`${base}/instances/pi-abc123?keepData=0&onlyIfRetained=1`, { method: 'DELETE', headers: auth });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: 'instance-running' });
    expect((await fetch(`${base}/instances/pi-abc123?keepData=1&onlyIfRetained=1`, { method: 'DELETE', headers: auth })).status).toBe(400);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    const closed = new Promise<number>((r) => ws.once('close', (c) => r(c)));
    expect((await fetch(`${base}/instances/pi-abc123?keepData=1`, { method: 'DELETE', headers: auth })).status).toBe(204);
    expect(await closed).toBe(4001);
    expect(existsSync(join(up, 'model.sock'))).toBe(false);
    const list = (await (await fetch(`${base}/instances`, { headers: auth })).json()) as Record<string, unknown>[];
    expect(list).toEqual([expect.objectContaining({ instanceId: 'pi-abc123', dataRetained: true, attached: false, dataUsedBytes: 12_288 })]);
    // Retained data: recycle is refused until the data is gone.
    expect((await fetch(`${base}/host/recycle`, { method: 'POST', headers: auth })).status).toBe(409);
    expect((await fetch(`${base}/instances/pi-abc123?keepData=0&onlyIfRetained=1`, { method: 'DELETE', headers: auth })).status).toBe(204);
    expect((await fetch(`${base}/host/recycle`, { method: 'POST', headers: auth })).status).toBe(202);
  });
});
