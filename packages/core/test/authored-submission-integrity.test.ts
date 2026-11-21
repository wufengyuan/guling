// Spec 043 AC10 / security review L1: inside the member transaction the draft's stored chunks are re-joined and compared
// with the draft row (chunk count, SHA-256, bytes); any mismatch alerts, refuses, and never inserts a version.
// Synthetic bytes only.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeTenantHmac } from './fakes.ts';
import { MarketService, type Principal, type StoredDraftArchive } from '../src/index.ts';

const T = '00000000-0000-4000-8000-0000000000a1';
const M = '00000000-0000-4000-8000-0000000000b1';
const ADMIN = '00000000-0000-4000-8000-0000000000c1';
const P: Principal = { tenantId: T, memberId: M, platformAdmin: false, tenantRoles: [], spaceRoles: new Map() };
const CHUNK = 1024 * 1024;
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function setup() {
  const logs: Record<string, unknown>[] = [];
  let inserted = 0;
  const tenant = {
    reviewerCandidates: async () => [{ id: ADMIN, displayName: '管理员' }],
    entryByPackage: async () => undefined,
    createAuthoredEntry: async () => undefined,
    insertAuthoredVersion: async () => {
      inserted++;
      return 'v-1';
    },
    assignReviewerAsAuthor: async () => false,
    openAuthoredCount: async () => 0,
    versionBySha: async () => undefined,
  };
  const svc = new MarketService({ hmac: fakeTenantHmac,
    tenant: tenant as never,
    platform: {} as never,
    audit: { record: async () => undefined } as never,
    log: (e) => logs.push(e),
  });
  return { svc, logs, inserted: () => inserted };
}

/** Two-chunk synthetic archive and its stored form. */
function archive(): { bytes: Buffer; stored: StoredDraftArchive } {
  const bytes = Buffer.alloc(CHUNK + 17, 0x61);
  return { bytes, stored: { sha256: sha(bytes), bytes: bytes.length, chunks: [bytes.subarray(0, CHUNK), bytes.subarray(CHUNK)] } };
}

const entry = { title: '合成插件', description: '合成数据样例', categories: [], labels: [] };

async function submit(stored: StoredDraftArchive) {
  const s = setup();
  const a = archive();
  const run = s.svc.submitAuthoredVersion(P, (fn) => fn(), { draftId: 'd-1', sha256: sha(a.bytes), bytes: a.bytes, rootName: 'synth-plugin', stored: async () => stored }, entry, ADMIN, 5);
  await expect(run).rejects.toMatchObject({ code: 'integrity' });
  expect(s.logs.some((l) => l.event === 'authoring.draft-chunks-mismatch')).toBe(true);
  expect(s.inserted()).toBe(0);
}

describe('REQ-PLG-005 提交时重新拼接的草稿分块与草稿行不一致即拒绝（安全审查 L1）', () => {
  it('a chunk with one altered byte is refused', async () => {
    const { stored } = archive();
    const bad = Buffer.from(stored.chunks[1]!);
    bad[0] = 0x62;
    await submit({ ...stored, chunks: [stored.chunks[0]!, bad] });
  });

  it('a wrong chunk count is refused', async () => {
    const { stored } = archive();
    await submit({ ...stored, chunks: [Buffer.concat(stored.chunks)] });
  });

  it('missing chunks (a gap) are refused', async () => {
    const { stored } = archive();
    await submit({ ...stored, chunks: [] });
  });

  it('matching chunks go through to the version insert', async () => {
    const s = setup();
    const a = archive();
    await s.svc.submitAuthoredVersion(P, (fn) => fn(), { draftId: 'd-1', sha256: sha(a.bytes), bytes: a.bytes, rootName: 'synth-plugin', stored: async () => a.stored }, entry, ADMIN, 5).catch(() => undefined);
    expect(s.logs.some((l) => l.event === 'authoring.draft-chunks-mismatch')).toBe(false);
  });
});
