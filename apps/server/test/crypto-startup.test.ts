// Spec 021 AC1 / AC13 (NFR-SEC-003): start-up refuses a missing / different / unfinalized platform record or a failed
// database SM3; the 60-second re-read reports a later mismatch once; sm logs the provider and the software notice; every
// service root (server, data plane, model gateway, archiver) runs the same start-up step.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INTL, SM } from '@guling/crypto';
import { assertPlatformSuite, startCryptoSuite, watchPlatformSuite } from '@guling/db';

type Row = { suite: string; switched_at: Date | null; finalized_at: Date | null } | undefined;
function fakeDb(row: () => Row, sm3 = '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0') {
  return {
    withPlatform: async <T>(fn: (tx: { query: (sql: string) => Promise<{ rows: unknown[] }> }) => Promise<T>) =>
      fn({ query: async (sql: string) => ({ rows: sql.includes('guling_sm3') ? [{ h: sm3 }] : row() === undefined ? [] : [row()] }) }),
  } as never;
}
const now = new Date();
const src = (p: string) => readFileSync(resolve(import.meta.dirname, '../../..', p), 'utf8');
afterEach(() => vi.useRealTimers());

describe('NFR-SEC-003 记录缺失 / 不一致 / finalized_at 为空即拒绝启动、60 秒复读后退出', () => {
  it('refuses: missing record, other suite, sm not finalized, database SM3 wrong; accepts the matching record', async () => {
    await expect(assertPlatformSuite(fakeDb(() => undefined), INTL)).rejects.toThrow(/missing/);
    await expect(assertPlatformSuite(fakeDb(() => ({ suite: 'sm', switched_at: null, finalized_at: now })), INTL)).rejects.toThrow(/platform suite sm, GULING_CRYPTO=intl/);
    await expect(assertPlatformSuite(fakeDb(() => ({ suite: 'intl', switched_at: null, finalized_at: now })), SM)).rejects.toThrow(/platform suite intl, GULING_CRYPTO=sm/);
    await expect(assertPlatformSuite(fakeDb(() => ({ suite: 'sm', switched_at: now, finalized_at: null })), SM)).rejects.toThrow(/not finalized/);
    await expect(assertPlatformSuite(fakeDb(() => ({ suite: 'sm', switched_at: null, finalized_at: now }), '00'), SM, { checkDatabaseSm3: true })).rejects.toThrow(/database sm3/);
    await expect(assertPlatformSuite(fakeDb(() => ({ suite: 'sm', switched_at: null, finalized_at: now })), SM, { checkDatabaseSm3: true })).resolves.toMatchObject({ suite: 'sm' });
  });

  it('the re-read calls onMismatch once when the record changes', async () => {
    vi.useFakeTimers();
    let row: Row = { suite: 'intl', switched_at: null, finalized_at: now };
    const seen: string[] = [];
    const stop = watchPlatformSuite(fakeDb(() => row), INTL, (e) => seen.push(e.message), 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual([]);
    row = { suite: 'sm', switched_at: now, finalized_at: null };
    await vi.advanceTimersByTimeAsync(180_000);
    expect(seen).toHaveLength(1);
    stop();
  });

  it('NFR-CMP-001 4.3c 第一部分：GULING_CRYPTO=sm 在启动时被拒（crypto.sm-not-enabled），即使平台记录为 sm', async () => {
    const logs: Record<string, unknown>[] = [];
    await expect(startCryptoSuite(fakeDb(() => ({ suite: 'sm', switched_at: null, finalized_at: now })), { GULING_CRYPTO: 'sm' }, { log: (e) => logs.push(e), provider: 'soft' })).rejects.toMatchObject({
      code: 'crypto.sm-not-enabled',
      message: '国密模式尚未启用（4.3c 第二部分）',
    });
    expect(logs).toEqual([]);
  });

  it('NFR-CMP-001 intl starts without a software-implementation notice; an unknown GULING_CRYPTO refuses', async () => {
    const logs: Record<string, unknown>[] = [];
    await startCryptoSuite(fakeDb(() => ({ suite: 'intl', switched_at: null, finalized_at: now })), {}, { log: (e) => logs.push(e), provider: 'transit' });
    expect(logs).toEqual([]);
    await expect(startCryptoSuite(fakeDb(() => undefined), { GULING_CRYPTO: 'gm' }, { log: () => undefined, provider: 'soft' })).rejects.toThrow(/intl or sm/);
  });

  it('NFR-CMP-001 4.3c 第一部分：每个入口与 pnpm stack:up 在读取任何密钥或构建镜像之前选择套件（sm 即退出）', () => {
    for (const f of ['apps/server/src/main.ts', 'apps/data-plane/src/main.ts', 'apps/model-gateway/src/main.ts', 'apps/server/src/archiver-main.ts']) {
      const text = src(f);
      expect(text.indexOf('suiteFromEnv('), f).toBeGreaterThan(0);
      expect(text.indexOf('suiteFromEnv('), f).toBeLessThan(text.indexOf('connectSecrets('));
    }
    const cli = src('tools/stack/src/cli.ts');
    expect(cli.indexOf('suiteFromEnv(process.env)')).toBeGreaterThan(0);
    expect(cli.indexOf('suiteFromEnv(process.env)')).toBeLessThan(cli.indexOf("compose(['build'"));
    expect(src('apps/connectors/synthetic-clinical/src/main.ts')).toMatch(/suiteFromEnv\(env\)[\s\S]*process\.exit\(1\)/);
  });

  it('every service root runs startCryptoSuite before serving (server with the database SM3 and the re-read)', () => {
    expect(src('apps/server/src/main.ts')).toMatch(/startCryptoSuite\(db, env, \{[\s\S]*checkDatabaseSm3: true[\s\S]*onMismatch/);
    expect(src('apps/data-plane/src/main.ts')).toMatch(/startCryptoSuite\([\s\S]*onMismatch/);
    expect(src('apps/model-gateway/src/main.ts')).toMatch(/startCryptoSuite\([\s\S]*onMismatch/);
    expect(src('apps/server/src/archiver-main.ts')).toMatch(/startCryptoSuite\(/);
  });
});

// Spec 021 AC18 (NFR-SEC-003, design "规格修订" section 4): every stage 9 process refuses GULING_CRYPTO=sm before it reads
// any key or opens any listener. Each entry point is started for real with key / certificate paths that do not exist and
// ports that would be opened next: the only thing it may report is crypto.sm-not-enabled.
describe('NFR-SEC-003 阶段 9 服务在 GULING_CRYPTO=sm 下读密钥与监听之前拒绝启动', () => {
  const ROOT = resolve(import.meta.dirname, '../../..');
  const missing = '/nonexistent/guling-021-ac18';
  const start = (entry: string, env: Record<string, string>) =>
    spawnSync(process.execPath, [resolve(ROOT, entry)], {
      cwd: ROOT, encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', GULING_CRYPTO: 'sm', ...env },
    });
  const cases: [string, string, Record<string, string>][] = [
    ['个人宿主', 'apps/runtime-host/src/main.ts', { HOST_CLASS: 'personal', HOST_SECRET_FILE: missing, RELAY_TLS_KEY_FILE: missing, PORT: '0' }],
    ['创作宿主', 'apps/runtime-host/src/main.ts', { HOST_CLASS: 'personal-nonprod', HOST_SECRET_FILE: missing, RELAY_TLS_KEY_FILE: missing, PORT: '0' }],
    ['入库宿主', 'apps/runtime-host/src/main.ts', { HOST_CLASS: 'intake', HOST_SECRET_FILE: missing, PORT: '0' }],
    ['启动器（含中继的宿主进程由它启动）', 'apps/runtime-host/src/launcher/main.ts', { HOST_ID: 'runtime-dsh-p1', HOST_CLASS: 'personal', HOST_SECRET_FILE: missing, RELAY_TLS_KEY_FILE: missing }],
    ['包源', 'apps/package-source/src/main.ts', { PACKAGE_SOURCE_TLS_KEY_FILE: missing, DATABASE_URL: 'postgres://guling_pkgsrc@127.0.0.1:1/guling' }],
    ['插件运行器', 'apps/plugin-runner/src/main.ts', { RUNNER_CLASS: 'trial', RUNNER_ID: 'plugin-runner-t1', RUNNER_KEY_FILE: missing, BUS_PUBLIC_KEY_FILE: missing, CONTROL_PORT: '0', MCP_PORT: '0' }],
    ['数据插件运行器', 'apps/plugin-runner/src/main.ts', { RUNNER_CLASS: 'data', RUNNER_ID: 'data-runner-t1', RUNNER_KEY_FILE: missing, DATA_CALL_PUBLIC_KEY_FILE: missing, DATA_TLS_KEY_FILE: missing }],
  ];
  for (const [name, entry, env] of cases) {
    it(`NFR-SEC-003 阶段 9 服务在 GULING_CRYPTO=sm 下读密钥与监听之前拒绝启动：${name}`, () => {
      const r = start(entry, env);
      const out = `${r.stdout}\n${r.stderr}`;
      expect(r.status, out).not.toBe(0);
      expect(r.status, out).not.toBe(null);
      expect(out).toContain('crypto.sm-not-enabled');
      // Nothing after the suite check ran: no key / certificate / configuration complaint, no listener.
      expect(out).not.toMatch(/unreadable|ENOENT|is required|must be|listening|ready/);
      // And intl gets past the suite check (it then fails on the missing keys or configuration instead).
      const intl = start(entry, { ...env, GULING_CRYPTO: 'intl' });
      expect(`${intl.stdout}\n${intl.stderr}`).not.toContain('crypto.sm-not-enabled');
    });
  }

  it('NFR-SEC-003 compose 向阶段 9 服务传入 GULING_CRYPTO', () => {
    const compose = readFileSync(resolve(ROOT, 'deploy/compose/docker-compose.yml'), 'utf8');
    // A top-level block (service or `x-` anchor): its line up to the next line indented at most as much.
    const block = (head: RegExp) => {
      const lines = compose.split('\n');
      const i = lines.findIndex((l) => head.test(l));
      expect(i, String(head)).toBeGreaterThanOrEqual(0);
      const indent = lines[i]!.search(/\S/);
      const end = lines.findIndex((l, j) => j > i && l.trim() !== '' && !l.trimStart().startsWith('#') && l.search(/\S/) <= indent);
      return lines.slice(i, end < 0 ? undefined : end).join('\n');
    };
    const PASS = /GULING_CRYPTO: \$\{GULING_CRYPTO:-intl\}/;
    // Personal, authoring, intake and red-team hosts merge the shared personal-host environment.
    expect(block(/^x-runtime-personal-env: &runtime-personal-env$/)).toMatch(PASS);
    for (const name of ['runtime-dsh-p1', 'runtime-dsh-p2', 'runtime-dsh-pi', 'runtime-dsh-pn1', 'runtime-dsh-prt']) expect(block(new RegExp(`^  ${name}:$`)), name).toContain('<<: *runtime-personal-env');
    for (const name of ['package-source', 'plugin-runner-t1', 'plugin-runner-t2', 'plugin-runner-p1', 'plugin-runner-p2', 'data-runner-t1']) expect(block(new RegExp(`^  ${name}:$`)), name).toMatch(PASS);
    // Every stage 9 entry point reads it before anything else (source order: suiteFromEnv before keys and listeners).
    for (const [f, before] of [
      ['apps/runtime-host/src/main.ts', "import('./personal/main.ts')"],
      ['apps/runtime-host/src/launcher/main.ts', 'checkHardening('],
      ['apps/package-source/src/main.ts', 'packageSourceConfig('],
      ['apps/plugin-runner/src/main.ts', "import('./data/main.ts')"],
      ['apps/plugin-runner/src/data/main.ts', 'readKeyFile('],
    ] as const) {
      const text = src(f);
      expect(text.indexOf('suiteFromEnv('), f).toBeGreaterThan(0);
      expect(text.indexOf('suiteFromEnv('), f).toBeLessThan(text.indexOf(before));
    }
  });
});
