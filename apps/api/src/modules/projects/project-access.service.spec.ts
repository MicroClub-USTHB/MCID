import { Test, TestingModule } from '@nestjs/testing';
import { ProjectAccessService } from './project-access.service';
import { DRIZZLE } from '../../database/database.module';
import * as schema from '../../database/entities';

type RowsByTable = Map<unknown, unknown[]>;

/**
 * Minimal Drizzle stand-in: every select reads the table passed to `.from()`
 * and resolves the rows registered for it. That is enough to exercise the
 * service, which only reads one table per query.
 */
function mockDb(rowsByTable: RowsByTable) {
  return {
    select: () => {
      let table: unknown;
      const rows = () => rowsByTable.get(table) ?? [];
      const builder = {
        from: (selected: unknown) => {
          table = selected;
          return builder;
        },
        innerJoin: () => builder,
        leftJoin: () => builder,
        where: () => builder,
        limit: () => Promise.resolve(rows()),
        then: (
          resolve: (value: unknown[]) => unknown,
          reject?: (reason: unknown) => unknown,
        ) => Promise.resolve(rows()).then(resolve, reject),
      };
      return builder;
    },
  };
}

describe('ProjectAccessService', () => {
  const build = async (rowsByTable: RowsByTable) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectAccessService,
        { provide: DRIZZLE, useValue: mockDb(rowsByTable) },
      ],
    }).compile();

    return module.get(ProjectAccessService);
  };

  const allowedRows = (overrides: RowsByTable = new Map()): RowsByTable =>
    new Map<unknown, unknown[]>([
      [schema.servers, [{ isActive: true }]],
      [schema.serverMembers, [{ isActive: true }]],
      [schema.projectServers, [{ projectId: 'project-1' }]],
      [schema.projectRoles, []],
      ...overrides,
    ]);

  it('allows a member when no allowed roles are configured', async () => {
    const service = await build(allowedRows());
    await expect(
      service.mayUse('member-1', 'project-1', 'server-1'),
    ).resolves.toBe(true);
  });

  it('refuses when the server is unknown or inactive', async () => {
    const service = await build(
      allowedRows(new Map([[schema.servers, [{ isActive: false }]]])),
    );
    await expect(
      service.mayUse('member-1', 'project-1', 'server-1'),
    ).resolves.toBe(false);
    await expect(
      service.decide('member-1', 'project-1', 'server-1'),
    ).resolves.toEqual({ allowed: false, reason: 'inactive_server' });
  });

  it('refuses when the membership is inactive', async () => {
    const service = await build(
      allowedRows(new Map([[schema.serverMembers, [{ isActive: false }]]])),
    );
    await expect(
      service.decide('member-1', 'project-1', 'server-1'),
    ).resolves.toEqual({ allowed: false, reason: 'not_in_server' });
  });

  it('refuses when the member has no membership row', async () => {
    const service = await build(
      allowedRows(new Map([[schema.serverMembers, []]])),
    );
    await expect(
      service.mayUse('member-1', 'project-1', 'server-1'),
    ).resolves.toBe(false);
  });

  it('refuses when the project lost access to the server', async () => {
    const service = await build(
      allowedRows(new Map([[schema.projectServers, []]])),
    );
    await expect(
      service.decide('member-1', 'project-1', 'server-1'),
    ).resolves.toEqual({ allowed: false, reason: 'project_denied' });
  });

  it('refuses a member without any of the allowed roles', async () => {
    const service = await build(
      allowedRows(
        new Map<unknown, unknown[]>([
          [schema.projectRoles, [{ roleId: 'role-required' }]],
          [schema.serverMemberRoles, []],
        ]),
      ),
    );
    await expect(
      service.decide('member-1', 'project-1', 'server-1'),
    ).resolves.toEqual({ allowed: false, reason: 'insufficient_roles' });
  });

  it('allows a member holding an allowed role', async () => {
    const service = await build(
      allowedRows(
        new Map<unknown, unknown[]>([
          [schema.projectRoles, [{ roleId: 'role-required' }]],
          [schema.serverMemberRoles, [{ roleId: 'role-required' }]],
        ]),
      ),
    );
    await expect(
      service.mayUse('member-1', 'project-1', 'server-1'),
    ).resolves.toBe(true);
  });

  it('refuses a missing server id', async () => {
    const service = await build(allowedRows());
    await expect(service.mayUse('member-1', 'project-1', null)).resolves.toBe(
      false,
    );
  });
});
