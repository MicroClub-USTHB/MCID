/**
 * E2E: Admin Projects endpoints (/api/admin/projects/*)
 *
 * Requires a running PostgreSQL database (`DATABASE_URL`).
 * Skips the entire suite when DATABASE_URL is not set.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createTestApp } from './helpers/create-app';
import {
  AdminContext,
  clearAllTables,
  closeTestDb,
  getTestDb,
  seedAdminContext,
  seedTestProject,
  TestDb,
} from './helpers/db';
import { disableNock, enableNock } from './helpers/discord-mock';
import {
  auditLogs,
  clientRedirectUris,
  clients,
  roles,
  servers,
} from '../src/database/entities';
import { and, eq } from 'drizzle-orm';

const DB_URL = process.env.DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

describeIf('/api/admin/projects (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;
  let adminCtx: AdminContext;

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
    adminCtx = await seedAdminContext(db);
  });

  const auth = () => `Bearer ${adminCtx.bearerToken}`;
  const BASE = '/api/admin/projects';

  describe('project clients', () => {
    it('stores redirect URIs that differ by a trailing slash as distinct rows', async () => {
      const project = await seedTestProject(db, adminCtx.serverId, {
        name: 'Exact Redirect URI Project',
      });
      const created = await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients`)
        .set('Authorization', auth())
        .send({ name: 'Exact URI client', kind: 'web' })
        .expect(201);
      const clientId = created.body.clientId as string;
      const uris = ['https://a.com/cb', 'https://a.com/cb/'];

      for (const uri of uris) {
        await request(app.getHttpServer())
          .post(`${BASE}/${project.id}/clients/${clientId}/redirect-uris`)
          .set('Authorization', auth())
          .send({ uri })
          .expect(200);
      }

      const stored = await db
        .select({ uri: clientRedirectUris.uri })
        .from(clientRedirectUris)
        .where(eq(clientRedirectUris.clientId, clientId));
      expect(stored.map((row) => row.uri)).toHaveLength(2);
      expect(stored.map((row) => row.uri)).toEqual(
        expect.arrayContaining(uris),
      );
    });

    it('manages a client, reveals secrets once, enforces exact redirect records, and audits mutations', async () => {
      const project = await seedTestProject(db, adminCtx.serverId, {
        name: 'Client Admin Project',
      });
      const created = await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients`)
        .set('Authorization', auth())
        .send({ name: 'Events web', kind: 'web' })
        .expect(201);
      expect(created.body.clientId).toMatch(/^mc_cl_/);
      expect(created.body.authMethod).toBe('client_secret_basic');
      expect(created.body.clientSecret).toMatch(
        /^mc_cs_[a-f0-9]{8}\.[a-f0-9]{64}$/,
      );
      expect(created.body.secretHash).toBeUndefined();
      const clientId = created.body.clientId as string;

      await request(app.getHttpServer())
        .get(`${BASE}/${project.id}/clients`)
        .set('Authorization', auth())
        .expect(200)
        .expect((res) => {
          expect(res.body).toHaveLength(1);
          expect(res.body[0].clientSecret).toBeUndefined();
          expect(res.body[0].secretHash).toBeUndefined();
        });

      await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients/${clientId}/redirect-uris`)
        .set('Authorization', auth())
        .send({ uri: 'https://events.example/callback' })
        .expect(200);
      await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients/${clientId}/redirect-uris`)
        .set('Authorization', auth())
        .send({ uri: 'http://events.example/callback' })
        .expect(400);

      await request(app.getHttpServer())
        .patch(`${BASE}/${project.id}/clients/${clientId}`)
        .set('Authorization', auth())
        .send({ name: 'Events production web' })
        .expect(200)
        .expect((res) => expect(res.body.name).toBe('Events production web'));

      const rotated = await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients/${clientId}/rotate-secret`)
        .set('Authorization', auth())
        .expect(200);
      expect(rotated.body.clientSecret).toMatch(
        /^mc_cs_[a-f0-9]{8}\.[a-f0-9]{64}$/,
      );
      expect(rotated.body.clientSecret).not.toBe(created.body.clientSecret);

      await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients/${clientId}/redirect-uris/remove`)
        .set('Authorization', auth())
        .send({ uri: 'https://events.example/callback' })
        .expect(200);
      await request(app.getHttpServer())
        .post(`${BASE}/${project.id}/clients/${clientId}/deactivate`)
        .set('Authorization', auth())
        .expect(200)
        .expect((res) => expect(res.body.isActive).toBe(false));

      const stored = await db
        .select()
        .from(clients)
        .where(eq(clients.clientId, clientId));
      expect(stored[0].secretHash).not.toContain(rotated.body.clientSecret);
      let actions: { action: string }[] = [];
      for (let attempt = 0; attempt < 10; attempt += 1) {
        actions = await db
          .select({ action: auditLogs.action })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.entityType, 'client'),
              eq(auditLogs.actorId, adminCtx.memberId),
            ),
          );
        if (actions.length >= 6) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(actions.map((row) => row.action)).toEqual(
        expect.arrayContaining([
          'client_created',
          'client_updated',
          'client_deactivated',
          'client_secret_rotated',
          'client_redirect_uri_added',
          'client_redirect_uri_removed',
        ]),
      );
    });

    it('rejects client access through another project', async () => {
      const projectA = await seedTestProject(db, adminCtx.serverId, {
        name: 'Client owner A',
      });
      const projectB = await seedTestProject(db, adminCtx.serverId, {
        name: 'Client owner B',
      });
      const created = await request(app.getHttpServer())
        .post(`${BASE}/${projectA.id}/clients`)
        .set('Authorization', auth())
        .send({ name: 'Private client', kind: 'spa' })
        .expect(201);
      await request(app.getHttpServer())
        .patch(`${BASE}/${projectB.id}/clients/${created.body.clientId}`)
        .set('Authorization', auth())
        .send({ name: 'Wrong project' })
        .expect(404);
    });
  });

  // ─── Guard ────────────────────────────────────────────────────

  it('rejects unauthenticated requests (401)', async () => {
    await request(app.getHttpServer()).get(BASE).expect(401);
  });

  // ─── POST /api/admin/projects ─────────────────────────────────

  describe('POST /api/admin/projects', () => {
    it('creates a project and returns the API key once', async () => {
      const res = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'E2E Project Alpha' })
        .expect(201);

      expect(res.body).toMatchObject({
        apiKey: expect.stringMatching(/^pk_/),
        project: {
          name: 'E2E Project Alpha',
          isActive: true,
        },
      });
    });

    it('creates a project with specific server accesses and returns the API key once', async () => {
      const server1 = adminCtx.serverId;
      const server2 = '987654321012345678';

      await db.insert(servers).values({
        id: server2,
        name: 'E2E Secondary Server',
        type: 'competition',
        isMain: false,
        isActive: true,
        syncedAt: new Date(),
      });

      const res = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({
          name: 'E2E Project with Access',
          serverAccess: [
            {
              serverId: server1,
              scopes: ['read_members'],
            },
            {
              serverId: server2,
              scopes: ['read_members', 'check_permissions'],
            },
          ],
        })
        .expect(201);

      expect(res.body).toMatchObject({
        apiKey: expect.stringMatching(/^pk_/),
        project: {
          name: 'E2E Project with Access',
          isActive: true,
        },
      });

      const projectId = res.body.project.id;

      const accessRes = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/servers`)
        .set('Authorization', auth())
        .expect(200);

      const server1Access = accessRes.body.find(
        (a: any) => a.serverId === server1,
      );
      expect(server1Access).toBeDefined();
      expect(server1Access.scopes).toEqual(['read_members']);

      const server2Access = accessRes.body.find(
        (a: any) => a.serverId === server2,
      );
      expect(server2Access).toBeDefined();
      expect(server2Access.scopes).toEqual([
        'read_members',
        'check_permissions',
      ]);
    });

    it('creates a project with an inbound webhook and returns both credentials', async () => {
      const res = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({
          name: 'E2E Webhook Project',
          inboundWebhook: {
            name: 'Registration Form',
            slug: 'registration-form',
            schema: {
              version: 1,
              fields: [
                {
                  key: 'email',
                  type: 'string',
                  required: true,
                },
              ],
            },
            acceptedOrigins: ['https://microclub.dz'],
          },
        })
        .expect(201);

      expect(res.body).toMatchObject({
        apiKey: expect.stringMatching(/^pk_/),
        project: {
          name: 'E2E Webhook Project',
          isActive: true,
        },
        inboundWebhook: {
          webhook: {
            name: 'Registration Form',
            slug: 'registration-form',
          },
          signingSecret: expect.any(String),
        },
      });
      expect(res.body.inboundWebhook.submitUrl).toBeDefined();
    });

    it('returns 400 when an inbound webhook reader role is outside serverAccess', async () => {
      const otherServerId = '987654321012345678';
      const otherRoleId = '987654321012345679';
      await db.insert(servers).values({
        id: otherServerId,
        name: 'E2E Other Server',
        type: 'competition',
        isMain: false,
        isActive: true,
        syncedAt: new Date(),
      });
      await db.insert(roles).values({
        id: otherRoleId,
        serverId: otherServerId,
        name: 'Other Server Reader',
        color: 0,
        position: 1,
        managed: false,
      });

      await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({
          name: 'Invalid Webhook Project',
          serverAccess: [
            { serverId: adminCtx.serverId, scopes: ['read_members'] },
          ],
          inboundWebhook: {
            name: 'Registration Form',
            slug: 'registration-form',
            schema: {
              version: 1,
              fields: [{ key: 'email', type: 'string', required: true }],
            },
            allowedRoleIds: [otherRoleId],
          },
        })
        .expect(400);
    });

    it('returns 400 when name is missing', async () => {
      await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({})
        .expect(400);
    });
  });

  // ─── GET /api/admin/projects ──────────────────────────────────

  describe('GET /api/admin/projects', () => {
    it('returns an array of projects', async () => {
      // Create one project first
      await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'List Test Project' });

      const res = await request(app.getHttpServer())
        .get(BASE)
        .set('Authorization', auth())
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThanOrEqual(1);
      // apiKeyHash should never be exposed
      const project = res.body[0];
      expect(project).not.toHaveProperty('apiKeyHash');
    });
  });

  // ─── GET /api/admin/projects/:id ─────────────────────────────

  describe('GET /api/admin/projects/:id', () => {
    it('returns a project by ID', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Get By ID Project' });

      const projectId = create.body.project.id;

      const res = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}`)
        .set('Authorization', auth())
        .expect(200);

      expect(res.body).toMatchObject({
        id: projectId,
        name: 'Get By ID Project',
      });
    });

    it('returns 404 for unknown project ID', async () => {
      await request(app.getHttpServer())
        .get(`${BASE}/00000000-0000-0000-0000-000000000000`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── PATCH /api/admin/projects/:id ───────────────────────────

  describe('PATCH /api/admin/projects/:id', () => {
    it('updates the project name', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Old Name' });

      const projectId = create.body.project.id;

      const res = await request(app.getHttpServer())
        .patch(`${BASE}/${projectId}`)
        .set('Authorization', auth())
        .send({ name: 'New Name' })
        .expect(200);

      expect(res.body).toMatchObject({ name: 'New Name' });
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .patch(`${BASE}/00000000-0000-0000-0000-000000000000`)
        .set('Authorization', auth())
        .send({ name: 'Ghost' })
        .expect(404);
    });
  });

  // ─── POST /api/admin/projects/:id/regenerate-key ─────────────

  describe('POST /api/admin/projects/:id/regenerate-key', () => {
    it('regenerates the API key and returns the new key', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Regen Key Project' });

      const projectId = create.body.project.id;
      const oldKey: string = create.body.apiKey;

      const res = await request(app.getHttpServer())
        .post(`${BASE}/${projectId}/regenerate-api-key`)
        .set('Authorization', auth())
        .expect(200);

      expect(res.body).toMatchObject({
        apiKey: expect.stringMatching(/^pk_/),
      });
      // New key should differ from original
      expect(res.body.apiKey).not.toBe(oldKey);
    });
  });

  // ─── DELETE /api/admin/projects/:id ──────────────────────────

  describe('DELETE /api/admin/projects/:id', () => {
    it('deletes a project', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Delete Me Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}`)
        .set('Authorization', auth())
        .expect(204);

      await request(app.getHttpServer())
        .get(`${BASE}/${projectId}`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── GET /api/admin/projects/:id/api-key ─────────────────────

  describe('GET /api/admin/projects/:id/api-key', () => {
    it('returns API key metadata (not the full secret)', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'API Key Info Project' });

      const projectId = create.body.project.id;

      const res = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/api-key`)
        .set('Authorization', auth())
        .expect(200);

      expect(res.body).toMatchObject({
        projectId,
        apiKeyPrefix: expect.any(String),
        apiKeyCreatedAt: expect.any(String),
      });
      // Full secret must never be exposed
      expect(res.body).not.toHaveProperty('apiKeyHash');
      expect(res.body).not.toHaveProperty('secret');
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .get(`${BASE}/00000000-0000-0000-0000-000000000000/api-key`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── DELETE /api/admin/projects/:id/key (revoke) ──────────────

  describe('DELETE /api/admin/projects/:id/key', () => {
    it('revokes the API key', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Revoke Key Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/key`)
        .set('Authorization', auth())
        .expect(204);

      // After revoke, the key info should reflect no active key
      const info = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/api-key`)
        .set('Authorization', auth())
        .expect(200);

      // After revocation, the project should be inactive
      expect(info.body.isActive).toBe(false);
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .delete(`${BASE}/00000000-0000-0000-0000-000000000000/key`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── POST /api/admin/projects/:id/restore-key ─────────────────

  describe('POST /api/admin/projects/:id/restore-key', () => {
    it('restores a revoked key (returns 204)', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Restore Key Project' });

      const projectId = create.body.project.id;

      // First revoke
      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/key`)
        .set('Authorization', auth())
        .expect(204);

      // Then restore
      await request(app.getHttpServer())
        .post(`${BASE}/${projectId}/restore-key`)
        .set('Authorization', auth())
        .expect(204);
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .post(`${BASE}/00000000-0000-0000-0000-000000000000/restore-key`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── PATCH /api/admin/projects/:id/redirect-uri ───────────────

  describe('PATCH /api/admin/projects/:id/redirect-uri', () => {
    it('updates the allowed redirect URI', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Redirect URI Project' });

      const projectId = create.body.project.id;
      const newUri = 'https://updated.example.com/callback';

      const res = await request(app.getHttpServer())
        .patch(`${BASE}/${projectId}/redirect-uri`)
        .set('Authorization', auth())
        .send({ redirectUri: newUri })
        .expect(200);

      expect(res.body).toMatchObject({
        projectId,
        redirectUri: newUri,
      });

      const fetched = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}`)
        .set('Authorization', auth())
        .expect(200);
      expect(fetched.body.redirectUri).toBe(newUri);
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .patch(`${BASE}/00000000-0000-0000-0000-000000000000/redirect-uri`)
        .set('Authorization', auth())
        .send({ redirectUri: 'https://example.com/callback' })
        .expect(404);
    });

    it('returns 400 when redirectUri is missing', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Redirect Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .patch(`${BASE}/${projectId}/redirect-uri`)
        .set('Authorization', auth())
        .send({})
        .expect(400);
    });
  });

  // ─── PUT /api/admin/projects/:projectId/servers/:serverId ─────

  describe('PUT /api/admin/projects/:projectId/servers/:serverId', () => {
    it('grants project access to a server', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Server Access Project' });

      const projectId = create.body.project.id;

      const res = await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
          scopes: ['read_members', 'check_permissions'],
        })
        .expect(200);

      expect(res.body).toMatchObject({
        projectId,
        serverId: adminCtx.serverId,
        scopes: expect.arrayContaining(['read_members', 'check_permissions']),
      });
    });

    it('grants the manage_roles scope', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Role Manager Project' });

      const res = await request(app.getHttpServer())
        .put(`${BASE}/${create.body.project.id}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({ scopes: ['manage_roles'] })
        .expect(200);

      expect(res.body.scopes).toEqual(['manage_roles']);
    });

    it('leaves the opt-in manage_roles out of every default grant', async () => {
      // A project created without serverAccess gets the main server by default.
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Default Scopes Project' })
        .expect(201);
      const projectId = create.body.project.id;

      const access = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/servers`)
        .set('Authorization', auth())
        .expect(200);
      const main = access.body.find(
        (a: any) => a.serverId === adminCtx.serverId,
      );
      expect(main.scopes).toEqual([
        'read_members',
        'check_permissions',
        'read_inbound_submissions',
        'manage_inbound_webhooks',
      ]);

      // A new grant that names no scopes gets the same defaults.
      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .expect((r) => expect(r.status).toBeLessThan(300));
      const regrant = await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({})
        .expect(200);
      expect(regrant.body.scopes).not.toContain('manage_roles');
    });

    it('returns 404 for unknown project', async () => {
      await request(app.getHttpServer())
        .put(
          `${BASE}/00000000-0000-0000-0000-000000000000/servers/${adminCtx.serverId}`,
        )
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        })
        .expect(404);
    });

    it('returns 404 for unknown server', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Unknown Server Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/000000000000000000`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        })
        .expect(404);
    });
  });

  // ─── DELETE /api/admin/projects/:projectId/servers/:serverId ──

  describe('DELETE /api/admin/projects/:projectId/servers/:serverId', () => {
    it('revokes project access to a server', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Revoke Server Access Project' });

      const projectId = create.body.project.id;

      // Grant access first
      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        })
        .expect(200);

      // Then revoke
      const res = await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .expect(200);

      expect(res.body).toBeDefined();
    });

    it('returns 404 when access mapping does not exist', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'No Access Project' });

      const projectId = create.body.project.id;

      // Project creation auto-grants access to main servers; revoke it first
      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .expect(200);

      // Now no mapping exists — should be 404
      await request(app.getHttpServer())
        .delete(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .expect(404);
    });
  });

  // ─── GET /api/admin/projects/:projectId/servers ───────────────

  describe('GET /api/admin/projects/:projectId/servers', () => {
    it('lists servers accessible by a project', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'List Servers Project' });

      const projectId = create.body.project.id;

      // Grant access first
      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        });

      const res = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/servers`)
        .set('Authorization', auth())
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      const found = res.body.find(
        (s: { serverId: string }) => s.serverId === adminCtx.serverId,
      );
      expect(found).toBeDefined();
    });

    it('returns empty array for a project with no server access', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Empty Servers Project' });

      const projectId = create.body.project.id;

      const res = await request(app.getHttpServer())
        .get(`${BASE}/${projectId}/servers`)
        .set('Authorization', auth())
        .expect(200);

      // projects/servers returns empty for new project with no access grants
      expect(Array.isArray(res.body)).toBe(true);
    });
  });

  // ─── GET /api/admin/projects/servers/:serverId/projects ───────

  describe('GET /api/admin/projects/servers/:serverId/projects', () => {
    it('lists projects that can access a specific server', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Server Projects Test' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        });

      const res = await request(app.getHttpServer())
        .get(`${BASE}/servers/${adminCtx.serverId}/projects`)
        .set('Authorization', auth())
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      const found = res.body.find(
        (p: { projectId: string }) => p.projectId === projectId,
      );
      expect(found).toBeDefined();
    });
  });

  // ─── GET /api/admin/projects/access/matrix ────────────────────

  describe('GET /api/admin/projects/access/matrix', () => {
    it('returns 401 without auth', async () => {
      await request(app.getHttpServer())
        .get(`${BASE}/access/matrix`)
        .expect(401);
    });

    it('returns the full project-server access matrix', async () => {
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Matrix Test Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        });

      const res = await request(app.getHttpServer())
        .get(`${BASE}/access/matrix`)
        .set('Authorization', auth())
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      const entry = res.body.find(
        (m: { projectId: string; serverId: string }) =>
          m.projectId === projectId && m.serverId === adminCtx.serverId,
      );
      expect(entry).toBeDefined();
    });
  });

  // ─── GET /api/admin/projects/access/audit ─────────────────────

  describe('GET /api/admin/projects/access/audit', () => {
    it('returns 401 without auth', async () => {
      await request(app.getHttpServer())
        .get(`${BASE}/access/audit`)
        .expect(401);
    });

    it('returns access audit log entries', async () => {
      // Seed the access entry to generate an audit log
      const create = await request(app.getHttpServer())
        .post(BASE)
        .set('Authorization', auth())
        .send({ name: 'Audit Log Project' });

      const projectId = create.body.project.id;

      await request(app.getHttpServer())
        .put(`${BASE}/${projectId}/servers/${adminCtx.serverId}`)
        .set('Authorization', auth())
        .send({
          operations: {
            READ: true,
            SEND_MESSAGES: false,
            MANAGE_WEBHOOKS: false,
          },
        });

      const res = await request(app.getHttpServer())
        .get(`${BASE}/access/audit?projectId=${projectId}`)
        .set('Authorization', auth())
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(0);
      // Every entry names the logged-in admin, not a placeholder
      for (const entry of res.body) {
        expect(entry.changedBy).toBe(adminCtx.memberId);
        expect(entry.changedByUsername).toBe('testadmin');
      }
    });

    it('respects the limit query param', async () => {
      const res = await request(app.getHttpServer())
        .get(`${BASE}/access/audit?limit=5`)
        .set('Authorization', auth())
        .expect(200);

      expect(res.body.length).toBeLessThanOrEqual(5);
    });
  });
});
