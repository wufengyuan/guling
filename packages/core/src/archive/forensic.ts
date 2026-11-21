// Audit-scope forensic packages (spec 018 AC8, AC9): read in one REPEATABLE READ snapshot, sealed in memory, audited
// before release. Only audit rows (L2, entities as handles) — never session events or resolved handles.
import { INTL, type CryptoSuite } from '@guling/crypto';
import { canonicalJson, type AuditRow, type AuditSink, type Transactor } from '../audit.ts';
import { authorize, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import type { RateLimiter } from '../identity.ts';
import type { CheckpointKeysPort, StoredCheckpoint } from './ports.ts';

export const MAX_PACKAGE_PLAINTEXT = 64 * 1024 * 1024;
export const CASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

export interface ForensicSnapshot {
  tenantCode(): Promise<string>;
  /** Newest checkpoint seq, 0 when none. */
  latestSeq(): Promise<number>;
  /** Checkpoints [from, to] ascending. */
  checkpoints(from: number, to: number): Promise<StoredCheckpoint[]>;
  /** Rows (afterSeq, throughSeq] ascending (throughSeq undefined: to the end of the snapshot). */
  auditRows(afterSeq: number, throughSeq: number | undefined): AsyncIterable<AuditRow>;
}

export interface ForensicReader {
  /** One `REPEATABLE READ READ ONLY` transaction of the tenant. */
  inSnapshot<T>(tenantId: string, fn: (s: ForensicSnapshot) => Promise<T>): Promise<T>;
}

export interface ForensicExportRequest {
  fromCheckpoint?: number;
  toCheckpoint?: number;
  includeUnsignedTail?: boolean;
  caseRef: string;
  password: string;
}

export interface ForensicPackage {
  bytes: Buffer;
  /** Digest of the package file with the suite's hash (spec 021: sha256 under intl, sm3 under sm). */
  digest: { alg: 'sha256' | 'sm3'; hex: string };
  tenantCode: string;
  counts: { keys: number; checkpoints: number; audit: number; boundary: number; unsigned: number };
}

const INSTRUCTIONS = [
  '本文件为古灵审计取证包（审计范围，只含审计记录）。',
  '校验：node verify.ts <包文件> --password-file <口令文件> --trust <公钥指纹>[,<指纹>…] [--archive-dir <归档对象目录>]。',
  '公钥指纹必须取自医院合规登记，不得取自本包；包内公钥只作载体。',
  '退出码：0 通过；1 不一致、区间含断点或包内没有检查点；2 无法解密或格式错误；3 公钥未被信任；4 通过但含未签名尾部。',
  '不给 --archive-dir 时无法发现检查点表被截断。',
].join('');

const auditLine = (t: 'audit' | 'boundary', r: AuditRow) => canonicalJson({ t, seq: r.seq, atMicros: r.atMicros, type: r.type, actor: r.actor, target: r.target, payload: r.payload, alg: r.alg, prevHash: r.prevHash, hash: r.hash });

export class ForensicService {
  private readonly reader: ForensicReader;
  private readonly keys: CheckpointKeysPort;
  private readonly seal: (plaintext: Buffer, password: string) => Buffer;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly limiter: RateLimiter;
  private readonly maxPlaintext: number;
  private readonly running = new Set<string>();
  private readonly now: () => Date;
  private readonly suite: CryptoSuite;

  /** `suite` (spec 021 AC8): package format v1 (intl) or v2 (sm), the digest and the manifest's algorithm lists. */
  constructor(deps: { reader: ForensicReader; keys: CheckpointKeysPort; seal: (plaintext: Buffer, password: string) => Buffer; audit: AuditSink; tx: Transactor; limiter: RateLimiter; maxPlaintext?: number; now?: () => Date; suite?: CryptoSuite }) {
    this.suite = deps.suite ?? INTL;
    this.reader = deps.reader;
    this.keys = deps.keys;
    this.seal = deps.seal;
    this.audit = deps.audit;
    this.tx = deps.tx;
    this.limiter = deps.limiter;
    this.maxPlaintext = deps.maxPlaintext ?? MAX_PACKAGE_PLAINTEXT;
    this.now = deps.now ?? (() => new Date());
  }

  async export(p: Principal, req: ForensicExportRequest): Promise<ForensicPackage> {
    authorize(p, 'audit.export');
    if (!CASE_REF.test(req.caseRef)) throw new DomainError('invalid', '案件或工单编号格式不符');
    if (!/^[A-Z2-7]{26}$/.test(req.password)) throw new DomainError('invalid', '包口令格式不符（应为控制台生成的 26 位口令）');
    if (!this.limiter.take(p.memberId)) throw new DomainError('rate-limited', '导出过于频繁，请稍后再试');
    // One export per tenant and two overall at a time: each holds up to 64 MiB in memory.
    if (this.running.has(p.tenantId) || this.running.size >= 2) throw new DomainError('rate-limited', '已有取证包导出在进行，请稍后再试', { publicCode: 'export-in-progress' });
    this.running.add(p.tenantId);
    try {
      return await this.build(p, req);
    } finally {
      this.running.delete(p.tenantId);
    }
  }

  private async build(p: Principal, req: ForensicExportRequest): Promise<ForensicPackage> {
    const toLatest = req.toCheckpoint === undefined;
    const includeTail = req.includeUnsignedTail ?? toLatest;
    const from = req.fromCheckpoint ?? 0;
    const lines: string[] = [];
    let bytes = 0;
    const push = (line: string) => {
      bytes += Buffer.byteLength(line, 'utf8') + 1;
      if (bytes > this.maxPlaintext) throw new DomainError('too-large', '取证包超过 64 MiB，请缩小检查点区间', { publicCode: 'package-too-large' });
      lines.push(line);
    };
    const built = await this.reader.inSnapshot(p.tenantId, async (s) => {
      const latest = await s.latestSeq();
      const to = req.toCheckpoint ?? latest;
      if (req.toCheckpoint !== undefined && req.toCheckpoint > latest) throw new DomainError('invalid', '终点检查点不存在');
      if (from > 0 && (from > latest || from > to)) throw new DomainError('invalid', '检查点区间不存在或倒置');
      const start = from === 0 ? 1 : from;
      const cps = to >= start ? await s.checkpoints(start, to) : [];
      if (cps.length !== Math.max(0, to - start + 1)) throw new DomainError('unavailable', '检查点读取不完整，请稍后再试');
      const kids = [...new Set(cps.map((c) => c.kid))];
      const keyLines = kids.map((kid) => {
        const spki = this.keys.spki(kid);
        // The server lacks a public key the checkpoints name: refuse rather than ship an unverifiable package.
        if (spki === undefined) throw new DomainError('unavailable', '缺少检查点所用的审计公钥，未导出');
        const alg = this.keys.alg?.(kid) ?? 'Ed25519';
        return canonicalJson({ t: 'key', kid, alg, spki: spki.toString('base64') });
      });
      const anchor = from === 0 ? 0 : cps[0]!.auditSeq;
      const last = cps.at(-1)?.auditSeq ?? 0;
      const body: string[] = [];
      const counts = { keys: keyLines.length, checkpoints: cps.length, audit: 0, boundary: 0, unsigned: 0 };
      const auditAlgs = new Set<string>();
      const sigAlgs = new Set(cps.map((c) => this.keys.alg?.(c.kid) ?? 'Ed25519'));
      const add = (line: string) => {
        bytes += Buffer.byteLength(line, 'utf8') + 1;
        if (bytes > this.maxPlaintext) throw new DomainError('too-large', '取证包超过 64 MiB，请缩小检查点区间', { publicCode: 'package-too-large' });
        body.push(line);
      };
      for (const c of cps) add(canonicalJson({ t: 'checkpoint', body: c.body, signature: c.signature }));
      if (last > anchor) {
        for await (const r of s.auditRows(anchor, last)) {
          add(auditLine('audit', r));
          auditAlgs.add(r.alg);
          counts.audit++;
        }
      }
      if (includeTail) {
        for await (const r of s.auditRows(Math.max(last, anchor), undefined)) {
          add(auditLine('audit', r));
          auditAlgs.add(r.alg);
          counts.audit++;
          counts.unsigned++;
        }
      } else if (cps.length > 0) {
        for await (const r of s.auditRows(last, last + 1)) {
          add(auditLine('boundary', r));
          auditAlgs.add(r.alg);
          counts.boundary = 1;
        }
      }
      return { code: await s.tenantCode(), cps, keyLines, body, counts, toCheckpoint: cps.at(-1)?.seq ?? null, auditAlgs, sigAlgs };
    });
    const v2 = this.suite.packageFormat === 'guling-forensic-package-v2';
    // v2: the algorithms actually present, as sorted lists (spec 021 AC8); v1: the fixed v1 values.
    const algorithms = v2
      ? {
          auditHash: [...built.auditAlgs].toSorted().map((a) => `guling-audit-v1/${a}`),
          checkpointSignature: [...built.sigAlgs].toSorted(),
          kdf: 'pbkdf2-sm3',
          cipher: 'sm4-ctr-hmac-sm3',
        }
      : { auditHash: 'guling-audit-v1/sha256', checkpointSignature: 'Ed25519', kdf: 'scrypt', cipher: 'aes-256-gcm' };
    push(
      canonicalJson({
        t: 'manifest',
        format: v2 ? 'guling-forensic-v2' : 'guling-forensic-v1',
        tenantId: p.tenantId,
        tenantCode: built.code,
        scope: 'audit',
        fromCheckpoint: from,
        toCheckpoint: built.toCheckpoint,
        toLatest,
        includeUnsignedTail: includeTail,
        caseRef: req.caseRef,
        exportedBy: p.memberId,
        exportedAt: this.now().toISOString(),
        counts: built.counts,
        algorithms,
        instructions: INSTRUCTIONS,
      }),
    );
    for (const l of built.keyLines) push(l);
    lines.push(...built.body);
    lines.push(canonicalJson({ t: 'end', records: lines.length }));
    const sealed = this.seal(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), req.password);
    const digest = { alg: this.suite.hash.name, hex: this.suite.hash.hex(sealed) };
    // Audit first, release after: a failed audit write (503) means no package leaves the server.
    await this.tx.inTenant(p.tenantId, () =>
      Promise.resolve(
        this.audit.record({
          type: 'audit.forensic-exported',
          tenantId: p.tenantId,
          actor: p.memberId,
          target: p.tenantId,
          after: { scope: 'audit', fromCheckpoint: from, toCheckpoint: built.toCheckpoint, includeUnsignedTail: includeTail, counts: built.counts, caseRef: req.caseRef, [digest.alg]: digest.hex },
        }),
      ),
    );
    return { bytes: sealed, digest, tenantCode: built.code, counts: built.counts };
  }
}
