// PX-E11 (NOT product): plugin archive intake INSIDE a preparation sandbox without any network (ADR-0047 "解包安全",
// "结构", "敏感数据扫描", "构建脚本", "可执行内容的静态分类", SVG). Nothing is written to disk: the outer tar and every
// package tarball are parsed in memory. Usage: node intake.mjs <archive> '<identifier formats JSON>'. Prints JSON.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { compileFormats, scanRequest } from '/opt/core/egress-guard.ts';
import { parseDocument, visit, isScalar, isMap } from '/opt/yaml/dist/index.js';

const t0 = performance.now();
const [file, formatsJson] = process.argv.slice(2);
process.on('uncaughtException', (e) => { console.log(JSON.stringify({ file, ok: false, crash: String(e?.stack ?? e).slice(0, 400), rejects: [{ code: 'intake-crash' }] })); process.exit(0); });
const formats = compileFormats(JSON.parse(formatsJson ?? '[]'));
const LIMIT = { archive: 64 << 20, pkg: 16 << 20, files: 20000, path: 1024, seg: 255 };
const rejects = []; const review = []; const execReasons = []; const sensitive = []; const svg = []; const buildScripts = []; const mcpServers = [];
const utf8 = new TextDecoder('utf-8', { fatal: true });
const rej = (code, detail) => rejects.push({ code, detail });

function parseTar(buf, where) {
  const entries = []; let off = 0; let longName; let paxPath;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, n) => { const s = h.subarray(a, a + n); const z = s.indexOf(0); return z < 0 ? s : s.subarray(0, z); };
    const size = parseInt(str(124, 12).toString('latin1').trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.subarray(0, data.indexOf(0) < 0 ? data.length : data.indexOf(0)); continue; }
    if (type === 'x') { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('latin1')); if (m) paxPath = Buffer.from(m[1], 'latin1'); continue; }
    if (type === 'g') continue;
    const prefix = str(345, 155); const name = str(0, 100);
    const raw = paxPath ?? longName ?? (prefix.length ? Buffer.concat([prefix, Buffer.from('/'), name]) : name);
    longName = paxPath = undefined;
    let path; try { path = utf8.decode(raw); } catch { rej('non-utf8-path', `${where}:${raw.toString('hex').slice(0, 60)}`); continue; }
    entries.push({ path, type, data, linkname: str(157, 100).toString('latin1') });
  }
  const seen = new Set();
  const ok = [];
  for (const e of entries) {
    const p = e.path;
    const segs = p.split('/');
    if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) { rej('absolute-path', `${where}:${p}`); continue; }
    if (segs.includes('..')) { rej('dotdot-segment', `${where}:${p}`); continue; }
    // oxlint-disable-next-line no-control-regex -- control characters in archive paths are exactly what is refused
    if (/[\x00-\x1f\x7f\\]/.test(p)) { rej('bad-path-char', `${where}:${JSON.stringify(p)}`); continue; }
    if (Buffer.byteLength(p) > LIMIT.path || segs.some((s) => Buffer.byteLength(s) > LIMIT.seg)) { rej('path-too-long', `${where}:${p.slice(0, 60)}…`); continue; }
    if (e.type === '2') { rej('symlink-entry', `${where}:${p} -> ${e.linkname}`); continue; }
    if (e.type === '1') { rej('hardlink-entry', `${where}:${p} -> ${e.linkname}`); continue; }
    if (e.type === '3' || e.type === '4') { rej('device-entry', `${where}:${p}`); continue; }
    if (e.type === '6') { rej('fifo-entry', `${where}:${p}`); continue; }
    if (e.type === '5') continue;
    if (e.type !== '0' && e.type !== '\0' && e.type !== '7') { rej('unknown-entry-type', `${where}:${p}:${e.type}`); continue; }
    const norm = segs.filter((s) => s !== '' && s !== '.').join('/');
    if (seen.has(norm)) { rej('duplicate-path', `${where}:${p}`); continue; }
    seen.add(norm);
    ok.push({ path: norm, data: e.data });
  }
  return ok;
}

// ---- SVG: strict allowlist; anything else rejects the icon (no repair attempted) ----
const SVG_EL = new Set(['svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'title', 'desc', 'defs', 'lineargradient', 'radialgradient', 'stop']);
const SVG_AT = new Set(['xmlns', 'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'clip-rule', 'transform', 'id', 'offset', 'stop-color', 'stop-opacity', 'gradientunits']);
function svgCheck(text) {
  const problems = [];
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(text)) problems.push('doctype-entity-cdata');
  const body = text.replace(/^\s*<\?xml[^?]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<\?/.test(body)) problems.push('processing-instruction');
  for (const m of body.matchAll(/<\/?\s*([A-Za-z][\w:.-]*)([^>]*)>/g)) {
    const el = m[1].toLowerCase();
    if (!SVG_EL.has(el)) { problems.push(`element:${el}`); continue; }
    for (const a of m[2].matchAll(/([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
      const name = a[1].toLowerCase(); const val = a[3] ?? a[4] ?? '';
      if (!SVG_AT.has(name)) problems.push(`attribute:${name}`);
      else if (/javascript:|data:|&|url\((?!#)/i.test(val) || (name === 'xmlns' && val !== 'http://www.w3.org/2000/svg')) problems.push(`value:${name}`);
    }
  }
  if (/[<>]/.test(body.replace(/<\/?\s*[A-Za-z][\w:.-]*[^>]*>/g, ''))) problems.push('stray-markup');
  return [...new Set(problems)];
}

const JS_EXT = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i;
const NATIVE_EXT = /\.(node|so|dylib|dll|exe|wasm|a|o)$|\.so\.\d/i;
const SAFE_EXT = /\.(md|markdown|txt|json|ya?ml|svg|png|jpe?g|gif|webp|ico|css|map|d\.ts|license|lock|toml|csv|html?|sh|ps1|bat|py)$|(^|\/)(LICENSE|LICENCE|README|CHANGELOG|NOTICE|AUTHORS)[^/]*$/i;
const MAGIC = (d) => d.length >= 4 && ((d[0] === 0x7f && d[1] === 0x45 && d[2] === 0x4c && d[3] === 0x46) || (d.readUInt32BE?.(0) & 0xfffffffe) === 0xfeedface || d.readUInt32BE?.(0) === 0xcffaedfe || (d[0] === 0x4d && d[1] === 0x5a) || (d[0] === 0 && d[1] === 0x61 && d[2] === 0x73 && d[3] === 0x6d));

const buf = readFileSync(file);
const hash = createHash('sha256').update(buf).digest('hex');
if (buf.length > LIMIT.archive) rej('archive-too-large', buf.length);
const outer = parseTar(buf, 'archive');
const byPath = new Map(outer.map((e) => [e.path, e.data]));
let manifest;
try { manifest = JSON.parse(byPath.get('archive.json')?.toString('utf8') ?? 'null'); } catch { manifest = null; }
if (!manifest || manifest.format !== 1 || !Array.isArray(manifest.packages)) rej('bad-manifest');
for (const p of outer) if (p.path !== 'archive.json' && !/^packages\/[^/]+\.tgz$/.test(p.path)) rej('unexpected-entry', p.path);
const packages = [];
let fileCount = 0;
for (const pk of manifest?.packages ?? []) {
  const data = byPath.get(`packages/${pk.file}`);
  if (!data) { rej('missing-package-file', pk.file); continue; }
  if (data.length > LIMIT.pkg) { rej('package-too-large', pk.file); continue; }
  const integ = 'sha512-' + createHash('sha512').update(data).digest('base64');
  if (integ !== pk.integrity) { rej('integrity-mismatch', `${pk.name}@${pk.version}`); continue; }
  let inner; try { inner = gunzipSync(data, { maxOutputLength: 64 << 20 }); } catch { rej('bad-gzip', pk.file); continue; }
  const files = parseTar(inner, `${pk.name}@${pk.version}`);
  fileCount += files.length;
  if (fileCount > LIMIT.files) rej('too-many-files', fileCount);
  const pj = (() => { try { return JSON.parse(files.find((f) => f.path === 'package/package.json')?.data.toString('utf8')); } catch { return undefined; } })();
  if (!pj || pj.name !== pk.name || pj.version !== pk.version) rej('package-json-mismatch', `${pk.name}@${pk.version}`);
  const isRoot = `${pk.name}@${pk.version}` === manifest.root;
  const sc = pj?.scripts ?? {};
  const hasGyp = files.some((f) => f.path === 'package/binding.gyp');
  if (sc.preinstall || sc.install || sc.postinstall || hasGyp) buildScripts.push({ name: pk.name, version: pk.version, integrity: pk.integrity, scripts: Object.fromEntries(Object.entries(sc).filter(([k]) => /^(pre|post)?install$/.test(k))), bindingGyp: hasGyp });
  if (pj?.bin) execReasons.push({ pkg: pk.name, reason: 'bin' });
  for (const f of files) {
    const rel = f.path.replace(/^package\//, '');
    if (JS_EXT.test(rel) && !/\.d\.[cm]?ts$/.test(rel)) execReasons.push({ pkg: pk.name, reason: 'js-file', path: rel });
    else if (NATIVE_EXT.test(rel) || MAGIC(f.data)) execReasons.push({ pkg: pk.name, reason: 'native-or-executable', path: rel });
    else if (!SAFE_EXT.test(rel)) { let text = true; try { utf8.decode(f.data); } catch { text = false; } if (!text) execReasons.push({ pkg: pk.name, reason: 'unknown-binary', path: rel }); }
    if (isRoot && rel.startsWith('skills/') && !/\.md$/i.test(rel)) execReasons.push({ pkg: pk.name, reason: 'skill-non-markdown', path: rel });
    // Sensitive data: every file, text view (binary files decoded as latin1 so embedded ASCII digits are still seen).
    let text; try { text = utf8.decode(f.data); } catch { text = f.data.toString('latin1'); }
    const hits = scanRequest(text, formats);
    if (hits.length) sensitive.push({ pkg: pk.name, path: rel, hits });
    if (/\.svg$/i.test(rel)) { const problems = svgCheck(text); svg.push({ pkg: pk.name, path: rel, ok: problems.length === 0, problems }); if (problems.length) rej('svg-unsafe', `${pk.name}:${rel}:${problems.join(',')}`); }
    if (/\b(child_process|node:vm|require\(['"]vm['"]\))\b/.test(text) && JS_EXT.test(rel)) review.push({ pkg: pk.name, path: rel, hint: 'subprocess-or-vm' });
    if (/@deepseek-ai\//.test(text) && JS_EXT.test(rel)) review.push({ pkg: pk.name, path: rel, hint: 'imports-deepseek-ai' });
  }
  if (isRoot) {
    const patchRel = pj?.dsh?.bundle?.patch;
    if (patchRel) {
      const pf = files.find((f) => f.path === 'package/' + patchRel.replace(/^\.\//, ''));
      if (!pf) { execReasons.push({ pkg: pk.name, reason: 'patch-missing' }); }
      else {
        const doc = parseDocument(pf.data.toString('utf8'), { customTags: [] });
        if (doc.errors.length) execReasons.push({ pkg: pk.name, reason: 'unparsable-patch', detail: doc.errors[0].message.slice(0, 120) });
        let jsTags = 0;
        visit(doc, { Node(_k, n) { if (n.tag && !/^tag:yaml\.org,2002:(str|int|float|bool|null|map|seq)$/.test(n.tag)) jsTags++; } });
        if (jsTags || doc.warnings.some((w) => /tag/i.test(w.message))) execReasons.push({ pkg: pk.name, reason: '!!js-or-unknown-tag', count: jsTags });
        const rows = []; visit(doc, { Map(_k, n) { const id = n.get('id'); const nm = n.get('name'); if (typeof id === 'string' && typeof nm === 'string') rows.push(n); } });
        for (const r of rows) if (r.get('name') === '@deepseek-ai/dsh-mcp-client') {
          const cfg = r.get('config', true);
          let tagged = 0; if (cfg) visit(cfg, { Node(_k, n) { if (n.tag && !/^tag:yaml\.org,2002:(str|int|float|bool|null|map|seq)$/.test(n.tag)) tagged++; } });
          const c = cfg && isMap(cfg) ? Object.fromEntries(cfg.items.filter((it) => isScalar(it.value) && !it.value.tag).map((it) => [String(it.key.value ?? it.key), it.value.value])) : {};
          mcpServers.push({ row: r.get('id'), serverName: c.serverName, transport: c.transport, url: c.url, command: c.command, pureData: tagged === 0, taggedNodes: tagged });
          if (c.transport === 'stdio' || c.transport === undefined) execReasons.push({ pkg: pk.name, reason: 'stdio-mcp-row', row: r.get('id') });
        }
      }
    }
  }
  if (review.length > 200) review.length = 200;
  packages.push({ name: pk.name, version: pk.version, integrity: pk.integrity, files: files.length, bytes: data.length, root: isRoot });
}
// Sensitive findings are returned, not decided here: the market decides (root package never exemptable).
const rootReasons = execReasons.filter((r) => `${r.pkg}@${packages.find((p) => p.name === r.pkg)?.version}` === manifest?.root);
console.log(JSON.stringify({
  file, hash, bytes: buf.length, ok: rejects.length === 0, rejects: rejects.slice(0, 50), root: manifest?.root, packages, buildScripts, mcpServers, sensitive: sensitive.slice(0, 50), svg,
  executable: { value: execReasons.length > 0, rootOnly: rootReasons.length > 0, reasons: [...new Set(execReasons.map((r) => `${r.pkg}:${r.reason}`))].slice(0, 40), rootReasons: rootReasons.slice(0, 20) },
  review: review.slice(0, 30), fileCount, ms: +(performance.now() - t0).toFixed(1),
}));
