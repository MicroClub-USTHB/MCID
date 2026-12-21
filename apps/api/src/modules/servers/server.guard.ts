import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { DrizzleDB } from '../../database/database.module';
import { DRIZZLE } from '../../database/database.module';
import { servers } from '../../database/entities';
import { inArray } from 'drizzle-orm';
import { HIDE_INACCESSIBLE_SERVER_KEY } from '../../common/decorators/hide-inaccessible-server.decorator';

@Injectable()
export class ServerActiveGuard implements CanActivate {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      originalUrl: string;
      params?: Record<string, string | string[]>;
      query?: Record<string, string | string[]>;
      body?: Record<string, string | string[]>;
      headers: Record<string, string>;
    }>();
    // Allow admin server-management endpoints to bypass active check.
    const path = (req.originalUrl ?? '').split('?')[0];
    const isAdminServersRoute =
      /^(?:\/api)?\/servers(?:\/[^/]+(?:\/(?:enable|disable))?)?\/?$/.test(
        path,
      ) || /\/admin\/(?:.*\/)?servers(?:\/|$)/.test(path);
    if (isAdminServersRoute) {
      return true;
    }

    // Let ApiKeyGuard + ProjectsService handle routes marked with
    // @HideInaccessibleServer() so they can answer 404 instead of 403.
    const hideInaccessible = this.reflector.getAllAndOverride<boolean>(
      HIDE_INACCESSIBLE_SERVER_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (hideInaccessible === true) {
      return true;
    }

    const rawServerId =
      req.params?.serverId ||
      req.params?.guildId ||
      req.query?.serverId ||
      req.body?.serverId ||
      req.headers['x-server-id'];

    if (!rawServerId) return true;

    // Skip the active-server check when there is no authentication at all.
    // This allows route-level guards (AdminAccessGuard / ApiKeyGuard) to
    // return 401 before we attempt a DB lookup that would return 403.
    const hasAuth = req.headers.authorization || req.headers['x-api-key'];
    if (!hasAuth) return true;

    const serverIds = (Array.isArray(rawServerId) ? rawServerId : [rawServerId])
      .flatMap((id) =>
        typeof id === 'string' && id.includes(',') ? id.split(',') : [id],
      )
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean);

    if (serverIds.length === 0) return true;

    const rows = await this.db
      .select({ id: servers.id, isActive: servers.isActive })
      .from(servers)
      .where(inArray(servers.id, serverIds));

    // If any requested server is not found or is disabled, reject
    if (rows.length !== serverIds.length || rows.some((r) => !r.isActive)) {
      throw new ForbiddenException('Server is disabled');
    }

    return true;
  }
}
