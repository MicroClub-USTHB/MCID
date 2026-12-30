import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { ServerActiveGuard } from './server.guard';
import { DRIZZLE } from '../../database/database.module';
import { HIDE_INACCESSIBLE_SERVER_KEY } from '../../common/decorators/hide-inaccessible-server.decorator';

function buildDb(finalValue: unknown = []) {
  function makeChain(): any {
    const chain: any = {};
    ['from', 'where', 'limit'].forEach((m) => {
      chain[m] = jest.fn().mockReturnValue(chain);
    });
    chain.then = (resolve: any, reject?: any) =>
      Promise.resolve(finalValue).then(resolve, reject);
    return chain;
  }
  return { select: jest.fn().mockImplementation(makeChain) };
}

function buildContext(
  overrides: {
    url?: string;
    params?: Record<string, string>;
    query?: Record<string, string>;
    body?: Record<string, string>;
    headers?: Record<string, string>;
    handler?: Record<string, unknown>;
  } = {},
): ExecutionContext {
  const req = {
    originalUrl: overrides.url ?? '/api/members',
    params: overrides.params ?? {},
    query: overrides.query ?? {},
    body: overrides.body ?? {},
    headers: overrides.headers ?? {},
  };
  const handler = overrides.handler ?? (() => undefined);
  class DummyController {}
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handler,
    getClass: () => DummyController,
  } as unknown as ExecutionContext;
}

async function buildGuard(
  db: any,
  reflector?: Pick<Reflector, 'getAllAndOverride'>,
): Promise<ServerActiveGuard> {
  const mod = await Test.createTestingModule({
    providers: [
      ServerActiveGuard,
      { provide: DRIZZLE, useValue: db },
      {
        provide: Reflector,
        useValue: reflector ?? {
          getAllAndOverride: jest.fn().mockReturnValue(false),
        },
      },
    ],
  }).compile();
  return mod.get(ServerActiveGuard);
}

describe('ServerActiveGuard', () => {
  describe('server-management bypass', () => {
    it.each([
      '/api/servers',
      '/api/servers?isActive=false',
      '/api/servers/srv-1',
      '/api/servers/srv-1/disable',
      '/api/servers/srv-1/enable',
      '/api/admin/servers/srv-1/channels',
      '/api/permissions/admin/servers/srv-1/roles/role-1/permissions',
      '/api/admin/projects/proj-1/servers/srv-1',
      '/api/admin/projects/servers/srv-1/projects',
    ])(
      'returns true immediately for admin route %s (no DB call needed)',
      async (url) => {
        const db = buildDb([]);
        const guard = await buildGuard(db);
        const ctx = buildContext({
          url,
          params: { serverId: 'srv-1' },
          headers: { authorization: 'Bearer token' },
        });
        expect(await guard.canActivate(ctx)).toBe(true);
        expect(db.select).not.toHaveBeenCalled();
      },
    );

    it.each([
      '/api/servers/srv-1/members',
      '/api/servers/srv-1/roles',
      '/api/servers/srv-1/channels',
      '/api/servers/srv-1/categories',
      '/api/servers/srv-1/scheduled-events',
      '/api/servers/srv-1/members?redirect=/admin/servers/',
    ])(
      'checks DB and throws ForbiddenException for inactive server on project route %s',
      async (url) => {
        const db = buildDb([{ id: 'srv-1', isActive: false }]);
        const guard = await buildGuard(db);
        const ctx = buildContext({
          url,
          params: { serverId: 'srv-1' },
          headers: { 'x-api-key': 'mcid_proj_key' },
        });
        await expect(guard.canActivate(ctx)).rejects.toThrow(
          ForbiddenException,
        );
        expect(db.select).toHaveBeenCalledTimes(1);
      },
    );

    it('defers @HideInaccessibleServer() routes so they can return 404', async () => {
      const db = buildDb([]);
      const reflector = {
        getAllAndOverride: jest
          .fn()
          .mockImplementation((key: string) =>
            key === HIDE_INACCESSIBLE_SERVER_KEY ? true : undefined,
          ),
      };
      const guard = await buildGuard(db, reflector);
      const ctx = buildContext({
        url: '/api/servers/888888888888888888/categories',
        params: { serverId: '888888888888888888' },
        headers: { 'x-api-key': 'mcid_proj_key' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('no serverId present', () => {
    it('returns true when no serverId can be found on the request', async () => {
      const db = buildDb([]);
      const guard = await buildGuard(db);
      const ctx = buildContext({ url: '/api/members' });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('active server', () => {
    it('returns true when server.isActive is true (from params)', async () => {
      const db = buildDb([{ isActive: true }]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/projects/proj-1/check',
        params: { serverId: 'srv-1' },
        headers: { authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('returns true when serverId comes from the x-server-id header', async () => {
      const db = buildDb([{ isActive: true }]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        headers: { 'x-server-id': 'srv-1', authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    it('returns true when serverId comes from body', async () => {
      const db = buildDb([{ isActive: true }]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        body: { serverId: 'srv-1' },
        headers: { authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    it('returns true when serverId comes from query', async () => {
      const db = buildDb([{ isActive: true }]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        query: { serverId: 'srv-1' },
        headers: { authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    it('returns true when serverId is an array of active server IDs', async () => {
      const db = buildDb([
        { id: 'srv-1', isActive: true },
        { id: 'srv-2', isActive: true },
      ]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/admin/members',
        query: { serverId: ['srv-1', 'srv-2'] as any },
        headers: { authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
    });

    it('returns true when serverId is a comma-separated list of active server IDs', async () => {
      const db = buildDb([
        { id: 'srv-1', isActive: true },
        { id: 'srv-2', isActive: true },
      ]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/admin/members',
        query: { serverId: 'srv-1,srv-2' },
        headers: { authorization: 'Bearer token' },
      });
      expect(await guard.canActivate(ctx)).toBe(true);
    });
  });

  describe('disabled server', () => {
    it('throws ForbiddenException when isActive is false', async () => {
      const db = buildDb([{ isActive: false }]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        params: { serverId: 'srv-1' },
        headers: { authorization: 'Bearer token' },
      });
      await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
    });

    it('throws ForbiddenException when server row is not found', async () => {
      const db = buildDb([]); // empty result → row?.isActive is undefined/falsy
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        params: { serverId: 'unknown' },
        headers: { authorization: 'Bearer token' },
      });
      await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
    });

    it('returns true when serverId is present but no auth header (allows route guard to return 401)', async () => {
      const db = buildDb([]);
      const guard = await buildGuard(db);
      const ctx = buildContext({
        url: '/api/permissions/check',
        params: { serverId: 'srv-1' },
        // no auth headers
      });
      expect(await guard.canActivate(ctx)).toBe(true);
      expect(db.select).not.toHaveBeenCalled();
    });
  });
});
