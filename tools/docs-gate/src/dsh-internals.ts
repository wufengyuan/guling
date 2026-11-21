// Spec 040 T019 (REQ-KER-011, ADR-0045): the `dsh plugin` command line exists only in the kernel-dsh dialects. Every
// other component receives the prepared argv as opaque data (ExecSpec) and never builds it itself.

export interface DshCommandProblem {
  file: string;
  line: number;
  text: string;
}

// The upgrade check (pnpm kernel:check) takes the verify command and parser from the dialect as well.
const ALLOWED = /^packages\/kernel-dsh\/src\/dialects\//;
// A string literal that spells the command (`'dsh plugin …'`) or an argv fragment (`'plugin', '--profile'`) / the
// configuration dump (`'--dump-config'`).
// Spec 041: the approved-build fragments (`--config.dangerously-allow-all-builds`, the per-package allowlist key) as well,
// in every spelling. Scope: the source files the gate walks (apps, packages, tools; tests and `dialects/` excluded).
const PATTERNS = [/(['"`])\s*dsh\s+plugin\b[^'"`]*\1/, /(['"`])plugin\1\s*,\s*(['"`])--profile\2/, /(['"`])--dump-config\1/, /--config\.dangerously-allow-all-build[s]/, /--config\.allow-?[Bb]uilds/, /(['"`])allowBuilds\1/, /only[B]uiltDependencies/,
  // Kernel review L3: the camelCase, kebab and environment-variable spellings, and pnpm's own `--allow-build=` flag.
  /dangerously[A]llowAllBuilds/, /dangerously[-_]allow[-_]all[-_]builds/i, /(?:pnpm|npm)_config_(?:allow_builds|only_built_dependencies)/i, /--allow-buil[d]=/, /(['"`])allow-builds\1/];

/** Source files (repository-relative path and text) outside the dialects that spell a DSH plugin command. */
export function dshPluginCommandOutsideDialects(files: { file: string; source: string }[]): DshCommandProblem[] {
  const problems: DshCommandProblem[] = [];
  for (const { file, source } of files) {
    if (ALLOWED.test(file) || /\/test\/|\.test\.ts$/.test(file)) continue;
    const lines = source.split('\n');
    for (const [i, line] of lines.entries()) {
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '');
      if (PATTERNS.some((p) => p.test(code))) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120) });
    }
  }
  return problems;
}

// Spec 043 (kernel review M5): the plugin-manager tool and action names, the Creator skill names and their directory key, and
// the package manager's registry variables are the dialect's alone. The upgrade check (kernel tooling that names contract
// cases and the host's own npm registry) is exempt; tests and documents are not scanned.
// Spec 044: the MCP client row's package name is the dialect's alone (`mcpServersOf` shape). Spec 046: so is the kernel's
// HTTP transport spelling.
const DIALECT_ONLY_TERMS = [/\bdsh-mcp-client\b/, /\bstreamable-http\b/, /\bplugin_manager\b/, /\binstall_bundle\b/, /\bcustomSkillDirs\b/, /\bagent-experience\b/, /\bcordis-plugin-development\b/, /\bediting-cordis-compositions\b/, /\bcordis-composition-reference\b/, /\bdsh-doc\b/, /\bpnpm_config_registry\b/, /\bnpm_config_registry\b/,
  // Spec 050 AC9: the kernel's own packages a plugin row may (or may not) load are named only in the dialects.
  /\bdsh-skill-filesystem\b/, /\bdsh-tool-bash\b/, /\bdsh-tool-web\b/, /\bdsh-mcp-manager\b/, /\bdsh-agent-preset\b/];
// The intake scan script names the MCP client package for its display-only content-kind hint (spec 041, never a decision).
// Spec 050: kernel-dsh's test helper resolves the Creator skills from the local agent-preset package (development only).
const TERMS_EXEMPT = /^(packages\/kernel-dsh\/src\/dialects\/|packages\/kernel-dsh\/src\/testing\.ts$|tools\/kernel-upgrade-check\/|apps\/runtime-host\/sandbox\/intake\.ts$)/;

/** Source lines outside the dialects that spell a dialect-only term. */
export function dialectTermsOutsideDialects(files: { file: string; source: string }[]): DshCommandProblem[] {
  const problems: DshCommandProblem[] = [];
  for (const { file, source } of files) {
    if (TERMS_EXEMPT.test(file) || /\/test\/|\.test\.tsx?$/.test(file)) continue;
    for (const [i, line] of source.split('\n').entries()) {
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '');
      if (DIALECT_ONLY_TERMS.some((p) => p.test(code))) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120) });
    }
  }
  return problems;
}

// Spec 043 AC8: the cross-member system functions of authoring (metadata only) are called only by the authoring service's
// scheduled tasks (and defined in migrations).
const SYSTEM_FN = /\bauthoring_system_[a-z_]+\b/;
const SYSTEM_ALLOWED = /^(packages\/db\/migrations\/|packages\/db\/src\/authoring\.ts$|packages\/core\/src\/authoring\/authoring-service\.ts$)/;

export function authoringSystemCallsOutsideAllowed(files: { file: string; source: string }[]): DshCommandProblem[] {
  const problems: DshCommandProblem[] = [];
  for (const { file, source } of files) {
    if (SYSTEM_ALLOWED.test(file) || /\/test\/|\.test\.tsx?$/.test(file)) continue;
    for (const [i, line] of source.split('\n').entries()) {
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '');
      if (SYSTEM_FN.test(code)) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120) });
    }
  }
  return problems;
}
