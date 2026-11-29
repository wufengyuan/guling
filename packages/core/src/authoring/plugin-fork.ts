// Spec 053 ("修改此插件 / 基于此插件创建", prototype period): an installed plugin version becomes a draft in the member's
// authoring workspace. The version must be in the caller's own personal instance's current generation and visible to the
// tenant (definer functions `plugin_app_archive` / `plugin_fork_files`); its files are read one by one in the intake host's
// read-file sandbox (the server never unpacks an archive), checked against the stored file list (SHA-256) and the sensitive
// rules, then written by the authoring host's workspace sandbox into a NEW directory (`wsops seed`). The draft's version is
// bumped; when the caller is not the author of the market entry the package gets a name of its own ("基于 X 修改": a new
// entry on submission). Audited before anything is read (audit failure: refused). Never anything from DSH_HOME.
import { sha256Hex } from '../dsh-plugins/archive.ts';
import type { AuditSink } from '../audit.ts';
import type { Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import type { CatalogVersion, FileItem } from '../market/ports.ts';

export type ForkMode = 'new-version' | 'derived';

export interface ForkBasis {
  source: 'tenant' | 'platform';
  entryId: string;
  versionId: string;
  title: string;
  packageName: string;
  version: string;
}

export interface ForkResult {
  sessionId: string;
  mode: ForkMode;
  /** Workspace-relative directory of the draft (also its trial / submit path). */
  path: string;
  name: string;
  version: string;
  basedOn: ForkBasis;
}

export interface PluginForkPorts {
  /** The caller's own session (anything else throws not-found). */
  session(p: Principal, sessionId: string): Promise<{ id: string; tenantId: string; memberId: string; spaceId: string; instanceId: string; status: string; kind?: string }>;
  instanceClass(instanceId: string): string | undefined;
  currentArchives(tenantId: string, instanceId: string): Promise<{ sha256: string; name: string }[] | undefined>;
  catalog(tenantId: string): Promise<readonly CatalogVersion[]>;
  files(tenantId: string, instanceId: string, sha256: string): Promise<FileItem[] | null>;
  archive(tenantId: string, instanceId: string, sha256: string): Promise<Buffer | null>;
  readFile(archive: Buffer, pkg: { name: string; version: string }, path: string): Promise<Buffer>;
  /** The tenant market entry holding this root package name, if any (its author decides "new version" vs "derived"). */
  entryAuthor(tenantId: string, packageName: string): Promise<{ authorMemberId: string | null } | undefined>;
  createAuthoring(p: Principal, spaceId: string): Promise<{ sessionId: string; instanceId: string; workingDirectory: string }>;
  seed(tenantId: string, instanceId: string, target: string, files: { path: string; base64: string }[]): Promise<void>;
  appendEvent(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<unknown>;
  /** A platform message to the agent of the authoring session (runs a turn). */
  deliver(tenantId: string, sessionId: string, text: string): Promise<unknown>;
  sensitive(text: string): boolean;
}

/**
 * Spec 053: the platform text personal (and authoring) instances get in their tenant-level AGENTS.md — installed plugins are
 * read-only market versions; a change to one goes through "修改此插件" (never unrelated files in the workspace).
 */
export const PERSONAL_PLUGIN_MODIFY_NOTE = [
  '## 古灵平台约定：修改已安装的插件',
  '- 已安装的插件是插件市场中审核过的只读版本，在工作区里另写文件不会改变它。',
  '- 用户要修改某个已安装的插件（改标题、加按钮、调整功能等）时，不要在工作区自行新建或改写文件冒充修改；请告诉用户：在右侧面板打开该插件后点「修改此插件」，或在「插件」页打开插件详情点「修改此插件」。古灵会打开一个创作会话，把该插件已安装版本的文件作为草稿放进去，在那里修改、试用，再由用户提交新版本。',
  '- 只有用户明确要从零做一个新插件时，才在创作会话中新建插件。',
].join('\n');

const notInstalled = () => new DomainError('not-found', '该插件没有安装在你的个人实例中', { publicCode: 'plugin-not-installed' });

/** File types the authoring packer refuses (pack-draft.ts `forbiddenName`): left out of the draft and named to the agent. */
const FORBIDDEN_EXT = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'kdbx', 'csv', 'tsv', 'jsonl', 'ndjson', 'xls', 'xlsx', 'parquet', 'db', 'sqlite', 'sqlite3', 'sav', 'dta', 'sql', 'dump', 'bak', 'mdb', 'accdb', 'avro', 'orc', 'feather', 'h5', 'npy', 'pkl', 'dcm', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', 'zst', '7z', 'rar', 'jar', 'br']);
export function packRefuses(path: string): boolean {
  const name = path.split('/').at(-1)!.toLowerCase();
  if (name.startsWith('.env') || name === '.npmrc' || name.startsWith('.yarnrc') || name === '.netrc' || name.startsWith('id_rsa')) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && FORBIDDEN_EXT.has(name.slice(dot + 1));
}

/** x.y.z → x.y.(z+1) (a pre-release or build suffix is dropped); anything else → 1.0.0. */
export function bumpVersion(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m === null ? '1.0.0' : `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

/** The derived package's own name: `<name>-mod-<6 hex of the member>` (scoped names keep their scope). */
export function derivedName(name: string, memberId: string): string {
  const tag = `-mod-${sha256Hex(new TextEncoder().encode(memberId)).slice(0, 6)}`;
  const base = name.endsWith(tag) ? name.slice(0, -tag.length) : name;
  return `${base.slice(0, 214 - tag.length)}${tag}`;
}

/**
 * The draft's own bundle patch files: `dsh.bundle.patch` of the (original) manifest — a string or a list — as
 * package-relative YAML paths (`./` dropped; anything absolute, upward or not YAML is ignored).
 */
export function bundlePatchPaths(manifest: Record<string, unknown>): string[] {
  const dsh = manifest.dsh;
  const bundle = dsh !== null && typeof dsh === 'object' ? (dsh as Record<string, unknown>).bundle : undefined;
  const raw = bundle !== null && typeof bundle === 'object' ? (bundle as Record<string, unknown>).patch : undefined;
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  return list
    .map((p) => p.replace(/^(?:\.\/)+/, ''))
    .filter((p) => p !== '' && !p.startsWith('/') && !p.split('/').some((s) => s === '' || s === '.' || s === '..') && /\.ya?ml$/i.test(p));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Fork fix (2026-11-29): a derived draft has a package name of its own, but its bundle patch still inserts rows that load
 * the ORIGINAL package (`name: <old>` or `name: <old>/<subpath>`). Such a row would load a package that is not part of the
 * draft (spec 050 step 9: restricted → `kernel-package-row`), or the original's code where that happens to be installed.
 * Only block-style `name:` lines whose whole value is the old name (optionally quoted, optionally with a subpath and a
 * trailing comment) are pointed at the new name; nothing else in the file changes. Returns the text and the count.
 */
export function renamePatchRows(text: string, from: string, to: string): { text: string; renamed: number } {
  let renamed = 0;
  const re = new RegExp(`^([ \\t]*(?:-[ \\t]+)?name[ \\t]*:[ \\t]*)(["']?)${escapeRe(from)}((?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*)\\2([ \\t]*(?:#[^\\r\\n]*)?\\r?)$`, 'gm');
  const out = text.replace(re, (_m, head: string, q: string, sub: string, tail: string) => {
    renamed++;
    return `${head}${q}${to}${sub}${q}${tail}`;
  });
  return { text: out, renamed };
}

const dirOf = (name: string, version: string) => `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}`.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120);

const MAX_FILES = 300;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export function forkContextMessage(r: { basedOn: ForkBasis; mode: ForkMode; path: string; absolute: string; name: string; version: string; skipped: string[]; patchRenamed?: number }): string {
  const b = r.basedOn;
  const lines = [
    `[古灵] 本创作会话基于已安装的插件「${b.title}」（${b.packageName}@${b.version}，${b.source === 'platform' ? '平台市场' : '本单位市场'}）。`,
    `它的文件已作为草稿放在工作区目录 ${r.path}（绝对路径 ${r.absolute}）。请只修改这个目录中的文件，不要另建目录或从头重写。`,
    `草稿的 package.json 已改为 name=${r.name}、version=${r.version}${r.mode === 'derived' ? '（你不是原插件的作者，提交后会成为新条目「基于 ' + b.title + ' 修改」，请保留这个包名）' : '（提交后作为原条目的新版本）'}，不要再改 name 与 version。`,
    ...((r.patchRenamed ?? 0) > 0 ? [`插件补丁文件中原本加载 ${b.packageName} 的行已改为加载 ${r.name}（草稿自己的代码），不要改回原包名。`] : []),
    ...(r.skipped.length > 0 ? [`以下文件没有放入草稿（数据文件、敏感命中或超过 1 MiB）：${r.skipped.slice(0, 20).join('、')}。`] : []),
    `改完后用插件管理工具安装这个目录（安装本地插件目录的操作），古灵会自动打包、扫描并在创作实例中试用，右侧面板会出现它的磁贴。用户确认后在"草稿"面板提交到市场。`,
    `现在请简短确认已就绪（列出主要文件），并询问用户想做什么修改；用户没有提出修改前不要改动文件。`,
  ];
  return lines.join('\n');
}

export class PluginForkService {
  private readonly ports: PluginForkPorts;
  private readonly audit: AuditSink;
  private readonly log: (e: Record<string, unknown>) => void;
  /** Background seeding tasks (tests await them). */
  readonly tasks = new Set<Promise<void>>();

  constructor(deps: { ports: PluginForkPorts; audit: AuditSink; log?: (e: Record<string, unknown>) => void }) {
    this.ports = deps.ports;
    this.audit = deps.audit;
    this.log = deps.log ?? (() => undefined);
  }

  /**
   * Opens an authoring session holding the installed version of `packageName` (from the caller's personal session
   * `sessionId`) as a draft. Checks run before the session is created; the files are read and written in the background
   * (`authoring.forked` events), then the agent gets the context message.
   */
  async fork(p: Principal, input: { sessionId: string; packageName: string }): Promise<ForkResult> {
    let s;
    try {
      s = await this.ports.session(p, input.sessionId);
    } catch {
      throw notInstalled();
    }
    // Only the caller's own active personal session lends its instance (its installed set); tenant-scoped throughout.
    if (s.tenantId !== p.tenantId || s.memberId !== p.memberId || s.status !== 'active' || s.kind === 'authoring' || this.ports.instanceClass(s.instanceId) !== 'personal') throw notInstalled();
    const current = (await this.ports.currentArchives(p.tenantId, s.instanceId)) ?? [];
    const archived = current.find((a) => a.name === input.packageName);
    if (archived === undefined) throw notInstalled();
    const c = (await this.ports.catalog(p.tenantId)).find((v) => v.sha256 === archived.sha256 && v.packageName === input.packageName);
    if (c === undefined || c.state === 'revoked' || c.blocked || c.installSuspended) throw notInstalled();
    const listed = await this.ports.files(p.tenantId, s.instanceId, archived.sha256);
    if (listed === null) throw notInstalled();
    const basedOn: ForkBasis = { source: c.source, entryId: c.entryId, versionId: c.versionId, title: c.title, packageName: c.packageName, version: c.version };
    const author = c.source === 'tenant' ? await this.ports.entryAuthor(p.tenantId, c.packageName) : undefined;
    const mode: ForkMode = author !== undefined && author.authorMemberId === p.memberId ? 'new-version' : 'derived';
    const name = mode === 'new-version' ? c.packageName : derivedName(c.packageName, p.memberId);
    const version = bumpVersion(c.version);
    // The root package's files: redacted (sensitive) paths, refused types and oversize files stay out (named to the agent).
    const root = listed.filter((f) => f.package === c.packageName && f.version === c.version);
    if (root.length === 0 || !root.some((f) => f.path === 'package.json')) throw notInstalled();
    const skipped: string[] = [];
    const take: FileItem[] = [];
    let total = 0;
    for (const f of root) {
      if (f.path.startsWith('<redacted-path-')) skipped.push('（路径命中敏感规则的文件）');
      else if (packRefuses(f.path) || f.size > MAX_FILE_BYTES || take.length >= MAX_FILES || total + f.size > MAX_TOTAL_BYTES) skipped.push(f.path);
      else {
        take.push(f);
        total += f.size;
      }
    }
    // Grant: audited before anything is read or created (no audit, no draft).
    try {
      await this.audit.record({ type: 'authoring.plugin-forked', tenantId: p.tenantId, actor: p.memberId, target: c.versionId, after: { source: c.source, entryId: c.entryId, versionId: c.versionId, archiveSha256: c.sha256, packageName: c.packageName, version: c.version, mode, name, newVersion: version, fromSessionId: s.id, files: take.length, skipped: skipped.length } });
    } catch (error) {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'authoring.plugin-forked' });
      throw new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable', cause: error });
    }
    const created = await this.ports.createAuthoring(p, s.spaceId);
    const path = dirOf(name, version);
    const result: ForkResult = { sessionId: created.sessionId, mode, path, name, version, basedOn };
    await this.ports.appendEvent(p.tenantId, created.sessionId, 'authoring.forked', { state: 'seeding', path, name, version, mode, basedOn }).catch(() => undefined);
    const task = this.seed(p, s.instanceId, archived.sha256, c, take, skipped, created, result)
      .catch(async (error: unknown) => {
        this.log({ level: 'warn', event: 'authoring.fork-failed', tenantId: p.tenantId, sessionId: created.sessionId, error: String(error).slice(0, 200) });
        await this.ports.appendEvent(p.tenantId, created.sessionId, 'authoring.forked', { state: 'failed', path, name, version, mode, basedOn, reason: error instanceof DomainError ? error.message : '读取插件文件失败，请稍后重试' }).catch(() => undefined);
      })
      .finally(() => this.tasks.delete(task));
    this.tasks.add(task);
    return result;
  }

  private async seed(p: Principal, personalInstance: string, sha256: string, c: CatalogVersion, take: readonly FileItem[], skipped: string[], created: { sessionId: string; instanceId: string; workingDirectory: string }, r: ForkResult): Promise<void> {
    const archive = await this.ports.archive(p.tenantId, personalInstance, sha256);
    if (archive === null) throw notInstalled();
    const files: { path: string; base64: string }[] = [];
    // package.json first: its `dsh.bundle.patch` names the patch files whose rows must follow a renamed package.
    const ordered = take.toSorted((a, b) => Number(b.path === 'package.json') - Number(a.path === 'package.json'));
    let patches = new Set<string>();
    let renamedRows = 0;
    for (const f of ordered) {
      const data = await this.ports.readFile(archive, { name: c.packageName, version: c.version }, f.path);
      // The stored file list is the reference: a different content is never written.
      if (sha256Hex(data) !== f.sha256) throw new DomainError('integrity', '插件文件校验失败');
      let out = data;
      if (f.path === 'package.json') {
        const m = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        if (r.name !== c.packageName) patches = new Set(bundlePatchPaths(m));
        m.name = r.name;
        m.version = r.version;
        out = Buffer.from(`${JSON.stringify(m, null, 2)}\n`);
      } else if (this.ports.sensitive(data.toString('utf8'))) {
        skipped.push(f.path);
        continue;
      } else if (patches.has(f.path)) {
        // The draft's own copy: its rows load the draft's (renamed) package, never the original.
        const renamed = renamePatchRows(data.toString('utf8'), c.packageName, r.name);
        renamedRows += renamed.renamed;
        out = Buffer.from(renamed.text);
      }
      files.push({ path: f.path, base64: out.toString('base64') });
    }
    if (renamedRows > 0) this.log({ level: 'info', event: 'authoring.fork-patch-renamed', tenantId: p.tenantId, sessionId: created.sessionId, rows: renamedRows });
    try {
      await this.ports.seed(p.tenantId, created.instanceId, r.path, files);
    } catch {
      // The directory may exist from an earlier fork of the same version: a fresh name.
      r.path = `${r.path}-${Buffer.from(crypto.getRandomValues(new Uint8Array(2))).toString('hex')}`;
      await this.ports.seed(p.tenantId, created.instanceId, r.path, files);
    }
    const absolute = `${created.workingDirectory.replace(/\/+$/, '')}/${r.path}`;
    await this.ports.appendEvent(p.tenantId, created.sessionId, 'authoring.forked', { state: 'ready', path: r.path, name: r.name, version: r.version, mode: r.mode, basedOn: r.basedOn, files: files.length, skipped: skipped.length }).catch(() => undefined);
    await this.ports.deliver(p.tenantId, created.sessionId, forkContextMessage({ basedOn: r.basedOn, mode: r.mode, path: r.path, absolute, name: r.name, version: r.version, skipped, patchRenamed: renamedRows }));
  }
}
