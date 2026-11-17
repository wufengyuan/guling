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
    hostClass: 'production',
    // No host-held model key: the per-instance credential travels in the plan (spec 013, ADR-0020).
    secrets: {},
    rootDir: mkdtempSync(join(tmpdir(), 'rh-dsh-')),
    ...launchPolicyFor(VERSION, binPath),
    allowedInstanceSecrets: ['GULING_MODEL_KEY'],
  });
  const h = host;
  return {
    adapter: new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath }),
    // Host secrets live on the host; the plan carries only the instance credential (instanceSecrets).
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
