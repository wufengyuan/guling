// Re-export of the archive primitives (they live in @guling/core so the package source can read archives too).
export { gzipFixed, integrityOf, readArchive, sha256Hex, tar, untar, type ArchiveDoc, type TarEntry } from '@guling/core';
