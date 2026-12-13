/**
 * E2E: project sessions end when the member loses access (issue #307).
 *
 * Covers both layers:
 *   - push revocation: the Discord sync handlers (`handleMemberRemove`,
 *     `handleMemberUpdate`) delete the sessions right away;
 *   - check on use: `/auth/validate`, `/auth/token/refresh` and
 *     `/auth/sso/authorize` refuse a member who no longer has access, even
 *     when no Discord event was received.
 *
 * Requires a running PostgreSQL database (`DATABASE_URL`). Skips the whole
 * suite when it is not set. The sync handlers are called with minimal
 * stand-ins for discord.js objects.
 */
import { INestApplication } from '@nestjs/common';
import { Collection } from 'discord.js';
import { and, eq } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { createTestApp } from './helpers/create-app';
import {
  AdminContext,
  MemberContext,
  ProjectFixture,
  clearAllTables,
  closeTestDb,
  getTestDb,
  seedAdminContext,
  seedNonRootMember,
  seedTestProject,
  TestDb,
} from './helpers/db';
import { disableNock, enableNock } from './helpers/discord-mock';
import {
  projectRoles,
  roles,
  serverMemberRoles,
  serverMembers,
  servers,
  sessions,
  ssoSessions,
} from '../src/database/entities';
import { hashSessionToken } from '../src/common/utils/session-token.util';
import { hashRefreshToken } from '../src/common/utils/refresh-token.util';
import { hashSsoToken } from '../src/common/utils/sso-token.util';
import { MemberSyncService } from '../src/modules/sync/services/member-sync.service';

const DB_URL = process.env.DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

const REDIRECT_URI = 'http://localhost:4000/callback';
const OTHER_SERVER_ID = '900000000000000002';
const REQUIRED_ROLE_ID = '700000000000000009';

describeIf('session revocation on access loss (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;
  let memberSync: MemberSyncService;
  let root: AdminContext;
  let dev: MemberContext;

  beforeAll(async () => {
    enableNock();
    db = getTestDb();
    app = await createTestApp();
    memberSync = app.get(MemberSyncService);
  });

  afterAll(async () => {
    disableNock();
    await closeTestDb();
    await app.close();
  });

  beforeEach(async () => {
    await clearAllTables(db);
    // Main server, a root admin, and `dev`: a non-root member of the main
    // server holding role `dev.roleId`.
    root = await seedAdminContext(db);
    dev = await seedNonRootMember(db, root.serverId);
  });

  const http = () => request(app.getHttpServer());

  // ── Fixtures ──────────────────────────────────────────────────────────

  /** A project session with a refresh token, as exchangeCodeForToken issues. */
  const seedProjectSession = async (
    memberId: string,
    projectId: string,
    serverId: string,
  ) => {
    const id = crypto.randomUUID();
    const accessToken = randomBytes(32).toString('hex');
    const refreshToken = randomBytes(32).toString('hex');
    await db.insert(sessions).values({
      id,
      memberId,
      projectId,
      serverId,
      token: hashSessionToken(accessToken),
      refreshTokenHash: hashRefreshToken(refreshToken),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return { id, accessToken, refreshToken };
  };

  const seedSsoSession = async (memberId: string) => {
    const rawToken = randomBytes(32).toString('hex');
    await db.insert(ssoSessions).values({
      memberId,
      tokenHash: hashSsoToken(rawToken),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return rawToken;
  };

  /** A role in the main server, held by `dev`, that a project can require. */
  const seedRequiredRoleHeldByDev = async () => {
    await db.insert(roles).values({
      id: REQUIRED_ROLE_ID,
      serverId: root.serverId,
      name: 'Required',
      color: 0,
      hoist: false,
      position: 3,
      managed: false,
      mentionable: false,
    });
    await db
      .insert(serverMemberRoles)
      .values({ memberId: dev.memberId, roleId: REQUIRED_ROLE_ID });
  };

  const requireRole = (project: ProjectFixture, roleId: string) =>
    db.insert(projectRoles).values({ projectId: project.id, roleId });

  /** A second, non-main server where `dev` is also an active member. */
  const seedOtherServer = async () => {
    await db.insert(servers).values({
      id: OTHER_SERVER_ID,
      name: 'Other Server',
      icon: null,
      isMain: false,
      isActive: true,
      type: 'club',
      syncedAt: new Date(),
    });
    await db.insert(serverMembers).values({
      serverId: OTHER_SERVER_ID,
      memberId: dev.memberId,
      joinedAt: new Date(),
    });
  };

  /** Minimal discord.js GuildMember stand-in for the sync handlers. */
  const guildMember = (serverId: string, roleIds: string[]) =>
    ({
      id: dev.memberId,
      nickname: null,
      joinedAt: new Date(),
      guild: { id: serverId },
      user: {
        id: dev.memberId,
        username: 'member2',
        globalName: 'Member 2',
        avatar: null,
        avatarURL: () => null,
      },
      roles: {
        cache: new Collection(roleIds.map((id) => [id, { id }])),
      },
    }) as any;

  const validate = (project: ProjectFixture, accessToken: string) =>
    http()
      .post('/api/auth/validate')
      .set('x-api-key', project.apiKey)
      .send({ token: accessToken });

  const refresh = (accessToken: string, refreshToken: string) =>
    http()
      .post('/api/auth/token/refresh')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ refreshToken });

  const sessionExists = async (id: string) =>
    (await db.select().from(sessions).where(eq(sessions.id, id))).length > 0;

  const projectSessionsOf = (memberId: string, serverId: string) =>
    db
      .select()
      .from(sessions)
      .where(
        and(eq(sessions.memberId, memberId), eq(sessions.serverId, serverId)),
      );

  // ── 5.1 Leaving the server ────────────────────────────────────────────

  describe('a member who leaves the server', () => {
    it('loses their project sessions and their SSO sessions (main server)', async () => {
      const project = await seedTestProject(db, root.serverId);
      const session = await seedProjectSession(
        dev.memberId,
        project.id,
        root.serverId,
      );
      await seedSsoSession(dev.memberId);

      await validate(project, session.accessToken).expect(200);

      await memberSync.handleMemberRemove(
        guildMember(root.serverId, [dev.roleId]),
      );

      await validate(project, session.accessToken).expect(401);
      expect(await sessionExists(session.id)).toBe(false);
      const sso = await db
        .select()
        .from(ssoSessions)
        .where(eq(ssoSessions.memberId, dev.memberId));
      expect(sso).toHaveLength(0);
    });

    it('is refused on validate even when the Discord event was missed', async () => {
      const project = await seedTestProject(db, root.serverId);
      const session = await seedProjectSession(
        dev.memberId,
        project.id,
        root.serverId,
      );
      // The bot was offline: only the membership flag changed.
      await db
        .update(serverMembers)
        .set({ isActive: false })
        .where(
          and(
            eq(serverMembers.serverId, root.serverId),
            eq(serverMembers.memberId, dev.memberId),
          ),
        );

      await validate(project, session.accessToken).expect(401);
      expect(await sessionExists(session.id)).toBe(false);
    });

    it('cannot refresh a session after the Discord event was missed', async () => {
      const project = await seedTestProject(db, root.serverId);
      const session = await seedProjectSession(
        dev.memberId,
        project.id,
        root.serverId,
      );
      await db
        .update(serverMembers)
        .set({ isActive: false })
        .where(
          and(
            eq(serverMembers.serverId, root.serverId),
            eq(serverMembers.memberId, dev.memberId),
          ),
        );

      await refresh(session.accessToken, session.refreshToken).expect(401);
      expect(await sessionExists(session.id)).toBe(false);
    });
  });

  // ── 5.2 Losing a required role ────────────────────────────────────────

  describe('a member who loses a required role', () => {
    it("loses only that project's sessions on that server", async () => {
      await seedRequiredRoleHeldByDev();
      await seedOtherServer();

      // Project A requires the role, project B requires nothing, project C
      // lives on another server.
      const projectA = await seedTestProject(db, root.serverId, {
        name: 'Requires role',
      });
      await requireRole(projectA, REQUIRED_ROLE_ID);
      const projectB = await seedTestProject(db, root.serverId, {
        name: 'Open to all',
      });
      const projectC = await seedTestProject(db, OTHER_SERVER_ID, {
        name: 'Other server',
      });

      const sessionA = await seedProjectSession(
        dev.memberId,
        projectA.id,
        root.serverId,
      );
      const sessionB = await seedProjectSession(
        dev.memberId,
        projectB.id,
        root.serverId,
      );
      const sessionC = await seedProjectSession(
        dev.memberId,
        projectC.id,
        OTHER_SERVER_ID,
      );

      await validate(projectA, sessionA.accessToken).expect(200);

      await memberSync.handleMemberUpdate(
        guildMember(root.serverId, [dev.roleId, REQUIRED_ROLE_ID]),
        guildMember(root.serverId, [dev.roleId]),
      );

      expect(await sessionExists(sessionA.id)).toBe(false);
      expect(await sessionExists(sessionB.id)).toBe(true);
      expect(await sessionExists(sessionC.id)).toBe(true);

      await validate(projectA, sessionA.accessToken).expect(401);
      await validate(projectB, sessionB.accessToken).expect(200);
      await validate(projectC, sessionC.accessToken).expect(200);
    });

    it('keeps every session when a role is only gained', async () => {
      await seedRequiredRoleHeldByDev();
      const project = await seedTestProject(db, root.serverId);
      await requireRole(project, REQUIRED_ROLE_ID);
      const session = await seedProjectSession(
        dev.memberId,
        project.id,
        root.serverId,
      );
      await db.insert(roles).values({
        id: '700000000000000010',
        serverId: root.serverId,
        name: 'New role',
        color: 0,
        hoist: false,
        position: 4,
        managed: false,
        mentionable: false,
      });

      await memberSync.handleMemberUpdate(
        guildMember(root.serverId, [dev.roleId, REQUIRED_ROLE_ID]),
        guildMember(root.serverId, [
          dev.roleId,
          REQUIRED_ROLE_ID,
          '700000000000000010',
        ]),
      );

      expect(await sessionExists(session.id)).toBe(true);
      await validate(project, session.accessToken).expect(200);
    });
  });

  // ── 5.3 Refresh racing a departure ────────────────────────────────────

  describe('refresh racing a departure', () => {
    it('never leaves a live session, whatever the interleaving', async () => {
      const project = await seedTestProject(db, root.serverId);

      for (let round = 0; round < 10; round++) {
        // Each round starts from an active member with one fresh session.
        await db
          .update(serverMembers)
          .set({ isActive: true })
          .where(
            and(
              eq(serverMembers.serverId, root.serverId),
              eq(serverMembers.memberId, dev.memberId),
            ),
          );
        const session = await seedProjectSession(
          dev.memberId,
          project.id,
          root.serverId,
        );

        const [refreshRes] = await Promise.all([
          refresh(session.accessToken, session.refreshToken),
          memberSync.handleMemberRemove(
            guildMember(root.serverId, [dev.roleId]),
          ),
        ]);

        // Either outcome of the race is fine for the caller...
        expect([200, 401]).toContain(refreshRes.status);
        // ...but no session may survive, rotated or not.
        expect(await projectSessionsOf(dev.memberId, root.serverId)).toEqual(
          [],
        );
        if (refreshRes.status === 200) {
          await validate(project, refreshRes.body.accessToken).expect(401);
        }
      }
    });
  });

  // ── 5.4 SSO with a departed member ────────────────────────────────────

  describe('SSO authorize for a departed member', () => {
    const ssoAuthorize = (
      project: ProjectFixture,
      serverId: string,
      ssoToken: string,
    ) =>
      http()
        .get('/api/auth/sso/authorize')
        .query({
          client_id: project.id,
          redirect_uri: REDIRECT_URI,
          server_id: serverId,
          state: 'csrf-sso',
        })
        .set('Cookie', [`mcid_sso=${ssoToken}`]);

    it('answers not_in_server, even for a project that requires no role', async () => {
      const project = await seedTestProject(db, root.serverId);
      const ssoToken = await seedSsoSession(dev.memberId);
      // The SSO session survived because the Discord event was missed.
      await db
        .update(serverMembers)
        .set({ isActive: false })
        .where(
          and(
            eq(serverMembers.serverId, root.serverId),
            eq(serverMembers.memberId, dev.memberId),
          ),
        );

      const res = await ssoAuthorize(project, root.serverId, ssoToken).expect(
        302,
      );

      const location = new URL(res.headers.location);
      expect(location.origin + location.pathname).toBe(REDIRECT_URI);
      expect(location.searchParams.get('error')).toBe('not_in_server');
      expect(location.searchParams.get('state')).toBe('csrf-sso');
      expect(location.searchParams.get('code')).toBeNull();
    });

    it('still issues a code to an active member', async () => {
      const project = await seedTestProject(db, root.serverId);
      const ssoToken = await seedSsoSession(dev.memberId);

      const res = await ssoAuthorize(project, root.serverId, ssoToken).expect(
        302,
      );

      const location = new URL(res.headers.location);
      expect(location.searchParams.get('code')).toBeTruthy();
      expect(location.searchParams.get('error')).toBeNull();
    });

    it('answers insufficient_roles when the required role is missing', async () => {
      const project = await seedTestProject(db, root.serverId);
      await seedRequiredRoleHeldByDev();
      await requireRole(project, REQUIRED_ROLE_ID);
      await db
        .delete(serverMemberRoles)
        .where(
          and(
            eq(serverMemberRoles.memberId, dev.memberId),
            eq(serverMemberRoles.roleId, REQUIRED_ROLE_ID),
          ),
        );
      const ssoToken = await seedSsoSession(dev.memberId);

      const res = await ssoAuthorize(project, root.serverId, ssoToken).expect(
        302,
      );

      const location = new URL(res.headers.location);
      expect(location.searchParams.get('error')).toBe('insufficient_roles');
      expect(location.searchParams.get('code')).toBeNull();
    });
  });
});
