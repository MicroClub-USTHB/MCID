import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import * as schema from '../../database/entities';

export type ProjectAccessReason =
  'inactive_server' | 'not_in_server' | 'project_denied' | 'insufficient_roles';

export type ProjectAccessDecision =
  { allowed: true } | { allowed: false; reason: ProjectAccessReason };

/**
 * The single rule that decides whether a member may still use a project.
 *
 * Sign-in checks it once, but Discord can remove a member or a role at any
 * time afterwards. Every endpoint that hands out or validates a session calls
 * this again so a revoked member cannot keep using a token until it expires.
 */
@Injectable()
export class ProjectAccessService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** True only when every access rule still holds for this member/project. */
  async mayUse(
    memberId: string,
    projectId: string,
    serverId: string | null | undefined,
  ): Promise<boolean> {
    return (await this.decide(memberId, projectId, serverId)).allowed;
  }

  /**
   * Same checks as `mayUse`, with the broken rule named so callers (the SSO
   * authorize path) can answer `not_in_server` or `insufficient_roles`.
   */
  async decide(
    memberId: string,
    projectId: string,
    serverId: string | null | undefined,
  ): Promise<ProjectAccessDecision> {
    if (!serverId) {
      return { allowed: false, reason: 'not_in_server' };
    }

    const [server] = await this.db
      .select({ isActive: schema.servers.isActive })
      .from(schema.servers)
      .where(eq(schema.servers.id, serverId))
      .limit(1);

    if (!server || !server.isActive) {
      return { allowed: false, reason: 'inactive_server' };
    }

    const [membership] = await this.db
      .select({ isActive: schema.serverMembers.isActive })
      .from(schema.serverMembers)
      .where(
        and(
          eq(schema.serverMembers.serverId, serverId),
          eq(schema.serverMembers.memberId, memberId),
        ),
      )
      .limit(1);

    if (!membership || !membership.isActive) {
      return { allowed: false, reason: 'not_in_server' };
    }

    const [access] = await this.db
      .select({ projectId: schema.projectServers.projectId })
      .from(schema.projectServers)
      .where(
        and(
          eq(schema.projectServers.projectId, projectId),
          eq(schema.projectServers.serverId, serverId),
        ),
      )
      .limit(1);

    if (!access) {
      return { allowed: false, reason: 'project_denied' };
    }

    const allowedRoleIds = await this.db
      .select({ roleId: schema.projectRoles.roleId })
      .from(schema.projectRoles)
      .where(eq(schema.projectRoles.projectId, projectId));

    if (allowedRoleIds.length === 0) {
      return { allowed: true };
    }

    const heldRoles = await this.db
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
          inArray(
            schema.serverMemberRoles.roleId,
            allowedRoleIds.map((role) => role.roleId),
          ),
        ),
      );

    if (heldRoles.length === 0) {
      return { allowed: false, reason: 'insufficient_roles' };
    }

    return { allowed: true };
  }
}
