import { Injectable } from '@nestjs/common';
import { ProjectAccessRepository } from './project-access.repository';
import { DrizzleDB } from '@/database/database.constants';

export type AccessDenial =
  | 'server_inactive' // serveur absent ou servers.isActive = false
  | 'not_in_server' // pas de ligne server_members, ou isActive = false
  | 'no_server_access' // pas de ligne project_servers
  | 'insufficient_roles'; // project_roles non vide et aucun rôle détenu dans ce serveur

export type AccessCheck = { ok: true } | { ok: false; reason: AccessDenial };

@Injectable()
export class ProjectAccessService {
  constructor(private readonly repo: ProjectAccessRepository) {}

  async check(
    memberId: string,
    projectId: string,
    serverId: string,
    tx?: DrizzleDB,
  ): Promise<AccessCheck> {
    const server = await this.repo.findServer(serverId, tx);
    if (!server || !server.isActive)
      return { ok: false, reason: 'server_inactive' };

    const membership = await this.repo.findMembership(serverId, memberId, tx);
    if (!membership || !membership.isActive)
      return { ok: false, reason: 'not_in_server' };

    if (!(await this.repo.hasProjectServer(projectId, serverId, tx))) {
      return { ok: false, reason: 'no_server_access' };
    }

    const allowed = await this.repo.findAllowedRoleIds(projectId, tx);
    if (allowed.length === 0) return { ok: true }; // comportement actuel : ouvert à tous

    const held = await this.repo.findMemberRoleIdsInServer(
      memberId,
      serverId,
      tx,
    );
    return held.some((r) => allowed.includes(r))
      ? { ok: true }
      : { ok: false, reason: 'insufficient_roles' };
  }

  async mayUse(
    memberId: string,
    projectId: string,
    serverId: string,
    tx?: DrizzleDB,
  ): Promise<boolean> {
    return (await this.check(memberId, projectId, serverId, tx)).ok;
  }
}
