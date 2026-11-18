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
