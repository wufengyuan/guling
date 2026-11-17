// PX-E11 (NOT product): fetch package-source paths through the sandbox's forwarder (relay `pkg`) and print statuses.
// argv[2] = JSON [{ tag, path, headers? }]. Prints JSON lines.
const reqs = JSON.parse(process.argv[2]);
const out = [];
for (const r of reqs) {
  try { const res = await fetch('http://127.0.0.1:18082' + r.path, { headers: r.headers ?? {} }); const t = await res.text(); let versions; try { versions = Object.keys(JSON.parse(t).versions ?? {}); } catch {} out.push({ tag: r.tag, status: res.status, versions, bytes: t.length }); }
  catch (e) { out.push({ tag: r.tag, error: String(e.cause?.code ?? e.message) }); }
}
console.log(JSON.stringify(out));
