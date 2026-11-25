import type { DshDialect } from './types.ts';
import { v0_2_2 } from './v0_2_2.ts';
import { v0_2_2_rc2 } from './v0_2_2_rc2.ts';

/** Newest first. Adding a DSH version = extend a versionRange (L0) or add a dialect here (L1). */
export const DIALECTS: readonly DshDialect[] = [v0_2_2_rc2, v0_2_2];

export function dialectFor(version: string): DshDialect | undefined {
  return DIALECTS.find((d) => d.versionRange.includes(version));
}

export type { DshDialect, InsertEntry, LayerEntry, PatchEntry, RawNotification } from './types.ts';
