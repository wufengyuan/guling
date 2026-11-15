#!/usr/bin/env bash
# Spec 019 T011 / AC1: upgrade a stack created by the pre-4.3a code to 4.3a without wiping volumes, then check that
# existing handles, the SSO binding and old checkpoints survive and the retired passwords no longer work.
#
#   tools/stack/scripts/pre-43a-upgrade.sh [<pre-4.3a commit>]     (default: HEAD — 4.3a is the uncommitted work tree)
#
# The old code runs from a git worktree at .tmp/pre43a (gitignored) sharing this checkout's deploy/compose/.env and
# .generated/ (symlinks), exactly as an in-place upgrade of one checkout would; COMPOSE_PROJECT_NAME=guling makes both
# trees use the same volumes. Wipes the local stack first (pnpm stack:reset). Synthetic data only. Prints counts and
# fingerprints, never secret values.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
commit=${1:-HEAD}
wt="$root/.tmp/pre43a"
export COMPOSE_PROJECT_NAME=guling
export COMPOSE_PROFILES=sso
compose=(docker compose -f "$root/deploy/compose/docker-compose.yml" --env-file "$root/deploy/compose/.env")
owner_sql() { "${compose[@]}" exec -T postgres psql -U guling_owner -d guling -Atq -c "$1"; }

cleanup() { git -C "$root" worktree remove --force "$wt" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== 1. 清空本地栈，检出 4.3a 之前的提交 $(git -C "$root" rev-parse --short "$commit") 到 $wt"
(cd "$root" && pnpm -s stack:reset >/dev/null)
cleanup
git -C "$root" worktree add --detach "$wt" "$commit" >/dev/null
ln -s "$root/deploy/compose/.env" "$wt/deploy/compose/.env"
ln -s "$root/deploy/compose/.generated" "$wt/deploy/compose/.generated"
(cd "$wt" && pnpm install --offline --frozen-lockfile >/dev/null)

echo "== 2. 旧代码：stack:up（sso）与冒烟（建立句柄、SSO 绑定与检查点）"
# Pre-build the old images one at a time with retries (the old stack:up builds in parallel, which fails on flaky networks).
export DSH_VERSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$wt/packages/kernel-dsh/support-matrix.json','utf8')).production)")
old_compose=(docker compose -f "$wt/deploy/compose/docker-compose.yml" --env-file "$wt/deploy/compose/.env")
(cd "$wt" && node -e "require('child_process')" && pnpm -s stack:ps >/dev/null 2>&1 || true) # writes the old .env keys and .generated files
for svc in migrate data-plane model-gateway connector-synthetic sim-model runtime-dsh edge; do
  for i in 1 2 3 4 5 6 7 8; do "${old_compose[@]}" build "$svc" >/dev/null 2>&1 && break; sleep 15; done
done
(cd "$wt" && pnpm -s stack:up)
(cd "$wt" && pnpm -s stack:smoke) || echo "（旧代码冒烟有失败项，继续：只需要它产生的数据）"
before_handles=$(owner_sql "select count(*) from entity_handles")
before_fp=$(owner_sql "select string_agg(fingerprint, ',' order by scheme) from handle_key_fingerprints")
before_sso=$(owner_sql "select string_agg(login || ':' || left(idp_subject_hmac, 12), ',' order by login) from members where idp_subject_hmac is not null")
before_cp=$(owner_sql "select count(*) from audit_checkpoints")
before_kid=$(owner_sql "select string_agg(distinct kid, ',') from audit_checkpoints")
echo "旧：句柄 $before_handles 条，主密钥指纹 ${before_fp:0:16}…，SSO 绑定 [$before_sso]，检查点 $before_cp 个（kid $before_kid）"
[ "$before_handles" -gt 0 ] && [ -n "$before_sso" ] && [ "$before_cp" -gt 0 ] || { echo "旧数据不完整：句柄 / SSO 绑定 / 检查点须都有"; exit 1; }
"${compose[@]}" down >/dev/null 2>&1 || true

echo "== 3. 4.3a：stack:up（不清数据卷）与冒烟"
(cd "$root" && pnpm -s stack:up)
(cd "$root" && pnpm -s stack:smoke)

echo "== 4. 断言"
after_handles=$(owner_sql "select count(*) from entity_handles")
after_fp=$(owner_sql "select string_agg(fingerprint, ',' order by scheme) from handle_key_fingerprints")
after_sso=$(owner_sql "select string_agg(login || ':' || left(idp_subject_hmac, 12), ',' order by login) from members where idp_subject_hmac is not null")
fail=0
[ "$after_fp" = "$before_fp" ] && echo "✔ 句柄主密钥指纹不变（data-plane 已以同一主密钥启动）" || { echo "✘ 指纹改变"; fail=1; }
[ "$after_handles" -ge "$before_handles" ] && echo "✔ 已有句柄保留（$before_handles → $after_handles）" || { echo "✘ 句柄减少"; fail=1; }
[ "$after_sso" = "$before_sso" ] && echo "✔ SSO 绑定不变（冒烟以该成员经 SSO 登录）" || { echo "✘ SSO 绑定改变"; fail=1; }
if (cd "$root" && pnpm -s audit:verify --deep >/dev/null); then echo "✔ 旧检查点（kid $before_kid）可验证"; else echo "✘ audit:verify --deep 失败"; fail=1; fi
(cd "$root" && npx vitest run --project isolation packages/db/test/roles-openbao.isolation.test.ts >/dev/null) && echo "✔ .env 旧口令与 archiver 旧口令失效、静态角色轮换无失败（roles-openbao 隔离测试）" || { echo "✘ roles-openbao 隔离测试失败"; fail=1; }
exit $fail
