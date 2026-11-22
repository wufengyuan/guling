// Spec 023 AC18 (T016): the workspace sentinel scan never follows symbolic links. Scratch files under .tmp/ only;
// synthetic sentinels.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scanTarStream, scanWorkspace } from './leak-scan.ts';

const scratch = resolve(import.meta.dirname, '../../../.tmp/p023');
let dir: string;
beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
  dir = await mkdtemp(join(scratch, 'scan-'));
});
afterAll(async () => rm(dir, { recursive: true, force: true }));

describe('NFR-PRIV-001 宿主侧工作区扫描（规格 023 AC18）', () => {
  it('NFR-PRIV-001 工作区哨兵扫描不跟随符号链接', async () => {
    const sentinel = `SYN${Date.now()}`;
    const root = join(dir, 'ws');
    const outside = join(dir, 'outside');
    await mkdir(join(root, 'sub'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), `外部文件 ${sentinel}`);
    await writeFile(join(root, 'sub', 'plain.txt'), '无哨兵');
    await symlink(join(outside, 'secret.txt'), join(root, 'to-file'));
    await symlink(outside, join(root, 'to-dir'));
    try {
      execFileSync('mkfifo', [join(root, 'pipe')]);
    } catch {
      // mkfifo unavailable: the special-file branch is then not exercised here.
    }
    const clean = await scanWorkspace(root, [sentinel]);
    expect(clean.hits).toEqual([]); // the target holding the sentinel is never opened
    expect(clean.links).toBe(2);
    expect(clean.files).toBe(1);
    // A hit inside the workspace is found; a link whose target string holds the sentinel is reported as such.
    await writeFile(join(root, 'sub', 'leak.txt'), `泄漏 ${sentinel}`);
    await symlink(`/nowhere/${sentinel}`, join(root, 'named'));
    const found = await scanWorkspace(root, [sentinel]);
    expect(found.hits.toSorted()).toEqual(['link:named', join('sub', 'leak.txt')].toSorted());
  });
});

describe('NFR-PRIV-001 归档流扫描（规格 023 安全审查 L6）', () => {
  it('NFR-PRIV-001 工作区归档流扫描不落盘、不跟随链接、特殊文件计数', async () => {
    const sentinel = `SYN${Date.now()}T`;
    const root = join(dir, 'tarws');
    const outside = join(dir, 'tar-outside');
    await mkdir(join(root, 'sub'), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), `外部 ${sentinel}`);
    await writeFile(join(root, 'sub', 'plain.txt'), '无哨兵');
    await symlink(join(outside, 'secret.txt'), join(root, 'to-file'));
    let fifo = false;
    try {
      execFileSync('mkfifo', [join(root, 'pipe')]);
      fifo = true;
    } catch {
      // no mkfifo on this host
    }
    // tar does not follow links by default; the stream stays in memory.
    const tar = execFileSync('tar', ['-C', root, '-cf', '-', '.'], { maxBuffer: 64 * 1024 * 1024 });
    const clean = scanTarStream(tar, [sentinel]);
    expect(clean.hits).toEqual([]);
    expect(clean.links).toBe(1);
    expect(clean.files).toBe(1);
    if (fifo) expect(clean.special).toBe(1);
    await writeFile(join(root, 'sub', 'leak.txt'), `泄漏 ${sentinel}`);
    await symlink(`/nowhere/${sentinel}`, join(root, 'named'));
    const found = scanTarStream(execFileSync('tar', ['-C', root, '-cf', '-', '.'], { maxBuffer: 64 * 1024 * 1024 }), [sentinel]);
    expect(found.hits.map((h) => h.replace(/^(link:)?\.\//, '$1')).toSorted()).toEqual(['link:named', 'sub/leak.txt'].toSorted());
  });
});
