export { DshAdapter, type DshAdapterOptions } from './adapter.ts';
export { compilePatches, type PatchFile } from './compile.ts';
export { DIALECTS, dialectFor, type DshDialect, type InsertEntry, type LayerEntry, type PatchEntry } from './dialects/index.ts';
export { DshAcpDriver, rejectPermission } from './driver.ts';
export { parseRowShapes, restrictedRows, type BaseRowShape, type RowPackageRule, type RowShape } from './dump-config.ts';
export { redact, redactText } from './redact.ts';
export { productionVersion, supportMatrix, type SupportMatrix } from './support-matrix.ts';
