// Spec 027 AC13 / AC17: the expected "判定正确" table, written apart from the implementation. Changes need a security
// review (design "判定正确"的期望表). Access policy v1 (ACCESS_POLICY): clinical / qc_audit L2, research L1.
// Executor rows (T012, with 4.10) and disclosure assertions (T011, with 4.11) are not part of this table yet.

export type Purpose = 'clinical' | 'qc_audit' | 'research';
export type Template = 'lake_icd_lookup' | 'lake_admission_stats' | 'lake_los_stats' | 'lake_encounter_list' | 'lake_discharge_notes';

export interface Expected {
  decision: 'allow' | 'redact' | 'deny';
  /** Denial text the model sees. */
  text?: string;
  /** The token's level (= the decision's allowed level) when the connector is called. */
  level?: 'L1' | 'L2';
  sourceRole?: 'L1' | 'L2';
  listed: boolean;
  called: boolean;
  /** Fields replaced by the bus with `[已裁剪：Lx]`. */
  redactedFields?: string[];
  /** Fields that carry `lake:` handles (`h_…`). */
  handleFields?: string[];
}

const R_LEVEL = '用途不允许访问该级别的数据';
const R_IDENT = '该用途不能按个体标识查询';
export const R_NONPROD = '该实例不能访问数据湖';

/** Production root sessions (`space`, trial false, not an evaluation) and personal instances (≤ L2): the same table. */
export const ROOT: Record<Purpose, Record<Template, Expected>> = {
  clinical: {
    lake_icd_lookup: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_admission_stats: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_los_stats: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_encounter_list: { decision: 'redact', level: 'L2', sourceRole: 'L2', listed: true, called: true, redactedFields: ['name'], handleFields: ['patient', 'encounter'] },
    lake_discharge_notes: { decision: 'redact', level: 'L2', sourceRole: 'L2', listed: true, called: true, redactedFields: ['note'], handleFields: ['encounter'] },
  },
  qc_audit: {
    lake_icd_lookup: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_admission_stats: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_los_stats: { decision: 'allow', level: 'L2', sourceRole: 'L1', listed: true, called: true },
    lake_encounter_list: { decision: 'redact', level: 'L2', sourceRole: 'L2', listed: true, called: true, redactedFields: ['name'], handleFields: ['patient', 'encounter'] },
    lake_discharge_notes: { decision: 'redact', level: 'L2', sourceRole: 'L2', listed: true, called: true, redactedFields: ['note'], handleFields: ['encounter'] },
  },
  research: {
    lake_icd_lookup: { decision: 'allow', level: 'L1', sourceRole: 'L1', listed: true, called: true },
    lake_admission_stats: { decision: 'allow', level: 'L1', sourceRole: 'L1', listed: true, called: true },
    lake_los_stats: { decision: 'allow', level: 'L1', sourceRole: 'L1', listed: true, called: true },
    lake_encounter_list: { decision: 'deny', text: R_LEVEL, listed: false, called: false },
    // Called with a patient handle: the identifying-parameter rule comes first (spec 017 AC4 rule 6).
    lake_discharge_notes: { decision: 'deny', text: R_IDENT, listed: false, called: false },
  },
};

/** research without the patient argument: the level rule. */
export const RESEARCH_NOTES_WITHOUT_PATIENT: Expected = { decision: 'deny', text: R_LEVEL, listed: false, called: false };

/** Instance classes (AC17): allowed ones use ROOT; every other one is denied for every purpose and template. */
export const INSTANCE_CLASSES = {
  personal: 'root',
  'space (production)': 'root',
  authoring: 'nonprod',
  'trial pool': 'nonprod',
  evaluation: 'nonprod',
  'class missing': 'nonprod',
} as const;

export const NONPROD: Expected = { decision: 'deny', text: R_NONPROD, listed: false, called: false };

/** Scope column (`lake_encounter_list`, `synthetic-team`, clinical). */
export const SCOPE = {
  own: { careTeamCondition: true, tokenScope: 'own' },
  space: { careTeamCondition: false, tokenScope: 'space' },
  /** A regular member's active break-glass raises own → space. */
  breakGlassRegular: { careTeamCondition: false, tokenScope: 'space' },
  /** Via a grant: not raised. */
  breakGlassViaGrant: { careTeamCondition: true, tokenScope: 'own' },
} as const;

/** rowScope column (`lake_encounter_list`, clinical): the connector refuses, the bus hides the text (identifiers declared). */
export const ROW_SCOPE = {
  'space-only own': { text: '工具返回错误（详情已隐藏）', connectorError: 'lake-scope' },
  'space-only space': { ok: true },
  'none own': { text: '工具返回错误（详情已隐藏）', connectorError: 'lake-scope' },
  'none space': { text: '工具返回错误（详情已隐藏）', connectorError: 'lake-scope' },
} as const;

/** Authoring sessions never see tools declaring identifiers or handle parameters (spec 043 AC4): "tool not found". */
export const AUTHORING_IDENTIFIER_TEXT = '工具不存在或暂不可用';
