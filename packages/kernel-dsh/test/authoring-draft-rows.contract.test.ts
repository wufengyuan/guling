// Spec 043 AC9 contract tests against the real DSH (T001 E4; kernel review M1): the rows of a draft bundle in an authoring
// composition, read back with `--dump-config` and judged by the platform's own `parseRowList` and `compareRows`:
// a new row of the draft is attributed to the draft (`# == <draft>`) and accepted as an observed row; a row inserted with
// the id of an existing row is refused (duplicate id); a draft patching another bundle's row leaves that row attributed to
// its bundle with its state unchanged. Spec 050 AC6: a draft row loads only the draft's own package; a draft row loading a
// kernel package (even a harmless one) is restricted and the verdict is `draft-row-rejected`. Synthetic bundles from a
// loopback registry; only for versions whose dialect declares `authoringComposition`.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type KernelRow } from '@guling/kernel-port';
import { buildEnv } from '@guling/runtime-launcher';
import { compareRows, restrictedVerdict } from '../../core/src/dsh-plugins/preparation.ts';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const supported = dialect.capabilities.authoringComposition;
const run = promisify(execFile);

/** A deterministic npm tarball (`package/` prefix, ustar, gzip). */
function tgz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(`package/${name}`, 0, 100);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}
const bundle = (name: string, patch: string) => ({
  'package.json': JSON.stringify({ name, version: '1.0.0', main: 'index.js', type: 'module', dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } }),
  'index.js': 'export const name = "synthetic"; export function apply() {}\n',
  'cordis.patch.yml': patch,
});
const DRAFTS: Record<string, string> = {
  '@guling-e2e/draft-fresh': '- insert:\n    - id: draft-fresh-row\n      name: "@guling-e2e/draft-fresh"\n',
  '@guling-e2e/draft-restricted': '- insert:\n    - id: draft-web-row\n      name: "@deepseek-ai/dsh-tool-web"\n    - id: draft-todo-row\n      name: "@deepseek-ai/dsh-tool-todo"\n',
  '@guling-e2e/draft-dup': '- insert:\n    - id: tool-bash\n      name: "@deepseek-ai/dsh-tool-todo"\n',
  '@guling-e2e/draft-patch': '- id: tool-web\n  disabled: false\n',
};

let registry: Server;
let registryUrl = '';
const pkgs = new Map<string, { data: Buffer; integrity: string; manifest: Record<string, unknown> }>();
beforeAll(async () => {
  for (const [name, patch] of Object.entries(DRAFTS)) {
    const files = bundle(name, patch);
    const data = tgz(files);
    pkgs.set(name, { data, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`, manifest: JSON.parse(files['package.json']) as Record<string, unknown> });
  }
  registry = createServer((req, res) => {
    const url = req.url ?? '/';
    const file = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    if (file) {
      const p = pkgs.get(decodeURIComponent(file[1]!));
      return void (p ? res.writeHead(200).end(p.data) : res.writeHead(404).end());
    }
    const name = decodeURIComponent(url.slice(1));
    const p = pkgs.get(name);
    if (!p) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { ...p.manifest, dist: { tarball: `${registryUrl}${name}/-/d-1.0.0.tgz`, integrity: p.integrity } } } }));
  });
  // The dialect's preparation command accepts only the loopback relay address (127.0.0.1:18082); another contract file may
  // hold the port for a moment, so the listen is retried.
  for (let i = 0; ; i++) {
    const ok = await new Promise<boolean>((r) => {
      registry.once('error', () => r(false));
      registry.listen(18082, '127.0.0.1', () => r(true));
    });
    if (ok) break;
    if (i > 240) throw new Error('port 18082 busy');
    await new Promise((r) => setTimeout(r, 500));
  }
  registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`;
});
afterAll(async () => {
  registry?.closeAllConnections();
  await new Promise((r) => registry?.close(() => r(null)) ?? r(null));
});

/** Installs `draft` into a fresh authoring profile and returns the `--dump-config` text (the platform's verification). */
async function draftDump(draft: string): Promise<string> {
  const a = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(BIN) });
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:9/', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const id = `draft-${draft.split('-').pop()}`;
  const inst = join(tempRoot('drows'), id);
  const plan = withInstanceSecrets(a.plan({ instanceId: id, profile, composition: { policy: 'authoring', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
  for (const d of [...plan.dirs, plan.launchDir, 'home/.config/pnpm']) mkdirSync(join(inst, d), { recursive: true });
  for (const f of plan.files) {
    mkdirSync(dirname(join(inst, f.path)), { recursive: true });
    writeFileSync(join(inst, f.path), f.content);
  }
  const policy = { ...launchPolicyFor(VERSION, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
  const env = { ...buildEnv(plan, inst, {}, policy.allowedEnv, policy.allowedInstanceSecrets), ...a.profilePreparation!.prepEnv };
  await run(process.execPath, [BIN, ...a.profilePreparation!.addCommand({ name: draft, version: '1.0.0' }, registryUrl).args], { cwd: join(inst, plan.launchDir), env, timeout: 180_000 });
  const files = plan.files.map((f) => join(inst, f.path));
  return execFileSync(process.execPath, [BIN, ...a.profilePreparation!.verifyCommand(files).args], { cwd: join(inst, plan.launchDir), env }).toString();
}

describe.skipIf(!supported)(`DSH ${VERSION} 创作组合中草稿行的归属（规格 043 AC9，E4）`, () => {
  const a = supported ? new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(BIN) }) : undefined;
  const base = (): KernelRow[] => a!.profilePreparation!.baseRows('authoring');
  const judge = (rows: KernelRow[], draft: string) => compareRows(rows, base(), { roots: new Set([draft]), mandatoryDisabled: (rid) => a!.profilePreparation!.mandatoryDisabledRow!(rid) });

  it('REQ-PLG-005 草稿新增的行归属草稿包（# == <草稿>）并作为观察行接受', async () => {
    const draft = '@guling-e2e/draft-fresh';
    const text = await draftDump(draft);
    expect(text.split('\n').some((l) => l.startsWith('# == ') && l.includes(draft))).toBe(true);
    const rows = a!.profilePreparation!.parseRowList(text);
    expect(rows.find((r) => r.id === 'draft-fresh-row')).toMatchObject({ bundle: draft });
    const verdict = judge(rows, draft);
    expect(verdict).toMatchObject({ equal: true, draftRowRejected: false });
    expect(verdict.observed[draft]).toContain('draft-fresh-row');
    // Spec 050: the draft's own fetched package (it has `main` and `index.js`) is loadable, so the row is not restricted.
    expect(a!.profilePreparation!.restrictedPluginRows!(text, 'authoring', new Set([draft]))).toEqual([]);
  });

  it('REQ-PLG-005 草稿以新 id 加载受限内核包即被拒', async () => {
    const draft = '@guling-e2e/draft-restricted';
    const text = await draftDump(draft);
    const rows = a!.profilePreparation!.parseRowList(text);
    expect(rows.filter((r) => r.bundle === draft).map((r) => r.id).toSorted()).toEqual(['draft-todo-row', 'draft-web-row']);
    const restricted = a!.profilePreparation!.restrictedPluginRows!(text, 'authoring', new Set([draft]));
    // Both the network package and the harmless todo package: the allowlist fails closed.
    expect(restricted).toEqual(['draft-todo-row', 'draft-web-row']);
    expect(restrictedVerdict(restricted, rows, new Set([draft]))).toBe('draft-row-rejected');
  });

  it('REQ-PLG-005 草稿插入与已有行相同 id 的行即被拒（重复 id）', async () => {
    const draft = '@guling-e2e/draft-dup';
    const text = await draftDump(draft);
    let rows: KernelRow[] | undefined;
    try {
      rows = a!.profilePreparation!.parseRowList(text);
    } catch {
      rows = undefined; // the parser refuses a duplicate row: the generation fails its row check
    }
    if (rows !== undefined) {
      const verdict = judge(rows, draft);
      expect(verdict.equal && !verdict.draftRowRejected).toBe(false);
    }
  });

  it('REQ-PLG-005 草稿修补他包的行时该行仍归属原组合包且状态不变', async () => {
    const draft = '@guling-e2e/draft-patch';
    const rows = a!.profilePreparation!.parseRowList(await draftDump(draft));
    const want = base().find((r) => r.id === 'tool-web')!;
    expect(rows.find((r) => r.id === 'tool-web')).toEqual(want);
    expect(rows.some((r) => r.bundle === draft && r.id === 'tool-web')).toBe(false);
    expect(judge(rows, draft)).toMatchObject({ equal: true, draftRowRejected: false });
  });
});
