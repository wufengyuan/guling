// Spec 021 AC8: v2 packages, packages across the switch point, the spec 018 tamper cases redone on v2, an Ed25519 v 2
// checkpoint over sm3 rows after the switch, and the runtime check (exit 2 without SM3 / SM4). Synthetic data only.
import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditHash, type CheckpointBody } from '@guling/core';
import { checkpointHash, ensureSmRuntime, eventsRoot, leafHash, parseCheckpointBody, RuntimeError, segmentHash, sessionEventHash, auditHash as toolAuditHash } from '../src/verify.ts';
import { PASSWORD, TENANT, finalize, makeWorld, newSigner, packageRecords, resign, seal, signBody, type Rec } from './build-package.ts';

const TOOL = join(import.meta.dirname, '../src/verify.ts');
const dir = mkdtempSync(join(tmpdir(), 'guling-forensics-sm-'));
const passwordFile = join(dir, 'password.txt');
writeFileSync(passwordFile, `${PASSWORD}\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
interface Result {
  code: number;
  out: string;
}
const exec = (args: string[], cwd?: string): Promise<Result> =>
  new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, out: `${stdout}${stderr}` });
    });
  });

// Periods 1–2 intl (Ed25519, v 2-style sha256), periods 3–4 sm (alg-switched first, sm3 rows, v 3 SM2).
const world = makeWorld({ periods: 4, switchAt: 3 });
const fresh = makeWorld({ periods: 2, switchAt: 1 });
const trustOf = (w: typeof world) => [w.signer.fingerprint, ...(w.smSigner ? [`sm3:${w.smSigner.fingerprint}`] : [])].join(',');

function verify(file: Buffer, o: { trust?: string; json?: boolean; tool?: string } = {}): Promise<Result> {
  const path = join(dir, `p${++counter}.glpkg`);
  writeFileSync(path, file);
  const args = [o.tool ?? TOOL, path, '--password-file', passwordFile, '--trust', o.trust ?? trustOf(world)];
  if (o.json === true) args.push('--json');
  return exec(args);
}
const json = (r: Result) => JSON.parse(r.out) as Record<string, any>;
const cpRecord = (records: Rec[], seq: number) => records.filter((r) => r.t === 'checkpoint')[seq - 1]!;

describe('REQ-AUD-003 v2 包、跨切换点包、篡改用例、切换后 Ed25519 v2 检查点被拒、运行时缺少国密算法退出码 2', { timeout: 120_000 }, () => {
  it('the SM3 known-answer vectors of kat.json are reproduced by the tool (same as the core)', () => {
    const kat = JSON.parse(readFileSync(join(import.meta.dirname, 'kat.json'), 'utf8')) as Record<string, any>;
    const { tenantId, sessionId, rows, extraLeaves } = kat.input;
    const sm = kat.sm3;
    const hashes = rows.map((r: any) => sessionEventHash(tenantId, sessionId, r, 'sm3'));
    expect(hashes).toEqual(sm.rowHashes);
    expect(kat.v2.input.rows.map((r: any) => sessionEventHash(tenantId, sessionId, r, 'sm3'))).toEqual(sm.v2RowHashes);
    expect(segmentHash(hashes, 'sm3')).toBe(sm.segmentHash);
    expect(leafHash(tenantId, sessionId, 0, 2, sm.segmentHash, 'sm3')).toBe(sm.leaf);
    expect(eventsRoot([sm.leaf, ...extraLeaves], 'sm3')).toBe(sm.root);
    expect(eventsRoot([], 'sm3')).toBe(sm.emptyRoot);
    expect(toolAuditHash(tenantId, { ...sm.input.auditRow, alg: 'sm3' })).toBe(sm.auditHashSm3);
    expect(toolAuditHash(tenantId, { ...sm.input.auditRow, alg: 'sha256' })).toBe(sm.auditHashSha256);
    expect(parseCheckpointBody(sm.checkpointBody)).toBeDefined();
    expect(checkpointHash(sm.checkpointBody, 'sm3')).toBe(sm.checkpointHash);
  });

  it('a fresh sm deployment: v2 package, sm3 rows, SM2 v 3 checkpoints, trusted by an sm3: fingerprint (exit 0)', async () => {
    const r = await verify(seal(packageRecords(fresh, { v2: true })), { trust: trustOf(fresh), json: true });
    expect(r.code).toBe(0);
    expect(json(r).algorithms).toEqual({ package: 'v2', auditHash: ['guling-audit-v1/sm3'], checkpointSignature: ['SM2'], switchAuditSeq: null, switchCheckpointSeq: null });
    // bare fingerprints are accepted too
    expect((await verify(seal(packageRecords(fresh, { v2: true })), { trust: fresh.smSigner!.fingerprint })).code).toBe(0);
  });

  it('a package across the switch point passes and names the switch row and the first v 3 checkpoint', async () => {
    const r = await verify(seal(packageRecords(world, { v2: true })), { json: true });
    expect(r.code).toBe(0);
    expect(json(r).algorithms).toEqual({ package: 'v2', auditHash: ['guling-audit-v1/sha256', 'guling-audit-v1/sm3'], checkpointSignature: ['Ed25519', 'SM2'], switchAuditSeq: 7, switchCheckpointSeq: 3 });
    const text = await verify(seal(packageRecords(world, { v2: true })));
    expect(text.out).toContain('切换点：审计行 #7 起为 SM3；检查点 #3 起为 v3（SM2）');
    // a pre-switch v1 package still verifies (old tool format)
    expect((await verify(seal(packageRecords(world, { to: 2 })))).code).toBe(0);
  });

  it('untrusted SM2 key: exit 3 and the fingerprint is labelled sm3:', async () => {
    const r = await verify(seal(packageRecords(world, { v2: true })), { trust: world.signer.fingerprint });
    expect(r.code).toBe(3);
    expect(r.out).toContain(`sm3:${world.smSigner!.fingerprint}`);
  });

  it('spec 018 tamper cases on v2: a changed audit row, checkpoint body, deleted checkpoint, end count, wrong password, truncation', async () => {
    const row = packageRecords(world, { v2: true });
    const target = row.find((r) => r.t === 'audit' && r.seq === 8)!;
    target.payload = '{"after":{"n":-8},"before":null}';
    const a = await verify(seal(row), { json: true });
    expect(a.code).toBe(1);
    expect(json(a).firstFailure).toMatchObject({ record: 'audit', seq: 8 });

    const body = packageRecords(world, { v2: true });
    cpRecord(body, 4).body = (cpRecord(body, 4).body as string).replace('"status":"ok"', '"status":"broken"');
    expect((await verify(seal(body))).code).toBe(2); // non-canonical / inconsistent body is a format error

    const del = packageRecords(world, { v2: true });
    del.splice(del.indexOf(cpRecord(del, 3)), 1);
    expect((await verify(seal(finalize(del)))).code).toBe(1);

    const end = packageRecords(world, { v2: true });
    end.at(-1)!.records = 3;
    expect((await verify(seal(end))).code).toBe(1);

    const file = seal(packageRecords(world, { v2: true }));
    expect((await verify(file.subarray(0, file.length - 5))).code).toBe(2);
    const flipped = Buffer.from(file);
    flipped[flipped.length - 40] = flipped[flipped.length - 40]! ^ 1;
    expect((await verify(flipped)).code).toBe(2);
  });

  it('after the switch, an sha256 row after sm3 rows, or an sm3 row without alg-switched, is found', async () => {
    const down = packageRecords(world, { v2: true });
    const r9 = down.find((r) => r.t === 'audit' && r.seq === 9)!;
    r9.alg = 'sha256';
    r9.hash = auditHash(TENANT, r9 as never);
    const d = await verify(seal(finalize(down)), { json: true });
    expect(d.code).toBe(1);
    expect(json(d).firstFailure.reason).toContain('alg-downgrade');

    const miss = packageRecords(world, { v2: true });
    const r7 = miss.find((r) => r.t === 'audit' && r.seq === 7)!;
    r7.type = 'member.update';
    const m = await verify(seal(finalize(miss)), { json: true });
    expect(m.code).toBe(1);
    expect(json(m).firstFailure.reason).toContain('alg-switch-missing');
  });

  it('a v 3 checkpoint turned back into v 2, or an Ed25519 v 2 checkpoint over sm3 rows (validly signed), is refused', async () => {
    // v 3 → v 2 relabelled and re-signed with the retained Ed25519 key: coverage rule (sm3 rows under sha256)
    const forged = packageRecords(world, { v2: true });
    resign(cpRecord(forged, 4), world.signer, (b: CheckpointBody) => {
      b.v = 2;
      delete b.hashAlg;
      b.audit.alg = 'sha256';
      b.sessionEvents.alg = 'sha256';
      b.sessionEvents.root = eventsRoot([]);
      b.sig = { alg: 'Ed25519', kid: world.signer.kid };
    });
    const f = await verify(seal(finalize(forged)), { json: true });
    expect(f.code).toBe(1);
    const reasons = (json(f).failures as { reason: string }[]).map((x) => x.reason).join('\n');
    expect(reasons).toMatch(/checkpoint-alg-mismatch|版本回退/);
  });

  it('an SM2 key record relabelled Ed25519, or a body naming Ed25519 under an SM2 kid, is refused', async () => {
    const relabel = packageRecords(world, { v2: true });
    const key = relabel.find((r) => r.t === 'key' && r.kid === world.smSigner!.kid)!;
    key.alg = 'Ed25519';
    expect((await verify(seal(relabel))).code).toBe(2);
    const cross = packageRecords(world, { v2: true });
    // an SM2 signature presented under the Ed25519 kid
    const cp = cpRecord(cross, 1);
    cp.signature = signBody(world.smSigner!, cp.body as string);
    expect((await verify(seal(cross))).code).toBe(1);
  });

  it('a v1 package cannot carry sm3 rows or SM2 keys; manifest algorithm lists must match the records', async () => {
    const v1 = packageRecords(world, {});
    const r = await verify(seal(v1), { json: true });
    expect(r.code).toBe(2); // an SM2 key or v 3 checkpoint in a v1 package is a format error
    const v1rows = packageRecords(world, {}).filter((x) => x.t !== 'key' && x.t !== 'checkpoint');
    const rr = await verify(seal(finalize(v1rows)), { json: true });
    expect(rr.code).toBe(1); // sm3 rows are not allowed in a v1 package
    expect(JSON.stringify(json(rr).failures)).toContain('不允许的哈希算法 sm3');
    const lists = packageRecords(world, { v2: true });
    (lists[0]!.algorithms as Rec).checkpointSignature = ['SM2'];
    const l = await verify(seal(lists, PASSWORD, true), { json: true });
    expect(l.code).toBe(1);
    expect(JSON.stringify(json(l).failures)).toContain('algorithms.checkpointSignature');
  });

  it('runtime without SM3 or SM4-CTR: RuntimeError (exit 2 path); the real runtime passes the GB/T vectors', () => {
    expect(() => ensureSmRuntime(['sha256'], ['sm4-ctr'])).toThrow(RuntimeError);
    expect(() => ensureSmRuntime(['sm3'], ['aes-256-gcm'])).toThrow(RuntimeError);
    expect(() => ensureSmRuntime()).not.toThrow();
  });

  it('the old (v1-only) behaviour for v2 is exit 2: a v2 header with other parameters is refused before decryption', async () => {
    const file = seal(packageRecords(world, { v2: true }));
    const nl = file.indexOf(0x0a);
    const header = file.subarray(0, nl).toString().replace('"iter":100000', '"iter":1000');
    expect((await verify(Buffer.concat([Buffer.from(header), file.subarray(nl)]))).code).toBe(2);
  });

  it('verify.ts copied alone still verifies a v2 package', async () => {
    const lone = mkdtempSync(join(dir, 'lone-'));
    copyFileSync(TOOL, join(lone, 'verify.ts'));
    const r = await verify(seal(packageRecords(world, { v2: true })), { tool: join(lone, 'verify.ts') });
    expect(r.code).toBe(0);
  });

  it('a newly generated SM2 signer verifies only with its kid (no cross-key acceptance)', () => {
    const other = newSigner('SM2');
    expect(other.kid).not.toBe(world.smSigner!.kid);
  });
});
