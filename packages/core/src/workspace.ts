// Per-user workspace directories and the three-level AGENTS.md chain (spec 003 AC5, ADR-0014).
import { INTL, type CryptoSuite, type HashFn } from '@guling/crypto';
import { authorize, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';
import { cryptoUnavailable, startsWithReservedMacDomain, type TenantHmac } from './envelope/ports.ts';
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { PRESET_DIR_PATTERN, presetDirName, presetFileHash, renderPresetSessionFile } from './presets/render.ts';
import { appendMemorySection, checkedMemorySection, type MemoryReader } from './memory/render.ts';

export type InstructionScope = 'tenant' | 'space' | 'member';

export interface InstructionStore {
  get(tenantId: string, scope: InstructionScope, scopeId: string): Promise<string | undefined>;
  put(tenantId: string, scope: InstructionScope, scopeId: string, content: string, updatedBy: string): Promise<void>;
}

/** Filesystem port (implemented by the server against the shared /data/ws volume). */
export interface WorkspaceFs {
  ensureDir(path: string): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** Spec 036: undefined when missing. */
  readFile(path: string): Promise<string | undefined>;
  /** Spec 036: temporary file in the same directory + rename (never a half-written file). */
  writeFileAtomic(path: string, content: string): Promise<void>;
  /** Spec 036: entry names (directories only) and their modification time; [] when missing. */
  listDirs(path: string): Promise<{ name: string; mtimeMs: number }[]>;
  /** Spec 036: recursive removal. */
  removeDir(path: string): Promise<void>;
}

/**
 * Rules that keep sensitive identifiers out of text that reaches cloud model context (instruction files now,
 * egress rules in step 3.4 reuse the same patterns).
 */
export const SENSITIVE_PATTERNS: { name: string; re: RegExp }[] = [
  { name: '身份证号', re: /(?<!\d)\d{17}[\dXx](?!\d)/ },
  { name: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: '病历号', re: /(?:病历号|住院号|MRN)[:：\s-]*[A-Za-z0-9]{5,}/i },
];

/** Full-width digits become ASCII and separators inside digit runs disappear, so `138 1234-5678` still matches. */
export function normalizeForRules(text: string): string {
  return text.normalize('NFKC').replace(/(?<=\d)[\s\-‐-―－.·]+(?=[\dXx])/gu, '');
}

export function sensitiveFindings(text: string): string[] {
  const normalized = normalizeForRules(text);
  return SENSITIVE_PATTERNS.filter((p) => p.re.test(text) || p.re.test(normalized)).map((p) => p.name);
}

/** Default only: the marker DSH stops at comes from the profile (`instructionRootMarker`). */
export const ROOT_MARKER = '.guling-root';
const SCOPE_NAMES: Record<InstructionScope, string> = { tenant: '租户', space: '空间', member: '个人' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 16384;

export class InstructionService {
  private readonly store: InstructionStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly spaceInTenant: ((tenantId: string, spaceId: string) => Promise<boolean>) | undefined;
  private readonly hmac: TenantHmac;
  /** `hmac` (spec 020 AC13): the tenant columns KEK's Transit HMAC for the audit digest — never a keyless SHA-256. */
  constructor(store: InstructionStore, options: { audit: AuditSink; hmac: TenantHmac; tx?: Transactor; spaceInTenant?: (tenantId: string, spaceId: string) => Promise<boolean> }) {
    this.store = store;
    this.audit = options.audit;
    this.hmac = options.hmac;
    this.tx = options.tx ?? directTransactor;
    this.spaceInTenant = options.spaceInTenant;
  }

  /** A space id from another tenant is "not found", never a fresh row in the caller's tenant. */
  private async assertScopeExists(p: Principal, scope: InstructionScope, scopeId: string): Promise<void> {
    if (scope === 'space' && this.spaceInTenant !== undefined && !(await this.spaceInTenant(p.tenantId, scopeId))) throw new DomainError('not-found', '对象不存在');
  }

  private authorizeWrite(p: Principal, scope: InstructionScope, scopeId: string): void {
    if (scope === 'tenant') {
      if (scopeId !== p.tenantId) throw new DomainError('not-found', '对象不存在');
      authorize(p, 'instructions.tenant.write');
    } else if (scope === 'space') authorize(p, 'instructions.space.write', { spaceId: scopeId });
    else if (scopeId !== p.memberId) throw new DomainError('forbidden', '只能修改自己的偏好');
  }

  private authorizeRead(p: Principal, scope: InstructionScope, scopeId: string): void {
    if (scope === 'tenant' && scopeId !== p.tenantId) throw new DomainError('not-found', '对象不存在');
    if (scope === 'space' && !p.spaceRoles.has(scopeId)) authorize(p, 'instructions.space.write', { spaceId: scopeId });
    if (scope === 'member' && scopeId !== p.memberId) throw new DomainError('forbidden', '只能查看自己的偏好');
  }

  async get(p: Principal, scope: InstructionScope, scopeId: string): Promise<string> {
    this.authorizeRead(p, scope, scopeId);
    await this.assertScopeExists(p, scope, scopeId);
    return (await this.store.get(p.tenantId, scope, scopeId)) ?? '';
  }

  async put(p: Principal, scope: InstructionScope, scopeId: string, content: string): Promise<void> {
    this.authorizeWrite(p, scope, scopeId);
    await this.assertScopeExists(p, scope, scopeId);
    if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) throw new DomainError('invalid', '内容超过 16 KB');
    // Spec 021 review L1: the instruction audit MACs the content with the same tenant key as the audit digests.
    if (startsWithReservedMacDomain(content)) throw new DomainError('invalid', '内容不能以保留的审计前缀开头');
    const findings = sensitiveFindings(content);
    if (findings.length > 0) throw new DomainError('invalid', `内容疑似包含敏感信息（${findings.join('、')}），偏好与约定不能包含个人信息`);
    // Tenant and space texts reach every member's model context: changes are audited (content by a keyed MAC only),
    // in the same transaction as the change (spec 005 AC4). The MAC is computed before the transaction (spec 020 AC13):
    // a Transit failure is 503 crypto-unavailable with neither content nor audit changed.
    let mac: Awaited<ReturnType<TenantHmac['hmac']>>;
    try {
      mac = await this.hmac.hmac(p.tenantId, Buffer.from(content, 'utf8'));
    } catch (error) {
      throw cryptoUnavailable(error);
    }
    await this.tx.inTenant(p.tenantId, async () => {
      await this.store.put(p.tenantId, scope, scopeId, content, p.memberId);
      await this.audit.record({ type: 'instructions.updated', tenantId: p.tenantId, actor: p.memberId, target: `${scope}:${scopeId}`, after: mac.alg === 'sm3' ? { hmacSm3: mac.mac.toString('base64'), keyVersion: mac.kekVersion, bytes: Buffer.byteLength(content, 'utf8') } : { hmacSha256: mac.mac.toString('base64'), kekVersion: mac.kekVersion, bytes: Buffer.byteLength(content, 'utf8') } });
    });
  }
}

/** Spec 036 AC5: the preset part of a merged instruction file (title, label and the author's text). */
export interface PresetLayer {
  title: string;
  label: string;
  instructions: string;
}

/** Default margin under the kernel's instruction budget (spec 036 AC5; T001 E1(c) measured 563 bytes of kernel overhead). */
export const PRESET_BUDGET_MARGIN_BYTES = 4096;

export class WorkspaceService {
  private readonly root: string;
  private readonly fs: WorkspaceFs;
  private readonly store: InstructionStore;
  private readonly marginBytes: number;
  /** Spec 021 table A A9: the suite's hash of the rendered preset file (`~p<h>` and sessions.preset_hash). */
  private readonly fileHash: HashFn;
  private readonly log: (event: Record<string, unknown>) => void;
  /** Spec 053: a fixed platform text appended to the tenant-level AGENTS.md this service writes (personal instances). */
  private readonly platformNote: string;
  /** Spec 056 C: confirmed memory items, appended to each level as "## 记忆" (absent: no memory section). */
  private readonly memory: MemoryReader | undefined;

  constructor(root: string, fs: WorkspaceFs, store: InstructionStore, options: { presetBudgetMarginBytes?: number; log?: (event: Record<string, unknown>) => void; suite?: CryptoSuite; platformNote?: string; memory?: MemoryReader } = {}) {
    this.platformNote = options.platformNote?.trim() ?? '';
    this.memory = options.memory;
    this.fileHash = (options.suite ?? INTL).hash;
    this.root = root.replace(/\/+$/, '');
    this.fs = fs;
    this.store = store;
    this.marginBytes = options.presetBudgetMarginBytes ?? PRESET_BUDGET_MARGIN_BYTES;
    if (!Number.isInteger(this.marginBytes) || this.marginBytes < 1024 || this.marginBytes > 16384) throw new Error('PRESET_BUDGET_MARGIN_BYTES must be an integer 1024–16384');
    this.log = options.log ?? (() => undefined);
  }

  /** The tenant level with the platform note and, for an authoring instance, the kernel's authoring guide appended. */
  private withNote(text: string, extra = ''): string {
    const note = [this.platformNote, extra.trim()].filter((x) => x !== '').join('\n\n');
    if (note === '') return text;
    return text.trim() === '' ? `${note}\n` : `${text.replace(/\s+$/, '')}\n\n${note}\n`;
  }

  private assertIds(rootMarker: string, ...ids: string[]): void {
    if (!/^\.[A-Za-z0-9._-]{1,64}$/.test(rootMarker)) throw new DomainError('invalid', '根标记格式不正确');
    for (const id of ids) if (!UUID.test(id)) throw new DomainError('invalid', '标识格式不正确');
  }

  /**
   * The three instruction texts, re-checked at render time (spec 003 AC5: refuse a level that now trips a rule), each
   * followed by the scope's confirmed memory items (spec 056 C, "## 记忆"). The memory reaches the same possibly
   * egressing context, so every item is checked again with the same rules; a hit, an over-long section or a failed read
   * refuses the session (fail closed — nothing is dropped silently).
   */
  private async texts(tenantId: string, spaceId: string, memberId: string): Promise<Record<InstructionScope, string>> {
    const out = {} as Record<InstructionScope, string>;
    for (const [scope, scopeId] of [['tenant', tenantId], ['space', spaceId], ['member', memberId]] as const) {
      const content = (await this.store.get(tenantId, scope, scopeId)) ?? '';
      const who = scope === 'member' ? '请先修改' : `请联系${scope === 'tenant' ? '租户' : '空间'}管理员修改`;
      const findings = sensitiveFindings(content);
      if (findings.length > 0) throw new DomainError('invalid', `${SCOPE_NAMES[scope]}的偏好与约定疑似包含敏感信息（${findings.join('、')}），${who}后再新建会话`);
      const text = appendMemorySection(content, await this.memorySection(tenantId, scope, scopeId, who));
      // Security review M1: the level as written is checked once more as a whole (text and memory together).
      const joined = sensitiveFindings(text);
      if (joined.length > 0) throw new DomainError('invalid', `${SCOPE_NAMES[scope]}的偏好与约定和记忆合起来疑似包含敏感信息（${joined.join('、')}），${who}后再新建会话`);
      out[scope] = text;
    }
    return out;
  }

  /** Spec 056 C: the checked "## 记忆" section of a level ('' without a reader or items). */
  private async memorySection(tenantId: string, scope: InstructionScope, scopeId: string, who: string): Promise<string> {
    if (this.memory === undefined) return '';
    let items: string[];
    try {
      items = await this.memory.confirmedContents(tenantId, scope, scopeId);
    } catch (error) {
      throw new DomainError('unavailable', '记忆暂不可用，请稍后再新建会话', { publicCode: 'memory-unavailable', cause: error });
    }
    const checked = checkedMemorySection(items, sensitiveFindings);
    if ('section' in checked) return checked.section;
    const why = checked.reason === 'sensitive' ? `疑似包含敏感信息（${checked.findings.join('、')}）` : `不符合要求（${checked.reason}）`;
    throw new DomainError('invalid', `${SCOPE_NAMES[scope]}的记忆${why}，${who}后再新建会话`);
  }

  /** Tenant and space levels of the chain (shared by member and preset sessions). */
  private async writeUpperLevels(tenantId: string, spaceId: string, texts: Record<InstructionScope, string>, rootMarker: string): Promise<void> {
    await this.fs.ensureDir(`${this.root}/${tenantId}/${spaceId}`);
    await this.fs.writeFile(`${this.root}/${tenantId}/${rootMarker}`, '');
    for (const [dir, content] of [[`${this.root}/${tenantId}`, this.withNote(texts.tenant)], [`${this.root}/${tenantId}/${spaceId}`, texts.space]] as const) {
      if (content.trim() === '') await this.fs.removeFile(`${dir}/AGENTS.md`);
      else await this.fs.writeFile(`${dir}/AGENTS.md`, content);
    }
  }

  private renderPreset(texts: Record<InstructionScope, string>, preset: PresetLayer): { content: string; hash: Buffer } {
    const content = renderPresetSessionFile({ member: texts.member, title: preset.title, label: preset.label, instructions: preset.instructions, space: texts.space, tenant: texts.tenant });
    return { content, hash: presetFileHash(content, this.fileHash) };
  }

  /**
   * Spec 040 AC15: the preset file of a personal instance — preset text, space / tenant restatement, platform text, but no
   * member text (the member-level AGENTS.md sits above it in the chain).
   */
  private renderPersonalPreset(texts: Record<InstructionScope, string>, preset: PresetLayer): { content: string; hash: Buffer } {
    const content = renderPresetSessionFile({ member: '', title: preset.title, label: preset.label, instructions: preset.instructions, space: texts.space, tenant: texts.tenant });
    return { content, hash: presetFileHash(content, this.fileHash) };
  }

  /** Spec 040 AC15: the composition's preset set — first 32 hex digits of each personal preset file hash, sorted, unique. */
  async personalPresetHashes(tenantId: string, spaceId: string, memberId: string, layers: readonly PresetLayer[]): Promise<string[]> {
    if (layers.length === 0) return [];
    const texts = await this.texts(tenantId, spaceId, memberId);
    return [...new Set(layers.map((l) => this.renderPersonalPreset(texts, l).hash.toString('hex').slice(0, 32)))].toSorted();
  }

  /**
   * Spec 040 AC15: a personal-instance preset session. The member chain (tenant, space, member) is written as usual; the
   * preset file is returned separately (`S/M/.guling-presets/<purpose>-<h>/AGENTS.md`, read-only in the sandbox), since the
   * launcher accepts it only for presets in the instance's composition. Working directory: its writable `work/`. Budget:
   * tenant + space + member + preset file ≤ the kernel budget minus the margin (409 `preset-instructions-over-budget`).
   */
  async preparePersonalPresetSession(tenantId: string, spaceId: string, memberId: string, purpose: string, preset: PresetLayer, budgetBytes: number | undefined, rootMarker: string = ROOT_MARKER): Promise<{ workingDirectory: string; hash: Buffer; hash32: string; file: { path: string; content: string } }> {
    this.assertIds(rootMarker, tenantId, spaceId, memberId);
    if (!/^[a-z_]{1,32}$/.test(purpose)) throw new DomainError('invalid', '用途格式不正确');
    if (budgetBytes === undefined) throw new DomainError('conflict', '当前内核不支持 agent 说明，无法使用该 preset', { publicCode: 'preset-instructions-unsupported' });
    const texts = await this.texts(tenantId, spaceId, memberId);
    const { content, hash } = this.renderPersonalPreset(texts, preset);
    const total = (['tenant', 'space', 'member'] as const).reduce((n, k) => n + Buffer.byteLength(texts[k], 'utf8'), 0) + Buffer.byteLength(content, 'utf8');
    if (total > budgetBytes - this.marginBytes) {
      this.log({ level: 'warn', event: 'preset.over-budget', tenantId, spaceId, bytes: total, budget: budgetBytes });
      throw new DomainError('conflict', '说明总长超过内核上限，请精简 preset 或空间 / 租户 / 个人说明', { publicCode: 'preset-instructions-over-budget' });
    }
    await this.prepare(tenantId, spaceId, memberId, rootMarker);
    const hash32 = hash.toString('hex').slice(0, 32);
    const rel = `${tenantId}/${spaceId}/${memberId}/.guling-presets/${purpose}-${hash32}`;
    return { workingDirectory: `${this.root}/${rel}/work`, hash, hash32, file: { path: `${rel}/AGENTS.md`, content } };
  }

  /**
   * Spec 040 AC15 recovery: the personal preset file is rendered again from the source and the current texts; only the
   * same hash recovers the session.
   */
  async recoverPersonalPresetSession(tenantId: string, spaceId: string, memberId: string, purpose: string, hash: Buffer, source: () => Promise<PresetLayer | undefined>, rootMarker: string = ROOT_MARKER): Promise<{ workingDirectory: string; file: { path: string; content: string } } | undefined> {
    this.assertIds(rootMarker, tenantId, spaceId, memberId);
    const layer = await source();
    if (layer === undefined) return undefined;
    const texts = await this.texts(tenantId, spaceId, memberId);
    const rendered = this.renderPersonalPreset(texts, layer);
    if (!rendered.hash.equals(hash)) return undefined;
    await this.prepare(tenantId, spaceId, memberId, rootMarker);
    const rel = `${tenantId}/${spaceId}/${memberId}/.guling-presets/${purpose}-${hash.toString('hex').slice(0, 32)}`;
    return { workingDirectory: `${this.root}/${rel}/work`, file: { path: `${rel}/AGENTS.md`, content: rendered.content } };
  }

  /** Absolute directory of a preset session (sibling of the member directory), from the session's own columns. */
  presetDir(tenantId: string, spaceId: string, memberId: string, hash: Buffer): string {
    return `${this.root}/${tenantId}/${spaceId}/${presetDirName(memberId, hash)}`;
  }

  /**
   * Spec 036 AC4 / AC5: renders the ONE merged AGENTS.md of a preset session into `<member>~p<h>` (content addressed,
   * written atomically, never rewritten) and checks the chain total (tenant + space + merged file, the restatement counting
   * the upper texts twice) against the kernel budget minus the margin — 409 `preset-instructions-over-budget`, nothing
   * truncated. `budgetBytes` undefined: the kernel declares none (the caller refuses earlier).
   */
  async preparePresetSession(tenantId: string, spaceId: string, memberId: string, preset: PresetLayer, budgetBytes: number | undefined, rootMarker: string = ROOT_MARKER): Promise<{ workingDirectory: string; hash: Buffer }> {
    this.assertIds(rootMarker, tenantId, spaceId, memberId);
    if (budgetBytes === undefined) throw new DomainError('conflict', '当前内核不支持 agent 说明，无法使用该 preset', { publicCode: 'preset-instructions-unsupported' });
    const texts = await this.texts(tenantId, spaceId, memberId);
    const { content, hash } = this.renderPreset(texts, preset);
    const total = Buffer.byteLength(texts.tenant, 'utf8') + Buffer.byteLength(texts.space, 'utf8') + Buffer.byteLength(content, 'utf8');
    if (total > budgetBytes - this.marginBytes) {
      this.log({ level: 'warn', event: 'preset.over-budget', tenantId, spaceId, bytes: total, budget: budgetBytes });
      throw new DomainError('conflict', '说明总长超过内核上限，请精简 preset 或空间 / 租户说明', { publicCode: 'preset-instructions-over-budget' });
    }
    await this.writeUpperLevels(tenantId, spaceId, texts, rootMarker);
    const dir = this.presetDir(tenantId, spaceId, memberId, hash);
    const existing = await this.fs.readFile(`${dir}/AGENTS.md`);
    if (existing !== undefined) {
      if (presetFileHash(existing, this.fileHash).equals(hash)) return { workingDirectory: dir, hash };
      this.log({ level: 'alert', event: 'preset.layer-mismatch', tenantId, spaceId });
      throw new DomainError('conflict', 'preset 说明文件与预期不一致，已告警，请稍后再试', { publicCode: 'preset-content-blocked' });
    }
    await this.fs.ensureDir(dir);
    await this.fs.writeFileAtomic(`${dir}/AGENTS.md`, content);
    return { workingDirectory: dir, hash };
  }

  /**
   * In-place recovery (spec 009, spec 036 AC5): the file under (member, preset_hash) must match the hash. Missing → render
   * again from the source and the CURRENT texts, rewritten only when that yields the same hash. Returns the directory, or
   * undefined when the session cannot be recovered ("preset 或空间说明已变化").
   */
  async recoverPresetSession(tenantId: string, spaceId: string, memberId: string, hash: Buffer, source: (() => Promise<PresetLayer | undefined>), rootMarker: string = ROOT_MARKER): Promise<string | undefined> {
    this.assertIds(rootMarker, tenantId, spaceId, memberId);
    const dir = this.presetDir(tenantId, spaceId, memberId, hash);
    const existing = await this.fs.readFile(`${dir}/AGENTS.md`);
    const texts = await this.texts(tenantId, spaceId, memberId);
    await this.writeUpperLevels(tenantId, spaceId, texts, rootMarker);
    if (existing !== undefined) return presetFileHash(existing, this.fileHash).equals(hash) ? dir : undefined;
    const layer = await source();
    if (layer === undefined) return undefined;
    const rendered = this.renderPreset(texts, layer);
    if (!rendered.hash.equals(hash)) return undefined;
    await this.fs.ensureDir(dir);
    await this.fs.writeFileAtomic(`${dir}/AGENTS.md`, rendered.content);
    return dir;
  }

  /**
   * Spec 036 AC5 cleanup: removes `<member>~p*` directories of a space that no live session uses (keyed by member and
   * hash, never by workspace_alias), skipping directories modified within `minAgeMs`. Returns how many were removed.
   */
  async cleanupPresetDirs(tenantId: string, spaceId: string, inUse: ReadonlySet<string>, now: number, minAgeMs = 10 * 60_000): Promise<number> {
    if (!UUID.test(tenantId) || !UUID.test(spaceId)) return 0;
    let removed = 0;
    for (const entry of await this.fs.listDirs(`${this.root}/${tenantId}/${spaceId}`)) {
      if (!PRESET_DIR_PATTERN.test(entry.name) || inUse.has(entry.name) || now - entry.mtimeMs < minAgeMs) continue;
      await this.fs.removeDir(`${this.root}/${tenantId}/${spaceId}/${entry.name}`);
      removed++;
    }
    return removed;
  }

  /**
   * Prepares /root/<tenant>/<space>/<member> with the AGENTS.md chain; returns the absolute working directory.
   * `extraNote`: fixed platform text appended to the tenant level after the platform note (an authoring instance's kernel
   * authoring guide; each personal instance has its own instruction files, so it reaches no other instance).
   */
  async prepare(tenantId: string, spaceId: string, memberId: string, rootMarker: string = ROOT_MARKER, extraNote = ''): Promise<string> {
    if (!/^\.[A-Za-z0-9._-]{1,64}$/.test(rootMarker)) throw new DomainError('invalid', '根标记格式不正确');
    for (const id of [tenantId, spaceId, memberId]) if (!UUID.test(id)) throw new DomainError('invalid', '标识格式不正确');
    const levels: [InstructionScope, string, string][] = [
      ['tenant', tenantId, `${this.root}/${tenantId}`],
      ['space', spaceId, `${this.root}/${tenantId}/${spaceId}`],
      ['member', memberId, `${this.root}/${tenantId}/${spaceId}/${memberId}`],
    ];
    // Re-check at render time: rules may have tightened since the text was saved (spec 003 AC5: refuse). The texts carry
    // each scope's memory section (spec 056 C).
    const texts = await this.texts(tenantId, spaceId, memberId);
    const rendered = levels.map(([scope, , dir]) => ({ dir, content: scope === 'tenant' ? this.withNote(texts[scope], extraNote) : texts[scope] }));
    await this.fs.ensureDir(levels[2]![2]);
    await this.fs.writeFile(`${levels[0]![2]}/${rootMarker}`, '');
    for (const { dir, content } of rendered) {
      if (content.trim() === '') await this.fs.removeFile(`${dir}/AGENTS.md`);
      else await this.fs.writeFile(`${dir}/AGENTS.md`, content);
    }
    return levels[2]![2];
  }
}
