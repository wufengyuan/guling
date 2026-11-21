// Egress rule worker (spec 022 AC9): judges the strings the main thread could not take from the rule cache when there
// are more than 64 Ki characters of them. Same compiled formats as the main thread (IDENTIFIER_FORMATS, passed in).
import { parentPort, workerData } from 'node:worker_threads';
import { compileFormats, scanText } from '@guling/core';

const formats = compileFormats((workerData as { formats: unknown }).formats);
parentPort!.on('message', (m: { id: number; texts: string[] }) => {
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- node:worker_threads port, not window.postMessage
  parentPort!.postMessage({ id: m.id, results: m.texts.map((t) => scanText(t, formats)) });
});
