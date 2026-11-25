// Spec 040 AC9: mechanical checks of the host-side filesystem boundary. Only the launcher (and its fsops child) touch
// instance data; the personal host process never imports a filesystem module; fsops never calls a read interface.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '../src');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
const rel = (p: string) => p.slice(SRC.length + 1);

describe('REQ-KER-011 宿主侧文件系统边界（规格 040 AC9）', () => {
  it('REQ-KER-011 runtime-host 中只有 fsops 与启动器导入文件系统模块', () => {
    const importing = files(SRC).filter((f) => /from 'node:fs(\/promises)?'/.test(readFileSync(f, 'utf8'))).map(rel).toSorted();
    // classic host (non-personal hosts) and procfs predate spec 040; the relay only chmods / unlinks its own sockets;
    // executor-work (spec 024, executor host only) creates, lstat's and removes executor directories, never reads them.
    expect(importing).toEqual(['classic-main.ts', 'executor-work.ts', 'host.ts', 'launcher/fsops.ts', 'launcher/launcher.ts', 'launcher/main.ts', 'launcher/paths.ts', 'procfs.ts', 'relay/app-tunnel.ts', 'relay/relay.ts'].filter((f) => importing.includes(f)));
    expect(importing.filter((f) => f.startsWith('personal/'))).toEqual([]);
    const relay = readFileSync(join(SRC, 'relay/relay.ts'), 'utf8');
    expect(/import \{([^}]*)\} from 'node:fs'/.exec(relay)![1]!.split(',').map((s) => s.trim()).toSorted()).toEqual(['chmodSync', 'lstatSync', 'unlinkSync']);
    // Spec 051: the app tunnel, like the relay, only chmods / unlinks its own socket.
    const tunnel = readFileSync(join(SRC, 'relay/app-tunnel.ts'), 'utf8');
    expect(/import \{([^}]*)\} from 'node:fs'/.exec(tunnel)![1]!.split(',').map((s) => s.trim()).toSorted()).toEqual(['chmodSync', 'lstatSync', 'unlinkSync']);
  });

  it('REQ-KER-003 执行者工作目录模块不读取任何文件内容（规格 024 AC31）', () => {
    const work = readFileSync(join(SRC, 'executor-work.ts'), 'utf8');
    for (const api of ['readFile', 'createReadStream', 'openSync', 'readSync', 'readlink', 'realpath', 'copyFile']) expect(work.includes(api), api).toBe(false);
    expect(/[^l]statSync\(/.test(work)).toBe(false);
  });

  it('REQ-KER-011 fsops 不调用读取内容的接口', () => {
    const fsops = readFileSync(join(SRC, 'launcher/fsops.ts'), 'utf8');
    for (const api of ['readFile', 'createReadStream', 'openSync', 'readSync', 'readlink', 'realpath', 'copyFile', 'promises', 'open(']) expect(fsops.includes(api), api).toBe(false);
    // the launcher itself only writes launcher-owned files and lstat's instance data (it never reads its contents)
    const launcher = readFileSync(join(SRC, 'launcher/launcher.ts'), 'utf8');
    for (const api of ['readFileSync', 'createReadStream', 'openSync', 'readSync', 'readlinkSync', 'realpathSync']) expect(launcher.includes(api), api).toBe(false);
  });
});
