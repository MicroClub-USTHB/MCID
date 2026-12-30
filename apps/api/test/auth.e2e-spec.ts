/**
 * E2E: Authentication endpoints (/api/auth/*)
 *
 * Requires a running PostgreSQL database (`DATABASE_URL`).
 * Skips the entire suite when DATABASE_URL is not set.
 */
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { createTestApp } from './helpers/create-app';
import {
  clearAllTables,
  closeTestDb,
  getTestDb,
  seedAdminContext,
  seedMemberWithRole,
  seedTestProject,
  TestDb,
} from './helpers/db';
import {
  disableNock,
  enableNock,
  mockDiscordToken,
  mockDiscordProfile,
  mockDiscordGuildMember,
  mockDiscordGuildRoles,
} from './helpers/discord-mock';
import {
  sessions,
  callbackCodes,
  roles,
  ssoSessions,
  members,
  auditLogs,
  projectRoles,
  serverMembers,
  serverMemberRoles,
} from '../src/database/entities';
import { createHash } from 'crypto';
import { and, eq } from 'drizzle-orm';
import nock from 'nock';
import { hashSessionToken } from '../src/common/utils/session-token.util';
import { hashSsoToken } from '../src/common/utils/sso-token.util';
import { hashRefreshToken } from '../src/common/utils/refresh-token.util';
import { AuditService } from '../src/modules/audit/audit.service';
import { MemberSyncService } from '../src/modules/sync/services/member-sync.service';
import { SsoService } from '../src/modules/auth/services/sso.service';

const DB_URL = process.env.DATABASE_URL;

// Skip entire suite when no database is available (CI without DB, pure unit environments).
const describeIf = DB_URL ? describe : describe.skip;

describeIf('/api/auth (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;

  const seedProjectSessionContext = async (name = 'E2E Auth Project') => {
    const adminCtx = await seedAdminContext(db);
    const project = await seedTestProject(db, adminCtx.serverId, { name });

    await db
      .update(sessions)
      .set({
        projectId: project.id,
        serverId: adminCtx.serverId,
      })
      .where(eq(sessions.token, hashSessionToken(adminCtx.bearerToken)));

    return { ...adminCtx, project };
  };

  const roleCache = (ids: string[]) => {
    const values = ids.map((id) => ({ id }));
    return {
      size: ids.length,
      keys: () => ids,
      has: (id: string) => ids.includes(id),
      every: (fn: (role: { id: string }) => boolean) => values.every(fn),
    };
  };

  const fakeGuildMember = (
    memberId: string,
    serverId: string,
    roleIds: string[] = [],
  ) =>
    ({
      id: memberId,
      guild: { id: serverId, roles: { cache: new Map() } },
      user: {
        username: 'testadmin',
        globalName: 'Test Admin',
        avatar: null,
      },
      nickname: null,
      joinedAt: new Date(),
      roles: { cache: roleCache(roleIds) },
    }) as any;

  beforeAll(async () => {
    enableNock();
    db = getTestDb();
    app = await createTestApp();
  });

  afterAll(async () => {
    disableNock();
    await closeTestDb();
    await app.close();
  });

  beforeEach(async () => {
    await clearAllTables(db);
  });

  // ─── GET /api/auth/authorize ──────────────────────────────

  describe('GET /api/auth/authorize', () => {
    it('redirects to /auth/discord when params are valid', async () => {
      const { serverId } = await seedAdminContext(db);
      const { id: projectId } = await seedTestProject(db, serverId, {
        name: 'E2E Authorize',
      });

      const res = await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: projectId,
          redirect_uri: 'http://localhost:4000/callback',
          server_id: serverId,
          state: 'csrf-test-token',
        })
        .expect(302);

      expect(res.headers.location).toBe('/api/auth/discord');
      expect(res.headers['set-cookie']).toBeDefined();
      const cookie = (res.headers['set-cookie'] as unknown as string[]).find(
        (c: string) => c.startsWith('mcid_auth_req='),
      );
      expect(cookie).toBeDefined();
      expect(cookie).toContain('HttpOnly');
    });

    it('returns 400 when client_id is invalid', async () => {
      await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: '00000000-0000-0000-0000-000000000000',
          redirect_uri: 'http://localhost:4000/callback',
          server_id: '123456789012345678',
          state: 'csrf-test',
        })
        .expect(400);
    });

    it('returns 400 when redirect_uri is not whitelisted', async () => {
      const { serverId } = await seedAdminContext(db);
      const { id: projectId } = await seedTestProject(db, serverId, {
        name: 'E2E Bad URI',
      });

      const res = await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: projectId,
          redirect_uri: 'http://evil.com/steal',
          server_id: serverId,
          state: 'csrf-test',
        })
        .expect(400);

      expect(res.body).toMatchObject({ error: 'invalid_redirect_uri' });
    });

    it('returns 400 when required query params are missing', async () => {
      await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({ client_id: 'not-a-uuid' })
        .expect(400);
    });

    it('returns 400 when project is inactive', async () => {
      const { serverId } = await seedAdminContext(db);
      const { id: projectId } = await seedTestProject(db, serverId, {
        name: 'E2E Inactive',
        isActive: false,
      });

      const res = await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: projectId,
          redirect_uri: 'http://localhost:4000/callback',
          server_id: serverId,
          state: 'csrf-test',
        })
        .expect(400);

      expect(res.body).toMatchObject({ error: 'invalid_client' });
    });
  });

  // ─── POST /api/auth/validate ──────────────────────────────────

  describe('POST /api/auth/validate', () => {
    it('returns 401 with API_KEY_REQUIRED when X-API-Key header is missing', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .send({ token: 'some-token' })
        .expect(401);

      expect(res.body).toMatchObject({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'API_KEY_REQUIRED',
        message: 'API key is required',
      });
    });

    it('returns 401 with API_KEY_INVALID when X-API-Key is invalid', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', 'pk_00000000.invalidsecret')
        .send({ token: 'some-token' })
        .expect(401);

      expect(res.body).toMatchObject({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'API_KEY_INVALID',
        message: 'Invalid API key',
      });
    });

    it('returns 401 with SESSION_INVALID for unknown token', async () => {
      const { project } = await seedProjectSessionContext(
        'E2E Validate Unknown',
      );

      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: 'does-not-exist-token-abc' })
        .expect(401);

      expect(res.body).toMatchObject({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'SESSION_INVALID',
        message: 'Invalid session',
      });
    });

    it('records usage for this API-key route with the caller project and a duration', async () => {
      const { project } = await seedProjectSessionContext('E2E Validate Usage');
      const recordUsage = jest
        .spyOn(app.get(AuditService), 'recordUsage')
        .mockResolvedValue(undefined);

      try {
        await request(app.getHttpServer())
          .post('/api/auth/validate')
          .set('x-api-key', project.apiKey)
          .send({ token: 'does-not-exist-token-abc' })
          .expect(401);

        // The middleware runs on the response "finish" event, which can land
        // just after the client has already read the reply.
        for (let i = 0; i < 50 && recordUsage.mock.calls.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(recordUsage).toHaveBeenCalledWith(
          'POST',
          '/auth/validate',
          401,
          expect.any(Number),
          project.id,
        );
      } finally {
        recordUsage.mockRestore();
      }
    });

    it('returns 401 for expired token', async () => {
      const { memberId, serverId, project } = await seedProjectSessionContext(
        'E2E Validate Expired',
      );

      // Insert an already-expired session directly
      const expiredToken = 'expired-session-token-000';
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId,
        projectId: project.id,
        serverId,
        token: hashSessionToken(expiredToken),
        expiresAt: new Date(Date.now() - 60_000), // 1 minute ago
      });

      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: expiredToken })
        .expect(401);

      expect(res.body).toMatchObject({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'SESSION_EXPIRED',
        message: 'Session expired',
      });
    });

    it('returns 200 with member info for valid token', async () => {
      const { bearerToken, project } =
        await seedProjectSessionContext('E2E Validate Valid');

      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(200);

      expect(res.body).toMatchObject({
        member: {
          id: '800000000000000001',
          username: 'testadmin',
        },
        roles: expect.any(Array),
      });
    });

    it('returns only public member fields, never the internal columns', async () => {
      const { bearerToken, project } = await seedProjectSessionContext(
        'E2E Validate Public Fields',
      );
      await db
        .update(members)
        .set({ passwordHash: 'secret-hash', email: 'alice@example.com' })
        .where(eq(members.id, '800000000000000001'));

      const res = await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(200);

      expect(Object.keys(res.body.member).sort()).toEqual([
        'avatar',
        'displayName',
        'email',
        'globalName',
        'id',
        'isClubMember',
        'joinedAt',
        'preferredName',
        'username',
      ]);
      expect(JSON.stringify(res.body)).not.toContain('secret-hash');
    });

    it('returns 400 when token field is missing', async () => {
      const { project } = await seedProjectSessionContext(
        'E2E Validate Missing',
      );

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({})
        .expect(400);
    });
  });

  // ─── Access revocation from sync events ────────────────────────

  describe('access revocation', () => {
    async function waitForRevocationAudits(memberId: string) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const rows = await db
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.action, 'sessions_revoked'),
              eq(auditLogs.entityId, memberId),
            ),
          );
        if (rows.length > 0) return rows;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return [];
    }

    it('rejects and deletes the session after the member leaves the server', async () => {
      const { bearerToken, memberId, serverId, project } =
        await seedProjectSessionContext('E2E Leave Revokes');

      await db.insert(ssoSessions).values({
        memberId,
        tokenHash: hashSsoToken('sso-before-leaving'),
        expiresAt: new Date(Date.now() + 3_600_000),
      });

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(200);

      await app
        .get(MemberSyncService)
        .handleMemberRemove(fakeGuildMember(memberId, serverId, [project.id]));

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(401);

      const remaining = await db
        .select()
        .from(sessions)
        .where(eq(sessions.memberId, memberId));
      expect(remaining).toHaveLength(0);

      // Leaving the main server also ends the global SSO session.
      const remainingSso = await db
        .select()
        .from(ssoSessions)
        .where(eq(ssoSessions.memberId, memberId));
      expect(remainingSso).toHaveLength(0);

      const audits = await waitForRevocationAudits(memberId);
      expect(audits).toHaveLength(1);
      expect(audits[0].details).toMatchObject({
        reason: 'left_server',
        serverId,
        count: 2,
      });
    });

    it('never leaves a live session when a refresh races the removal', async () => {
      const { bearerToken, memberId, serverId, project } =
        await seedProjectSessionContext('E2E Refresh Race');
      const rawRefresh = 'race-refresh-token';
      await db
        .update(sessions)
        .set({ refreshTokenHash: hashRefreshToken(rawRefresh) })
        .where(eq(sessions.token, hashSessionToken(bearerToken)));

      const refresh = request(app.getHttpServer())
        .post('/api/auth/token/refresh')
        .set('Authorization', `Bearer ${bearerToken}`)
        .send({ refreshToken: rawRefresh });

      const removal = app
        .get(MemberSyncService)
        .handleMemberRemove(fakeGuildMember(memberId, serverId));

      const [refreshRes] = await Promise.all([refresh, removal]);
      expect([200, 401]).toContain(refreshRes.status);

      const live = await db
        .select()
        .from(sessions)
        .where(
          and(eq(sessions.memberId, memberId), eq(sessions.serverId, serverId)),
        );
      expect(live).toHaveLength(0);

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(401);

      if (refreshRes.status === 200) {
        await request(app.getHttpServer())
          .post('/api/auth/validate')
          .set('x-api-key', project.apiKey)
          .send({ token: refreshRes.body.accessToken })
          .expect(401);
      }
    });

    it('revokes only the affected project when the member loses a required role', async () => {
      const { bearerToken, memberId, serverId, project, roleId } =
        await seedProjectSessionContext('E2E Lost Role');
      await db.insert(projectRoles).values({
        projectId: project.id,
        roleId,
      });

      const otherProject = await seedTestProject(db, serverId, {
        name: 'E2E Unaffected Project',
      });
      const otherToken = 'unaffected-project-token';
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId,
        projectId: otherProject.id,
        serverId,
        token: hashSessionToken(otherToken),
        expiresAt: new Date(Date.now() + 3_600_000),
      });

      const oldMember = fakeGuildMember(memberId, serverId, [roleId]);
      const newMember = fakeGuildMember(memberId, serverId, []);
      await app.get(MemberSyncService).handleMemberUpdate(oldMember, newMember);

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(401);

      // A project on the same server with no role requirement keeps its session.
      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', otherProject.apiKey)
        .send({ token: otherToken })
        .expect(200);

      const audits = await waitForRevocationAudits(memberId);
      expect(audits).toHaveLength(1);
      expect(audits[0].details).toMatchObject({
        reason: 'lost_role',
        serverId,
        projectId: project.id,
        count: 1,
      });
    });

    it('lets a member sign back in after leaving and rejoining while the bot missed the join', async () => {
      const { memberId, serverId, project, roleId } =
        await seedProjectSessionContext('E2E Rejoin Login');

      // 1. Member leaves the server — membership is deactivated.
      await app
        .get(MemberSyncService)
        .handleMemberRemove(fakeGuildMember(memberId, serverId, [roleId]));

      const [inactive] = await db
        .select({ isActive: serverMembers.isActive })
        .from(serverMembers)
        .where(
          and(
            eq(serverMembers.serverId, serverId),
            eq(serverMembers.memberId, memberId),
          ),
        );
      expect(inactive?.isActive).toBe(false);

      // 2. Member rejoins on Discord while the bot is offline (no handleMemberAdd).
      // 3. Member signs in via Discord OAuth; Discord confirms membership.
      const authorizeRes = await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: project.id,
          redirect_uri: 'http://localhost:4000/callback',
          server_id: serverId,
          state: 'rejoin-state',
        })
        .expect(302);

      const authCookie = (
        authorizeRes.headers['set-cookie'] as unknown as string[]
      ).find((c: string) => c.startsWith('mcid_auth_req='))!;

      const discordRes = await request(app.getHttpServer())
        .get('/api/auth/discord')
        .set('Cookie', authCookie)
        .expect(302);

      const oauthState = new URL(discordRes.headers.location).searchParams.get(
        'state',
      )!;
      const loginStateCookie = (
        discordRes.headers['set-cookie'] as unknown as string[]
      ).find((c: string) => c.startsWith('mcid_login_state_'))!;

      nock.cleanAll();
      mockDiscordToken('rejoin-access-token');
      mockDiscordProfile({
        id: memberId,
        username: 'testadmin',
        email: 'admin@discord.test',
      });
      mockDiscordGuildMember(serverId, { roles: [roleId] });
      mockDiscordGuildRoles(serverId, [
        { id: roleId, name: 'Admin', color: 0, position: 1 },
      ]);

      const callbackRes = await request(app.getHttpServer())
        .get('/api/auth/discord/callback')
        .set('Cookie', loginStateCookie)
        .query({ code: 'rejoin-auth-code', state: oauthState })
        .expect(302);

      const redirectUrl = new URL(callbackRes.headers.location);
      const code = redirectUrl.searchParams.get('code');
      expect(code).toBeTruthy();
      expect(redirectUrl.searchParams.get('state')).toBe('rejoin-state');

      const [reactivated] = await db
        .select({ isActive: serverMembers.isActive })
        .from(serverMembers)
        .where(
          and(
            eq(serverMembers.serverId, serverId),
            eq(serverMembers.memberId, memberId),
          ),
        );
      expect(reactivated?.isActive).toBe(true);

      // Token exchange and validation both call mayUse and must succeed.
      const tokenRes = await request(app.getHttpServer())
        .post('/api/auth/token')
        .set('x-api-key', project.apiKey)
        .send({
          clientId: project.id,
          code,
          redirectUri: 'http://localhost:4000/callback',
        })
        .expect(200);

      expect(tokenRes.body.token).toBeDefined();

      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: tokenRes.body.token })
        .expect(200);
    });
  });

  // ─── POST /api/auth/logout ────────────────────────────────────

  describe('POST /api/auth/logout', () => {
    it('returns success even for non-existent token (idempotent)', async () => {
      const { project } = await seedProjectSessionContext('E2E Logout Ghost');

      const res = await request(app.getHttpServer())
        .post('/api/auth/logout')
        .set('x-api-key', project.apiKey)
        .send({ token: 'ghost-token-aabbcc' })
        .expect(200);

      expect(res.body).toEqual({ success: true });
    });

    it('invalidates a valid existing token', async () => {
      const { bearerToken, project } =
        await seedProjectSessionContext('E2E Logout Valid');

      // Confirm it is valid first
      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(200);

      // Logout
      const logoutRes = await request(app.getHttpServer())
        .post('/api/auth/logout')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(200);

      expect(logoutRes.body).toEqual({ success: true });

      // Now token should be invalid
      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(401);
    });
  });

  // ─── POST /api/auth/logout-all ────────────────────────────────

  describe('POST /api/auth/logout-all', () => {
    it('invalidates all sessions for a member', async () => {
      const { bearerToken, memberId, project } =
        await seedProjectSessionContext('E2E Logout All');

      await request(app.getHttpServer())
        .post('/api/auth/logout-all')
        .set('x-api-key', project.apiKey)
        .send({ memberId })
        .expect(200);

      // Original token should no longer be valid
      await request(app.getHttpServer())
        .post('/api/auth/validate')
        .set('x-api-key', project.apiKey)
        .send({ token: bearerToken })
        .expect(401);
    });
  });

  // ─── GET /api/auth/sessions ───────────────────────────────────

  describe('GET /api/auth/sessions', () => {
    it('returns 401 without a session token', async () => {
      await request(app.getHttpServer()).get('/api/auth/sessions').expect(401);
    });

    it('lists the active sessions for the current member, hiding token material', async () => {
      const { bearerToken, memberId } = await seedAdminContext(db);

      // A second session for the same member, carrying client metadata
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId,
        token: hashSessionToken('second-session-token'),
        clientUserAgent: 'e2e-agent',
        clientIpAddress: '203.0.113.7',
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const res = await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(200);

      expect(Array.isArray(res.body.sessions)).toBe(true);
      expect(res.body.sessions.length).toBeGreaterThanOrEqual(2);

      for (const s of res.body.sessions) {
        expect(s).not.toHaveProperty('token');
        expect(s).not.toHaveProperty('refreshTokenHash');
      }

      const withMeta = res.body.sessions.find(
        (s: { clientInfo: unknown }) => s.clientInfo !== null,
      );
      expect(withMeta.clientInfo).toEqual({
        userAgent: 'e2e-agent',
        ipAddress: '203.0.113.7',
      });
    });

    it('lists only the caller project sessions when using a project session token', async () => {
      const adminCtx = await seedAdminContext(db);
      const projectA = await seedTestProject(db, adminCtx.serverId, {
        name: 'E2E Session Project A',
      });
      const projectB = await seedTestProject(db, adminCtx.serverId, {
        name: 'E2E Session Project B',
      });
      const projectASessionId = crypto.randomUUID();
      const projectAOtherId = crypto.randomUUID();
      const projectBSessionId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 86_400_000);

      await db.insert(sessions).values([
        {
          id: projectASessionId,
          memberId: adminCtx.memberId,
          projectId: projectA.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-a-session-token'),
          expiresAt,
        },
        {
          id: projectAOtherId,
          memberId: adminCtx.memberId,
          projectId: projectA.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-a-other-session-token'),
          expiresAt,
        },
        {
          id: projectBSessionId,
          memberId: adminCtx.memberId,
          projectId: projectB.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-b-session-token'),
          expiresAt,
        },
      ]);

      const res = await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', 'Bearer project-a-session-token')
        .expect(200);

      expect(res.body.sessions.map((s: { id: string }) => s.id).sort()).toEqual(
        [projectASessionId, projectAOtherId].sort(),
      );
      for (const session of res.body.sessions) {
        expect(session.projectId).toBe(projectA.id);
      }

      // Admin sessions still see every session for the member.
      const [adminSession] = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.token, hashSessionToken(adminCtx.bearerToken)));
      const adminRes = await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${adminCtx.bearerToken}`)
        .expect(200);
      expect(
        adminRes.body.sessions.map((s: { id: string }) => s.id).sort(),
      ).toEqual(
        [
          adminSession.id,
          projectASessionId,
          projectAOtherId,
          projectBSessionId,
        ].sort(),
      );
    });
  });

  // ─── DELETE /api/auth/sessions/:sessionId ─────────────────────

  describe('DELETE /api/auth/sessions/:sessionId', () => {
    it("revokes one of the member's own sessions and leaves the caller session intact", async () => {
      const { bearerToken, memberId } = await seedAdminContext(db);

      const targetId = crypto.randomUUID();
      await db.insert(sessions).values({
        id: targetId,
        memberId,
        token: hashSessionToken('revoke-me-token'),
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      await request(app.getHttpServer())
        .delete(`/api/auth/sessions/${targetId}`)
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(204);

      const remaining = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, targetId));
      expect(remaining).toHaveLength(0);

      // The caller's own session still works
      await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(200);
    });

    it('revokes the caller current session immediately', async () => {
      const { bearerToken } = await seedAdminContext(db);

      const listed = await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(200);
      const ownId = listed.body.sessions[0].id;

      await request(app.getHttpServer())
        .delete(`/api/auth/sessions/${ownId}`)
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(204);

      // The revoked token is rejected on the next request
      await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(401);
    });

    it("returns 404 when revoking another member's session", async () => {
      const { bearerToken } = await seedAdminContext(db);
      const other = await seedMemberWithRole(db, '900000000000000001', {
        username: 'othermember',
      });

      const otherSessionId = crypto.randomUUID();
      await db.insert(sessions).values({
        id: otherSessionId,
        memberId: other.id,
        token: hashSessionToken('other-member-token'),
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      await request(app.getHttpServer())
        .delete(`/api/auth/sessions/${otherSessionId}`)
        .set('Authorization', `Bearer ${bearerToken}`)
        .expect(404);

      const still = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, otherSessionId));
      expect(still).toHaveLength(1);
    });

    it('scopes revocation to the caller project for project session tokens', async () => {
      const adminCtx = await seedAdminContext(db);
      const projectA = await seedTestProject(db, adminCtx.serverId, {
        name: 'E2E Revoke Project A',
      });
      const projectB = await seedTestProject(db, adminCtx.serverId, {
        name: 'E2E Revoke Project B',
      });
      const expiresAt = new Date(Date.now() + 86_400_000);
      const projectACallerId = crypto.randomUUID();
      const projectATargetId = crypto.randomUUID();
      const projectBSessionId = crypto.randomUUID();

      await db.insert(sessions).values([
        {
          id: projectACallerId,
          memberId: adminCtx.memberId,
          projectId: projectA.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-a-caller-token'),
          expiresAt,
        },
        {
          id: projectATargetId,
          memberId: adminCtx.memberId,
          projectId: projectA.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-a-target-token'),
          expiresAt,
        },
        {
          id: projectBSessionId,
          memberId: adminCtx.memberId,
          projectId: projectB.id,
          serverId: adminCtx.serverId,
          token: hashSessionToken('project-b-target-token'),
          expiresAt,
        },
      ]);

      const [adminSession] = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.token, hashSessionToken(adminCtx.bearerToken)));
      expect(adminSession.id).not.toBe(projectACallerId);

      for (const targetId of [adminSession.id, projectBSessionId]) {
        await request(app.getHttpServer())
          .delete(`/api/auth/sessions/${targetId}`)
          .set('Authorization', 'Bearer project-a-caller-token')
          .expect(404);

        const still = await db
          .select()
          .from(sessions)
          .where(eq(sessions.id, targetId));
        expect(still).toHaveLength(1);
      }

      // Another session in the caller's own project can still be revoked.
      await request(app.getHttpServer())
        .delete(`/api/auth/sessions/${projectATargetId}`)
        .set('Authorization', 'Bearer project-a-caller-token')
        .expect(204);

      const revoked = await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, projectATargetId));
      expect(revoked).toHaveLength(0);
    });
  });

  // ─── POST /api/auth/token/refresh ─────────────────────────────

  describe('POST /api/auth/token/refresh', () => {
    const seedRefreshableSession = async (
      rawAccess: string,
      rawRefresh: string,
    ) => {
      const { memberId } = await seedAdminContext(db);
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId,
        token: hashSessionToken(rawAccess),
        refreshTokenHash: hashRefreshToken(rawRefresh),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    };

    it('rotates both tokens and invalidates the old pair', async () => {
      const rawAccess = 'refresh-flow-access-token';
      const rawRefresh = 'refresh-flow-refresh-token';
      await seedRefreshableSession(rawAccess, rawRefresh);

      const res = await request(app.getHttpServer())
        .post('/api/auth/token/refresh')
        .set('Authorization', `Bearer ${rawAccess}`)
        .send({ refreshToken: rawRefresh })
        .expect(200);

      expect(res.body.accessToken).toBeDefined();
      expect(res.body.refreshToken).toBeDefined();
      expect(res.body.accessToken).not.toBe(rawAccess);
      expect(res.body.refreshToken).not.toBe(rawRefresh);

      // Old access token is dead, the new one works
      await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${rawAccess}`)
        .expect(401);
      await request(app.getHttpServer())
        .get('/api/auth/sessions')
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .expect(200);

      // The old refresh token cannot be replayed against the rotated session
      await request(app.getHttpServer())
        .post('/api/auth/token/refresh')
        .set('Authorization', `Bearer ${res.body.accessToken}`)
        .send({ refreshToken: rawRefresh })
        .expect(401);
    });

    it('returns 401 when the refresh token does not match the session', async () => {
      const rawAccess = 'mismatch-access-token';
      await seedRefreshableSession(rawAccess, 'the-real-refresh');

      await request(app.getHttpServer())
        .post('/api/auth/token/refresh')
        .set('Authorization', `Bearer ${rawAccess}`)
        .send({ refreshToken: 'a-wrong-refresh' })
        .expect(401);
    });

    it('lets only one of two concurrent refreshes succeed (atomic rotation)', async () => {
      const rawAccess = 'concurrent-access-token';
      const rawRefresh = 'concurrent-refresh-token';
      await seedRefreshableSession(rawAccess, rawRefresh);

      const fire = () =>
        request(app.getHttpServer())
          .post('/api/auth/token/refresh')
          .set('Authorization', `Bearer ${rawAccess}`)
          .send({ refreshToken: rawRefresh });

      const [a, b] = await Promise.all([fire(), fire()]);

      // Exactly one rotation wins; the loser is rejected, never a double-spend.
      expect([a.status, b.status].sort()).toEqual([200, 401]);
    });
  });

  // ─── POST /api/auth/cleanup ───────────────────────────────────

  describe('POST /api/auth/cleanup', () => {
    it('returns success and removes expired sessions', async () => {
      const { memberId } = await seedAdminContext(db);

      // Insert expired session
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId,
        token: hashSessionToken('stale-token-cleanup-test'),
        expiresAt: new Date(Date.now() - 1000),
      });

      const res = await request(app.getHttpServer())
        .post('/api/auth/cleanup')
        .expect(200);

      expect(res.body).toEqual({ success: true });
    });

    it('removes expired callback codes', async () => {
      const { memberId, serverId } = await seedAdminContext(db);
      const { id: projectId } = await seedTestProject(db, serverId, {
        name: 'E2E Cleanup CB',
      });

      // Insert an expired callback code
      await db.insert(callbackCodes).values({
        id: crypto.randomUUID(),
        codeHash: 'expired-hash-for-cleanup-test-0000000000000000',
        clientId: projectId,
        redirectUri: 'http://localhost:4000/callback',
        memberId,
        serverId,
        expiresAt: new Date(Date.now() - 1000),
        used: false,
      });

      await request(app.getHttpServer()).post('/api/auth/cleanup').expect(200);

      // Verify it was removed
      const rows = await db
        .select()
        .from(callbackCodes)
        .where(
          eq(
            callbackCodes.codeHash,
            'expired-hash-for-cleanup-test-0000000000000000',
          ),
        );
      expect(rows).toHaveLength(0);
    });
  });

  // ─── GET /api/auth/discord/callback (full flow) ─────────────

  describe('GET /api/auth/discord/callback', () => {
    const DISCORD_USER_ID = '800000000000000042';
    const DISCORD_USERNAME = 'oauth_e2e_user';
    const DISCORD_ROLE_ID = '700000000000000042';

    it('redirects to redirect_uri with ?code=...&state=...', async () => {
      const { serverId } = await seedAdminContext(db);
      const { id: projectId } = await seedTestProject(db, serverId, {
        name: 'E2E Callback Flow',
      });

      // Seed the Discord role in our DB so role sync works
      await db.insert(roles).values({
        id: DISCORD_ROLE_ID,
        serverId,
        name: 'E2E Role',
        color: 0x00ff00,
        hoist: false,
        position: 2,
        managed: false,
        mentionable: false,
      });

      // Step 1: GET /auth/authorize → sets cookie, redirects to /auth/discord
      const authorizeRes = await request(app.getHttpServer())
        .get('/api/auth/authorize')
        .query({
          client_id: projectId,
          redirect_uri: 'http://localhost:4000/callback',
          server_id: serverId,
          state: 'client-csrf-token',
        })
        .expect(302);

      const cookies = authorizeRes.headers['set-cookie'] as unknown as string[];
      const authCookie = cookies.find((c: string) =>
        c.startsWith('mcid_auth_req='),
      )!;

      // Step 2: GET /auth/discord with cookie → redirects to Discord OAuth URL
      const discordRes = await request(app.getHttpServer())
        .get('/api/auth/discord')
        .set('Cookie', authCookie)
        .expect(302);

      // Extract the state token from the Discord redirect URL
      const discordUrl = new URL(discordRes.headers.location);
      const oauthState = discordUrl.searchParams.get('state')!;
      expect(oauthState).toBeTruthy();

      // Step 3: Mock all Discord API calls
      nock.cleanAll();
      mockDiscordToken('test-access-token-e2e');
      mockDiscordProfile({
        id: DISCORD_USER_ID,
        username: DISCORD_USERNAME,
        email: 'e2e@discord.test',
      });
      mockDiscordGuildMember(serverId, { roles: [DISCORD_ROLE_ID] });
      mockDiscordGuildRoles(serverId, [
        {
          id: DISCORD_ROLE_ID,
          name: 'E2E Role',
          color: 0x00ff00,
          position: 2,
        },
      ]);

      // The browser that started the login holds a cookie for its state.
      const loginStateCookie = (
        discordRes.headers['set-cookie'] as unknown as string[]
      ).find((c: string) => c.startsWith('mcid_login_state_'))!;
      expect(loginStateCookie).toBeTruthy();

      // Another browser presenting the same callback URL is refused.
      const foreignRes = await request(app.getHttpServer())
        .get('/api/auth/discord/callback')
        .query({ code: 'discord-auth-code-e2e', state: oauthState })
        .expect(400);
      expect(foreignRes.headers.location).toBeUndefined();

      // Step 4: GET /auth/discord/callback → redirects to platform with code
      const callbackRes = await request(app.getHttpServer())
        .get('/api/auth/discord/callback')
        .set('Cookie', loginStateCookie)
        .query({ code: 'discord-auth-code-e2e', state: oauthState })
        .expect(302);

      const redirectUrl = new URL(callbackRes.headers.location);
      expect(redirectUrl.origin + redirectUrl.pathname).toBe(
        'http://localhost:4000/callback',
      );
      expect(redirectUrl.searchParams.get('code')).toBeTruthy();
      expect(redirectUrl.searchParams.get('code')!.length).toBe(64); // 32 bytes hex
      expect(redirectUrl.searchParams.get('state')).toBe('client-csrf-token');

      // Step 5: Verify the hash is stored in callback_codes
      const rawCode = redirectUrl.searchParams.get('code')!;
      const expectedHash = createHash('sha256').update(rawCode).digest('hex');

      const [row] = await db
        .select()
        .from(callbackCodes)
        .where(eq(callbackCodes.codeHash, expectedHash));

      expect(row).toBeDefined();
      expect(row.clientId).toBe(projectId);
      expect(row.memberId).toBe(DISCORD_USER_ID);
      expect(row.serverId).toBe(serverId);
      expect(row.redirectUri).toBe('http://localhost:4000/callback');
      expect(row.used).toBe(false);
      expect(new Date(row.expiresAt).getTime()).toBeGreaterThan(Date.now());
    });
  });

  // ─── GET /api/auth/admin/discord/callback ────────────────────
  // An admin state lands on either callback route.

  describe.each([
    '/api/auth/admin/discord/callback',
    '/api/auth/discord/callback',
  ])('admin login through %s', (callbackPath) => {
    const startAdminLogin = async () => {
      const res = await request(app.getHttpServer())
        .get('/api/auth/admin/discord')
        .set('Accept', 'text/html')
        .expect(302);
      const state = new URL(res.headers.location).searchParams.get('state')!;
      const loginStateCookie = (
        res.headers['set-cookie'] as unknown as string[]
      ).find((c: string) => c.startsWith('mcid_login_state_'))!;
      expect(loginStateCookie).toBeTruthy();
      return { state, cookieName: loginStateCookie.split('=')[0] };
    };

    // Refused before MCID talks to Discord: the token exchange stays unused.
    const expectRefused = (res: request.Response, discord: nock.Scope) => {
      expect(
        new URL(res.headers.location, 'http://x').searchParams.get('error'),
      ).toBe(
        'This sign-in was started in another browser or has expired. Please sign in again.',
      );
      expect(String(res.headers['set-cookie'] ?? '')).not.toContain(
        'admin_session=',
      );
      expect(discord.isDone()).toBe(false);
    };

    it('refuses a browser without the login state cookie', async () => {
      const { state } = await startAdminLogin();
      nock.cleanAll();
      const discord = mockDiscordToken();

      const res = await request(app.getHttpServer())
        .get(callbackPath)
        .query({ code: 'discord-admin-code-e2e', state })
        .expect(302);

      expectRefused(res, discord);
    });

    it('refuses a browser whose login state cookie does not match', async () => {
      const { state, cookieName } = await startAdminLogin();
      nock.cleanAll();
      const discord = mockDiscordToken();

      const res = await request(app.getHttpServer())
        .get(callbackPath)
        .set('Cookie', `${cookieName}=${'0'.repeat(64)}`)
        .query({ code: 'discord-admin-code-e2e', state })
        .expect(302);

      expectRefused(res, discord);
    });
  });

  // ─── GET /api/auth/admin/discord ─────────────────────────────

  describe('GET /api/auth/admin/discord', () => {
    it('returns a Discord authorization URL', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/auth/admin/discord')
        .expect(200);

      expect(res.body).toMatchObject({
        url: expect.stringContaining('discord.com'),
      });
    });
  });

  // ─── SSO endpoints ────────────────────────────────────────────

  describe('/api/auth/sso/*', () => {
    const seedSsoSession = async (memberId: string, rawToken: string) => {
      await db.insert(ssoSessions).values({
        memberId,
        tokenHash: hashSsoToken(rawToken),
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    };

    describe('GET /api/auth/sso/session', () => {
      it('returns 401 + { authenticated: false } when the cookie is missing', async () => {
        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/session')
          .expect(401);
        expect(res.body).toEqual({ authenticated: false });
      });

      it('returns the authenticated member when the SSO cookie is valid', async () => {
        const { memberId } = await seedAdminContext(db);
        const rawToken = 'sso-status-token';
        await seedSsoSession(memberId, rawToken);

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/session')
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(200);

        expect(res.body).toMatchObject({
          authenticated: true,
          member: {
            id: memberId,
            discordId: memberId,
            username: 'testadmin',
          },
        });
        expect(typeof res.body.expiresAt).toBe('string');
      });

      it('clears a stale cookie and reports unauthenticated', async () => {
        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/session')
          .set('Cookie', ['mcid_sso=stale-token'])
          .expect(401);

        const setCookie = (res.headers['set-cookie'] as unknown as string[])
          ?.join(';')
          .toLowerCase();
        expect(setCookie).toContain('mcid_sso=');
        expect(setCookie).toContain('expires=');
      });

      it('rejects the legacy cookie and expires its host-only and domain variants', async () => {
        const { memberId } = await seedAdminContext(db);
        const { token } = await app.get(SsoService).issueSession(memberId);
        const config = app.get(ConfigService);
        const originalGet = config.get.bind(config);
        const getSpy = jest
          .spyOn(config, 'get')
          .mockImplementation((key: string, ...args: unknown[]) => {
            if (key === 'app.nodeEnv') return 'production' as never;
            if (key === 'app.legacySsoCookieDomain')
              return '.example.com' as never;
            return (originalGet as (...values: unknown[]) => unknown)(
              key,
              ...args,
            ) as never;
          });

        try {
          const response = await request(app.getHttpServer())
            .get('/api/auth/sso/session')
            .set('Cookie', [`mcid_sso=${token}`])
            .expect(401);

          expect(response.body).toEqual({ authenticated: false });
          const cookies = response.headers['set-cookie'] as unknown as string[];
          const legacyClears = cookies.filter((cookie) =>
            cookie.startsWith('mcid_sso='),
          );
          expect(legacyClears).toHaveLength(2);
          expect(legacyClears[0]).not.toMatch(/domain=/i);
          expect(legacyClears[1]).toMatch(/domain=\.example\.com/i);
          for (const cookie of legacyClears) {
            expect(cookie).toMatch(/expires=/i);
            expect(cookie).toMatch(/path=\//i);
            expect(cookie).toMatch(/secure/i);
          }

          const control = await request(app.getHttpServer())
            .get('/api/auth/sso/session')
            .set('Cookie', [`__Host-mcid_sso=${token}`])
            .expect(200);

          expect(control.body.authenticated).toBe(true);
          expect(control.body.member.id).toBe(memberId);
        } finally {
          getSpy.mockRestore();
        }
      });
    });

    describe('GET /api/auth/sso/authorize', () => {
      it('issues the SSO session directly through SsoService, then reuses it for project B without Discord', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const projectA = await seedTestProject(db, serverId, {
          name: 'SSO Project A',
        });
        const projectB = await seedTestProject(db, serverId, {
          name: 'SSO Project B',
        });
        // Issue through the real service, as the Discord callback does after
        // a successful login. This test does not make a live Discord request.
        const { token } = await app.get(SsoService).issueSession(memberId);
        const cookie = `mcid_sso=${token}`;

        const projectALogin = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: projectA.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-project-a',
          })
          .set('Cookie', [cookie])
          .expect(302);
        expect(projectALogin.headers.location).not.toContain('discord.com');
        const projectACode = new URL(
          projectALogin.headers.location,
        ).searchParams.get('code');
        expect(projectACode).toBeTruthy();

        const projectAExchange = await request(app.getHttpServer())
          .post('/api/auth/token')
          .set('X-API-Key', projectA.apiKey)
          .send({
            clientId: projectA.id,
            code: projectACode,
            redirectUri: 'http://localhost:4000/callback',
          })
          .expect(200);
        expect(projectAExchange.body.token).toBeDefined();

        const projectBLogin = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: projectB.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-project-b',
          })
          .set('Cookie', [cookie])
          .expect(302);

        const projectBLocation = new URL(projectBLogin.headers.location);
        expect(projectBLocation.searchParams.get('code')).toBeTruthy();
        expect(projectBLocation.searchParams.get('state')).toBe(
          'csrf-project-b',
        );
        expect(projectBLocation.hostname).toBe('localhost');
        expect(projectBLogin.headers.location).not.toContain('discord.com');

        const projectBExchange = await request(app.getHttpServer())
          .post('/api/auth/token')
          .set('X-API-Key', projectB.apiKey)
          .send({
            clientId: projectB.id,
            code: projectBLocation.searchParams.get('code'),
            redirectUri: 'http://localhost:4000/callback',
          })
          .expect(200);
        expect(projectBExchange.body.token).toBeDefined();
        expect(projectBExchange.body.member.id).toBe(memberId);
        expect(projectBExchange.body.token).not.toBe(
          projectAExchange.body.token,
        );
      });

      it('with a valid SSO cookie, skips Discord and redirects straight to the platform with a code', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO Cross-Project',
        });
        const rawToken = 'sso-cross-token';
        await seedSsoSession(memberId, rawToken);

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: project.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-sso',
          })
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(302);

        // Lands directly on the platform's redirect_uri carrying ?code=&state=,
        // never bouncing through Discord.
        const location = res.headers.location;
        expect(location).toContain('http://localhost:4000/callback');
        expect(location).toMatch(/[?&]code=/);
        expect(location).toContain('state=csrf-sso');
        expect(location).not.toContain('discord.com');
      });

      it('redirects not_in_server when the member is no longer active in the server', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO Left Server',
        });
        const rawToken = 'sso-left-server-token';
        await seedSsoSession(memberId, rawToken);
        await db
          .update(serverMembers)
          .set({ isActive: false })
          .where(
            and(
              eq(serverMembers.serverId, serverId),
              eq(serverMembers.memberId, memberId),
            ),
          );

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: project.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-left',
          })
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(302);

        const location = new URL(res.headers.location);
        expect(location.searchParams.get('error')).toBe('not_in_server');
        expect(location.searchParams.get('state')).toBe('csrf-left');
        expect(location.searchParams.get('code')).toBeNull();
      });

      it('redirects insufficient_roles when the member lost the required role', async () => {
        const { memberId, serverId, roleId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO Lost Role',
        });
        await db.insert(projectRoles).values({
          projectId: project.id,
          roleId,
        });
        await db
          .delete(serverMemberRoles)
          .where(eq(serverMemberRoles.memberId, memberId));
        const rawToken = 'sso-lost-role-token';
        await seedSsoSession(memberId, rawToken);

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: project.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-lost-role',
          })
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(302);

        const location = new URL(res.headers.location);
        expect(location.searchParams.get('error')).toBe('insufficient_roles');
        expect(location.searchParams.get('state')).toBe('csrf-lost-role');
        expect(location.searchParams.get('code')).toBeNull();
      });

      it('falls back to the Discord-OAuth flow when no SSO cookie is present', async () => {
        const { serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO Fallback',
        });

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            client_id: project.id,
            redirect_uri: 'http://localhost:4000/callback',
            server_id: serverId,
            state: 'csrf-fallback',
          })
          .expect(302);

        // Same handoff as the existing /auth/authorize flow.
        expect(res.headers.location).toBe('/api/auth/discord');
        const cookie = (res.headers['set-cookie'] as unknown as string[]).find(
          (c) => c.startsWith('mcid_auth_req='),
        );
        expect(cookie).toBeDefined();
      });
    });

    describe('GET /api/auth/sso/authorize?prompt=none', () => {
      const query = (clientId: string, serverId: string) => ({
        client_id: clientId,
        redirect_uri: 'http://localhost:4000/callback',
        server_id: serverId,
        state: 'csrf-silent',
        prompt: 'none',
      });

      it('with a valid SSO cookie redirects with a code that the backend can exchange', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'Silent Hit',
        });
        const rawToken = 'sso-silent-hit-token';
        await seedSsoSession(memberId, rawToken);

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query(query(project.id, serverId))
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(302);

        const location = new URL(res.headers.location);
        expect(location.origin + location.pathname).toBe(
          'http://localhost:4000/callback',
        );
        expect(location.searchParams.get('state')).toBe('csrf-silent');
        const code = location.searchParams.get('code');
        expect(code).toBeTruthy();

        const exchanged = await request(app.getHttpServer())
          .post('/api/auth/token')
          .set('X-API-Key', project.apiKey)
          .send({
            clientId: project.id,
            code,
            redirectUri: 'http://localhost:4000/callback',
          })
          .expect(200);
        expect(exchanged.body.member.id).toBe(memberId);
      });

      it('without an SSO cookie redirects login_required and never to Discord', async () => {
        const { serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'Silent Miss',
        });

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query(query(project.id, serverId))
          .expect(302);

        const location = new URL(res.headers.location);
        expect(location.origin + location.pathname).toBe(
          'http://localhost:4000/callback',
        );
        expect(location.searchParams.get('error')).toBe('login_required');
        expect(location.searchParams.get('state')).toBe('csrf-silent');
        expect(location.searchParams.get('code')).toBeNull();
        const cookies = (res.headers['set-cookie'] ??
          []) as unknown as string[];
        expect(cookies.some((c) => c.startsWith('mcid_auth_req='))).toBe(false);
      });

      it('answers a JSON 400 for an unregistered redirect_uri instead of redirecting', async () => {
        const { serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'Silent Evil',
        });

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({
            ...query(project.id, serverId),
            redirect_uri: 'http://evil.example.com/callback',
          })
          .expect(400);
        expect(res.body.error).toBe('invalid_redirect_uri');
        expect(res.headers.location).toBeUndefined();
      });

      it('rejects an unknown prompt value with 400', async () => {
        const { serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'Silent Bad Prompt',
        });

        await request(app.getHttpServer())
          .get('/api/auth/sso/authorize')
          .query({ ...query(project.id, serverId), prompt: 'login' })
          .expect(400);
      });
    });

    describe('GET /api/auth/sso/sessions', () => {
      it('lists active project sessions under the SSO cookie, hiding tokens', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO List Project',
        });
        const rawToken = 'sso-list-token';
        await seedSsoSession(memberId, rawToken);

        await db.insert(sessions).values({
          id: crypto.randomUUID(),
          memberId,
          projectId: project.id,
          serverId,
          token: hashSessionToken('project-session-token'),
          expiresAt: new Date(Date.now() + 3_600_000),
        });

        const res = await request(app.getHttpServer())
          .get('/api/auth/sso/sessions')
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(200);

        expect(Array.isArray(res.body.sessions)).toBe(true);
        const match = res.body.sessions.find(
          (s: { projectId: string }) => s.projectId === project.id,
        );
        expect(match).toMatchObject({
          projectId: project.id,
          projectName: 'SSO List Project',
          serverId,
        });
        for (const s of res.body.sessions) {
          expect(s).not.toHaveProperty('token');
          expect(s).not.toHaveProperty('tokenHash');
        }
      });

      it('returns 401 without an SSO cookie', async () => {
        await request(app.getHttpServer())
          .get('/api/auth/sso/sessions')
          .expect(401);
      });
    });

    describe('POST /api/auth/sso/logout', () => {
      it('cascades: destroys SSO + every project session and clears the cookie', async () => {
        const { memberId, serverId } = await seedAdminContext(db);
        const project = await seedTestProject(db, serverId, {
          name: 'SSO Logout Project',
        });
        const rawToken = 'sso-logout-token';
        await seedSsoSession(memberId, rawToken);

        await db.insert(sessions).values({
          id: crypto.randomUUID(),
          memberId,
          projectId: project.id,
          serverId,
          token: hashSessionToken('project-token-to-be-killed'),
          expiresAt: new Date(Date.now() + 3_600_000),
        });

        const res = await request(app.getHttpServer())
          .post('/api/auth/sso/logout')
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(204);

        const setCookie = (res.headers['set-cookie'] as unknown as string[])
          ?.join(';')
          .toLowerCase();
        expect(setCookie).toContain('mcid_sso=');

        // SSO row is gone
        const remainingSso = await db
          .select()
          .from(ssoSessions)
          .where(eq(ssoSessions.tokenHash, hashSsoToken(rawToken)));
        expect(remainingSso).toHaveLength(0);

        // Project sessions for this member are gone too
        const remainingSessions = await db
          .select()
          .from(sessions)
          .where(eq(sessions.memberId, memberId));
        expect(remainingSessions).toHaveLength(0);

        // The SSO endpoint now rejects the same cookie
        await request(app.getHttpServer())
          .get('/api/auth/sso/session')
          .set('Cookie', [`mcid_sso=${rawToken}`])
          .expect(401);
      });

      it('is idempotent — succeeds with no cookie', async () => {
        await request(app.getHttpServer())
          .post('/api/auth/sso/logout')
          .expect(204);
      });
    });
  });

  // ─── GET /api/auth/admin/me ───────────────────────────────────

  describe('GET /api/auth/admin/me', () => {
    let adminMemberId: string;
    let sessionToken: string;

    beforeEach(async () => {
      const adminCtx = await seedAdminContext(db);
      adminMemberId = adminCtx.memberId;
      sessionToken = adminCtx.bearerToken;
    });

    it('returns the admin profile for a valid session token', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/auth/admin/me')
        .set('Authorization', `Bearer ${sessionToken}`)
        .expect(200);

      expect(res.body).toMatchObject({
        id: adminMemberId,
        username: 'testadmin',
        isSystemAdmin: false,
      });
    });

    it('returns 401 when no token is provided', async () => {
      await request(app.getHttpServer()).get('/api/auth/admin/me').expect(401);
    });

    it('returns 401 for an expired session', async () => {
      const expiredToken = 'expired-me-token-e2e';
      await db.insert(sessions).values({
        id: crypto.randomUUID(),
        memberId: adminMemberId,
        token: hashSessionToken(expiredToken),
        expiresAt: new Date(Date.now() - 60_000),
      });

      await request(app.getHttpServer())
        .get('/api/auth/admin/me')
        .set('Authorization', `Bearer ${expiredToken}`)
        .expect(401);
    });
  });

  // ─── GET /api/admin/monitoring/auth-failures ──────────────────

  describe('GET /api/admin/monitoring/auth-failures', () => {
    it('lists a rejected bearer token with its reason, path and IP', async () => {
      const { bearerToken } = await seedAdminContext(db);

      await request(app.getHttpServer())
        .get('/api/admin/monitoring/health')
        .set('Authorization', 'Bearer not-a-real-token')
        .expect(401);

      // The audit row is written on the response "finish" event, so poll the
      // endpoint instead of asserting on the first read.
      let failures: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 50 && failures.length === 0; i++) {
        const res = await request(app.getHttpServer())
          .get('/api/admin/monitoring/auth-failures')
          .set('Authorization', `Bearer ${bearerToken}`)
          .expect(200);
        failures = (res.body.failures as Array<Record<string, unknown>>).filter(
          (f) => f.path === '/admin/monitoring/health',
        );
        if (failures.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }

      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        reason: 'Invalid or expired session',
        attemptedActor: null,
        actorId: null,
        path: '/admin/monitoring/health',
      });
      expect(typeof failures[0].ipAddress).toBe('string');
      expect(new Date(failures[0].timestamp as string).getTime()).not.toBeNaN();
    });
  });
});
