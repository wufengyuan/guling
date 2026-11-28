// Spec 021 AC1 / AC4: cryptographic primitives of node:crypto are imported only in packages/crypto/src and the files of
// the design's exception list (non-cryptographic uses, protocols, the standalone forensics tool, dev/test-only code).
// A new call site fails this test until it goes through the suite or is added to the list with its reason.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const NAMES = 'createHash|createHmac|createCipheriv|createDecipheriv|hkdf|hkdfSync|pbkdf2|pbkdf2Sync|scrypt|scryptSync|sign|verify|createSign|createVerify|sha256Hex';
/** Primitive names (spec 021 review M2 adds `sha256Hex`, the keyless helper re-exported by @guling/crypto and core). */
const PRIMITIVES = new RegExp(`\\b(${NAMES})\\b`, 'g');
/** A call of a primitive (not a method call such as `signer.sign(`). */
const CALL = new RegExp(`(?<![.\\w])(${NAMES})\\(`, 'g');

/** Whether a file uses a primitive: imported from node:crypto, or `sha256Hex` imported from any module. */
function usesPrimitive(text: string): boolean {
  const node = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'node:crypto'/g)].map((m) => m[1]!).join(',');
  if ((node.match(PRIMITIVES) ?? []).length > 0) return true;
  return [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']+'/g)].some((m) => /\bsha256Hex\b/.test(m[1]!));
}
const callCount = (text: string) => (text.split('\n').filter((l) => !/^\s*(import|export \{)/.test(l)).join('\n').match(CALL) ?? []).length;

/**
 * Design "原语清单" / table A exceptions: file → reason and the exact number of primitive call sites in the file (spec 021
 * review M1: exceptions are registered per call site — one more call in a listed file fails until it is reviewed).
 */
export const EXCEPTIONS: Record<string, { reason: string; calls: number }> = {
  'apps/connectors/synthetic-clinical/src/data.ts': { reason: '非密码用途：合成连接器的数据种子', calls: 2 },
  'apps/connectors/data-lake/src/compile.ts': { reason: '非密码用途：合成数据源的诊疗组分配（规格 027，规格 021 原语清单登记的例外）', calls: 1 },
  'apps/runtime-host/src/host.ts': { reason: '非密码用途：共享密钥与附着令牌等长后 timingSafeEqual（DSH 镜像内，不访问数据库）', calls: 1 },
  'packages/core/src/runtime-pool.ts': { reason: '非密码用途：实例路由键', calls: 1 },
  'packages/db/src/migrate.ts': { reason: '非密码用途：迁移文件校验和', calls: 2 },
  'apps/server/src/archive/s3.ts': { reason: '协议：S3 SigV4、content-md5 与 SHA-256 校验和', calls: 5 },
  'packages/core/src/archive/service.ts': { reason: '协议：S3 对象的 SHA-256 校验和（归档完整性由检查点签名保证）', calls: 1 },
  'packages/db/src/role-password.ts': { reason: '协议：PostgreSQL SCRAM-SHA-256 验证子', calls: 4 },
  'tools/forensics/src/verify.ts': { reason: '离线校验工具：单文件、只用 node: 内置模块，按包内算法标识分派（含 SM 全部路径）', calls: 13 },
  'packages/secrets/src/file.ts': { reason: '只在 NODE_ENV=development / test：本地 Transit 替身（intl）', calls: 5 },
  'packages/sim-model/src/server.ts': { reason: '测试替身：脚本化监督按本地栈的哨兵种子重新生成哨兵（规格 022，intl HMAC，仅本地栈与测试）', calls: 1 },
  'packages/kernel-contract/src/tool-server.ts': { reason: '测试替身：契约测试的工具服务器（凭据的短摘要只用于日志比较）', calls: 1 },
  'tools/stack/src/env.ts': { reason: '运维工具：intl 审计公钥（Ed25519）的 SHA-256 指纹显示', calls: 1 },
  'tools/stack/src/openbao.ts': { reason: '运维工具：intl 审计公钥指纹与快照文件校验和', calls: 2 },
  'tools/stack/src/secrets-cli.ts': { reason: '非密码用途：快照文件校验和', calls: 1 },
  'tools/stack/src/cli.ts': { reason: '非密码用途：Keycloak 演示 realm 文件的变更标签', calls: 1 },
  'tools/stack/src/keycloak-realm.ts': { reason: '非密码用途：演示 realm 的确定性标识', calls: 1 },
  'tools/stack/src/archive-setup.ts': { reason: '协议：S3 SigV4 与校验和（本地归档桶初始化）', calls: 3 },
  'tools/stack/src/archive-checks.ts': { reason: '冒烟：S3 对象校验和与演示审计员口令的确定性派生（本地）', calls: 1 },
  'apps/model-gateway/src/main.ts': { reason: '表 A A16（非密码用途）：标识格式摘要，与 server 一侧比对', calls: 1 },
  'apps/server/src/composition.ts': { reason: '表 A A16（非密码用途）：server 侧标识格式摘要，与网关一侧比对', calls: 2 },
  'apps/plugin-runner/image/build-data-sandbox.ts': { reason: '表 A A13（外部格式）：镜像构建时核对 pnpm 二进制的发布方杂凑', calls: 1 },
  'apps/plugin-runner/image/gen-seccomp.ts': { reason: '表 A A13（外部格式）：seccomp 生成结果的固定杂凑', calls: 1 },
  'apps/runtime-host/image/check.ts': { reason: '表 A A12 / A13（外部格式）：镜像检查中的 npm 完整性值与发布物杂凑', calls: 2 },
  'apps/plugin-runner/sandbox/data-install.ts': { reason: '表 A A26（非密码用途）：安装沙箱报告的锁文件摘要（沙箱内只有 node:crypto）', calls: 1 },
  'apps/plugin-runner/src/auth.ts': { reason: '表 A A18（非密码用途）：控制密钥等长后 timingSafeEqual', calls: 1 },
  'apps/plugin-runner/src/data/install.ts': { reason: '表 A A11（外部格式候选）/ A26：上传归档的 archive_sha256 与锁文件摘要格式核对', calls: 1 },
  'apps/plugin-runner/src/data/sandboxes.ts': { reason: '表 A A16（非密码用途）：沙箱规格摘要（工具签名 A7 经套件，见 SandboxDeps.toolHash）', calls: 1 },
  'apps/runtime-host/sandbox/intake.ts': { reason: '表 A A11 / A12（外部格式）：归档内容地址、文件杂凑与 npm 完整性值；A10 的路径 HMAC 用宿主传入的套件算法（沙箱脚本只用 node: 内置模块）', calls: 4 },
  'apps/runtime-host/src/launcher/main.ts': { reason: '表 A A13（外部格式）：启动器白名单二进制的发布方 SHA-512', calls: 1 },
  'apps/runtime-host/src/personal/host.ts': { reason: '表 A A18（非密码用途）：宿主共享密钥等长后 timingSafeEqual', calls: 1 },
  'packages/core/src/authoring/authoring-service.ts': { reason: '表 A A11（外部格式候选）：创作草稿归档的内容地址', calls: 1 },
  'packages/core/src/authoring/plugin-fork.ts': { reason: '表 A A11 / A16（外部格式 / 非密码用途）：修改插件时核对原插件文件杂凑与派生包名后缀（经 core 的 sha256Hex）', calls: 2 },
  'packages/core/src/knowledge/service.ts': { reason: '表 A A16（非密码用途）：知识库文档版本的内容杂凑（判定"内容未变"与审计中的标题杂凑，经 core 的 sha256Hex）', calls: 1 },
  'packages/core/src/authoring/package-export.ts': { reason: '表 A A11 / A12（外部格式）：导出插件包时核对归档内容地址与根包的 npm 完整性值（经 core 的 sha256Hex / integrityOf）', calls: 1 },
  'packages/core/src/data-plugins/confirmation.ts': { reason: '表 A A15（非密码用途）：数据插件句柄命名空间 dp-…（工具签名 A7 经套件）', calls: 1 },
  'packages/core/src/data-plugins/mounts.ts': { reason: '表 A A15（非密码用途）：数据沙箱与挂载标识', calls: 3 },
  'packages/core/src/data-plugins/service.ts': { reason: '表 A A11 / A16（外部格式候选 / 非密码用途）：数据插件归档核对与沙箱规格变化检测键（工具签名 A7 经套件）', calls: 3 },
  'packages/core/src/dsh-plugins/archive.ts': { reason: '表 A A11 / A12（外部格式）：归档内容地址与 npm 完整性值', calls: 2 },
  'packages/core/src/dsh-plugins/effective-set.ts': { reason: '表 A A16（非密码用途）：有效插件集缓存键', calls: 1 },
  'packages/core/src/dsh-plugins/pipeline.ts': { reason: '表 A A24（非密码用途）：准备核对的实际行清单摘要', calls: 1 },
  'packages/core/src/market/conflicts.ts': { reason: '表 A A16（非密码用途）：市场冲突咨询锁键', calls: 1 },
  'packages/core/src/market/installs-admin.ts': { reason: '表 A A25（非密码用途）：安装列表游标的过滤条件摘要', calls: 1 },
  'packages/core/src/market/intake-worker.ts': { reason: '表 A A11 / A12（外部格式）：归档核对与 npm 完整性值（A21 / A22 经套件）', calls: 4 },
  'packages/core/src/market/market-service.ts': { reason: '表 A A11（外部格式候选）：归档内容地址（A21 经套件）；决定意见 / 撤回原因的摘要见规格 021 第一部分报告的待决项', calls: 6 },
  'packages/core/src/market/sbom.ts': { reason: '表 A A23（非密码用途）：SBOM 序列号的确定性派生', calls: 1 },
  'packages/core/src/personal-instances.ts': { reason: '表 A A14（非密码用途）：个人 / 创作实例键、组合哈希与 profile 杂凑', calls: 4 },
  'packages/kernel-contract/src/fake-kernel.ts': { reason: '表 A A4（进程内相等比较）：假内核的冻结参数杂凑，不持久化（core 在边界改为租户 HMAC）', calls: 1 },
  'packages/kernel-dsh/src/driver.ts': { reason: '表 A A4（进程内相等比较）：内核适配层的冻结参数杂凑，不接触租户密钥、不依赖 @guling/crypto', calls: 1 },
  'packages/kernel-dsh/src/dump-config.ts': { reason: '表 A A27（非密码用途）：dsh --dump-config 配置部分的变化检测摘要（内核适配层，不依赖 @guling/crypto）', calls: 2 },
  'tools/plugin-archive/src/vulndb.ts': { reason: '表 A A13（外部格式）：离线 Trivy 漏洞库的发布物杂凑', calls: 1 },
  'tools/stack/src/market-checks.ts': { reason: '表 A A13（外部格式）：本地栈的漏洞库导入核对', calls: 2 },
  'apps/package-source/src/store.ts': { reason: '表 A A11（外部格式候选）：开发夹具归档与清单的 SHA-256 核对', calls: 1 },
  'packages/core/src/dsh-plugins/archive-build.ts': { reason: '表 A A11（外部格式候选）：打包产物的归档内容地址', calls: 1 },
  'tools/plugin-fixtures/src/build.ts': { reason: '表 A A11（外部格式候选）：开发夹具归档的内容地址（经 core 的 sha256Hex 再导出）', calls: 0 },
};

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'test' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.tsx?$/.test(name)) yield p;
  }
}

describe('NFR-CMP-001 密码原语调用点只在 packages/crypto 与例外清单', () => {
  it('node:crypto primitives are imported only by packages/crypto/src and the listed exceptions', () => {
    const found: string[] = [];
    for (const top of ['apps', 'packages', 'tools']) {
      for (const file of sources(join(ROOT, top))) {
        const rel = relative(ROOT, file);
        if (rel.startsWith('packages/crypto/src/') || rel.startsWith('apps/workbench/')) continue;
        if (usesPrimitive(readFileSync(file, 'utf8')) && !(rel in EXCEPTIONS)) found.push(rel);
      }
    }
    expect(found).toEqual([]);
  });

  it('every exception still exists and has a reason', () => {
    for (const [file, { reason }] of Object.entries(EXCEPTIONS)) {
      expect(statSync(join(ROOT, file)).isFile(), file).toBe(true);
      expect(reason.length).toBeGreaterThan(4);
    }
  });

  it('NFR-CMP-001 原语清单：例外按调用点登记', () => {
    // Each listed file has exactly its registered number of primitive call sites: a new call needs a new review.
    const drift = Object.entries(EXCEPTIONS).flatMap(([file, { calls }]) => {
      const n = callCount(readFileSync(join(ROOT, file), 'utf8'));
      return n === calls ? [] : [`${file}: ${n} call(s), registered ${calls}`];
    });
    expect(drift).toEqual([]);
  });
});
