import { Injectable, Inject } from '@nestjs/common';

import { eq, and, isNotNull } from 'drizzle-orm';

import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import * as schema from '../../database/entities';

@Injectable()
export class ProjectAccessRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async findServer(serverId: string, tx: DrizzleDB = this.db) {
    const [row] = await tx
      .select({
        isActive: schema.servers.isActive,
        isMain: schema.servers.isMain,
      })
      .from(schema.servers)
      .where(eq(schema.servers.id, serverId))
      .limit(1);
    return row ?? null;
  }

  async findMembership(
    serverId: string,
    memberId: string,
    tx: DrizzleDB = this.db,
  ) {
    const [row] = await tx
      .select({ isActive: schema.serverMembers.isActive })
      .from(schema.serverMembers)
      .where(
        and(
          eq(schema.serverMembers.serverId, serverId),
          eq(schema.serverMembers.memberId, memberId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async hasProjectServer(
    projectId: string,
    serverId: string,
    tx: DrizzleDB = this.db,
  ) {
    const [row] = await tx
      .select({ projectId: schema.projectServers.projectId })
      .from(schema.projectServers)
      .where(
        and(
          eq(schema.projectServers.projectId, projectId),
          eq(schema.projectServers.serverId, serverId),
        ),
      )
      .limit(1);
    return !!row;
  }

  async findAllowedRoleIds(
    projectId: string,
    tx: DrizzleDB = this.db,
  ): Promise<string[]> {
    const rows = await tx
      .select({ roleId: schema.projectRoles.roleId })
      .from(schema.projectRoles)
      .where(eq(schema.projectRoles.projectId, projectId));
    return rows.map((r) => r.roleId);
  }

  /** server_member_roles n'a pas de serverId : on filtre via roles.serverId. */
  async findMemberRoleIdsInServer(
    memberId: string,
    serverId: string,
    tx: DrizzleDB = this.db,
  ) {
    const rows = await tx
      .select({ roleId: schema.serverMemberRoles.roleId })
      .from(schema.serverMemberRoles)
      .innerJoin(
        schema.roles,
        eq(schema.serverMemberRoles.roleId, schema.roles.id),
      )
      .where(
        and(
          eq(schema.serverMemberRoles.memberId, memberId),
          eq(schema.roles.serverId, serverId),
        ),
      );
    return rows.map((r) => r.roleId);
  }
  /** Sessions projet du membre sur ce serveur. Les sessions admin ont
   *  serverId null, elles ne sont donc jamais touchées. */
  async deleteSessionsForServer(
    memberId: string,
    serverId: string,
    tx: DrizzleDB = this.db,
  ) {
    return tx
      .delete(schema.sessions)
      .where(
        and(
          eq(schema.sessions.memberId, memberId),
          eq(schema.sessions.serverId, serverId),
        ),
      )
      .returning({ id: schema.sessions.id });
  }

  async deleteSsoSessionsForMember(memberId: string, tx: DrizzleDB = this.db) {
    return tx
      .delete(schema.ssoSessions)
      .where(eq(schema.ssoSessions.memberId, memberId))
      .returning({ id: schema.ssoSessions.id });
  }

  async findSessionProjectIds(
    memberId: string,
    serverId: string,
    tx: DrizzleDB = this.db,
  ) {
    const rows = await tx
      .selectDistinct({ projectId: schema.sessions.projectId })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.memberId, memberId),
          eq(schema.sessions.serverId, serverId),
          isNotNull(schema.sessions.projectId),
        ),
      );
    return rows.map((r) => r.projectId!);
  }

  async deleteSessionsForProject(
    memberId: string,
    projectId: string,
    serverId: string,
    tx: DrizzleDB = this.db,
  ) {
    return tx
      .delete(schema.sessions)
      .where(
        and(
          eq(schema.sessions.memberId, memberId),
          eq(schema.sessions.projectId, projectId),
          eq(schema.sessions.serverId, serverId),
        ),
      )
      .returning({ id: schema.sessions.id });
  }
}
