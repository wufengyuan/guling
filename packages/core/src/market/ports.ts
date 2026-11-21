// Ports of the plugin market (spec 041 design 3 / 6). Two repositories: the tenant market (tenant tables, RLS, called
// inside a tenant transaction) and the platform market (platform tables, only through definer functions; the actor is
// always the session principal's member id, never a caller-supplied value — R122). Plus the intake host (runtime-host
// `/intake/*`) and the intake system calls used only by the intake worker.
import type { CompositionPolicy, KernelRow, McpServerDef } from '@guling/kernel-port';
import type { MarketSource, PackageDecision, Triple, VersionState } from './types.ts';

export interface VersionMeta {
  source: MarketSource;
  versionId: string;
  entryId: string;
  entryTitle: string;
  packageName: string;
  version: string | null;
  state: VersionState;
  rejectCode: string | null;
  installSuspended: boolean;
  submittedBy: string;
  reviewerId: string | null;
  fallbackReview: boolean;
  createdAt: Date;
  decidedAt: Date | null;
  sha256: string;
  tenantId?: string;
  /** Spec 045: tenant `upload` / `authoring`, platform `import` / `promotion`. */
  origin?: 'upload' | 'authoring' | 'import' | 'promotion';
  /** Spec 049 AC4: a tenant authored version packed while the author's authoring instance was review-tainted. */
  sourceReviewTainted?: boolean;
}

/** One package as recorded at intake (verified by the server's re-slicing), the package source's index. */
export interface StoredPackage extends Triple {
  file: string;
  offset: number;
  length: number;
  hasInstallScript: boolean;
  installScripts: string[];
  dependencies: Record<string, Record<string, string>>;
  bundled: string[];
  engines?: Record<string, string>;
  /** Spec 050: statically loadable (from the intake report; absent on versions taken in before spec 050 → not loadable). */
  loadable?: boolean;
}

export interface FileItem {
  package: string;
  version: string;
  path: string;
  size: number;
  sha256: string;
}

export type ReferenceRows = Record<string, Partial<Record<CompositionPolicy, KernelRow[]>>>;

/** The content of a version (only for its submitter and reviewer before publication). */
export interface VersionContent {
  intake: Record<string, unknown>;
  files: FileItem[];
  packages: StoredPackage[];
  referenceRows: ReferenceRows;
  kernelVersions: string[];
  promotion?: Record<string, unknown> | null;
}

export interface VersionRecord {
  meta: VersionMeta;
  /** null when the caller may only see the metadata row. */
  content: VersionContent | null;
}

export interface EntryInput {
  packageName: string;
  title: string;
  description: string;
  categories: string[];
  labels: string[];
  kind: 'dsh' | 'data';
  authorLabel?: string;
}

/** Published / withdrawn / revoked version as shown in the catalog and used for installs and the effective set. */
export interface CatalogVersion {
  source: MarketSource;
  entryId: string;
  packageName: string;
  title: string;
  description: string;
  categories: string[];
  labels: string[];
  authorLabel: string | null;
  versionId: string;
  version: string;
  state: 'published' | 'withdrawn' | 'revoked';
  sha256: string;
  installSuspended: boolean;
  kernelVersions: string[];
  executable: boolean;
  hasSkills: boolean;
  skills: { name: string; description: string }[];
  contentKinds: string[];
  packages: StoredPackage[];
  referenceRows: ReferenceRows;
  readme: string | null;
  icon: { type: 'png' | 'svg'; base64: string } | null;
  reviewerId: string | null;
  decidedAt: Date | null;
  publishedAt: Date | null;
  /** Platform only: a block row for the tenant. */
  blocked: boolean;
  /** Tenant versions reviewed by the platform fallback (spec 045: the reviewer's identity is hidden). */
  fallbackReview?: boolean;
  hints: string[];
  /** Spec 044: entry kind, MCP definitions per kernel version, and for data entries the declaration and admitted kernels. */
  kind?: 'dsh' | 'data';
  mcpServers?: Record<string, McpServerDef[]>;
  dataDeclaration?: unknown;
  dataAdmittedKernels?: string[];
}

/** Intake result written onto a version still in `checking`. */
export interface IntakeResult {
  state: 'pending-review' | 'needs-decision' | 'rejected';
  rejectCode: string | null;
  version?: string;
  intake?: Record<string, unknown>;
  files?: FileItem[];
  packages?: StoredPackage[];
  sbomSha256?: string;
  vulndbImportId?: string;
  executable?: boolean;
  hasSkills?: boolean;
  skills?: { name: string; description: string }[];
  /** Spec 042: SKILL.md bodies by skill name (stored apart from `skills`, read only through `market_skill_body`). */
  skillBodies?: Record<string, string>;
  contentKinds?: string[];
  referenceRows?: ReferenceRows;
  /** Spec 044: MCP definitions per kernel version (`{ [kernel version]: McpServerDef[] }`, static literals only). */
  mcpServers?: Record<string, McpServerDef[]>;
  /** Spec 044: the normalised data declaration and the kernel versions `decideDataIntake` admitted (data entries only). */
  dataDeclaration?: unknown;
  dataAdmittedKernels?: string[];
  kernelVersions?: string[];
  readme?: string | null;
  icon?: { type: 'png' | 'svg'; base64: string } | null;
}

export interface ClaimedVersion {
  source: MarketSource;
  tenantId: string | null;
  versionId: string;
  sha256: string;
  bytes: number;
  entryId: string;
  entryPackageName: string;
  /** Spec 044: the entry's kind (`data` versions need a valid data declaration). Absent = `dsh`. */
  entryKind?: 'dsh' | 'data';
  attempts: number;
  submittedBy: string;
  reviewerId: string | null;
  /** The tenant whose audit chain records the intake result. */
  auditTenant: string;
}

export interface PendingIntake {
  source: MarketSource;
  tenantId: string | null;
  versionId: string;
  attempts: number;
}

/** Tenant market (tenant tables; every call joins the ambient tenant transaction). */
export interface TenantMarketRepository {
  createEntry(tenantId: string, id: string, actor: string, e: EntryInput): Promise<void>;
  entry(tenantId: string, entryId: string): Promise<{ id: string; packageName: string; title: string; status: string } | undefined>;
  versionBySha(tenantId: string, sha256: string): Promise<VersionMeta | undefined>;
  insertVersion(tenantId: string, v: { id: string; entryId: string; sha256: string; bytes: number; submittedBy: string }, chunks: readonly Buffer[]): Promise<void>;
  /** market_assign_reviewer: returns whether the assignment is a fallback (platform admin). */
  /** `null` = the opaque platform fallback (spec 045 decision 7). */
  assignReviewer(tenantId: string, actor: string, versionId: string, reviewerId: string | null): Promise<boolean>;
  versions(tenantId: string, state?: string): Promise<VersionMeta[]>;
  version(tenantId: string, versionId: string): Promise<(VersionMeta & { content: VersionContent | null; promotedVersionId: string | null }) | undefined>;
  archive(tenantId: string, sha256: string): Promise<Buffer>;
  decide(tenantId: string, versionId: string, actor: string, decision: 'approve' | 'return', comment: string | null): Promise<void>;
  recheck(tenantId: string, versionId: string): Promise<{ fromState: string; rejectCode: string | null }>;
  /** Withdraw; `security`: revoked + the tenant revocation list + a platform revocation request (one transaction with the caller's audit). */
  withdraw(tenantId: string, versionId: string, actor: string, reason: string, security: boolean): Promise<{ sha256: string; fromState: string }>;
  promote(tenantId: string, actor: string, versionId: string, attribution: 'neutral' | 'tenant', platformVersionId: string): Promise<{ platformVersionId: string; entryId: string; created: boolean }>;
  /** pg_advisory_xact_lock in the given order. */
  lock(keys: readonly bigint[]): Promise<void>;
  openingConflicts(tenantId: string, entryId: string): Promise<string[]>;
  open(tenantId: string, id: string, actor: string, entryId: string | null): Promise<string>;
  /** Open-all with a conflicting entry: block rows for every version of that entry (market_block_entry). */
  blockEntry(tenantId: string, entryId: string, conflicts: readonly string[]): Promise<void>;
  close(tenantId: string, openingId: string): Promise<{ entryId: string | null } | undefined>;
  platformOffer(tenantId: string, actor: string): Promise<{ entryId: string; packageName: string; title: string; description: string; categories: string[]; labels: string[]; authorLabel: string; latestVersion: string | null; updatedAt: Date; openingId: string | null; blocked: { versionId: string; conflicts: string[] }[] }[]>;
  openAllId(tenantId: string): Promise<string | null>;
  /** Tenant catalog (published / withdrawn / revoked tenant versions) and the platform projection for the tenant. */
  catalog(tenantId: string): Promise<CatalogVersion[]>;
  revokedShas(tenantId: string, shas: readonly string[]): Promise<Set<string>>;
  /** Active tenant admins of the tenant other than `memberId` (fallback eligibility re-checked at decision time). */
  otherTenantAdmins(tenantId: string, memberId: string): Promise<number>;
  // Spec 043 AC10 (optional: repositories without authoring refuse authored submissions).
  entryByPackage?(tenantId: string, packageName: string): Promise<{ id: string; authorMemberId: string | null; status: string } | undefined>;
  createAuthoredEntry?(tenantId: string, id: string, author: string, e: EntryInput): Promise<void>;
  insertAuthoredVersion?(tenantId: string, v: { id: string; entryId: string; sha256: string; bytes: number; submittedBy: string; draftId: string }, chunks: readonly Buffer[]): Promise<void>;
  assignReviewerAsAuthor?(tenantId: string, actor: string, versionId: string, reviewerId: string | null): Promise<boolean>;
  reviewerCandidates?(tenantId: string, memberId: string): Promise<{ id: string; displayName: string }[]>;
  authoredVersions?(tenantId: string, memberId: string): Promise<VersionMeta[]>;
  openAuthoredCount?(tenantId: string, memberId: string): Promise<number>;
}

/** Platform market (definer functions only; `actor` = the session principal). */
export interface PlatformMarketRepository {
  ensureEntry(actor: string, e: EntryInput & { source?: 'guling' | 'promotion' }): Promise<{ entryId: string; created: boolean }>;
  importVersion(actor: string, v: { entryId: string; versionId: string; sha256: string; bytes: number; reviewerId: string }, chunks: readonly Buffer[]): Promise<{ versionId: string; created: boolean }>;
  assignReviewer(actor: string, versionId: string, reviewerId: string): Promise<string | null>;
  /** Approve (caller holds the platform lock and the opening tenants' locks) or return; returns the blocked tenants. */
  decide(actor: string, versionId: string, decision: 'approve' | 'return', sha256: string, comment: string | null): Promise<{ entryId: string; blocked: { tenantId: string; conflicts: string[] }[] }>;
  openingTenants(entryId: string): Promise<string[]>;
  entryOfVersion(actor: string, versionId: string): Promise<string | undefined>;
  withdraw(actor: string, versionId: string, reason: string, security: boolean, reasonSha256: string): Promise<{ sha256: string; entryId: string; fromState: string }>;
  recheck(actor: string, versionId: string): Promise<{ fromState: string; rejectCode: string | null }>;
  versions(actor: string, state?: string): Promise<VersionMeta[]>;
  version(actor: string, versionId: string): Promise<(VersionMeta & { content: VersionContent | null }) | undefined>;
  archive(actor: string, versionId: string): Promise<Buffer | undefined>;
  decisionCreate(actor: string, d: { id: string; kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string; reason: string; compensatingControl: string | null; severity: string | null; expiresAt: Date | null }): Promise<boolean>;
  decisionConfirm(actor: string, id: string): Promise<Triple & { kind: string; detailSha256: string }>;
  decisionRevoke(actor: string, id: string): Promise<Triple & { kind: string; detailSha256: string }>;
  requests(actor: string): Promise<{ kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string; firstAt: Date; lastAt: Date; count: number }[]>;
  decisionsFor(actor: string, triples: readonly Triple[]): Promise<Record<string, unknown>[]>;
  registryImport(actor: string, registry: string, records: readonly Triple[]): Promise<number>;
  vulndbImport(actor: string, id: string, digest: string, updatedAt: Date): Promise<string>;
  /** Spec 045: the platform package decisions with their decision-level status (at most 1 001 rows). */
  decisionsList?(actor: string): Promise<PackageDecisionListRow[]>;
  revocationRequests(actor: string): Promise<{ sha256: string; firstAt: Date; lastAt: Date; count: number; resolvedAt: Date | null }[]>;
  revocationResolve(actor: string, sha256: string, action: 'revoke' | 'dismiss', reasonSha256: string, versionId: string | null): Promise<void>;
  /** Fallback review: the (tenant, version) of an assignment row, only for the assigned platform admin. */
  fallbackAssignment(member: string, versionId: string): Promise<{ tenantId: string; versionId: string } | undefined>;
  fallbackAssignments(member: string): Promise<VersionMeta[]>;
  /** System (suspension of versions depending on a revoked or lapsed decision). */
  decisionSuspend(decisionId: string): Promise<{ tenantId: string | null; versionId: string }[]>;
  decisionsLapse(): Promise<string[]>;
  // ── Spec 049: platform review trials (optional: repositories without them refuse the trial) ──
  /** Creation only: `platform_market_review_trial(actor, version)` in the actor's own tenant (`actor` = the session principal). */
  reviewTrialVersion?(tenantId: string, actor: string, versionId: string): Promise<PlatformReviewTrialTarget>;
  /** Composition only: `platform_market_trial_ref(instance, trial)`; any error is "not admissible" (undefined). */
  reviewTrialRef?(tenantId: string, instanceId: string, trialId: string): Promise<PlatformReviewTrialRef | undefined>;
  /** Reconciliation (system): `platform_market_review_mounted()`. */
  reviewMounted?(): Promise<{ tenantId: string; memberId: string; instanceId: string; platformVersionId: string; reason: 'consent' | 'role' | 'review' }[]>;
}

/** Spec 049: a pending-review platform version as a review trial candidate of the caller (MarketService). */
export interface PlatformReviewTrialTarget {
  /** Every database condition but the consent list holds (otherwise the other fields are empty). */
  admissible: boolean;
  /** The caller is in their own tenant's platform review trial list. */
  allowed: boolean;
  rootName: string;
  sha256: string;
  kernelVersions: string[];
  /** Kernel versions with authoring reference rows. */
  authoringKernels: string[];
  buildRequired: boolean;
  /** `name@version` conflicts with the tenant's visible range (≤ 50). */
  conflicts: string[];
}

/** Spec 049: the archive reference of an admissible platform review item (composition). */
export interface PlatformReviewTrialRef {
  platformVersionId: string;
  entryId: string;
  rootName: string;
  version: string | null;
  sha256: string;
  packages: { name: string; version: string; integrity: string; hasInstallScript?: boolean }[];
  referenceRows: Record<string, unknown>;
  kernelVersions: string[];
  executableStatic: boolean | null;
  hasSkills: boolean | null;
  skills: { name: string; description: string }[];
  kind: 'dsh' | 'data';
}

/** System calls of the intake worker (definer functions for platform versions; tenant tables in a tenant transaction). */
export interface IntakeRepository {
  pending(staleSeconds: number): Promise<PendingIntake[]>;
  claim(p: PendingIntake, staleSeconds: number): Promise<ClaimedVersion | undefined>;
  requeue(source: MarketSource, tenantId: string | null, versionId: string): Promise<void>;
  archive(c: ClaimedVersion): Promise<Buffer>;
  decisions(triples: readonly Triple[]): Promise<PackageDecision[]>;
  registry(triples: readonly Triple[]): Promise<Triple[]>;
  vulndbLatest(): Promise<{ id: string; updatedAt: Date; digest: string; importedAt: Date } | undefined>;
  /** Inside the transaction holding the conflict lock: `name@version` conflicts with the comparison set. */
  conflicts(c: ClaimedVersion, packages: readonly Triple[]): Promise<string[]>;
  lock(keys: readonly bigint[]): Promise<void>;
  /** Tenant versions: another non-terminal or published version of the same entry already has this root version (AC4). */
  versionTaken(c: ClaimedVersion, version: string): Promise<boolean>;
  request(r: { kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string }): Promise<void>;
  /** Writes the result onto the version still in `checking`; false when it is no longer there. Throws `version-exists`. */
  finish(c: ClaimedVersion, r: IntakeResult): Promise<boolean>;
}

/** The intake host (runtime-host `/intake/*`, HOST_CLASS=intake). Failures throw `IntakeHostError` with a reason code only. */
export interface IntakeHost {
  hosts(): { hostId: string; kernelVersion: string }[];
  scan(hostId: string, r: { job: string; archive: Buffer; formats: unknown[]; pathHmacKey: Buffer }): Promise<unknown>;
  /** Trivy JSON and the digest of the trivy.db the scan used (security review L1). */
  vuln(hostId: string, r: { job: string; sbom: unknown }): Promise<{ result: unknown; vulndbSha256: string | undefined }>;
  /** Spec 050: `served` — the packages the job's view registry actually handed out (launcher-filtered; absent → none). */
  reference(hostId: string, r: { job: string; runs: unknown[]; env: Record<string, string>; verify: unknown[] }): Promise<{ code: number; tail: string; verify: { policy: string; code: number; stdout: string }[]; served?: { name: string; version: string }[] }>;
  readFile(hostId: string, r: { job: string; archive: Buffer; package: { name: string; version: string }; path: string }): Promise<Buffer>;
  done(hostId: string, job: string): Promise<void>;
  recycle(hostId: string): Promise<void>;
  /** `/healthz`: the boot nonce (a recycle is confirmed only by a new nonce) and, on the intake host, the mounted trivy.db digest. */
  health(hostId: string): Promise<{ bootNonce: string; vulndbSha256?: string }>;
}

export class IntakeHostError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = /^[a-z][a-z0-9-]{1,48}$/.test(code) ? code : 'intake-crash';
  }
}

/** Spec 045 design 2.4: decision-level status, computed by the database for the list only. */
export type PackageDecisionStatus = 'effective' | 'awaiting-confirmation' | 'lapsed' | 'revoked';
export interface PackageDecisionListRow {
  id: string; kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; reason: string; compensatingControl: string | null;
  severity: string | null; expiresAt: Date | null; decidedBy: string; decidedAt: Date; secondApprover: string | null; secondApprovedAt: Date | null; revokedAt: Date | null;
  status: PackageDecisionStatus;
}
