// Spec 036 AC4 / R83: the AGENTS.md behaviour Guling's preset layout relies on, pinned against the real DSH.
// The expectations live in the dialect (`instructionPrecedenceNotice`, `instructionDropOrder`); a DSH upgrade that changes
// either fails here (and in kernel:check), and the server-rendered preset layout and budget margin must be reviewed.
// Observed at the model end only (sim model); DSH_HOME and session files are never read.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type KernelDriver, type StdioChannel } from '@guling/kernel-port';
import { launchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DIALECTS, DshAdapter, compilePatches, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const PROBE = process.env.KERNEL_CHECK_DIALECT;
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = PROBE ? DIALECTS.find((d) => d.id === PROBE)! : dialectFor(VERSION)!;
const policy = { ...launchPolicyFor(dialect.versionRange[0]!, binPath), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };

/** All text the model received in a request, message by message. */
const texts = (body: { messages?: unknown[] }): string[] =>
  (body.messages ?? []).map((m) => {
    const c = (m as { content?: unknown }).content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : String((p as { text?: unknown }).text ?? ''))).join('');
    return '';
  });

const fill = (sentinel: string, bytes: number) => `${sentinel}\n${'x'.repeat(bytes - sentinel.length - 1)}`;

/** Disabled-row and agent-instructions blocks of the composed configuration (--dump-config, real DSH). */
function dumpSecurity(p: KernelProfile): string[] {
  const root = mkdtempSync(join(tmpdir(), 'guling-dsh-dump-preset-'));
  const files = compilePatches(dialect, p);
  expect(files.at(-1)!.name).toMatch(/-security\.json$/);
  mkdirSync(join(root, 'patches'), { recursive: true });
  mkdirSync(join(root, 'launch'), { recursive: true });
  for (const f of files) writeFileSync(join(root, f.name), f.content);
  const out = execFileSync(process.execPath, [binPath, '--profile', 'acp', ...files.flatMap((f) => ['--patch', join(root, f.name)]), '--dump-config'], {
    cwd: join(root, 'launch'),
    env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
  }).toString();
  const keep = (b: string) => dialect.disabledRows.some((row) => b.startsWith(`- id: ${row}\n`)) || b.startsWith('- id: agent-instructions\n');
  return out.split(/\n(?=- id: )/).filter(keep).toSorted();
}

describe(`DSH ${VERSION} 指令链（规格 036 AC4，R83）`, () => {
  let sim: SimModelServer;
  let driver: KernelDriver;
  let channel: StdioChannel;
  let ws: string;
  let profile: KernelProfile;

  beforeAll(async () => {
    sim = await startSimModel();
    profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-instr-'));
    ws = join(rootDir, 'ws', 't');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, profile.instructionRootMarker), '');
    const adapter = new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath, ...(PROBE ? { probeDialect: PROBE } : {}) });
    channel = launchLocal(withInstanceSecrets(adapter.plan({ instanceId: 'instr-1', profile }), { GULING_MODEL_KEY: 'k' }), { rootDir, secrets: {}, ...policy });
    driver = await adapter.connect(channel, profile);
  });
  afterAll(async () => {
    await driver?.shutdown().catch(() => undefined);
    await sim?.close();
  });

  /** tenant / space / member files with the given bodies; returns the member (session) directory. */
  function tree(space: string, member: string, bodies: { tenant: string; space: string; member: string }): string {
    writeFileSync(join(ws, 'AGENTS.md'), bodies.tenant);
    mkdirSync(join(ws, space, member), { recursive: true });
    writeFileSync(join(ws, space, 'AGENTS.md'), bodies.space);
    writeFileSync(join(ws, space, member, 'AGENTS.md'), bodies.member);
    return join(ws, space, member);
  }

  async function instructionText(cwd: string, marker: string): Promise<string> {
    const s = await driver.openSession({ workingDirectory: cwd, toolMounts: [] });
    await driver.prompt(s.sessionId, `[[say:${marker}]] ${marker}`);
    const req = sim.requests.toReversed().find((r) => JSON.stringify(r.body).includes(marker))!;
    await driver.closeSession(s.sessionId);
    return texts(req.body as { messages?: unknown[] }).join('\n');
  }

  it('REQ-KER-009 DSH 指令消息的优先级引导语与从宽到窄的顺序', async () => {
    const cwd = tree('s-order', 'm', { tenant: 'TENANT-LEVEL-SENTINEL', space: 'SPACE-LEVEL-SENTINEL', member: 'DEEPEST-LEVEL-SENTINEL' });
    const text = await instructionText(cwd, 'order-check');
    expect(text).toContain(dialect.instructionPrecedenceNotice);
    const [t, s, m] = ['TENANT-LEVEL-SENTINEL', 'SPACE-LEVEL-SENTINEL', 'DEEPEST-LEVEL-SENTINEL'].map((x) => text.indexOf(x));
    expect(t).toBeGreaterThanOrEqual(0);
    // Widest first, the deepest (Guling's server-rendered preset file) last.
    expect(t).toBeLessThan(s!);
    expect(s).toBeLessThan(m!);
  });

  it('REQ-KER-009 DSH 超预算时先整份丢弃最宽一级', async () => {
    expect(dialect.instructionDropOrder).toBe('broadest-first');
    const budget = dialect.capabilities.instructionBudgetBytes!;
    // Three levels, together over the budget, each alone well under it.
    const third = Math.floor(budget * 0.45);
    const cwd = tree('s-drop', 'm', { tenant: fill('TENANT-DROP-SENTINEL', third), space: fill('SPACE-DROP-SENTINEL', third), member: fill('DEEPEST-DROP-SENTINEL', Math.floor(budget * 0.2)) });
    const text = await instructionText(cwd, 'drop-check');
    expect(text).not.toContain('TENANT-DROP-SENTINEL');
    expect(text).toContain('SPACE-DROP-SENTINEL');
    expect(text).toContain('DEEPEST-DROP-SENTINEL');
  });

  it('REQ-KER-005 启动组合与 preset 无关（--dump-config：禁用行与 agent-instructions 相同，安全层最后）', () => {
    const withPresets = KernelProfile.parse({ ...profile, modelGateway: { ...profile.modelGateway, models: [...profile.modelGateway.models, { id: 'preset-a' }, { id: 'preset-b' }] } });
    const a = dumpSecurity(profile);
    expect(a.length).toBeGreaterThan(0);
    expect(dumpSecurity(withPresets)).toEqual(a);
  });
});
