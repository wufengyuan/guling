// Plugin market domain types (spec 041 design 3; ADR-0047). No dependency on @deepseek-ai/*, kernel-dsh or apps.

export type MarketSource = 'platform' | 'tenant';
export type VersionState = 'checking' | 'rejected' | 'needs-decision' | 'pending-review' | 'returned' | 'published' | 'withdrawn' | 'revoked';
// `sensitive-root` (2026-11-26, NFR-SEC-010 revision): a root package's content hits became exemptible by a platform
// decision, so a version rejected for them may be rechecked (its intake then asks for that decision).
export const RETRYABLE_REJECT_CODES: readonly string[] = ['vulndb-unavailable', 'intake-timeout', 'intake-crash', 'reference-failed', 'intake-unavailable', 'sensitive-root',
  // The icon allowlist may widen between releases (2026-11-27: role / aria-*); a recheck reruns intake under the current rules.
  'icon-unsafe',
  // Spec 050 revision 2026-11-28: plain `name` fields in an own-code row's config no longer count as group entries.
  'kernel-package-row'];
/** States whose archives form the `name@version` comparison set (AC6). */
export const COMPARISON_STATES: readonly VersionState[] = ['pending-review', 'needs-decision', 'published', 'withdrawn', 'revoked'];

export interface Triple {
  name: string;
  version: string;
  integrity: string;
}
export const tripleKey = (t: Triple) => `${t.name}@${t.version}#${t.integrity}`;

export type DecisionKind = 'sensitive-exemption' | 'vuln-acceptance' | 'build-approval';

/** An effective (not revoked) platform package decision as read for intake (`platform_intake_decisions`). */
export interface PackageDecision extends Triple {
  id: string;
  kind: DecisionKind;
  detail: Record<string, unknown>;
  detailSha256: string;
  severity: string | null;
  expiresAt: Date | null;
  secondApprover: string | null;
}

export type FindingLocation = 'content' | 'path' | 'string';
/** One sensitive-data finding: rule and place only, never the matched text (AC7). */
export interface Finding {
  package: number;
  location: FindingLocation;
  /** File path inside the package (`package/` stripped) or the outer path; a path hit is replaced by `<redacted-path-N>`. */
  path: string;
  rule: string;
  count: number;
}

export interface ReportPackage extends Triple {
  file: string;
  /** Byte offset and length of the package file data inside the outer archive (server re-slices and re-hashes). */
  offset: number;
  length: number;
  hasInstallScript: boolean;
  installScripts: string[];
  dependencies: Record<string, Record<string, string>>;
  bundled: string[];
  declaresBundle: boolean;
  /** Spec 050: statically loadable (an entry field or a JS file; the classifier's `isStaticallyLoadable`). Absent: not loadable. */
  loadable?: boolean;
  /** `engines` of package.json (the package source's metadata carries it; engineStrict). */
  engines?: Record<string, string>;
}

export interface Hint {
  kind: 'executable' | 'dsh-client' | 'dsh-commands' | 'network-address' | 'child-process' | 'node-vm' | 'kernel-import' | 'build-script' | 'unscannable' | 'bundled-code';
  package: number;
  path?: string;
  detail?: string;
}

export interface IntakeReport {
  format: 1;
  archiveSha256: string;
  root: { name: string; version: string } | null;
  rejects: { code: string; package?: number; path?: string }[];
  packages: ReportPackage[];
  findings: Finding[];
  redactedPaths: { placeholder: string; hmac: string }[];
  classification: { executable: boolean; reasons: string[]; hasSkills: boolean; skills: ReportSkill[]; contentKinds: string[] };
  hints: Hint[];
  display: { readme: string | null; icon: { type: 'png' | 'svg'; base64: string } | null };
  files: { package: number; path: string; size: number; sha256: string }[];
  /** Spec 044 (kernel review L4): each package's own `dsh.bundle.patch` file paths (absent: none). */
  bundlePatches?: { package: number; path: string }[];
  /** Spec 044: the root package's `guling-data.json` as parsed in the scan sandbox (validated by the server). */
  dataDeclaration?: unknown;
  /** Spec 044: why the declaration file could not be read (`too-large`, `not-json`). */
  dataDeclarationError?: 'too-large' | 'not-json';
}

/** One vulnerability from the `vuln` sandbox (Trivy JSON, parsed by the server). */
export interface Vulnerability extends Triple {
  id: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
}

export type IntakeOutcome = 'pending-review' | 'needs-decision' | 'rejected';
export interface DecisionRequest extends Triple {
  kind: DecisionKind;
  detail: Record<string, unknown>;
}

/** Spec 042 (design 3.5): a skill of the intake report, with its SKILL.md body or why it was not recorded. */
export interface ReportSkill {
  name: string;
  description: string;
  body?: string;
  bodyOmitted?: 'too-large' | 'not-utf8' | 'sensitive' | 'budget';
}
/** Spec 042: per-version SKILL.md bodies cap (security review M3d). */
export const SKILL_BODIES_TOTAL_BYTES = 1_048_576;
export const SKILL_BODY_MAX_BYTES = 65_536;
