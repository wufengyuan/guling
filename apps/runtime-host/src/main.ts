#!/usr/bin/env node
// runtime-host entry. `HOST_CLASS=personal` is the host process of a personal host (spec 039), started by the launcher
// (`src/launcher/main.ts`) over an inherited IPC channel; every other class runs the LaunchPlan host.
// `HOST_CLASS=intake` (spec 041): the same personal host image and process, serving intake jobs only.
if (process.env.HOST_CLASS === 'personal' || process.env.HOST_CLASS === 'personal-nonprod' || process.env.HOST_CLASS === 'intake') await import('./personal/main.ts');
else await import('./classic-main.ts');
