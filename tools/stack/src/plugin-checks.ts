// Spec 038 smoke checks (T010; AC5, AC7, AC14): the two runtime host classes, the nonprod host's reachability, and the
// plugin runner containers' hardening as Docker Desktop actually applied it (the daemon's default seccomp is
// unconfined, E1 (i): the custom profile must be asserted, never assumed).
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';

const PROJECT = 'guling';
const nodeEval = (code: string) => ['node', '-e', code];
export const TRIAL_RUNNERS = [
  { id: 'plugin-runner-t1', ip: '172.30.110.10', sup: 'plugin-runner-t1-sup' },
  { id: 'plugin-runner-t2', ip: '172.30.111.10', sup: 'plugin-runner-t2-sup' },
];
const RUNNER_CAPS = ['CAP_SETGID', 'CAP_SETUID', 'CAP_SYS_ADMIN', 'CAP_SYS_CHROOT'];
/** SYS_ADMIN, SYS_CHROOT, SETUID, SETGID. */
export const RUNNER_CAP_MASK = '00000000002400c0';

const allowedEnv = async (svc: string) => (await inspect(svc, '{{range .Config.Env}}{{println .}}{{end}}')).split('\n').filter((l) => l.startsWith('ALLOWED_')).toSorted().join(';');
const cls = (r: { stdout: string }) => {
  try {
    return (JSON.parse(r.stdout) as { class?: string }).class;
  } catch {
    return undefined;
  }
};
const norm = (c: string) => (c.startsWith('CAP_') ? c : `CAP_${c}`);
const inspect = async (service: string, format: string) => (await docker(['inspect', `${PROJECT}-${service}-1`, '--format', format])).stdout.trim();

export const runtimeClassesCheck: Check = async (_env, ctx) => {
  const name = 'REQ-KER-005 两类运行时宿主的启动策略相同；REQ-FAC-004 非生产容器只能到达模型网关与工具总线（类别正确）';
  const problems: string[] = [];
  const health = (svc: string, url: string) => ctx.exec(svc, nodeEval(`fetch(${JSON.stringify(url)}).then(r=>r.json()).then(j=>console.log(JSON.stringify(j))).catch(()=>process.exit(1))`));
  const prod = health('runtime-dsh', 'http://127.0.0.1:7070/healthz');
  const np = health('runtime-dsh-np', 'http://172.30.21.20:7070/healthz');
  if (cls(prod) !== 'production') problems.push(`runtime-dsh class=${cls(prod)}`);
  if (cls(np) !== 'nonprod') problems.push(`runtime-dsh-np class=${cls(np)}`);
  // Same launch policy (REQ-KER-005): the allowlists in both containers' environments are identical.
  const [a, b] = await Promise.all([allowedEnv('runtime-dsh'), allowedEnv('runtime-dsh-np')]);
  if (a === '' || a !== b) problems.push('ALLOWED_* 不同');
  // Reachability from the nonprod host: only the gateway and the data plane's kernel-np listener.
  const probe = (url: string) => ctx.exec('runtime-dsh-np', nodeEval(`fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(3000)}).then(r=>{console.log('http:'+r.status)}).catch(e=>{console.log('blocked');process.exit(3)})`));
  for (const ok of ['http://172.30.21.40:8090/healthz', 'http://172.30.21.30:8091/mcp']) if (probe(ok).code !== 0) problems.push(`到不了 ${ok}`);
  for (const bad of ['http://172.30.10.20:8080/healthz', 'http://172.30.20.30:8091/mcp', 'http://172.30.110.10:7171/healthz', 'http://1.1.1.1/', 'http://172.30.124.10:9444/healthz']) if (probe(bad).code === 0) problems.push(`能到达 ${bad}`);
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'production / nonprod，策略一致，可达性符合' };
};

/** One runner's hardening: inspect + inside the container + /state + its supervisor. */
async function runnerProblems(r: (typeof TRIAL_RUNNERS)[number], ctx: Parameters<Check>[1]): Promise<string[]> {
  const p: string[] = [];
  const caps = JSON.parse((await inspect(r.id, '{{json .HostConfig.CapAdd}}')) || 'null') as string[] | null;
  const drop = JSON.parse((await inspect(r.id, '{{json .HostConfig.CapDrop}}')) || 'null') as string[] | null;
  if (caps === null || caps.map(norm).toSorted().join(',') !== RUNNER_CAPS.join(',')) p.push(`CapAdd=${JSON.stringify(caps)}`);
  if (drop === null || !drop.map((c) => c.toUpperCase()).includes('ALL')) p.push('CapDrop 不含 ALL');
  const secOpt = await inspect(r.id, '{{json .HostConfig.SecurityOpt}}');
  // The custom profile, recognisably: pivot_root allowed and ptrace filtered by argument (never the moby default).
  if (!secOpt.includes('no-new-privileges') || !secOpt.includes('pivot_root') || !secOpt.includes('SCMP_CMP_EQ')) p.push('security_opt 未引用定制 seccomp 清单');
  // Inside: the runner process (node, a child of init) has Seccomp 2, NNP, exactly the 4 capabilities.
  const status = ctx.exec(r.id, ['sh', '-c', 'for p in /proc/[0-9]*; do if grep -q "src/main.ts" $p/cmdline 2>/dev/null; then grep -E "^(Seccomp|NoNewPrivs|CapEff|CapBnd):" $p/status; break; fi; done']);
  if (!/Seccomp:\s+2/.test(status.stdout)) p.push('运行器 Seccomp 不是 2');
  if (!/NoNewPrivs:\s+1/.test(status.stdout)) p.push('运行器 NoNewPrivs 不是 1');
  if (!status.stdout.includes(`CapEff:\t${RUNNER_CAP_MASK}`) || !status.stdout.includes(`CapBnd:\t${RUNNER_CAP_MASK}`)) p.push('运行器能力掩码不符');
  // PTRACE_POKEDATA is refused only by the custom profile.
  const canary = ctx.exec(r.id, ['seccomp-canary', 'poke']);
  if (canary.stdout.trim() !== 'EPERM') p.push(`seccomp-canary=${canary.stdout.trim() || canary.code}`);
  // runsc self-check (per-sandbox cgroup included): /state with this runner's own control key.
  const state = ctx.exec(r.id, nodeEval(`const k=require('fs').readFileSync('/run/secrets/control_key','utf8').trim();fetch('http://${r.ip}:7171/state',{headers:{authorization:'Bearer '+k}}).then(r=>r.json()).then(j=>console.log(JSON.stringify({sandbox:j.sandbox,class:j.class}))).catch(()=>process.exit(1))`));
  if (!state.stdout.includes('"sandbox":"gvisor"')) p.push(`/state=${state.stdout.trim() || state.code}`);
  // Supervisor: lists both volumes read-only, its gid is not 65534, separate PID and network namespaces.
  const sup = ctx.exec(r.sup, ['sh', '-c', 'ls -a /obs/calls >/dev/null && ls -a /obs/runsc >/dev/null && echo listed; id -g; touch /obs/calls/x 2>/dev/null && echo writable; readlink /proc/self/ns/pid /proc/self/ns/net']);
  if (!sup.stdout.includes('listed')) p.push('监督进程不能列出两个卷');
  if (sup.stdout.includes('writable')) p.push('监督进程能写调用卷');
  const gid = sup.stdout.split('\n')[1]?.trim();
  if (gid === undefined || gid === '65534' || gid === '0') p.push(`监督进程 gid=${gid}`);
  const runnerNs = ctx.exec(r.id, ['readlink', '/proc/self/ns/pid', '/proc/self/ns/net']).stdout.trim().split('\n');
  const supNs = sup.stdout.trim().split('\n').slice(-2);
  if (runnerNs.length !== 2 || supNs.some((n) => runnerNs.includes(n))) p.push('监督容器与运行容器共享 PID 或网络命名空间');
  return p.map((x) => `${r.id}: ${x}`);
}

export const runnerLimitsCheck: Check = async (_env, ctx) => {
  const name = 'NFR-SEC-001 runsc 自检通过且每沙箱 cgroup 生效；NFR-SEC-001 监督进程能只读列出两个卷；NFR-SEC-001 监督容器与运行容器分处不同 PID 与网络命名空间（另：能力恰为 4 项、Seccomp 2、PTRACE_POKEDATA 被拒、监督 gid 不是 65534）';
  const problems = (await Promise.all(TRIAL_RUNNERS.map((r) => runnerProblems(r, ctx)))).flat();
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `${TRIAL_RUNNERS.map((r) => r.id).join(', ')}：sandbox=gvisor，Seccomp 2，EPERM` };
};

/** Plugin runner containers reach nothing (zero egress), not even each other or the server. */
export const runnerNetworkCheck: Check = async (_env, ctx) => {
  const name = 'NFR-PRIV-002 插件运行容器零出站：到不了外网、server、连接器、其他运行容器与监督进程';
  const problems: string[] = [];
  for (const r of TRIAL_RUNNERS) {
    for (const target of ['http://1.1.1.1/', 'http://172.30.10.20:8080/healthz', 'http://172.30.30.40:9101/healthz', 'http://172.30.111.10:7171/healthz', 'http://172.30.110.10:7171/healthz', 'http://172.30.120.10:9444/healthz', 'http://172.30.21.40:8090/healthz']) {
      if (target.includes(r.ip)) continue;
      const res = ctx.exec(r.id, nodeEval(`fetch(${JSON.stringify(target)},{signal:AbortSignal.timeout(2500)}).then(()=>console.log('reached')).catch(()=>process.exit(3))`));
      if (res.code === 0) problems.push(`${r.id} → ${target}`);
    }
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : '全部被拒' };
};
