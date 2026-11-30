// Spec 021 AC19 (REQ-OPS-004, R12), design "规格修订" table B: the encryption coverage gate over the column comments of a
// fully migrated throw-away database. L3 columns are `_enc` ciphertext; plaintext L2 columns are exactly the written
// exception list; columns holding free text from outside (third parties, members) are never L1 without a recorded
// detection. Every later migration (4.8 / 4.11 / 4.10 …) is held to this automatically.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

/**
 * Plaintext L2 columns (design table B). Stage 9 (13, written before and without encryption: sensitive-data detection
 * before writing, archive chunks are plugin code admitted after the intake scan; reviewed by the platform / tenant review
 * flows — column encryption would not change who reads them); T025 (2, re-marked L2 by 0033); 0001–0020 (listed by the
 * first run of this gate, see design table B).
 */
export const L2_PLAINTEXT: readonly string[] = [
  // Stage 9 (spec 041–045).
  'platform_plugin_versions.decision_comment', 'platform_plugin_versions.withdrawn_reason', 'platform_archive_chunks.data',
  'plugin_package_decisions.reason', 'plugin_package_decisions.compensating_control',
  'market_versions.decision_comment', 'market_versions.withdrawn_reason', 'market_archive_chunks.data',
  'authoring_drafts.source_path', 'authoring_drafts.root_name', 'authoring_drafts.root_version', 'authoring_drafts.details',
  'authoring_draft_chunks.data',
  // T025 (0033): external free text re-marked L2.
  'data_tools.observed', 'data_sources.disabled_reason',
  // 0001–0020 (security review of each step; unchanged by spec 021): the audit payload (L2, entities only as handles,
  // spec 005 / 012), the handle itself, the member's login and display name, and the SSO subject's HMAC.
  'audit_events.payload', 'entity_handles.handle', 'members.display_name', 'members.idp_subject_hmac', 'members.login',
  // Spec 023 (0038): the handle itself in the disclosure records and the reveal budget — an irreversible pseudonym like
  // entity_handles.handle, and the lookup key of both tables (encrypting it would need a keyed index); data plane only.
  'handle_disclosures.handle', 'handle_reveal_budget.handle',
  // Spec 056 (prototype, synthetic data only; envelope encryption before going live): the knowledge base's text (0057).
  'kb_versions.content', 'kb_chunks.text', 'kb_chunks.heading',
  // Spec 056 package D (0059 / 0060): evaluation prompts and reply excerpts, feedback comments, artifact content.
  'eval_cases.prompt', 'eval_results.reply_excerpt', 'message_feedback.comment', 'artifacts.content',
];

/**
 * L3 one-way verifiers (deviation from the literal AC19 rule, recorded in tasks.md): a password hash, a web-session token
 * hash and a kernel-credential hash are L3 because they verify a secret, but they are not recoverable — there is nothing
 * to decrypt, and encrypting them would add a key without adding protection. Exactly these three; any other L3 column
 * must be `_enc` ciphertext.
 */
export const L3_ONE_WAY: readonly string[] = ['kernel_credentials.credential_hash', 'members.password_hash', 'web_sessions.token_hash'];

/**
 * External free text (AC19 third rule): columns holding text a third party or a member wrote. Each must be L2 (or
 * encrypted), or L1 with the detection its write path applies named here (`detection`).
 */
export const EXTERNAL_FREE_TEXT: readonly { column: string; detection?: string }[] = [
  { column: 'data_tools.observed' },
  { column: 'data_sources.disabled_reason' },
  // Spec 056 package B: a member-written title, checked before writing.
  { column: 'kb_documents.title', detection: 'sensitiveFindings（写入前，命中即拒绝）' },
  // Spec 056 package C: memory items enter possibly-egress context (AGENTS.md), checked at every step.
  { column: 'memory_items.content', detection: 'sensitiveFindings（写入、确认、渲染时）' },
  // Spec 056 package D: administrator- or member-written names, rules, titles and review notes.
  { column: 'eval_sets.name', detection: 'sensitiveFindings' },
  { column: 'eval_cases.must_include', detection: 'sensitiveFindings' },
  { column: 'eval_cases.must_not_include', detection: 'sensitiveFindings' },
  { column: 'eval_cases.regex', detection: 'sensitiveFindings' },
  { column: 'artifacts.title', detection: 'sensitiveFindings' },
  { column: 'artifacts.review_note', detection: 'sensitiveFindings' },
  // Spec 051 revision 2026-11-29: a member's plugin settings (no credential; checked before writing, refused on a hit).
  { column: 'member_plugin_settings.config', detection: 'sensitiveFindings（写入前，命中即拒绝）' },
];

let db: ScratchDb;
let comments: { column: string; type: string; comment: string }[] = [];
beforeAll(async () => {
  db = await scratchDb('0020');
  await db.migrateTo();
  comments = (
    await db.owner.withOwner((tx) =>
      tx.query<{ column: string; type: string; comment: string }>(
        `select c.relname || '.' || a.attname as column, format_type(a.atttypid, a.atttypmod) as type, coalesce(d.description, '') as comment
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
           left join pg_description d on d.objoid = c.oid and d.objsubid = a.attnum
          where n.nspname = 'public' and c.relkind in ('r', 'p')
          order by 1`,
      ),
    )
  ).rows;
}, 120_000);
afterAll(async () => {
  await db?.drop();
});

describe('REQ-OPS-004 加密覆盖门禁（规格 021 AC19）', () => {
  it('REQ-OPS-004 每列注释带数据级别与加密标记', () => {
    // Spec 021 review L3: docs-gate checks the columns each migration adds; this checks the final state of every
    // column (a later comment cannot drop the marker; a column created without one is caught too).
    expect(comments.length).toBeGreaterThan(100);
    // schema_migrations is the migration tool's own bookkeeping (no business data; excluded from the data dictionary too).
    const bad = comments.filter((c) => !c.column.startsWith('schema_migrations.') && !/^L[0-3] 加密:(是|否)( |$)/.test(c.comment)).map((c) => `${c.column}: ${c.comment.slice(0, 30)}`);
    expect(bad).toEqual([]);
  });

  it('REQ-OPS-004 L3 列必须为 _enc 密文列', () => {
    const l3 = comments.filter((c) => /^L3\b/.test(c.comment));
    expect(l3.length).toBeGreaterThan(0);
    const oneWay = l3.filter((c) => L3_ONE_WAY.includes(c.column));
    expect(oneWay.map((c) => c.column)).toEqual([...L3_ONE_WAY].toSorted());
    for (const c of oneWay) expect(c.comment, c.column).toMatch(/^L3 加密:否 .*(哈希|SHA-256|SM3)/);
    const bad = l3.filter((c) => !L3_ONE_WAY.includes(c.column)).filter((c) => c.type !== 'bytea' || !c.column.endsWith('_enc') || !c.comment.includes('加密:是')).map((c) => `${c.column} ${c.type}`);
    expect(bad).toEqual([]);
  });

  it('REQ-OPS-004 L2 明文列必须在例外清单中', () => {
    const plain = comments.filter((c) => c.comment.startsWith('L2 加密:否')).map((c) => c.column);
    expect(plain.filter((c) => !L2_PLAINTEXT.includes(c))).toEqual([]);
    // The list holds nothing stale either (a dropped or re-marked column leaves it).
    expect(L2_PLAINTEXT.filter((c) => !plain.includes(c))).toEqual([]);
  });

  it('REQ-OPS-004 外部自由文本列不得为未经检测的 L1', () => {
    for (const { column, detection } of EXTERNAL_FREE_TEXT) {
      const c = comments.find((x) => x.column === column);
      expect(c, column).toBeDefined();
      if (c!.comment.startsWith('L1')) expect(detection, `${column} is L1 without a recorded detection`).toBeDefined();
      else expect(c!.comment, column).toMatch(/^L[23] /);
    }
  });
});
