// Independent review I1: the probe sandbox's write checks cover /dev and the read-only compile cache too.
import { describe, expect, it } from 'vitest';
import { EXPECTED_SANDBOX_CGROUP } from '../src/oci.ts';
import { probeProblems } from '@guling/gvisor';

const DIRS = ['/', '/tmp', '/dev/shm', '/dev', '/plugin', '/opt/app', '/opt/app/compile-cache'];
const ROOT = ['dev', 'opt', 'plugin', 'proc', 'tmp'];
const clean = { uid: 65534, gid: 65534, interfaces: ['lo'], root: ROOT, writes: Object.fromEntries(DIRS.map((d) => [d, 'EROFS'])), present: [] };

describe('runsc self-check probe (spec 038 design 3)', () => {
  it('NFR-SEC-001 探针沙箱中 /dev 与编译缓存可写或未检查即自检失败', () => {
    expect(probeProblems(clean, ROOT, { ...EXPECTED_SANDBOX_CGROUP }, EXPECTED_SANDBOX_CGROUP)).toEqual([]);
    for (const dir of ['/dev', '/opt/app/compile-cache']) {
      expect(probeProblems({ ...clean, writes: { ...clean.writes, [dir]: 'writable' } }, ROOT, { ...EXPECTED_SANDBOX_CGROUP }, EXPECTED_SANDBOX_CGROUP)).toEqual([`${dir} is writable in the sandbox`]);
      const { [dir]: _omitted, ...rest } = clean.writes;
      expect(probeProblems({ ...clean, writes: rest }, ROOT, { ...EXPECTED_SANDBOX_CGROUP }, EXPECTED_SANDBOX_CGROUP)).toEqual([`${dir} is writable in the sandbox`]);
    }
  });
});
