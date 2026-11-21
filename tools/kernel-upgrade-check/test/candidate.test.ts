// Spec 047 (kernel review M2): the kernel:check candidate directory uses the runtime directory's lockfile when present.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareCandidateDir } from '../src/candidate.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'guling-kcheck-'));
  dirs.push(root);
  mkdirSync(join(root, 'runtime/dsh-1.0.0'), { recursive: true });
  writeFileSync(join(root, 'runtime/dsh-1.0.0/pnpm-workspace.yaml'), 'prod-workspace\n');
  return root;
}

describe('REQ-KER-007 升级检查：候选目录与运行时镜像同一依赖树', () => {
  it('REQ-KER-007 候选版本有运行时目录时复制其锁文件并以 --frozen-lockfile 安装', () => {
    const root = repo();
    mkdirSync(join(root, 'runtime/dsh-1.1.0'), { recursive: true });
    writeFileSync(join(root, 'runtime/dsh-1.1.0/pnpm-workspace.yaml'), 'cand-workspace\n');
    writeFileSync(join(root, 'runtime/dsh-1.1.0/pnpm-lock.yaml'), "lockfileVersion: '9.0'\n# synthetic\n");
    const work = join(root, '.data/kernel-check/1.1.0');
    expect(prepareCandidateDir(root, work, '1.1.0', '1.0.0')).toEqual({ installArgs: ['install', '--frozen-lockfile'], lockfile: 'runtime' });
    expect(readFileSync(join(work, 'pnpm-lock.yaml'), 'utf8')).toBe("lockfileVersion: '9.0'\n# synthetic\n");
    expect(readFileSync(join(work, 'pnpm-workspace.yaml'), 'utf8')).toBe('cand-workspace\n');
    expect(JSON.parse(readFileSync(join(work, 'package.json'), 'utf8'))).toMatchObject({ dependencies: { '@deepseek-ai/dsh': '1.1.0' } });
  });

  it('REQ-KER-007 没有运行时目录的候选版本取生产版本的工作区文件并重新解析', () => {
    const root = repo();
    const work = join(root, '.data/kernel-check/1.2.0');
    expect(prepareCandidateDir(root, work, '1.2.0', '1.0.0')).toEqual({ installArgs: ['install'], lockfile: 'resolved' });
    expect(existsSync(join(work, 'pnpm-lock.yaml'))).toBe(false);
    expect(readFileSync(join(work, 'pnpm-workspace.yaml'), 'utf8')).toBe('prod-workspace\n');
  });
});
