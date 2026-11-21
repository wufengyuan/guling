// Spec 044 AC6 (runner unit, stand-in sandbox): the archive is hashed while streamed and never unpacked by the runner;
// the install sandbox has no network and a constant command; lock file mismatches and non-registry sources delete the
// output. Synthetic packages only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { INSTALL_ARGS, lockProblem, rootSpecProblem } from '../sandbox/data-install.ts';
import { InstallError, Installer, outputDirOf } from '../src/data/install.ts';
import { dataRunscGlobalFlags, installSandboxSpec } from '../src/data/oci.ts';

const archive = Buffer.from('synthetic archive bytes');
const sha = createHash('sha256').update(archive).digest('hex');
const I1 = `sha512-${'A'.repeat(86)}==`;
const I2 = `sha512-${'B'.repeat(86)}==`;
const pkgs = [{ name: '@guling-sample/synth-data', version: '1.0.0', integrity: I1 }, { name: 'dep', version: '2.0.0', integrity: I2 }];
const lock = (extra = '') => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      '@guling-sample/synth-data':\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  '@guling-sample/synth-data@1.0.0':\n    resolution: {integrity: ${I1}}\n\n  dep@2.0.0:\n    resolution: {integrity: ${I2}}\n${extra}`;

function base(out: string): void {
  mkdirSync(join(out, 'node_modules', 'p'), { recursive: true });
  writeFileSync(join(out, 'node_modules', 'p', 'index.js'), 'export {};\n');
}

function installer(report: string, o: { timedOut?: boolean; write?: (out: string) => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'guling-data-install-'));
  const calls: { args: string[]; spec?: Record<string, unknown> }[] = [];
  const inst = new Installer({
    root,
    runscRoot: '/run/data/runsc',
    runsc: async () => undefined,
    log: () => undefined,
    newId: () => 'd0123456789abcdef',
    runSandbox: async (args) => {
      const bundle = args.find((a) => a.startsWith('--bundle='))!.slice(9);
      const spec = JSON.parse(readFileSync(join(bundle, 'config.json'), 'utf8')) as { mounts: { destination: string; source: string }[] };
      calls.push({ args, spec: spec as unknown as Record<string, unknown> });
      o.write?.(spec.mounts.find((m) => m.destination === '/out')!.source);
      return { code: 0, stdout: `${report}\n`, timedOut: o.timedOut === true };
    },
  });
  return { inst, root, calls };
}

describe('AC6 运行器安装', () => {
  it('NFR-SEC-010 运行器安装只从该归档的视图以 frozen-lockfile 安装且锁文件须恰等于归档锁文件', async () => {
    const ok = installer(JSON.stringify({ ok: true, lockfileSha256: 'c'.repeat(64), packages: 2 }));
    expect(await ok.inst.install(sha, Readable.from([archive]))).toEqual({ archiveSha256: sha, lockfileSha256: 'c'.repeat(64), packages: 2 });
    expect(existsSync(outputDirOf(ok.root, sha))).toBe(true);
    // Idempotent per hash: no second sandbox.
    await ok.inst.install(sha, Readable.from([archive]));
    expect(ok.calls).toHaveLength(1);
    // The command shape is a constant (T001 E3): scripts ignored, only the loopback view, no network anywhere.
    expect(INSTALL_ARGS).toEqual(['install', '--ignore-scripts', '--registry=http://127.0.0.1:18082/', '--store-dir=/work/store', '--config.fetch-retries=0', '--config.engine-strict=false', '--reporter=silent']);
    expect(lockProblem(lock(), pkgs)).toBeUndefined();
    expect(lockProblem(lock().replace(I2, `sha512-${'C'.repeat(86)}==`), pkgs)).toBe('package-set');
    expect(lockProblem(lock('\n  extra@1.0.0:\n    resolution: {integrity: ' + I1 + '}\n'), pkgs)).toBe('package-set');
    // A mismatch report deletes the output directory.
    const bad = installer(JSON.stringify({ ok: false, code: 'lockfile-mismatch' }));
    await expect(bad.inst.install(sha, Readable.from([archive]))).rejects.toMatchObject({ code: 'lockfile-mismatch' });
    expect(readdirSync(bad.root)).toEqual([]);
    const timeout = installer('', { timedOut: true });
    await expect(timeout.inst.install(sha, Readable.from([archive]))).rejects.toMatchObject({ code: 'install-timeout' });
    expect(readdirSync(timeout.root)).toEqual([]);
  });

  it('NFR-SEC-010 运行器安装拒绝非注册表形式的锁文件解析来源', () => {
    for (const res of ['{tarball: http://127.0.0.1:18082/dep/-/dep-2.0.0.tgz}', `{integrity: ${I2}, tarball: https://x/y.tgz}`, '{directory: ../dep, type: directory}', '{type: git, repo: https://x/y.git, commit: abc}']) {
      expect(lockProblem(lock().replace(`{integrity: ${I2}}`, res), pkgs), res).toBe('non-registry-source');
    }
    expect(lockProblem(lock().replace('version: 1.0.0', 'version: link:../x'), pkgs)).toBe('non-registry-source');
    expect(lockProblem(lock().replace('version: 1.0.0', 'version: file:../x.tgz'), pkgs)).toBe('non-registry-source');
  });

  it('NFR-SEC-010 锁文件中无法解析的包行、网址形式的键与多余的根依赖一律拒绝（复审 1）', () => {
    // An unparseable indented line under packages: (a URL-form key must never be skipped).
    expect(lockProblem(lock('\n  https://evil.example/dep.tgz:\n    resolution: {integrity: ' + I2 + '}\n'), pkgs)).toBe('lock-unparsed');
    expect(lockProblem(lock('\n  not a key line\n'), pkgs)).toBe('lock-unparsed');
    expect(lockProblem(lock('\n    stray attribute without key\n'), pkgs)).toBe('lock-unparsed');
    // importers['.'] lists exactly the root dependency (name and version).
    const root = { name: '@guling-sample/synth-data', version: '1.0.0' };
    expect(lockProblem(lock(), pkgs, root)).toBeUndefined();
    expect(lockProblem(lock().replace("      '@guling-sample/synth-data':\n        specifier: 1.0.0\n        version: 1.0.0\n", "      '@guling-sample/synth-data':\n        specifier: 1.0.0\n        version: 1.0.0\n      dep:\n        specifier: 2.0.0\n        version: 2.0.0\n"), pkgs, root)).toBe('importers');
    expect(lockProblem(lock().replace('    dependencies:\n', '    devDependencies:\n'), pkgs, root)).toBe('importers');
    expect(lockProblem(lock(), pkgs, { name: root.name, version: '1.0.1' })).toBe('importers');
    // The root name and version are checked before package.json is written.
    expect(rootSpecProblem('@guling-sample/synth-data', '1.0.0')).toBeUndefined();
    for (const [n, v] of [['../x', '1.0.0'], ['@a/b', '^1.0.0'], ['A', '1.0.0'], ['x', '1.0'], ['x', 'latest'], ['x', '1.0.0 || 2']]) expect(rootSpecProblem(n!, v!), `${n}@${v}`).toBe('root-invalid');
  });

  it('NFR-SEC-010 安装输出中的特殊文件、逃逸链接与硬链接即安装失败，setuid 与可写位被清除（复审 2）', async () => {
    const okReport = JSON.stringify({ ok: true, lockfileSha256: 'c'.repeat(64), packages: 1 });
    // A setuid, group/other-writable file is accepted with those bits cleared; files a+r, directories a+rx.
    const setuid = installer(okReport, { write: (out) => {
      base(out);
      writeFileSync(join(out, 'node_modules', 'p', 'tool'), '#!/bin/sh\n');
      chmodSync(join(out, 'node_modules', 'p', 'tool'), 0o4777);
      chmodSync(join(out, 'node_modules', 'p'), 0o700);
      symlinkSync('p/index.js', join(out, 'node_modules', 'link-ok'));
    } });
    await setuid.inst.install(sha, Readable.from([archive]));
    const done = outputDirOf(setuid.root, sha);
    expect(statSync(join(done, 'node_modules', 'p', 'tool')).mode & 0o7777).toBe(0o755);
    expect(statSync(join(done, 'node_modules', 'p')).mode & 0o7777).toBe(0o755);
    expect(lstatSync(join(done, 'node_modules', 'link-ok')).isSymbolicLink()).toBe(true);
    // FIFO, escaping or absolute symlink, hard link: install-failed and nothing kept.
    const cases: Record<string, (out: string) => void> = {
      fifo: (out) => execFileSync('mkfifo', [join(out, 'node_modules', 'p', 'pipe')]),
      escaping: (out) => symlinkSync('../../../../etc/passwd', join(out, 'node_modules', 'p', 'esc')),
      absolute: (out) => symlinkSync('/etc/passwd', join(out, 'node_modules', 'p', 'abs')),
      hardlink: (out) => linkSync(join(out, 'node_modules', 'p', 'index.js'), join(out, 'node_modules', 'p', 'again.js')),
    };
    for (const [name, make] of Object.entries(cases)) {
      const t = installer(okReport, { write: (out) => {
        base(out);
        make(out);
      } });
      await expect(t.inst.install(sha, Readable.from([archive])), name).rejects.toMatchObject({ code: 'install-failed' });
      expect(readdirSync(t.root), name).toEqual([]);
    }
    // Too many inodes.
    const many = installer(okReport, { write: (out) => {
      base(out);
      for (let i = 0; i < 40; i++) writeFileSync(join(out, `f${i}`), 'x');
    } });
    (many.inst as unknown as { d: { outputLimits?: unknown } }).d.outputLimits = { bytes: 1024 * 1024, inodes: 20 };
    await expect(many.inst.install(sha, Readable.from([archive]))).rejects.toMatchObject({ code: 'install-failed' });
    // The install sandbox never opens host Unix sockets.
    expect(setuid.calls[0]!.args).toContain('--host-uds=none');
  });

  it('REQ-DP-009 安装沙箱没有网络且运行器进程不解包归档', async () => {
    const ok = installer(JSON.stringify({ ok: true, lockfileSha256: 'c'.repeat(64), packages: 2 }));
    await ok.inst.install(sha, Readable.from([archive]));
    const spec = ok.calls[0]!.spec as { process: { capabilities: Record<string, unknown[]>; user: { uid: number } }; root: { readonly: boolean }; mounts: { destination: string; options?: string[] }[]; linux: { namespaces: { type: string; path?: string }[] } };
    // A network namespace with no path: only loopback; runsc runs with --network=none.
    expect(spec.linux.namespaces).toContainEqual({ type: 'network' });
    expect(ok.calls[0]!.args).toContain('--network=none');
    expect(Object.values(spec.process.capabilities).every((l) => l.length === 0)).toBe(true);
    // T001 E3: capability-less root inside gVisor (the runner has no CAP_CHOWN for the gofer); every capability set empty.
    expect([spec.process.user.uid, spec.root.readonly]).toEqual([0, true]);
    expect(spec.mounts.find((m) => m.destination === '/in')!.options).toContain('ro');
    expect(spec.mounts.find((m) => m.destination === '/out')!.options).toContain('rw');
    // The runner wrote the bytes as one file (no unpacking): its job dir held only in/archive, the bundle and out.
    await expect(installer('{}').inst.install(sha.replace(/^./, sha[0] === 'a' ? 'b' : 'a'), Readable.from([archive]))).rejects.toMatchObject({ code: 'archive-mismatch' });
    await expect(installer('{}').inst.install('not-a-sha', Readable.from([archive]))).rejects.toBeInstanceOf(InstallError);
    expect(installSandboxSpec('d0123456789abcdef', { inDir: '/i', outDir: '/o' })).toMatchObject({ process: { args: ['/usr/local/bin/node', '/opt/guling/data-install.ts'] } });
    expect(dataRunscGlobalFlags('/r')).toEqual(expect.arrayContaining(['--network=none', '--debug=false', '--strace=false', '--host-uds=open']));
    expect(ok.calls[0]!.args).not.toContain('--host-uds=open');
  });
});
