// Spec 041 (R122, AC1): the platform definer functions (`platform_*`, `market_platform_*`, `market_fallback_*`,
// `instances_with_archive`) are called only from the market repositories, the intake worker and the revocation module;
// the platform tables are named only in migrations. The database cannot tell which code path a `p_actor` came from, so the
// call sites themselves are kept few and reviewable.

export interface PlatformCallProblem {
  file: string;
  line: number;
  text: string;
  kind: 'function' | 'table';
}

const CALL_SITES = [/^packages\/db\/src\/market\.ts$/, /^packages\/db\/src\/installs\.ts$/, /^packages\/core\/src\/market\/intake-worker\.ts$/, /^packages\/core\/src\/market\/revocation\.ts$/, /^packages\/db\/migrations\//];
const FUNCTION = /\b(platform_(?:market|intake|revocation|decision|version|decisions)_[a-z_]*|market_platform_[a-z_]+|market_fallback_[a-z_]+|instances_with_archive)\s*\(/;
const TABLE = /\b(platform_plugin_entries|platform_plugin_versions|platform_archive_chunks|plugin_package_decisions|plugin_package_requests|public_registry_records|revoked_archives|platform_revocation_requests|vulndb_imports)\b/;

/** Source files (repository-relative path and text) that call a platform function or name a platform table outside the allowed places. */
export function platformCallsOutsideAllowed(files: { file: string; source: string }[]): PlatformCallProblem[] {
  const problems: PlatformCallProblem[] = [];
  for (const { file, source } of files) {
    if (/\/test\/|\.test\.ts$/.test(file) || file.startsWith('tools/docs-gate/')) continue;
    const lines = source.split('\n');
    for (const [i, line] of lines.entries()) {
      const code = line.replace(/^\s*(\/\/|\*|\/\*|--).*$/, '');
      if (FUNCTION.test(code) && !CALL_SITES.some((re) => re.test(file))) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120), kind: 'function' });
      if (TABLE.test(code.replace(/\btenant_revoked_archives\b/g, '')) && !file.startsWith('packages/db/migrations/')) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120), kind: 'table' });
    }
  }
  return problems;
}

/**
 * Spec 041 AC5 (design "依赖边界"): the host side never unpacks an archive — `apps/server` and `apps/runtime-host/src`
 * do not import the archive readers (`untar`, `readArchive`, `packageJsonOf`); only the intake sandbox script does.
 */
export function archiveParsingOnHost(files: { file: string; source: string }[]): PlatformCallProblem[] {
  const problems: PlatformCallProblem[] = [];
  for (const { file, source } of files) {
    if (!/^apps\/(server\/src|runtime-host\/src)\//.test(file)) continue;
    for (const [i, line] of source.split('\n').entries()) {
      const code = line.replace(/^\s*(\/\/|\*|\/\*).*$/, '');
      // Spec 043 T006: the archive build functions moved to core are host-forbidden as well.
      if (/\b(untar|readArchive|packageJsonOf|packFiles|packDir|resolveClosure|registryClient|archiveBytes|closure)\b/.test(code)) problems.push({ file, line: i + 1, text: line.trim().slice(0, 120), kind: 'function' });
    }
  }
  return problems;
}
