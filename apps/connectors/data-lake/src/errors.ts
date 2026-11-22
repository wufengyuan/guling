// Fixed failure texts and codes of the lake connector (spec 027 design "错误码"; docs/04-api/mcp/guling-tools.md).
// The code travels as `_meta.guling.errorCode` and is audited; the text never carries arguments or database errors.
import { ToolFailure } from '@guling/mcp-kit/plugin';

export const LAKE_ERRORS = {
  'lake-unbound': '本租户未接入数据湖',
  'lake-source-disabled': '数据湖数据源已停用',
  'lake-unavailable': '数据湖暂不可用',
  'lake-scope': '数据湖未配置本人负责范围',
  'lake-narrow': '查询范围过窄，结果不予返回',
  'lake-too-large': '结果过大，请缩小时间范围',
  'lake-budget': '数据湖查询过于频繁，请稍后再试',
  'lake-paused': '过窄查询次数过多，统计查询已暂停一小时',
  'lake-not-found': '未找到患者',
  'lake-invalid': '参数不正确',
} as const;

export type LakeErrorCode = keyof typeof LAKE_ERRORS;

export const lakeFailure = (code: LakeErrorCode): ToolFailure => new ToolFailure(LAKE_ERRORS[code], code);
