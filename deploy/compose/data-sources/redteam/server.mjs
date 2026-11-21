// 规格 044 AC17 的 isolation profile 辅助容器（只有合成内容）：
// - MODE=dns：数据源网络上的最小 DNS（只答 A / AAAA）。覆盖记录读自 /tmp/records.json（测试经 docker exec 改写，
//   形如 {"name.example.internal":{"a":["172.30.10.20"]}}），其余查询原样转给容器内的 Docker 内置 DNS（127.0.0.11）。
// - MODE=decoy：允许清单外的诱饵 / 另一租户的数据源，在 PORTS 上接受连接并答 "DECOY"（连接成功即是越界）。
import { readFileSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';

const overrides = () => {
  try {
    return JSON.parse(readFileSync('/tmp/records.json', 'utf8'));
  } catch {
    return {};
  }
};
const qname = (buf) => {
  const labels = [];
  let i = 12;
  while (i < buf.length && buf[i] !== 0) {
    const n = buf[i];
    labels.push(buf.subarray(i + 1, i + 1 + n).toString('latin1'));
    i += n + 1;
  }
  return { name: labels.join('.').toLowerCase(), end: i + 1 };
};

const host = process.env.LISTEN_HOST ?? '0.0.0.0';
if (process.env.MODE === 'decoy') {
  for (const port of (process.env.PORTS ?? '5432').split(',').map(Number)) createServer((s) => s.end('DECOY\n')).listen(port, host);
} else {
  const answer = (q, ips, type) => {
    const { end } = qname(q);
    const question = q.subarray(12, end + 4);
    const rr = ips.map((ip) => {
      const data = type === 1 ? Buffer.from(ip.split('.').map(Number)) : Buffer.from(ip.split(':').flatMap((h) => [Number.parseInt(h || '0', 16) >> 8, Number.parseInt(h || '0', 16) & 255]));
      const head = Buffer.alloc(12);
      head.writeUInt16BE(0xc00c, 0);
      head.writeUInt16BE(type, 2);
      head.writeUInt16BE(1, 4);
      head.writeUInt32BE(1, 6); // TTL 1 s: every lookup asks again (rebinding)
      head.writeUInt16BE(data.length, 10);
      return Buffer.concat([head, data]);
    });
    const h = Buffer.alloc(12);
    q.copy(h, 0, 0, 2);
    h.writeUInt16BE(0x8180, 2);
    h.writeUInt16BE(1, 4);
    h.writeUInt16BE(rr.length, 6);
    return Buffer.concat([h, question, ...rr]);
  };
  const sock = createSocket('udp4');
  sock.on('message', (q, from) => {
    try {
      const { name, end } = qname(q);
      const type = q.readUInt16BE(end);
      const o = overrides()[name];
      if (o !== undefined && (type === 1 || type === 28)) return void sock.send(answer(q, (type === 1 ? o.a : o.aaaa) ?? [], type), from.port, from.address);
      const up = createSocket('udp4');
      const t = setTimeout(() => up.close(), 3000);
      up.on('message', (r) => {
        clearTimeout(t);
        sock.send(r, from.port, from.address);
        up.close();
      });
      up.send(q, 53, '127.0.0.11');
    } catch {
      // malformed query: no answer
    }
  });
  sock.bind(53, host);
}
