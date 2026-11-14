// ADR-0009 path: the contract suite drives real DSH through runtime-host (plan → HTTP, stdio → WebSocket).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { startRuntimeHost, type RuntimeHost } from '@guling/runtime-host';
import { runContractSuite } from '@guling/kernel-contract';
import { DshAdapter, dialectFor } from '@guling/kernel-dsh';
import { launchPolicyFor, localDshBin, productionVersion } from '@guling/kernel-dsh/testing';
import { launchRemote, relaunchRemote } from '@guling/runtime-launcher';

const SECRET = 'contract-secret-0123456789';
const VERSION = productionVersion();
let host: RuntimeHost | undefined;

runContractSuite(`dsh-${VERSION} 经 runtime-host`, async () => {
  const binPath = localDshBin();
  host = await startRuntimeHost({
    secret: SECRET,
    secrets: { GULING_MODEL_KEY: 'contract-key' },
    rootDir: mkdtempSync(join(tmpdir(), 'rh-dsh-')),
    ...launchPolicyFor(VERSION, binPath),
  });
  const h = host;
  return {
    adapter: new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath }),
    // Secrets live on the host; the launch call never carries them.
    launch: (plan) => launchRemote({ baseUrl: h.url, secret: SECRET }, plan),
    forbiddenToolNames: dialectFor(VERSION)!.forbiddenToolNames,
    // A crash: end the host's child process in-process (the remote channel's kill() would DELETE the instance).
    crash: async (id) => {
      await h.instances.get(id)?.channel.kill();
    },
    relaunch: (plan) => relaunchRemote({ baseUrl: h.url, secret: SECRET }, plan.instanceId),
  };
});

afterAll(async () => {
  await host?.close();
});
