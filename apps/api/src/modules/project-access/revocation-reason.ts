import type { AccessDenial } from './project-access.service';

/** Why sessions were revoked, as written in the `sessions_revoked` audit row. */
export type RevocationReason = 'left_server' | 'lost_role' | 'access_removed';

/** What revoked them: a Discord event, or a check when the session was used. */
export type RevocationTrigger = 'discord_event' | 'validate' | 'refresh';

/** Maps a `ProjectAccessService.check` denial to its audit reason. */
export function toRevocationReason(denial: AccessDenial): RevocationReason {
  switch (denial) {
    case 'not_in_server':
      return 'left_server';
    case 'insufficient_roles':
      return 'lost_role';
    default:
      // server_inactive, no_server_access: the project or the server lost
      // its access, not the member.
      return 'access_removed';
  }
}
