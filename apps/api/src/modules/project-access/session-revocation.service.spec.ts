import { Test, TestingModule } from '@nestjs/testing';

import { DRIZZLE } from '../../database/database.module';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';
import { SessionRevocationService } from './session-revocation.service';

const mockRepo = {
  deleteSessionsForServer: jest.fn(),
  deleteSsoSessionsForMember: jest.fn(),
  findServer: jest.fn(),
};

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
        { provide: ProjectAccessService, useValue: { check: jest.fn() } },
        { provide: DRIZZLE, useValue: mockDb },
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
});
