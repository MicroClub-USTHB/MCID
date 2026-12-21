import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE } from '../../database/database.module';
import { DrizzleDB, DrizzleTx } from '../../database/database.constants';
import * as schema from '../../database/entities';
import {
  inboundWebhookDrafts,
  inboundWebhookFiles,
  inboundWebhookRoles,
  inboundWebhookSettings,
  inboundWebhookSubmissions,
  inboundWebhooks,
  projectServers,
  roleInheritanceRuleTargets,
  roleInheritanceRules,
  roles,
  serverMemberRoles,
  servers,
} from '../../database/entities';
import type {
  InboundWebhookDraft,
  InboundWebhookSettingsRow,
} from '../../database/entities';
import type { FormSchema } from '@mcid/form-schema';
import type { IdentityMapping } from './identity-mapping';

/** What a query runs on: the pool, or the transaction of a storage key lock. */
type Executor = Pick<DrizzleDB, 'select' | 'selectDistinct' | 'insert'>;

/** The draft is not open any more: submitted, expired, or past its expiry. */
export class DraftNotOpenError extends Error {}

/** A file a submission references was attached elsewhere, or swept, meanwhile. */
export class FileNotPendingError extends Error {}

export interface InboundWebhookRow {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  schema: FormSchema;
  acceptedOrigins: string[];
  requireSignature: boolean;
  rejectUnknownFields: boolean;
  allowRoleInheritance: boolean;
  identityMapping: IdentityMapping | null;
  isActive: boolean;
  submissionCount: number;
  lastSubmissionAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The public projection — never carries the signing secret. */
const PUBLIC_COLUMNS = {
  id: inboundWebhooks.id,
  projectId: inboundWebhooks.projectId,
  name: inboundWebhooks.name,
  slug: inboundWebhooks.slug,
  schema: inboundWebhooks.schema,
  acceptedOrigins: inboundWebhooks.acceptedOrigins,
  requireSignature: inboundWebhooks.requireSignature,
  rejectUnknownFields: inboundWebhooks.rejectUnknownFields,
  allowRoleInheritance: inboundWebhooks.allowRoleInheritance,
  identityMapping: inboundWebhooks.identityMapping,
  isActive: inboundWebhooks.isActive,
  submissionCount: inboundWebhooks.submissionCount,
  lastSubmissionAt: inboundWebhooks.lastSubmissionAt,
  createdAt: inboundWebhooks.createdAt,
  updatedAt: inboundWebhooks.updatedAt,
};

export interface CreateInboundWebhookData {
  projectId: string;
  name: string;
  slug: string;
  schema: FormSchema;
  acceptedOrigins: string[];
  signingSecretEnc: string;
  requireSignature: boolean;
  rejectUnknownFields: boolean;
  allowRoleInheritance: boolean;
  identityMapping: IdentityMapping | null;
  createdBy: string | null;
  allowedRoleIds: string[];
}

export interface ListSubmissionsFilters {
  limit: number;
  offset: number;
  dateFrom?: Date;
  dateTo?: Date;
}

/**
 * `received_at` is the start time of the inserting transaction, so a row can
 * commit after a later one was already served. The keyset read therefore only
 * returns rows older than this window, which any submit transaction outlasts.
 */
export const SUBMISSION_READ_LAG_SECONDS = 10;

export interface SubmissionCursor {
  /** `received_at` as Postgres prints it, so microseconds survive the round trip. */
  r: string;
  i: string;
}

@Injectable()
export class InboundWebhooksRepository {
  constructor(
    @Inject(DRIZZLE) private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  // ─── Webhooks ───────────────────────────────────────────────────────────

  /**
   * Creates the webhook and its role grants in one transaction. A webhook
   * that exists without its role gate — even for a moment — is an open webhook.
   */
  async create(
    data: CreateInboundWebhookData,
    tx?: DrizzleDB,
  ): Promise<InboundWebhookRow> {
    const execute = async (t: DrizzleDB) => {
      const [row] = await t
        .insert(inboundWebhooks)
        .values({
          projectId: data.projectId,
          name: data.name,
          slug: data.slug,
          schema: data.schema,
          acceptedOrigins: data.acceptedOrigins,
          signingSecretEnc: data.signingSecretEnc,
          requireSignature: data.requireSignature,
          rejectUnknownFields: data.rejectUnknownFields,
          allowRoleInheritance: data.allowRoleInheritance,
          identityMapping: data.identityMapping,
          createdBy: data.createdBy,
        })
        .returning(PUBLIC_COLUMNS);

      await t.insert(inboundWebhookRoles).values(
        data.allowedRoleIds.map((roleId) => ({
          webhookId: row.id,
          roleId,
          grantedBy: data.createdBy,
        })),
      );

      return row as InboundWebhookRow;
    };
    return tx ? execute(tx) : this.db.transaction(execute);
  }

  async findById(id: string): Promise<InboundWebhookRow | null> {
    const [row] = await this.db
      .select(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.id, id))
      .limit(1);
    return (row as InboundWebhookRow) ?? null;
  }

  /** Includes the encrypted secret — for ingest signature verification only. */
  async findByIdWithSecret(
    id: string,
  ): Promise<(InboundWebhookRow & { signingSecretEnc: string }) | null> {
    const [row] = await this.db
      .select({
        ...PUBLIC_COLUMNS,
        signingSecretEnc: inboundWebhooks.signingSecretEnc,
      })
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.id, id))
      .limit(1);
    return (row as InboundWebhookRow & { signingSecretEnc: string }) ?? null;
  }

  async listByProject(projectId: string): Promise<InboundWebhookRow[]> {
    const rows = await this.db
      .select(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.projectId, projectId))
      .orderBy(desc(inboundWebhooks.createdAt));
    return rows as InboundWebhookRow[];
  }

  /** One page of a project's webhooks, oldest first, with the full count. */
  async listByProjectPage(projectId: string, limit: number, offset: number) {
    const where = eq(inboundWebhooks.projectId, projectId);
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select(PUBLIC_COLUMNS)
        .from(inboundWebhooks)
        .where(where)
        // id breaks ties so pages never overlap
        .orderBy(asc(inboundWebhooks.createdAt), asc(inboundWebhooks.id))
        .limit(limit)
        .offset(offset),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(inboundWebhooks)
        .where(where),
    ]);
    return { rows: rows as InboundWebhookRow[], total };
  }

  async countByProject(projectId: string): Promise<number> {
    const [{ total }] = await this.db
      .select({ total: sql<number>`count(*)::int` })
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.projectId, projectId));
    return total;
  }

  async listAll(): Promise<InboundWebhookRow[]> {
    const rows = await this.db
      .select(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .orderBy(desc(inboundWebhooks.createdAt));
    return rows as InboundWebhookRow[];
  }

  /**
   * Lists only the webhooks readable by a member, filtered INSIDE the query.
   * Fetch-then-filter would leak the total count of webhooks the caller
   * cannot see.
   */
  async listReadableByMember(memberId: string): Promise<InboundWebhookRow[]> {
    const direct = await this.listReadableDirectly(memberId);

    // Webhooks that opted in to inheritance add the ones reached through it.
    const known = new Set(direct.map((webhook) => webhook.id));
    const inheritedIds = [
      ...new Set(
        (await this.findInheritedGrants(memberId))
          .map((grant) => grant.webhookId)
          .filter((id) => !known.has(id)),
      ),
    ];
    if (inheritedIds.length === 0) return direct;

    const inherited = (await this.db
      .select(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .where(inArray(inboundWebhooks.id, inheritedIds))) as InboundWebhookRow[];

    return [...direct, ...inherited].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  private async listReadableDirectly(
    memberId: string,
  ): Promise<InboundWebhookRow[]> {
    const rows = await this.db
      .selectDistinct(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .innerJoin(
        inboundWebhookRoles,
        eq(inboundWebhookRoles.webhookId, inboundWebhooks.id),
      )
      .innerJoin(
        serverMemberRoles,
        eq(serverMemberRoles.roleId, inboundWebhookRoles.roleId),
      )
      .where(eq(serverMemberRoles.memberId, memberId))
      .orderBy(desc(inboundWebhooks.createdAt));
    return rows as InboundWebhookRow[];
  }

  async update(
    id: string,
    data: Partial<{
      name: string;
      schema: FormSchema;
      acceptedOrigins: string[];
      requireSignature: boolean;
      rejectUnknownFields: boolean;
      allowRoleInheritance: boolean;
      identityMapping: IdentityMapping | null;
      isActive: boolean;
    }>,
  ): Promise<InboundWebhookRow | null> {
    const [row] = await this.db
      .update(inboundWebhooks)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(inboundWebhooks.id, id))
      .returning(PUBLIC_COLUMNS);
    return (row as InboundWebhookRow) ?? null;
  }

  async updateSecret(id: string, signingSecretEnc: string): Promise<void> {
    await this.db
      .update(inboundWebhooks)
      .set({ signingSecretEnc, updatedAt: new Date() })
      .where(eq(inboundWebhooks.id, id));
  }

  async delete(id: string): Promise<boolean> {
    const rows = await this.db
      .delete(inboundWebhooks)
      .where(eq(inboundWebhooks.id, id))
      .returning({ id: inboundWebhooks.id });
    return rows.length > 0;
  }

  async findBySlug(
    projectId: string,
    slug: string,
  ): Promise<InboundWebhookRow | null> {
    const [row] = await this.db
      .select(PUBLIC_COLUMNS)
      .from(inboundWebhooks)
      .where(
        and(
          eq(inboundWebhooks.projectId, projectId),
          eq(inboundWebhooks.slug, slug),
        ),
      )
      .limit(1);
    return (row as InboundWebhookRow) ?? null;
  }

  // ─── Role grants ────────────────────────────────────────────────────────

  async findAllowedRoleIds(webhookId: string): Promise<string[]> {
    const rows = await this.db
      .select({ roleId: inboundWebhookRoles.roleId })
      .from(inboundWebhookRoles)
      .where(eq(inboundWebhookRoles.webhookId, webhookId));
    return rows.map((r) => r.roleId);
  }

  async findAllowedRoles(webhookId: string) {
    return this.db
      .select({
        roleId: inboundWebhookRoles.roleId,
        roleName: roles.name,
        roleColor: roles.color,
        serverId: roles.serverId,
        grantedAt: inboundWebhookRoles.grantedAt,
        grantedBy: inboundWebhookRoles.grantedBy,
      })
      .from(inboundWebhookRoles)
      .innerJoin(roles, eq(inboundWebhookRoles.roleId, roles.id))
      .where(eq(inboundWebhookRoles.webhookId, webhookId));
  }

  async replaceAllowedRoles(
    webhookId: string,
    roleIds: string[],
    grantedBy: string | null,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .delete(inboundWebhookRoles)
        .where(eq(inboundWebhookRoles.webhookId, webhookId));
      await tx
        .insert(inboundWebhookRoles)
        .values(roleIds.map((roleId) => ({ webhookId, roleId, grantedBy })));
    });
  }

  // ─── Role lookups used by the read guard ────────────────────────────────

  /** Roles that actually exist, of those requested. */
  async findExistingRoles(roleIds: string[]) {
    if (roleIds.length === 0) return [];
    return this.db
      .select({
        id: roles.id,
        serverId: roles.serverId,
        serverName: servers.name,
        name: roles.name,
        managed: roles.managed,
      })
      .from(roles)
      .innerJoin(servers, eq(servers.id, roles.serverId))
      .where(inArray(roles.id, roleIds));
  }

  // ─── Settings ───────────────────────────────────────────────────────────

  /** The single settings row, or null while nothing has been saved. */
  async getSettings(): Promise<InboundWebhookSettingsRow | null> {
    const [row] = await this.db
      .select()
      .from(inboundWebhookSettings)
      .where(eq(inboundWebhookSettings.id, 1))
      .limit(1);
    return row ?? null;
  }

  async upsertSettings(
    defaultReaderRoleIds: string[],
    updatedBy: string | null,
  ): Promise<void> {
    await this.db
      .insert(inboundWebhookSettings)
      .values({ id: 1, defaultReaderRoleIds, updatedBy })
      .onConflictDoUpdate({
        target: inboundWebhookSettings.id,
        set: { defaultReaderRoleIds, updatedBy, updatedAt: new Date() },
      });
  }

  /** Server IDs a project has an access mapping for. */
  async findProjectServerIds(projectId: string): Promise<string[]> {
    const rows = await this.db
      .select({ serverId: projectServers.serverId })
      .from(projectServers)
      .where(eq(projectServers.projectId, projectId));
    return rows.map((r) => r.serverId);
  }

  /**
   * A member's plain role IDs. Nothing existing returns this — the joins in
   * permissions.repository.ts all answer a *permission* question instead.
   */
  async findMemberRoleIds(memberId: string): Promise<string[]> {
    const rows = await this.db
      .select({ roleId: serverMemberRoles.roleId })
      .from(serverMemberRoles)
      .where(eq(serverMemberRoles.memberId, memberId));
    return rows.map((r) => r.roleId);
  }

  /**
   * The granted role through which a member reads one webhook by inheritance,
   * or null. Only webhooks with `allowRoleInheritance` can match.
   */
  async findInheritedGrantRoleId(
    memberId: string,
    webhookId: string,
  ): Promise<string | null> {
    const [grant] = await this.findInheritedGrants(memberId, webhookId);
    return grant?.roleId ?? null;
  }

  /**
   * Granted roles a member reaches through role inheritance, for webhooks that
   * opted in. This is the same rule permissions use
   * (`PermissionsRepository.hasInheritedPermission`): a role the member holds
   * on the MAIN server that is the source of an enabled inheritance rule
   * covering the granted role's server counts as the role of the same name
   * there. A role granted on the main server itself is never inherited.
   */
  private async findInheritedGrants(
    memberId: string,
    webhookId?: string,
  ): Promise<{ webhookId: string; roleId: string }[]> {
    const [main] = await this.db
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.isMain, true))
      .limit(1);
    if (!main) return [];

    const held = alias(roles, 'held_role');
    const granted = alias(roles, 'granted_role');

    return this.db
      .selectDistinct({
        webhookId: inboundWebhooks.id,
        roleId: inboundWebhookRoles.roleId,
      })
      .from(inboundWebhooks)
      .innerJoin(
        inboundWebhookRoles,
        eq(inboundWebhookRoles.webhookId, inboundWebhooks.id),
      )
      .innerJoin(granted, eq(granted.id, inboundWebhookRoles.roleId))
      .innerJoin(
        held,
        sql`lower(trim(${held.name})) = lower(trim(${granted.name}))`,
      )
      .innerJoin(serverMemberRoles, eq(serverMemberRoles.roleId, held.id))
      .innerJoin(
        roleInheritanceRules,
        and(
          eq(roleInheritanceRules.sourceRoleId, held.id),
          eq(roleInheritanceRules.enabled, true),
        ),
      )
      .leftJoin(
        roleInheritanceRuleTargets,
        and(
          eq(roleInheritanceRuleTargets.ruleId, roleInheritanceRules.id),
          eq(roleInheritanceRuleTargets.targetServerId, granted.serverId),
        ),
      )
      .where(
        and(
          eq(inboundWebhooks.allowRoleInheritance, true),
          webhookId ? eq(inboundWebhooks.id, webhookId) : undefined,
          eq(serverMemberRoles.memberId, memberId),
          eq(held.serverId, main.id),
          ne(granted.serverId, main.id),
          or(
            eq(roleInheritanceRules.targetScope, 'all'),
            and(
              eq(roleInheritanceRules.targetScope, 'selected'),
              isNotNull(roleInheritanceRuleTargets.targetServerId),
            ),
          ),
        ),
      );
  }

  // ─── Submissions ────────────────────────────────────────────────────────

  async insertSubmission(data: {
    webhookId: string;
    projectId: string;
    draftId?: string | null;
    payload: Record<string, unknown>;
    ipAddress?: string | null;
    origin?: string | null;
    userAgent?: string | null;
    fileIds: string[];
    onInsert?: (tx: DrizzleTx) => Promise<void>;
  }) {
    return this.db.transaction(async (tx) => {
      // Claim the draft first. The conditional update is what makes a second
      // submit of the same draft fail, even when two requests race.
      if (data.draftId) {
        const now = new Date();
        const [claimed] = await tx
          .update(inboundWebhookDrafts)
          .set({ status: 'submitted', updatedAt: now })
          .where(
            and(
              eq(inboundWebhookDrafts.id, data.draftId),
              eq(inboundWebhookDrafts.status, 'open'),
              gt(inboundWebhookDrafts.expiresAt, now),
            ),
          )
          .returning({ id: inboundWebhookDrafts.id });
        if (!claimed) throw new DraftNotOpenError();
      }

      const [row] = await tx
        .insert(inboundWebhookSubmissions)
        .values({
          webhookId: data.webhookId,
          projectId: data.projectId,
          draftId: data.draftId ?? null,
          payload: data.payload,
          ipAddress: data.ipAddress ?? null,
          origin: data.origin ?? null,
          userAgent: data.userAgent ?? null,
        })
        .returning();

      if (data.fileIds.length > 0) {
        // Only a still-pending file can be claimed: the status check inside
        // the transaction is what stops two submissions sharing one file.
        const claimed = await tx
          .update(inboundWebhookFiles)
          .set({ status: 'committed', submissionId: row.id })
          .where(
            and(
              inArray(inboundWebhookFiles.id, data.fileIds),
              eq(inboundWebhookFiles.status, 'pending'),
            ),
          )
          .returning({ id: inboundWebhookFiles.id });
        if (claimed.length !== new Set(data.fileIds).size) {
          throw new FileNotPendingError();
        }
      }

      await tx
        .update(inboundWebhooks)
        .set({
          submissionCount: sql`${inboundWebhooks.submissionCount} + 1`,
          lastSubmissionAt: row.receivedAt,
        })
        .where(eq(inboundWebhooks.id, data.webhookId));

      // Run after inserting so a failure (e.g. a 409 from an identity-link
      // race) rolls back the submission, draft claim, file claims, and count.
      if (data.onInsert) {
        await data.onInsert(tx);
      }

      return row;
    });
  }

  async listSubmissions(webhookId: string, filters: ListSubmissionsFilters) {
    const conditions: SQL[] = [
      eq(inboundWebhookSubmissions.webhookId, webhookId),
    ];
    if (filters.dateFrom) {
      conditions.push(
        gte(inboundWebhookSubmissions.receivedAt, filters.dateFrom),
      );
    }
    if (filters.dateTo) {
      conditions.push(
        lte(inboundWebhookSubmissions.receivedAt, filters.dateTo),
      );
    }
    const where = and(...conditions);

    const [rows, [{ count }]] = await Promise.all([
      this.db
        .select()
        .from(inboundWebhookSubmissions)
        .where(where)
        .orderBy(desc(inboundWebhookSubmissions.receivedAt))
        .limit(filters.limit)
        .offset(filters.offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(inboundWebhookSubmissions)
        .where(where),
    ]);

    return { rows, total: count };
  }

  /**
   * Keyset page, oldest first, on (received_at, id). `limit + 1` rows come back
   * so the caller can tell whether another page exists.
   */
  async listSubmissionsAfter(
    webhookId: string,
    f: {
      limit: number;
      cursor?: SubmissionCursor;
      dateFrom?: Date;
      dateTo?: Date;
    },
  ) {
    const t = inboundWebhookSubmissions;
    const conditions: (SQL | undefined)[] = [
      eq(t.webhookId, webhookId),
      sql`${t.receivedAt} <= now() - make_interval(secs => ${SUBMISSION_READ_LAG_SECONDS})`,
      f.dateFrom ? gte(t.receivedAt, f.dateFrom) : undefined,
      f.dateTo ? lte(t.receivedAt, f.dateTo) : undefined,
      f.cursor
        ? sql`(${t.receivedAt}, ${t.id}) > (${f.cursor.r}::timestamptz, ${f.cursor.i}::uuid)`
        : undefined,
    ];
    return this.db
      .select({
        id: t.id,
        payload: t.payload,
        receivedAt: t.receivedAt,
        origin: t.origin,
        cursorAt: sql<string>`${t.receivedAt}::text`,
      })
      .from(t)
      .where(and(...conditions))
      .orderBy(asc(t.receivedAt), asc(t.id))
      .limit(f.limit + 1);
  }

  async findSubmission(webhookId: string, submissionId: string) {
    const [row] = await this.db
      .select()
      .from(inboundWebhookSubmissions)
      .where(
        and(
          eq(inboundWebhookSubmissions.id, submissionId),
          eq(inboundWebhookSubmissions.webhookId, webhookId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  // ─── Files ──────────────────────────────────────────────────────────────

  async findFilesByIds(ids: string[]) {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(inboundWebhookFiles)
      .where(inArray(inboundWebhookFiles.id, ids));
  }

  async insertFile(
    data: {
      webhookId: string;
      storageKey: string;
      sha256: string;
      sizeBytes: number;
      mime: string;
      originalName: string | null;
      expiresAt: Date;
    },
    executor: Executor = this.db,
  ) {
    const [row] = await executor
      .insert(inboundWebhookFiles)
      .values(data)
      .returning();
    return row;
  }

  /**
   * Runs `fn` while holding a lock on one storage key, across every API
   * process. Objects are content-addressed, so an upload deciding whether
   * to store a key and a cleanup deciding whether anyone still uses it
   * would otherwise race. `fn` must use the transaction it is given: the
   * lock holds a pooled connection, and a second one per caller could
   * exhaust the pool.
   */
  async withStorageKeyLock<T>(
    key: string,
    fn: (tx: Executor) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
      );
      return fn(tx);
    });
  }

  /** Uploads never attached to a submission before they expired. */
  async findExpiredPendingFiles(now: Date) {
    return this.db
      .select({
        id: inboundWebhookFiles.id,
        storageKey: inboundWebhookFiles.storageKey,
      })
      .from(inboundWebhookFiles)
      .where(
        and(
          eq(inboundWebhookFiles.status, 'pending'),
          lte(inboundWebhookFiles.expiresAt, now),
        ),
      );
  }

  /** Which of these storage keys a row outside `exceptIds` still points at. */
  async findReferencedStorageKeys(
    keys: string[],
    exceptIds: string[],
    executor: Executor = this.db,
  ): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await executor
      .selectDistinct({ storageKey: inboundWebhookFiles.storageKey })
      .from(inboundWebhookFiles)
      .where(
        and(
          inArray(inboundWebhookFiles.storageKey, keys),
          notInArray(inboundWebhookFiles.id, exceptIds),
        ),
      );
    return new Set(rows.map((r) => r.storageKey));
  }

  /** Deletes pending files by id; a file committed meanwhile is left alone. */
  async deletePendingFiles(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.db
      .delete(inboundWebhookFiles)
      .where(
        and(
          inArray(inboundWebhookFiles.id, ids),
          eq(inboundWebhookFiles.status, 'pending'),
        ),
      )
      .returning({ id: inboundWebhookFiles.id });
    return rows.length;
  }

  /**
   * A file saved in a draft step must outlive the draft, not just its own
   * upload window: a wizard uploads early and submits late.
   */
  async attachFilesToDraft(ids: string[], draftId: string, until: Date) {
    if (ids.length === 0) return;
    await this.db
      .update(inboundWebhookFiles)
      .set({
        draftId,
        expiresAt: sql`GREATEST(${inboundWebhookFiles.expiresAt}, ${until.toISOString()}::timestamptz)`,
      })
      .where(
        and(
          inArray(inboundWebhookFiles.id, ids),
          eq(inboundWebhookFiles.status, 'pending'),
        ),
      );
  }

  // ─── Retention ──────────────────────────────────────────────────────────

  /**
   * Drafts nobody can use any more. A submitted draft is kept: it is removed
   * with its submission, not on its own clock.
   */
  async deleteExpiredDrafts(now: Date): Promise<number> {
    const rows = await this.db
      .delete(inboundWebhookDrafts)
      .where(
        and(
          ne(inboundWebhookDrafts.status, 'submitted'),
          lte(inboundWebhookDrafts.expiresAt, now),
        ),
      )
      .returning({ id: inboundWebhookDrafts.id });
    return rows.length;
  }

  /** The oldest submissions received before `cutoff`, at most `limit`, skipping `excludeIds`. */
  async findSubmissionsReceivedBefore(
    cutoff: Date,
    limit: number,
    excludeIds: string[] = [],
  ) {
    return this.db
      .select({
        id: inboundWebhookSubmissions.id,
        draftId: inboundWebhookSubmissions.draftId,
      })
      .from(inboundWebhookSubmissions)
      .where(
        and(
          lte(inboundWebhookSubmissions.receivedAt, cutoff),
          excludeIds.length > 0
            ? notInArray(inboundWebhookSubmissions.id, excludeIds)
            : undefined,
        ),
      )
      .orderBy(inboundWebhookSubmissions.receivedAt)
      .limit(limit);
  }

  async findFilesOfSubmissions(submissionIds: string[]) {
    if (submissionIds.length === 0) return [];
    return this.db
      .select({
        id: inboundWebhookFiles.id,
        submissionId: inboundWebhookFiles.submissionId,
        storageKey: inboundWebhookFiles.storageKey,
      })
      .from(inboundWebhookFiles)
      .where(inArray(inboundWebhookFiles.submissionId, submissionIds));
  }

  /**
   * Deletes submissions with the data they hold: their file rows go by
   * cascade, and so do the drafts they came from, which carry the same
   * answers.
   */
  async deleteSubmissions(ids: string[], draftIds: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .delete(inboundWebhookSubmissions)
        .where(inArray(inboundWebhookSubmissions.id, ids))
        .returning({ id: inboundWebhookSubmissions.id });
      if (draftIds.length > 0) {
        await tx
          .delete(inboundWebhookDrafts)
          .where(inArray(inboundWebhookDrafts.id, draftIds));
      }
      return rows.length;
    });
  }

  // ─── Drafts ─────────────────────────────────────────────────────────────

  async insertDraft(data: {
    webhookId: string;
    projectId: string;
    expiresAt: Date;
  }): Promise<InboundWebhookDraft> {
    const [row] = await this.db
      .insert(inboundWebhookDrafts)
      .values(data)
      .returning();
    return row;
  }

  async findDraft(id: string): Promise<InboundWebhookDraft | null> {
    const [row] = await this.db
      .select()
      .from(inboundWebhookDrafts)
      .where(eq(inboundWebhookDrafts.id, id));
    return row ?? null;
  }

  /**
   * Stores one step's accepted values and marks the step completed, only while
   * the draft is open and unexpired. `jsonb_set` touches just this step's key,
   * so two requests patching different steps cannot overwrite each other.
   * `value` is undefined for a step whose condition is false: nothing to
   * store, but the step still counts as done. Returns null when the draft was
   * not open.
   */
  async saveDraftStep(
    id: string,
    stepKey: string,
    value: Record<string, unknown> | undefined,
  ): Promise<InboundWebhookDraft | null> {
    const now = new Date();
    const data =
      value === undefined
        ? inboundWebhookDrafts.data
        : sql`jsonb_set(${inboundWebhookDrafts.data}, ARRAY[${stepKey}]::text[], ${JSON.stringify(value)}::jsonb, true)`;
    const [row] = await this.db
      .update(inboundWebhookDrafts)
      .set({
        data,
        completedSteps: sql`CASE WHEN ${inboundWebhookDrafts.completedSteps} ? ${stepKey} THEN ${inboundWebhookDrafts.completedSteps} ELSE ${inboundWebhookDrafts.completedSteps} || to_jsonb(${stepKey}::text) END`,
        updatedAt: now,
      })
      .where(
        and(
          eq(inboundWebhookDrafts.id, id),
          eq(inboundWebhookDrafts.status, 'open'),
          gt(inboundWebhookDrafts.expiresAt, now),
        ),
      )
      .returning();
    return row ?? null;
  }

  /** Marks an open draft whose time ran out. No-op for any other status. */
  async expireDraft(id: string): Promise<void> {
    await this.db
      .update(inboundWebhookDrafts)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(inboundWebhookDrafts.id, id),
          eq(inboundWebhookDrafts.status, 'open'),
        ),
      );
  }
}
