import { INestApplication } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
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
import { disableNock, enableNock } from './helpers/discord-mock';
import {
  clientRedirectUris,
  clients,
  projects,
} from '../src/database/entities';

const DB_URL = process.env.DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;
const MIGRATION = readFileSync(
  join(
    __dirname,
    '../src/database/migrations/0018_clients_and_redirect_uris.sql',
  ),
  'utf8',
);

describeIf('clients migration (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;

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

  beforeEach(async () => clearAllTables(db));

  it('migrates existing project credentials and redirect addresses once, preserving legacy login', async () => {
    const admin = await seedAdminContext(db);
    const member = await seedMemberWithRole(db, admin.serverId);
    const project = await seedTestProject(db, admin.serverId, {
      name: 'Migration Project',
      redirectUri:
        'https://app.example/callback, , https://app.example/callback,https://app.example/other,',
      scopes: ['read_members'],
    });
    const emptyProject = await seedTestProject(db, admin.serverId, {
      name: 'Empty Redirect Project',
      redirectUri: '',
    });

    await db.execute(sql.raw(MIGRATION));
    await db.execute(sql.raw(MIGRATION));

    const migrated = await db
      .select()
      .from(clients)
      .where(eq(clients.projectId, project.id));
    const [projectRow] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(migrated).toHaveLength(1);
    expect(migrated[0]).toMatchObject({
      clientId: project.id,
      projectId: project.id,
      name: 'Migration Project',
      kind: 'web',
      authMethod: 'client_secret_basic',
      secretHash: project.hash,
      secretPrefix: project.prefix,
      secretCreatedAt: projectRow.apiKeyCreatedAt,
      isActive: true,
    });
    const migratedUris = await db
      .select()
      .from(clientRedirectUris)
      .where(eq(clientRedirectUris.clientId, project.id));
    expect(migratedUris.map((row) => row.uri).sort()).toEqual([
      'https://app.example/callback',
      'https://app.example/other',
    ]);
    const emptyClient = await db
      .select()
      .from(clients)
      .where(eq(clients.projectId, emptyProject.id));
    expect(emptyClient).toHaveLength(1);
    expect(
      await db
        .select()
        .from(clientRedirectUris)
        .where(eq(clientRedirectUris.clientId, emptyProject.id)),
    ).toEqual([]);

    await request(app.getHttpServer())
      .get('/api/auth/authorize')
      .query({
        client_id: project.id,
        redirect_uri: 'https://app.example/callback',
        server_id: admin.serverId,
        state: 'migration-test',
      })
      .expect(302);

    await request(app.getHttpServer())
      .get('/api/auth/authorize')
      .query({
        client_id: project.id,
        redirect_uri: 'https://app.example/other',
        server_id: admin.serverId,
        state: 'migration-test-second-uri',
      })
      .expect(302);

    await request(app.getHttpServer())
      .get(`/api/servers/${admin.serverId}/members/${member.id}`)
      .set('X-API-Key', project.apiKey)
      .expect(200);

    await db
      .delete(clientRedirectUris)
      .where(
        and(
          eq(clientRedirectUris.clientId, project.id),
          eq(clientRedirectUris.uri, 'https://app.example/callback'),
        ),
      );
    await db.execute(sql.raw(MIGRATION));
    const afterLegacyEdit = await db
      .select()
      .from(clientRedirectUris)
      .where(eq(clientRedirectUris.clientId, project.id));
    expect(afterLegacyEdit.map((row) => row.uri)).toEqual([
      'https://app.example/other',
    ]);
  });
});
