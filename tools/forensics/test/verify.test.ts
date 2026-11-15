import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditHash, type AuditRow, type CheckpointBody } from '@guling/core';
import { canonicalJson, checkNodeVersion, checkpointHash, eventsRoot, leafHash, parseCheckpointBody, run, segmentHash, sessionEventHash } from '../src/verify.ts';
import { PASSWORD, TENANT, finalize, makeWorld, newSigner, packageRecords, resign, seal, signBody, variant, writeArchive, type Rec } from './build-package.ts';

const TOOL = join(import.meta.dirname, '../src/verify.ts');
const dir = mkdtempSync(join(tmpdir(), 'guling-forensics-'));
const passwordFile = join(dir, 'password.txt');
writeFileSync(passwordFile, `${PASSWORD}\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
interface Result {
  code: number;
  out: string;
}

function exec(args: string[], cwd?: string): Promise<Result> {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });
}

/** Writes the package and runs the tool as a child process. */
function verify(file: Buffer, options: { trust?: string; archiveDir?: string; json?: boolean; password?: string; tool?: string } = {}): Promise<Result> {
  const path = join(dir, `p${++counter}.glpkg`);
  writeFileSync(path, file);
  let pw = passwordFile;
  if (options.password !== undefined) {
    pw = join(dir, `pw${counter}.txt`);
    writeFileSync(pw, options.password);
  }
  const args = [options.tool ?? TOOL, path, '--password-file', pw, '--trust', options.trust ?? world.signer.fingerprint];
  if (options.archiveDir !== undefined) args.push('--archive-dir', options.archiveDir);
  if (options.json === true) args.push('--json');
  return exec(args);
}

const again = (o: Record<string, unknown>) => parseCheckpointBody(canonicalJson(o));
const K = (purpose: 'columns' | 'handles', version: number, c = 'aa') => ({ alg: 1 as const, kcv: c.repeat(32), purpose, version });
const v2 = (body: CheckpointBody, keys: ReturnType<typeof K>[], extra: Record<string, unknown> = {}) =>
  Object.assign(body, { v: 2, keys, resolved: [], ...extra });
const json = (r: Result) => JSON.parse(r.out) as Record<string, any>;

// 3 daily checkpoints over rows 1..9 (3 per period), then 2 rows after the last cutoff.
const world = makeWorld();
const recordsOf = (o: Parameters<typeof packageRecords>[1] = {}) => packageRecords(world, o);
const cpRecord = (records: Rec[], seq: number) => records.filter((r) => r.t === 'checkpoint')[seq - 1]!;

describe('REQ-AUD-003 取证包校验工具：哈希规则（规格 018 AC3 / AC9）', { timeout: 60_000 }, () => {
  it('REQ-AUD-003 reproduces every known-answer vector in kat.json', () => {
    const kat = JSON.parse(readFileSync(join(import.meta.dirname, 'kat.json'), 'utf8')) as {
      input: { tenantId: string; sessionId: string; rows: { seq: string; atMicros: string; type: string; payloadText: string }[]; extraLeaves: string[] };
      rowHashes: string[];
      segmentHash: string;
      leaf: string;
      root: string;
      emptyRoot: string;
    };
    const { tenantId, sessionId, rows, extraLeaves } = kat.input;
    const rowHashes = rows.map((r) => sessionEventHash(tenantId, sessionId, r));
    expect(rowHashes).toEqual(kat.rowHashes);
    expect(segmentHash(rowHashes)).toBe(kat.segmentHash);
    const leaf = leafHash(tenantId, sessionId, 0, 2, kat.segmentHash);
    expect(leaf).toBe(kat.leaf);
    expect(eventsRoot([leaf, ...extraLeaves])).toBe(kat.root);
    expect(eventsRoot([])).toBe(kat.emptyRoot);
  });

  it('NFR-SEC-005 v2 vectors: guling-sessev-v2 row hashes over the base64 ciphertext (no line breaks), the v2 checkpoint body parses strictly', () => {
    const kat = JSON.parse(readFileSync(join(import.meta.dirname, 'kat.json'), 'utf8')) as {
      input: { tenantId: string; sessionId: string };
      v2: { input: { rows: { seq: string; atMicros: string; type: string; payloadB64: string }[] }; rowHashes: string[]; checkpointBody: string; checkpointHash: string };
    };
    const { tenantId, sessionId } = kat.input;
    expect(kat.v2.input.rows.map((r) => sessionEventHash(tenantId, sessionId, r))).toEqual(kat.v2.rowHashes);
    expect(kat.v2.input.rows.every((r) => !r.payloadB64.includes('\n'))).toBe(true);
    expect(() => sessionEventHash(tenantId, sessionId, { ...kat.v2.input.rows[0]!, payloadB64: `${kat.v2.input.rows[0]!.payloadB64.slice(0, 8)}\n${kat.v2.input.rows[0]!.payloadB64.slice(8)}` })).toThrow();
    const body = parseCheckpointBody(kat.v2.checkpointBody);
    expect(body?.v).toBe(2);
    expect(checkpointHash(kat.v2.checkpointBody)).toBe(kat.v2.checkpointHash);
    // Strict: unknown fields, v1 with keys, a dek ack in v1, keys out of order, a restored dek-gap are format errors.
    const raw = JSON.parse(kat.v2.checkpointBody) as Record<string, unknown>;
    expect(again({ ...raw, extra: 1 })).toBeUndefined();
    expect(again({ ...raw, v: 1 })).toBeUndefined();
    const { keys: _k, resolved: _r, ...v1Shape } = raw;
    expect(again({ ...v1Shape, v: 1 })).toBeUndefined(); // the dek ack and DEK break are v2-only
    expect(again({ ...raw, keys: [...(raw.keys as unknown[])].toReversed() })).toBeUndefined();
    expect(again({ ...raw, resolved: [{ dekPurpose: 'columns', dekVersion: 2, detectedAt: 3, how: 'restored', reason: 'dek-gap' }] })).toBeUndefined();
    expect(again({ ...raw, keys: [{ alg: 1, kcv: 'ab'.repeat(16), purpose: 'columns', version: 1 }] })).toBeUndefined(); // KCV must be 32 bytes
  });

  it('NFR-SEC-005 refuses Node below 24 (exit 2)', () => {
    expect(checkNodeVersion('24.0.0')).toBe(true);
    expect(checkNodeVersion('v24.12.0')).toBe(true);
    expect(checkNodeVersion('25.1.0')).toBe(true);
    expect(checkNodeVersion('23.11.0')).toBe(false);
    expect(checkNodeVersion('22.12.0')).toBe(false);
    expect(checkNodeVersion('garbage')).toBe(false);
    let out = '';
    const io = { stdout: (t: string) => void (out += t), stderr: (t: string) => void (out += t) };
    expect(run(['x.glpkg', '--password-file', 'p', '--trust', 'a'.repeat(64)], io, '22.12.0')).toBe(2);
    expect(out).toContain('需要 Node 24');
  });
});

describe.concurrent('REQ-AUD-003 取证包校验工具（规格 018 AC9）', { timeout: 120_000 }, () => {
  it('REQ-AUD-003 a complete package without tail passes (exit 0) and says it was not compared with the archive', async () => {
    const r = await verify(seal(recordsOf()));
    expect(r.code).toBe(0);
    expect(r.out).toContain('检查点：#1 至 #3，共 3 个');
    expect(r.out).toContain('审计行：9 条');
    expect(r.out).toContain('边界证据：无');
    expect(r.out).toContain('累计历史（检查点 #3）：断点 0，确认 0，最近确认的检查点 无');
    expect(r.out).toContain('未与归档副本比对，无法发现检查点表被截断');
    expect(r.out).not.toContain(PASSWORD);
  });

  it('REQ-AUD-003 a package without any checkpoint has no signed anchor: exit 1, not 4 (security review L5)', async () => {
    const r = await verify(seal(recordsOf({ to: 0, tail: true })), { json: true });
    expect(r.code).toBe(1);
    expect(JSON.stringify(json(r).firstFailure)).toContain('没有已签名的锚点');
  });

  it('REQ-AUD-003 a boundary record is reported separately and does not count as unsigned (exit 0)', async () => {
    const r = await verify(seal(recordsOf({ boundary: true })), { json: true });
    expect(r.code).toBe(0);
    const j = json(r);
    expect(j).toMatchObject({ exitCode: 0, checkpoints: { from: 1, to: 3 }, auditRows: 9, unsignedRows: 0, boundary: { source: 'boundary', seq: 10, ok: true }, lateSigned: [], acks: [], archive: { compared: false } });
    expect(j.history).toEqual({ breaks: 0, acks: 0, lastAckCheckpoint: null });
    expect(j.firstFailure).toBeUndefined();
  });

  it('REQ-AUD-003 a package from checkpoint k > 0 is anchored at its head', async () => {
    const r = await verify(seal(recordsOf({ from: 2, boundary: true })), { json: true });
    expect(r.code).toBe(0);
    expect(json(r)).toMatchObject({ checkpoints: { from: 2, to: 3 }, auditRows: 3, boundary: { ok: true } });
  });

  it('REQ-AUD-003 real unsigned tail rows give exit 4 and are counted', async () => {
    const r = await verify(seal(recordsOf({ tail: true })));
    expect(r.code).toBe(4);
    expect(r.out).toContain('以下 2 条未经签名');
    expect(r.out).toContain('边界证据：通过（未签名尾部首行');
  });

  it('REQ-AUD-003 a package without checkpoints: rows without a signed anchor give 1, nothing at all gives 1', async () => {
    const rowsOnly = await verify(seal(recordsOf({ to: 0, tail: true })));
    expect(rowsOnly.code).toBe(1);
    expect(rowsOnly.out).toContain('以下 11 条未经签名');
    const empty = finalize(recordsOf({ to: 0, tail: true }).filter((x) => x.t !== 'audit'));
    expect((await verify(seal(empty))).code).toBe(1);
  });

  it('REQ-AUD-003 a boundary row with a wrong prevHash or a time before the cutoff fails (exit 1)', async () => {
    const wrongPrev = recordsOf({ boundary: true });
    const b = wrongPrev.find((x) => x.t === 'boundary')!;
    b.prevHash = 'ab'.repeat(32);
    b.hash = auditHash(TENANT, b as unknown as AuditRow);
    const r1 = await verify(seal(wrongPrev));
    expect(r1.code).toBe(1);
    expect(r1.out).toContain('第一处不一致：boundary #10：prevHash');
    expect(r1.out).toContain('边界证据：⚠ 不通过');

    const early = recordsOf({ boundary: true });
    const e = early.find((x) => x.t === 'boundary')!;
    e.atMicros = (BigInt(Date.UTC(2026, 9, 4)) * 1000n - 1n).toString();
    e.hash = auditHash(TENANT, e as unknown as AuditRow);
    const r2 = await verify(seal(early), { json: true });
    expect(r2.code).toBe(1);
    expect(json(r2).firstFailure).toMatchObject({ record: 'checkpoint', seq: 3 });
    expect(json(r2).boundary).toMatchObject({ source: 'boundary', ok: false });
  });

  it('REQ-AUD-003 a broken checkpoint fails even when a later one acknowledged it; history and acks are flagged', async () => {
    const w = makeWorld({
      patch: (body) => {
        if (body.seq === 2) Object.assign(body, { status: 'broken', breaks: [{ detectedAt: 2, auditSeq: 5, reason: 'chain-mismatch' }] });
        if (body.seq === 3) body.acks = [{ ackId: '00000000-0000-4000-8000-0000000fac01', kind: 'chain', checkpointSeq: 2, rebaseSeq: 6, rebaseHead: 'cd'.repeat(32), hash: 'ef'.repeat(32) }];
      },
    });
    const r = await verify(seal(packageRecords(w)), { trust: w.signer.fingerprint });
    expect(r.code).toBe(1);
    expect(r.out).toContain('⚠ broken 检查点：#2');
    expect(r.out).toContain('累计历史（检查点 #3）：断点 ⚠ 1，确认 ⚠ 1，最近确认的检查点 ⚠ #3');
    expect(r.out).toContain('⚠ 检查点 #3 记录确认 00000000-0000-4000-8000-0000000fac01（chain');
    expect(r.out).toContain('第一处不一致：checkpoint #2：检查点状态为 broken');
  });

  it('REQ-AUD-003 a history that does not follow the accumulation rule fails', async () => {
    const records = recordsOf();
    resign(cpRecord(records, 3), world.signer, (b) => void (b.history = { breaks: 0, acks: 0, lastAckCheckpoint: 1 }));
    const r = await verify(seal(records));
    expect(r.code).toBe(1);
    expect(r.out).toContain('第一处不一致：checkpoint #3：累计历史 history 不符合累加规则');
  });

  // Spec 020 AC12: v1 → v2 in one package, keys per series, DEK breaks with resolved / history.

  it('REQ-AUD-003 v1 then v2 passes and prints the DEK versions; v2 then v1 fails (v must not go back)', async () => {
    const ok = makeWorld({ patch: (b) => void (b.seq >= 2 && v2(b, b.seq === 2 ? [K('columns', 1), K('handles', 1, 'bb')] : [K('columns', 2, 'cc')])) });
    const r = await verify(seal(packageRecords(ok)), { trust: ok.signer.fingerprint });
    expect(r.out).toContain('DEK 版本与 KCV：3 个');
    expect(r.out).toContain(`columns v2  alg 1  KCV ${'cc'.repeat(32)}  首次记录于检查点 #3`);
    expect(r.code).toBe(0);
    const back = makeWorld({ patch: (b) => void (b.seq === 2 && v2(b, [K('columns', 1)])) });
    const r2 = await verify(seal(packageRecords(back)), { trust: back.signer.fingerprint });
    expect(r2.code).toBe(1);
    expect(r2.out).toContain('第一处不一致：checkpoint #3：检查点格式版本回退（上一个为 v2）');
  });

  it('REQ-AUD-003 recorded DEK versions must follow on per series', async () => {
    const w = makeWorld({ patch: (b) => void (b.seq >= 2 && v2(b, b.seq === 2 ? [K('columns', 1)] : [K('columns', 3)])) });
    const r = await verify(seal(packageRecords(w)), { trust: w.signer.fingerprint });
    expect(r.code).toBe(1);
    expect(r.out).toContain('columns 系列记录的 DEK 版本不衔接（上一个记录到 1，本期从 3 开始）');
  });

  it('REQ-AUD-003 a DEK break repeats unchanged until resolved; a vanished break must be in resolved; ack resolutions need the dek ack', async () => {
    const brk = { auditSeq: 6, dekPurpose: 'columns', dekVersion: 1, detectedAt: 2, reason: 'dek-mismatch' };
    const ack = { ackId: '00000000-0000-4000-8000-0000000fac02', alg: 1, dekPurpose: 'columns', dekVersion: 1, hash: 'ef'.repeat(32), kcv: 'dd'.repeat(32), kind: 'dek' };
    const good = makeWorld({
      patch: (b) => {
        if (b.seq === 1) v2(b, [K('columns', 1)]);
        if (b.seq === 2) v2(b, [], { status: 'broken', breaks: [brk] });
        if (b.seq === 3) v2(b, [], { acks: [ack], resolved: [{ ackId: ack.ackId, dekPurpose: 'columns', dekVersion: 1, detectedAt: 2, how: 'ack', reason: 'dek-mismatch' }] });
      },
    });
    const r = await verify(seal(packageRecords(good)), { trust: good.signer.fingerprint });
    expect(r.code).toBe(1); // the broken checkpoint #2 still fails the range
    expect(r.out).toContain('第一处不一致：checkpoint #2：检查点状态为 broken（DEK columns:1 dek-mismatch）');
    expect(r.out).toContain('解决 DEK 断点 columns:1 dek-mismatch（检测于 #2，确认 00000000-0000-4000-8000-0000000fac02）');
    expect(r.out).toContain('累计历史（检查点 #3）：断点 ⚠ 1，确认 ⚠ 1');
    const vanished = makeWorld({
      patch: (b) => {
        if (b.seq === 1) v2(b, [K('columns', 1)]);
        if (b.seq === 2) v2(b, [], { status: 'broken', breaks: [brk] });
        if (b.seq === 3) v2(b, []);
      },
    });
    const reasons = async (w: ReturnType<typeof makeWorld>) => (json(await verify(seal(packageRecords(w)), { trust: w.signer.fingerprint, json: true })).failures as { seq: number; reason: string }[]).map((f) => `#${f.seq} ${f.reason}`);
    expect(await reasons(good)).toEqual(['#2 检查点状态为 broken（DEK columns:1 dek-mismatch）：区间跨越断点，即使之后已确认也不予通过']);
    expect(await reasons(vanished)).toContain('#3 消失的 DEK 断点与本期 resolved 不一致');
    const noAck = makeWorld({
      patch: (b) => {
        if (b.seq === 1) v2(b, [K('columns', 1)]);
        if (b.seq === 2) v2(b, [], { status: 'broken', breaks: [brk] });
        if (b.seq === 3) v2(b, [], { resolved: [{ ackId: ack.ackId, dekPurpose: 'columns', dekVersion: 1, detectedAt: 2, how: 'ack', reason: 'dek-mismatch' }] });
      },
    });
    expect(await reasons(noAck)).toContain('#3 DEK 断点 columns:1 记为已确认，本期却没有对应的 dek 确认');
    const changed = makeWorld({
      patch: (b) => {
        if (b.seq === 1) v2(b, [K('columns', 1)]);
        if (b.seq === 2) v2(b, [], { status: 'broken', breaks: [brk] });
        if (b.seq === 3) v2(b, [], { status: 'broken', breaks: [{ ...brk, auditSeq: 9 }] });
      },
    });
    expect(await reasons(changed)).toContain('#3 未解决的 DEK 断点 columns:1:dek-mismatch 没有原样重复');
  });

  it('REQ-AUD-003 a tampered audit row is located by type and seq', async () => {
    const records = recordsOf();
    records.find((x) => x.t === 'audit' && x.seq === 5)!.payload = '{"after":{"n":55},"before":null}';
    const r = await verify(seal(records));
    expect(r.code).toBe(1);
    expect(r.out).toContain('第一处不一致：audit #5：哈希复算不符');
  });

  it('REQ-AUD-003 a tampered checkpoint body is located by type and seq', async () => {
    const records = recordsOf();
    const cp = cpRecord(records, 2);
    cp.body = (cp.body as string).replace('"createdAt":"2026-10-03T00:10:00.000Z"', '"createdAt":"2026-10-03T00:11:00.000Z"');
    expect(cp.body).toContain('00:11:00');
    const r = await verify(seal(records));
    expect(r.code).toBe(1);
    expect(r.out).toContain('第一处不一致：checkpoint #2：签名无效');
  });

  it('REQ-AUD-003 a deleted middle checkpoint is detected', async () => {
    const all = recordsOf();
    const second = cpRecord(all, 2);
    const records = finalize(all.filter((x) => x !== second));
    expect(records.filter((x) => x.t === 'checkpoint')).toHaveLength(2);
    const r = await verify(seal(records), { json: true });
    expect(r.code).toBe(1);
    expect(json(r).firstFailure).toMatchObject({ record: 'checkpoint', seq: 3 });
    expect(json(r).firstFailure.reason).toContain('不连续');
  });

  it('REQ-AUD-003 a truncated file is refused (exit 2); an `end` or counts mismatch is an inconsistency (exit 1)', async () => {
    const file = seal(recordsOf());
    const truncated = await verify(file.subarray(0, file.length - 40));
    expect(truncated.code).toBe(2);
    expect(truncated.out).toContain('无法解密');

    const endWrong = recordsOf();
    endWrong.at(-1)!.records = (endWrong.at(-1)!.records as number) + 1;
    const r = await verify(seal(endWrong));
    expect(r.code).toBe(1);
    expect(r.out).toContain('第一处不一致：end：');

    const countsWrong = recordsOf();
    (countsWrong[0]!.counts as Record<string, number>).audit = 8;
    const c = await verify(seal(countsWrong));
    expect(c.code).toBe(1);
    expect(c.out).toContain('counts.audit');
  });

  it('NFR-SEC-005 a wrong password is refused (exit 2) and no password is ever printed', async () => {
    const wrong = 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ';
    const r = await verify(seal(recordsOf()), { password: `${wrong}\n` });
    expect(r.code).toBe(2);
    expect(r.out).toContain('无法解密');
    expect(r.out).not.toContain(wrong);
    expect(r.out).not.toContain(PASSWORD);
  });

  it('NFR-SEC-005 a fingerprint not in --trust gives exit 3 and names the checkpoint', async () => {
    const r = await verify(seal(recordsOf()), { trust: 'AB'.repeat(32) });
    expect(r.code).toBe(3);
    expect(r.out).toContain(`⚠ 未受信任：检查点 #1 的公钥 kid ${world.signer.kid}`);
  });

  it('NFR-SEC-005 a package re-signed throughout by another key is untrusted (exit 3)', async () => {
    const forged = makeWorld({ signer: newSigner() });
    const r = await verify(seal(packageRecords(forged)), { trust: world.signer.fingerprint, json: true });
    expect(r.code).toBe(3);
    expect(json(r).untrusted).toHaveLength(3);
  });

  it('NFR-SEC-005 a duplicate kid is a format error (exit 2)', async () => {
    const records = recordsOf();
    records.splice(1, 0, { ...records[1]! });
    const r = await verify(seal(finalize(records)));
    expect(r.code).toBe(2);
    expect(r.out).toContain('重复的 kid');
  });

  it('NFR-SEC-005 a validly signed but non-canonical checkpoint body is a format error (exit 2)', async () => {
    const records = recordsOf();
    const cp = cpRecord(records, 2);
    const pretty = JSON.stringify(JSON.parse(cp.body as string), null, 1);
    cp.body = pretty;
    cp.signature = signBody(world.signer, pretty);
    const r = await verify(seal(records));
    expect(r.code).toBe(2);
    expect(r.out).toContain('检查点正文不是规范格式');
  });

  it('NFR-SEC-005 a header with other scrypt parameters is refused before decryption (exit 2)', async () => {
    const file = seal(recordsOf());
    const nl = file.indexOf(0x0a);
    const header = file.subarray(0, nl).toString('utf8').replace('"N":32768', '"N":16384');
    const r = await verify(Buffer.concat([Buffer.from(header), file.subarray(nl)]));
    expect(r.code).toBe(2);
    expect(r.out).toContain('密钥派生参数不是固定值');
  });

  it('NFR-SEC-005 an over-long line, an unknown record type and a session-scope type are format errors (exit 2)', async () => {
    const long = recordsOf();
    long.find((x) => x.t === 'audit')!.payload = 'x'.repeat(1024 * 1024 + 1);
    const r1 = await verify(seal(long));
    expect(r1.code).toBe(2);
    expect(r1.out).toContain('超过 1 MiB');

    const unknown = recordsOf();
    unknown.splice(-1, 0, { t: 'note', text: '合成' });
    const r2 = await verify(seal(finalize(unknown)));
    expect(r2.code).toBe(2);
    expect(r2.out).toContain('未知记录类型 "note"');

    const session = recordsOf();
    session.splice(-1, 0, { t: 'leaves', leaves: [] });
    const r3 = await verify(seal(finalize(session)));
    expect(r3.code).toBe(2);
    expect(r3.out).toContain('会话范围');

    const extraField = recordsOf();
    extraField.find((x) => x.t === 'audit')!.extra = 1;
    expect((await verify(seal(extraField))).code).toBe(2);
  });

  it('REQ-AUD-003 a head row at or after the cutoff, or an uncovered row before it, fails (exit 1)', async () => {
    // Checkpoint 2 cutoff moved to 02:30 on its day: row 6 (03:00) is covered but not before the cutoff.
    const late = makeWorld({ patch: (b) => void (b.seq === 2 && (b.cutoff = '2026-10-02T02:30:00.000Z')) });
    const r1 = await verify(seal(packageRecords(late)), { trust: late.signer.fingerprint });
    expect(r1.code).toBe(1);
    expect(r1.out).toContain('第一处不一致：checkpoint #2：审计行 #6 的时间不早于截止时间');
    // Checkpoint 2 cutoff moved to 01:30 the next day: row 7 (01:00) precedes it but is left out.
    const early = makeWorld({ patch: (b) => void (b.seq === 2 && (b.cutoff = '2026-10-03T01:30:00.000Z')) });
    const r2 = await verify(seal(packageRecords(early)), { trust: early.signer.fingerprint });
    expect(r2.code).toBe(1);
    expect(r2.out).toContain('第一处不一致：checkpoint #2：审计行 #7 早于截止时间');
  });

  it('REQ-AUD-003 late-signed checkpoints and wide cutoff gaps are flagged without failing', async () => {
    const w = makeWorld({
      patch: (b) => {
        if (b.seq === 2) b.createdAt = '2026-10-04T06:00:00.000Z';
        if (b.seq === 3) b.cutoff = '2026-10-05T00:00:00.000Z';
      },
    });
    const text = await verify(seal(packageRecords(w)), { trust: w.signer.fingerprint });
    expect(text.code).toBe(0);
    expect(text.out).toContain('⚠ 迟签：检查点 #2');
    expect(text.out).toContain('检查点 #2 与 #3 的截止时间相隔 48 小时');
    const j = json(await verify(seal(packageRecords(w)), { trust: w.signer.fingerprint, json: true }));
    expect(j.lateSigned).toEqual([{ seq: 2, cutoff: '2026-10-03T00:00:00.000Z', createdAt: '2026-10-04T06:00:00.000Z', hours: 30 }]);
    expect(j.cutoffGaps).toEqual([{ from: 2, to: 3, hours: 48 }]);
  });

  it('REQ-AUD-003 --archive-dir: identical archive bodies pass; unrecognised files are ignored', async () => {
    const archive = join(dir, 'archive-same');
    writeArchive(archive, world, [1, 2, 3].map((seq) => ({ seq, version: `v${seq}` })));
    writeFileSync(join(archive, 'notes.txt'), 'x');
    const r = await verify(seal(recordsOf()), { archiveDir: archive, json: true });
    expect(r.code).toBe(0);
    expect(json(r).archive).toMatchObject({ compared: true, files: 3, matched: [1, 2, 3], missing: [], newer: [] });
    expect(json(r).archive.ignored[0]).toContain('notes.txt');
    const text = await verify(seal(recordsOf()), { archiveDir: archive });
    expect(text.out).toContain('归档比对：已与归档副本比对');
    expect(text.out).not.toContain('未与归档副本比对');
  });

  it('REQ-AUD-003 --archive-dir: a byte-different body or two bodies for one seq fail (exit 1)', async () => {
    const differ = join(dir, 'archive-differ');
    writeArchive(differ, world, [{ seq: 1, version: 'a' }, { seq: 2, version: 'a', checkpoint: variant(world, 2) }, { seq: 3, version: 'a' }]);
    const r1 = await verify(seal(recordsOf()), { archiveDir: differ });
    expect(r1.code).toBe(1);
    expect(r1.out).toContain('第一处不一致：checkpoint #2：与归档副本逐字节不同');

    const forked = join(dir, 'archive-forked');
    writeArchive(forked, world, [{ seq: 1, version: 'a' }, { seq: 2, version: 'a' }, { seq: 2, version: 'b', checkpoint: variant(world, 2) }, { seq: 3, version: 'a' }]);
    const r2 = await verify(seal(recordsOf()), { archiveDir: forked });
    expect(r2.code).toBe(1);
    expect(r2.out).toContain('第一处不一致：checkpoint #2：归档中检查点 #2 有 2 个不同正文');
  });

  it('REQ-AUD-003 --archive-dir: newer archive checkpoints fail when the package claims the latest, else are reported', async () => {
    const archive = join(dir, 'archive-newer');
    writeArchive(archive, world, [1, 2, 3].map((seq) => ({ seq, version: 'v' })));
    const claimed = await verify(seal(recordsOf({ to: 2, toLatest: true })), { archiveDir: archive });
    expect(claimed.code).toBe(1);
    expect(claimed.out).toContain('第一处不一致：checkpoint #3：归档中有比包更新的检查点：检查点表可能被截断');
    const ranged = await verify(seal(recordsOf({ to: 2, toLatest: false })), { archiveDir: archive, json: true });
    expect(ranged.code).toBe(0);
    expect(json(ranged).archive).toMatchObject({ newer: [3], matched: [1, 2] });

    const partial = join(dir, 'archive-partial');
    writeArchive(partial, world, [1, 2].map((seq) => ({ seq, version: 'v' })));
    const missing = await verify(seal(recordsOf()), { archiveDir: partial, json: true });
    expect(missing.code).toBe(0);
    expect(json(missing).archive.missing).toEqual([3]);
  });

  it('NFR-SEC-005 verify.ts copied alone into an empty directory still runs', async () => {
    const lone = mkdtempSync(join(tmpdir(), 'guling-verify-alone-'));
    try {
      const copy = join(lone, 'verify.ts');
      copyFileSync(TOOL, copy);
      const r = await verify(seal(recordsOf({ boundary: true })), { tool: copy });
      expect(r.out).toContain('结论：退出码 0');
      expect(r.code).toBe(0);
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });

  it('NFR-SEC-005 missing arguments or a malformed fingerprint print the usage (exit 2)', async () => {
    const missing = await exec([TOOL, join(dir, 'none.glpkg')]);
    expect(missing.code).toBe(2);
    expect(missing.out).toContain('用法');
    const bad = await exec([TOOL, join(dir, 'none.glpkg'), '--password-file', passwordFile, '--trust', 'abc', '--json']);
    expect(bad.code).toBe(2);
    expect(json(bad)).toMatchObject({ exitCode: 2 });
  });
});
