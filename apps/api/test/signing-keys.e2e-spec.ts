import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLogs, signingKeys } from '../src/database/entities';
import { KeysService } from '../src/modules/keys/keys.service';
import { createTestApp } from './helpers/create-app';
import {
  AdminContext,
  clearAllTables,
  closeTestDb,
  getTestDb,
  seedAdminContext,
  seedNonRootMember,
  TestDb,
} from './helpers/db';

const describeIf = process.env.DATABASE_URL ? describe : describe.skip;

describeIf('signing keys, JWKS and discovery (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;
  let keys: KeysService;
  let admin: AdminContext;

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    db = getTestDb();
    app = await createTestApp();
    keys = app.get(KeysService);
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await clearAllTables(db);
    admin = await seedAdminContext(db);
  });

  describe('GET /api/oauth/jwks', () => {
    it('is public and empty before the first key exists', async () => {
      const res = await http().get('/api/oauth/jwks').expect(200);
      expect(res.body).toEqual({ keys: [] });
      expect(res.headers['cache-control']).toBe('public, max-age=300');
    });

    it('publishes the public half of each key, never the private one', async () => {
      const { created } = await keys.runSchedule();

      const res = await http().get('/api/oauth/jwks').expect(200);
      expect(res.body.keys).toHaveLength(1);
      expect(res.body.keys[0]).toEqual({
        kty: 'EC',
        crv: 'P-256',
        x: expect.any(String),
        y: expect.any(String),
        kid: created,
        alg: 'ES256',
        use: 'sig',
      });
      expect(JSON.stringify(res.body)).not.toMatch(/"d"|sealed|v1\./);
    });
  });

  describe('GET /api/.well-known/openid-configuration', () => {
    it('names the issuer and the JWKS, and nothing MCID does not serve yet', async () => {
      const res = await http()
        .get('/api/.well-known/openid-configuration')
        .expect(200);
      expect(Object.keys(res.body).sort()).toEqual(['issuer', 'jwks_uri']);
      expect(res.body.issuer).toMatch(/^https?:\/\/[^/]+\/api$/);
      expect(res.body.jwks_uri).toBe(`${res.body.issuer}/oauth/jwks`);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
    });
  });

  describe('the schedule', () => {
    it('creates one key when several instances run at once', async () => {
      // Open the pool's connections first: on cold connections the runs
      // start one after another and the race this test guards never happens.
      await Promise.all(Array.from({ length: 6 }, () => keys.jwks()));
      await Promise.all(Array.from({ length: 6 }, () => keys.runSchedule()));
      const rows = await db.select().from(signingKeys);
      expect(rows).toHaveLength(1);
    });

    it('stores the private key sealed, not in clear', async () => {
      await keys.runSchedule();
      const [row] = await db.select().from(signingKeys);
      expect(row.sealedPrivate).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
      expect(row.sealedPrivate).not.toContain('BEGIN');
      expect(row.publicJwk).not.toHaveProperty('d');
    });

    it('hands out a signer that verifies against the published key', async () => {
      await keys.runSchedule();
      const signer = await keys.getSigner();
      const res = await http().get('/api/oauth/jwks').expect(200);
      expect(signer?.kid).toBe(res.body.keys[0].kid);
    });
  });

  describe('admin: GET /api/admin/signing-keys', () => {
    it('lists the keys for root, without private material', async () => {
      const { created } = await keys.runSchedule();
      const res = await http()
        .get('/api/admin/signing-keys')
        .set('Authorization', `Bearer ${admin.bearerToken}`)
        .expect(200);
      expect(res.body).toEqual([
        expect.objectContaining({
          kid: created,
          alg: 'ES256',
          status: 'signing',
          unpublishAt: null,
        }),
      ]);
      expect(JSON.stringify(res.body)).not.toContain('v1.');
    });

    it('refuses a member who is not root', async () => {
      const member = await seedNonRootMember(db, admin.serverId);
      await http()
        .get('/api/admin/signing-keys')
        .set('Authorization', `Bearer ${member.bearerToken}`)
        .expect(403);
    });

    it('refuses a request without a session', async () => {
      await http().get('/api/admin/signing-keys').expect(401);
    });
  });

  describe('admin: POST /api/admin/signing-keys/:kid/withdraw', () => {
    it('takes the key out of the JWKS at once, a new key signs, and it is audited', async () => {
      const { created: leaked } = await keys.runSchedule();

      const res = await http()
        .post(`/api/admin/signing-keys/${leaked}/withdraw`)
        .set('Authorization', `Bearer ${admin.bearerToken}`)
        .expect(200);
      expect(res.body.withdrawn).toBe(leaked);
      expect(res.body.signer).toEqual(expect.any(String));
      expect(res.body.signer).not.toBe(leaked);

      const jwks = await http().get('/api/oauth/jwks').expect(200);
      expect(jwks.body.keys.map((k: { kid: string }) => k.kid)).toEqual([
        res.body.signer,
      ]);
      expect((await keys.getSigner())?.kid).toBe(res.body.signer);

      // The audit row is written without blocking the response.
      let rows: (typeof auditLogs.$inferSelect)[] = [];
      for (let i = 0; i < 20 && rows.length === 0; i++) {
        rows = await db
          .select()
          .from(auditLogs)
          .where(eq(auditLogs.action, 'signing_key_withdrawn'));
        if (rows.length === 0) await new Promise((r) => setTimeout(r, 50));
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: admin.memberId,
        actionType: 'access',
        entityType: 'signing_key',
        entityId: leaked,
        severity: 'warning',
      });
    });

    it('answers 404 for a kid that is not published', async () => {
      await keys.runSchedule();
      await http()
        .post('/api/admin/signing-keys/not-a-key/withdraw')
        .set('Authorization', `Bearer ${admin.bearerToken}`)
        .expect(404);
    });

    it('refuses a member who is not root', async () => {
      const { created } = await keys.runSchedule();
      const member = await seedNonRootMember(db, admin.serverId);
      await http()
        .post(`/api/admin/signing-keys/${created}/withdraw`)
        .set('Authorization', `Bearer ${member.bearerToken}`)
        .expect(403);
      const jwks = await http().get('/api/oauth/jwks').expect(200);
      expect(jwks.body.keys).toHaveLength(1);
    });
  });
});
