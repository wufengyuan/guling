// Spec 045 AC11 (design 4): the confirmation form only offers tightening choices (spec 044's rule, `confirmationProblem`):
// level ≥ declared, field levels ≥ declared, purposes ⊆ declared, identifiers / handleParams only added to, scopeSupport only
// narrowed (claims → none). Pure, so the form and its test use the same function.

export const LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type Level = (typeof LEVELS)[number];
export interface DeclaredTool {
  kind?: string;
  level: Level;
  purposes: string[];
  fieldLevels?: Record<string, Level>;
  identifiers?: Record<string, string>;
  handleParams?: Record<string, string>;
  scopeSupport: 'none' | 'claims';
}

const rank = (l: string) => LEVELS.indexOf(l as Level);

export function tighteningOptions(d: DeclaredTool): {
  levels: Level[];
  fieldLevels: Record<string, Level[]>;
  purposes: string[];
  scopeSupport: ('none' | 'claims')[];
  /** Declared identifiers / handle parameters stay (fixed); more may be added. */
  fixedIdentifiers: Record<string, string>;
  fixedHandleParams: Record<string, string>;
  claimsAcceptable: boolean;
} {
  return {
    levels: LEVELS.filter((l) => rank(l) >= rank(d.level)),
    fieldLevels: Object.fromEntries(Object.entries(d.fieldLevels ?? {}).map(([k, l]) => [k, LEVELS.filter((x) => rank(x) >= rank(l))])),
    purposes: [...d.purposes],
    scopeSupport: d.scopeSupport === 'claims' ? ['claims', 'none'] : ['none'],
    fixedIdentifiers: { ...d.identifiers },
    fixedHandleParams: { ...d.handleParams },
    claimsAcceptable: d.scopeSupport === 'claims',
  };
}

/** The UI's three-way role choice ↔ the API's RoleSet: "不限" null, "指定角色" a non-empty list, "全部禁止" []. */
export type RoleMode = 'any' | 'some' | 'none';
export const roleModeOf = (r: readonly string[] | null): RoleMode => (r === null ? 'any' : r.length === 0 ? 'none' : 'some');
export const roleSetOf = (mode: RoleMode, roles: readonly string[]): string[] | null => (mode === 'any' ? null : mode === 'none' ? [] : [...roles]);
