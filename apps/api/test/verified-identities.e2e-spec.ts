import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { auditLogs, memberIdentities, members } from '../src/database/entities';
import { createTestApp } from './helpers/create-app';
import {
  clearAllTables,
  closeTestDb,
  getTestDb,
  ProjectFixture,
  seedAdminContext,
  seedMemberWithRole,
  seedTestProject,
  TestDb,
} from './helpers/db';

const describeIf = process.env.DATABASE_URL ? describe : describe.skip;

const ALICE = '300000000000000001';
const BOB = '300000000000000002';
const OUTSIDER = '300000000000000003';

describeIf('verified identity links (e2e)', () => {
  let app: INestApplication;
  let db: TestDb;
  let serverId: string;
  let project: ProjectFixture;

  const verify = (
    memberId: string,
    body: Record<string, unknown>,
    key: string = project.apiKey,
    provider = 'github',
  ) =>
    request(app.getHttpServer())
      .put(
        `/api/servers/${serverId}/members/${memberId}/identities/${provider}`,
      )
      .set('X-API-Key', key)
      .send(body);

  const linkUnverified = (memberId: string, handle: string) =>
    db
      .insert(memberIdentities)
      .values({ memberId, provider: 'github', handle });

  const rows = () =>
    db
      .select({
        memberId: memberIdentities.memberId,
        handle: memberIdentities.handle,
        externalId: memberIdentities.externalId,
        verified: memberIdentities.verifiedAt,
      })
      .from(memberIdentities);

  beforeAll(async () => {
    db = getTestDb();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await clearAllTables(db);
    ({ serverId } = await seedAdminContext(db));
    project = await seedTestProject(db, serverId, {
      scopes: ['verify_identities'],
    });
    await seedMemberWithRole(db, serverId, { memberId: ALICE });
    await seedMemberWithRole(db, serverId, { memberId: BOB });
    // Known to MCID but not a member of this server.
    await db.insert(members).values({ id: OUTSIDER, username: 'outsider' });
  });

  it('saves the account as verified and lists it as verified', async () => {
    const res = await verify(ALICE, {
      handle: 'Octo-Cat',
      externalId: '583231',
    }).expect(200);
    expect(res.body).toMatchObject({
      memberId: ALICE,
      provider: 'github',
      handle: 'octo-cat',
      externalId: '583231',
      verified: true,
    });
    expect(typeof res.body.verifiedAt).toBe('string');

    const list = await request(app.getHttpServer())
      .get('/api/identities')
      .query({ provider: 'github' })
      .set('X-API-Key', project.apiKey)
      .expect(200);
    expect(list.body.identities).toEqual([
      { memberId: ALICE, handle: 'octo-cat', verified: true },
    ]);
  });

  it('verifies a link the member had typed before', async () => {
    await linkUnverified(ALICE, 'octo-cat');
    await verify(ALICE, { handle: 'octo-cat', externalId: '583231' }).expect(
      200,
    );
    const [row] = await rows();
    expect(row.verified).not.toBeNull();
    expect(row.externalId).toBe('583231');
  });

  it('takes the account from a member who only typed it, and audits it', async () => {
    await linkUnverified(BOB, 'octo-cat');

    await verify(ALICE, { handle: 'octo-cat', externalId: '583231' }).expect(
      200,
    );

    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ memberId: ALICE, handle: 'octo-cat' });

    // logAction writes without awaiting; give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const [entry] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'identity_verified'));
    expect(entry).toMatchObject({
      actionType: 'member',
      entityId: ALICE,
      severity: 'warning',
    });
    expect(entry.details).toMatchObject({ replacedMemberIds: [BOB] });
  });

  it('refuses an account another member already verified', async () => {
    await verify(BOB, { handle: 'octo-cat', externalId: '583231' }).expect(200);

    await verify(ALICE, { handle: 'octo-cat', externalId: '583231' }).expect(
      409,
    );
    // The same GitHub account under a new login is still the same account.
    await verify(ALICE, { handle: 'renamed', externalId: '583231' }).expect(
      409,
    );

    const all = await rows();
    expect(all.map((r) => r.memberId)).toEqual([BOB]);
  });

  it("replaces the member's own typed link with the verified account", async () => {
    await verify(BOB, { handle: 'octo-cat', externalId: '583231' }).expect(200);
    await linkUnverified(ALICE, 'other');

    await verify(ALICE, { handle: 'alice-gh', externalId: '1' }).expect(200);
    const all = await rows();
    expect(all.find((r) => r.memberId === ALICE)?.handle).toBe('alice-gh');
  });

  it('answers 404 for a member outside the server or unknown to MCID', async () => {
    await verify(OUTSIDER, { handle: 'octo', externalId: '1' }).expect(404);
    await verify('399999999999999999', {
      handle: 'octo',
      externalId: '1',
    }).expect(404);
    expect(await rows()).toHaveLength(0);
  });

  it('validates the provider, the handle and the GitHub id', async () => {
    await verify(
      ALICE,
      { handle: 'octo', externalId: '1' },
      undefined,
      'myspace',
    ).expect(400);
    await verify(ALICE, { handle: 'no good!', externalId: '1' }).expect(400);
    await verify(ALICE, { handle: 'octo', externalId: 'abc' }).expect(400);
    await verify(ALICE, { handle: 'octo' }).expect(400);
    await verify(ALICE, {
      handle: 'octo',
      externalId: '1',
      verified: true,
    }).expect(400);
    expect(await rows()).toHaveLength(0);
  });

  it('requires the verify_identities scope on that server', async () => {
    const plain = await seedTestProject(db, serverId, {
      name: 'Without the scope',
      scopes: ['read_members'],
    });
    await verify(
      ALICE,
      { handle: 'octo', externalId: '1' },
      plain.apiKey,
    ).expect(403);
    await request(app.getHttpServer())
      .put(`/api/servers/${serverId}/members/${ALICE}/identities/github`)
      .send({ handle: 'octo', externalId: '1' })
      .expect(401);
    expect(await rows()).toHaveLength(0);
  });
});
