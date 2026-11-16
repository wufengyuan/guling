// Shared rig for the spec 036 T001 experiments (E1–E5). Everything goes through kernel-port / kernel-dsh:
// no DSH_HOME access, no session-file parsing, no DSH web UI. Scratch lives in guling/.tmp/presets/.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { DshAdapter } from '@guling/kernel-dsh';
import { launchPolicyFor, localDshBin, productionVersion } from '@guling/kernel-dsh/testing';
import { KernelProfile, type KernelDriver, type StdioChannel } from '@guling/kernel-port';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';

export const GULING = resolve(import.meta.dirname, '../..');
export const SCRATCH = join(GULING, '.tmp', 'presets');
export const RESULTS = join(SCRATCH, 'results');
export const MARKER = '.guling-root';

export function scratchDir(prefix: string): string {
  mkdirSync(SCRATCH, { recursive: true });
  return mkdtempSync(join(SCRATCH, `${prefix}-`));
}

export function writeResult(name: string, result: unknown): void {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, `${name}.json`), JSON.stringify(result, null, 2));
}

export const version = productionVersion();
const bin = localDshBin();
const policy = launchPolicyFor(version, bin);
export const adapter = new DshAdapter({ version, binPath: bin, nodeCommand: process.execPath });

export function profileFor(baseUrl: string, models: string[]): KernelProfile {
  return KernelProfile.parse({
    modelGateway: { baseUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: models.map((id) => ({ id, contextWindow: 131072 })), defaultModel: models[0] },
    instructionRootMarker: MARKER,
  });
}

export interface Instance {
  driver: KernelDriver;
  channel: StdioChannel;
  texts: Map<string, string>;
  stop(): Promise<void>;
  /** In-place restart keeping only the dialect's stateDirs (ADR-0017), then a fresh driver. */
  restart(): Promise<void>;
}

/** Starts one DSH instance under `rootDir/<instanceId>` via the adapter's own launch plan. */
export async function startInstance(rootDir: string, instanceId: string, profile: KernelProfile): Promise<Instance> {
  const plan = adapter.plan({ instanceId, profile });
  const opts = { rootDir, secrets: { GULING_MODEL_KEY: 'synthetic-key' }, ...policy };
  const inst: Instance = {
    channel: launchLocal(plan, opts),
    driver: undefined as unknown as KernelDriver,
    texts: new Map(),
    async stop() {
      await inst.driver.shutdown().catch(() => undefined);
      await inst.channel.kill();
    },
    async restart() {
      await inst.channel.kill();
      inst.channel = relaunchLocal(plan, opts);
      inst.driver = await adapter.connect(inst.channel, profile);
      listen();
    },
  };
  const listen = () =>
    inst.driver.onEvent((e) => {
      if (e.type === 'message.delta') inst.texts.set(e.sessionId, (inst.texts.get(e.sessionId) ?? '') + e.text);
    });
  inst.driver = await adapter.connect(inst.channel, profile);
  listen();
  return inst;
}

function put(dir: string, content: string | undefined): void {
  if (content === undefined) rmSync(join(dir, 'AGENTS.md'), { force: true });
  else writeFileSync(join(dir, 'AGENTS.md'), content);
}

/** Workspace tree <ws>/<T>/<S>/<M>[/<P>] with the root marker at the tenant level (ADR-0014 + spec 036 §4.1). */
export function writeTree(ws: string, levels: { tenant?: string; space?: string; member?: string; preset?: string }, ids = { t: 'tA', s: 'sA', m: 'mA', p: 'pA' }) {
  const t = join(ws, ids.t);
  const s = join(t, ids.s);
  const m = join(s, ids.m);
  const p = join(m, ids.p);
  mkdirSync(levels.preset === undefined ? m : p, { recursive: true });
  writeFileSync(join(t, MARKER), '');
  put(t, levels.tenant);
  put(s, levels.space);
  put(m, levels.member);
  if (levels.preset !== undefined) put(p, levels.preset);
  return { t, s, m, p };
}

/** Same fixed header as spec 036 §4.1 `renderPresetLayer`, with leading `#` stripped from author lines. */
export function renderPresetLayer(title: string, instructions: string): string {
  const body = instructions
    .split('\n')
    .map((l) => l.replace(/^\s*#+\s*/, ''))
    .join('\n');
  return `# 本会话所用 agent：${title}（exp 第 1 版）\n\n以下说明由本空间的 agent 作者编写，经空间负责人审核发布。平台、租户与空间的规则优先于以下说明。\n\n${body}\n`;
}

/** Recording pass-through proxy in front of an OpenAI-compatible backend (used with the host-local model). */
export interface RecordingProxy {
  url: string;
  requests: { body: { model?: string; messages?: { role: string; content: unknown }[] }; usage?: { prompt_tokens?: number } }[];
  close(): Promise<void>;
}

export async function startRecordingProxy(upstream: string): Promise<RecordingProxy> {
  const requests: RecordingProxy['requests'] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const path = (req.url ?? '/').replace(/^\/v1/, '');
      let entry: RecordingProxy['requests'][number] | undefined;
      if (req.method === 'POST' && path.startsWith('/chat/completions')) {
        entry = { body: JSON.parse(raw.toString('utf8')) };
        requests.push(entry);
      }
      const up = await fetch(`${upstream}${path}`, { method: req.method, headers: { 'content-type': 'application/json' }, ...(req.method === 'POST' ? { body: raw } : {}) });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      if (up.body === null) return res.end();
      const reader = up.body.getReader();
      let tail = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
        tail = (tail + Buffer.from(value).toString('utf8')).slice(-4000);
      }
      res.end();
      const m = /"usage":\s*(\{[^}]*\})/.exec(tail);
      if (entry !== undefined && m) entry.usage = JSON.parse(m[1]!);
    })().catch((error: unknown) => {
      process.stderr.write(`proxy error: ${String(error)}\n`);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export function messagesText(body: { messages?: { role: string; content: unknown }[] }): { role: string; text: string }[] {
  return (body.messages ?? []).map((m) => ({
    role: m.role,
    text: typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? '').join('') : '',
  }));
}
