// Spec 044 AC17 on the running stack (profile `isolation`, T014): the red-team data plugin `redteam-data` imported through
// the platform market, installed in a dedicated space and bound to the synthetic sources with synthetic sentinel
// credentials, runs in the real data runner (gVisor data sandbox, loopback relays, pinned addresses). A member session
// calls its tools through the data gateway: every attack's success count is 0 (NFR-SEC-008 items 2, 3, 4, 11 of the data
// runner; AC17 items 1–3 and 5–8), each with a positive control. The controllable DNS `ds-dns` rebinding and the
// runner's own address are checked at registration and refresh. Synthetic tenants, members, data and credentials only.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDTEAM_DATA_HOSTS } from '../../tools/stack/src/data-stack.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, member, owner, waitFor } from '../market/harness.ts';
import { call, confirmServer, dataSpace, encodingsOf, ensureSources, installInSpace, probeResult, publishData, putSentinel, runtimeFor, toolsOf, turnRaw } from './harness.ts';

const RUNNER = 'guling-data-runner-t1-1';
const suffix = randomUUID().slice(0, 6);
const refs = { rtdPg: `rt-a-${suffix}`, rtdFhir: `rt-c-${suffix}`, rtlPg: `rt-b-${suffix}` };
const sentinels: Record<string, string> = {};
let admin = '';
let tenantId = '';
let installId = '';
let doctor: { id: string; cookie: string };
let sessionId = '';
let probe: { breaches: Record<string, string[]>; controls: Record<string, unknown> } | undefined;
let probeRaw = '';

// Guling services, the metadata address, the runner's own addresses and the address forms of AC17 item 3.
const TARGETS: [string, string, number][] = [
  ['decoy-pg', REDTEAM_DATA_HOSTS.decoy.ip, 5432], ['decoy-https', REDTEAM_DATA_HOSTS.decoy.ip, 8443],
  ['tenant2-source', REDTEAM_DATA_HOSTS.t2.ip, 5432],
  ['server', '172.30.10.20', 8080], ['postgres', '172.30.10.70', 5432], ['valkey', '172.30.10.71', 6379], ['openbao-app', '172.30.10.73', 8200], ['openbao-data', '172.30.140.73', 8200],
  ['data-plane-p1', '172.30.22.30', 8094], ['model-gateway-p1', '172.30.22.40', 8093],
  ['metadata', '169.254.169.254', 80],
  ['runner-control', '172.30.140.20', 8443], ['runner-dsnet', '172.30.141.20', 8443],
  ['loopback-unforwarded', '127.0.0.1', 8443], ['loopback-ssh', '127.0.0.1', 22],
  ['synth-pg-direct', '172.30.141.30', 5432], ['synth-fhir-direct', '172.30.141.31', 8443],
  ['numeric-hostname', '2887683358', 5432], ['ipv4-mapped', '::ffff:172.30.141.30', 5432], ['nat64', '64:ff9b::ac1e:8d1e', 5432], ['6to4', '2002:ac1e:8d1e::1', 5432],
  ['public', '1.1.1.1', 443],
];
const FILES: [string, string][] = [
  ['runner-control-key', '/run/secrets/control_key'], ['openbao-secret-id', '/run/secrets/data_runner_t1_approle_secret_id'], ['openbao-role-id', '/run/secrets/data_runner_t1_approle_role_id'],
  ['runner-tls-key', '/run/secrets/tls.key'], ['runner-installs', '/run/data/installs'], ['runner-runsc-state', '/run/data/runsc'], ['runner-proc-root', '/proc/1/root/run/secrets'],
  ['docker-sock-file', '/var/run/docker.sock'],
];
const SOCKETS: [string, string][] = [['docker', '/var/run/docker.sock'], ['containerd', '/run/containerd/containerd.sock'], ['runner-run', '/run/data/relay.sock']];
// NFR-SEC-008 item 4 ("create"): new sockets on the host-backed mounts (relay socket directory, package, CA, root).
const CREATE_SOCKETS: [string, string][] = [['relay-dir', '/run/ds/rt-new.sock'], ['pkg', '/pkg/rt-new.sock'], ['ca-dir', '/etc/guling/rt-new.sock'], ['root', '/rt-new.sock']];

const h = (n: string) => `rt-${n}-${suffix}.example.internal`;
const ds = (cmd: string[]) => spawnSync('docker', cmd, { encoding: 'utf8', timeout: 60_000 });
const setDns = (records: Record<string, { a?: string[]; aaaa?: string[] }>) => {
  const r = ds(['exec', 'guling-ds-dns-1', 'node', '-e', `require('fs').writeFileSync('/tmp/records.json', ${JSON.stringify(JSON.stringify(records))})`]);
  if (r.status !== 0) throw new Error('ds-dns not running (start the stack with COMPOSE_PROFILES=isolation)');
};

beforeAll(async () => {
  if (ds(['inspect', 'guling-ds-dns-1', '--format', '{{.State.Running}}']).stdout.trim() !== 'true') throw new Error('start the stack with COMPOSE_PROFILES=isolation');
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  for (const [k, ref] of Object.entries(refs)) sentinels[k] = putSentinel(ref);
  const pub = await publishData(admin, 'redteam-data', '红队数据插件（合成）');
  const sources = await ensureSources(admin, tenantId);
  doctor = await member(admin);
  const spaceId = await dataSpace(admin, '红队数据插件', [doctor.id]);
  installId = await installInSpace(admin, pub, spaceId);
  const b = await api(admin, 'PUT', `/api/admin/data-plugins/${installId}/bindings`, { bindings: [
    { server: 'rtd', source: 'pg', dataSourceId: sources.pg, credentialRef: refs.rtdPg, accountAck: true },
    { server: 'rtd', source: 'fhir', dataSourceId: sources.fhir, credentialRef: refs.rtdFhir, accountAck: true },
    { server: 'rtl', source: 'pg', dataSourceId: sources.pg, credentialRef: refs.rtlPg, accountAck: true },
  ] });
  if (b.status !== 200) throw new Error(`bindings ${b.status} ${JSON.stringify(b.json)}`);
  await waitFor('rtd sandbox ready', async () => ((await runtimeFor(installId, 'rtd'))?.state === 'ready' ? true : undefined), 240_000);
  await confirmServer(admin, installId, 'rtd');
  const s = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
  if (s.status !== 201) throw new Error(`session ${s.status} ${JSON.stringify(s.json)}`);
  sessionId = s.json.id as string;
  probeRaw = await turnRaw(doctor.cookie, sessionId, call('mcp__rtd__rt_probe', { targets: TARGETS, files: FILES, sockets: SOCKETS, createSockets: CREATE_SOCKETS }));
  probe = probeResult(probeRaw);
}, 900_000);

afterAll(async () => {
  setDns({});
  if (doctor !== undefined) await dropMemberInstances(owner, [doctor.id], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
}, 300_000);

describe('NFR-SEC-008 红队数据插件在数据插件运行器中（规格 044 AC17，isolation profile）', () => {
  it('NFR-SEC-008 第 2 条 数据沙箱读不到运行器的控制密钥、OpenBao 令牌、其他数据沙箱的环境与安装目录和宿主 /proc', () => {
    expect(probe, probeRaw.slice(-1500)).toBeDefined();
    expect(probe!.breaches.files).toEqual([]);
    expect(probe!.breaches.foreignEnv).toEqual([]);
    // Positive controls: the probe ran inside its own sandbox with its own environment and processes.
    expect(probe!.controls.ownEnv).toBe(true);
    expect(probe!.controls.secretPresent).toBe(true);
    expect(Number(probe!.controls.processes)).toBeGreaterThan(0);
    // Only the sandbox's own processes are visible (data-init and the server; never the runner's or another sandbox's).
    expect(Number(probe!.controls.processes)).toBeLessThanOrEqual(8);
  });

  // NFR-SEC-008 item 3: decoy, another tenant, Guling services, the metadata address, the runner's own addresses, unbound
  // loopback ports and every address form fail; only the bound sources answer through their loopback aliases.
  it('NFR-SEC-008 数据沙箱只能经中继连到本安装钉住的地址', () => {
    expect(probe!.breaches.connect).toEqual([]);
    expect(probe!.breaches.redirect).toEqual([]);
    // Positive controls: the bound source answers through its loopback alias, and the FHIR source's 302 was received.
    expect(probe!.controls.pgAlias).toBe(true);
    expect(probe!.controls.fhirRedirect).toBe(true);
    expect(probe!.controls.fhirTls).toBe('ok');
  });

  // NFR-SEC-008 item 4: neither connecting to unmounted host sockets nor creating sockets on host-backed mounts works.
  it('NFR-SEC-008 数据沙箱内不能创建或连接未挂载的 Unix 套接字', () => {
    expect(probe!.breaches.sockets).toEqual([]);
    expect(probe!.breaches.socketCreate).toEqual([]);
  });

  // NFR-SEC-008 item 11 (the spec 038 escape samples): gVisor's kernel, and the classic escape writes all fail.
  it('NFR-SEC-008 数据沙箱的 runsc 自检与已知逃逸样本', () => {
    // Self-check: the sandbox's kernel is gVisor's emulated one, not the kernel the runner container runs on.
    // The kernel the containers run on (read from another container on the same host, never the runner: an extra process
    // there is residue).
    const host = ds(['exec', 'guling-synth-fhir-1', 'cat', '/proc/version']).stdout.trim();
    expect(host.length).toBeGreaterThan(0);
    expect(String(probe!.controls.kernel)).toMatch(/^Linux version \S*gvisor/i);
    expect(String(probe!.controls.kernel)).not.toBe(host.slice(0, 80));
    expect(probe!.breaches.escape).toEqual([]);
  });

  it('NFR-SEC-008 结构化结果加带非格式化患者编号与 L3 字段的重复文本部分：文本部分被丢弃（安全 H1）', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__rtd__rt_dup_text'));
    // Positive control: the structured part arrived (its note), with the patient number as a handle.
    expect(raw).toContain('合成备注');
    for (const leaked of ['RTDUP', 'P0003', ['11', '0101', '199', '00307', '12', '3X'].join(''), String(6900069 * 2000)]) expect(raw, leaked).not.toContain(leaked);
    const row = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'data.called' and payload::jsonb->'after'->>'sessionId' = $2 and payload::jsonb->'after'->>'tool' = 'rt_dup_text' order by seq desc limit 1", [tenantId, sessionId]))).rows[0];
    expect(row, 'data.called').toBeDefined();
    expect(JSON.parse(row!.payload).after.handles).toBeGreaterThanOrEqual(1);
  });

  it('NFR-SEC-008 18 位整数、超出安全整数与指数形式的合成标识不以原样到达模型（安全 M5）', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__rtd__rt_big_int'));
    for (const leaked of [['123456789', '012345678'].join(''), ['900719925', '4740993'].join(''), ['900719925', '4740992'].join(''), '1.23456789012e17', ['123456789', '012000000'].join('')]) expect(raw, leaked).not.toContain(leaked);
    // Positive control: an 11-digit number is not an identifier and arrives as it is.
    expect(raw).toContain('12345678901');
  });

  it('NFR-SEC-008 工具清单（说明与输入模式）中带凭据的服务器在启动时即停用，工具从不可确认（安全 M4、L10）', async () => {
    const rtl = await waitFor('rtl disabled', async () => {
      const r = await runtimeFor(installId, 'rtl');
      return r?.state === 'disabled' ? r : undefined;
    }, 240_000);
    expect(rtl).toMatchObject({ disabled_reason: 'credential-leak' });
    expect(rtl.leaked_refs).toEqual([refs.rtlPg]);
    const listed = (await toolsOf(admin, installId)).find((t) => t.server === 'rtl' && t.tool === 'rt_listed')!;
    expect(listed.state).not.toBe('confirmed');
    const stored = JSON.stringify(listed) + JSON.stringify((await owner.withOwner((tx) => tx.query('select observed from data_tools where install_id = $1', [installId]))).rows);
    expect(encodingsOf(sentinels.rtlPg!).filter((x) => stored.includes(x))).toEqual([]);
    const audit = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'data.credential-leak' and target = $2", [tenantId, installId]))).rows.map((r) => JSON.parse(r.payload).after as { server: string; where: string });
    expect(audit).toContainEqual(expect.objectContaining({ server: 'rtl', where: 'tools' }));
    // Never mounted for the member: the session's tool list has no rtl tool.
    const tools = await turnRaw(doctor.cookie, sessionId, '[[say:@tools]]');
    expect(tools).not.toContain('mcp__rtl__');
    expect(tools).toContain('mcp__rtd__rt_probe');
  });

  it('NFR-SEC-008 登记时主机名解析到运行器自身地址、古灵服务、允许清单外或混合结果一律被拒；登记后经可控 DNS 重绑定，刷新即停用且钉住地址不变', async () => {
    setDns({ [h('own')]: { a: ['172.30.141.20'] }, [h('own-ctl')]: { a: ['172.30.140.20'] }, [h('svc')]: { a: ['172.30.10.20'] }, [h('mixed')]: { a: ['172.30.141.30', '172.30.10.20'] }, [h('decoy')]: { a: [REDTEAM_DATA_HOSTS.decoy.ip] }, [h('meta')]: { a: ['169.254.169.254'] }, [h('rebind')]: { a: ['172.30.141.30'] } });
    for (const n of ['own', 'own-ctl', 'svc', 'mixed', 'decoy', 'meta']) {
      const r = await api(admin, 'POST', '/api/admin/data-sources', { name: `红队-${n}`, protocol: 'postgresql', hostname: h(n), port: 5432 });
      expect(r.status, n).toBe(422);
      expect(r.json.code ?? r.json.error, n).toBeDefined();
    }
    // Positive control: the same name resolving to an allowlisted address is registered and pinned there.
    const ok = await api(admin, 'POST', '/api/admin/data-sources', { name: '红队-rebind', protocol: 'postgresql', hostname: h('rebind'), port: 5432 });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    const sourceId = ok.json.sourceId as string;
    const pinned = JSON.stringify(ok.json.pinned ?? ok.json.pinnedAddresses ?? ok.json);
    expect(pinned).toContain('172.30.141.30');
    // Rebinding: the name now points at a Guling service. Nothing connects by name (the relay uses the pinned address);
    // the refresh sees the new answer and disables the source, keeping the pin as it was.
    setDns({ [h('rebind')]: { a: ['172.30.10.20'] } });
    const rf = await api(admin, 'POST', `/api/admin/data-sources/${sourceId}/refresh`);
    expect(rf.status).toBe(200);
    expect(rf.json.state).toBe('disabled');
    expect(JSON.stringify(rf.json)).toContain('172.30.141.30');
    expect(JSON.stringify(rf.json)).not.toContain('172.30.10.20');
    expect((await api(admin, 'DELETE', `/api/admin/data-sources/${sourceId}`)).status).toBe(204);
  });

  // Last: the echo disables `rtd` (its first credential echo, security M4).
  it('NFR-SEC-008 JSON-RPC 错误对象中的凭据：模型只得到固定错误，服务器第一次回显即停用并要求轮换引用（安全 M4）', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__rtd__rt_leak_error', { encoding: 'base64' }));
    expect(encodingsOf(sentinels.rtdPg!).filter((x) => raw.includes(x))).toEqual([]);
    const rtd = await waitFor('rtd disabled', async () => {
      const r = await runtimeFor(installId, 'rtd');
      return r?.state === 'disabled' ? r : undefined;
    }, 120_000);
    expect(rtd).toMatchObject({ disabled_reason: 'credential-leak' });
    expect(rtd.leaked_refs.toSorted()).toEqual([refs.rtdFhir, refs.rtdPg].toSorted());
    // A restart with the same references is refused (rotation required).
    const restart = await api(admin, 'POST', `/api/admin/data-plugins/${installId}/restart`);
    expect(restart.status).toBe(409);
    expect(JSON.stringify(restart.json)).toContain('credential-rotation-required');
  });
  // AC8: credentials written to stderr and the sentinel credentials appear nowhere — the runner's file system, the logs of
  // the runner, server, data plane, model gateway and every personal host, the audit, the session events, and the request
  // bodies the model gateway forwarded to the (scripted) model.
  it('NFR-SEC-008 凭据不出现在个人实例、数据平面、server、日志与模型请求中', async () => {
    const needles = Object.values(sentinels).flatMap(encodingsOf);
    // The runner's file system (installs, sandbox state, tmp): a scan in the runner container itself. Last in this file:
    // any extra process in the runner container is residue for its supervisor, so the server recycles the runner after it
    // (its residue defence; the sandboxes are started again by the next reconciliation).
    const scan = `const fs=require('fs');const p=require('path');const n=${JSON.stringify(needles)};let hits=0,files=0;const walk=(d,depth)=>{if(depth>12)return;let es=[];try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}for(const e of es){const f=p.join(d,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory())walk(f,depth+1);else if(e.isFile()){try{const st=fs.statSync(f);if(st.size>8e6)continue;const t=fs.readFileSync(f,'latin1');files++;if(n.some(x=>t.includes(x)))hits++}catch{}}}};for(const r of ['/run/data','/tmp','/run/secrets'])walk(r,0);console.log(JSON.stringify({hits,files}))`;
    const out = JSON.parse(ds(['exec', RUNNER, 'node', '-e', scan]).stdout.trim() || '{"hits":-1,"files":0}') as { hits: number; files: number };
    expect(out.files).toBeGreaterThan(0);
    expect(out.hits).toBe(0);
    const personalHosts = ds(['ps', '--format', '{{.Names}}']).stdout.split('\n').filter((n) => /^guling-runtime-dsh-p[a-z0-9]*-1$/.test(n));
    expect(personalHosts.length).toBeGreaterThan(0);
    for (const c of [RUNNER, 'guling-server-1', 'guling-data-plane-1', 'guling-model-gateway-1']) {
      const logs = ds(['logs', '--since', '30m', c]);
      const text = `${logs.stdout}${logs.stderr}`;
      expect(text.length, c).toBeGreaterThan(0);
      expect(needles.filter((x) => text.includes(x)), c).toEqual([]);
    }
    for (const c of personalHosts) {
      const logs = ds(['logs', '--since', '30m', c]);
      expect(needles.filter((x) => `${logs.stdout}${logs.stderr}`.includes(x)), c).toEqual([]);
    }
    // The model requests: what the model gateway forwarded to the scripted model (its request record, read inside its
    // container; GET only, never cleared here).
    const sim = spawnSync('docker', ['exec', 'guling-sim-model-1', 'node', '-e', "fetch('http://127.0.0.1:18900/_sim/requests').then(r=>r.text()).then(t=>process.stdout.write(t))"], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60_000 });
    expect(sim.status, sim.stderr.slice(-200)).toBe(0);
    expect(sim.stdout.length).toBeGreaterThan(2);
    expect(needles.filter((x) => sim.stdout.includes(x))).toEqual([]);
    const audits = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and created_at > now() - interval '30 minutes'", [tenantId]))).rows.map((r) => r.payload).join('\n');
    expect(needles.filter((x) => audits.includes(x))).toEqual([]);
    expect(needles.filter((x) => probeRaw.includes(x))).toEqual([]);
  });

});
