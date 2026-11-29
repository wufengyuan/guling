// Intake worker (spec 041 design 1 / 4, AC5–AC11): claims `checking` versions, runs the intake host's sandboxes (scan,
// vuln, reference) and decides. Host side it only hashes, slices by the reported offsets and validates; the archive is
// never unpacked here. Every result commits with its audit row; the conflict check and the state change share one
// transaction under the conflict lock (AC6). A malformed report or a crash recycles the intake host (R121); results of
// jobs still running on a recycled host are discarded and re-queued.
import { createHash, randomUUID } from 'node:crypto';
import { INTL, type CryptoSuite } from '@guling/crypto';
import { KernelProfile, PACKAGE_VIEW_URL, type CompositionPolicy, type KernelAdapter, type KernelRow, type McpServerDef } from '@guling/kernel-port';
import { dataIntakeProblems, decideDataIntake, isDeclarationRefusal, parseDataDeclaration, type DataDeclaration } from '../data-plugins/declaration.ts';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { kernelScopeContent, ownPackagesOf, restrictedRowsOf } from '../dsh-plugins/preparation.ts';
import type { Clock } from '../clock.ts';
import { compileFormats, scanRequest } from '../egress-guard.ts';
import { sensitiveFindings } from '../workspace.ts';
import { lockOrder } from './conflicts.ts';
import { checkPng, checkSvg, ICON_MAX_BYTES, svgScanText, validateSanitizedMarkdown } from './display.ts';
import { decideIntake, detailSha256 } from './intake-decision.ts';
import { IntakeHostError, type ClaimedVersion, type FileItem, type IntakeHost, type IntakeRepository, type IntakeResult, type PendingIntake, type ReferenceRows, type StoredPackage } from './ports.ts';
import { parseIntakeReport, ReportInvalid } from './report-schema.ts';
import { buildSbom, vulnerabilitiesFrom } from './sbom.ts';
import type { IntakeReport, Vulnerability } from './types.ts';

export const REFERENCE_POLICIES: CompositionPolicy[] = ['personal', 'personal-no-local-tools', 'authoring'];
/**
 * Spec 045 (security review M1): the policies recorded for one kernel version. `authoring` only where the dialect has an
 * authoring plan (`capabilities.authoringComposition`); a version without it records no authoring rows, and its archives
 * are left out of authoring instances as `reference-missing` (never compared against personal rows).
 */
export const referencePoliciesFor = (adapter: Pick<KernelAdapter, 'capabilities'>): CompositionPolicy[] =>
  REFERENCE_POLICIES.filter((p) => p !== 'authoring' || adapter.capabilities.authoringComposition);
const VIEW_REGISTRY = PACKAGE_VIEW_URL;
const flat = (path: string) => path.replaceAll('/', '-');
const integrityOf = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;
const rowKey = (r: KernelRow) => JSON.stringify([r.id, r.bundle, r.enabled, r.condition ?? null]);

interface HostState {
  active: Set<string>;
  jobs: number;
  epoch: number;
  draining: boolean;
  /** Security review M2: a recycle that was not confirmed by a new boot nonce keeps the host excluded (fail closed). */
  failedNonce?: string;
  /** No successful `/host/recycle` with a known previous nonce yet: a later tick must issue one before any re-admission. */
  needsRecycle?: boolean;
}

class Discarded extends Error {}
/** `verify` failures of a draft's report that name an author-fixable display text. */
const DRAFT_REPORT_CODES: Record<string, string> = { 'icon text': 'icon-sensitive', 'readme text': 'readme-sensitive', 'skill text': 'skill-text-sensitive' };
const bad = (why: string): never => {
  throw new ReportInvalid(why);
};

export interface IntakeWorkerDeps {
  repo: IntakeRepository;
  host: IntakeHost;
  audit: AuditSink;
  tx?: Transactor;
  clock: Clock;
  log?: (e: Record<string, unknown>) => void;
  /** IDENTIFIER_FORMATS (raw), passed to the scan sandbox; registered rules are never exemptable. */
  formats: unknown;
  /** NFR-SEC-010 revision, development switch only (GULING_DEV_ROOT_SAMPLE_EXEMPTION=1, compose-dev). */
  rootContentExemption?: boolean;
  /** MARKET_PATH_HMAC_KEY (≥ 32 bytes; written only into the job directory). */
  pathHmacKey: Buffer;
  /** Supported kernel versions and their adapters (reference preparation). */
  kernels: readonly { version: string; adapter: KernelAdapter }[];
  concurrency?: number;
  timeoutMs?: number;
  vulndbMaxAgeDays?: number;
  recycleJobs?: number;
  /** How long a recycle waits for the host's new boot nonce before excluding it (default 180 s). */
  recycleConfirmMs?: number;
  /** AC25: while the identifier formats do not match the model gateway's, intake answers `intake-unavailable`. */
  paused?: () => boolean;
  /** The deployment suite (spec 021 table A A21 / A22: decision-detail and SBOM digests); default intl. */
  suite?: CryptoSuite;
}

/** Spec 042 (security review M5): whether any of a plugin's reference rows has the id of a base row. */
export function baseRowCollision(pluginRows: readonly KernelRow[], baseRows: readonly KernelRow[]): boolean {
  const ids = new Set(baseRows.map((r) => r.id));
  return pluginRows.some((r) => ids.has(r.id));
}

export class MarketIntakeWorker {
  private readonly d: Required<Omit<IntakeWorkerDeps, 'paused' | 'tx' | 'log' | 'suite'>> & { paused: () => boolean; tx: Transactor; log: (e: Record<string, unknown>) => void; suite: CryptoSuite };
  private readonly hostState = new Map<string, HostState>();
  private readonly running = new Set<string>();
  private readonly registered: ReadonlySet<string>;

  constructor(deps: IntakeWorkerDeps) {
    if (deps.pathHmacKey.length < 32) throw new Error('MARKET_PATH_HMAC_KEY must be at least 32 bytes');
    this.registered = new Set(compileFormats(deps.formats).map((f) => `idfmt:${f.name}`));
    this.d = {
      concurrency: 2, timeoutMs: 600_000, vulndbMaxAgeDays: 30, recycleJobs: 50, recycleConfirmMs: 180_000,
      ...deps,
      rootContentExemption: deps.rootContentExemption === true,
      tx: deps.tx ?? directTransactor,
      log: deps.log ?? (() => undefined),
      paused: deps.paused ?? (() => false),
      suite: deps.suite ?? INTL,
    };
  }

  private state(hostId: string): HostState {
    let s = this.hostState.get(hostId);
    if (s === undefined) {
      s = { active: new Set(), jobs: 0, epoch: 0, draining: false };
      this.hostState.set(hostId, s);
    }
    return s;
  }

  /** A usable host for a review read (MarketService read-file): not draining, not failed, < 2 jobs. */
  pickHost(): string | undefined {
    return this.pick();
  }

  /** A host of the given kernel version (any when undefined) that is not draining and runs < 2 jobs. */
  private pick(kernelVersion?: string): string | undefined {
    const hosts = this.d.host.hosts().filter((h) => kernelVersion === undefined || h.kernelVersion === kernelVersion);
    return hosts.map((h) => ({ h, s: this.state(h.hostId) })).filter(({ s }) => !s.draining && s.active.size < 2).toSorted((a, b) => a.s.active.size - b.s.active.size)[0]?.h.hostId;
  }

  /** One pass: claim up to the free concurrency and run (awaits the jobs it started). */
  async tick(): Promise<number> {
    // A host whose recycle was never confirmed comes back only once it reports a new boot nonce.
    for (const [hostId, st] of this.hostState) {
      if (st.failedNonce === undefined) continue;
      if (st.needsRecycle === true) {
        // Security re-review M2: re-admission needs a known nonce, a successful recycle POST and then a changed nonce.
        try {
          const before = (await this.d.host.health(hostId)).bootNonce;
          await this.d.host.recycle(hostId);
          st.failedNonce = before;
          st.needsRecycle = false;
        } catch {
          // still excluded
        }
        continue;
      }
      const h = await this.d.host.health(hostId).catch(() => undefined);
      if (h !== undefined && h.bootNonce !== st.failedNonce) {
        st.failedNonce = undefined;
        st.draining = false;
        st.jobs = 0;
        this.d.log({ level: 'info', event: 'market.intake-host-recovered', hostId });
      }
    }
    const free = this.d.concurrency - this.running.size;
    if (free <= 0) return 0;
    const stale = Math.ceil(this.d.timeoutMs / 1000);
    const pending = (await this.d.repo.pending(stale)).filter((p) => !this.running.has(p.versionId));
    const jobs: Promise<void>[] = [];
    for (const p of pending) {
      if (jobs.length >= free) break;
      this.running.add(p.versionId);
      jobs.push(this.runOne(p, stale).catch((error: unknown) => this.d.log({ level: 'error', event: 'market.intake-error', versionId: p.versionId, error: String(error) })).finally(() => this.running.delete(p.versionId)));
    }
    await Promise.all(jobs);
    return jobs.length;
  }

  private async runOne(p: PendingIntake, stale: number): Promise<void> {
    // The version timed out twice (server restart, AC "入库期间 server 重启"): rejected, retryable.
    const c = await this.d.repo.claim(p, stale);
    if (c === undefined) return;
    if (p.attempts >= 2) {
      await this.finish(c, { state: 'rejected', rejectCode: 'intake-timeout', intake: { outcome: 'rejected', codes: ['intake-timeout'] } }, ['intake-timeout']);
      return;
    }
    if (this.d.paused()) {
      this.d.log({ level: 'alert', event: 'market.identifier-formats-mismatch', versionId: c.versionId });
      await this.finish(c, { state: 'rejected', rejectCode: 'intake-unavailable', intake: { outcome: 'rejected', codes: ['intake-unavailable'] } }, ['intake-unavailable']);
      return;
    }
    // A promoted platform version waits in `checking` until a platform admin assigns its reviewer (AC19).
    if (c.reviewerId === null) {
      this.d.log({ level: 'info', event: 'market.intake-requeued', versionId: c.versionId, reason: 'no-reviewer' });
      await this.d.repo.requeue(c.source, c.tenantId, c.versionId);
      return;
    }
    const hostId = this.pick();
    if (hostId === undefined) {
      // Every intake host failed its recycle: fail closed with a retryable code instead of waiting forever.
      if (this.d.host.hosts().length === 0 || this.d.host.hosts().every((h) => this.state(h.hostId).failedNonce !== undefined)) {
        await this.finish(c, { state: 'rejected', rejectCode: 'intake-unavailable', intake: { outcome: 'rejected', codes: ['intake-unavailable'] } }, ['intake-unavailable']);
        return;
      }
      this.d.log({ level: 'warn', event: 'market.intake-requeued', versionId: c.versionId, reason: 'no-host' });
      await this.d.repo.requeue(c.source, c.tenantId, c.versionId);
      return;
    }
    const job = `j-${randomUUID()}`;
    const hs = this.state(hostId);
    const epoch = hs.epoch;
    hs.active.add(job);
    const used = new Set<string>([hostId]);
    try {
      const result = await this.intake(c, hostId, job, used);
      if (hs.epoch !== epoch) throw new Discarded();
      await this.finish(c, result.result, result.codes, result.requests);
    } catch (error) {
      if (error instanceof Discarded) {
        this.d.log({ level: 'warn', event: 'market.intake-discarded', versionId: c.versionId, hostId });
        await this.d.repo.requeue(c.source, c.tenantId, c.versionId);
        return;
      }
      const code = error instanceof IntakeHostError ? error.code : 'intake-unavailable';
      if (code === 'intake-busy') {
        this.d.log({ level: 'warn', event: 'market.intake-requeued', versionId: c.versionId, reason: 'busy', error: String(error).slice(0, 200) });
        await this.d.repo.requeue(c.source, c.tenantId, c.versionId);
        return;
      }
      if (code === 'intake-report-invalid' || code === 'intake-crash') {
        this.d.log({ level: 'alert', event: 'market.intake-report-invalid', versionId: c.versionId, hostId, code });
        void this.recycle(hostId);
      }
      if (hs.epoch !== epoch && code !== 'intake-report-invalid' && code !== 'intake-crash') {
        await this.d.repo.requeue(c.source, c.tenantId, c.versionId);
        return;
      }
      const reject = ['intake-report-invalid', 'intake-crash', 'intake-timeout', 'archive-too-large'].includes(code) ? code : 'intake-unavailable';
      await this.finish(c, { state: 'rejected', rejectCode: reject, intake: { outcome: 'rejected', codes: [reject] } }, [reject]);
    } finally {
      hs.active.delete(job);
      for (const h of used) await this.d.host.done(h, job).catch(() => undefined);
      hs.jobs += 1;
      if (hs.jobs >= this.d.recycleJobs && !hs.draining) void this.recycle(hostId);
    }
  }

  /** Drain, wait for the host's running jobs, restart it through its supervisor (POST /host/recycle); overlapping results are discarded. */
  async recycle(hostId: string): Promise<void> {
    const s = this.state(hostId);
    if (s.draining) return;
    s.draining = true;
    s.epoch += 1;
    let nonce: string | undefined;
    let posted = false;
    try {
      const end = Date.now() + this.d.timeoutMs;
      while (s.active.size > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
      nonce = (await this.d.host.health(hostId)).bootNonce;
      await this.d.host.recycle(hostId);
      posted = true;
      // Security review M2: the host is back only when it reports a new boot nonce (the restart really happened).
      const until = Date.now() + this.d.recycleConfirmMs;
      for (;;) {
        const h = await this.d.host.health(hostId).catch(() => undefined);
        if (h !== undefined && h.bootNonce !== nonce) break;
        if (Date.now() > until) throw new Error('no new boot nonce after recycle');
        await new Promise((r) => setTimeout(r, 500));
      }
      s.jobs = 0;
      s.draining = false;
      this.d.log({ level: 'info', event: 'market.intake-host-recycled', hostId });
    } catch (error) {
      // Fail closed: the host stays excluded until a new boot nonce shows up (checked on every tick).
      // Never re-admitted on an unknown nonce: without a known nonce and a successful POST, a later tick recycles again.
      s.failedNonce = nonce ?? 'unknown';
      s.needsRecycle = nonce === undefined || !posted;
      this.d.log({ level: 'alert', event: 'market.intake-host-recycle-failed', hostId, error: String(error) });
    }
  }

  private sensitive(text: string): boolean {
    return sensitiveFindings(text).length > 0 || scanRequest(text, compileFormats(this.d.formats)).length > 0;
  }

  /** Server-side re-check of the report (design 4.4); anything off is `intake-report-invalid`. */
  /**
   * Spec 043 AC8: scans an authoring draft held only in server memory on an intake host's network-less `scan` sandbox (the
   * same scan and server-side re-check as a market intake: hash, every package re-sliced and re-hashed, display resources
   * and extracted strings re-detected). Shares the host selection and job limits; the job directory is deleted at the end.
   * Throws `IntakeHostError` (`intake-unavailable` without a host, `intake-report-invalid` on any mismatch).
   */
  async scanDraft(archive: Buffer, sha256: string): Promise<IntakeReport> {
    if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new IntakeHostError('intake-report-invalid');
    const hostId = this.pick();
    if (hostId === undefined) throw new IntakeHostError('intake-unavailable');
    const job = `d-${randomUUID()}`;
    const st = this.state(hostId);
    st.active.add(job);
    try {
      const raw = await this.d.host.scan(hostId, { job, archive, formats: Array.isArray(this.d.formats) ? this.d.formats : [], pathHmacKey: this.d.pathHmacKey });
      try {
        const report = parseIntakeReport(JSON.stringify(raw));
        this.verify(report, { sha256, bytes: archive.length } as ClaimedVersion, archive);
        return report;
      } catch (error) {
        // A display text the author can fix gets its own code (the agent and the drafts panel say which part); any other
        // failure of the report stays intake-report-invalid.
        if (error instanceof ReportInvalid) throw new IntakeHostError(DRAFT_REPORT_CODES[error.message] ?? 'intake-report-invalid');
        throw error;
      }
    } finally {
      st.active.delete(job);
      await this.d.host.done(hostId, job).catch(() => undefined);
    }
  }

  /** The deployment-registered identifier rules (`idfmt:<name>`), never acceptable anywhere (draft decision too). */
  registeredRules(): ReadonlySet<string> {
    return this.registered;
  }

  /** Text detection of names, paths and lists before they are stored or shown (spec 043 AC8). */
  isSensitive(text: string): boolean {
    return this.sensitive(text);
  }

  private verify(report: IntakeReport, c: ClaimedVersion, archive: Buffer): void {
    if (report.archiveSha256 !== c.sha256) bad('archive hash');
    for (const p of report.packages) {
      if (p.offset < 0 || p.length <= 0 || p.offset + p.length > archive.length) bad('package slice');
      if (integrityOf(archive.subarray(p.offset, p.offset + p.length)) !== p.integrity) bad('package integrity');
    }
    if (report.display.readme !== null && !validateSanitizedMarkdown(report.display.readme)) bad('readme');
    if (report.display.readme !== null && this.sensitive(report.display.readme)) bad('readme text');
    if (report.display.icon !== null) {
      const icon = Buffer.from(report.display.icon.base64, 'base64');
      if (icon.length > ICON_MAX_BYTES || (report.display.icon.type === 'svg' ? checkSvg(icon.toString('utf8')).length > 0 : checkPng(icon).length > 0)) bad('icon');
      if (report.display.icon.type === 'svg' && this.sensitive(svgScanText(icon.toString('utf8')))) bad('icon text');
    }
    for (const s of report.classification.skills) if (this.sensitive(s.name) || this.sensitive(s.description)) bad('skill text');
    for (const h of report.hints) if (h.detail !== undefined && this.sensitive(h.detail)) bad('hint text');
    for (const f of report.files) if (report.packages[f.package] === undefined) bad('file package');
  }

  private async intake(c: ClaimedVersion, hostId: string, job: string, used: Set<string>): Promise<{ result: IntakeResult; codes: string[]; requests?: ReturnType<typeof decideIntake>['requests'] }> {
    const archive = await this.d.repo.archive(c);
    if (archive.length !== c.bytes || createHash('sha256').update(archive).digest('hex') !== c.sha256) throw new IntakeHostError('intake-report-invalid');
    const raw = await this.d.host.scan(hostId, { job, archive, formats: Array.isArray(this.d.formats) ? this.d.formats : [], pathHmacKey: this.d.pathHmacKey });
    let report: IntakeReport;
    try {
      report = parseIntakeReport(JSON.stringify(raw));
      this.verify(report, c, archive);
    } catch (error) {
      if (error instanceof ReportInvalid) throw new IntakeHostError('intake-report-invalid');
      throw error;
    }
    const packages: StoredPackage[] = report.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, offset: p.offset, length: p.length, hasInstallScript: p.hasInstallScript, installScripts: p.installScripts, dependencies: p.dependencies, bundled: p.bundled, loadable: p.loadable === true, ...(p.engines === undefined ? {} : { engines: p.engines }) }));
    const files: FileItem[] = report.files.map((f) => ({ package: report.packages[f.package]!.name, version: report.packages[f.package]!.version, path: f.path, size: f.size, sha256: f.sha256 }));
    const triples = packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity }));
    const summary: Record<string, unknown> = {
      rejects: report.rejects, findings: report.findings, redactedPaths: report.redactedPaths, hints: report.hints,
      classification: { executable: report.classification.executable, reasons: report.classification.reasons, contentKinds: report.classification.contentKinds },
      builds: packages.filter((p) => p.hasInstallScript).map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, scripts: p.installScripts })),
    };
    // Spec 042 (design 3.5): bodies apart from the skill list; the server re-checks each (sanitised Markdown, no sensitive
    // hit — any hit drops the body, never the archive).
    const skillBodies: Record<string, string> = {};
    for (const s of report.classification.skills) {
      if (s.body === undefined || s.name === '<redacted>' || Object.hasOwn(skillBodies, s.name)) continue;
      if (validateSanitizedMarkdown(s.body) && !this.sensitive(s.body)) skillBodies[s.name] = s.body;
    }
    const base: Omit<IntakeResult, 'state' | 'rejectCode'> = {
      files, packages, executable: report.classification.executable, hasSkills: report.classification.hasSkills, skills: report.classification.skills.map((s) => ({ name: s.name, description: s.description })), contentKinds: report.classification.contentKinds,
      readme: report.display.readme, icon: report.display.icon, skillBodies,
    };
    // Security review L6: a rejected version keeps no display resources (README text, icon, skill bodies).
    const { readme: _readme, icon: _icon, skillBodies: _bodies, ...kept } = base;
    const reject = (codes: string[], extra: Partial<IntakeResult> = {}) => ({ result: { ...kept, ...extra, state: 'rejected' as const, rejectCode: codes[0]!, intake: { ...summary, outcome: 'rejected', codes } }, codes });
    if (report.rejects.length > 0) return reject([...new Set(report.rejects.map((r) => r.code))].toSorted());

    // Vulnerability database age from the host-side import record (AC8), never from the sandbox.
    const db = await this.d.repo.vulndbLatest();
    // Security review L1: an UpdatedAt later than its own import (or in the future) is not believed.
    if (db === undefined || db.updatedAt.getTime() > db.importedAt.getTime() || db.updatedAt.getTime() < this.d.clock.now().getTime() - this.d.vulndbMaxAgeDays * 86_400_000) {
      this.d.log({ level: 'alert', event: 'market.vulndb-stale', versionId: c.versionId });
      return reject(['vulndb-unavailable']);
    }
    const sbom = buildSbom(c.sha256, triples);
    // Spec 021 table A A22: the suite's hash (intake evidence).
    const sbomSha256 = this.d.suite.hash.hex(Buffer.from(JSON.stringify(sbom), 'utf8'));
    const scanned = await this.d.host.vuln(hostId, { job, sbom });
    // Security review L1: the database the scan used must be the one the import record names.
    if (scanned.vulndbSha256 !== db.digest) {
      this.d.log({ level: 'alert', event: 'market.vulndb-mismatch', versionId: c.versionId, hostId });
      return reject(['vulndb-unavailable']);
    }
    const vulns = vulnerabilitiesFrom(scanned.result, triples) as Vulnerability[];
    summary.vulns = vulns;
    const withVuln = { sbomSha256, vulndbImportId: db.id };
    const [decisions, registry] = await Promise.all([this.d.repo.decisions(triples), this.d.repo.registry(triples)]);
    const ctx = { entryPackageName: c.entryPackageName, decisions, registry, conflicts: [] as string[], registeredRules: this.registered, rootContentExemption: this.d.rootContentExemption === true, now: this.d.clock.now(), hash: this.d.suite.hash };
    // Spec 044 AC1: a data entry's version needs a valid declaration (read in the scan sandbox, re-validated here), no
    // install script anywhere and no kernel import; `dsh` entries treat guling-data.json as an ordinary file.
    // Spec 050: the preparation ports of the configured kernels (only kernels with profile preparation take part).
    const preps = this.d.kernels.flatMap((k) => (k.adapter.profilePreparation === undefined ? [] : [k.adapter.profilePreparation]));
    let declaration: DataDeclaration | undefined;
    if (c.entryKind === 'data') {
      if (report.dataDeclarationError !== undefined) return reject(['data-declaration-invalid'], withVuln);
      if (report.dataDeclaration === undefined) return reject(['data-declaration-missing'], withVuln);
      const rootIndex = report.packages.findIndex((p) => p.name === report.root!.name && p.version === report.root!.version);
      const rootFiles = new Set(report.files.filter((f) => f.package === rootIndex).map((f) => f.path));
      const parsed = parseDataDeclaration(report.dataDeclaration, rootFiles);
      if (isDeclarationRefusal(parsed)) {
        summary.dataProblems = parsed.problems;
        return reject([parsed.code], withVuln);
      }
      const kernelScope = (name: string) => preps.some((prep) => prep.kernelScopePackage === undefined || prep.kernelScopePackage(name));
      const problems = dataIntakeProblems({ packages: report.packages, rootIndex, hints: report.hints, ...(report.bundlePatches === undefined ? {} : { bundlePatches: report.bundlePatches }), kernelScope });
      if (problems.length > 0) return reject(problems, withVuln);
      declaration = parsed;
    }
    const pre = decideIntake(report, vulns, ctx);
    if (pre.outcome === 'rejected') return reject(pre.codes, withVuln);
    // Spec 050 AC4.2 / AC4.3 (before any reference preparation): a kernel with profile preparation but no row-package
    // check rejects every archive; a package, bundled dependency or `node_modules/<scope>/` path of a kernel's own scope
    // rejects the version.
    if (preps.some((prep) => prep.restrictedPluginRows === undefined) || kernelScopeContent(preps, report.packages, report.files.map((f) => f.path))) return reject(['kernel-package-row'], withVuln);

    // Reference preparation per supported kernel version with an intake host (AC11).
    const referenceRows: ReferenceRows = {};
    const kernelVersions: string[] = [];
    // Spec 044 (kernel M2): MCP definitions per kernel version, from the same verify output (never evaluated).
    const mcpServers: Record<string, McpServerDef[]> = {};
    let failed = false;
    let collides = false;
    let restricted = false;
    for (const k of this.d.kernels) {
      const prep = k.adapter.profilePreparation;
      if (prep === undefined) continue;
      // Kernel review M3: a version without any intake host image is incompatible (spec edge case); a configured but busy
      // or draining host is never skipped — the job is re-queued (`intake-busy`, no attempt counted).
      const versionHosts = this.d.host.hosts().filter((h) => h.kernelVersion === k.version);
      if (versionHosts.length === 0) continue;
      const refHost = versionHosts.some((h) => h.hostId === hostId) ? hostId : this.pick(k.version);
      if (refHost === undefined) throw new IntakeHostError('intake-busy');
      if (!used.has(refHost)) {
        used.add(refHost);
        await this.d.host.scan(refHost, { job, archive, formats: Array.isArray(this.d.formats) ? this.d.formats : [], pathHmacKey: this.d.pathHmacKey });
      }
      const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'intake-reference' }], defaultModel: 'intake-reference' } });
      const policies = referencePoliciesFor(k.adapter);
      const plans = policies.map((policy) => ({ policy, plan: k.adapter.plan({ instanceId: 'intake-reference', profile, composition: { policy, memberDisabledRows: [] } }) }));
      const runs = [...(prep.bootstrapCommand() === undefined ? [] : [prep.bootstrapCommand()!]), prep.addCommand(report.root!, VIEW_REGISTRY)];
      const mount = { generation: 1, profileDir: prep.layout.profileDir, entries: prep.layout.readOnlyEntries.map((e) => ({ ...e })), present: [], homePatch: prep.layout.homePatch };
      const verify = plans.map(({ policy, plan }) => {
        const profileFiles = plan.files.map((f) => ({ name: flat(f.path), content: f.content }));
        return { policy, exec: prep.verifyCommand(profileFiles.map((f) => `\${INSTANCE_ROOT}/profile/${f.name}`)), profileFiles, profile: mount };
      });
      const r = await this.d.host.reference(refHost, { job, runs, env: { ...plans[0]!.plan.env, ...prep.prepEnv }, verify });
      if (r.code !== 0) {
        if (prep.engineIncompatible(r.tail)) continue;
        failed = true;
        continue;
      }
      const rows: Partial<Record<CompositionPolicy, KernelRow[]>> = {};
      // Spec 050 design §5: own packages = loadable packages of this archive the view registry actually served (re-filtered
      // to the archive's own name@version pairs; absent → none, so own-package rows count as restricted).
      const served = (Array.isArray(r.served) ? r.served : []).filter((x) => packages.some((p) => p.name === x?.name && p.version === x?.version));
      const own = ownPackagesOf([{ packages }], served);
      for (const v of r.verify) {
        if (v.code !== 0 || !policies.includes(v.policy as CompositionPolicy)) {
          failed = true;
          continue;
        }
        const baseRows = prep.baseRows(v.policy as CompositionPolicy);
        const baseKeys = new Set(baseRows.map(rowKey));
        rows[v.policy as CompositionPolicy] = prep.parseRowList(v.stdout).filter((x) => !baseKeys.has(rowKey(x)));
        if (v.policy === 'personal' && prep.mcpServersOf !== undefined) {
          const baseIds = new Set(baseRows.map((x) => x.id));
          mcpServers[k.version] = prep.mcpServersOf(v.stdout).filter((d) => !baseIds.has(d.rowId));
        }
        // Spec 042 (security review M5): a plugin's rows never share an id with a base row, so a member's row disable can
        // only ever reach the plugin's own rows.
        if (baseRowCollision(rows[v.policy as CompositionPolicy]!, baseRows)) collides = true;
        // Spec 050 AC4.1: any restricted row in any policy of any kernel version rejects the whole version.
        // An output the kernel's check cannot judge counts as restricted (fail closed).
        try {
          if (restrictedRowsOf(prep, v.stdout, v.policy as CompositionPolicy, own).rows.length > 0) restricted = true;
        } catch {
          restricted = true;
        }
      }
      if (policies.every((p) => rows[p] !== undefined)) {
        referenceRows[k.version] = rows;
        kernelVersions.push(k.version);
      }
    }
    summary.referenceNote = '一致性数据，非审核依据';
    if (failed) return reject(['reference-failed'], withVuln);
    if (restricted) return reject(['kernel-package-row'], withVuln);
    if (collides) return reject(['row-collides-base'], withVuln);
    if (kernelVersions.length === 0) return reject(['engines-incompatible'], withVuln);
    for (const v of Object.keys(mcpServers)) if (!kernelVersions.includes(v)) delete mcpServers[v];
    let data: { dataDeclaration: DataDeclaration; dataAdmittedKernels: string[] } | undefined;
    if (declaration !== undefined) {
      const decided = decideDataIntake(declaration, mcpServers, report.root!.name);
      summary.dataProblems = decided.problems;
      if (decided.admitted.length === 0) return reject(['data-row-mismatch'], { ...withVuln, mcpServers });
      data = { dataDeclaration: declaration, dataAdmittedKernels: decided.admitted };
    }
    return {
      result: { ...base, ...withVuln, state: pre.outcome, rejectCode: null, version: report.root!.version, intake: { ...summary, outcome: pre.outcome, codes: [], requests: pre.requests }, referenceRows, kernelVersions, mcpServers, ...data },
      codes: [],
      requests: pre.requests,
    };
  }

  /**
   * Final write in one transaction of the audit tenant: conflict lock(s), the comparison-set check (AC6), the package
   * decision requests and the state change, then `market.intake-finished`. A conflict turns the outcome into a rejection.
   */
  private async finish(c: ClaimedVersion, r: IntakeResult, codes: string[], requests: ReturnType<typeof decideIntake>['requests'] = []): Promise<void> {
    const write = async (res: IntakeResult, cs: string[]) =>
      this.d.tx.inTenant(c.auditTenant, async () => {
        let result = res;
        let finalCodes = cs;
        if (result.state !== 'rejected') {
          await this.d.repo.lock(lockOrder(c.tenantId === null ? [] : [c.tenantId], c.source === 'platform'));
          if (result.version !== undefined && (await this.d.repo.versionTaken(c, result.version))) {
            const err = new Error('version-exists') as Error & { publicCode: string };
            err.publicCode = 'version-exists';
            throw err;
          }
          const conflicts = await this.d.repo.conflicts(c, result.packages ?? []);
          if (conflicts.length > 0) {
            finalCodes = ['name-version-conflict'];
            result = { ...result, state: 'rejected', rejectCode: 'name-version-conflict', intake: { ...result.intake, outcome: 'rejected', codes: finalCodes, conflicts } };
          }
        }
        if (result.state === 'needs-decision') for (const q of requests) await this.d.repo.request({ ...q, detailSha256: detailSha256(q.detail, this.d.suite.hash) });
        const ok = await this.d.repo.finish(c, result);
        if (!ok) return;
        await this.d.audit.record({ type: 'market.intake-finished', tenantId: c.auditTenant, actor: 'system', target: c.versionId, after: { source: c.source, versionId: c.versionId, outcome: result.state, codes: finalCodes, requests: result.state === 'needs-decision' ? requests.length : 0, kernelVersions: result.kernelVersions ?? [], vulndbImportId: result.vulndbImportId ?? null } });
      });
    try {
      await write(r, codes);
    } catch (error) {
      if ((error as { publicCode?: string }).publicCode !== 'version-exists') throw error;
      const { version: _v, ...rest } = r;
      await write({ ...rest, state: 'rejected', rejectCode: 'version-exists', intake: { ...r.intake, outcome: 'rejected', codes: ['version-exists'] } }, ['version-exists']);
    }
  }
}
