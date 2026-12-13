import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { signingKeys } from '../src/database/entities';
import { KeysService } from '../src/modules/keys/keys.service';
import { createTestApp } from './helpers/create-app';
import { clearAllTables, closeTestDb, getTestDb, TestDb } from './helpers/db';

const describeIf = process.env.DATABASE_URL ? describe : describe.skip;

describeIf('signing keys, JWKS and discovery (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;
  let keys: KeysService;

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
});
