import { Test, TestingModule } from '@nestjs/testing';

import { DRIZZLE } from '../../database/database.module';
import { AuditService } from '../audit/audit.service';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';
import { SessionRevocationService } from './session-revocation.service';

const mockRepo = {
  deleteSessionsForServer: jest.fn(),
  deleteSsoSessionsForMember: jest.fn(),
  findServer: jest.fn(),
  findSessionProjectIds: jest.fn(),
  deleteSessionsForProject: jest.fn(),
};

const mockAccess = {
  check: jest.fn(),
};

const mockAudit = {
  logAction: jest.fn(),
};

/** Every key of an object, nested objects included, lower-cased. */
const allKeys = (value: unknown): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([k, v]) => [
        k.toLowerCase(),
        ...allKeys(v),
      ])
    : [];

/** Stand-in for the transaction handle passed to the callback. */
const mockTx = { tag: 'tx' };

const mockDb = {
  transaction: jest.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(mockTx)),
};

const MEMBER = 'member-1';
const SERVER = 'server-1';

describe('SessionRevocationService', () => {
  let service: SessionRevocationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SessionRevocationService,
        { provide: ProjectAccessRepository, useValue: mockRepo },
        { provide: ProjectAccessService, useValue: mockAccess },
        { provide: DRIZZLE, useValue: mockDb },
        { provide: AuditService, useValue: mockAudit },
      ],
    }).compile();

    service = module.get(SessionRevocationService);

    mockRepo.deleteSessionsForServer.mockResolvedValue([
      { id: 's1' },
      { id: 's2' },
    ]);
    mockRepo.deleteSsoSessionsForMember.mockResolvedValue([{ id: 'sso-1' }]);
    mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: false });
  });

  afterEach(() => jest.clearAllMocks());

  describe('revokeForServer', () => {
    it('deletes only the sessions of this member on this server, in one transaction', async () => {
      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      expect(mockRepo.deleteSessionsForServer).toHaveBeenCalledTimes(1);
      expect(mockRepo.deleteSessionsForServer).toHaveBeenCalledWith(
        MEMBER,
        SERVER,
        mockTx,
      );
      expect(mockRepo.findServer).toHaveBeenCalledWith(SERVER, mockTx);
    });

    it('returns the number of deleted sessions', async () => {
      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).resolves.toBe(2);
    });

    it('returns 0 when the member had no session on this server', async () => {
      mockRepo.deleteSessionsForServer.mockResolvedValue([]);

      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).resolves.toBe(0);
    });

    it('keeps SSO sessions when the server is not the main server', async () => {
      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockRepo.deleteSsoSessionsForMember).not.toHaveBeenCalled();
    });

    it('also deletes SSO sessions, in the same transaction, when the server is the main server', async () => {
      mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: true });

      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockRepo.deleteSsoSessionsForMember).toHaveBeenCalledWith(
        MEMBER,
        mockTx,
      );
    });

    it('keeps SSO sessions when the server is unknown', async () => {
      mockRepo.findServer.mockResolvedValue(null);

      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockRepo.deleteSsoSessionsForMember).not.toHaveBeenCalled();
    });

    it('propagates a failure so the transaction rolls back', async () => {
      mockRepo.findServer.mockRejectedValue(new Error('db down'));

      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).rejects.toThrow('db down');
    });
  });

  describe('revokeWhereNotAllowed', () => {
    const PROJECT_A = 'project-a'; // requires a role the member just lost
    const PROJECT_B = 'project-b'; // requires no role

    beforeEach(() => {
      mockRepo.findSessionProjectIds.mockResolvedValue([PROJECT_A, PROJECT_B]);
      mockAccess.check.mockImplementation(
        (_memberId: string, projectId: string) =>
          Promise.resolve(
            projectId === PROJECT_A
              ? { ok: false, reason: 'insufficient_roles' }
              : { ok: true },
          ),
      );
      mockRepo.deleteSessionsForProject.mockResolvedValue([
        { id: 's1' },
        { id: 's2' },
      ]);
    });

    it('deletes the sessions of a project the member can no longer use', async () => {
      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockAccess.check).toHaveBeenCalledWith(MEMBER, PROJECT_A, SERVER);
      expect(mockRepo.deleteSessionsForProject).toHaveBeenCalledWith(
        MEMBER,
        PROJECT_A,
        SERVER,
      );
    });

    it('keeps the sessions of a project that requires no role', async () => {
      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockAccess.check).toHaveBeenCalledWith(MEMBER, PROJECT_B, SERVER);
      expect(mockRepo.deleteSessionsForProject).not.toHaveBeenCalledWith(
        MEMBER,
        PROJECT_B,
        SERVER,
      );
      expect(mockRepo.deleteSessionsForProject).toHaveBeenCalledTimes(1);
    });

    it('only reads and deletes sessions of this server', async () => {
      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockRepo.findSessionProjectIds).toHaveBeenCalledWith(
        MEMBER,
        SERVER,
      );
      for (const call of mockAccess.check.mock.calls) {
        expect(call[2]).toBe(SERVER);
      }
      for (const call of mockRepo.deleteSessionsForProject.mock.calls) {
        expect(call[2]).toBe(SERVER);
      }
      expect(mockRepo.deleteSessionsForServer).not.toHaveBeenCalled();
    });

    it('returns the deleted count for each revoked project', async () => {
      await expect(
        service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role'),
      ).resolves.toEqual([{ projectId: PROJECT_A, count: 2 }]);
    });

    it('does not report a project whose sessions were already gone', async () => {
      mockRepo.deleteSessionsForProject.mockResolvedValue([]);

      await expect(
        service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role'),
      ).resolves.toEqual([]);
    });

    it('does nothing when the member has no project session on this server', async () => {
      mockRepo.findSessionProjectIds.mockResolvedValue([]);

      await expect(
        service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role'),
      ).resolves.toEqual([]);
      expect(mockAccess.check).not.toHaveBeenCalled();
      expect(mockRepo.deleteSessionsForProject).not.toHaveBeenCalled();
    });
  });

  describe('audit', () => {
    it('writes one info row with the count when revokeForServer deletes sessions', async () => {
      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockAudit.logAction).toHaveBeenCalledTimes(1);
      expect(mockAudit.logAction).toHaveBeenCalledWith({
        actionType: 'auth',
        action: 'sessions_revoked',
        entityType: 'member',
        entityId: MEMBER,
        severity: 'info',
        details: {
          reason: 'left_server',
          trigger: 'discord_event',
          serverId: SERVER,
          count: 2,
          projectSessions: 2,
          ssoSessions: 0,
        },
      });
    });

    it('audits an SSO-only revocation on the main server', async () => {
      mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: true });
      mockRepo.deleteSessionsForServer.mockResolvedValue([]);

      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).resolves.toBe(1);
      expect(mockAudit.logAction).toHaveBeenCalledTimes(1);
      expect(mockAudit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sessions_revoked',
          details: {
            reason: 'left_server',
            trigger: 'discord_event',
            serverId: SERVER,
            count: 1,
            projectSessions: 0,
            ssoSessions: 1,
          },
        }),
      );
    });

    it('counts project and SSO sessions together on the main server', async () => {
      mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: true });

      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).resolves.toBe(3);
      expect(mockAudit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          details: {
            reason: 'left_server',
            trigger: 'discord_event',
            serverId: SERVER,
            count: 3,
            projectSessions: 2,
            ssoSessions: 1,
          },
        }),
      );
    });

    it('writes no row when revokeForServer deletes nothing', async () => {
      mockRepo.deleteSessionsForServer.mockResolvedValue([]);

      await service.revokeForServer(MEMBER, SERVER, 'left_server');

      expect(mockAudit.logAction).not.toHaveBeenCalled();
    });

    it('writes no row when the revocation transaction fails', async () => {
      mockRepo.findServer.mockRejectedValue(new Error('db down'));

      await expect(
        service.revokeForServer(MEMBER, SERVER, 'left_server'),
      ).rejects.toThrow('db down');
      expect(mockAudit.logAction).not.toHaveBeenCalled();
    });

    it('writes one row per revoked project, with its projectId', async () => {
      mockRepo.findSessionProjectIds.mockResolvedValue([
        'project-a',
        'project-c',
      ]);
      mockAccess.check.mockResolvedValue({
        ok: false,
        reason: 'insufficient_roles',
      });
      mockRepo.deleteSessionsForProject.mockImplementation(
        (_memberId: string, projectId: string) =>
          Promise.resolve(
            projectId === 'project-a'
              ? [{ id: 's1' }]
              : [{ id: 's2' }, { id: 's3' }],
          ),
      );

      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockAudit.logAction).toHaveBeenCalledTimes(2);
      expect(mockAudit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sessions_revoked',
          severity: 'info',
          details: {
            reason: 'lost_role',
            trigger: 'discord_event',
            serverId: SERVER,
            projectId: 'project-a',
            count: 1,
          },
        }),
      );
      expect(mockAudit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            projectId: 'project-c',
            count: 2,
          }),
        }),
      );
    });

    it('writes no row for a project that is still allowed', async () => {
      mockRepo.findSessionProjectIds.mockResolvedValue(['project-b']);
      mockAccess.check.mockResolvedValue({ ok: true });

      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockAudit.logAction).not.toHaveBeenCalled();
    });

    it('never puts token material in an audit row', async () => {
      mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: true });
      mockRepo.findSessionProjectIds.mockResolvedValue(['project-a']);
      mockAccess.check.mockResolvedValue({
        ok: false,
        reason: 'insufficient_roles',
      });
      mockRepo.deleteSessionsForProject.mockResolvedValue([{ id: 's1' }]);

      await service.revokeForServer(MEMBER, SERVER, 'left_server');
      await service.revokeWhereNotAllowed(MEMBER, SERVER, 'lost_role');

      expect(mockAudit.logAction).toHaveBeenCalledTimes(2);
      for (const [entry] of mockAudit.logAction.mock.calls) {
        for (const key of allKeys(entry)) {
          expect(key).not.toContain('token');
          expect(key).not.toContain('hash');
        }
      }
    });
  });
});
