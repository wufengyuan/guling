// Spec 043 workbench fixtures (synthetic).
export const SESSION = '55555555-5555-4555-8555-555555555555';
export const DRAFT = '77777777-7777-4777-8777-777777777777';
export const DRAFT2 = '78787878-7878-4878-8878-787878787878';
export const VERSION_ID = '12121212-1212-4121-8121-121212121212';
export const TRIAL = '79797979-7979-4979-8979-797979797979';
export const ADMIN2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const draft = (over: Record<string, unknown> = {}) => ({ id: DRAFT, purpose: 'trial', state: 'ready', path: 'plugins/authored-echo', rootName: '@guling-e2e/authored-echo', rootVersion: '1.0.0', sha256: 'ab'.repeat(32), bytes: 2048, createdAt: '2026-11-19T00:00:00Z', ...over });
export const trialSet = (over: Record<string, unknown> = {}) => ({
  trials: [{ id: TRIAL, origin: 'draft', draftId: DRAFT, rootName: '@guling-e2e/authored-echo', rootVersion: '1.0.0', sha256: 'ab'.repeat(32), effective: false }],
  drafts: [draft(), draft({ id: DRAFT2, state: 'rejected', path: 'plugins/bad', rootName: undefined, sha256: 'cd'.repeat(32), codes: ['pack-forbidden-file'], details: ['plugins/bad/data.CSV'] })],
  pendingRestart: true,
  ...over,
});
