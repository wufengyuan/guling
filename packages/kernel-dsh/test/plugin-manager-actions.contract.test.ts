// Spec 043 AC6 contract tests against the real DSH (T001 E1; NFR-SEC-008): in an authoring composition every `plugin_manager`
// action asks first (there is no action that modifies the profile without asking), and with every request answered "reject"
// — what the platform's rule always answers — the resolved row list after a restart is unchanged. The allowed case on
// read-only per-entry profile mounts is the image check's (`pnpm runtime-personal:image:check`, gVisor). Synthetic data only.
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type KernelPermissionRequest } from '@guling/kernel-port';
import { buildEnv, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildAll } from '../../../tools/plugin-fixtures/src/build.ts';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const supported = dialect.capabilities.authoringComposition;
const PLUGIN_MANAGER_ACTIONS = dialect.authoring?.pluginManagerActions ?? [];
const PORT = 18082;
const run = promisify(execFile);

let sim: SimModelServer;
let registry: Server;
const packages = new Map<string, { version: string; file: string; integrity: string; data: Buffer; manifest: Record<string, unknown> }>();
beforeAll(async () => {
  sim = await startSimModel();
  for (const b of buildAll().filter((x) => x.fixture === 'wb-demo')) for (const p of b.packages) packages.set(p.name, { version: p.version, file: p.file, integrity: p.integrity, data: p.bytes, manifest: p.manifest });
  registry = createServer((req, res) => {
    const url = req.url ?? '/';
    const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    if (tgz) {
      const p = packages.get(decodeURIComponent(tgz[1]!));
      return void (p && p.file === tgz[2] ? res.writeHead(200).end(p.data) : res.writeHead(404).end());
    }
    const name = decodeURIComponent(url.slice(1));
    const p = packages.get(name);
    if (!p) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const { scripts: _s, ...manifest } = p.manifest;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, 'dist-tags': { latest: p.version }, versions: { [p.version]: { ...manifest, dist: { tarball: `http://127.0.0.1:${PORT}/${name}/-/${p.file}`, integrity: p.integrity } } } }));
  });
  await new Promise<void>((r) => registry.listen(PORT, '127.0.0.1', r));
});
afterAll(async () => {
  registry.closeAllConnections();
  await new Promise((r) => registry.close(() => r(null)));
  await sim.close();
});

describe.skipIf(!supported)(`DSH ${VERSION} plugin_manager 的动作不改变行清单（规格 043 AC6）`, () => {
  it('NFR-SEC-008 创作实例中任何 plugin_manager 动作都不改变重启后的行清单，不询问的修改动作失败', async () => {
    const a = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(BIN) });
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const rootDir = tempRoot('pma');
    const plan = withInstanceSecrets(a.plan({ instanceId: 'pm-actions', profile, composition: { policy: 'authoring', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
    const inst = join(rootDir, 'pm-actions');
    for (const d of [...plan.dirs, plan.launchDir, 'home/.config/pnpm']) mkdirSync(join(inst, d), { recursive: true });
    const policy = { ...launchPolicyFor(VERSION, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
    const env = { ...buildEnv(plan, inst, {}, policy.allowedEnv, policy.allowedInstanceSecrets), ...a.profilePreparation!.prepEnv };
    await run(process.execPath, [BIN, ...a.profilePreparation!.addCommand({ name: '@guling-fixture/wb-demo', version: '1.0.0' }, `http://127.0.0.1:${PORT}/`).args], { cwd: join(inst, plan.launchDir), env, timeout: 180_000 });
    const rows = () => {
      const files = plan.files.map((f) => join(inst, f.path));
      return a.profilePreparation!.parseRowList(execFileSync(process.execPath, [BIN, ...a.profilePreparation!.verifyCommand(files).args], { cwd: join(inst, plan.launchDir), env }).toString());
    };
    const channel = relaunchLocal(plan, { rootDir, secrets: {}, ...policy });
    const before = rows();
    let driver = await a.connect(channel, profile);
    const seen: KernelPermissionRequest[] = [];
    driver.setPermissionHandler!(async (r) => {
      seen.push(r);
      return 'reject';
    });
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const { sessionId } = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    const args: Record<string, Record<string, unknown>> = {
      remove_bundle: { target: '@guling-fixture/wb-demo' },
      set_plugin: { target: 'fx-wb-tool', enabled: false },
      set_bundle: { target: '@guling-fixture/wb-demo', enabled: false },
      install_bundle: { target: '@guling-fixture/wb-demo@1.0.0', registry: `http://127.0.0.1:${PORT}/` },
      set_version_exemption: { target: '@guling-fixture/wb-demo@1.0.0', runtimeVersion: VERSION, enabled: true, acceptRisk: true },
    };
    for (const action of PLUGIN_MANAGER_ACTIONS) {
      const from = seen.length;
      await driver.prompt(sessionId, `[[call:plugin_manager ${JSON.stringify({ action, ...args[action] })}]]`);
      // every action asks: none modifies (or reads) the profile without the platform's answer, which is always "reject"
      expect(seen.length - from, action).toBe(1);
    }
    await driver.shutdown();
    driver = await a.connect(relaunchLocal(plan, { rootDir, secrets: {}, ...policy }), profile);
    try {
      expect(rows()).toEqual(before);
    } finally {
      await driver.shutdown();
    }
  });
});
