// Spec 056 package B (原型期): the knowledge base of a space — documents (L0–L2; L3 refused), versions (a new version
// takes the old one out of search; old versions stay viewable), paragraph chunks with provenance, and a keyword search
// trial. Tenant administrators manage every space, space owners the spaces they own; everybody else is refused (a
// space or document outside the caller's reach is "not found"). Writes are audited inside the same transaction and
// refused when the audit cannot be written. Intake refuses text that matches the sensitive-identifier rules.
import { sha256Hex } from '../dsh-plugins/archive.ts';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { holdsTenantAdminRole, ownsSpace, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import { sensitiveFindings } from '../workspace.ts';
import {
  KB_MAX_BYTES,
  KB_MAX_CHUNKS,
  KB_TOP_HITS,
  chunkContent,
  hasControlChars,
  likePattern,
  normalizeContent,
  scoreChunk,
  searchTerms,
  type KbChunk,
  type KbFormat,
} from './chunking.ts';

export const KB_LEVELS = ['L0', 'L1', 'L2'] as const;
export type KbLevel = (typeof KB_LEVELS)[number];
export type KbStatus = 'active' | 'retired';
/** Candidate chunks read for one search before scoring. */
export const KB_CANDIDATES = 200;

export interface KbDocumentRecord {
  id: string;
  spaceId: string;
  title: string;
  level: KbLevel;
  status: KbStatus;
  currentVersion: number;
  /** The current version's id, size and chunk count. */
  currentVersionId: string;
  bytes: number;
  chunkCount: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface KbVersionRecord {
  id: string;
  documentId: string;
  version: number;
  format: KbFormat;
  bytes: number;
  chunkCount: number;
  contentSha256: string;
  createdBy: string;
  createdAt: Date;
}

export interface KbHitRecord {
  documentId: string;
  title: string;
  level: KbLevel;
  versionId: string;
  version: number;
  seq: number;
  text: string;
  start: number;
  end: number;
  heading: string | null;
}

/** Repository port (packages/db `PgKnowledgeStore`); every call runs under the tenant's RLS context. */
export interface KnowledgeStore {
  spaceExists(tenantId: string, spaceId: string): Promise<boolean>;
  listDocuments(tenantId: string, spaceId: string): Promise<KbDocumentRecord[]>;
  document(tenantId: string, documentId: string): Promise<KbDocumentRecord | undefined>;
  /** `select … for update` of the document row (inside the caller's transaction). */
  lockDocument(tenantId: string, documentId: string): Promise<KbDocumentRecord | undefined>;
  versions(tenantId: string, documentId: string): Promise<KbVersionRecord[]>;
  version(tenantId: string, versionId: string): Promise<KbVersionRecord | undefined>;
  insertDocument(tenantId: string, d: { id: string; spaceId: string; title: string; level: KbLevel; createdBy: string }): Promise<void>;
  insertVersion(tenantId: string, v: { id: string; documentId: string; version: number; format: KbFormat; content: string; contentSha256: string; bytes: number; createdBy: string; chunks: readonly KbChunk[] }): Promise<void>;
  setCurrentVersion(tenantId: string, documentId: string, version: number): Promise<void>;
  retire(tenantId: string, documentId: string, by: string): Promise<void>;
  chunks(tenantId: string, versionId: string): Promise<KbChunk[]>;
  /** Chunks of the current version of active documents of the space whose text matches any pattern (`ILIKE`). */
  searchCandidates(tenantId: string, spaceId: string, patterns: readonly string[], limit: number): Promise<KbHitRecord[]>;
}

export interface KnowledgeDeps {
  store: KnowledgeStore;
  audit: AuditSink;
  tx?: Transactor;
}

export interface KbVersionView extends Omit<KbVersionRecord, 'contentSha256'> {
  /** The version search uses (the document's current version while the document is active). */
  current: boolean;
}
export interface KbDocumentDetail {
  document: KbDocumentRecord;
  versions: KbVersionView[];
}
export interface KbChunksView {
  document: Pick<KbDocumentRecord, 'id' | 'spaceId' | 'title' | 'level' | 'status'>;
  version: KbVersionView;
  chunks: KbChunk[];
}
export interface KbSearchHit extends Omit<KbHitRecord, 'heading'> {
  heading?: string;
  score: number;
}
export interface KbSearchResult {
  terms: string[];
  hits: KbSearchHit[];
}

export interface KbDocumentInput {
  title: string;
  level: string;
  format?: KbFormat;
  content: string;
}
export interface KbVersionInput {
  format?: KbFormat;
  content: string;
}

const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const notFound = () => new DomainError('not-found', '知识库文档或空间不存在', { publicCode: 'not-found' });
const sha256 = (s: string) => sha256Hex(new TextEncoder().encode(s));

/** Markdown when the text has a heading line, plain text otherwise (the console sends the format of an uploaded file). */
export const inferFormat = (content: string): KbFormat => (/^#{1,6}[ \t]+\S/m.test(content) ? 'markdown' : 'text');

/** Validated, normalised content and its chunks (refusals in Chinese; codes registered in knowledge.yaml). */
export function prepareContent(content: string, format: KbFormat | undefined, title = ''): { content: string; format: KbFormat; chunks: KbChunk[]; bytes: number; sha: string } {
  const text = normalizeContent(content);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > KB_MAX_BYTES) throw new DomainError('too-large', '文档超过 1 MB，请拆分后再上传', { publicCode: 'kb-too-large' });
  if (text.trim() === '') throw new DomainError('invalid', '文档内容为空', { publicCode: 'invalid' });
  if (hasControlChars(text)) throw new DomainError('invalid', '只接受 UTF-8 文本或 Markdown（内容含控制字符）', { publicCode: 'kb-not-text' });
  const findings = sensitiveFindings(`${title}\n${text}`);
  if (findings.length > 0) {
    throw new DomainError('invalid', `内容含疑似真实标识（${findings.join('、')}），已拒绝入库；知识库只能使用合成数据`, { publicCode: 'sensitive-content', details: findings });
  }
  const f = format ?? inferFormat(text);
  const chunks = chunkContent(text, f);
  if (chunks.length === 0) throw new DomainError('invalid', '文档没有可检索的正文', { publicCode: 'invalid' });
  if (chunks.length > KB_MAX_CHUNKS) throw new DomainError('invalid', `片段过多（超过 ${KB_MAX_CHUNKS} 段），请合并段落后再上传`, { publicCode: 'kb-too-many-chunks' });
  return { content: text, format: f, chunks, bytes, sha: sha256(text) };
}

function checkTitle(title: string): string {
  const t = title.trim();
  if (t.length < 1 || t.length > 200 || hasControlChars(t) || /\n/.test(t)) throw new DomainError('invalid', '标题需为 1–200 个字符的单行文本', { publicCode: 'invalid' });
  return t;
}

function checkLevel(level: string): KbLevel {
  if ((KB_LEVELS as readonly string[]).includes(level)) return level as KbLevel;
  if (level === 'L3') throw new DomainError('invalid', 'L3 数据不允许进入知识库', { publicCode: 'level-too-high' });
  throw new DomainError('invalid', '数据级别无效', { publicCode: 'invalid' });
}

export class KnowledgeService {
  private readonly d: KnowledgeDeps;
  private readonly tx: Transactor;
  constructor(deps: KnowledgeDeps) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
  }

  private async record(p: Principal, type: string, target: string, after: Record<string, unknown>): Promise<void> {
    try {
      await this.d.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after });
    } catch {
      throw auditFailed();
    }
  }

  /** Callers with neither the tenant admin role nor any owned space are refused outright (403). */
  private assertAnyManager(p: Principal): void {
    if (holdsTenantAdminRole(p)) return;
    if ([...p.spaceRoles.keys()].some((s) => ownsSpace(p, s))) return;
    throw new DomainError('forbidden', '只有租户管理员与空间负责人可以管理知识库', { publicCode: 'forbidden' });
  }

  /** Tenant administrators manage every space of the tenant, space owners their own; anything else is "not found". */
  private async assertManage(p: Principal, spaceId: string): Promise<void> {
    this.assertAnyManager(p);
    if (holdsTenantAdminRole(p)) {
      if (!(await this.d.store.spaceExists(p.tenantId, spaceId))) throw notFound();
      return;
    }
    if (!ownsSpace(p, spaceId)) throw notFound();
  }

  private async managedDocument(p: Principal, documentId: string): Promise<KbDocumentRecord> {
    this.assertAnyManager(p);
    const doc = await this.d.store.document(p.tenantId, documentId);
    if (doc === undefined || !(holdsTenantAdminRole(p) || ownsSpace(p, doc.spaceId))) throw notFound();
    return doc;
  }

  private async detailOf(tenantId: string, doc: KbDocumentRecord): Promise<KbDocumentDetail> {
    const versions = await this.d.store.versions(tenantId, doc.id);
    return { document: doc, versions: versions.toSorted((a, b) => b.version - a.version).map((v) => viewOf(v, doc)) };
  }

  async list(p: Principal, spaceId: string): Promise<KbDocumentRecord[]> {
    await this.assertManage(p, spaceId);
    return this.d.store.listDocuments(p.tenantId, spaceId);
  }

  async get(p: Principal, documentId: string): Promise<KbDocumentDetail> {
    return this.detailOf(p.tenantId, await this.managedDocument(p, documentId));
  }

  async create(p: Principal, spaceId: string, input: KbDocumentInput): Promise<KbDocumentDetail> {
    await this.assertManage(p, spaceId);
    const title = checkTitle(input.title);
    const level = checkLevel(input.level);
    const c = prepareContent(input.content, input.format, title);
    const id = crypto.randomUUID();
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'kb.document-created', id, { spaceId, titleSha256: sha256(title), level, version: 1, chunks: c.chunks.length, bytes: c.bytes });
      await this.d.store.insertDocument(p.tenantId, { id, spaceId, title, level, createdBy: p.memberId });
      await this.d.store.insertVersion(p.tenantId, { id: crypto.randomUUID(), documentId: id, version: 1, format: c.format, content: c.content, contentSha256: c.sha, bytes: c.bytes, createdBy: p.memberId, chunks: c.chunks });
    });
    return this.get(p, id);
  }

  async addVersion(p: Principal, documentId: string, input: KbVersionInput): Promise<KbDocumentDetail> {
    const doc = await this.managedDocument(p, documentId);
    if (doc.status !== 'active') throw new DomainError('conflict', '文档已停用，不能上传新版本', { publicCode: 'kb-retired' });
    const c = prepareContent(input.content, input.format, doc.title);
    await this.tx.inTenant(p.tenantId, async () => {
      const locked = await this.d.store.lockDocument(p.tenantId, documentId);
      if (locked === undefined) throw notFound();
      if (locked.status !== 'active') throw new DomainError('conflict', '文档已停用，不能上传新版本', { publicCode: 'kb-retired' });
      const current = (await this.d.store.versions(p.tenantId, documentId)).find((v) => v.version === locked.currentVersion);
      if (current?.contentSha256 === c.sha) throw new DomainError('conflict', '内容与当前版本相同，未产生新版本', { publicCode: 'kb-unchanged' });
      const version = locked.currentVersion + 1;
      await this.record(p, 'kb.version-added', documentId, { spaceId: locked.spaceId, version, chunks: c.chunks.length, bytes: c.bytes });
      await this.d.store.insertVersion(p.tenantId, { id: crypto.randomUUID(), documentId, version, format: c.format, content: c.content, contentSha256: c.sha, bytes: c.bytes, createdBy: p.memberId, chunks: c.chunks });
      await this.d.store.setCurrentVersion(p.tenantId, documentId, version);
    });
    return this.get(p, documentId);
  }

  /** Takes the document out of search (its versions stay viewable). Retiring a retired document changes nothing. */
  async retire(p: Principal, documentId: string): Promise<void> {
    const doc = await this.managedDocument(p, documentId);
    if (doc.status === 'retired') return;
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'kb.document-retired', documentId, { spaceId: doc.spaceId, level: doc.level, version: doc.currentVersion });
      await this.d.store.retire(p.tenantId, documentId, p.memberId);
    });
  }

  async chunks(p: Principal, versionId: string): Promise<KbChunksView> {
    this.assertAnyManager(p);
    const version = await this.d.store.version(p.tenantId, versionId);
    if (version === undefined) throw notFound();
    const doc = await this.managedDocument(p, version.documentId);
    const chunks = await this.d.store.chunks(p.tenantId, versionId);
    return { document: { id: doc.id, spaceId: doc.spaceId, title: doc.title, level: doc.level, status: doc.status }, version: viewOf(version, doc), chunks: chunks.toSorted((a, b) => a.seq - b.seq) };
  }

  /** Keyword search over the current versions of the space's active documents (top KB_TOP_HITS by score). */
  async search(p: Principal, spaceId: string, query: string): Promise<KbSearchResult> {
    await this.assertManage(p, spaceId);
    const terms = searchTerms(query);
    if (terms.length === 0) throw new DomainError('invalid', '请输入检索词', { publicCode: 'invalid' });
    const candidates = await this.d.store.searchCandidates(p.tenantId, spaceId, terms.map(likePattern), KB_CANDIDATES);
    const hits = candidates
      .map((c) => ({ c, score: scoreChunk(c.text, terms) }))
      .filter((x) => x.score > 0)
      .toSorted((a, b) => b.score - a.score || a.c.title.localeCompare(b.c.title, 'zh') || a.c.seq - b.c.seq)
      .slice(0, KB_TOP_HITS)
      .map(({ c, score }) => {
        const { heading, ...rest } = c;
        return { ...rest, ...(heading === null ? {} : { heading }), score };
      });
    return { terms, hits };
  }
}

function viewOf(v: KbVersionRecord, doc: KbDocumentRecord): KbVersionView {
  const { contentSha256: _sha, ...rest } = v;
  return { ...rest, current: doc.status === 'active' && v.version === doc.currentVersion };
}
