// Runner unit tests (spec 038 AC5). Linux-only pieces (runsc, cgroupfs, setuid helper) are exercised through
// injected fakes; the image check (`pnpm plugin-runner:image:check`) runs the same code against real runsc.
import { spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleHash } from '@guling/core';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import { delegateCgroups, parseRootLimitsMode, type CgroupOps } from '@guling/gvisor';
import { createControlServer } from '../src/control.ts';
import { checkHardening, RUNNER_CAP_MASK } from '@guling/gvisor';
import { EXIT_CONFIG, KEY_OPEN_FLAGS, KeyFileError, parseKeyCheckMode, readKeyFile, type KeyFs } from '../src/keyfile.ts';
import { createMcpServer, verifyRunnerToken } from '../src/mcp.ts';
import { checkResidue, HELPER_WAIT_MS, KILL_HELPER_SOURCE, runKillHelper } from '@guling/gvisor';
import { Runner } from '../src/runner.ts';
import { CHOOM_PATH, RUNSC_PATH } from '@guling/gvisor';
import { CALL_TIMEOUT_MS, OUTPUT_LIMIT_BYTES, SandboxRunner, type SandboxDeps } from '../src/sandbox.ts';
import { startupSandboxStatus } from '../src/startup.ts';

const REPO = join(import.meta.dirname, '../../..');
let tmp: string;
beforeAll(() => {
  mkdirSync(join(REPO, '.tmp'), { recursive: true });
  tmp = mkdtempSync(join(REPO, '.tmp/plugin-runner-'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const KEY = 'k'.repeat(48);
const keyFile = (name: string, content: string, mode: number) => {
  const p = join(tmp, name);
  writeFileSync(p, content);
  chmodSync(p, mode);
  return p;
};

// ---------------------------------------------------------------------------------------------------------------
// Fakes: a child process whose behaviour is scripted, and a SandboxRunner wired to it.

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number;
  done = false;
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  finish(code: number | null): void {
    if (this.done) return;
    this.done = true;
    setImmediate(() => {
      this.emit('exit', code, null);
      this.emit('close', code, null);
    });
  }
  kill(): boolean {
    this.finish(null);
    return true;
  }
}

type Behaviour = (input: string, child: FakeChild) => void;
interface Spawned {
  file: string;
  args: readonly string[];
  options: SpawnOptions;
  input: string;
}

function harness(behaviour: Behaviour, options: { residue?: () => { sandboxes?: string[]; cgroups?: string[]; pids?: number[] } } = {}) {
  const spawned: Spawned[] = [];
  const writes: { path: string; data: string; mode: number }[] = [];
  const dirs: { path: string; mode: number }[] = [];
  const runscCalls: string[][] = [];
  const exits: string[] = [];
  const logs: string[] = [];
  const helpers = new Set<number>();
  let residueChecks = 0;
  let nextPid = 100;
  let callSeq = 0;
  const spawn = (file: string, args: readonly string[], opts: SpawnOptions) => {
    const child = new FakeChild(nextPid++);
    const record: Spawned = { file, args, options: opts, input: '' };
    spawned.push(record);
    let input = '';
    child.stdin.on('data', (b: Buffer) => (input += b.toString()));
    child.stdin.on('end', () => {
      record.input = input;
      behaviour(input, child);
    });
    return child as unknown as ChildProcess;
  };
  const deps: SandboxDeps = {
    paths: { sourceDir: '/run/plugin/src', callsDir: '/run/plugin/calls', runscRoot: '/run/plugin/runsc', cgroupRoot: '/sys/fs/cgroup' },
    spawn,
    runsc: async (args) => {
      runscCalls.push(args);
      return { code: 0, stdout: '' };
    },
    fs: {
      mkdir: (path, mode) => void dirs.push({ path, mode }),
      writeFile: (path, data, mode) => void writes.push({ path, data, mode }),
      rm: () => {},
      rmdir: () => {},
    },
    residue: {
      runscList: async () => {
        residueChecks++;
        return options.residue?.().sandboxes ?? [];
      },
      sandboxCgroups: () => options.residue?.().cgroups ?? [],
      pids: () => options.residue?.().pids ?? [1, 7],
      selfPid: 7,
      helperPids: () => helpers,
    },
    helpers,
    nodePath: '/usr/local/bin/node',
    exit: (reason) => void exits.push(reason),
    log: (event) => void logs.push(event),
    newCallId: () => `c${(callSeq++).toString(16).padStart(16, '0')}`,
    helperWaitMs: 50,
  };
  return { sandbox: new SandboxRunner(deps), spawned, writes, dirs, runscCalls, exits, logs, helpers, residueChecks: () => residueChecks };
}

const answer = (response: unknown): Behaviour => (_input, child) => {
  child.stdout.write(`${JSON.stringify(response)}\n`);
  child.finish(0);
};

// ---------------------------------------------------------------------------------------------------------------
// A loaded runner behind real control and MCP servers.

function exampleBundle() {
  const src = join(REPO, 'packages/mcp-kit/examples/plugin-bmi/src');
  const files: Record<string, string> = {};
  for (const name of readdirSync(src)) files[`src/${name}`] = readFileSync(join(src, name), 'utf8');
  return { format: 1 as const, name: 'p-bmi', files };
}

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const PLUGIN = '33333333-3333-4333-8333-333333333333';
const RUNNER_ID = 'plugin-t1';
const MANIFEST = [{ name: 'bmi_category', title: 'BMI', description: 'x', inputSchema: { type: 'object' }, _meta: { guling: { kind: 'read', level: 'L0' } } }];

async function startRunner(behaviour: Behaviour = (input, child) => answer(JSON.parse(input).op === 'list' ? { tools: MANIFEST } : { structured: { bmi: 22.5 } })(input, child)) {
  const h = harness(behaviour);
  const sourceWrites: { path: string; content: string }[] = [];
  const runnerExits: string[] = [];
  const runner = new Runner({ bundleHash: testSuite().hash,
    runnerId: RUNNER_ID,
    runnerClass: 'trial',
    bootNonce: 'nonce-1',
    userns: 'host',
    sourceDir: '/run/plugin/src',
    makeSourceDir: () => {},
    writeSource: (path, content) => void sourceWrites.push({ path, content }),
    sandbox: h.sandbox,
    exit: (reason) => void runnerExits.push(reason),
  });
  runner.sandboxStatus = 'gvisor';
  const signer = Ed25519TokenSigner.generate('data-plane');
  const verifier = Ed25519TokenSigner.fromPem('data-plane', undefined, signer.exportPem().publicPem);
  const control = createControlServer(runner, Buffer.from(KEY));
  const mcp = createMcpServer(runner, { runnerId: RUNNER_ID, verifier });
  await new Promise<void>((r) => control.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  const controlUrl = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const mcpUrl = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp`;
  const close = async () => {
    control.closeAllConnections();
    mcp.closeAllConnections();
    await Promise.all([new Promise((r) => control.close(r)), new Promise((r) => mcp.close(r))]);
  };
  const post = (path: string, body: unknown, key = KEY) =>
    fetch(`${controlUrl}${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : (JSON.parse(text) as Record<string, any>) };
  };
  return { h, runner, signer, post, rpc, close, sourceWrites, runnerExits, controlUrl, mcpUrl };
}

const bundle = exampleBundle();
const loadBody = (over: Record<string, unknown> = {}) => ({ tenantId: TENANT, pluginId: PLUGIN, pluginName: 'p-bmi', bundle, bundleHash: bundleHash(bundle, testSuite().hash), ...over });
const tokenFor = (signer: Ed25519TokenSigner, over: Record<string, unknown> = {}) =>
  signer.sign({ sub: 'data-plane', aud: PLUGIN, typ: 'connector', tool: 'p-bmi_bmi_category', runner: RUNNER_ID, bundle: bundleHash(bundle, testSuite().hash), tenantId: TENANT, purpose: 'clinical', scope: 'own', spaceId: 's', memberId: 'm', sessionId: 'x', ...over }, 60);

// ---------------------------------------------------------------------------------------------------------------

describe('control key file (startup step 2)', () => {
  it('NFR-SEC-001 控制密钥以 O_NOFOLLOW 打开，符号链接、非普通文件、组与其他人可写、短于 32 B 或长于 4 KiB 即以码 78 退出', () => {
    expect(KEY_OPEN_FLAGS & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(KEY_OPEN_FLAGS & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
    const good = keyFile('good.key', KEY, 0o444);
    expect(readKeyFile(good, 'shape').toString()).toBe(KEY);
    const link = join(tmp, 'link.key');
    symlinkSync(good, link);
    const dir = join(tmp, 'dir.key');
    mkdirSync(dir);
    const fifo = join(tmp, 'fifo.key');
    spawnSync('mkfifo', [fifo]);
    const bad = [link, dir, fifo, keyFile('gw.key', KEY, 0o464), keyFile('ow.key', KEY, 0o446), keyFile('short.key', 'k'.repeat(31), 0o444), keyFile('long.key', 'k'.repeat(4097), 0o444), join(tmp, 'missing.key')];
    for (const path of bad) {
      let error: unknown;
      try {
        readKeyFile(path, 'shape');
      } catch (e) {
        error = e;
      }
      expect(error, path).toBeInstanceOf(KeyFileError);
      expect((error as KeyFileError).exitCode).toBe(78);
    }
    expect(EXIT_CONFIG).toBe(78);
    // The real entry point exits with 78 (symlinked key; unknown check mode).
    const env = { PATH: process.env.PATH, RUNNER_CLASS: 'trial', RUNNER_ID: 'plugin-t1', RUNNER_KEY_CHECK: 'shape', RUNNER_KEY_FILE: link, BUS_PUBLIC_KEY_FILE: join(tmp, 'none.pem') };
    expect(spawnSync(process.execPath, [join(REPO, 'apps/plugin-runner/src/main.ts')], { env, timeout: 30_000 }).status).toBe(78);
    expect(spawnSync(process.execPath, [join(REPO, 'apps/plugin-runner/src/main.ts')], { env: { ...env, RUNNER_KEY_FILE: good, RUNNER_KEY_CHECK: 'lenient' }, timeout: 30_000 }).status).toBe(78);
    expect(() => parseKeyCheckMode('lenient')).toThrow(KeyFileError);
  });

  it('NFR-SEC-001 0444 的普通密钥文件在 shape 模式下通过', () => {
    const p = keyFile('shape.key', `${KEY}\n`, 0o444);
    expect(readKeyFile(p, 'shape').toString()).toBe(KEY);
    expect(readKeyFile(keyFile('shape400.key', KEY, 0o400), 'shape').toString()).toBe(KEY);
  });

  it('NFR-SEC-001 缺省 strict 模式要求 uid 0、0400', () => {
    expect(parseKeyCheckMode(undefined)).toBe('strict');
    expect(parseKeyCheckMode('')).toBe('strict');
    // Owned by the developer (not uid 0): strict refuses even 0400.
    expect(() => readKeyFile(keyFile('strict.key', KEY, 0o400), 'strict')).toThrow(KeyFileError);
    const fakeFs = (uid: number, mode: number): KeyFs => ({
      open: () => 3,
      fstat: () => ({ isFile: () => true, uid, mode: 0o100000 | mode, size: KEY.length }),
      read: (_fd, buffer, offset, length) => Buffer.from(KEY).copy(buffer, offset, 0, length),
      close: () => {},
    });
    expect(readKeyFile('/run/secrets/control_key', 'strict', fakeFs(0, 0o400)).toString()).toBe(KEY);
    expect(() => readKeyFile('/run/secrets/control_key', 'strict', fakeFs(0, 0o444))).toThrow(KeyFileError);
    expect(() => readKeyFile('/run/secrets/control_key', 'strict', fakeFs(1000, 0o400))).toThrow(KeyFileError);
    expect(readKeyFile('/run/secrets/control_key', 'shape', fakeFs(1000, 0o444)).toString()).toBe(KEY);
  });

  it('NFR-SEC-001 控制密钥只读取一次', async () => {
    const calls: string[] = [];
    const fs: KeyFs = {
      open: (path, flags) => {
        calls.push(`open ${path} ${flags}`);
        return 9;
      },
      fstat: (fd) => {
        calls.push(`fstat ${fd}`);
        return { isFile: () => true, uid: 0, mode: 0o100400, size: KEY.length };
      },
      read: (fd, buffer, offset, length) => {
        calls.push(`read ${fd}`);
        return Buffer.from(KEY).copy(buffer, offset, 0, length);
      },
      close: (fd) => void calls.push(`close ${fd}`),
    };
    const key = readKeyFile('/run/secrets/control_key', 'strict', fs);
    // One open, fstat and read on the same descriptor, then close.
    expect(calls).toEqual([`open /run/secrets/control_key ${KEY_OPEN_FLAGS}`, 'fstat 9', 'read 9', 'close 9']);
    // The control server holds the in-memory key: changing the file afterwards changes nothing.
    const p = keyFile('once.key', KEY, 0o444);
    const held = readKeyFile(p, 'shape');
    chmodSync(p, 0o644);
    writeFileSync(p, 'x'.repeat(40));
    const r = await startRunner();
    try {
      const server = createControlServer(r.runner, held);
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/state`;
      expect((await fetch(url, { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(200);
      expect((await fetch(url, { headers: { authorization: `Bearer ${'x'.repeat(40)}` } })).status).toBe(401);
      server.closeAllConnections();
      await new Promise((res) => server.close(res));
    } finally {
      await r.close();
    }
    expect(key.toString()).toBe(KEY);
  });
});

const status = (seccomp: string, nnp: string, capEff: string, capBnd = capEff) => `Name:\tnode\nNoNewPrivs:\t${nnp}\nSeccomp:\t${seccomp}\nSeccomp_filters:\t1\nCapEff:\t${capEff}\nCapBnd:\t${capBnd}\n`;
const canaryEperm = async () => ({ code: 0, stdout: 'EPERM\n' });

describe('startup self-checks (steps 3–5)', () => {

  it('NFR-SEC-001 seccomp/NNP/能力集合不符即 sandbox 为 unavailable', async () => {
    expect(RUNNER_CAP_MASK).toBe('00000000002400c0');
    expect((await checkHardening({ readStatus: () => status('2', '1', RUNNER_CAP_MASK), runCanary: canaryEperm })).ok).toBe(true);
    const bad = [
      { readStatus: () => status('0', '1', RUNNER_CAP_MASK), runCanary: canaryEperm },
      { readStatus: () => status('2', '0', RUNNER_CAP_MASK), runCanary: canaryEperm },
      { readStatus: () => status('2', '1', '00000000002400c1'), runCanary: canaryEperm },
      { readStatus: () => status('2', '1', RUNNER_CAP_MASK, '000001ffffffffff'), runCanary: canaryEperm },
      // Some seccomp filter, but not the custom profile: the canary is not refused.
      { readStatus: () => status('2', '1', RUNNER_CAP_MASK), runCanary: async () => ({ code: 1, stdout: 'ALLOWED\n' }) },
      { readStatus: () => status('2', '1', RUNNER_CAP_MASK), runCanary: async () => Promise.reject(new Error('ENOENT')) },
    ];
    for (const deps of bad) {
      let delegated = false;
      const sandbox = await startupSandboxStatus({ hardening: () => checkHardening(deps), delegate: () => ((delegated = true), { ok: true }), selfCheck: async () => ({ ok: true, problems: [] }), log: () => {} });
      expect(sandbox).toBe('unavailable');
      expect(delegated).toBe(false);
    }
    // An unavailable runner refuses to load.
    const r = await startRunner();
    try {
      r.runner.sandboxStatus = 'unavailable';
      const res = await r.post('/load', loadBody());
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'not-ready' });
    } finally {
      await r.close();
    }
  });

  it('REQ-FAC-004 cgroup 委派失败或运行容器能改写自身 memory.max 即 sandbox 为 unavailable', async () => {
    const MOUNT_PLAIN = '30 25 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw\n';
    const MOUNT_NSDELEGATE = '30 25 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw,nsdelegate\n';
    const fakeCgroup = (opts: { mountInfo?: string; memoryWrite?: 'ok' | 'EPERM'; remount?: 'ok' | 'EPERM'; enable?: boolean } = {}) => {
      const files = new Map<string, string>([['/sys/fs/cgroup/memory.max', '805306368'], ['/sys/fs/cgroup/cgroup.procs', '1\n7\n'], ['/sys/fs/cgroup/cgroup.subtree_control', '']]);
      const written: string[] = [];
      const ops: CgroupOps = {
        remountReadWrite: () => {
          if (opts.remount === 'EPERM') throw Object.assign(new Error('x'), { code: 'EPERM' });
        },
        mountInfo: () => opts.mountInfo ?? MOUNT_PLAIN,
        readFile: (p) => files.get(p) ?? '',
        writeFile: (p, d) => {
          written.push(`${p}=${d}`);
          if (p.endsWith('/sys/fs/cgroup/memory.max')) {
            if ((opts.memoryWrite ?? 'EPERM') === 'EPERM') throw Object.assign(new Error('x'), { code: 'EPERM' });
            return;
          }
          if (p === '/sys/fs/cgroup/runner/cgroup.procs') {
            files.set('/sys/fs/cgroup/cgroup.procs', '');
            return;
          }
          if (p.endsWith('cgroup.subtree_control') && opts.enable !== false) files.set(p, 'cpu memory pids');
        },
        mkdir: () => {},
      };
      return { ops, written };
    };
    // nsdelegate, or EPERM on the root memory.max: delegation proceeds and enables the controllers.
    const ns = fakeCgroup({ mountInfo: MOUNT_NSDELEGATE });
    expect(delegateCgroups(ns.ops)).toEqual({ ok: true });
    expect(ns.written).not.toContain('/sys/fs/cgroup/memory.max=805306368');
    expect(ns.written).toEqual(expect.arrayContaining(['/sys/fs/cgroup/runner/cgroup.procs=1', '/sys/fs/cgroup/runner/cgroup.procs=7', '/sys/fs/cgroup/cgroup.subtree_control=+memory +pids +cpu', '/sys/fs/cgroup/guling-plugin/cgroup.subtree_control=+memory +pids +cpu']));
    expect(delegateCgroups(fakeCgroup({ memoryWrite: 'EPERM' }).ops)).toEqual({ ok: true });
    // The runner can rewrite its own memory.max → unavailable.
    expect(delegateCgroups(fakeCgroup({ memoryWrite: 'ok' }).ops)).toMatchObject({ ok: false });
    expect(delegateCgroups(fakeCgroup({ remount: 'EPERM' }).ops)).toMatchObject({ ok: false });
    // Only an explicit `supervised` (trial class only: the supervisor's limitsMatch is then the control) tolerates it.
    expect(delegateCgroups(fakeCgroup({ memoryWrite: 'ok' }).ops, '/sys/fs/cgroup', 'supervised')).toEqual({ ok: true, rootLimitsWritable: true });
    expect(parseRootLimitsMode(undefined, 'trial')).toBe('strict');
    expect(parseRootLimitsMode('supervised', 'trial')).toBe('supervised');
    expect(parseRootLimitsMode('supervised', 'production')).toBeUndefined();
    expect(parseRootLimitsMode('off', 'trial')).toBeUndefined();
    expect(delegateCgroups(fakeCgroup({ enable: false }).ops)).toMatchObject({ ok: false });
    for (const ops of [fakeCgroup({ memoryWrite: 'ok' }).ops, fakeCgroup({ remount: 'EPERM' }).ops]) {
      let checked = false;
      const sandbox = await startupSandboxStatus({ hardening: async () => ({ ok: true, problems: [] }), delegate: () => delegateCgroups(ops), selfCheck: async () => ((checked = true), { ok: true, problems: [] }), log: () => {} });
      expect(sandbox).toBe('unavailable');
      expect(checked).toBe(false);
    }
    expect(await startupSandboxStatus({ hardening: async () => ({ ok: true, problems: [] }), delegate: () => ({ ok: true }), selfCheck: async () => ({ ok: false, problems: ['x'] }), log: () => {} })).toBe('unavailable');
    expect(await startupSandboxStatus({ hardening: async () => ({ ok: true, problems: [] }), delegate: () => ({ ok: true }), selfCheck: async () => ({ ok: true, problems: [] }), log: () => {} })).toBe('gvisor');
  });
});

describe('load, tokens and tenant pinning', () => {
  it('REQ-FAC-004 每次启动只加载一次并固定租户', async () => {
    const r = await startRunner();
    try {
      expect((await r.post('/load', loadBody(), 'w'.repeat(48))).status).toBe(401);
      const res = await r.post('/load', loadBody());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ bootNonce: 'nonce-1', ready: true });
      // Bundle files written below the source dir (src/ prefix dropped), and the manifest comes from a list sandbox.
      expect(r.sourceWrites.map((w) => w.path).toSorted()).toEqual(['/run/plugin/src/main.ts', '/run/plugin/src/reference.ts', '/run/plugin/src/tools.ts']);
      expect(JSON.parse(r.h.spawned[0]!.input)).toEqual({ op: 'list', name: 'p-bmi' });
      const state = await (await fetch(`${r.controlUrl}/state`, { headers: { authorization: `Bearer ${KEY}` } })).json();
      expect(state).toEqual({ runnerId: RUNNER_ID, class: 'trial', bootNonce: 'nonce-1', sandbox: 'gvisor', userns: 'host', rootLimits: 'strict', keyCheck: 'strict', tenantId: TENANT, loaded: { pluginId: PLUGIN, pluginName: 'p-bmi', bundleHash: bundleHash(bundle, testSuite().hash) } });
      // Second load (even the same plugin, or another tenant) is refused.
      const again = await r.post('/load', loadBody({ tenantId: OTHER_TENANT }));
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ code: 'already-loaded' });
      expect(r.runner.state().tenantId).toBe(TENANT);
      // A token for another tenant is refused even with everything else right.
      expect((await r.rpc(tokenFor(r.signer, { tenantId: OTHER_TENANT, typ: 'catalog' }), 'tools/list')).status).toBe(401);
      expect((await r.rpc(tokenFor(r.signer, { typ: 'catalog' }), 'tools/list')).body?.result).toEqual({ tools: MANIFEST });
      expect((await fetch(`${r.controlUrl}/healthz`)).status).toBe(200);
      expect(await (await fetch(`${r.controlUrl}/healthz`)).json()).toEqual({ ok: true });
    } finally {
      await r.close();
    }
    // A wrong hash or an invalid bundle is refused and the runner exits.
    const bad = await startRunner();
    try {
      const res = await bad.post('/load', loadBody({ bundleHash: '0'.repeat(64) }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'bundle-invalid' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bad.runnerExits).toEqual(['load-failed']);
      expect(bad.h.spawned).toHaveLength(0);
      expect(bad.runner.state().tenantId).toBe(TENANT);
    } finally {
      await bad.close();
    }
    // A plugin that fails to load in the sandbox: load-failed, runner exits.
    const failing = await startRunner(answer({ failure: 'load' }));
    try {
      const res = await failing.post('/load', loadBody());
      expect(await res.json()).toMatchObject({ code: 'load-failed' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(failing.runnerExits).toEqual(['load-failed']);
    } finally {
      await failing.close();
    }
  });

  it('NFR-SEC-001 令牌 aud 为插件 uuid 并绑定运行容器、杂凑与租户', async () => {
    const r = await startRunner();
    try {
      // Before load nothing is served.
      expect((await r.rpc(tokenFor(r.signer, { typ: 'catalog' }), 'tools/list')).status).toBe(503);
      expect((await r.post('/load', loadBody())).status).toBe(200);
      const ok = tokenFor(r.signer, { typ: 'catalog' });
      expect((await r.rpc(ok, 'initialize', { protocolVersion: '2025-06-18' })).body?.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'p-bmi' } });
      for (const over of [{ aud: 'p-bmi' }, { aud: '44444444-4444-4444-8444-444444444444' }, { runner: 'plugin-t2' }, { bundle: '0'.repeat(64) }, { tenantId: OTHER_TENANT }, { sub: 'server' }, { typ: 'session' }, { runner: undefined }]) {
        expect((await r.rpc(tokenFor(r.signer, { typ: 'catalog', ...over }), 'tools/list')).status, JSON.stringify(over)).toBe(401);
      }
      const other = Ed25519TokenSigner.generate('data-plane');
      expect((await r.rpc(tokenFor(other, { typ: 'catalog' }), 'tools/list')).status).toBe(401);
      expect(verifyRunnerToken(Ed25519TokenSigner.fromPem('data-plane', undefined, r.signer.exportPem().publicPem), ok, RUNNER_ID, r.runner)).toMatchObject({ aud: PLUGIN });
      // A catalog token lists but cannot call; a call token is bound to its tool.
      expect((await r.rpc(ok, 'tools/call', { name: 'bmi_category', arguments: {} })).body?.result).toMatchObject({ isError: true, content: [{ text: '身份校验失败' }] });
      expect((await r.rpc(tokenFor(r.signer, { tool: 'p-bmi_other' }), 'tools/call', { name: 'bmi_category', arguments: {} })).body?.result).toMatchObject({ isError: true });
      const call = await r.rpc(tokenFor(r.signer), 'tools/call', { name: 'bmi_category', arguments: { heightCm: 170, weightKg: 65 } });
      expect(call.body?.result).toEqual({ structuredContent: { bmi: 22.5 }, content: [{ type: 'text', text: '{"bmi":22.5}' }] });
      // No batches; body limit 32 KiB.
      const headers = { authorization: `Bearer ${ok}`, 'content-type': 'application/json' };
      expect((await fetch(r.mcpUrl, { method: 'POST', headers, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]) })).status).toBe(400);
      expect((await fetch(r.mcpUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(33 * 1024) } }) })).status).toBe(413);
    } finally {
      await r.close();
    }
  });

  it('NFR-SEC-001 令牌不进入沙箱', async () => {
    const r = await startRunner();
    try {
      await r.post('/load', loadBody());
      const token = tokenFor(r.signer);
      const call = await r.rpc(token, 'tools/call', { name: 'bmi_category', arguments: { heightCm: 170, weightKg: 65 } });
      expect(call.status).toBe(200);
      const call2 = r.h.spawned[1]!;
      expect(JSON.parse(call2.input)).toEqual({ op: 'call', name: 'p-bmi', tool: 'bmi_category', args: { heightCm: 170, weightKg: 65 }, context: { purpose: 'clinical', scope: 'own' } });
      const signature = token.split('.')[2]!;
      const everything = JSON.stringify({ spawned: r.h.spawned, writes: r.h.writes, runsc: r.h.runscCalls, source: r.sourceWrites });
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(signature);
      // runsc / choom get an empty environment; the sandbox env is fixed by the OCI spec.
      for (const s of r.h.spawned) expect(s.options.env).toEqual({});
      const config = JSON.parse(r.h.writes.find((w) => w.path.endsWith('config.json') && w.path.includes('c0000000000000001'))!.data);
      expect(config.process.env).toEqual(['GULING_CRYPTO=intl', 'NODE_COMPILE_CACHE=/opt/app/compile-cache']);
    } finally {
      await r.close();
    }
  });
});

describe('one sandbox per call and residue (N1)', () => {
  it('REQ-FAC-004 每次调用一个新沙箱，调用前与调用后都核对残留，有残留即拒绝下一次调用', async () => {
    const h = harness(answer({ structured: { ok: true } }));
    expect(await h.sandbox.run({ op: 'call' })).toEqual({ ok: true, response: { structured: { ok: true } } });
    expect(await h.sandbox.run({ op: 'call' })).toEqual({ ok: true, response: { structured: { ok: true } } });
    // Two calls → two distinct sandboxes, each with its own bundle dir, each deleted afterwards.
    const ids = h.spawned.map((s) => s.args.at(-1));
    expect(new Set(ids).size).toBe(2);
    expect(h.residueChecks()).toBe(4);
    for (const id of ids) {
      expect(h.runscCalls).toContainEqual(expect.arrayContaining(['delete', '--force', id]));
      expect(h.spawned.find((s) => s.args.at(-1) === id)?.args).toContain(`--bundle=/run/plugin/calls/${id}`);
    }
    // Residue after a call: refused, cleanup helper, exit; the next call is refused without a sandbox.
    let residue = false;
    const r = harness((input, child) => {
      residue = true;
      answer({ structured: {} })(input, child);
    }, { residue: () => (residue ? { pids: [1, 7, 4242] } : {}) });
    expect(await r.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'residue' });
    expect(r.exits).toEqual(['residue']);
    expect(r.logs).toContain('plugin.runner-residue');
    const sandboxes = r.spawned.filter((s) => s.file === CHOOM_PATH).length;
    expect(await r.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'unavailable' });
    expect(r.spawned.filter((s) => s.file === CHOOM_PATH).length).toBe(sandboxes);
    // Residue before a call (a leftover runsc sandbox): no sandbox is started at all.
    const pre = harness(answer({}), { residue: () => ({ sandboxes: ['c00000000000000ff'] }) });
    expect(await pre.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'residue' });
    expect(pre.spawned.filter((s) => s.file === CHOOM_PATH)).toHaveLength(0);
    expect(pre.exits).toEqual(['residue']);
    const cg = harness(answer({}), { residue: () => ({ cgroups: ['c00000000000000ff'] }) });
    expect(await cg.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'residue' });
  });

  it('REQ-FAC-004 残留进程扫描计入除 init、自身与辅助进程外的全部进程', async () => {
    const helpers = new Set([55]);
    const probe = (pids: number[]) => ({ runscList: async () => [], sandboxCgroups: () => [], pids: () => pids, selfPid: 7, helperPids: () => helpers });
    expect(await checkResidue(probe([1, 7, 55]))).toEqual({ clean: true, sandboxes: [], cgroups: [], processes: [] });
    // Any other process counts, whatever its uid (a root process, a uid 65534 Sentry, anything).
    expect(await checkResidue(probe([1, 7, 55, 8, 300]))).toMatchObject({ clean: false, processes: [8, 300] });
    // runsc list failing or the cgroup dir unreadable is residue too.
    expect((await checkResidue({ ...probe([1, 7]), runscList: async () => Promise.reject(new Error('x')) })).clean).toBe(false);
    expect((await checkResidue({ ...probe([1, 7]), sandboxCgroups: () => { throw new Error('x'); } })).clean).toBe(false);
  });

  it('REQ-FAC-004 残留的 uid 65534 进程由降权辅助进程（空环境、无继承描述符、setgroups([])、限时等待）清除，之后运行器无论成败都退出', async () => {
    expect(HELPER_WAIT_MS).toBe(2000);
    // The helper drops groups first, then gid, then uid, and signals every process of that uid.
    const order = ['setgroups([])', 'setgid(65534)', 'setuid(65534)', "kill(-1, 'SIGKILL')"].map((s) => KILL_HELPER_SOURCE.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    // Helper exits in time.
    const spawned: { args: readonly string[]; options: SpawnOptions }[] = [];
    const helpers = new Set<number>();
    const ok = await runKillHelper({
      spawn: (_f, args, options) => {
        spawned.push({ args, options });
        const c = new FakeChild(900);
        expect(helpers.has(900)).toBe(false);
        setTimeout(() => {
          expect(helpers.has(900)).toBe(true); // excluded from the residue scan while it runs
          c.finish(0);
        }, 5);
        return c as unknown as ChildProcess;
      },
      nodePath: '/usr/local/bin/node',
      helpers,
      waitMs: 1000,
    });
    expect(ok).toBe(true);
    expect(spawned[0]!.options).toMatchObject({ env: {}, stdio: ['ignore', 'ignore', 'ignore'], detached: false });
    expect(spawned[0]!.args).toEqual(['-e', KILL_HELPER_SOURCE]);
    expect(helpers.size).toBe(0);
    // Helper hangs: bounded wait, then the runner exits anyway.
    let residue = false;
    const hang = harness((input, child) => {
      if (child.pid === 100) {
        residue = true;
        answer({})(input, child);
      }
    }, { residue: () => (residue ? { pids: [1, 7, 31337] } : {}) });
    const started = Date.now();
    expect(await hang.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'residue' });
    expect(Date.now() - started).toBeLessThan(1500);
    const helperSpawn = hang.spawned.find((s) => s.args[0] === '-e');
    expect(helperSpawn?.options).toMatchObject({ env: {}, stdio: ['ignore', 'ignore', 'ignore'] });
    expect(hang.exits).toEqual(['residue']);
    // Helper cannot even be spawned: still exits.
    const noHelper = await runKillHelper({ spawn: () => { throw new Error('EAGAIN'); }, nodePath: 'x', helpers: new Set() });
    expect(noHelper).toBe(false);
  });

  it('REQ-FAC-004 runsc 经 choom 启动，写 oom_score_adj 失败即中止本次调用', async () => {
    const h = harness(answer({ structured: {} }));
    await h.sandbox.run({ op: 'call' });
    expect(h.spawned[0]!.file).toBe(CHOOM_PATH);
    expect(h.spawned[0]!.args.slice(0, 4)).toEqual(['-n', '1000', '--', RUNSC_PATH]);
    expect(h.spawned[0]!.options.env).toEqual({});
    // choom cannot write oom_score_adj: it exits non-zero without running runsc; no output is used.
    const failing = harness((_input, child) => {
      child.stderr.write('choom: failed to set score: Permission denied\n');
      child.stdout.write('{"structured":{"from":"nowhere"}}\n');
      child.finish(1);
    });
    expect(await failing.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'sandbox-error' });
    expect(failing.logs).toContain('plugin.sandbox-error');
    expect(failing.runscCalls.some((a) => a.includes('delete'))).toBe(true);
    // Five consecutive sandbox anomalies end the runner.
    for (let i = 0; i < 4; i++) await failing.sandbox.run({ op: 'call' });
    expect(failing.exits).toEqual(['consecutive-anomalies']);
  });

  it('NFR-SEC-001 每次调用的目录 0700、文件 0600', async () => {
    const h = harness(answer({ structured: {} }));
    await h.sandbox.run({ op: 'call', tool: 't', args: { a: 1 } });
    expect(h.dirs).toEqual([{ path: '/run/plugin/calls/c0000000000000000', mode: 0o700 }]);
    expect(h.writes.map((w) => [w.path, w.mode])).toEqual([
      ['/run/plugin/calls/c0000000000000000/config.json', 0o600],
      ['/run/plugin/calls/c0000000000000000/request.json', 0o600],
    ]);
    // The real fs adapter honours those modes (umask cannot widen them).
    const dir = join(tmp, 'call-dir');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'config.json'), '{}', { mode: 0o600, flag: 'wx' });
    const { statSync } = await import('node:fs');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
  });

  it('REQ-FAC-004 沙箱超时与输出上限', async () => {
    expect(CALL_TIMEOUT_MS).toBe(10_000);
    expect(OUTPUT_LIMIT_BYTES).toBe(256 * 1024);
    // Never answers: killed at the timeout.
    const slow = harness(() => {});
    expect(await slow.sandbox.run({ op: 'call' }, { timeoutMs: 50 })).toEqual({ ok: false, reason: 'timeout' });
    expect(slow.runscCalls[0]).toEqual(expect.arrayContaining(['kill', 'c0000000000000000', 'KILL']));
    // Too much output: killed, nothing returned.
    const loud = harness((_input, child) => {
      child.stdout.write(Buffer.alloc(OUTPUT_LIMIT_BYTES + 1, 0x61));
      setTimeout(() => child.finish(0), 10);
    });
    expect(await loud.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'output-too-large' });
    expect(loud.runscCalls.some((a) => a.includes('kill'))).toBe(true);
    // Exactly at the limit is fine when it is one JSON object.
    const body = JSON.stringify({ text: 'a'.repeat(OUTPUT_LIMIT_BYTES - 20) });
    const edge = harness((_input, child) => {
      child.stdout.write(body);
      child.finish(0);
    });
    expect((await edge.sandbox.run({ op: 'call' })).ok).toBe(true);
    // Non-JSON output is not passed on.
    const garbage = harness((_input, child) => {
      child.stdout.write('hello\n');
      child.finish(0);
    });
    expect(await garbage.sandbox.run({ op: 'call' })).toEqual({ ok: false, reason: 'bad-output' });
  });
});
