import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, ne, or } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleExecutor } from '../../database/database.constants';
import * as schema from '../../database/entities';
import {
  members,
  memberIdentities,
  serverMemberRoles,
  serverMembers,
} from '../../database/entities';
import type { MemberIdentity } from '../../database/entities';

export type VerifiedLinkResult =
  | {
      status: 'linked';
      identity: MemberIdentity;
      /** Members whose unverified link to this account was removed. */
      replaced: string[];
    }
  | { status: 'not_member' }
  | { status: 'taken' };

@Injectable()
export class IdentitiesRepository {
  constructor(
    @Inject(DRIZZLE) private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  async memberExists(
    memberId: string,
    executor: DrizzleExecutor = this.db,
  ): Promise<boolean> {
    const [row] = await executor
      .select({ id: members.id })
      .from(members)
      .where(eq(members.id, memberId))
      .limit(1);
    return row !== undefined;
  }

  /** The member that already owns this account, if any. */
  async findOwner(
    provider: string,
    handle: string,
    executor: DrizzleExecutor = this.db,
  ): Promise<string | null> {
    const [row] = await executor
      .select({ memberId: memberIdentities.memberId })
      .from(memberIdentities)
      .where(
        and(
          eq(memberIdentities.provider, provider),
          eq(memberIdentities.handle, handle),
        ),
      )
      .limit(1);
    return row?.memberId ?? null;
  }

  /** Sets (or replaces) the member's account for a provider. */
  async upsert(
    data: {
      memberId: string;
      provider: string;
      handle: string;
    },
    executor: DrizzleExecutor = this.db,
  ): Promise<MemberIdentity> {
    const [row] = await executor
      .insert(memberIdentities)
      .values(data)
      .onConflictDoUpdate({
        target: [memberIdentities.memberId, memberIdentities.provider],
        // A changed handle is no longer the account that was verified.
        set: {
          handle: data.handle,
          externalId: null,
          verifiedAt: null,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async remove(memberId: string, provider: string): Promise<boolean> {
    const rows = await this.db
      .delete(memberIdentities)
      .where(
        and(
          eq(memberIdentities.memberId, memberId),
          eq(memberIdentities.provider, provider),
        ),
      )
      .returning({ id: memberIdentities.id });
    return rows.length > 0;
  }

  /**
   * Identities for one provider. With `roleIds`, only members holding at
   * least one of those Discord roles in any server.
   */
  async list(
    provider: string,
    roleIds?: string[],
  ): Promise<Array<{ memberId: string; handle: string; verified: boolean }>> {
    const rows = await this.db
      .select({
        memberId: memberIdentities.memberId,
        handle: memberIdentities.handle,
        verifiedAt: memberIdentities.verifiedAt,
      })
      .from(memberIdentities)
      .where(
        roleIds === undefined
          ? eq(memberIdentities.provider, provider)
          : and(
              eq(memberIdentities.provider, provider),
              inArray(
                memberIdentities.memberId,
                this.db
                  .select({ id: serverMemberRoles.memberId })
                  .from(serverMemberRoles)
                  .where(inArray(serverMemberRoles.roleId, roleIds)),
              ),
            ),
      );
    return rows.map((r) => ({
      memberId: r.memberId,
      handle: r.handle,
      verified: r.verifiedAt !== null,
    }));
  }

  /**
   * Saves an account whose ownership the calling project proved. In one
   * transaction: the member must be active in the server; another member's
   * verified link to the same account (same handle or same provider id) wins;
   * another member's unverified link to the handle is removed.
   */
  async linkVerified(data: {
    serverId: string;
    memberId: string;
    provider: string;
    handle: string;
    externalId: string;
  }): Promise<VerifiedLinkResult> {
    return this.db.transaction(async (tx) => {
      const [membership] = await tx
        .select({ memberId: serverMembers.memberId })
        .from(serverMembers)
        .where(
          and(
            eq(serverMembers.serverId, data.serverId),
            eq(serverMembers.memberId, data.memberId),
            eq(serverMembers.isActive, true),
          ),
        )
        .limit(1);
      if (membership === undefined) return { status: 'not_member' };

      const holders = await tx
        .select({
          memberId: memberIdentities.memberId,
          verifiedAt: memberIdentities.verifiedAt,
        })
        .from(memberIdentities)
        .where(
          and(
            eq(memberIdentities.provider, data.provider),
            ne(memberIdentities.memberId, data.memberId),
            or(
              eq(memberIdentities.handle, data.handle),
              eq(memberIdentities.externalId, data.externalId),
            ),
          ),
        );
      if (holders.some((holder) => holder.verifiedAt !== null)) {
        return { status: 'taken' };
      }

      const replaced = holders.map((holder) => holder.memberId);
      if (replaced.length > 0) {
        await tx
          .delete(memberIdentities)
          .where(
            and(
              eq(memberIdentities.provider, data.provider),
              inArray(memberIdentities.memberId, replaced),
            ),
          );
      }

      const now = new Date();
      const [identity] = await tx
        .insert(memberIdentities)
        .values({
          memberId: data.memberId,
          provider: data.provider,
          handle: data.handle,
          externalId: data.externalId,
          verifiedAt: now,
        })
        .onConflictDoUpdate({
          target: [memberIdentities.memberId, memberIdentities.provider],
          set: {
            handle: data.handle,
            externalId: data.externalId,
            verifiedAt: now,
            updatedAt: now,
          },
        })
        .returning();
      return { status: 'linked', identity, replaced };
    });
  }
}
