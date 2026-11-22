// Spec 023 AC18 (security review M3): a test-only recorder for the leak run of the isolation profile — the data plane's
// personal-MCP response bodies sent to the relay, and the model gateway's inbound requests before EgressGuard. It can be
// enabled only in the local compose form (GULING_DEPLOYMENT=compose-dev), never under NODE_ENV=production, with the
// isolation-only value `GULING_TEST_RECORDER=isolation` and a file under /run/guling-record/. Any other non-empty setting
// refuses to start (fail closed: a misconfigured production can never record bodies).
export const TEST_RECORDER_DIR = '/run/guling-record/';

export function testRecorderFile(env: Record<string, string | undefined>): string | undefined {
  const flag = env.GULING_TEST_RECORDER;
  if (flag === undefined || flag === '') return undefined;
  const file = env.GULING_TEST_RECORDER_FILE ?? '';
  if (flag !== 'isolation' || env.GULING_DEPLOYMENT !== 'compose-dev' || env.NODE_ENV === 'production' || !file.startsWith(TEST_RECORDER_DIR) || file.includes('..')) {
    throw new Error('GULING_TEST_RECORDER is only allowed in the compose-dev isolation profile (GULING_TEST_RECORDER=isolation, GULING_DEPLOYMENT=compose-dev, file under /run/guling-record/)');
  }
  return file;
}
