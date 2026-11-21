// The runtime image's launch policy must admit every variable its dialect sets, or instances refuse to start.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dialectFor } from '../src/dialects/index.ts';
import { supportMatrix } from '../src/support-matrix.ts';

const repoRoot = join(import.meta.dirname, '../../..');

describe('REQ-KER-006 运行时镜像与方言一致', () => {
  for (const entry of supportMatrix().versions) {
    it(`${entry.version}: ALLOWED_ENV / ALLOWED_FLAGS / ALLOWED_ENTRIES cover the dialect`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      const value = (name: string) => (new RegExp(`${name}=(\\S+)`).exec(dockerfile)?.[1] ?? '').split(',');
      const dialect = dialectFor(entry.version)!;
      expect(dialect.id).toBe(entry.dialect);
      const envKeys = Object.keys(dialect.launch.env).filter((k) => !['HOME', 'TMPDIR', 'LANG', 'TZ'].includes(k));
      expect(value('ALLOWED_ENV')).toEqual(expect.arrayContaining(envKeys));
      expect(value('ALLOWED_FLAGS')).toEqual(expect.arrayContaining([...dialect.launch.flags]));
      expect(value('ALLOWED_ENTRIES')).toContain(dialect.launch.imageBinPath);
    });

    it(`${entry.version}: REQ-KER-011 PREP_SHAPE 等于方言的准备与核对命令形状`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      const shape = JSON.parse(/PREP_SHAPE='([^']+)'/.exec(dockerfile)![1]!) as { profileDir: string; entries: unknown[]; homePatch: string; add: string[]; bootstrap: string[]; verify: string[]; patchFlag: string };
      const prep = dialectFor(entry.version)!.profilePreparation;
      expect(shape.add.map((a) => (a === '{pkg}' ? 'x@1.0.0' : a))).toEqual(prep.addArgs('x@1.0.0', 'http://127.0.0.1:18082/'));
      expect(shape.bootstrap).toEqual(prep.bootstrapArgs);
      expect(shape.verify.flatMap((a) => (a === '{patches}' ? [shape.patchFlag, '/p'] : [a]))).toEqual(prep.verifyArgs(['/p']));
      expect({ profileDir: shape.profileDir, entries: shape.entries, homePatch: shape.homePatch }).toEqual({ profileDir: prep.layout.profileDir, entries: prep.layout.readOnlyEntries, homePatch: prep.layout.homePatch });
      // Spec 041 T001 E2: the approved-build shape the launcher checks equals the dialect's build command.
      const build = (shape as unknown as { build: { entry: string; command: string; allowFlag: string } }).build;
      expect(build.entry).toBe(prep.buildEntry);
      expect([build.command, 'x', `${build.allowFlag}${JSON.stringify({ 'x@1.0.0': true })}`]).toEqual(prep.buildArgs([{ name: 'x', version: '1.0.0' }]));
    });

    it(`${entry.version}: REQ-KER-011 WSOPS_SHAPE 等于方言的工作区隔离清单与 skill 根`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      const shape = JSON.parse(/WSOPS_SHAPE='([^']+)'/.exec(dockerfile)![1]!) as Record<string, unknown>;
      const prep = dialectFor(entry.version)!.profilePreparation;
      expect(shape).toEqual({ quarantineNames: prep.workspace.quarantineNames, projectSkillDirs: prep.workspace.projectSkillDirs, dshHomeSkills: prep.skillRoots.dshHome, agentsHomeSkills: prep.skillRoots.agentsHome });
    });

    it(`${entry.version}: REQ-PLG-005 PACK_SHAPE、创作实例的环境允许清单与 Creator skill 目录等于方言（规格 043）`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      const authoring = dialectFor(entry.version)!.authoring;
      const pack = /PACK_SHAPE='([^']+)'/.exec(dockerfile)?.[1];
      const env = /AUTHORING_ENV=(\S*)/.exec(dockerfile)?.[1];
      if (authoring === undefined) {
        // A version without the authoring composition ships no packing shape and lets no registry variable through.
        expect(pack).toBeUndefined();
        expect(env ?? '').toBe('');
        return;
      }
      expect(JSON.parse(pack!)).toEqual(authoring.packShape);
      expect(env!.split(',')).toEqual([...authoring.registryEnvNames]);
      // The registry variable is never in the general launch allowlist (personal hosts never let it through).
      expect((/ALLOWED_ENV=(\S+)/.exec(dockerfile)?.[1] ?? '').split(',')).not.toEqual(expect.arrayContaining([...authoring.registryEnvNames]));
      expect(dockerfile).toContain(authoring.creatorSkillsDir);
      expect(dockerfile).toContain('pack-draft.ts');
      expect(dockerfile).toContain('archive-build.ts');
    });

    it(`${entry.version}: REQ-PLG-005 镜像最后的 personal ENV 声明的 Creator skill 与目录等于方言（规格 047，无创作段则不声明）`, () => {
      const dockerfile = readFileSync(join(repoRoot, entry.image, 'Dockerfile'), 'utf8');
      // The personal stage (its ENV is what the image check reads; later stages only add probes or restore the default).
      const personal = /^FROM \S+ AS personal\n([\s\S]*?)(?=^FROM )/m.exec(dockerfile)?.[1] ?? '';
      expect(personal).not.toBe('');
      const dir = /\bCREATOR_SKILLS_DIR=(\S+)/.exec(personal)?.[1];
      const skills = /\bCREATOR_SKILLS=(\S+)/.exec(personal)?.[1];
      const authoring = dialectFor(entry.version)!.authoring;
      if (authoring === undefined) {
        expect(dockerfile).not.toMatch(/\bCREATOR_SKILLS(_DIR)?=/);
        return;
      }
      expect(dir).toBe(authoring.creatorSkillsDir);
      expect(skills?.split(',')).toEqual([...authoring.creatorSkills]);
    });
  }
});
