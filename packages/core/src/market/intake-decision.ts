// Intake decision (spec 041 design 3, AC6–AC8, AC13): pure functions over the validated report, the vulnerability list
// and the platform's package decisions and public registry records. Fail closed: anything not positively allowed is
// either a decision request (only for triples identical to a public registry record) or a rejection.
import { INTL, type HashFn } from '@guling/crypto';
import { canonicalJson } from '../audit.ts';
import { isRegistrySpec } from '../dsh-plugins/classify.ts';
import type { DecisionRequest, Finding, IntakeOutcome, IntakeReport, PackageDecision, ReportPackage, Triple, Vulnerability } from './types.ts';

export interface IntakeContext {
  entryPackageName: string;
  decisions: readonly PackageDecision[];
  registry: readonly Triple[];
  /** `name@version` conflicts with the comparison set, computed by the database under the conflict locks. */
  conflicts: readonly string[];
  /** Rule names that are deployment-registered identifier formats (never exemptable). */
  registeredRules: ReadonlySet<string>;
  /** NFR-SEC-010 revision (2026-11-26, pending the user's decision): off unless the deployment's development switch is on. */
  rootContentExemption?: boolean;
  now: Date;
  /** The deployment suite's hash of the decision-detail digest (spec 021 table A A21; default intl SHA-256). */
  hash?: HashFn;
}

export interface IntakeDecision {
  outcome: IntakeOutcome;
  codes: string[];
  requests: DecisionRequest[];
}

const same = (a: Triple, b: Triple) => a.name === b.name && a.version === b.version && a.integrity === b.integrity;
export const inRegistry = (t: Triple, registry: readonly Triple[]) => registry.some((r) => same(r, t));
/** Digest of a decision request's detail (spec 021 A21: the suite's hash — SHA-256 intl, SM3 sm). */
export const detailSha256 = (detail: unknown, hash: HashFn = INTL.hash) => hash.hex(Buffer.from(canonicalJson(detail), 'utf8'));
const tripleOf = (p: Triple): Triple => ({ name: p.name, version: p.version, integrity: p.integrity });

/** The root package is `manifest.root` only, and its name must be the entry's root package name (ADR-0047 H2). */
export function rootOf(report: Pick<IntakeReport, 'root' | 'packages'>, entryPackageName: string): { index: number; code?: undefined } | { index: -1; code: string } {
  if (report.root === null) return { index: -1, code: 'root-missing' };
  if (report.root.name !== entryPackageName) return { index: -1, code: 'root-mismatch' };
  const index = report.packages.findIndex((p) => p.name === report.root!.name && p.version === report.root!.version);
  return index < 0 ? { index: -1, code: 'root-missing' } : { index };
}

/** Every dependency specifier of every package must be a registry version or range (REQ-PLG-006, AC6). */
export function nonRegistrySpecs(packages: readonly Pick<ReportPackage, 'dependencies'>[]): number[] {
  const bad: number[] = [];
  packages.forEach((p, i) => {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const m = p.dependencies[field];
      if (m !== undefined && Object.values(m).some((s) => !isRegistrySpec(s))) {
        bad.push(i);
        return;
      }
    }
  });
  return bad;
}

/** The finding list of one package, as reviewed and exempted (rule and place only, sorted). */
export const findingDetail = (findings: readonly Finding[]) => ({
  findings: findings.map((f) => ({ location: f.location, path: f.path, rule: f.rule, count: f.count })).toSorted((a, b) => canonicalJson(a).localeCompare(canonicalJson(b))),
});

export function decideSensitive(findings: readonly Finding[], packages: readonly Triple[], rootIndex: number, decisions: readonly PackageDecision[], registry: readonly Triple[], registeredRules: ReadonlySet<string>, hash: HashFn = INTL.hash, rootContentExemption = false): { codes: string[]; requests: DecisionRequest[] } {
  const codes = new Set<string>();
  const requests: DecisionRequest[] = [];
  const byPackage = new Map<number, Finding[]>();
  for (const f of findings) byPackage.set(f.package, [...(byPackage.get(f.package) ?? []), f]);
  for (const [i, list] of [...byPackage.entries()].toSorted(([a], [b]) => a - b)) {
    // 2026-11-26 revision (prototype period, pending the user's confirmation; spec 051 revision log): the root package
    // may get the same platform-admin exemption as a dependency, but only for hits inside file contents (e.g. a plugin's
    // published synthetic sample CSV) of a root identical to a public registry record. Hits in its name, version or
    // paths, and registered formats, stay never exemptible.
    const rootExemptible = rootContentExemption && i === rootIndex && list.every((f) => f.location === 'content') && packages[i] !== undefined && inRegistry(packages[i]!, registry);
    if (i === rootIndex && !rootExemptible) codes.add('sensitive-root');
    if (list.some((f) => registeredRules.has(f.rule))) codes.add('sensitive-registered-format');
    if ((i === rootIndex && !rootExemptible) || list.some((f) => registeredRules.has(f.rule))) continue;
    const p = packages[i];
    if (p === undefined) {
      codes.add('sensitive-dependency-unverifiable');
      continue;
    }
    const detail = findingDetail(list);
    const sha = detailSha256(detail, hash);
    if (decisions.some((d) => d.kind === 'sensitive-exemption' && same(d, p) && d.detailSha256 === sha)) continue;
    if (inRegistry(p, registry)) requests.push({ kind: 'sensitive-exemption', ...tripleOf(p), detail });
    else codes.add('sensitive-dependency-unverifiable');
  }
  return { codes: [...codes].toSorted(), requests };
}

/**
 * Builds (AC13, scheme B): a package with an install script needs an effective build approval for its triple; an archive
 * with any install script needs every one of its packages identical to a public registry record.
 */
export function decideBuilds(packages: readonly (Triple & { hasInstallScript: boolean; installScripts?: readonly string[] })[], decisions: readonly PackageDecision[], registry: readonly Triple[]): { codes: string[]; requests: DecisionRequest[] } {
  const scripted = packages.filter((p) => p.hasInstallScript);
  if (scripted.length === 0) return { codes: [], requests: [] };
  if (packages.some((p) => !inRegistry(p, registry))) return { codes: ['build-closure-unverifiable'], requests: [] };
  const requests: DecisionRequest[] = [];
  for (const p of scripted) {
    if (decisions.some((d) => d.kind === 'build-approval' && same(d, p))) continue;
    requests.push({ kind: 'build-approval', ...tripleOf(p), detail: { scripts: [...(p.installScripts ?? [])].toSorted() } });
  }
  return { codes: [], requests };
}

/**
 * An acceptance counts only unexpired, only for the exact finding the scanner reported now (its detail digest is that of
 * `{ id, severity }` from the scanner, so a mislabelled or since-raised severity never matches), and for a CRITICAL finding
 * only with a second platform admin's confirmation (security review H1: the finding's severity decides, not the label).
 */
export const acceptanceEffective = (d: PackageDecision, v: Pick<Vulnerability, 'id' | 'severity'>, now: Date, hash: HashFn = INTL.hash) =>
  d.kind === 'vuln-acceptance' && d.detailSha256 === detailSha256({ id: v.id, severity: v.severity }, hash) && d.expiresAt !== null && d.expiresAt.getTime() > now.getTime() && (v.severity !== 'CRITICAL' || d.secondApprover !== null);

export function decideVulns(vulns: readonly Vulnerability[], decisions: readonly PackageDecision[], registry: readonly Triple[], now: Date, hash: HashFn = INTL.hash): { codes: string[]; requests: DecisionRequest[] } {
  const codes = new Set<string>();
  const requests: DecisionRequest[] = [];
  for (const v of vulns) {
    if (v.severity !== 'HIGH' && v.severity !== 'CRITICAL') continue;
    if (decisions.some((d) => same(d, v) && acceptanceEffective(d, v, now, hash))) continue;
    if (inRegistry(v, registry)) requests.push({ kind: 'vuln-acceptance', ...tripleOf(v), detail: { id: v.id, severity: v.severity } });
    else codes.add('vulnerable');
  }
  return { codes: [...codes].toSorted(), requests };
}

export function decideIntake(report: IntakeReport, vulns: readonly Vulnerability[], ctx: IntakeContext): IntakeDecision {
  const codes = new Set(report.rejects.map((r) => r.code));
  const root = rootOf(report, ctx.entryPackageName);
  if (root.code !== undefined) codes.add(root.code);
  if (nonRegistrySpecs(report.packages).length > 0) codes.add('non-registry-spec');
  if (ctx.conflicts.length > 0) codes.add('name-version-conflict');
  const s = decideSensitive(report.findings, report.packages, root.index, ctx.decisions, ctx.registry, ctx.registeredRules, ctx.hash, ctx.rootContentExemption === true);
  const b = decideBuilds(report.packages, ctx.decisions, ctx.registry);
  const v = decideVulns(vulns, ctx.decisions, ctx.registry, ctx.now, ctx.hash);
  for (const c of [...s.codes, ...b.codes, ...v.codes]) codes.add(c);
  const requests = [...s.requests, ...b.requests, ...v.requests];
  // Defence in depth: a request is only ever for a public, identical triple.
  if (requests.some((r) => !inRegistry(r, ctx.registry))) codes.add('decision-unverifiable');
  if (codes.size > 0) return { outcome: 'rejected', codes: [...codes].toSorted(), requests: [] };
  return { outcome: requests.length > 0 ? 'needs-decision' : 'pending-review', codes: [], requests };
}
