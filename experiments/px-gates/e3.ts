// PX-E3 (ADR-0044): density — idle personal instances (one session, one turn each) per GiB under the host container
// limit (PX_MEM, default 3 GiB). Run from experiments/: node px-gates/e3.ts [K=8]   -> .tmp/px-gates/e3.json
import { ask, personalPatch, providerPatch, px, save, sleep, startInstance, startUpstream, type AcpInstance } from './lib.ts';

const K = Number(process.argv[2] ?? 8);
const up = await startUpstream();
const insts: AcpInstance[] = [];
const out: Record<string, any> = { date: new Date().toISOString(), K, containerBefore: (await px('/state')).containerMemoryCurrentMiB };
try {
  for (let i = 0; i < K; i++) {
    const inst = await startInstance({ id: `e3-${i}`, patches: [providerPatch(), personalPatch()], up });
    insts.push(inst);
    await ask(inst, up, '/ws', 'hello [[call:*whoami {}]]', `gls_e3-${i}`);
  }
  await sleep(15_000);
  const per = [];
  for (const i of insts) { const s = await px(`/instances/${i.id}/stats`); per.push({ id: i.id, memoryCurrentMiB: s.memoryCurrentMiB, stat: s.memoryStatMiB, pids: s.pidsCurrent }); }
  const st = await px('/state');
  const sum = per.reduce((a, b) => a + b.memoryCurrentMiB, 0);
  out.perInstance = per;
  out.sumInstancesMiB = sum;
  out.containerAfterMiB = st.containerMemoryCurrentMiB;
  out.avgInstanceMiB = Math.round(sum / K);
  out.instancesPerGiB = +(1024 / ((st.containerMemoryCurrentMiB - out.containerBefore) / K)).toFixed(2);
  out.instancesPerGiBSandboxOnly = +(1024 / (sum / K)).toFixed(2);
  console.log(JSON.stringify({ sum, avg: out.avgInstanceMiB, container: st.containerMemoryCurrentMiB, before: out.containerBefore, perGiB: out.instancesPerGiB, perGiBSandboxOnly: out.instancesPerGiBSandboxOnly }));
} finally {
  for (const i of insts) await i.close().catch(() => {});
  await up.close();
}
save('e3.json', out);

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
