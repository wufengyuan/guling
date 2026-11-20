// Spec 041 (extracted from tools/plugin-fixtures, spec 040 design 10); spec 043 T006: the implementation moved to
// `@guling/core` (`dsh-plugins/archive-build.ts`) so the authoring packing sandbox uses the very same code. This module
// re-exports it unchanged for the archive tools and the fixture build.
export { ArchiveBuildError, archiveBytes, checkDependencySpecs, checkFileName, closure, lockfileOf, packDir, packFiles, resolveClosure, satisfies, type BuiltPackage } from '@guling/core/archive-build';
