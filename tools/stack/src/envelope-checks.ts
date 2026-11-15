// Smoke steps of spec 020 (AC17, M3): the demo tenant's data is ciphertext only, both DEK series have a current
// version, the archiver's checkpoints are v2 with full KCVs, and the one-time backfill identity does not exist outside
// its window. Owner reads through the postgres container socket; never prints content.
import type { Check, CheckResult } from './check-types.ts';
import { identityState, localCryptoDeps } from './crypto-cli.ts';
import { stackPaths, stackRunner } from './compose.ts';
import { ownerSql } from './openbao.ts';

const fail = (name: string, error: unknown): CheckResult => ({ name, ok: false, detail: String(error instanceof Error ? error.message : error).slice(0, 300) });

export const envelopeCheck: Check = async (env) => {
  const name = 'REQ-OPS-004 信封加密：演示租户的会话事件、标题、待办、写操作参数与理由在库中只有密文；两个 DEK 系列都有当前版本；检查点为 v2 且记录完整 KCV';
  try {
    const r = stackRunner();
    const code = env.DEMO_TENANT_CODE ?? 'demo-hospital';
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(code)) return { name, ok: false, detail: '租户代码格式不符' };
    const out = ownerSql(
      r,
      `with t as (select id from tenants where code = '${code}')
       select
         (select count(*) from pg_attribute where attnum > 0 and not attisdropped and (attrelid::regclass::text, attname) in (('sessions','title'),('session_events','payload'),('approvals','question'),('tool_writes','args'),('space_grants','reason'),('break_glass','reason'),('entity_handles','sealed'))),
         (select count(*) from session_events where tenant_id = (select id from t)),
         (select count(*) from sessions where tenant_id = (select id from t) and title_enc is not null),
         (select count(*) from approvals where tenant_id = (select id from t)),
         (select count(*) from tool_writes where tenant_id = (select id from t)),
         (select string_agg(distinct purpose, ',' order by purpose) from tenant_data_keys where tenant_id = (select id from t) and retired_at is null),
         (select count(*) from audit_checkpoints c where c.tenant_id = (select id from t) and (c.body::jsonb ->> 'v') = '2'),
         (select count(*) from audit_checkpoints c, jsonb_array_elements(c.body::jsonb -> 'keys') k where c.tenant_id = (select id from t) and k ->> 'kcv' ~ '^[0-9a-f]{64}$');\n`,
    ).trim();
    const [plainCols, events, titles, approvals, writes, series, v2, kcvs] = out.split('|');
    const ok = plainCols === '0' && Number(events) > 0 && Number(titles) > 0 && Number(approvals) > 0 && series === 'columns,handles' && Number(v2) > 0 && Number(kcvs) > 0;
    return { name, ok, detail: `明文列 ${plainCols}，事件 ${events}，加密标题 ${titles}，待办 ${approvals}，写操作 ${writes}，当前 DEK 系列 ${series}，v2 检查点 ${v2}，记录的 KCV ${kcvs}` };
  } catch (error) {
    return fail(name, error);
  }
};

export const backfillIdentityCheck: Check = async () => {
  const name = 'REQ-OPS-004 回填身份：窗口外不存在 AppRole guling-backfill、可登录的 guling_backfill 与其 pg_hba 行（规格 020 M3）';
  try {
    const s = identityState(localCryptoDeps(stackRunner(), stackPaths(), () => undefined));
    const ok = s.window !== null || (!s.appRole && !s.canLogin && !s.hbaRule);
    return { name, ok, detail: JSON.stringify(s) };
  } catch (error) {
    return fail(name, error);
  }
};
