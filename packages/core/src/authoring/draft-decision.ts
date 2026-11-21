// Draft decision (spec 043 AC8, design 2.4): a pure function over the validated intake report of a packed workspace plugin
// and the facts the server gathered (the packing relay's served packages, the author view's triples, the dependency
// triples whose findings were already decided at intake, reserved and colliding names). Fail closed: anything not
// positively allowed rejects with a closed reason code. Never returns finding text — only package index, place, rule, count.
import type { ProfilePreparation } from '@guling/kernel-port';
import { kernelScopeContent } from '../dsh-plugins/preparation.ts';
import { nonRegistrySpecs } from '../market/intake-decision.ts';
import type { IntakeReport, Triple } from '../market/types.ts';

export interface DraftContext {
  /** Package files the packing sandbox's relay recorded (host-side fact). */
  served: readonly { name: string; version: string }[];
  /** Triples of the author view at packing time (archives the member could resolve from). */
  viewTriples: readonly Triple[];
  /** Dependency triples whose other findings are acceptable: published / withdrawn visible archives, or the member's own
   * pending-review archives without an open package decision request (`authoring_dependency_triples`). */
  acceptedTriples: readonly Triple[];
  /** Root names a draft may not take (lower case): platform market entries and the kernel's base composition packages. */
  reservedRootNames: ReadonlySet<string>;
  /**
   * Package names a draft may not use (compared in lower case): base composition and Guling patch-layer packages (`triple`
   * absent: always a collision), and the packages of every other archive in the instance's effective set (`triple`: an
   * identical dependency triple is shared, not a collision; a root package always collides).
   */
  collisions: readonly { name: string; triple?: Triple }[];
  /** Deployment-registered identifier formats (never acceptable anywhere). */
  registeredRules: ReadonlySet<string>;
  /** Spec 050 AC6: the preparation ports of the configured kernels with profile preparation (kernel-scope package check). */
  kernelPreps: readonly ProfilePreparation[];
}

export type DraftCode =
  | 'root-missing' | 'non-registry-spec' | 'sensitive-root' | 'sensitive-registered-format' | 'sensitive-dependency-unverifiable'
  | 'pack-untraceable' | 'draft-install-script' | 'draft-name-collision' | 'draft-name-reserved' | 'kernel-package-row' | (string & {});

export interface DraftFinding {
  package: number;
  location: 'content' | 'path' | 'string';
  /** Placeholder for path findings (`<redacted-path-N>`), else the file path inside the package. */
  path: string;
  rule: string;
  count: number;
}

export interface DraftDecision {
  outcome: 'ready' | 'rejected';
  codes: DraftCode[];
  findings: DraftFinding[];
}

const key = (t: Triple) => `${t.name}@${t.version}#${t.integrity}`;

export function decideDraft(report: IntakeReport, ctx: DraftContext): DraftDecision {
  const codes = new Set<string>(report.rejects.map((r) => r.code));
  // 1. Structure: the root package is manifest.root only.
  const rootIndex = report.root === null ? -1 : report.packages.findIndex((p) => p.name === report.root!.name && p.version === report.root!.version);
  if (rootIndex < 0) codes.add('root-missing');
  if (nonRegistrySpecs(report.packages).length > 0) codes.add('non-registry-spec');

  // 2. Sensitive data: any finding in the root package, any registered format anywhere; a dependency's other findings only
  // when its triple was already decided at intake.
  const accepted = new Set(ctx.acceptedTriples.map(key));
  for (const f of report.findings) {
    if (ctx.registeredRules.has(f.rule)) codes.add('sensitive-registered-format');
    if (f.package === rootIndex) {
      codes.add('sensitive-root');
      continue;
    }
    const p = report.packages[f.package];
    if (p === undefined || !accepted.has(key(p))) codes.add('sensitive-dependency-unverifiable');
  }

  // 3. Traceability: every dependency package is a triple of the author view and was served to this packing.
  const view = new Set(ctx.viewTriples.map(key));
  const served = new Set(ctx.served.map((s) => `${s.name}@${s.version}`));
  report.packages.forEach((p, i) => {
    if (i === rootIndex) return;
    if (!view.has(key(p)) || !served.has(`${p.name}@${p.version}`)) codes.add('pack-untraceable');
  });

  // 4. Authoring generations never build (coordinator decision 5): any install script rejects.
  if (report.packages.some((p) => p.hasInstallScript)) codes.add('draft-install-script');

  // 5. Names: no package may shadow the base, the patch layer or another archive of the effective set; the root may not
  // take a reserved name. Case-insensitive.
  for (const [i, p] of report.packages.entries()) {
    const lower = p.name.toLowerCase();
    for (const c of ctx.collisions) {
      if (c.name.toLowerCase() !== lower) continue;
      const shared = i !== rootIndex && c.triple !== undefined && key(c.triple) === key(p);
      if (!shared) codes.add('draft-name-collision');
    }
  }
  if (rootIndex >= 0 && ctx.reservedRootNames.has(report.packages[rootIndex]!.name.toLowerCase())) codes.add('draft-name-reserved');

  // 6. Spec 050 AC6: no package, bundled dependency or `node_modules/<scope>/` path of a kernel's own scope.
  if (kernelScopeContent(ctx.kernelPreps, report.packages, report.files.map((f) => f.path))) codes.add('kernel-package-row');

  const findings = report.findings.map((f) => ({ package: f.package, location: f.location, path: f.path, rule: f.rule, count: f.count }));
  return codes.size > 0 ? { outcome: 'rejected', codes: [...codes].toSorted(), findings } : { outcome: 'ready', codes: [], findings };
}
