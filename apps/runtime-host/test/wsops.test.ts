// Spec 040 AC8 / AC9 / AC12: the workspace sandbox script's rules, run directly on a temporary tree (synthetic files).
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { allowlistGitConfig, exportTar, indexPlugins, indexSkills, parseWorkspaceShape, quarantine, readSkillBody, reset, seed, MAX_DEPTH } from '../sandbox/wsops.ts';

/** The workspace shape the DSH image passes in `WSOPS_SHAPE` (the dialect's, see packages/kernel-dsh runtime-images test). */
const SHAPE = parseWorkspaceShape(JSON.stringify({ quarantineNames: ['.agents', '.dsh', 'AGENTS.md', '.guling-root', '.npmrc', '.pnpmfile.cjs', '.yarnrc.yml', '.envrc'], projectSkillDirs: [{ path: ['.agents', 'skills'] }, { path: ['.dsh', 'skills'], flatMarkdown: true }, { path: ['.dsh', 'skills'] }], dshHomeSkills: 'skills', agentsHomeSkills: 'skills' }));

const TMP = resolve(import.meta.dirname, '../../../.tmp');
mkdirSync(TMP, { recursive: true });
const base = mkdtempSync(join(TMP, 'wsops-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
function tree(files: Record<string, string>): { ws: string; presets: string; outside: string } {
  const root = join(base, String(n++));
  const ws = join(root, 'ws');
  const presets = join(root, 'presets');
  const outside = join(root, 'outside');
  for (const d of [ws, presets, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(outside, 'SECRET.md'), '---\nname: other-instance-secret\ndescription: must never be read\n---\n');
  for (const [f, c] of Object.entries(files)) {
    const p = join(root, f);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, c);
  }
  return { ws, presets, outside };
}
const skill = (name: string) => `---\nname: ${name}\ndescription: synthetic ${name}\n---\nbody\n`;

describe('NFR-SEC-008 工作区隔离（规格 040 AC8）', () => {
  it('NFR-SEC-008 各层级的项目配置、.git 钩子、可执行配置与 worktree 配置被移入隔离目录', () => {
    const t = tree({
      'ws/AGENTS.md': 'x', 'ws/.guling-root': '', 'ws/.npmrc': 'x', 'ws/.envrc': 'x', 'ws/a/.agents/skills/s/SKILL.md': skill('s'), 'ws/a/b/c/.dsh/skills/x.md': 'x', 'ws/a/b/c/AGENTS.md': 'x',
      'ws/repo/.git/config': '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\thooksPath = /ws/evil\n\tfsmonitor = /ws/evil\n[alias]\n\tst = !/ws/x\n[user]\n\tname = synthetic\n[includeIf "gitdir:/"]\n\tpath = /ws/evil\n',
      'ws/repo/.git/hooks/post-commit': '#!/bin/sh\n', 'ws/repo/.git/config.worktree': '[core]\n\tfsmonitor = x\n', 'ws/repo/.git/worktrees/x/config.worktree': 'x', 'ws/repo/.git/objects/keep': 'x', 'ws/repo/.git/commondir': '/inst/dsh-home\n', 'ws/repo/.git/modules/sub/config': '[core]\n\tfsmonitor = x\n', 'ws/repo/.git/info/attributes': '* filter=x\n', 'ws/repo/.git/objects/info/alternates': '/inst/dsh-home\n', 'ws/repo/.git/HEAD': 'ref: refs/heads/main\n', 'ws/repo/.git/packed-refs': '\n',
      'ws/filegit/.git': 'gitdir: /ws/evil', 'ws/.guling-quarantine-old/AGENTS.md': 'old disguised', 'presets/0123456789abcdef0123456789abcdef/AGENTS.md': 'x',
    });
    const r = quarantine([t.ws, t.presets], t.ws, SHAPE, new Date('2026-11-18T00:00:00Z'));
    expect(r.dir).toMatch(/^\.guling-quarantine-20261118T000000-[0-9a-f]{4}$/);
    expect(r.gitConfigs).toBe(1);
    expect(r.removedKeys).toBeGreaterThanOrEqual(5);
    for (const gone of ['AGENTS.md', '.guling-root', '.npmrc', '.envrc', 'a/.agents', 'a/b/c/.dsh', 'a/b/c/AGENTS.md', 'repo/.git/hooks', 'repo/.git/config.worktree', 'repo/.git/worktrees', 'repo/.git/commondir', 'repo/.git/modules', 'repo/.git/info', 'repo/.git/objects/info/alternates', 'filegit/.git', '.guling-quarantine-old/AGENTS.md']) expect(existsSync(join(t.ws, gone)), gone).toBe(false);
    expect(existsSync(join(t.presets, '0123456789abcdef0123456789abcdef/AGENTS.md'))).toBe(false);
    // Security review M3: only the object store, refs, HEAD, the index, packed-refs and the rewritten config stay.
    for (const kept of ['repo/.git/objects/keep', 'repo/.git/HEAD', 'repo/.git/packed-refs']) expect(existsSync(join(t.ws, kept)), kept).toBe(true);
    expect(existsSync(join(t.ws, r.dir!, 'repo/.git/commondir'))).toBe(true);
    const cfg = readFileSync(join(t.ws, 'repo/.git/config'), 'utf8');
    expect(cfg).toContain('repositoryformatversion = 0');
    expect(cfg).toContain('name = synthetic');
    expect(cfg).not.toMatch(/hooksPath|fsmonitor|alias|includeIf|evil/);
    // backup and moved files are recoverable inside the quarantine directory
    expect(readFileSync(join(t.ws, r.dir!, 'repo/.git/config'), 'utf8')).toContain('hooksPath');
    expect(existsSync(join(t.ws, r.dir!, 'a/b/c/AGENTS.md'))).toBe(true);
    expect(existsSync(join(t.ws, r.dir!, '_presets/0123456789abcdef0123456789abcdef/AGENTS.md'))).toBe(true);
  });

  it('NFR-SEC-008 工作区隔离不跟随链接、迭代遍历', () => {
    const t = tree({ 'ws/keep.txt': 'x' });
    writeFileSync(join(t.outside, 'AGENTS.md'), 'outside');
    symlinkSync(t.outside, join(t.ws, 'link-out'));
    symlinkSync(join(t.outside, 'AGENTS.md'), join(t.ws, 'deep-link'));
    // a link named like a project file is moved as a link (never followed)
    symlinkSync(join(t.outside, 'AGENTS.md'), join(t.ws, '.agents'));
    let deep = t.ws;
    for (let i = 0; i < MAX_DEPTH + 5; i++) deep = join(deep, 'd');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'AGENTS.md'), 'too deep');
    const r = quarantine([t.ws, t.presets], t.ws, SHAPE);
    expect(readFileSync(join(t.outside, 'AGENTS.md'), 'utf8')).toBe('outside');
    expect(lstatSync(join(t.ws, r.dir!, '.agents')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(t.ws, 'link-out'))).toBe(true);
    // the too-deep top-level directory moved whole
    expect(r.fallbackDirs).toBe(1);
    expect(existsSync(join(t.ws, 'd'))).toBe(false);
    expect(existsSync(join(t.ws, r.dir!, 'd'))).toBe(true);
  });

  it('NFR-SEC-008 无法处理的条目使所在顶层目录整体隔离', () => {
    const t = tree({ 'ws/top/x/AGENTS.md': 'x', 'ws/other/ok.txt': 'x' });
    mkdirSync(join(t.ws, 'top', 'bad\nname'), { recursive: true });
    const r = quarantine([t.ws], t.ws, SHAPE);
    expect(r.fallbackDirs).toBe(1);
    expect(existsSync(join(t.ws, 'top'))).toBe(false);
    expect(existsSync(join(t.ws, 'other/ok.txt'))).toBe(true);
  });

  it('NFR-SEC-008 .git/config 允许清单', () => {
    const r = allowlistGitConfig('[core]\n\tbare = false\n\tsshCommand = evil\n\tsymlinks = true\n[remote "o"]\n\turl = x\n[user]\n\temail = a@b.example\n');
    expect(r.text).toBe('[core]\n\tbare = false\n\tsymlinks = true\n[user]\n\temail = a@b.example\n');
    expect(r.removed).toBe(3);
  });
});

describe('REQ-PLG-007 / NFR-SEC-008 skill 索引（规格 040 AC12）', () => {
  it('REQ-PLG-007 skill 清单含工作区与个人 skill 且不跟随链接', () => {
    const t = tree({ 'ws/proj/.git/HEAD': 'x', 'ws/proj/.agents/skills/ws-skill/SKILL.md': skill('ws-skill'), 'ws/proj/.dsh/skills/flat.md': skill('flat-skill'), 'ws/proj/sub/x.txt': '', 'dsh/skills/mine/SKILL.md': skill('mine'), 'agents/skills/ag/SKILL.md': skill('ag'), 'agents/AGENTS.md': 'not a skill' });
    const root = join(t.ws, '..');
    symlinkSync(join(t.outside), join(t.ws, 'proj/.agents/skills/linked'));
    linkSync(join(t.outside, 'SECRET.md'), join(t.ws, 'proj/.agents/skills/hard.md'));
    const r = indexSkills('/data/ws/T/S/M/clinical/proj/sub', { ws: t.ws, presets: t.presets, dshHome: join(root, 'dsh'), agentsHome: join(root, 'agents') }, SHAPE);
    expect(r.skills.map((s) => `${s.source}:${s.name}`).toSorted()).toEqual(['personal:ag', 'personal:mine', 'workspace:flat-skill', 'workspace:ws-skill']);
    expect(JSON.stringify(r)).not.toContain('other-instance-secret');
    expect(r.skipped).toBeGreaterThanOrEqual(1);
  });

  it('NFR-SEC-008 索引期间 skills 被换成符号链接时不读到实例以外的内容', () => {
    const t = tree({ 'dsh/x': '' });
    const root = join(t.ws, '..');
    // `skills` itself is a link to another instance's directory: skipped, never entered
    mkdirSync(join(t.outside, 'evil'), { recursive: true });
    writeFileSync(join(t.outside, 'evil', 'SKILL.md'), skill('other-instance-secret'));
    symlinkSync(t.outside, join(root, 'dsh', 'skills'));
    const r = indexSkills('/data/ws/T/S/M/clinical', { ws: t.ws, presets: t.presets, dshHome: join(root, 'dsh'), agentsHome: join(root, 'none') }, SHAPE);
    expect(r.skills).toEqual([]);
  });

  it('REQ-PLG-007 preset 工作目录的项目根止于 /presets/<h>', () => {
    const h = '0123456789abcdef0123456789abcdef';
    const t = tree({ 'presets/.git/HEAD': 'x', 'presets/.agents/skills/above/SKILL.md': skill('above'), [`presets/${h}/.agents/skills/p/SKILL.md`]: skill('p') });
    const root = join(t.ws, '..');
    expect(indexSkills(`/presets/${h}`, { ws: t.ws, presets: t.presets, dshHome: join(root, 'x'), agentsHome: join(root, 'y') }, SHAPE).skills).toEqual([]);
    mkdirSync(join(t.presets, h, '.git'));
    expect(indexSkills(`/presets/${h}`, { ws: t.ws, presets: t.presets, dshHome: join(root, 'x'), agentsHome: join(root, 'y') }, SHAPE).skills.map((s) => s.name)).toEqual(['p']);
  });
});

describe('规格 042 read-skill', () => {
  it('REQ-PLG-007 工作区 skill 正文只读且不跟随链接', () => {
    const t = tree({
      'ws/proj/.git/HEAD': 'x',
      'ws/proj/.agents/skills/dir-name/SKILL.md': `${skill('ws-skill')}正文内容\n`,
      'ws/proj/.dsh/skills/flat.md': skill('flat-skill'),
      'ws/proj/.agents/skills/big/SKILL.md': `${skill('big-skill')}${'x'.repeat(70_000)}`,
      'ws/proj/sub/x.txt': '',
    });
    const roots = { ws: t.ws, presets: t.presets };
    const cwd = '/data/ws/T/S/M/clinical/proj/sub';
    // Matched by the front-matter name, not the directory name.
    expect(readSkillBody(cwd, 'ws-skill', roots, SHAPE)).toMatchObject({ found: true, truncated: false, content: expect.stringContaining('正文内容') });
    expect(readSkillBody(cwd, 'dir-name', roots, SHAPE)).toEqual({ found: false });
    expect(readSkillBody(cwd, 'flat-skill', roots, SHAPE)).toMatchObject({ found: true });
    const big = readSkillBody(cwd, 'big-skill', roots, SHAPE) as { content: string; truncated: boolean };
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.content)).toBeLessThanOrEqual(64 * 1024);
    // A linked skill directory, a hard-linked SKILL.md and a special file are never read.
    mkdirSync(join(t.outside, 'evil'), { recursive: true });
    writeFileSync(join(t.outside, 'evil', 'SKILL.md'), skill('other-instance-secret'));
    symlinkSync(join(t.outside, 'evil'), join(t.ws, 'proj/.agents/skills/linked'));
    mkdirSync(join(t.ws, 'proj/.agents/skills/hard'));
    linkSync(join(t.outside, 'SECRET.md'), join(t.ws, 'proj/.agents/skills/hard/SKILL.md'));
    mkdirSync(join(t.ws, 'proj/.agents/skills/fifo'));
    execFileSync('mkfifo', [join(t.ws, 'proj/.agents/skills/fifo/SKILL.md')]);
    expect(readSkillBody(cwd, 'other-instance-secret', roots, SHAPE)).toEqual({ found: false });
    // Outside the project root (no .git above the cwd) nothing is found; malformed names and cwds are refused.
    expect(readSkillBody('/data/ws/T/S/M/clinical', 'ws-skill', roots, SHAPE)).toEqual({ found: false });
    expect(() => readSkillBody(cwd, '../x', roots, SHAPE)).toThrow();
    expect(() => readSkillBody('/data/ws/T/S/M/clinical/../..', 'ws-skill', roots, SHAPE)).toThrow();
    expect(() => readSkillBody('/etc', 'ws-skill', roots, SHAPE)).toThrow();
  });
});

describe('REQ-SES-010 导出与重置（规格 040 AC8）', () => {
  it('NFR-SEC-008 导出拒绝链接与特殊文件，重置不跟随链接', () => {
    const t = tree({ 'ws/a.txt': 'hello', 'ws/d/b.txt': 'world' });
    symlinkSync(join(t.outside, 'SECRET.md'), join(t.ws, 'link'));
    linkSync(join(t.ws, 'a.txt'), join(t.ws, 'hard.txt'));
    execFileSync('mkfifo', [join(t.ws, 'fifo')]);
    const chunks: Buffer[] = [];
    const r = exportTar([{ root: t.ws, prefix: 'ws' }], (b) => void chunks.push(b));
    const tarBytes = Buffer.concat(chunks);
    expect(tarBytes.toString('latin1')).not.toContain('other-instance-secret');
    expect(r).toMatchObject({ files: 1, refused: 4 }); // b.txt counted below; a.txt has nlink 2 now
    const out = join(base, `untar-${n++}`);
    mkdirSync(out);
    execFileSync('tar', ['-xf', '-', '-C', out], { input: tarBytes });
    expect(readFileSync(join(out, 'ws/d/b.txt'), 'utf8')).toBe('world');
    const res = reset([t.ws]);
    expect(res.removed).toBeGreaterThan(0);
    expect(readdirSync(t.ws)).toEqual([]);
    expect(readFileSync(join(t.outside, 'SECRET.md'), 'utf8')).toContain('other-instance-secret');
  });

  it('REQ-KER-011 工作区脚本只按镜像给出的形状工作，缺失或不合法即失败', () => {
    expect(() => parseWorkspaceShape(undefined)).toThrow();
    expect(() => parseWorkspaceShape(JSON.stringify({ quarantineNames: ['../x'], projectSkillDirs: [], dshHomeSkills: 'skills', agentsHomeSkills: 'skills' }))).toThrow();
    expect(() => parseWorkspaceShape(JSON.stringify({ quarantineNames: [], projectSkillDirs: [{ path: [] }], dshHomeSkills: 'skills', agentsHomeSkills: 'skills' }))).toThrow();
  });
});

describe('规格 043 AC13 index-plugins', () => {
  it('REQ-PLG-005 列出含标记键的插件目录；链接数 > 1 的 package.json、链接与 node_modules 被跳过', () => {
    const ws = mkdtempSync(join(resolve(import.meta.dirname, '../../../.tmp'), 'wsops-plugins-'));
    try {
      const pj = (dir: string, o: Record<string, unknown>) => {
        mkdirSync(join(ws, dir), { recursive: true });
        writeFileSync(join(ws, dir, 'package.json'), JSON.stringify(o));
      };
      pj('plugins/echo', { name: '@guling-e2e/authored-echo', version: '1.0.0', dsh: { bundle: { patch: './p.yml' } } });
      pj('plugins/lib', { name: 'not-a-plugin', version: '1.0.0' });
      pj('plugins/echo/node_modules/x', { name: 'x', version: '1.0.0', dsh: { bundle: {} } });
      pj('deep/a/b/c/d/e', { name: 'too-deep', version: '1.0.0', dsh: { bundle: {} } });
      pj('hard', { name: 'hard', version: '1.0.0', dsh: { bundle: {} } });
      linkSync(join(ws, 'hard', 'package.json'), join(ws, 'hard-link.json'));
      symlinkSync(join(ws, 'plugins', 'echo'), join(ws, 'linked'));
      const r = indexPlugins(ws, ['dsh', 'bundle']);
      expect(r.plugins).toEqual([{ path: 'plugins/echo', name: '@guling-e2e/authored-echo', version: '1.0.0' }]);
      expect(r.skipped).toBeGreaterThanOrEqual(2);
      expect(r.partial).toBe(true);
      expect(indexPlugins(ws, ['other']).plugins).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

const payload = (dir: string, files: unknown) => {
  const p = join(dir, 'payload.json');
  writeFileSync(p, JSON.stringify(files));
  return p;
};
const b64 = (t: string) => Buffer.from(t).toString('base64');

describe('规格 053 seed：已安装插件的文件写入新的创作工作区目录', () => {
  it('writes the files into a new directory (parents created), refuses an existing target', () => {
    const { ws, outside } = tree({});
    const p = payload(outside, [{ path: 'package.json', base64: b64('{"name":"x","version":"1.0.1"}') }, { path: 'locale/zh.json', base64: b64('{}') }]);
    expect(seed(p, ws, 't/s/m/authoring/x-modified')).toEqual({ written: 2, bytes: 32 });
    expect(readFileSync(join(ws, 't/s/m/authoring/x-modified/locale/zh.json'), 'utf8')).toBe('{}');
    expect(() => seed(p, ws, 't/s/m/authoring/x-modified')).toThrow('target-exists');
  });

  it('never follows a link on the way and refuses bad paths', () => {
    const { ws, outside } = tree({});
    mkdirSync(join(ws, 'a'), { recursive: true });
    symlinkSync(outside, join(ws, 'a', 'link'));
    const p = payload(outside, [{ path: 'f.txt', base64: b64('x') }]);
    expect(() => seed(p, ws, 'a/link/new')).toThrow('target-invalid');
    expect(existsSync(join(outside, 'new'))).toBe(false);
    expect(() => seed(p, ws, 'a/../b')).toThrow('target-invalid');
    expect(() => seed(payload(outside, [{ path: '../escape', base64: b64('x') }]), ws, 'a/c')).toThrow('path-invalid');
    expect(() => seed(payload(outside, [{ path: '/abs', base64: b64('x') }]), ws, 'a/d')).toThrow('path-invalid');
    expect(() => seed(payload(outside, []), ws, 'a/e')).toThrow('payload-invalid');
    expect(() => seed(payload(outside, [{ path: 'big', base64: Buffer.alloc(1024 * 1024 + 1).toString('base64') }]), ws, 'a/f')).toThrow('file-too-large');
  });
});
