import { Inject, Injectable } from '@nestjs/common';

import { DRIZZLE } from '../../database/database.module';
import type { DrizzleDB } from '../../database/database.module';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';

@Injectable()
export class SessionRevocationService {
  constructor(
    private readonly repo: ProjectAccessRepository,
    private readonly access: ProjectAccessService,
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
  ) {}

  /** Supprime les sessions projet du membre liées à ce serveur ;
   *  si c'est le serveur principal, supprime aussi toutes ses SSO.
   *  Modèle : SsoService.logout (une seule transaction).
   *  `_reason` ne sert qu'à partir de l'audit (étape 4.1). */
  async revokeForServer(
    memberId: string,
    serverId: string,
    _reason: 'left_server',
  ): Promise<number> {
    return this.db.transaction(async (tx) => {
      const deleted = await this.repo.deleteSessionsForServer(
        memberId,
        serverId,
        tx,
      );
      const server = await this.repo.findServer(serverId, tx);
      if (server?.isMain) {
        await this.repo.deleteSsoSessionsForMember(memberId, tx);
      }
      return deleted.length;
    });
  }
}
