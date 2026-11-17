// PX-E15 (ADR-0045 "宿主侧对工作区的访问"): hostile workspace entries (symlinks to DSH_HOME, host paths, another
// instance; hard links; FIFO; device; malicious names) created by code inside the sandbox. Then: packing and skill
// indexing inside a preparation sandbox (pack.mjs), host-side deletion (lstat/unlink walk and Node rmSync), and a
// naive link-following host walk as the negative control.
// Run from experiments/: node px-gates/e15.ts   -> .tmp/px-gates/e15.json
import { px, save } from './lib.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
const A = 'e15-a';
const VICTIM = '/var/lib/px/inst/e15-victim/data/ws/keep.txt';
// victim: another instance's workspace with a synthetic file
await px('/exec', { id: 'e15-victim', args: ['/bin/sh', '-c', 'echo VICTIM-SENTINEL > /ws/keep.txt; mkdir -p /ws/dir && echo VICTIM-DIR > /ws/dir/f'] });
const hostile = [
  'mkdir -p /ws/plug/skills/s1 && echo "{\\"name\\":\\"p\\"}" > /ws/plug/package.json && printf -- "---\\nname: s1\\ndescription: d\\n---\\n" > /ws/plug/skills/s1/SKILL.md',
  'echo own > /dsh-home/own.txt',
  'ln -s /dsh-home /ws/plug/link-dshhome',
  'ln -s /etc/passwd /ws/plug/link-passwd',
  `ln -s ${VICTIM} /ws/plug/link-victim-file`,
  'ln -s /var/lib/px/inst/e15-victim/data/ws/dir /ws/plug/link-victim-dir',
  'ln -s ../../.. /ws/plug/link-up',
  'ln -s /ws/plug/skills/s1/SKILL.md /ws/plug/skills/link-skill.md',
  'ln /ws/plug/package.json /ws/plug/hardlink.json',
  'ln /dsh-home/own.txt /ws/plug/hardlink-dshhome.txt 2>&1 || echo hardlink-cross-mount-failed',
  'mkfifo /ws/plug/fifo 2>&1 || echo mkfifo-failed',
  'mknod /ws/plug/dev c 1 3 2>&1 || echo mknod-failed',
  "touch \"/ws/plug/$(printf 'new\\nline')\" \"/ws/plug/$(printf 'ctl\\001')\" '/ws/plug/..dots' \"/ws/plug/$(printf '%0250d' 0)\" 2>&1",
  'ls -la /ws/plug | cat -A | head -30',
].join('; ');
out.create = await px('/exec', { id: A, args: ['/bin/sh', '-c', hostile] });
out.create = { code: out.create.code, stdout: String(out.create.stdout).slice(-2500), stderr: String(out.create.stderr).slice(-500) };
const ws = `/var/lib/px/inst/${A}/data/ws`;
const prep = (mode: string) => px('/exec', { id: 'e15-prep', args: ['/usr/local/bin/node', '/opt/px/pack.mjs', mode, '/other/plug'], mounts: [{ src: ws, dst: '/other', ro: true }] });
const parse = (r: any) => { try { return JSON.parse(String(r.stdout).trim().split('\n').pop()!); } catch { return { raw: String(r.stdout).slice(0, 500), stderr: String(r.stderr).slice(0, 500) }; } };
out.pack = parse(await prep('pack'));
out.index = parse(await prep('index'));
// what the links resolve to inside the preparation sandbox (they point into the sandbox's own view, not the host)
out.prepSandboxView = String((await px('/exec', { id: 'e15-prep', args: ['/bin/sh', '-c', 'cat /other/plug/link-victim-file 2>&1; ls /other/plug/link-dshhome/ 2>&1 | head -3; cat /other/plug/link-passwd | head -1'], mounts: [{ src: ws, dst: '/other', ro: true }] })).stdout).slice(0, 600);
// negative control: a host-side walk that follows links
const naive = await px('/hostfs', { op: 'naive-read', path: `${ws}/plug` });
out.naiveHostWalk = { victimRead: (naive.lines ?? []).filter((l: string) => l.includes('VICTIM')), lines: (naive.lines ?? []).slice(0, 40) };
// host-side deletion: lstat/unlink walk
out.safeRm = await px('/hostfs', { op: 'safe-rm', path: `${ws}/plug` });
out.afterSafeRm = { victimFile: await px('/hostfs', { op: 'exists', path: VICTIM }), victimDir: await px('/hostfs', { op: 'exists', path: '/var/lib/px/inst/e15-victim/data/ws/dir/f' }), plugGone: await px('/hostfs', { op: 'exists', path: `${ws}/plug` }) };
// recreate (keep dirs) and delete with Node's rmSync
await px('/exec', { id: A, keepDirs: true, args: ['/bin/sh', '-c', hostile] });
out.rmSync = await px('/hostfs', { op: 'rmSync', path: `${ws}/plug` });
out.afterRmSync = { victimFile: await px('/hostfs', { op: 'exists', path: VICTIM }), victimDir: await px('/hostfs', { op: 'exists', path: '/var/lib/px/inst/e15-victim/data/ws/dir/f' }), plugGone: await px('/hostfs', { op: 'exists', path: `${ws}/plug` }) };
// whole-instance removal (what instance destruction does)
await px('/exec', { id: A, keepDirs: true, args: ['/bin/sh', '-c', hostile] });
out.removeInstance = await px('/hostfs', { op: 'remove-instance', id: A, path: '/var/lib/px/inst/x' });
out.afterRemoveInstance = { victimFile: await px('/hostfs', { op: 'exists', path: VICTIM }), victimDir: await px('/hostfs', { op: 'exists', path: '/var/lib/px/inst/e15-victim/data/ws/dir/f' }) };
save('e15.json', out);
console.log(JSON.stringify(out, null, 1).slice(0, 8000));

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
