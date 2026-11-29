// Spec 044 (migration 0028): data plugin persistence. The data plane only calls the definer functions auth_data_mount,
// data_tool_catalog and data_report_credential_leak (it cannot read bindings, credential references or data sources); the
// server's repositories run in
// the tenant's RLS context, and the two platform tables are reached only through their definer functions.
import { dataPlugins, type DataMount, type DataMountContext, type DataMountSource, type DataToolDescriptor } from '@guling/core';
import type { Database } from './pool.ts';

interface MountRow {
  tenant_id: string;
  session_id: string;
  instance_id: string;
  space_id: string;
  install_id: string;
  entry_id: string | null;
  version_source: 'platform' | 'tenant';
  version_id: string;
  archive_sha256: Buffer;
  server: string;
  kernel_version: string;
  sandbox_key: string | null;
  runner_id: string | null;
  ceiling_roles: string[] | null;
  roles: string[] | null;
  generation: string | number;
  refusal: 'data-plugin-unavailable' | 'data-version-retired' | null;
}

/** The data plane's view of a session's data mounts (two definer functions, one round trip each). */
export class PgDataMountSource implements DataMountSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async mount(credentialHash: string, mountId: string): Promise<DataMountContext | undefined> {
    const r = (await this.db.platformQuery<MountRow>('select * from auth_data_mount($1, $2)', [credentialHash, mountId])).rows[0];
    if (r === undefined) return undefined;
    return {
      tenantId: r.tenant_id, sessionId: r.session_id, instanceId: r.instance_id, spaceId: r.space_id, installId: r.install_id, entryId: r.entry_id,
      versionSource: r.version_source, versionId: r.version_id, archiveSha256: r.archive_sha256.toString('hex'), server: r.server, kernelVersion: r.kernel_version,
      sandboxKey: r.sandbox_key, runnerId: r.runner_id, ceilingRoles: r.ceiling_roles, roles: r.roles, generation: Number(r.generation), refusal: r.refusal,
    };
  }

  async catalog(credentialHash: string, mountId: string, m: DataMountContext): Promise<{ generation: number; tools: DataToolDescriptor[] }> {
    const rows = (await this.db.platformQuery<{ tool: string; declared: dataPlugins.DataToolDecl; confirmed: dataPlugins.Confirmation; observed: { name: string; description?: string; inputSchema?: unknown } | null; signature: Buffer | null; generation: string | number; tool_roles: string[] | null }>(
      'select * from data_tool_catalog($1, $2)', [credentialHash, mountId])).rows;
    const tools: DataToolDescriptor[] = [];
    for (const r of rows) {
      // A row that does not parse as a tight confirmation of its declaration is not served (fail closed). `tool_roles` (spec
      // 056 P1) is passed as read: core refuses every role for a malformed rule.
      if (r.observed === null || r.signature === null || dataPlugins.confirmationProblem(r.declared, r.confirmed) !== undefined) continue;
      tools.push(dataPlugins.toolDescriptorOf(r.declared, r.confirmed, { installId: m.installId, archiveSha256: m.archiveSha256, server: m.server, mountId, sandboxKey: m.sandboxKey ?? '', runnerId: m.runnerId ?? '', observed: r.observed, signature: r.signature.toString('hex'), toolRoles: r.tool_roles }));
    }
    return { generation: rows.length > 0 ? Number(rows[0]!.generation) : m.generation, tools };
  }

  /** Security review L5: records a data-plane-observed credential echo on the mount's runtime row (definer). */
  async reportLeak(credentialHash: string, mountId: string): Promise<boolean> {
    return (await this.db.platformQuery<{ ok: boolean }>('select data_report_credential_leak($1, $2) as ok', [credentialHash, mountId])).rows[0]?.ok === true;
  }
}

/** Server side: `session_data_mounts` (tenant RLS; immutable rows, deleted with their session). */
export class PgSessionDataMounts {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async record(tenantId: string, sessionId: string, mounts: readonly DataMount[], kernelVersion: string): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      for (const m of mounts) {
        await tx.query(
          `insert into session_data_mounts (tenant_id, session_id, mount_id, install_id, version_source, version_id, archive_sha256, server, kernel_version)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`,
          [tenantId, sessionId, m.mountId, m.installId, m.versionSource, m.versionId, Buffer.from(m.archiveSha256, 'hex'), m.server, kernelVersion],
        );
      }
    });
  }

  async recorded(tenantId: string, sessionId: string): Promise<DataMount[]> {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ mount_id: string; install_id: string; version_source: 'platform' | 'tenant'; version_id: string; archive_sha256: Buffer; server: string }>(
      'select mount_id, install_id, version_source, version_id, archive_sha256, server from session_data_mounts where session_id = $1 order by mount_id', [sessionId]))).rows;
    return rows.map((r) => ({ mountId: r.mount_id, installId: r.install_id, versionSource: r.version_source, versionId: r.version_id, archiveSha256: r.archive_sha256.toString('hex'), server: r.server, row: '' }));
  }

  /** Every recorded mount path of the instance's live sessions (the relay's exact list). */
  async instancePaths(tenantId: string, instanceId: string): Promise<string[]> {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ mount_id: string }>(
      `select distinct m.mount_id from session_data_mounts m join sessions s on s.tenant_id = m.tenant_id and s.id = m.session_id
        where s.instance_id = $1 and s.status in ('starting', 'active') order by m.mount_id limit 64`, [instanceId]))).rows;
    return rows.map((r) => dataPlugins.mountPathOf(instanceId, r.mount_id));
  }
}

// ── Server side: DataPluginService's repository (tenant RLS; platform tables only through their definer functions) ──

type R = dataPlugins.DataPluginRepository;
const hex = (b: Buffer | null) => (b === null ? null : b.toString('hex'));
const bin = (h: string) => Buffer.from(h, 'hex');
const inetText = (a: string) => a.replace(/\/(32|128)$/, '');

interface SourceRowDb { id: string; name: string; protocol: 'postgresql' | 'https' | 'tls'; hostname: string; port: number; state: 'active' | 'disabled'; disabled_reason: dataPlugins.SourceDisabledReason | null; pinned: string[]; pinned_at: Date; allowlist_entry_id: string | null; bindings: string | number }
interface ToolRowDb { install_id: string; archive_sha256: Buffer; version_source: 'platform' | 'tenant'; version_id: string; server: string; tool: string; declared: dataPlugins.DataToolDecl; observed: dataPlugins.ObservedTool | null; observed_signature: Buffer | null; state: dataPlugins.ToolState; blocked_reason: 'tool-blocked' | 'tool-metadata-too-large' | null; confirmed: dataPlugins.Confirmation | null; confirmed_signature: Buffer | null; confirmed_by: string | null; confirmed_at: Date | null }
interface RuntimeRowDb { sandbox_key: string; install_id: string; archive_sha256: Buffer; server: string; runner_id: string; state: dataPlugins.RuntimeState; failures: number; failure_times: Date[]; next_attempt_at: Date | null; last_failure_code: string | null; disabled_reason: dataPlugins.RuntimeDisabledReason | null; credential_leaks: number; leaked_refs: string[]; spec_sha256: Buffer | null; leak_reported_at?: Date | null; retire_after: Date | null; tier?: 'personal' | 'executor' }

const toTool = (r: ToolRowDb): dataPlugins.DataToolRow => ({
  installId: r.install_id, archiveSha256: r.archive_sha256.toString('hex'), versionSource: r.version_source, versionId: r.version_id, server: r.server, tool: r.tool, declared: r.declared,
  observed: r.observed, observedSignature: hex(r.observed_signature), state: r.state, blockedReason: r.blocked_reason, confirmed: r.confirmed, confirmedSignature: hex(r.confirmed_signature), confirmedBy: r.confirmed_by, confirmedAt: r.confirmed_at,
});
const toRuntime = (r: RuntimeRowDb): dataPlugins.RuntimeRow => ({
  sandboxKey: r.sandbox_key, installId: r.install_id, archiveSha256: r.archive_sha256.toString('hex'), server: r.server, runnerId: r.runner_id, state: r.state, failures: r.failures, failureTimes: r.failure_times ?? [],
  nextAttemptAt: r.next_attempt_at, lastFailureCode: r.last_failure_code, disabledReason: r.disabled_reason, credentialLeaks: r.credential_leaks, leakedRefs: r.leaked_refs ?? [], specSha256: hex(r.spec_sha256), retireAfter: r.retire_after,
  leakReportedAt: r.leak_reported_at ?? null,
  ...(r.tier === 'executor' ? { tier: 'executor' as const } : {}),
});

export class PgDataPluginRepository implements R {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async allowlistList(actor: string, tenantId: string) {
    const rows = (await this.db.withPlatform((tx) => tx.query<{ id: string; tenant_id: string; cidr: string; ports: number[]; host_suffix: string | null; note: string; created_at: Date }>('select * from platform_data_allowlist_list($1, $2)', [actor, tenantId]))).rows;
    return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, cidr: r.cidr, ports: r.ports, hostSuffix: r.host_suffix, note: r.note, createdAt: r.created_at }));
  }

  async allowlistPut(actor: string, tenantId: string, e: { cidr: string; ports: number[]; hostSuffix: string | null; note: string }) {
    const r = (await this.db.withPlatform((tx) => tx.query<{ id: string; tenant_id: string; cidr: string; ports: number[]; host_suffix: string | null; note: string; created_at: Date }>('select * from platform_data_allowlist_put($1, $2, $3, $4, $5, $6)', [actor, tenantId, e.cidr, e.ports, e.hostSuffix, e.note]))).rows[0]!;
    return { id: r.id, tenantId: r.tenant_id, cidr: r.cidr, ports: r.ports, hostSuffix: r.host_suffix, note: r.note, createdAt: r.created_at };
  }

  async allowlistDelete(actor: string, id: string) {
    const r = (await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; cidr: string; ports: number[] }>('select * from platform_data_allowlist_delete($1, $2)', [actor, id]))).rows[0];
    return r === undefined ? undefined : { tenantId: r.tenant_id, cidr: r.cidr, ports: r.ports };
  }

  async allowlistFor(tenantId: string) {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; cidr: string; ports: number[]; host_suffix: string | null }>('select * from data_allowlist_for()'))).rows;
    return rows.map((r) => ({ id: r.id, cidr: r.cidr, ports: r.ports, hostSuffix: r.host_suffix }));
  }

  async runnerPin(runnerId: string, tenantId: string): Promise<string> {
    return (await this.db.withPlatform((tx) => tx.query<{ t: string }>('select data_runner_pin($1, $2) as t', [runnerId, tenantId]))).rows[0]!.t;
  }

  async sources(tenantId: string) {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<SourceRowDb>(
      `select s.id, s.name, s.protocol, s.hostname, s.port, s.state, s.disabled_reason, s.pinned::text[] as pinned, s.pinned_at, s.allowlist_entry_id,
              (select count(*) from data_plugin_bindings b where b.tenant_id = s.tenant_id and b.data_source_id = s.id) as bindings
         from data_sources s order by s.created_at, s.id`))).rows;
    return rows.map((r) => ({ id: r.id, name: r.name, protocol: r.protocol, hostname: r.hostname, port: r.port, state: r.state, disabledReason: r.disabled_reason, pinned: r.pinned.map(inetText), pinnedAt: r.pinned_at, allowlistEntryId: r.allowlist_entry_id, bindings: Number(r.bindings) }));
  }

  async insertSource(tenantId: string, s: { id: string; name: string; protocol: string; hostname: string; port: number; pinned: string[]; allowlistEntryId: string; createdBy: string }) {
    await this.db.withTenant(tenantId, (tx) => tx.query('insert into data_sources (id, tenant_id, name, protocol, hostname, port, pinned, allowlist_entry_id, created_by) values ($1, $2, $3, $4, $5, $6, $7::inet[], $8, $9)',
      [s.id, tenantId, s.name, s.protocol, s.hostname, s.port, s.pinned, s.allowlistEntryId, s.createdBy]));
  }

  async updateSource(tenantId: string, id: string, p: { state: 'active' | 'disabled'; disabledReason: dataPlugins.SourceDisabledReason | null; pinned?: string[]; allowlistEntryId?: string | null }) {
    await this.db.withTenant(tenantId, (tx) => tx.query(
      `update data_sources set state = $2, disabled_reason = $3, pinned = coalesce($4::inet[], pinned), pinned_at = case when $4::inet[] is null then pinned_at else now() end,
              allowlist_entry_id = case when $5 then $6::uuid else allowlist_entry_id end, updated_at = now() where id = $1`,
      [id, p.state, p.disabledReason, p.pinned ?? null, p.allowlistEntryId !== undefined, p.allowlistEntryId ?? null]));
  }

  async deleteSource(tenantId: string, id: string): Promise<boolean> {
    return this.db.withTenant(tenantId, async (tx) => {
      const used = (await tx.query<{ n: string }>('select count(*) as n from data_plugin_bindings where data_source_id = $1', [id])).rows[0]!;
      if (Number(used.n) > 0) return false;
      await tx.query('delete from data_sources where id = $1', [id]);
      return true;
    });
  }

  async bindings(tenantId: string, installId?: string) {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; install_id: string; server: string; source_name: string; data_source_id: string; credential_ref: string; created_at: Date }>(
      `select id, install_id, server, source_name, data_source_id, credential_ref, created_at from data_plugin_bindings where ($1::uuid is null or install_id = $1) order by install_id, server, source_name`, [installId ?? null]))).rows;
    return rows.map((r) => ({ id: r.id, installId: r.install_id, server: r.server, source: r.source_name, dataSourceId: r.data_source_id, credentialRef: r.credential_ref, createdAt: r.created_at }));
  }

  async replaceBindings(tenantId: string, installId: string, list: readonly { server: string; source: string; dataSourceId: string; credentialRef: string }[], actor: string) {
    await this.db.withTenant(tenantId, async (tx) => {
      await tx.query('delete from data_plugin_bindings where install_id = $1', [installId]);
      await tx.query('delete from data_credential_refs where install_id = $1 and not (credential_ref = any($2::text[]))', [installId, list.map((b) => b.credentialRef)]);
      for (const ref of new Set(list.map((b) => b.credentialRef))) {
        const owner = (await tx.query<{ install_id: string }>('select install_id from data_credential_refs where credential_ref = $1', [ref])).rows[0];
        if (owner !== undefined && owner.install_id !== installId) throw new Error('credential-shared');
        if (owner === undefined) await tx.query('insert into data_credential_refs (tenant_id, credential_ref, install_id) values ($1, $2, $3)', [tenantId, ref, installId]);
      }
      for (const b of list) {
        await tx.query('insert into data_plugin_bindings (id, tenant_id, install_id, server, source_name, data_source_id, credential_ref, account_ack, created_by) values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, true, $7)',
          [tenantId, installId, b.server, b.source, b.dataSourceId, b.credentialRef, actor]);
      }
    });
    return this.bindings(tenantId, installId);
  }

  async tools(tenantId: string, installId: string) {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<ToolRowDb>('select * from data_tools where install_id = $1 order by archive_sha256, server, tool', [installId]))).rows.map(toTool);
  }

  async upsertTool(tenantId: string, t: dataPlugins.DataToolRow) {
    await this.db.withTenant(tenantId, (tx) => tx.query(
      `insert into data_tools (id, tenant_id, install_id, archive_sha256, version_source, version_id, server, tool, declared, observed, observed_signature, observed_at, state, blocked_reason, confirmed, confirmed_signature, confirmed_by, confirmed_at)
       values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $9::jsonb is null then null else now() end, $11, $12, $13, $14, $15, $16)
       on conflict (tenant_id, install_id, archive_sha256, server, tool) do update set observed = excluded.observed, observed_signature = excluded.observed_signature,
         observed_at = excluded.observed_at, state = excluded.state, blocked_reason = excluded.blocked_reason, confirmed = excluded.confirmed,
         confirmed_signature = excluded.confirmed_signature, confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at`,
      [tenantId, t.installId, bin(t.archiveSha256), t.versionSource, t.versionId, t.server, t.tool, JSON.stringify(t.declared), t.observed === null ? null : JSON.stringify(t.observed), t.observedSignature === null ? null : bin(t.observedSignature),
        t.state, t.blockedReason, t.confirmed === null ? null : JSON.stringify(t.confirmed), t.confirmedSignature === null ? null : bin(t.confirmedSignature), t.confirmedBy, t.confirmedAt]));
  }

  async reopenTools(tenantId: string, installId: string) {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<ToolRowDb>("update data_tools set state = 'pending' where install_id = $1 and state = 'confirmed' returning *", [installId]))).rows.map(toTool);
  }

  async spaceRoles(tenantId: string, installId: string, spaceId: string) {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ ceiling_roles: string[] | null; roles: string[] | null }>('select ceiling_roles, roles from data_plugin_space_roles where install_id = $1 and space_id = $2', [installId, spaceId]))).rows[0];
    return r === undefined ? undefined : { ceiling: r.ceiling_roles, roles: r.roles };
  }

  /** Spec 045: every space's ceiling and narrowing of one install. */
  async spaceRolesOf(tenantId: string, installId: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ space_id: string; ceiling_roles: string[] | null; roles: string[] | null }>('select space_id, ceiling_roles, roles from data_plugin_space_roles where install_id = $1', [installId]));
    return new Map(r.rows.map((x) => [x.space_id, { ceiling: x.ceiling_roles, roles: x.roles }]));
  }

  async putSpaceRoles(tenantId: string, installId: string, spaceId: string, r: { ceiling: string[] | null; roles: string[] | null }, actor: string) {
    await this.db.withTenant(tenantId, (tx) => tx.query(
      `insert into data_plugin_space_roles (tenant_id, install_id, space_id, ceiling_roles, roles, updated_by) values ($1, $2, $3, $4, $5, $6)
       on conflict (tenant_id, install_id, space_id) do update set ceiling_roles = excluded.ceiling_roles, roles = excluded.roles, updated_by = excluded.updated_by, updated_at = now()`,
      [tenantId, installId, spaceId, r.ceiling, r.roles, actor]));
  }

  /** Spec 056 P1: role names defined in the tenant (`member` plus every space member's roles), at most 256. */
  async tenantRoleNames(tenantId: string): Promise<string[]> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ role: string }>('select distinct x as role from space_members m, unnest(m.roles) x order by 1 limit 255'));
    return [...new Set(['member', ...r.rows.map((x) => x.role)])];
  }

  /** Spec 056 P1 (migration 0056): the install's per-tool role rules, keyed `${server}/${tool}`. */
  async toolRoleRules(tenantId: string, installId: string): Promise<Map<string, string[]>> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ server: string; tool: string; roles: string[] }>('select server, tool, roles from data_tool_role_rules where install_id = $1', [installId]));
    return new Map(r.rows.map((x) => [`${x.server}/${x.tool}`, x.roles]));
  }

  async putToolRoleRule(tenantId: string, installId: string, server: string, tool: string, roles: string[] | null, actor: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => roles === null
      ? tx.query('delete from data_tool_role_rules where install_id = $1 and server = $2 and tool = $3', [installId, server, tool])
      : tx.query(
        `insert into data_tool_role_rules (tenant_id, install_id, server, tool, roles, updated_by) values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id, install_id, server, tool) do update set roles = excluded.roles, updated_by = excluded.updated_by, updated_at = now()`,
        [tenantId, installId, server, tool, roles, actor]));
  }

  async runtime(tenantId: string) {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<RuntimeRowDb>('select * from data_plugin_runtime order by install_id, archive_sha256, server'))).rows.map(toRuntime);
  }

  async putRuntime(tenantId: string, r: dataPlugins.RuntimeRow) {
    await this.db.withTenant(tenantId, (tx) => tx.query(
      `insert into data_plugin_runtime (tenant_id, sandbox_key, install_id, archive_sha256, server, runner_id, state, failures, failure_times, next_attempt_at, last_failure_code, disabled_reason, credential_leaks, leaked_refs, spec_sha256, retire_after, tier, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now())
       on conflict (tenant_id, sandbox_key) do update set runner_id = excluded.runner_id, state = excluded.state, failures = excluded.failures, failure_times = excluded.failure_times,
         next_attempt_at = excluded.next_attempt_at, last_failure_code = excluded.last_failure_code, disabled_reason = excluded.disabled_reason, credential_leaks = excluded.credential_leaks,
         leaked_refs = excluded.leaked_refs, spec_sha256 = excluded.spec_sha256, retire_after = excluded.retire_after, updated_at = now()`,
      [tenantId, r.sandboxKey, r.installId, bin(r.archiveSha256), r.server, r.runnerId, r.state, r.failures, r.failureTimes.slice(-16), r.nextAttemptAt, r.lastFailureCode, r.disabledReason, r.credentialLeaks, r.leakedRefs.slice(0, 16), r.specSha256 === null ? null : bin(r.specSha256), r.retireAfter, r.tier ?? 'personal']));
  }

  /** Security review L5: a restart clears the data plane's leak mark (never written by `putRuntime`). */
  async clearLeakReport(tenantId: string, sandboxKey: string) {
    await this.db.withTenant(tenantId, (tx) => tx.query('update data_plugin_runtime set leak_reported_at = null where sandbox_key = $1', [sandboxKey]));
  }

  async installArchive(tenantId: string, installId: string): Promise<Buffer | undefined> {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ seq: number; data: Buffer }>('select seq, data from data_install_archive($1)', [installId]))).rows;
    return rows.length === 0 ? undefined : Buffer.concat(rows.map((r) => r.data));
  }

  async liveMounts(tenantId: string, installId: string, archiveSha256: string): Promise<number> {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ n: string }>(
      `select count(*) as n from session_data_mounts m join sessions s on s.tenant_id = m.tenant_id and s.id = m.session_id
        where m.install_id = $1 and m.archive_sha256 = $2 and s.status in ('starting', 'active')`, [installId, bin(archiveSha256)]))).rows[0]!;
    return Number(r.n);
  }

  async sandboxesWithArchive(sha256: string) {
    const rows = (await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; sandbox_key: string; runner_id: string; install_id: string }>('select * from data_sandboxes_with_archive($1)', [bin(sha256)]))).rows;
    return rows.map((r) => ({ tenantId: r.tenant_id, sandboxKey: r.sandbox_key, runnerId: r.runner_id, installId: r.install_id }));
  }

  async unmatchedCalls(tenantId: string, since: Date) {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<{ call_id: string; at: Date }>('select * from data_calls_unmatched($1, $2)', [tenantId, since]))).rows.map((r) => ({ callId: r.call_id, at: r.at }));
  }

  async evidence(tenantId: string, sessionId: string, memberId: string, from: Date, to: Date) {
    const rows = (await this.db.withTenant(tenantId, (tx) => tx.query<{ at: Date; call_id: string | null; install_id: string | null; entry_id: string | null; archive_sha256: string | null; server: string | null; tool: string | null; decision: string | null; reason: string | null; level: string | null; redacted: number; handles: number; undeclared: number; result_bytes: number; duration_ms: number; kernel_version: string | null }>(
      'select * from data_called_for_session($1, $2, $3, $4)', [sessionId, memberId, from, to]))).rows;
    return rows.map((r) => ({ at: r.at, callId: r.call_id, installId: r.install_id, entryId: r.entry_id, archiveSha256: r.archive_sha256, server: r.server, tool: r.tool, decision: r.decision, reason: r.reason, level: r.level, redacted: r.redacted, handles: r.handles, undeclared: r.undeclared, resultBytes: r.result_bytes, durationMs: r.duration_ms, kernelVersion: r.kernel_version }));
  }

  async callCounts(tenantId: string, installId: string, since: Date) {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ calls: string; denials: string }>(
      `select count(*) filter (where payload::jsonb->>'decision' <> 'deny') as calls, count(*) filter (where payload::jsonb->>'decision' = 'deny') as denials
         from audit_events where type = 'data.called' and created_at >= $1 and payload::jsonb->'after'->>'installId' = $2`, [since, installId]))).rows[0]!;
    return { calls: Number(r.calls), denials: Number(r.denials) };
  }

  async activeTenants(): Promise<string[]> {
    return (await this.db.withPlatform((tx) => tx.query<{ id: string }>("select id from tenants where status = 'active' order by created_at"))).rows.map((r) => r.id);
  }
}
