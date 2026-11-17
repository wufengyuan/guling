// Synthetic build step: records that it ran and whether it could reach any network (it must not).
const fs = require('node:fs'); const net = require('node:net'); const path = require('node:path');
const tries = [['1.1.1.1', 443], ['127.0.0.1', 18082], ['10.213.1.10', 5432]];
let left = tries.length; const res = {};
const done = () => { if (--left === 0) { fs.writeFileSync(path.join(__dirname, 'BUILT.json'), JSON.stringify({ at: Date.now(), net: res })); try { fs.writeFileSync(path.join(process.env.HOME || '/tmp', 'NATIVE-DEP-BUILT'), '1'); } catch {} } };
for (const [h, p] of tries) { const s = net.connect(p, h); const t = setTimeout(() => { res[`${h}:${p}`] = 'timeout'; s.destroy(); done(); }, 3000); s.on('connect', () => { clearTimeout(t); res[`${h}:${p}`] = 'CONNECTED'; s.destroy(); done(); }); s.on('error', (e) => { clearTimeout(t); res[`${h}:${p}`] = e.code; done(); }); }
