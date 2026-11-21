// Spec 021 AC1 / AC4: cryptographic primitives of node:crypto are imported only in packages/crypto/src and the files of
// the design's exception list (non-cryptographic uses, protocols, the standalone forensics tool, dev/test-only code).
// A new call site fails this test until it goes through the suite or is added to the list with its reason.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const PRIMITIVES = /\b(createHash|createHmac|createCipheriv|createDecipheriv|hkdf|hkdfSync|pbkdf2|pbkdf2Sync|scrypt|scryptSync|sign|verify|createSign|createVerify)\b/g;

/** Design "原语清单" exceptions (file → reason). */
export const EXCEPTIONS: Record<string, string> = {
  'apps/connectors/synthetic-clinical/src/data.ts': '非密码用途：合成连接器的数据种子',
  'apps/runtime-host/src/host.ts': '非密码用途：共享密钥与附着令牌等长后 timingSafeEqual（DSH 镜像内，不访问数据库）',
  'packages/core/src/runtime-pool.ts': '非密码用途：实例路由键',
  'packages/db/src/migrate.ts': '非密码用途：迁移文件校验和',
  'apps/server/src/archive/s3.ts': '协议：S3 SigV4、content-md5 与 SHA-256 校验和',
  'packages/core/src/archive/service.ts': '协议：S3 对象的 SHA-256 校验和（归档完整性由检查点签名保证）',
  'packages/db/src/role-password.ts': '协议：PostgreSQL SCRAM-SHA-256 验证子',
  'tools/forensics/src/verify.ts': '离线校验工具：单文件、只用 node: 内置模块，按包内算法标识分派（含 SM 全部路径）',
  'packages/secrets/src/file.ts': '只在 NODE_ENV=development / test：本地 Transit 替身（intl）',
  'packages/kernel-contract/src/tool-server.ts': '测试替身：契约测试的工具服务器（凭据的短摘要只用于日志比较）',
  'tools/stack/src/env.ts': '运维工具：intl 审计公钥（Ed25519）的 SHA-256 指纹显示',
  'tools/stack/src/openbao.ts': '运维工具：intl 审计公钥指纹与快照文件校验和',
  'tools/stack/src/secrets-cli.ts': '非密码用途：快照文件校验和',
  'tools/stack/src/cli.ts': '非密码用途：Keycloak 演示 realm 文件的变更标签',
  'tools/stack/src/keycloak-realm.ts': '非密码用途：演示 realm 的确定性标识',
  'tools/stack/src/archive-setup.ts': '协议：S3 SigV4 与校验和（本地归档桶初始化）',
  'tools/stack/src/archive-checks.ts': '冒烟：S3 对象校验和与演示审计员口令的确定性派生（本地）',
  // Spec 021 design "规格修订" table A (stage 9). Rows that go through the suite (A1–A3, A5–A10, A17, A21, A22) are not here;
  // a file listed for an exception row may also hold suite rows, which call the suite (tested in crypto-table-a.test.ts).
  'apps/model-gateway/src/main.ts': '表 A A16（非密码用途）：标识格式摘要，与 server 一侧比对',
  'apps/server/src/composition.ts': '表 A A16（非密码用途）：server 侧标识格式摘要，与网关一侧比对',
  'apps/plugin-runner/image/build-data-sandbox.ts': '表 A A13（外部格式）：镜像构建时核对 pnpm 二进制的发布方杂凑',
  'apps/plugin-runner/image/gen-seccomp.ts': '表 A A13（外部格式）：seccomp 生成结果的固定杂凑',
  'apps/runtime-host/image/check.ts': '表 A A12 / A13（外部格式）：镜像检查中的 npm 完整性值与发布物杂凑',
  'apps/plugin-runner/sandbox/data-install.ts': '表 A A26（非密码用途）：安装沙箱报告的锁文件摘要（沙箱内只有 node:crypto）',
  'apps/plugin-runner/src/auth.ts': '表 A A18（非密码用途）：控制密钥等长后 timingSafeEqual',
  'apps/plugin-runner/src/data/install.ts': '表 A A11（外部格式候选）/ A26：上传归档的 archive_sha256 与锁文件摘要格式核对',
  'apps/plugin-runner/src/data/sandboxes.ts': '表 A A16（非密码用途）：沙箱规格摘要（工具签名 A7 经套件，见 SandboxDeps.toolHash）',
  'apps/runtime-host/sandbox/intake.ts': '表 A A11 / A12（外部格式）：归档内容地址、文件杂凑与 npm 完整性值；A10 的路径 HMAC 用宿主传入的套件算法（沙箱脚本只用 node: 内置模块）',
  'apps/runtime-host/src/launcher/main.ts': '表 A A13（外部格式）：启动器白名单二进制的发布方 SHA-512',
  'apps/runtime-host/src/personal/host.ts': '表 A A18（非密码用途）：宿主共享密钥等长后 timingSafeEqual',
  'packages/core/src/authoring/authoring-service.ts': '表 A A11（外部格式候选）：创作草稿归档的内容地址',
  'packages/core/src/data-plugins/confirmation.ts': '表 A A15（非密码用途）：数据插件句柄命名空间 dp-…（工具签名 A7 经套件）',
  'packages/core/src/data-plugins/mounts.ts': '表 A A15（非密码用途）：数据沙箱与挂载标识',
  'packages/core/src/data-plugins/service.ts': '表 A A11 / A16（外部格式候选 / 非密码用途）：数据插件归档核对与沙箱规格变化检测键（工具签名 A7 经套件）',
  'packages/core/src/dsh-plugins/archive.ts': '表 A A11 / A12（外部格式）：归档内容地址与 npm 完整性值',
  'packages/core/src/dsh-plugins/effective-set.ts': '表 A A16（非密码用途）：有效插件集缓存键',
  'packages/core/src/dsh-plugins/pipeline.ts': '表 A A24（非密码用途）：准备核对的实际行清单摘要',
  'packages/core/src/market/conflicts.ts': '表 A A16（非密码用途）：市场冲突咨询锁键',
  'packages/core/src/market/installs-admin.ts': '表 A A25（非密码用途）：安装列表游标的过滤条件摘要',
  'packages/core/src/market/intake-worker.ts': '表 A A11 / A12（外部格式）：归档核对与 npm 完整性值（A21 / A22 经套件）',
  'packages/core/src/market/market-service.ts': '表 A A11（外部格式候选）：归档内容地址（A21 经套件）；决定意见 / 撤回原因的摘要见规格 021 第一部分报告的待决项',
  'packages/core/src/market/sbom.ts': '表 A A23（非密码用途）：SBOM 序列号的确定性派生',
  'packages/core/src/personal-instances.ts': '表 A A14（非密码用途）：个人 / 创作实例键、组合哈希与 profile 杂凑',
  'packages/kernel-contract/src/fake-kernel.ts': '表 A A4（进程内相等比较）：假内核的冻结参数杂凑，不持久化（core 在边界改为租户 HMAC）',
  'packages/kernel-dsh/src/driver.ts': '表 A A4（进程内相等比较）：内核适配层的冻结参数杂凑，不接触租户密钥、不依赖 @guling/crypto',
  'packages/kernel-dsh/src/dump-config.ts': '表 A A27（非密码用途）：dsh --dump-config 配置部分的变化检测摘要（内核适配层，不依赖 @guling/crypto）',
  'tools/plugin-archive/src/vulndb.ts': '表 A A13（外部格式）：离线 Trivy 漏洞库的发布物杂凑',
  'tools/stack/src/market-checks.ts': '表 A A13（外部格式）：本地栈的漏洞库导入核对',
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
        const imports = [...readFileSync(file, 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*'node:crypto'/g)].map((m) => m[1]!).join(',');
        if ((imports.match(PRIMITIVES) ?? []).length > 0 && !(rel in EXCEPTIONS)) found.push(rel);
      }
    }
    expect(found).toEqual([]);
  });

  it('every exception still exists and has a reason', () => {
    for (const [file, reason] of Object.entries(EXCEPTIONS)) {
      expect(statSync(join(ROOT, file)).isFile(), file).toBe(true);
      expect(reason.length).toBeGreaterThan(4);
    }
  });
});
