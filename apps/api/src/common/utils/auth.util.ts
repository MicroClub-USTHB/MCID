import { ADMIN_SESSION_COOKIE } from '@mcid/contracts';
import { UnauthorizedException } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Request } from 'express';
import * as schema from '../../database/entities';
import { hashSessionToken } from './session-token.util';

/**
 * Extracts the Bearer token from the Authorization header.
 * Used by AdminAccessGuard for session token extraction.
 *
 * @example
 * Authorization: Bearer <token>  →  "<token>"
 */
export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }
  return null;
}

/**
 * Extracts a session token for admin routes.
 * Checks in order:
 *   1. Authorization: Bearer <token>   (e.g. Swagger / curl usage)
 *   2. admin_session httpOnly cookie   (set by the Discord OAuth2 callback)
 */
export function extractSessionToken(request: Request): string | null {
  return (
    extractBearerToken(request) ||
    (request.cookies as Record<string, string>)?.[ADMIN_SESSION_COOKIE] ||
    null
  );
}

/**
 * Extracts an API key from the request.
 * Checks in order:
 *   1. Authorization: Bearer <key>
 *   2. X-API-Key header
 *   3. ?apiKey= query param
 *
 * Used by ApiKeyGuard.
 */
export function extractApiKey(request: Request): string | null {
  const bearer = extractBearerToken(request);
  if (bearer) return bearer;

  const apiKey = request.headers['x-api-key'] || request.query.apiKey;
  return typeof apiKey === 'string' ? apiKey : null;
}

/**
 * Validates a session token against the sessions table.
 * Throws 401 if the token is not found or has expired.
 * Returns the memberId on success.
 *
 * `adminOnly` accepts only sessions issued by the admin Discord login
 * (no project). Project sessions are handed to third-party project backends,
 * so they must never authenticate admin routes.
 */
export async function validateSessionRecord(
  db: NodePgDatabase<typeof schema>,
  token: string,
  options: { adminOnly?: boolean } = {},
): Promise<{ memberId: string; projectId: string | null }> {
  const tokenMatch = eq(schema.sessions.token, hashSessionToken(token));
  const [session] = await db
    .select({
      memberId: schema.sessions.memberId,
      projectId: schema.sessions.projectId,
      expiresAt: schema.sessions.expiresAt,
    })
    .from(schema.sessions)
    .where(
      options.adminOnly
        ? and(tokenMatch, isNull(schema.sessions.projectId))
        : tokenMatch,
    )
    .limit(1);

  if (!session) {
    throw new UnauthorizedException('Invalid or expired session');
  }

  if (session.expiresAt < new Date()) {
    throw new UnauthorizedException('Session has expired');
  }

  return { memberId: session.memberId, projectId: session.projectId ?? null };
}

export async function validateSession(
  db: NodePgDatabase<typeof schema>,
  token: string,
  options: { adminOnly?: boolean } = {},
): Promise<string> {
  return (await validateSessionRecord(db, token, options)).memberId;
}
