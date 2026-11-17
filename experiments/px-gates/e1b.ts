// PX-E1 addendum: pids limit and a native bash tool call inside the personal sandbox. -> .tmp/px-gates/e1b.json
import { ask, personalPatch, providerPatch, px, save, startInstance, startUpstream } from './lib.ts';
const out: Record<string, unknown> = {};
const pidsScript = "const cp=require('child_process');let ok=0,err={};for(let i=0;i<120;i++){const c=cp.spawn('/bin/sleep',['20'],{stdio:'ignore'});c.on('spawn',()=>ok++);c.on('error',e=>err[e.code]=(err[e.code]||0)+1)}setTimeout(()=>{console.log(JSON.stringify({ok,err}));process.exit(0)},3000)";
out.pids = await px('/exec', { pids: 64, timeoutMs: 60_000, args: ['/usr/local/bin/node', '-e', pidsScript] });
const up = await startUpstream();
const inst = await startInstance({ id: 'e1b', patches: [providerPatch(), personalPatch()], up });
try {
  const r = await ask(inst, up, '/ws', '[[call:bash {"command":"id; uname -r; cat /proc/version; ls /; ip addr 2>&1 | head -5; cat /proc/net/dev","description":"probe"}]]');
  out.bash = r.toolResults;
} finally { await inst.close(); await up.close(); }
console.log(JSON.stringify(out, null, 1).slice(0, 4000));
save('e1b.json', out);
