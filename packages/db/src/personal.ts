// Personal instances, database side (spec 039, migration 0023): the stamp host registry of the upstreams.
import { randomUUID } from 'node:crypto';
import { DomainError, PersonalHostError, personalCapacity, personalLimit, resultTooLarge, type PersonalIdleState, type PersonalSettings, type PersonalStore, type ReserveRequest, type ReserveResult } from '@guling/core';
import type { PreparationRecord, PreparationStore } from '@guling/core';

type CompositionPolicy = PreparationRecord['capabilityPolicy'];
import type { Database } from './pool.ts';

/** Spec 045 (security review L1): instance lists are capped; over the cap the read is refused (503 `result-too-large`). */
export const PERSONAL_LIST_CAP = 200;

export interface StampHostRow {
  tenantId: string;
  hostClass: string;
  publicKeyPem: string;
  keyId: string;
}

/** `auth_stamp_host` (granted to the gateway and data-plane roles): the current pin of a personal host. */
export class PgHostRegistry {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async lookup(host: string): Promise<StampHostRow | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; host_class: string; stamp_public_key: string; stamp_key_id: string }>('select tenant_id, host_class, stamp_public_key, stamp_key_id from auth_stamp_host($1)', [host]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, hostClass: r.host_class, publicKeyPem: r.stamp_public_key, keyId: r.stamp_key_id };
  }
}

/** `auth_pkg_instance` (spec 040 design 5.1): the authorised view of a `preparing` record; only guling_pkgsrc may call it. */
export class PgPkgViewAuth {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async view(instanceId: string, hostId: string, generation: number): Promise<{ tenantId: string; view: string[]; startedAt: Date } | undefined> {
    if (!HOST_ID.test(instanceId) || !HOST_ID.test(hostId) || !Number.isSafeInteger(generation) || generation < 1) return undefined;
    const { rows } = await this.db.platformQuery<{ tenant_id: string; view: string[]; started_at: Date }>('select tenant_id, view, started_at from auth_pkg_instance($1, $2, $3)', [instanceId, hostId, generation]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, view: r.view, startedAt: new Date(r.started_at) };
  }
}

/**
 * Spec 041 AC17: the package source's database archive store, only through `pkgsrc_archive_index` / `pkgsrc_archive_chunk`
 * (guling_pkgsrc). The database derives the tenant and the authorised view from the preparation record; the caller's
 * context only selects the record, and the returned tenant must equal the context's (else the caller refuses).
 */
export class PgPkgArchiveSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async index(instanceId: string, hostId: string, generation: number, sha256: string): Promise<{ tenantId: string; visible: boolean; packages: unknown; archiveBytes: number | null } | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; visible: boolean; packages: unknown; archive_bytes: number | null }>('select tenant_id, visible, packages, archive_bytes from pkgsrc_archive_index($1, $2, $3, $4)', [instanceId, hostId, generation, sha256]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, visible: r.visible, packages: r.packages, archiveBytes: r.archive_bytes };
  }
  async chunk(instanceId: string, hostId: string, generation: number, sha256: string, seq: number): Promise<{ tenantId: string; data: Buffer } | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; data: Buffer }>('select tenant_id, data from pkgsrc_archive_chunk($1, $2, $3, $4, $5)', [instanceId, hostId, generation, sha256, seq]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, data: r.data };
  }
  /** Spec 043 AC5: the authorisation of an author view (`auth_pkg_author`): tenant and member from the instance row. */
  async author(instanceId: string, hostId: string): Promise<{ tenantId: string; memberId: string } | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; member_id: string }>('select tenant_id, member_id from auth_pkg_author($1, $2)', [instanceId, hostId]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, memberId: r.member_id };
  }
  /** Every package of `name` in the author view, with its archive hash (`pkgsrc_author_versions`). */
  async authorVersions(instanceId: string, hostId: string, name: string): Promise<{ tenantId: string; sha256: string; package: Record<string, unknown> }[]> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; sha256: string; package: Record<string, unknown> }>('select tenant_id, sha256, package from pkgsrc_author_versions($1, $2, $3)', [instanceId, hostId, name]);
    return rows.map((r) => ({ tenantId: r.tenant_id, sha256: r.sha256, package: r.package }));
  }
  async authorChunk(instanceId: string, hostId: string, sha256: string, seq: number): Promise<{ tenantId: string; data: Buffer } | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; data: Buffer }>('select tenant_id, data from pkgsrc_author_chunk($1, $2, $3, $4)', [instanceId, hostId, sha256, seq]);
    const r = rows[0];
    return r && { tenantId: r.tenant_id, data: r.data };
  }
}

// ── PersonalStore (spec 039 design 2, 3.6) ──────────────────────────────────────────────────────────────────────────

const LIVE = `('starting', 'ready', 'draining')`;
const HOST_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;

export class PgPersonalStore implements PersonalStore {
  private readonly db: Database;
  /** Spec 043 AC2: authoring quotas (AUTHORING_MEMBER_MAX; the tenant default when no per-tenant value exists). */
  private readonly authoring: { memberMax: number; tenantMax: number };
  constructor(db: Database, o: { authoringMemberMax?: number; authoringTenantMax?: number } = {}) {
    this.db = db;
    this.authoring = { memberMax: o.authoringMemberMax ?? 1, tenantMax: o.authoringTenantMax ?? 2 };
  }

  /**
   * Design 2 steps 1–6 in one tenant transaction: tenant row lock, reuse of a stopped instance with retained data on a
   * host pinned to the tenant, quota counts under the lock, then per candidate host an advisory lock and a recount.
   */
  async reserve(r: ReserveRequest): Promise<ReserveResult> {
    if (r.instanceClass === 'authoring') return this.reserveAuthoring(r);
    const k = r.key;
    try {
      return await this.db.withTenant(k.tenantId, async (tx) => {
        const t = (await tx.query<{ personal_instance_max: number | null; personal_instance_member_max: number; personal_idle_minutes: number; personal_disk_quota_mib: number | null }>(
          'select personal_instance_max, personal_instance_member_max, personal_idle_minutes, personal_disk_quota_mib from tenants where id = $1 for no key update', [k.tenantId])).rows[0];
        if (t === undefined) throw new DomainError('not-found', '租户不存在');
        const settings: PersonalSettings = { tenantMax: t.personal_instance_max ?? r.tenantMaxDefault, memberMax: t.personal_instance_member_max, idleMinutes: t.personal_idle_minutes, diskQuotaMiB: t.personal_disk_quota_mib ?? r.diskQuotaDefaultMiB };
        const columns = [r.routeKey, r.kernelVersion, r.dialect, r.compositionHash, r.domainOnly, r.executableContent, settings.diskQuotaMiB];
        // Security review M1: the reuse of retained data is decided under the host's advisory lock (taken before any row
        // lock, in the same order as personal_host_drop), and only while the host is still pinned to this tenant.
        const candidate = (await tx.query<{ host_id: string }>(
          `select i.host_id from kernel_instances i
            where i.instance_class = 'personal' and i.member_id = $1 and i.space_id = $2 and i.purpose = $3 and i.status = 'stopped' and i.data_retained
              and i.kernel_version = $4 and i.host_id = any($5::text[])
            order by i.updated_at desc limit 1`, [k.memberId, k.spaceId, k.purpose, r.kernelVersion, [...r.versionHosts]])).rows[0];
        if (candidate !== undefined) await tx.query("select pg_advisory_xact_lock(hashtext('personal-host:' || $1))", [candidate.host_id]);
        const retained = candidate === undefined ? undefined : (await tx.query<{ id: string; host_id: string }>(
          `select i.id, i.host_id from kernel_instances i
            where i.instance_class = 'personal' and i.member_id = $1 and i.space_id = $2 and i.purpose = $3 and i.status = 'stopped' and i.data_retained
              and i.host_id = $5 and i.kernel_version = $6 and exists (select 1 from runtime_host_pins p where p.host_id = i.host_id and p.tenant_id = $4)
            order by i.updated_at desc limit 1 for update`, [k.memberId, k.spaceId, k.purpose, k.tenantId, candidate.host_id, r.kernelVersion])).rows[0];
        const counts = (await tx.query<{ member_running: number; tenant_running: number }>('select member_running, tenant_running from personal_instance_counts($1, $2)', [k.tenantId, k.memberId])).rows[0]!;
        if (counts.member_running >= settings.memberMax || counts.tenant_running >= settings.tenantMax) throw personalLimit();
        if (retained !== undefined) {
          await tx.query(
            `update kernel_instances set status = 'starting', route_key = $2, kernel_version = $3, dialect = $4, composition_hash = $5, domain_only = $6, executable_content = $7,
               data_quota_mib = $8, pending_composition = false, active_sessions = 0, started_at = now(), updated_at = now() where id = $1`, [retained.id, ...columns]);
          return { kind: 'reserved', instanceId: retained.id, hostId: retained.host_id, reused: true, quotaMiB: settings.diskQuotaMiB, settings };
        }
        const overview = new Map((await tx.query<{ host_id: string; pinned_tenant: string | null; running: number }>('select host_id, pinned_tenant, running from personal_capacity_overview()')).rows.map((o) => [o.host_id, o]));
        for (const h of r.hosts) {
          if (r.exclude.has(h.hostId) || !HOST_ID.test(h.hostId)) continue;
          await tx.query("select pg_advisory_xact_lock(hashtext('personal-host:' || $1))", [h.hostId]);
          const o = overview.get(h.hostId);
          if (o?.pinned_tenant !== k.tenantId) return { kind: 'needs-pin', hostId: h.hostId, recycle: o?.pinned_tenant !== undefined && o.pinned_tenant !== null };
          const running = (await tx.query<{ n: number }>(`select count(*)::integer n from kernel_instances where host_id = $1 and instance_class = 'personal' and status in ${LIVE}`, [h.hostId])).rows[0]!.n;
          if (running >= h.capacity) continue;
          const id = `pi-${randomUUID()}`;
          await tx.query(
            `insert into kernel_instances (id, tenant_id, host, status, instance_class, host_id, member_id, space_id, purpose, route_key, kernel_version, dialect, composition_hash, domain_only, executable_content, data_quota_mib)
             values ($1, $2, $3, 'starting', 'personal', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [id, k.tenantId, h.hostId, k.memberId, k.spaceId, k.purpose, ...columns],
          );
          return { kind: 'reserved', instanceId: id, hostId: h.hostId, reused: false, quotaMiB: settings.diskQuotaMiB, settings };
        }
        throw personalCapacity();
      });
    } catch (error) {
      // A concurrent start of the same key (partial unique index): a lost race, re-selected by the pool.
      if ((error as { code?: string }).code === '23505') throw new PersonalHostError('conflict', 'personal key taken');
      throw error;
    }
  }

  /**
   * Spec 043 AC2: the authoring instance of (tenant, member, space) — one per key, reused with its retained data on its own
   * host only (never migrated), under the authoring quotas (`authoring_instance_counts`; 429 `authoring-quota`), placed
   * only on the given (non-production) hosts. Same locks and order as `reserve`.
   */
  private async reserveAuthoring(r: ReserveRequest): Promise<ReserveResult> {
    const k = r.key;
    try {
      return await this.db.withTenant(k.tenantId, async (tx) => {
        const t = (await tx.query<{ personal_idle_minutes: number; personal_disk_quota_mib: number | null }>('select personal_idle_minutes, personal_disk_quota_mib from tenants where id = $1 for no key update', [k.tenantId])).rows[0];
        if (t === undefined) throw new DomainError('not-found', '租户不存在');
        const settings: PersonalSettings = { tenantMax: this.authoring.tenantMax, memberMax: this.authoring.memberMax, idleMinutes: t.personal_idle_minutes, diskQuotaMiB: t.personal_disk_quota_mib ?? r.diskQuotaDefaultMiB };
        const columns = [r.routeKey, r.kernelVersion, r.dialect, r.compositionHash, r.domainOnly, r.executableContent, settings.diskQuotaMiB];
        const candidate = (await tx.query<{ host_id: string }>(
          `select i.host_id from kernel_instances i where i.instance_class = 'authoring' and i.member_id = $1 and i.space_id = $2 and i.status = 'stopped' and i.data_retained
              and i.kernel_version = $3 and i.host_id = any($4::text[]) order by i.updated_at desc limit 1`, [k.memberId, k.spaceId, r.kernelVersion, [...r.versionHosts]])).rows[0];
        if (candidate !== undefined) await tx.query("select pg_advisory_xact_lock(hashtext('personal-host:' || $1))", [candidate.host_id]);
        const retained = candidate === undefined ? undefined : (await tx.query<{ id: string; host_id: string }>(
          `select i.id, i.host_id from kernel_instances i where i.instance_class = 'authoring' and i.member_id = $1 and i.space_id = $2 and i.status = 'stopped' and i.data_retained
              and i.host_id = $4 and i.kernel_version = $5 and exists (select 1 from runtime_host_pins p where p.host_id = i.host_id and p.tenant_id = $3)
            order by i.updated_at desc limit 1 for update`, [k.memberId, k.spaceId, k.tenantId, candidate.host_id, r.kernelVersion])).rows[0];
        const counts = (await tx.query<{ member_running: number; tenant_running: number }>('select member_running, tenant_running from authoring_instance_counts($1)', [k.memberId])).rows[0]!;
        if (counts.member_running >= settings.memberMax || counts.tenant_running >= settings.tenantMax) throw new DomainError('rate-limited', '创作实例名额已用完，请关闭其他创作会话后再试', { publicCode: 'authoring-quota' });
        if (retained !== undefined) {
          await tx.query(
            `update kernel_instances set status = 'starting', route_key = $2, kernel_version = $3, dialect = $4, composition_hash = $5, domain_only = $6, executable_content = $7,
               data_quota_mib = $8, pending_composition = false, active_sessions = 0, started_at = now(), updated_at = now() where id = $1`, [retained.id, ...columns]);
          return { kind: 'reserved', instanceId: retained.id, hostId: retained.host_id, reused: true, quotaMiB: settings.diskQuotaMiB, settings };
        }
        const overview = new Map((await tx.query<{ host_id: string; pinned_tenant: string | null }>('select host_id, pinned_tenant from personal_capacity_overview()')).rows.map((o) => [o.host_id, o]));
        for (const h of r.hosts) {
          if (r.exclude.has(h.hostId) || !HOST_ID.test(h.hostId)) continue;
          await tx.query("select pg_advisory_xact_lock(hashtext('personal-host:' || $1))", [h.hostId]);
          const o = overview.get(h.hostId);
          if (o?.pinned_tenant !== k.tenantId) return { kind: 'needs-pin', hostId: h.hostId, recycle: o?.pinned_tenant !== undefined && o.pinned_tenant !== null };
          const running = (await tx.query<{ n: number }>(`select count(*)::integer n from kernel_instances where host_id = $1 and instance_class in ('personal', 'authoring') and status in ${LIVE}`, [h.hostId])).rows[0]!.n;
          if (running >= h.capacity) continue;
          const id = `pa-${randomUUID()}`;
          await tx.query(
            `insert into kernel_instances (id, tenant_id, host, status, instance_class, host_id, member_id, space_id, purpose, route_key, kernel_version, dialect, composition_hash, domain_only, executable_content, data_quota_mib, capability_policy)
             values ($1, $2, $3, 'starting', 'authoring', $3, $4, $5, null, $6, $7, $8, $9, $10, $11, $12, 'authoring')`,
            [id, k.tenantId, h.hostId, k.memberId, k.spaceId, ...columns],
          );
          return { kind: 'reserved', instanceId: id, hostId: h.hostId, reused: false, quotaMiB: settings.diskQuotaMiB, settings };
        }
        throw personalCapacity();
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new PersonalHostError('conflict', 'authoring key taken');
      throw error;
    }
  }

  async overview(): Promise<{ hostId: string; pinnedTenant: string | null; supervisorInstance: string | null; running: number; retained: number }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ host_id: string; pinned_tenant: string | null; supervisor_instance: string | null; running: number; retained: number }>('select * from personal_capacity_overview()'));
    return rows.map((o) => ({ hostId: o.host_id, pinnedTenant: o.pinned_tenant, supervisorInstance: o.supervisor_instance, running: o.running, retained: o.retained }));
  }

  async registerPin(hostId: string, tenantId: string, publicKeyPem: string, keyId: string, supervisorInstance: string, hostClass: 'personal' | 'personal-nonprod' = 'personal'): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('select runtime_host_pin($1, $2, $3, $4, $5, $6)', [hostId, tenantId, hostClass, publicKeyPem, keyId, supervisorInstance]));
  }

  async release(hostId: string, expectedTenant: string | null, expectedSupervisor: string | null): Promise<number> {
    return (await this.db.withPlatform((tx) => tx.query<{ n: number }>('select personal_host_release($1, $2, $3) n', [hostId, expectedTenant, expectedSupervisor]))).rows[0]!.n;
  }

  async unpin(hostId: string, expectedTenant: string | null, expectedSupervisor: string | null): Promise<number> {
    return (await this.db.withPlatform((tx) => tx.query<{ n: number }>('select runtime_host_unpin($1, $2, $3) n', [hostId, expectedTenant, expectedSupervisor]))).rows[0]!.n;
  }

  async markStopped(tenantId: string, instanceId: string, dataRetained: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped', data_retained = $2, active_sessions = 0, updated_at = now() where id = $1 and instance_class in ('personal', 'authoring')", [instanceId, dataRetained]));
  }

  async setPendingComposition(tenantId: string, instanceId: string, pending: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set pending_composition = $2, updated_at = now() where id = $1', [instanceId, pending]));
  }

  async setComposition(tenantId: string, instanceId: string, hash: Buffer, domainOnly: boolean, executableContent: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set composition_hash = $2, domain_only = $3, executable_content = $4, pending_composition = false, updated_at = now() where id = $1', [instanceId, hash, domainOnly, executableContent]));
  }

  async idleState(tenantId: string, instanceId: string): Promise<PersonalIdleState | undefined> {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ idle: number; last: Date | null; started: Date; turn: boolean }>(
      `select t.personal_idle_minutes idle, i.last_turn_ended_at last, i.started_at started,
              exists (select 1 from sessions s where s.tenant_id = i.tenant_id and s.instance_id = i.id and s.turn_id is not null
                and s.turn_started_at > now() - interval '30 minutes') turn
         from kernel_instances i join tenants t on t.id = i.tenant_id where i.id = $1 and i.instance_class in ('personal', 'authoring') for update of i`, [instanceId]))).rows[0];
    return r && { idleMinutes: r.idle, lastTurnEndedAt: r.last, startedAt: r.started, anyTurnActive: r.turn };
  }

  async retainedOnHost(tenantId: string, hostId: string): Promise<{ id: string; updatedAt: Date }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; updated_at: Date }>("select id, updated_at from kernel_instances where host_id = $1 and instance_class in ('personal', 'authoring') and status = 'stopped' and data_retained order by updated_at", [hostId]));
    return rows.map((x) => ({ id: x.id, updatedAt: x.updated_at }));
  }

  /** LRU eviction: the data is gone, the instance's sessions are interrupted; audited in the same transaction. */
  async evicted(tenantId: string, instanceId: string): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<{ host_id: string; purpose: string }>("update kernel_instances set data_retained = false, updated_at = now() where id = $1 and instance_class in ('personal', 'authoring') returning host_id, purpose", [instanceId])).rows[0];
      await tx.query("update sessions set status = 'interrupted', turn_id = null, turn_started_at = null, updated_at = now() where instance_id = $1 and status in ('starting', 'active')", [instanceId]);
      await tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'instance.data-evicted', 'system', $2, $3)", [tenantId, instanceId, JSON.stringify({ instanceId, class: 'personal', hostId: r?.host_id ?? null, purpose: r?.purpose ?? null, by: 'system' })]);
    });
  }

  async liveAcrossTenants(): Promise<{ tenantId: string; id: string; hostId: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string; host: string }>('select tenant_id, id, host from ops_live_instances()'));
    // Personal rows carry the host id (never a URL) in `host`.
    return rows.filter((x) => HOST_ID.test(x.host)).map((x) => ({ tenantId: x.tenant_id, id: x.id, hostId: x.host }));
  }

  // ── Server-side views and settings (not part of the pool port) ──

  async settings(tenantId: string): Promise<{ tenantMax: number | null; memberMax: number; idleMinutes: number; diskQuotaMiB: number | null; platformReviewTrialMembers: string[] }> {
    const t = (await this.db.withTenant(tenantId, (tx) => tx.query<{ a: number | null; b: number; c: number; d: number | null; m: string[] }>('select personal_instance_max a, personal_instance_member_max b, personal_idle_minutes c, personal_disk_quota_mib d, platform_review_trial_members m from tenants where id = $1', [tenantId]))).rows[0]!;
    return { tenantMax: t.a, memberMax: t.b, idleMinutes: t.c, diskQuotaMiB: t.d, platformReviewTrialMembers: t.m ?? [] };
  }

  /**
   * Spec 049 AC1: adds a member to the tenant's platform review trial list (`tenant_platform_review_trial_grant`, definer:
   * only an active tenant admin, only an active platform admin of this tenant; the audit row in the same transaction —
   * grant). Returns whether the member was added.
   */
  async grantPlatformReviewTrial(tenantId: string, actor: string, memberId: string): Promise<boolean> {
    try {
      return (await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select tenant_platform_review_trial_grant($1, $2) as ok', [memberId, actor]))).rows[0]!.ok;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '22023') throw new DomainError('invalid', '只能加入本单位在职的平台管理员', { publicCode: 'personal-settings-invalid' });
      if (code === '42501') throw new DomainError('forbidden', '只有租户管理员可以修改平台审核试用名单');
      // Anything else (the audit row could not be written): the grant did not happen.
      throw new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable', cause: error });
    }
  }

  /**
   * Spec 049 security review M1: clears the instance's sticky workspace review taint — only after its workspace was reset or
   * its data deleted (`workspace_review_taint_clear`, definer; the application role cannot clear it directly).
   */
  async clearWorkspaceReviewTaint(tenantId: string, instanceId: string, reason: 'workspace-reset' | 'instance-dropped'): Promise<boolean> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select workspace_review_taint_clear($1, $2) as ok', [instanceId, reason]))).rows[0]!.ok;
  }

  /** Spec 049 AC1 (protective, security L2): removes a member from the list; no audit here (the caller audits after the commit). */
  async revokePlatformReviewTrial(tenantId: string, actor: string, memberId: string): Promise<boolean> {
    try {
      return (await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select tenant_platform_review_trial_revoke($1, $2) as ok', [memberId, actor]))).rows[0]!.ok;
    } catch (error) {
      if ((error as { code?: string }).code === '42501') throw new DomainError('forbidden', '只有租户管理员可以修改平台审核试用名单');
      throw error;
    }
  }

  /** `set_tenant_personal_settings` (definer): checks the range and the administrator, audits old and new values. */
  async setSettings(tenantId: string, actor: string, s: { tenantMax: number | null; memberMax: number; idleMinutes: number; diskQuotaMiB: number | null }): Promise<void> {
    try {
      await this.db.withTenant(tenantId, (tx) => tx.query('select set_tenant_personal_settings($1, $2, $3, $4, $5)', [s.tenantMax, s.memberMax, s.idleMinutes, s.diskQuotaMiB, actor]));
    } catch (error) {
      if ((error as { code?: string }).code === '22023') throw new DomainError('invalid', '个人实例设置超出范围', { publicCode: 'personal-settings-invalid' });
      if ((error as { code?: string }).code === '42501') throw new DomainError('forbidden', '只有租户管理员可以修改个人实例设置');
      throw error;
    }
  }

  /** Personal instances of a tenant that run or keep data (admin and member views); over the cap 503, never truncated. */
  async list(tenantId: string, memberId?: string): Promise<PersonalInstanceRow[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; member_id: string; space_id: string; purpose: string; composition_hash: Buffer; pending_composition: boolean; domain_only: boolean; host_id: string; data_retained: boolean; status: string; active_sessions: number; started_at: Date; kernel_version: string; capability_policy: string; profile_generation: number | null; instance_class: string }>(
      `select id, member_id, space_id, purpose, composition_hash, pending_composition, domain_only, host_id, data_retained, status, active_sessions, started_at, kernel_version, capability_policy, profile_generation, instance_class
         from kernel_instances where instance_class in ('personal', 'authoring') and (status in ${LIVE} or data_retained) and ($1::uuid is null or member_id = $1) order by started_at desc limit ${PERSONAL_LIST_CAP + 1}`, [memberId ?? null]));
    if (rows.length > PERSONAL_LIST_CAP) throw resultTooLarge();
    return rows.map((x) => ({ id: x.id, memberId: x.member_id, spaceId: x.space_id, purpose: x.purpose, compositionHash: x.composition_hash.toString('hex').slice(0, 12), pendingComposition: x.pending_composition, domainOnly: x.domain_only, hostId: x.host_id, dataRetained: x.data_retained, status: x.status, activeSessions: x.active_sessions, startedAt: x.started_at, kernelVersion: x.kernel_version, capabilityPolicy: x.capability_policy, profileGeneration: x.profile_generation, instanceClass: x.instance_class === 'authoring' ? 'authoring' : 'personal' }));
  }

  /** Spec 045 (security review L1): the tenant's running personal and authoring instances, counted (never from a capped list). */
  async runningCount(tenantId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from kernel_instances where instance_class in ('personal', 'authoring') and status in ('starting', 'ready', 'draining')"));
    return rows[0]!.n;
  }

  /** Retention (REQ-SES-009): a tenant's stopped personal instances without any session row left. */
  async withoutSessions(tenantId: string, limit = 50): Promise<{ id: string; hostId: string; instanceClass?: 'authoring'; memberId?: string }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; host_id: string; instance_class: string; member_id: string }>(
      `select i.id, i.host_id, i.instance_class, i.member_id from kernel_instances i where i.instance_class in ('personal', 'authoring') and i.status in ('stopped', 'failed') and i.data_retained
          and not exists (select 1 from sessions s where s.tenant_id = i.tenant_id and s.instance_id = i.id) limit $1`, [limit]));
    return rows.map((x) => ({ id: x.id, hostId: x.host_id, ...(x.instance_class === 'authoring' ? { instanceClass: 'authoring' as const, memberId: x.member_id } : {}) }));
  }

  /**
   * Spec 043 design 2.4 (security review L8): a tenant's authoring instances (live, or stopped with data retained) whose
   * member is no longer an active member of the instance's active space in an active tenant. `reason` tells a tenant that
   * is no longer active (`tenant-offboarded`) from a member who left (`member-removed`).
   */
  async orphanedAuthoring(tenantId: string): Promise<{ id: string; memberId: string; spaceId: string; reason: 'member-removed' | 'tenant-offboarded' }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; member_id: string; space_id: string; tenant_active: boolean }>(
      `select i.id, i.member_id, i.space_id, coalesce((select t.status = 'active' from tenants t where t.id = i.tenant_id), false) tenant_active
         from kernel_instances i
        where i.instance_class = 'authoring' and (i.status in ${LIVE} or i.data_retained)
          and not exists (select 1 from space_members sm join members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id
                            join spaces sp on sp.tenant_id = sm.tenant_id and sp.id = sm.space_id
                            join tenants t on t.id = sm.tenant_id
                           where sm.space_id = i.space_id and sm.member_id = i.member_id and m.status = 'active' and sp.status = 'active' and t.status = 'active')
        limit 500`, []));
    return rows.map((r) => ({ id: r.id, memberId: r.member_id, spaceId: r.space_id, reason: r.tenant_active ? 'member-removed' : 'tenant-offboarded' }));
  }

  /** Spec 043: a tenant's authoring instances (live or retaining data), optionally of one member and / or space. */
  async authoringInstances(tenantId: string, o: { memberId?: string; spaceId?: string } = {}): Promise<{ id: string; memberId: string; spaceId: string; hostId: string; live: boolean }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; member_id: string; space_id: string; host_id: string; live: boolean }>(
      `select id, member_id, space_id, host_id, status in ${LIVE} live from kernel_instances
        where instance_class = 'authoring' and (status in ${LIVE} or data_retained) and ($1::uuid is null or member_id = $1) and ($2::uuid is null or space_id = $2) limit 500`, [o.memberId ?? null, o.spaceId ?? null]));
    return rows.map((r) => ({ id: r.id, memberId: r.member_id, spaceId: r.space_id, hostId: r.host_id, live: r.live }));
  }

  /**
   * After the host removed the data. Implementation deviation: the row stays (stopped, no data) — the application role
   * has no delete on kernel_instances, and a stopped row without data blocks nothing.
   */
  async remove(tenantId: string, instanceId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query("update kernel_instances set data_retained = false, updated_at = now() where id = $1 and instance_class in ('personal', 'authoring') and status in ('stopped', 'failed')", [instanceId]));
  }
}

export interface PersonalInstanceRow {
  id: string;
  memberId: string;
  spaceId: string;
  purpose: string;
  compositionHash: string;
  pendingComposition: boolean;
  domainOnly: boolean;
  hostId: string;
  dataRetained: boolean;
  status: string;
  activeSessions: number;
  startedAt: Date;
  kernelVersion: string;
  /** Spec 040 */
  capabilityPolicy?: string;
  /** Spec 043: `authoring` for an authoring instance (on a non-production personal host). */
  instanceClass?: 'personal' | 'authoring';
  profileGeneration?: number | null;
}

/** Turn markers (design 9): written at the start of a prompt, cleared at its end; cleared for every tenant at start. */
export class PgTurnMarkers {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Spec 024 AC23: the turn's source is written with the marker (`executor` for a turn opened by an executor's result). */
  async begin(tenantId: string, sessionId: string, origin: 'human' | 'executor' = 'human'): Promise<string> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ turn_id: string }>("update sessions set turn_id = gen_random_uuid(), turn_started_at = now(), turn_origin = $2 where id = $1 and status = 'active' returning turn_id", [sessionId, origin]));
    if (r.rowCount !== 1) throw new DomainError('unavailable', '会话暂不可用，请稍后再试');
    return r.rows[0]!.turn_id;
  }
  async end(tenantId: string, sessionId: string, instanceId: string): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      await tx.query('update sessions set turn_id = null, turn_started_at = null, turn_origin = null where id = $1', [sessionId]);
      await tx.query("update kernel_instances set last_turn_ended_at = now() where id = $1 and instance_class in ('personal', 'authoring')", [instanceId]);
    });
  }
  async clearAll(): Promise<number> {
    return (await this.db.withPlatform((tx) => tx.query<{ n: number }>('select clear_all_turn_markers() n'))).rows[0]!.n;
  }
  /** Spec 040 AC14: the turn stays alive only while the server refreshes it (gateway and tool bus require ≤ 120 s). */
  async seen(tenantId: string, sessionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update sessions set turn_seen_at = now() where id = $1 and turn_id is not null', [sessionId]));
  }
}

// ── Profile preparation records (spec 040 design 3.4, migration 0024) ────────────────────────────────────────────────

interface PrepRow {
  review_tainted?: boolean;
  id: string;
  tenant_id: string;
  instance_id: string;
  generation: number;
  attempt: number;
  kernel_version: string;
  capability_policy: CompositionPolicy;
  composition_hash: Buffer;
  plugins: PreparationRecord['plugins'];
  outcome: PreparationRecord['outcome'];
  failure_code: string | null;
  rebuilt: boolean;
  rebuild_reason: PreparationRecord['rebuildReason'];
  quarantine: PreparationRecord['quarantine'];
  member_disabled_rows: string[] | null;
  served?: { name: string; version: string }[] | null;
  started_at: Date;
  finished_at: Date | null;
  duration_ms: number | null;
}
const prepOf = (r: PrepRow): PreparationRecord => ({
  id: r.id, tenantId: r.tenant_id, instanceId: r.instance_id, generation: r.generation, attempt: r.attempt, kernelVersion: r.kernel_version, capabilityPolicy: r.capability_policy,
  compositionHash: r.composition_hash, plugins: r.plugins, outcome: r.outcome, failureCode: r.failure_code, rebuilt: r.rebuilt, rebuildReason: r.rebuild_reason, quarantine: r.quarantine,
  memberDisabledRows: r.member_disabled_rows ?? [],
  reviewTainted: r.review_tainted === true,
  // Spec 050: the generation's fetched packages (only well-formed entries; anything else counts as none).
  served: Array.isArray(r.served) ? r.served.filter((x) => x !== null && typeof x === 'object' && typeof x.name === 'string' && typeof x.version === 'string').map((x) => ({ name: x.name, version: x.version })) : [],
  startedAt: r.started_at, finishedAt: r.finished_at, durationMs: r.duration_ms,
});

export class PgPreparationStore implements PreparationStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(r: Parameters<PreparationStore['insert']>[0]): Promise<void> {
    await this.db.withTenant(r.tenantId, (tx) =>
      tx.query(
        `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, rebuilt, rebuild_reason, started_at, member_disabled_rows, review_tainted)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [r.id, r.tenantId, r.instanceId, r.generation, r.attempt, r.kernelVersion, r.capabilityPolicy, r.compositionHash, JSON.stringify(r.plugins), r.rebuilt, r.rebuildReason, r.startedAt, r.memberDisabledRows ?? [], r.reviewTainted === true],
      ),
    );
  }
  async finish(tenantId: string, id: string, p: Parameters<PreparationStore['finish']>[2]): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update profile_preparations set outcome = $2, failure_code = $3, served = $4, lock_diff = $5, row_list_sha256 = $6, row_diff = $7, quarantine = $8, finished_at = now(), duration_ms = $9
          where id = $1 and outcome = 'preparing'`,
        [id, p.outcome, p.failureCode ?? null, p.served === undefined ? null : JSON.stringify(p.served), p.lockDiff === undefined || p.lockDiff === null ? null : JSON.stringify(p.lockDiff), p.rowListSha256 ?? null, p.rowDiff === undefined || p.rowDiff === null ? null : JSON.stringify(p.rowDiff), p.quarantine === undefined || p.quarantine === null ? null : JSON.stringify(p.quarantine), p.durationMs],
      ),
    );
  }
  private async one(tenantId: string, sql: string, params: unknown[]): Promise<PreparationRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<PrepRow>(sql, params));
    return rows[0] && prepOf(rows[0]);
  }
  latestOk(tenantId: string, instanceId: string): Promise<PreparationRecord | undefined> {
    return this.one(tenantId, "select * from profile_preparations where instance_id = $1 and outcome = 'ok' order by started_at desc, generation desc, attempt desc limit 1", [instanceId]);
  }
  latest(tenantId: string, instanceId: string): Promise<PreparationRecord | undefined> {
    return this.one(tenantId, 'select * from profile_preparations where instance_id = $1 order by started_at desc, generation desc, attempt desc limit 1', [instanceId]);
  }
  async maxGeneration(tenantId: string, instanceId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ g: number | null }>('select max(generation)::int as g from profile_preparations where instance_id = $1', [instanceId]));
    return rows[0]?.g ?? 0;
  }
  async attemptsOf(tenantId: string, instanceId: string, generation: number): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number | null }>('select max(attempt)::int as n from profile_preparations where instance_id = $1 and generation = $2', [instanceId, generation]));
    return rows[0]?.n ?? 0;
  }
  async setInstanceProfile(tenantId: string, instanceId: string, generation: number, policy: CompositionPolicy, executableSinceRebuild: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set profile_generation = $2, capability_policy = $3, executable_since_rebuild = $4 where id = $1', [instanceId, generation, policy, executableSinceRebuild]));
  }
  async interruptSessions(tenantId: string, instanceId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string }>("update sessions set status = 'interrupted', turn_id = null, turn_started_at = null, updated_at = now() where instance_id = $1 and status in ('starting', 'active') returning id", [instanceId]),
    );
    return rows.map((r) => r.id);
  }
  async prune(tenantId: string, instanceId: string, keep: number): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query("delete from profile_preparations where instance_id = $1 and outcome <> 'preparing' and id not in (select id from profile_preparations where instance_id = $1 order by started_at desc limit $2)", [instanceId, keep]),
    );
  }
  /** The newest successful record's plugins of the key's personal instance (sticky executable, AC13). */
  async stickyForKey(tenantId: string, memberId: string, spaceId: string, purpose: string): Promise<{ sha256: string; executable: boolean }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ plugins: { sha256: string; executable: boolean }[] }>(
        `select p.plugins from profile_preparations p join kernel_instances i on i.tenant_id = p.tenant_id and i.id = p.instance_id
          where i.instance_class = 'personal' and i.member_id = $1 and i.space_id = $2 and i.purpose = $3 and p.outcome = 'ok'
          order by p.started_at desc limit 1`,
        [memberId, spaceId, purpose],
      ),
    );
    return rows[0]?.plugins ?? [];
  }
}
