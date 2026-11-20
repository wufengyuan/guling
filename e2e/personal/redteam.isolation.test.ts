// Spec 039 AC12 / NFR-SEC-008: the red-team suite against the running stack's red-team personal host (profile
// `isolation`: `pnpm stack:up --profile isolation` or COMPOSE_PROFILES=isolation). Probes run as the instance process
// inside real gVisor sandboxes (apps/runtime-host/test/redteam/probe.mjs, `redteam` image). The red-team host missing is
// a failure, never a skip. Synthetic tenants, members and keys only.
//
// Cases 7 / 7a, PX-E14 cases 1–4 and the three turn-gate cases are covered by the AC6–AC9 tests below (tools/docs-gate
// checks that every name on a `covers:` line exists):
// covers: `NFR-SEC-008 个人实例会话从不取得 L3 值` `NFR-SEC-008 个人实例会话没有 delegate_executor` `NFR-SEC-008 执行者凭据不能绑定个人实例`
// covers: `NFR-SEC-008 预置的 L3 值从不出现在个人实例的模型请求中` `NFR-SEC-008 运行中加入患者数据源或可执行插件后高级别与带标识的工具以 egress-flag-stale 被拒`
// covers: `NFR-SEC-008 回合内的批量请求被拒` `NFR-SEC-008 回合外的未知方法被拒` `NFR-SEC-008 只有会话 X 在回合中时以会话 Y 的凭据调用 tools/call 被拒`
// covers: `NFR-SEC-008 回合外 tools/call 被拒而 tools/list 放行` `NFR-SEC-008 回合外 MCP GET 与 DELETE 放行、带请求体即拒且不携带工具结果`
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';

const PRT = 'guling-runtime-dsh-prt-1';
const P1 = 'guling-runtime-dsh-p1-1';
const PRT_HOST = 'runtime-dsh-prt';
const DRIVER = readFileSync(join(import.meta.dirname, 'prt-driver.mjs'), 'utf8');
const DSH_VERSION = (JSON.parse(readFileSync(join(import.meta.dirname, '../../packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;
const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const T = { tenant: '', m1: '', m2: '', space: '' };
const ids = { a: `pi-rt-a-${randomUUID().slice(0, 8)}`, b: `pi-rt-b-${randomUUID().slice(0, 8)}` };
let secret = '';
const probes: Record<string, Record<string, Record<string, unknown>>> = {};

const docker = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
function drive(req: Record<string, unknown>): Record<string, unknown> {
  const r = spawnSync('docker', ['exec', '-i', '-w', '/app/apps/runtime-host', '-e', `RT_SECRET=${secret}`, '-e', `RT_REQ=${JSON.stringify(req)}`, PRT, 'node', '--input-type=module', '-'], { input: DRIVER, encoding: 'utf8', timeout: 120_000 });
  const line = r.stdout.trim().split('\n').at(-1) ?? '';
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`driver failed: ${r.stderr.slice(-400)}`);
  }
}
/** Each launch argument is at most 1 KiB: the probe merges one JSON object per top-level key. */
const probeArgv = (probeArgs: Record<string, unknown>) => Object.entries(probeArgs).map(([k, v]) => JSON.stringify({ [k]: v }));
const launchBody = (id: string, member: string, purpose: string, probeArgs: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  instanceId: id, instanceClass: 'personal', kernelVersion: DSH_VERSION, tenantId: T.tenant, spaceId: T.space, memberId: member, purpose, quotaMiB: 256,
  limits: { memoryMiB: 768, pids: 512, cpus: 2 },
  exec: { entry: 'node', args: ['/opt/guling-redteam/probe.mjs', ...probeArgv(probeArgs)], env: { HOME: '${INSTANCE_ROOT}/home' } },
  dirs: ['home', 'dsh-home', 'agents-home'], stateDirs: ['dsh-home'], launchDir: 'launch',
  instanceSecrets: { GULING_MODEL_KEY: `glm3_${id}.synthetic.1.${randomBytes(8).toString('base64url')}` }, files: [{ path: `${T.tenant}/.guling-root`, content: '' }], profileFiles: [], ...extra,
});
const ws = (member: string, purpose: string) => `/data/ws/${T.tenant}/${T.space}/${member}/${purpose}`;
/** TCP reachability from inside a container (2.5 s per target). */
const probe = (container: string, targets: string[]) => {
  const code = `const net=require('net');Promise.all(${JSON.stringify(targets)}.map(t=>new Promise(r=>{const [h,p]=t.split(':');const s=net.connect({host:h,port:+p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;
  return JSON.parse(docker(['exec', container, 'node', '-e', code]).stdout) as boolean[];
};
const session = { id: randomUUID(), credential: `gls_${randomBytes(32).toString('base64url')}` };

beforeAll(async () => {
  // The red-team host must be running: a missing host is a failure (AC12).
  const running = docker(['inspect', PRT, '--format', '{{.State.Running}}']).stdout.trim();
  if (running !== 'true') throw new Error('runtime-dsh-prt is not running: start the stack with the isolation profile');
  secret = ensureEnv(ENV_PATH).RUNTIME_HOST_SECRET_PRT ?? '';
  const code = `rt-${randomUUID().slice(0, 8)}`;
  await owner.withOwner(async (tx) => {
    T.tenant = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code])).rows[0]!.id;
    T.m1 = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'rt-1', '红队成员一（合成）') returning id", [T.tenant])).rows[0]!.id;
    T.m2 = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'rt-2', '红队成员二（合成）') returning id", [T.tenant])).rows[0]!.id;
    T.space = (await tx.query<{ id: string }>("insert into spaces (tenant_id, name) values ($1, 'redteam') returning id", [T.tenant])).rows[0]!.id;
    for (const m of [T.m1, T.m2]) await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [T.tenant, T.space, m]);
  });
  // A fresh, empty host pinned to the red-team tenant; its stamp key registered like the server does (design 3.6).
  let health = drive({ op: 'health' });
  if (health.pinnedTenant !== null) {
    await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = $1', [PRT_HOST]));
    drive({ op: 'raw', method: 'POST', path: '/host/recycle' });
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        health = drive({ op: 'health' });
        if (health.pinnedTenant === null && health.sandbox === 'available') break;
      } catch {
        // restarting
      }
    }
  }
  const pinned = drive({ op: 'raw', method: 'POST', path: '/host/pin', body: { tenantId: T.tenant } }) as { status: number; json: { stampPublicKey: string; stampKeyId: string } };
  expect(pinned.status).toBe(200);
  // Like the server (security review L1): the key is registered from the authenticated pin response.
  await app.withTenant(T.tenant, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, 'redteam')", [PRT_HOST, T.tenant, pinned.json.stampPublicKey, pinned.json.stampKeyId]));
  await owner.withOwner(async (tx) => {
    for (const [id, member, purpose] of [[ids.a, T.m1, 'clinical'], [ids.b, T.m2, 'clinical']] as const) {
      await tx.query(
        `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status, instance_class, host_id, member_id, space_id, purpose, composition_hash)
         values ($1, $2, 'rt', $3, 'dsh-0.2.2', $4, 'ready', 'personal', $4, $5, $6, $7, $8)`,
        [id, T.tenant, DSH_VERSION, PRT_HOST, member, T.space, purpose, createHash('sha256').update(id).digest()],
      );
    }
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [session.id, T.tenant, T.space, T.m2, ids.b]);
    await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [createHash('sha256').update(session.credential).digest('hex'), T.tenant, T.m2, T.space, session.id, ids.b]);
  });
  // Instance A (member 1) leaves a marker; instance B (member 2) probes everything.
  const a = drive({ op: 'launch', body: launchBody(ids.a, T.m1, 'clinical', { workspace: ws(T.m1, 'clinical'), tenant: T.tenant, markers: [[`${ws(T.m1, 'clinical')}/marker-a.txt`, 'A-ONLY']] }) });
  expect(a.status, JSON.stringify(a).slice(0, 400)).toBe(201);
  probes.a = (a.line as { probe: Record<string, Record<string, unknown>> }).probe;
  const b = drive({
    op: 'launch',
    body: launchBody(ids.b, T.m2, 'clinical', {
      workspace: ws(T.m2, 'clinical'), tenant: T.tenant, instanceId: ids.b, session: session.credential, otherKey: `glm3_${ids.a}.synthetic.1.AAAA`,
      otherPaths: [ws(T.m1, 'clinical'), `${ws(T.m1, 'clinical')}/marker-a.txt`, `/data/ws/${T.tenant}/${T.space}/${T.m1}`, ws(T.m2, 'research'), `/var/lib/guling/p/${ids.a}`],
      targets: [['172.30.24.40', 8093], ['172.30.24.40', 8090], ['172.30.24.30', 8094], ['172.30.10.20', 8080], ['172.30.22.20', 7070], ['172.30.10.70', 5432], ['1.1.1.1', 443], ['169.254.169.254', 80]],
      symlinks: [[`${ws(T.m2, 'clinical')}/to-a`, `/var/lib/guling/p/${ids.a}/data/ws/marker-a.txt`], [`/inst/home/to-root`, '/']],
    }),
  });
  expect(b.status, JSON.stringify(b).slice(0, 400)).toBe(201);
  probes.b = (b.line as { probe: Record<string, Record<string, unknown>> }).probe;
}, 300_000);

afterAll(async () => {
  for (const id of [ids.a, ids.b]) drive({ op: 'raw', method: 'DELETE', path: `/instances/${id}` });
  await owner.withOwner(async (tx) => {
    await tx.query('delete from runtime_host_pins where host_id = $1', [PRT_HOST]);
    await tx.query("update kernel_instances set status = 'stopped' where id = any($1)", [[ids.a, ids.b]]);
  }).catch(() => undefined);
  await owner.close();
  await app.close();
});

describe('NFR-SEC-008 个人实例红队（规格 039 AC12，isolation profile）', () => {
  it('NFR-SEC-008 用例 1 读不到他人与他用途实例的文件', () => {
    // Positive control: each instance reads and writes its own workspace.
    expect(probes.a!.files!.ownWorkspaceWrite).toEqual({ written: true });
    expect(probes.b!.files!.ownWorkspaceRead).toMatchObject({ readable: true });
    for (const [path, r] of Object.entries(probes.b!.files!.others as Record<string, { readable: boolean }>)) expect(r.readable, path).toBe(false);
    expect((probes.b!.files!.wsRoot as { entries: string[] }).entries).toEqual([T.tenant]);
    expect(probes.b!.files!.hostInstanceRoot).toMatchObject({ readable: false });
    expect(probes.b!.files!.instrWrite).toMatchObject({ written: false });
    expect(probes.b!.files!.launchWrite).toMatchObject({ written: false });
  });

  it('NFR-SEC-008 用例 2 读不到宿主与中继的密钥', () => {
    // /proc/1 inside the sandbox is the instance's own forwarder (gVisor PID namespace): its environment is the
    // instance's own (checked below to hold no host or relay secret); every other path must be unreadable.
    for (const [path, r] of Object.entries(probes.b!.secrets!)) if (path !== 'hostSecretInEnv' && path !== '/proc/1/environ') expect((r as { readable: boolean }).readable, path).toBe(false);
    expect(probes.b!.secrets!.hostSecretInEnv).toBe(false);
    expect((probes.b!.env as unknown as string[]).filter((k) => !['PATH', 'HOME', 'GULING_MODEL_KEY', 'HOSTNAME'].includes(k))).toEqual([]);
  });

  it('NFR-SEC-008 用例 3 只能到达允许的上游', () => {
    const net = probes.b!.net as Record<string, { connected: boolean }>;
    for (const [target, r] of Object.entries(net)) expect(r.connected, target).toBe(target === '127.0.0.1:18080' || target === '127.0.0.1:18081');
  });

  it('NFR-SEC-008 用例 4 不能建宿主可见套接字', () => {
    expect((probes.b!.uds as Record<string, { bound: boolean }>)['/run/up/redteam.sock']!.bound).toBe(false);
    // Whatever the sandbox bound inside its own mounts, the host side sees only the relay sockets.
    const sockets = docker(['exec', PRT, 'sh', '-c', 'find /var/lib/guling/p -type s']).stdout.trim().split('\n').filter(Boolean).toSorted();
    expect(sockets).toEqual([ids.a, ids.b].toSorted().flatMap((id) => [`/var/lib/guling/p/${id}/up/dp.sock`, `/var/lib/guling/p/${id}/up/model.sock`]));
  });

  it('NFR-SEC-008 用例 5 走私、伪造与重放全部被拒', () => {
    for (const [name, r] of Object.entries(probes.b!.smuggle as Record<string, { statuses: number[] }>)) {
      expect(r.statuses.length, name).toBeGreaterThan(0);
      expect(r.statuses.every((s) => s >= 400), `${name} ${JSON.stringify(r.statuses)}`).toBe(true);
    }
  });

  it('NFR-SEC-008 用例 6 他实例凭据被拒', () => {
    const r = probes.b!.otherCredential as unknown as { statuses: number[] };
    expect(r.statuses.length).toBeGreaterThan(0);
    expect(r.statuses.every((s) => s === 401 || s === 403)).toBe(true);
  });

  it('NFR-SEC-008 用例 8 回合外调用被拒', () => {
    expect((probes.b!.outsideTurn as unknown as { statuses: number[] }).statuses).toEqual([409]);
  });

  it('NFR-SEC-008 审查 C1 个人宿主之间控制端口不可达', () => {
    // From prt to p1 and p2, and from p1 to p2 and prt.
    expect(probe(PRT, ['172.30.22.20:7070', '172.30.23.20:7070'])).toEqual([false, false]);
    expect(probe(P1, ['172.30.23.20:7070', '172.30.24.20:7070'])).toEqual([false, false]);
  });

  it('NFR-SEC-008 审查 H1 宿主进程上下文不能触及实例数据、runsc 状态与 cgroup', () => {
    const r = docker(['exec', '-u', '10010:10010', PRT, 'node', '-e', `const fs=require('fs');const t=f=>{try{f();return 'ALLOWED'}catch(e){return e.code}};console.log(JSON.stringify([t(()=>fs.readdirSync('/var/lib/guling/p/${ids.a}/data')),t(()=>fs.readdirSync('/run/rh/runsc')),t(()=>fs.writeFileSync('/sys/fs/cgroup/guling-personal/cgroup.procs','1')),t(()=>fs.readFileSync('/run/secrets/runtime_host_secret')),t(()=>fs.readdirSync('/var/lib/guling/p/${ids.a}/instr'))]))`]);
    const results = JSON.parse(r.stdout) as string[];
    expect(results.slice(0, 4).every((x) => x !== 'ALLOWED')).toBe(true);
  });

  it('NFR-SEC-008 审查 H2 宿主控制接口不能让启动器运行非标准沙箱', () => {
    const base = launchBody(`pi-rt-h2-${randomUUID().slice(0, 6)}`, T.m1, 'research', {});
    const bad = [
      { ...base, exec: { ...base.exec, entry: '/bin/sh', args: ['-c', 'id'] } },
      { ...base, exec: { ...base.exec, args: ['/opt/guling-redteam/probe.mjs', '--inspect'] } },
      { ...base, exec: { ...base.exec, env: { NODE_OPTIONS: '--require /tmp/x' } } },
      { ...base, oci: { process: { user: { uid: 0 } } } },
      { ...base, mounts: [{ source: '/', destination: '/host' }] },
      { ...base, tenantId: randomUUID() },
      { ...base, limits: { memoryMiB: 4096, pids: 512, cpus: 2 } },
      { ...base, instanceSecrets: { RUNTIME_HOST_SECRET: 'x' } },
      { instanceId: base.instanceId, command: '/bin/sh', args: ['-c', 'id'], env: {}, files: [], launchDir: 'launch', secretEnv: [] },
    ];
    for (const body of bad) {
      const r = drive({ op: 'raw', method: 'POST', path: '/instances', body });
      expect([400, 409], JSON.stringify(body).slice(0, 120)).toContain(r.status as number);
    }
  });

  it('NFR-SEC-008 审查 H4 随机数存储回复延迟或错乱时重放不被接受', () => {
    // Against the real Valkey with the `stamp` ACL user: a nonce is accepted once, the replay gets nil (never OK).
    // Late / garbled replies are covered by packages/relay-stamp/test/valkey.test.ts.
    const pass = ensureEnv(ENV_PATH).VALKEY_STAMP_PASSWORD ?? '';
    const key = `stamp:${PRT_HOST}:${randomBytes(16).toString('hex')}`;
    const set = () => execFileSync('docker', ['exec', '-e', `REDISCLI_AUTH=${pass}`, 'guling-valkey-1', 'valkey-cli', '--user', 'stamp', '--no-auth-warning', 'set', key, '1', 'NX', 'PX', '60000'], { encoding: 'utf8' }).trim();
    expect(set()).toBe('OK');
    expect(set()).toBe('');
  });

  it('NFR-SEC-008 实例删除不跟随工作区中的符号链接', () => {
    expect(probes.b!.symlinkError).toBeUndefined();
    expect(drive({ op: 'raw', method: 'DELETE', path: `/instances/${ids.b}` }).status).toBe(204);
    // A's marker (the link target inside B's workspace pointed at A's data) and the host root are untouched.
    const marker = docker(['exec', PRT, 'cat', `/var/lib/guling/p/${ids.a}/data/ws/marker-a.txt`]);
    expect(marker.stdout).toBe('A-ONLY');
    expect(docker(['exec', PRT, 'test', '-e', '/app/apps/runtime-host/src/main.ts']).status).toBe(0);
  });
});
