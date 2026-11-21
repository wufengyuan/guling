#!/usr/bin/env node
// pnpm crypto:<command> (spec 020): the one-time backfill identity's lifecycle (prepare / extend / run / status /
// finish / abort, M3), KEK rotation follow-ups (rewrap, verify-keys, rotate-dek, M10) and the residue drill (L3).
// Local: the root token and the owner's socket connection inside the postgres container; production: the same steps
// in the ceremony (docs/07-operations). Never prints a secret: only counts, versions and states.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dekWrapAad, kekUnwrap, kekWrap, parseWrapped } from '@guling/crypto';
import { Bao, BaoError, issueSecretId, opsToken, ownerSql, pathsOf, rootToken, staticRoleRequest, type Paths, type Runner } from './openbao.ts';
import { baoKv, seriesPath, type OpsKv } from './sm-secrets.ts';
import { composeRunner } from './runner.ts';
import { COMPOSE_DIR, composeArgs, ROOT } from './compose.ts';

export const BACKFILL = { role: 'guling-backfill', policy: 'guling-backfill', ip: '172.30.10.16', dbRole: 'guling-backfill', dbUser: 'guling_backfill' } as const;
export const HBA_FILE = '/var/lib/postgresql/data/guling_backfill_hba.conf';
export const HBA_LINE = `host guling ${BACKFILL.dbUser} ${BACKFILL.ip}/32 scram-sha-256`;
const TICKET = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-z0-9][a-z0-9-]{1,62}$/;
/** The full Transit wrapping format, the same pattern as the `tenant_data_keys_wrapped` CHECK (0019). */
export const WRAPPED = /^vault:v([1-9][0-9]{0,5}):[A-Za-z0-9+/]+={0,2}$/;

/**
 * A SQL string literal (standard_conforming_strings, the default: only the quote needs doubling). The statements go
 * through psql's stdin, so every value is quoted here — never spliced raw; NUL and line breaks are refused (a value
 * can never start a psql line).
 */
export function sqlLiteral(value: string): string {
  if (value.includes('\0') || /[\r\n]/.test(value)) throw new BaoError('SQL 字面量含不允许的字符');
  return `'${value.replaceAll("'", "''")}'`;
}
/** An integer literal; anything but a safe integer is refused. */
export function sqlInt(value: number): string {
  if (!Number.isSafeInteger(value)) throw new BaoError('SQL 整数字面量无效');
  return String(value);
}

/** What the commands need; tests pass fakes. */
export interface CryptoDeps {
  sql(statement: string): string;
  bao: Pick<Bao, 'run' | 'must' | 'json' | 'write'>;
  paths: Paths;
  policyText: string;
  log(line: string): void;
}

const roleIdFile = (p: Paths) => join(p.secrets, 'backfill_approle_role_id');
const secretIdFile = (p: Paths) => join(p.secrets, 'backfill_approle_secret_id');

function writeBootstrap(file: string, value: string): void {
  writeFileSync(file, value, { mode: 0o400 });
  chmodSync(file, 0o400);
}
function removeBootstrap(p: Paths): void {
  for (const f of [roleIdFile(p), secretIdFile(p)]) if (existsSync(f)) rmSync(f, { force: true });
}

/** Destroys every secret_id of the backfill AppRole by accessor (`secret_id_ttl` alone is not exact, T001 O10). */
function destroySecretIds(d: CryptoDeps): void {
  const list = d.bao.run(['list', '-format=json', `auth/approle/role/${BACKFILL.role}/secret-id`]);
  if (list.code !== 0) return;
  for (const accessor of JSON.parse(list.stdout || '[]') as string[]) d.bao.run(['write', '-format=json', `auth/approle/role/${BACKFILL.role}/secret-id-accessor/destroy`, '-'], JSON.stringify({ secret_id_accessor: accessor }));
}

function allowedRoles(d: CryptoDeps): string[] {
  const cfg = d.bao.json<{ data: { allowed_roles: string[] } }>(['read', 'database/config/guling']);
  return cfg.data.allowed_roles;
}
function setAllowedRoles(d: CryptoDeps, roles: string[]): void {
  d.bao.write('database/config/guling', { allowed_roles: roles });
}

function hba(d: CryptoDeps, line: string): void {
  d.sql(`copy (select ${sqlLiteral(line)}) to ${sqlLiteral(HBA_FILE)};\nselect pg_reload_conf();\n`);
}

/** Every step of finish / abort, each tolerant of "already undone" so that a failed prepare can call it too. */
function undo(d: CryptoDeps): void {
  const roles = (() => {
    try {
      return allowedRoles(d);
    } catch {
      return undefined;
    }
  })();
  if (roles?.includes(BACKFILL.dbRole)) setAllowedRoles(d, roles.filter((r) => r !== BACKFILL.dbRole));
  d.bao.run(['delete', `database/static-roles/${BACKFILL.dbRole}`]);
  destroySecretIds(d);
  d.bao.run(['delete', `auth/approle/role/${BACKFILL.role}`]);
  d.bao.run(['policy', 'delete', BACKFILL.policy]);
  removeBootstrap(d.paths);
  d.sql(`alter role ${BACKFILL.dbUser} nologin;\n`);
  hba(d, `# ${BACKFILL.dbUser}: no backfill window`);
}

/**
 * `prepare --until <time> --ticket <id>`: window, LOGIN, pg_hba line, policy, AppRole, static role, 0400 files. Opening (and
 * extending) the window also sets guling_backfill's VALID UNTIL to the deadline inside ops_backfill_window, so the database
 * itself refuses the password past it; closing moves it into the past.
 */
export function prepare(d: CryptoDeps, o: { until: Date; ticket: string }): void {
  if (!TICKET.test(o.ticket)) throw new BaoError('工单号格式不符');
  if (Number.isNaN(o.until.getTime())) throw new BaoError('--until 不是有效时间');
  d.sql(`select ops_backfill_window('open', ${sqlLiteral(o.until.toISOString())}::timestamptz, ${sqlLiteral(o.ticket)});\n`);
  try {
    d.sql(`alter role ${BACKFILL.dbUser} login;\n`);
    hba(d, HBA_LINE);
    d.bao.must(['policy', 'write', BACKFILL.policy, '-'], d.policyText);
    d.bao.write(`auth/approle/role/${BACKFILL.role}`, {
      token_policies: [BACKFILL.policy],
      token_no_default_policy: true,
      secret_id_bound_cidrs: [`${BACKFILL.ip}/32`],
      token_bound_cidrs: [`${BACKFILL.ip}/32`],
      secret_id_ttl: '24h',
      secret_id_num_uses: 3,
      token_ttl: '1h',
      token_max_ttl: '24h',
      token_type: 'service',
    });
    const roles = allowedRoles(d);
    if (!roles.includes(BACKFILL.dbRole)) setAllowedRoles(d, [...roles, BACKFILL.dbRole]);
    d.bao.write(`database/static-roles/${BACKFILL.dbRole}`, staticRoleRequest(BACKFILL.dbUser, '24h'));
    const roleId = d.bao.json<{ data: { role_id: string } }>(['read', `auth/approle/role/${BACKFILL.role}/role-id`]).data.role_id;
    writeBootstrap(roleIdFile(d.paths), roleId);
    writeBootstrap(secretIdFile(d.paths), issueSecretId(d.bao as Bao, BACKFILL.role));
    d.log(`回填窗口已开启（截止 ${o.until.toISOString()}，工单 ${o.ticket}）；身份只在 ${BACKFILL.ip}/32 可用，引导文件 0400`);
  } catch (error) {
    // Any failure: delete the files, destroy the secret_id, undo every step, close the window.
    try {
      undo(d);
    } finally {
      d.sql(`select ops_backfill_window('close', null, ${sqlLiteral(o.ticket)});\n`);
    }
    throw error;
  }
}

/** `prepare --extend --ticket <id>`: +24 h (capped at 7 days after opening, by the database) and a fresh secret_id. */
export function extend(d: CryptoDeps, ticket: string): string {
  if (!TICKET.test(ticket)) throw new BaoError('工单号格式不符');
  const until = d.sql(`select ops_backfill_window('extend', null, ${sqlLiteral(ticket)});\n`).trim();
  destroySecretIds(d);
  removeBootstrap(d.paths);
  writeBootstrap(roleIdFile(d.paths), d.bao.json<{ data: { role_id: string } }>(['read', `auth/approle/role/${BACKFILL.role}/role-id`]).data.role_id);
  writeBootstrap(secretIdFile(d.paths), issueSecretId(d.bao as Bao, BACKFILL.role));
  d.log(`回填窗口已延长至 ${until}（工单 ${ticket}）；已签发新 secret_id 并销毁旧的`);
  return until;
}

export interface Counts {
  table: string;
  column: string;
  rows: number;
}
export function plaintextCounts(d: CryptoDeps): Counts[] {
  return d
    .sql('select table_name, column_name, rows from ops_crypto_plaintext_counts();\n')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [table, column, rows] = l.split('|');
      return { table: table!, column: column!, rows: Number(rows) };
    });
}
export function pendingCounts(d: CryptoDeps): { tenant: string; table: string; rows: number }[] {
  return d
    .sql('select t.code, p.table_name, p.rows from ops_crypto_pending_counts() p join tenants t on t.id = p.tenant_id order by 1, 2;\n')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [tenant, table, rows] = l.split('|');
      return { tenant: tenant!, table: table!, rows: Number(rows) };
    });
}

/** `finish` (no plaintext left) or `abort` (rows may remain; a new prepare opens a new window). */
export function finish(d: CryptoDeps, o: { abort: boolean; ticket: string }): void {
  if (!TICKET.test(o.ticket)) throw new BaoError('工单号格式不符');
  if (!o.abort) {
    const left = plaintextCounts(d).filter((c) => c.rows > 0);
    if (left.length > 0) throw new BaoError(`仍有明文行，拒绝 finish：${left.map((c) => `${c.table}.${c.column}=${c.rows}`).join('，')}（未结束的行先排空；或 abort）`);
  }
  undo(d);
  d.sql(`select ops_backfill_window('close', null, ${sqlLiteral(o.ticket)});\n`);
  d.log(o.abort ? '回填窗口已中止：身份已撤销，剩余明文行待新窗口处理' : '回填窗口已关闭：身份已撤销，角色 NOLOGIN，pg_hba 行已删除');
}

/** The smoke's / server's outside-window check (M3): AppRole, LOGIN and the pg_hba line, against the declared window. */
export function identityState(d: CryptoDeps): { appRole: boolean; canLogin: boolean; hbaRule: boolean; window: string | null } {
  const appRole = d.bao.run(['read', '-format=json', `auth/approle/role/${BACKFILL.role}`]).code === 0;
  const [canLogin, hbaRule, window] = d.sql('select coalesce(can_login, false), hba_rule, coalesce(window_until::text, \'\') from backfill_identity_state();\n').trim().split('|');
  return { appRole, canLogin: canLogin === 't', hbaRule: hbaRule === 't', window: window === '' || window === undefined ? null : window };
}

// ── KEK rotation follow-ups (M10) ─────────────────────────────────────────────────────────────────────────────────

const kek = (purpose: 'columns' | 'handles', tenant: string) => `guling-${purpose === 'columns' ? 'tenant' : 'handles'}-${tenant}`;

function tenantsOf(d: CryptoDeps, code: string | 'all'): { id: string; code: string }[] {
  if (code !== 'all' && !CODE.test(code)) throw new BaoError('租户代码格式不符');
  return d
    .sql(`select id, code from tenants${code === 'all' ? '' : ` where code = ${sqlLiteral(code)}`} order by created_at;\n`)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [id, c] = l.split('|');
      return { id: id!, code: c! };
    })
    .filter((t) => UUID.test(t.id));
}

/** `crypto:rewrap`: Transit rewrap of every row below the KEK's latest version, compare-and-swap through ops_dek_rewrap. */
export function rewrap(d: CryptoDeps, ops: Pick<Bao, 'json' | 'write'>, code: string | 'all', purposes: ('columns' | 'handles')[]): { rewrapped: number; skipped: number } {
  let rewrapped = 0;
  let skipped = 0;
  for (const t of tenantsOf(d, code)) {
    for (const purpose of purposes) {
      const latest = ops.json<{ data: { latest_version: number } }>(['read', `transit/keys/${kek(purpose, t.id)}`]).data.latest_version;
      const rows = d
        .sql(`select version, wrapped from tenant_data_keys where tenant_id = ${sqlLiteral(t.id)} and purpose = ${sqlLiteral(purpose)} and alg = 1 and kek_version < ${sqlInt(latest)} order by version;\n`)
        .split('\n')
        .filter(Boolean);
      for (const l of rows) {
        const [version, wrapped] = [l.slice(0, l.indexOf('|')), l.slice(l.indexOf('|') + 1)];
        if (!WRAPPED.test(wrapped)) throw new BaoError('stored wrapping has an unexpected format');
        const out = ops.write<{ data: { ciphertext: string } }>(`transit/rewrap/${kek(purpose, t.id)}`, { ciphertext: wrapped });
        const m = WRAPPED.exec(String(out.data.ciphertext));
        if (m === null) throw new BaoError('rewrap returned an unexpected format');
        const ok =
          d.sql(`select ops_dek_rewrap(${sqlLiteral(t.id)}, ${sqlLiteral(purpose)}, ${sqlInt(Number(version))}, ${sqlLiteral(wrapped)}, ${sqlLiteral(out.data.ciphertext)}, ${sqlInt(Number(m[1]))});\n`).trim() === 't';
        if (ok) rewrapped++;
        else skipped++;
      }
    }
  }
  return { rewrapped, skipped };
}

/**
 * `crypto:rewrap` software path (spec 021): every alg 2 `smkek:` row below the series' current KEK version is unwrapped
 * with its own version's KEK and wrapped with the current one (the operator reads both KV entries), then compare-and-
 * swapped through ops_dek_rewrap. The DEK is zeroed after each row; nothing is printed but counts.
 */
export function rewrapSoft(d: CryptoDeps, kv: OpsKv, code: string | 'all', purposes: ('columns' | 'handles')[]): { rewrapped: number; skipped: number } {
  let rewrapped = 0;
  let skipped = 0;
  const kekOf = (base: string, v: number): Buffer => {
    const b64 = kv.get(`${base}/v${v}`)?.key;
    if (b64 === undefined) throw new BaoError(`KEK v${v} 已销毁或不存在`);
    return Buffer.from(b64, 'base64');
  };
  for (const t of tenantsOf(d, code)) {
    for (const purpose of purposes) {
      const base = seriesPath(purpose, t.id);
      const st = kv.get(`${base}/state`);
      if (st === null) continue;
      const latest = Number(st.current);
      const rows = d
        .sql(`select version, wrapped from tenant_data_keys where tenant_id = ${sqlLiteral(t.id)} and purpose = ${sqlLiteral(purpose)} and alg = 2 and wrapped like 'smkek:%' and kek_version < ${sqlInt(latest)} order by version;\n`)
        .split('\n')
        .filter(Boolean);
      if (rows.length === 0) continue;
      const current = kekOf(base, latest);
      for (const l of rows) {
        const [version, wrapped] = [l.slice(0, l.indexOf('|')), l.slice(l.indexOf('|') + 1)];
        const { version: from, blob } = parseWrapped('smkek:', wrapped);
        const old = kekOf(base, from);
        const aad = dekWrapAad(t.id, purpose);
        const dek = kekUnwrap(old, aad, blob);
        let fresh: string;
        try {
          fresh = kekWrap(current, 'smkek:', latest, aad, dek);
        } finally {
          dek.fill(0);
          old.fill(0);
        }
        const ok = d.sql(`select ops_dek_rewrap(${sqlLiteral(t.id)}, ${sqlLiteral(purpose)}, ${sqlInt(Number(version))}, ${sqlLiteral(wrapped)}, ${sqlLiteral(fresh)}, ${sqlInt(latest)});\n`).trim() === 't';
        if (ok) rewrapped++;
        else skipped++;
      }
      current.fill(0);
    }
  }
  return { rewrapped, skipped };
}

/**
 * `pnpm crypto:legacy-report` (spec 021 AC11; owner connection): what still uses a non-SM algorithm — scrypt passwords
 * (until the member's next login), sha256 IdP subject bindings (until the next SSO login), alg 1 DEK versions not yet
 * retired, and tenants pinned to handle scheme 1 (a permanent, registered exception). Counts only.
 */
export function legacyReport(d: Pick<CryptoDeps, 'sql'>): { scryptPasswords: number; sha256Subjects: number; alg1Deks: number; scheme1Tenants: number } {
  const [a, b, c, e] = d
    .sql(
      "select (select count(*) from members where password_hash like 'scrypt$%'), (select count(*) from members where idp_subject_hmac is not null and idp_subject_alg = 'sha256'), (select count(*) from tenant_data_keys where alg = 1 and retired_at is null), (select count(*) from tenants where handle_scheme = 1);\n",
    )
    .trim()
    .split('|')
    .map(Number);
  return { scryptPasswords: a!, sha256Subjects: b!, alg1Deks: c!, scheme1Tenants: e! };
}

/** `crypto:verify-keys`: per series, how many rows the services have verified at their current KEK version. */
export function verifyProgress(d: CryptoDeps, code: string | 'all'): { tenant: string; purpose: string; rows: number; verified: number }[] {
  const out: { tenant: string; purpose: string; rows: number; verified: number }[] = [];
  for (const t of tenantsOf(d, code)) {
    for (const l of d.sql(`select purpose, count(*), count(*) filter (where verified_kek_version >= kek_version) from tenant_data_keys where tenant_id = ${sqlLiteral(t.id)} group by purpose order by purpose;\n`).split('\n').filter(Boolean)) {
      const [purpose, rows, verified] = l.split('|');
      out.push({ tenant: t.code, purpose: purpose!, rows: Number(rows), verified: Number(verified) });
    }
  }
  return out;
}

/** `secrets:retire tenant-kek`: refused while any row is below N (kek_version or verified_kek_version). */
export function retireTenantKek(d: CryptoDeps, ops: Pick<Bao, 'write'>, code: string, purpose: 'columns' | 'handles', below: number): void {
  if (!Number.isInteger(below) || below < 2) throw new BaoError('--below 须为不小于 2 的整数');
  const [t] = tenantsOf(d, code);
  if (t === undefined) throw new BaoError(`未找到租户：${code}`);
  const blocking = Number(d.sql(`select count(*) from tenant_data_keys where tenant_id = ${sqlLiteral(t.id)} and purpose = ${sqlLiteral(purpose)} and (kek_version < ${sqlInt(below)} or coalesce(verified_kek_version, 0) < ${sqlInt(below)});\n`).trim());
  if (blocking > 0) throw new BaoError(`仍有 ${blocking} 个 DEK 行以低于 ${below} 的 KEK 版本包装或尚未核验：先 crypto:rewrap 并等待 crypto:verify-keys 完成`);
  ops.write(`transit/keys/${kek(purpose, t.id)}/config`, { min_decryption_version: below });
}

/** `crypto:rotate-dek`: retires the current version; the writers create the next one. */
export function rotateDek(d: CryptoDeps, code: string, purpose: 'columns' | 'handles'): number | null {
  const [t] = tenantsOf(d, code);
  if (t === undefined) throw new BaoError(`未找到租户：${code}`);
  const v = d.sql(`select ops_dek_retire_current(${sqlLiteral(t.id)}, ${sqlLiteral(purpose)});\n`).trim();
  return v === '' ? null : Number(v);
}

/** The local deps: owner SQL through the postgres container socket, the local root token, the repository's policy file. */
export function localCryptoDeps(r: Runner, p: Paths, log: (l: string) => void = (l) => console.log(l)): CryptoDeps {
  return { sql: (s) => ownerSql(r, s), bao: new Bao(r, rootToken(p)), paths: p, policyText: readFileSync(resolve(p.composeDir, 'openbao/policies/guling-backfill.hcl'), 'utf8'), log };
}

/** Runs the backfill container (fixed address); on a failure other than "pending" the secret_id and files are destroyed. */
export function runBackfill(r: Runner, d: CryptoDeps, o: { env: Record<string, string>; allowCovered?: string }): number {
  const env = Object.entries(o.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const extra = o.allowCovered !== undefined ? ['--allow-covered', '--ticket', o.allowCovered] : [];
  const code = r.compose(['--profile', 'backfill', 'run', '--rm', '--no-deps', ...env, 'backfill', 'node', 'src/backfill-main.ts', ...extra]);
  if (code !== 0 && code !== 3) {
    destroySecretIds(d);
    removeBootstrap(d.paths);
  }
  return code;
}

// ── command line ────────────────────────────────────────────────────────────────────────────────────────────────

const USAGE = [
  '用法：',
  '  pnpm crypto:backfill prepare --until <ISO 时间> --ticket <工单号> | prepare --extend --ticket <工单号>',
  '  pnpm crypto:backfill run [--allow-covered --ticket <工单号>] | status [--pending] | finish --ticket <工单号> | abort --ticket <工单号>',
  '  pnpm crypto:rewrap --tenant <代码> | --all [--purpose columns|handles]',
  '  pnpm crypto:verify-keys --tenant <代码> | --all [--wait [--timeout <秒>]]',
  '  pnpm crypto:rotate-dek --tenant <代码> [--purpose columns|handles]',
  '  pnpm secrets:retire tenant-kek --tenant <代码> --purpose columns|handles --below <N>（经 secrets-cli）',
].join('\n');

async function main(): Promise<number> {
  const r: Runner = composeRunner(ROOT, composeArgs);
  const p = pathsOf(COMPOSE_DIR);
  const [cmd = 'help', sub = '', ...rest] = process.argv.slice(2);
  const args = [sub, ...rest];
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const has = (name: string) => args.includes(name);
  const deps = () => localCryptoDeps(r, p);
  const purposes = (): ('columns' | 'handles')[] => {
    const v = flag('--purpose');
    if (v === undefined) return ['columns', 'handles'];
    if (v !== 'columns' && v !== 'handles') throw new BaoError('--purpose 只接受 columns 或 handles');
    return [v];
  };
  switch (cmd) {
    case 'backfill': {
      const d = deps();
      if (sub === 'prepare') {
        if (has('--extend')) extend(d, flag('--ticket') ?? '');
        else prepare(d, { until: new Date(flag('--until') ?? new Date(Date.now() + 23 * 3_600_000).toISOString()), ticket: flag('--ticket') ?? '' });
        return 0;
      }
      if (sub === 'run') {
        const code = runBackfill(r, d, {
          env: { NODE_ENV: process.env.NODE_ENV ?? 'production', GULING_ALLOW_COVERED_BACKFILL: process.env.GULING_ALLOW_COVERED_BACKFILL ?? '' },
          ...(has('--allow-covered') ? { allowCovered: flag('--ticket') ?? '' } : {}),
        });
        if (code !== 0 && code !== 3) console.error('回填失败：已销毁 secret_id 并删除引导文件；修复后以 prepare --extend 签发新 secret_id');
        if (code === 3) console.log('仍有未结束的待办或写操作（退出码 3）：排空后重新运行 pnpm crypto:backfill run');
        return code;
      }
      if (sub === 'status') {
        for (const c of plaintextCounts(d)) console.log(`${c.table}.${c.column}\t${c.rows}`);
        if (has('--pending')) for (const c of pendingCounts(d)) console.log(`未结束\t${c.tenant}\t${c.table}\t${c.rows}`);
        const s = identityState(d);
        console.log(`回填身份：AppRole ${s.appRole ? '存在' : '不存在'}，可登录 ${s.canLogin ? '是' : '否'}，pg_hba 行 ${s.hbaRule ? '有' : '无'}，窗口 ${s.window ?? '未开启'}`);
        return 0;
      }
      if (sub === 'finish' || sub === 'abort') {
        finish(d, { abort: sub === 'abort', ticket: flag('--ticket') ?? '' });
        return 0;
      }
      break;
    }
    case 'rewrap': {
      const code = has('--all') ? 'all' : (flag('--tenant') ?? '');
      const ops = new Bao(r, opsToken(r, p));
      const res = rewrap(deps(), ops, code, purposes());
      // Spec 021: the software-KEK rows (alg 2, smkek:) are re-wrapped by the operator with the KV entries.
      const soft = rewrapSoft(deps(), baoKv(ops), code, purposes());
      console.log(`已重新包装 ${res.rewrapped + soft.rewrapped} 个 DEK（Transit ${res.rewrapped}，软件 KEK ${soft.rewrapped}）；并发改动跳过 ${res.skipped + soft.skipped} 个（重新运行即可）`);
      return 0;
    }
    case 'verify-keys': {
      const code = has('--all') ? 'all' : (flag('--tenant') ?? '');
      const deadline = Date.now() + Number(flag('--timeout') ?? '900') * 1000;
      for (;;) {
        const progress = verifyProgress(deps(), code);
        for (const x of progress) console.log(`${x.tenant}\t${x.purpose}\t已核验 ${x.verified}/${x.rows}`);
        if (progress.every((x) => x.verified === x.rows)) return 0;
        if (!has('--wait') || Date.now() > deadline) return 1;
        await new Promise((res) => setTimeout(res, 15_000));
      }
    }
    case 'legacy-report': {
      const rep = legacyReport(deps());
      console.log(`scrypt 口令 ${rep.scryptPasswords}（下次登录时改写）；sha256 主体绑定 ${rep.sha256Subjects}（下次 SSO 登录时改写）；未退役的 alg 1 DEK 版本 ${rep.alg1Deks}；句柄方案 1 的租户 ${rep.scheme1Tenants}（永久例外）`);
      return 0;
    }
    case 'rotate-dek': {
      for (const purpose of purposes()) {
        const v = rotateDek(deps(), flag('--tenant') ?? '', purpose);
        console.log(v === null ? `${purpose}：没有当前版本` : `${purpose}：版本 ${v} 已退役；写入方将创建下一版本`);
      }
      return 0;
    }
    default:
      break;
  }
  console.error(USAGE);
  return 2;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof BaoError ? error.message : `失败：${(error as Error).message}`);
      process.exit(1);
    },
  );
}
