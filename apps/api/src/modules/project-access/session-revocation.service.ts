import { Inject, Injectable } from '@nestjs/common';

import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import { AuditService } from '../audit/audit.service';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';
import type { RevocationReason } from './revocation-reason';

@Injectable()
export class SessionRevocationService {
  constructor(
    private readonly repo: ProjectAccessRepository,
    private readonly access: ProjectAccessService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly auditService: AuditService,
  ) {}

  /** Supprime les sessions projet du membre liées à ce serveur ;
   *  si c'est le serveur principal, supprime aussi toutes ses SSO.
   *  Modèle : SsoService.logout (une seule transaction).
   *  Audit après la transaction, seulement si des sessions ont été supprimées. */
  async revokeForServer(
    memberId: string,
    serverId: string,
    reason: 'left_server',
  ): Promise<number> {
    const { projectSessions, ssoSessions } = await this.db.transaction(
      async (tx) => {
        const deleted = await this.repo.deleteSessionsForServer(
          memberId,
          serverId,
          tx,
        );
        const server = await this.repo.findServer(serverId, tx);
        const deletedSso = server?.isMain
          ? await this.repo.deleteSsoSessionsForMember(memberId, tx)
          : [];
        return {
          projectSessions: deleted.length,
          ssoSessions: deletedSso.length,
        };
      },
    );

    // count covers every revoked session, project and SSO, so an SSO-only
    // revocation on the main server is still audited.
    const count = projectSessions + ssoSessions;
    if (count > 0) {
      this.auditRevocation(memberId, reason, {
        serverId,
        count,
        projectSessions,
        ssoSessions,
      });
    }
    return count;
  }

  /** Pour chaque projet où le membre a une session sur ce serveur, rejoue
   *  check ; supprime les sessions des projets refusés. Renvoie le détail
   *  par projet. Les sessions des autres serveurs ne sont jamais lues ni
   *  supprimées. Une ligne d'audit par projet révoqué. */
  async revokeWhereNotAllowed(
    memberId: string,
    serverId: string,
    reason: 'lost_role',
  ): Promise<{ projectId: string; count: number }[]> {
    const revoked: { projectId: string; count: number }[] = [];
    const projectIds = await this.repo.findSessionProjectIds(
      memberId,
      serverId,
    );
    for (const projectId of projectIds) {
      const access = await this.access.check(memberId, projectId, serverId);
      if (access.ok) continue;
      const deleted = await this.repo.deleteSessionsForProject(
        memberId,
        projectId,
        serverId,
      );
      if (deleted.length > 0) {
        revoked.push({ projectId, count: deleted.length });
        this.auditRevocation(memberId, reason, {
          serverId,
          projectId,
          count: deleted.length,
        });
      }
    }
    return revoked;
  }

  /** Severity info: a warning would show up in getAuthFailures. Never put a
   *  token, token hash or refresh token hash in details. logAction is
   *  fire-and-forget, so auditing never blocks or fails a revocation. */
  private auditRevocation(
    memberId: string,
    reason: RevocationReason,
    details: {
      serverId: string;
      projectId?: string;
      count: number;
      projectSessions?: number;
      ssoSessions?: number;
    },
  ): void {
    this.auditService.logAction({
      actionType: 'auth',
      action: 'sessions_revoked',
      entityType: 'member',
      entityId: memberId,
      severity: 'info',
      details: { reason, trigger: 'discord_event', ...details },
    });
  }
}
