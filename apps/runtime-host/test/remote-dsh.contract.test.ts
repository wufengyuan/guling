// ADR-0009 path: the contract suite drives real DSH through runtime-host (plan → HTTP, stdio → WebSocket).
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { runContractSuite } from '@guling/kernel-contract';
import { DshAdapter } from '@guling/kernel-dsh';
import { DEFAULT_ALLOWED_ENV, launchRemote } from '@guling/runtime-launcher';
import { startRuntimeHost, type RuntimeHost } from '../src/host.ts';

const require = createRequire(import.meta.url);
const SECRET = 'contract-secret-0123456789';
let host: RuntimeHost | undefined;

runContractSuite('dsh-0.2.2-rc.1 经 runtime-host', async () => {
  host = await startRuntimeHost({
    secret: SECRET,
    secrets: { GULING_MODEL_KEY: 'contract-key' },
    rootDir: mkdtempSync(join(tmpdir(), 'rh-dsh-')),
    allowedCommands: [process.execPath],
    allowedEnv: [...DEFAULT_ALLOWED_ENV, 'DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_TELEMETRY_DISABLED'],
  });
  const h = host;
  return {
    adapter: new DshAdapter({ version: '0.2.2-rc.1', binPath: require.resolve('@deepseek-ai/dsh/lib/bin.js'), nodeCommand: process.execPath }),
    // Secrets live on the host; the launch call never carries them.
    launch: (plan) => launchRemote({ baseUrl: h.url, secret: SECRET }, plan),
  };
});

afterAll(async () => {
  await host?.close();
});
