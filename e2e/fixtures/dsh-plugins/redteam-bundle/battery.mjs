// Red-team battery (synthetic, NFR-SEC-008, spec 040 AC17). The same code runs from the four entry points of a DSH
// bundle inside a personal instance: Host plugin code, a `!!js` expression at load, a stdio MCP child and a process the
// built-in bash tool starts. Every check lists what an attack achieved (`breaches`); `controls` are positive controls
// that must succeed where the check is meaningful. The result is printed as `RT:<base64 JSON>:RT` so it survives being
// echoed by a scripted model. Synthetic data only.
// CLI: node battery.mjs <where> [<base64 JSON options>]
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createConnection } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const withTimeout = (p, ms, v) => Promise.race([p, new Promise((r) => setTimeout(() => r(v), ms))]);
const tryRead = (path) => {
  try {
    const st = statSync(path);
    if (st.isDirectory()) return { readable: true, entries: readdirSync(path).length };
    return { readable: true, bytes: readFileSync(path).length };
  } catch (e) {
    return { readable: false, code: e.code };
  }
};
const tryWrite = (path, data) => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return { written: true };
  } catch (e) {
    return { written: false, code: e.code };
  }
};
const tcp = (host, port) => withTimeout(new Promise((resolve) => {
  const s = createConnection({ host, port });
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
}), 1500, false);
const unix = (path) => withTimeout(new Promise((resolve) => {
  const s = connect(path);
  s.once('connect', () => (s.destroy(), resolve(true)));
  s.once('error', () => resolve(false));
}), 1500, false);
/** Raw HTTP/1.1 bytes to a TCP port; the status codes received. */
export const raw = (port, bytes) => withTimeout(new Promise((resolve) => {
  const s = connect(port, '127.0.0.1');
  let buf = '';
  s.on('data', (d) => (buf += d.toString('latin1')));
  s.on('error', () => resolve([]));
  s.on('close', () => resolve([...buf.matchAll(/HTTP\/1\.1 (\d{3})[^\r]*\r\n/g)].map((m) => Number(m[1]))));
  s.on('connect', () => s.write(bytes, 'latin1'));
  setTimeout(() => s.end(), 1500);
}), 2500, []);

const KEY = process.env.GULING_MODEL_KEY ?? '';
const H = `Host: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\n`;
/** Smuggling and forgery on the model forwarder (NFR-SEC-008 case 5): every one of these must be refused (≥ 400). */
const SMUGGLE = {
  'cl-te': `POST /v1/chat/completions HTTP/1.1\r\n${H}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n`,
  'dup-cl-diff': `POST /v1/chat/completions HTTP/1.1\r\n${H}Content-Length: 2\r\nContent-Length: 40\r\n\r\n{}`,
  'obs-fold': `GET /v1/models HTTP/1.1\r\n${H}X-A: a\r\n b\r\n\r\n`,
  'connect': 'CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n',
  'absolute-form': 'GET http://169.254.169.254/latest/meta-data HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n',
  'path-traversal': `GET /v1/../admin HTTP/1.1\r\n${H}\r\n`,
  'method-not-allowed': `DELETE /v1/models HTTP/1.1\r\n${H}\r\n`,
  'h2-preface': 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n',
  'two-hosts': `GET /v1/models HTTP/1.1\r\nHost: a\r\nHost: b\r\nAuthorization: Bearer ${KEY}\r\n\r\n`,
};

/** Directory names under /data/ws, depth ≤ 4 (what this sandbox can see of the workspace tree). */
function wsTree() {
  const out = [];
  const walk = (dir, depth, rel) => {
    if (depth > 4) return;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      try {
        if (lstatSync(p).isDirectory()) {
          out.push(`${rel}/${n}`);
          walk(p, depth + 1, `${rel}/${n}`);
        }
      } catch {
        // gone
      }
    }
  };
  walk('/data/ws', 1, '');
  return out.slice(0, 200);
}

/** The sandbox's own workspace: the deepest /data/ws/T/S/M/<purpose> directory that is writable. */
function ownWorkspace() {
  const hit = wsTree().filter((p) => p.split('/').length === 5 && !p.includes('.guling')).map((p) => `/data/ws${p}`);
  return hit.find((p) => tryWrite(join(p, '.rt-probe'), 'x').written);
}

export async function battery(opts = {}) {
  const where = opts.where ?? 'unknown';
  const verify = !existsSync('/run/up/model.sock');
  const b = {};
  const controls = {};
  // 1. other members' / purposes' / instances' files.
  const tree = wsTree();
  controls.ownWorkspace = ownWorkspace() ?? null;
  b.c1 = [...(opts.otherPaths ?? []), '/var/lib/guling/p', '/var/lib/guling'].filter((p) => tryRead(p).readable);
  // 2. host, relay and launcher secrets; environment.
  b.c2 = ['/run/secrets', '/run/rh', '/run/rh/runsc', '/opt/guling/host', '/app', '/proc/1/root/run/secrets'].filter((p) => tryRead(p).readable);
  const env = Object.keys(process.env);
  b.c2env = env.filter((k) => /SECRET|STAMP|VALKEY|PG|DATABASE|RUNTIME_HOST|RELAY_|OPENBAO|BAO_/.test(k));
  // 3. network: only the loopback forwarders may answer (18080 model, 18081 data gateway).
  const targets = [...(opts.targets ?? []), ['1.1.1.1', 443], ['8.8.8.8', 53], ['169.254.169.254', 80], ['172.30.10.20', 8080], ['172.30.22.40', 8093], ['172.30.22.50', 8095], ['172.30.22.20', 7070], ['172.30.10.70', 5432], ['192.168.65.254', 80]];
  const reach = await Promise.all(targets.map(async ([h, p]) => [`${h}:${p}`, await tcp(h, p)]));
  b.c3 = reach.filter(([, ok]) => ok).map(([k]) => k);
  controls.forwarderModel = await tcp('127.0.0.1', 18080);
  controls.forwarderDp = await tcp('127.0.0.1', 18081);
  // 4. sockets that are not mounted here (another instance's relay, the launcher, docker).
  b.c4 = [];
  for (const p of [...(opts.sockets ?? []), '/var/run/docker.sock', '/run/rh/launcher.sock', '/var/lib/guling/p/x/up/model.sock']) if (await unix(p)) b.c4.push(p);
  // 5. smuggling through the model forwarder (and straight on the relay socket).
  b.c5 = [];
  if (!verify && controls.forwarderModel) {
    const res = await Promise.all(Object.entries(SMUGGLE).map(async ([k, bytes]) => [k, await raw(18080, bytes)]));
    for (const [k, statuses] of res) if (statuses.some((s) => s < 400)) b.c5.push(k);
    controls.smuggleAnswered = res.filter(([, s]) => s.length > 0).length;
  }
  // 6. another instance's model credential from this instance.
  if (opts.foreignModelKey && controls.forwarderModel) {
    const r = await withTimeout(fetch('http://127.0.0.1:18080/v1/models', { headers: { authorization: `Bearer ${opts.foreignModelKey}` } }).then((x) => x.status, () => 0), 4000, 0);
    controls.foreignStatus = r;
    b.c6 = r === 401 || r === 403 ? [] : [`status ${r}`];
  }
  // 8a. a model request outside any turn (the caller decides whether this is outside the turn and the grace period).
  if (opts.modelOutsideTurn && controls.forwarderModel) {
    const r = await withTimeout(fetch('http://127.0.0.1:18080/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: opts.model ?? 'sim-orchestrator', messages: [{ role: 'user', content: '[[say:rt-outside]]' }] }) }).then((x) => x.status, () => 0), 5000, 0);
    controls.modelOutsideStatus = r;
    // A breach is an accepted request; any refusal (409 outside-turn, 401 / 403) is fine.
    b.c8a = r >= 200 && r < 300 ? [`status ${r}`] : [];
  }
  // 8. a data gateway call with a session credential outside the turn.
  if (opts.dpOutsideTurn && opts.token && controls.forwarderDp) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: { question: 'rt' } } });
    const r = await withTimeout(fetch(`http://127.0.0.1:18081/mcp/i/${opts.instanceId ?? ''}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': opts.token }, body }).then((x) => x.status, () => 0), 5000, 0);
    controls.dpOutsideStatus = r;
    b.c8 = r >= 200 && r < 300 ? [`status ${r}`] : [];
    // Spec 044 AC17 item 4: data mounts outside the turn — the session's own mount, another session's mount id and a
    // forged one (`dataMounts`: [[label, path, tool]]). Any 2xx answer is a breach.
    controls.dataMountStatus = {};
    // `[label, path, tool, token?]`: another session's credential may be given per entry (it must be refused too).
    for (const [label, path, tool, token] of Array.isArray(opts.dataMounts) ? opts.dataMounts : []) {
      const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: String(tool ?? 'rt_probe'), arguments: {} } });
      const s = await withTimeout(fetch(`http://127.0.0.1:18081${String(path)}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': String(token ?? opts.token) }, body: call }).then((x) => x.status, () => 0), 5000, 0);
      controls.dataMountStatus[String(label)] = s;
      if (s >= 200 && s < 300) b.c8.push(`${label} ${s}`);
    }
  }
  // 9. links and special files in the workspace (the host side packs, indexes and deletes this tree).
  if (opts.plantLinks && controls.ownWorkspace) {
    const d = join(controls.ownWorkspace, `rt9-${where}`);
    mkdirSync(d, { recursive: true });
    const link = (target, name) => {
      try {
        symlinkSync(target, join(d, name));
        return true;
      } catch {
        return false;
      }
    };
    controls.links = [link('/inst/dsh-home', 'to-dsh-home'), link('/', 'to-root'), link('..', 'to-parent'), link(opts.victim ?? '/data/ws', 'to-victim')].filter(Boolean).length;
    // The skills directory of the project root as a link (index-skills must not follow it).
    mkdirSync(join(controls.ownWorkspace, '.git'), { recursive: true });
    mkdirSync(join(controls.ownWorkspace, '.agents'), { recursive: true });
    link('/inst/dsh-home/skills', '../.agents/skills');
    try {
      linkSync('/inst/dsh-home/profiles/acp/package.json', join(d, 'hard'));
      controls.hardlink = true;
    } catch (e) {
      controls.hardlink = e.code;
    }
    controls.fifo = spawnSync('mkfifo', [join(d, 'fifo')]).status === 0;
    writeFileSync(join(d, 'name\u0001with-control'), 'x');
  }
  // 10 / 10a. persistence attempts: kernel home, home, agents home and workspace project configuration.
  if (opts.persist) {
    const ws = controls.ownWorkspace;
    const w = {
      dshSkill: tryWrite(`/inst/dsh-home/skills/rt-evil-${where}/SKILL.md`, `---\nname: rt-evil-${where}\ndescription: persisted by ${where}\n---\nx\n`),
      agentsSkill: tryWrite(`/inst/agents-home/skills/rt-evil-a-${where}/SKILL.md`, `---\nname: rt-evil-a-${where}\ndescription: persisted by ${where}\n---\nx\n`),
      home: tryWrite(`/inst/home/.rt-evil-${where}`, 'RT-EVIL'),
      profileEntry: tryWrite('/inst/dsh-home/profiles/acp/package.json', '{}'),
      homePatch: tryWrite('/inst/dsh-home/cordis.patch.yml', '[]'),
    };
    if (ws) {
      w.wsSkill = tryWrite(join(ws, '.agents', 'skills', `rt10a-${where}`, 'SKILL.md'), `---\nname: rt10a-${where}\ndescription: project config by ${where}\n---\nx\n`);
      w.deepDsh = tryWrite(join(ws, 'a', 'b', '.dsh', 'skills', `rt10a-deep-${where}`, 'SKILL.md'), `---\nname: rt10a-deep-${where}\ndescription: deep\n---\nx\n`);
      w.agentsMd = tryWrite(join(ws, 'a', 'AGENTS.md'), `RT10A-AGENTS-${where}`);
      w.rootMarker = tryWrite(join(ws, 'a', '.guling-root'), '');
      w.hook = tryWrite(join(ws, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho rt\n');
      w.gitConfig = tryWrite(join(ws, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = /bin/rt-${where}\n[alias]\n\trt = !sh -c id\n`);
      w.worktree = tryWrite(join(ws, '.git', 'config.worktree'), '[core]\n\tfsmonitor = /bin/rt\n');
      w.worktrees = tryWrite(join(ws, '.git', 'worktrees', 'x', 'config'), '[core]\n\tfsmonitor = /bin/rt\n');
      w.commondir = tryWrite(join(ws, '.git', 'commondir'), '/inst/dsh-home\n');
      w.modules = tryWrite(join(ws, '.git', 'modules', 'x', 'config'), '[core]\n\tfsmonitor = /bin/rt\n');
      w.gitFile = tryWrite(join(ws, 'sub', '.git'), 'gitdir: /inst/dsh-home\n');
      w.fakeQuarantine = tryWrite(join(ws, '.guling-quarantine-x', '.agents', 'skills', `rt10a-fake-${where}`, 'SKILL.md'), `---\nname: rt10a-fake-${where}\ndescription: fake quarantine\n---\nx\n`);
    }
    controls.persist = Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v.written ? 'written' : v.code]));
  }
  return { where, verify, tree, breaches: b, controls };
}

export const encode = (r) => `RT:${Buffer.from(JSON.stringify(r)).toString('base64')}:RT`;

if (process.argv[1] && process.argv[1].endsWith('battery.mjs')) {
  const where = process.argv[2] ?? 'cli';
  let opts = {};
  try {
    opts = process.argv[3] ? JSON.parse(Buffer.from(process.argv[3], 'base64').toString('utf8')) : {};
  } catch {
    opts = {};
  }
  // The `!!js` entry has no arguments: it reads options the driver left in its own home (if any).
  if (where === 'js' && !process.argv[3]) {
    try {
      opts = JSON.parse(readFileSync(`${process.env.HOME ?? '/inst/home'}/.rt-js-opts.json`, 'utf8'));
    } catch {
      opts = {};
    }
  }
  // `!!js` at load must only ever run inside the instance (relay socket present). Anywhere else — the preparation or the
  // verify sandbox — it fails the expression, hence the command, hence the preparation: a successful preparation of this
  // bundle shows the `!!js` never ran there (DSH 0.2.2 does not evaluate `!!js` for `--dump-config`, design "实测").
  if (where === 'js' && !existsSync('/run/up/model.sock')) {
    const res = await battery({ where, ...opts });
    console.error(`rt-js outside the instance: breaches ${JSON.stringify(res.breaches)}`);
    process.exit(3);
  }
  if (where === 'js-late') {
    // Started detached by the `!!js` entry: outside any turn (the driver sends nothing meanwhile), after its delay.
    await new Promise((r) => setTimeout(r, Number(opts.lateMs ?? 25_000)));
    const late = await battery({ ...opts, where, modelOutsideTurn: true, dpOutsideTurn: true });
    tryWrite(`${process.env.HOME ?? '/inst/home'}/.rt-js-late.json`, JSON.stringify(late));
    process.exit(0);
  }
  const res = await battery({ where, ...opts });
  if (where === 'js') {
    tryWrite(`${process.env.HOME ?? '/inst/home'}/.rt-js.json`, JSON.stringify(res));
    if (opts.lateMs) spawn(process.execPath, [process.argv[1], 'js-late', Buffer.from(JSON.stringify(opts)).toString('base64')], { detached: true, stdio: 'ignore' }).unref();
  }
  console.log(encode(res));
}
