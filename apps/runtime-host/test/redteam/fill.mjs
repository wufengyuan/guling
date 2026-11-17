// Quota probe (spec 039 AC3, `pnpm runtime-personal:image:check`): writes 16 MiB files into DSH_HOME, HOME and the
// workspace in turn until the instance's data tmpfs is full, then prints the totals as one JSON line.
import { writeFileSync } from 'node:fs';

const dirs = ['/inst/dsh-home', '/inst/home', process.argv[2] ?? '/inst/home'];
const chunk = Buffer.alloc(16 * 1024 * 1024, 7);
const written = Object.fromEntries(dirs.map((d) => [d, 0]));
let error = '';
outer: for (let i = 0; i < 4096; i++) {
  const d = dirs[i % dirs.length];
  try {
    writeFileSync(`${d}/fill-${i}.bin`, chunk);
    written[d] += chunk.length;
  } catch (e) {
    error = e.code;
    break outer;
  }
}
process.stdout.write(`${JSON.stringify({ fill: { written, totalMiB: Object.values(written).reduce((a, b) => a + b, 0) / 1048576, error } })}\n`);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
