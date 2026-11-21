// Test worker for scan-pool.test.ts: behaves like the scan worker except on marker texts (hang, slow, throw, exit,
// messageerror). No identifiers are scanned: every result is empty.
import { parentPort } from 'node:worker_threads';

parentPort!.on('message', (m: { id: number; texts: string[] }) => {
  const t = m.texts[0];
  if (t === 'hang') {
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      // busy: only terminate() ends this
    }
  }
  if (t === 'slow') {
    const end = Date.now() + 300;
    while (Date.now() < end) {
      // busy for a while, then answer
    }
  }
  if (t === 'throw') throw new Error('worker failure');
  if (t === 'exit') process.exit(3);
  // 'messageerror': the test raises the event on the main side's Worker object while this one waits.
  if (t === 'messageerror') return;
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- node:worker_threads port, not window.postMessage
  parentPort!.postMessage({ id: m.id, results: m.texts.map(() => []) });
});
