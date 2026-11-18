// Synthetic build script (spec 041 AC13 image check): records that it ran and whether any network was reachable.
const net = require('node:net');
const probe = (host, port) => new Promise((r) => {
  const s = net.connect({ host, port });
  const done = (v) => { s.destroy(); r(v); };
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
  setTimeout(() => done(false), 2000);
});
Promise.all([probe('1.1.1.1', 443), probe('127.0.0.1', 18082), probe('127.0.0.1', 18080)]).then((v) => require('node:fs').writeFileSync(require('node:os').homedir() + '/FIXTURE-BUILD-CLOSURE-RAN', JSON.stringify({ net: v })));
