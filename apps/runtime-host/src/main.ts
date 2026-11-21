#!/usr/bin/env node
// runtime-host entry. `HOST_CLASS=personal` is the host process of a personal host (spec 039), started by the launcher
// (`src/launcher/main.ts`) over an inherited IPC channel; every other class runs the LaunchPlan host.
// `HOST_CLASS=intake` (spec 041): the same personal host image and process, serving intake jobs only.
// Spec 021 AC18 (NFR-SEC-003): the suite before any class-specific start-up (keys, listeners, the launcher channel); step
// 4.3c part 1 refuses GULING_CRYPTO=sm (crypto.sm-not-enabled) for every runtime-host class.
const { suiteFromEnv } = await import('@guling/crypto');
try {
  suiteFromEnv(process.env);
} catch (error) {
  console.error(JSON.stringify({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', message: (error as Error).message }));
  process.exit(1);
}
if (process.env.HOST_CLASS === 'personal' || process.env.HOST_CLASS === 'personal-nonprod' || process.env.HOST_CLASS === 'intake') await import('./personal/main.ts');
else await import('./classic-main.ts');
