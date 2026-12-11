import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DRIZZLE } from '../../../database/database.module';
import type { DrizzleDB } from '../../../database/database.module';
import * as schema from '../../../database/entities';
import { AuditService } from '../../audit/audit.service';
import { SessionRepository } from '../repositories/session.repository';
import { SsoSessionRepository } from '../repositories/sso-session.repository';

/**
 * Ends sessions when Discord says a member's access is gone.
 *
 * The sync handlers call these right after writing the membership/role change,
 * and every session removal is audited on its own `auth` row.
 */
@Injectable()
export class SessionRevocationService {
  constructor(
    private readonly sessionRepository: SessionRepository,
    private readonly ssoSessionRepository: SsoSessionRepository,
    private readonly auditService: AuditService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {}

  /**
   * The member left (or was banned from) a server: drop every session bound to
   * that server. Leaving the main server also drops the global SSO cookie's
   * session, so the browser cannot sign in to new projects without Discord.
   */
  async revokeOnMemberLeft(memberId: string, serverId: string): Promise<void> {
    const [server] = await this.db
      .select({ isMain: schema.servers.isMain })
      .from(schema.servers)
      .where(eq(schema.servers.id, serverId))
      .limit(1);

    let sessionsRevoked = 0;
    let ssoSessionsRevoked = 0;

    await this.db.transaction(async (tx) => {
      sessionsRevoked = await this.sessionRepository.deleteByMemberAndServer(
        memberId,
        serverId,
        tx,
      );

      if (server?.isMain) {
        ssoSessionsRevoked = await this.ssoSessionRepository.deleteByMemberId(
          memberId,
          tx,
        );
      }
    });

    if (sessionsRevoked === 0 && ssoSessionsRevoked === 0) return;

    this.auditService.logAction({
      actionType: 'auth',
      action: 'sessions_revoked',
      entityType: 'member',
      entityId: memberId,
      details: {
        reason: 'left_server',
        serverId,
        count: sessionsRevoked + ssoSessionsRevoked,
        ssoSessions: ssoSessionsRevoked,
      },
    });
  }

  /**
   * The member lost Discord roles. Revoke their sessions only for projects
   * bound to that server that required one of the lost roles and that they can
   * no longer reach through another accepted role.
   */
  async revokeOnRoleLoss(
    memberId: string,
    serverId: string,
    lostRoleIds: string[],
  ): Promise<void> {
    if (lostRoleIds.length === 0) return;

    const lostRoles = new Set(lostRoleIds);
    const currentRoleIds = await this.getMemberRoleIdsInServer(
      memberId,
      serverId,
    );
    const currentRoles = new Set(currentRoleIds);

    const bindings = await this.db
      .select({
        projectId: schema.projectServers.projectId,
        roleId: schema.projectRoles.roleId,
      })
      .from(schema.projectServers)
      .leftJoin(
        schema.projectRoles,
        eq(schema.projectRoles.projectId, schema.projectServers.projectId),
      )
      .where(eq(schema.projectServers.serverId, serverId));

    const allowedByProject = new Map<string, Set<string>>();
    for (const binding of bindings) {
      if (!allowedByProject.has(binding.projectId)) {
        allowedByProject.set(binding.projectId, new Set());
      }
      if (binding.roleId) {
        allowedByProject.get(binding.projectId)!.add(binding.roleId);
      }
    }

    for (const [projectId, allowedRoleIds] of allowedByProject) {
      if (allowedRoleIds.size === 0) continue;

      const lostAnAllowedRole = [...allowedRoleIds].some((roleId) =>
        lostRoles.has(roleId),
      );
      if (!lostAnAllowedRole) continue;

      const stillHoldsAnAllowedRole = [...allowedRoleIds].some((roleId) =>
        currentRoles.has(roleId),
      );
      if (stillHoldsAnAllowedRole) continue;

      let sessionsRevoked = 0;
      await this.db.transaction(async (tx) => {
        sessionsRevoked =
          await this.sessionRepository.deleteByMemberProjectServer(
            memberId,
            projectId,
            serverId,
            tx,
          );
      });

      if (sessionsRevoked === 0) continue;

      this.auditService.logAction({
        actionType: 'auth',
        action: 'sessions_revoked',
        entityType: 'member',
        entityId: memberId,
        details: {
          reason: 'lost_role',
          serverId,
          projectId,
          count: sessionsRevoked,
        },
      });
    }
  }

  private async getMemberRoleIdsInServer(
    memberId: string,
    serverId: string,
  ): Promise<string[]> {
    const rows = await this.db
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

    return rows.map((row) => row.roleId);
  }
}
