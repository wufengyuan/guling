// `pnpm plugin:new <名称>` / `plugin:try <目录> <工具> '<JSON 参数>' [--purpose …] [--scope …]` / `plugin:pack <目录>`
// (spec 038 AC1, REQ-DP-008). A thin command line over `@guling/mcp-kit/dev`.
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PackFailure, packPlugin, pluginNameOf, scaffoldPlugin, tryTool, workspaceRootOf, type TryPurpose } from '@guling/mcp-kit/dev';

const PURPOSES: readonly TryPurpose[] = ['clinical', 'qc_audit', 'research'];
const USAGE = [
  '用法：',
  '  pnpm plugin:new <名称>                              在 plugins/p-<名称>/ 生成插件',
  "  pnpm plugin:try <目录> <工具> '<JSON 参数>' [--purpose clinical|qc_audit|research] [--scope own|space]",
  '  pnpm plugin:pack <目录> [--out <目录>]               检查、运行测试并写出 .gplugin.json',
].join('\n');

/** Splits `--name value` options from positional arguments. */
function parse(argv: readonly string[]): { positional: string[]; options: Map<string, string> } {
  const positional: string[] = [];
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) options.set(a.slice(2), argv[++i] ?? '');
    else positional.push(a);
  }
  return { positional, options };
}

export async function runCli(argv: readonly string[], print: (line: string) => void = (l) => console.log(l), cwd = process.cwd()): Promise<number> {
  const [command, ...rest] = argv;
  const { positional, options } = parse(rest);
  try {
    if (command === 'new' && positional.length === 1) {
      const name = pluginNameOf(positional[0]!);
      const root = workspaceRootOf(cwd);
      if (root === undefined) throw new Error('请在古灵仓库内运行');
      const dir = join(root, 'plugins', name);
      scaffoldPlugin(name, dir);
      print(`已生成 ${dir}`);
      print('下一步：pnpm install（链接 @guling/mcp-kit 与 zod），然后编辑 src/tools.ts，用 pnpm plugin:try 试用。');
      return 0;
    }
    if (command === 'try' && positional.length === 3) {
      const [dir, tool, json] = positional as [string, string, string];
      let args: unknown;
      try {
        args = JSON.parse(json);
      } catch {
        throw new Error('参数必须是 JSON');
      }
      const purpose = (options.get('purpose') ?? 'clinical') as TryPurpose;
      const scope = options.get('scope') ?? 'own';
      if (!PURPOSES.includes(purpose)) throw new Error(`未知的用途：${purpose}`);
      if (scope !== 'own' && scope !== 'space') throw new Error(`未知的数据范围：${scope}`);
      const result = await tryTool(resolve(cwd, dir), tool, args, { purpose, scope });
      print(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (command === 'pack' && positional.length === 1) {
      const out = options.get('out');
      const packed = await packPlugin(resolve(cwd, positional[0]!), out !== undefined ? { outDir: resolve(cwd, out) } : {});
      print(`已写出 ${packed.file}`);
      print(`源码包杂凑 ${packed.bundleHash}`);
      print(`清单杂凑 ${packed.manifestHash}`);
      for (const a of packed.advisories) print(`提示：${a.file ?? ''}${a.line !== undefined ? `:${a.line}` : ''} ${a.message}`);
      return 0;
    }
    print(USAGE);
    return 2;
  } catch (error) {
    if (error instanceof PackFailure) {
      print(`打包失败：${error.message}`);
      for (const p of error.problems) print(`  - ${p}`);
    } else {
      print(`失败：${(error as Error).message}`);
    }
    return 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2), undefined, process.env.INIT_CWD ?? process.cwd());
}
