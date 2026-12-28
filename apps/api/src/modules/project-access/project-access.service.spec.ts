import { Test, TestingModule } from '@nestjs/testing';

import type { DrizzleDB } from '../../database/database.module';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';

const mockRepo = {
  findServer: jest.fn(),
  findMembership: jest.fn(),
  hasProjectServer: jest.fn(),
  findAllowedRoleIds: jest.fn(),
  findMemberRoleIdsInServer: jest.fn(),
};

const MEMBER = 'member-1';
const PROJECT = 'project-1';
const SERVER = 'server-1';

/** Every read allows access; each test then breaks one condition. */
function allowEverything() {
  mockRepo.findServer.mockResolvedValue({ isActive: true, isMain: false });
  mockRepo.findMembership.mockResolvedValue({ isActive: true });
  mockRepo.hasProjectServer.mockResolvedValue(true);
  mockRepo.findAllowedRoleIds.mockResolvedValue(['role-a']);
  mockRepo.findMemberRoleIdsInServer.mockResolvedValue(['role-a']);
}

describe('ProjectAccessService', () => {
  let service: ProjectAccessService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectAccessService,
        { provide: ProjectAccessRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get(ProjectAccessService);
    allowEverything();
  });

  afterEach(() => jest.clearAllMocks());

  describe('check', () => {
    it('denies with server_inactive when the server does not exist', async () => {
      mockRepo.findServer.mockResolvedValue(null);

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'server_inactive',
      });
    });

    it('denies with server_inactive when the server is inactive', async () => {
      mockRepo.findServer.mockResolvedValue({ isActive: false, isMain: false });

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'server_inactive',
      });
    });

    it('denies with not_in_server when there is no membership row', async () => {
      mockRepo.findMembership.mockResolvedValue(null);

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'not_in_server',
      });
    });

    it('denies with not_in_server when the membership is inactive', async () => {
      mockRepo.findMembership.mockResolvedValue({ isActive: false });

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'not_in_server',
      });
    });

    it('denies with no_server_access when the project has no access to the server', async () => {
      mockRepo.hasProjectServer.mockResolvedValue(false);

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'no_server_access',
      });
    });

    it('denies with insufficient_roles when the member holds no allowed role', async () => {
      mockRepo.findMemberRoleIdsInServer.mockResolvedValue(['role-other']);

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'insufficient_roles',
      });
    });

    it('allows any active member when the project requires no role', async () => {
      mockRepo.findAllowedRoleIds.mockResolvedValue([]);

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: true,
      });
      expect(mockRepo.findMemberRoleIdsInServer).not.toHaveBeenCalled();
    });

    it('allows a member who holds an allowed role', async () => {
      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: true,
      });
    });

    it('denies a member who holds the allowed role only in another server', async () => {
      mockRepo.findMemberRoleIdsInServer.mockImplementation(
        (_memberId: string, serverId: string) =>
          Promise.resolve(serverId === 'server-2' ? ['role-a'] : []),
      );

      await expect(service.check(MEMBER, PROJECT, SERVER)).resolves.toEqual({
        ok: false,
        reason: 'insufficient_roles',
      });
      expect(mockRepo.findMemberRoleIdsInServer).toHaveBeenCalledWith(
        MEMBER,
        SERVER,
        undefined,
      );
    });

    it('passes tx to every repository read', async () => {
      const tx = {} as DrizzleDB;

      await service.check(MEMBER, PROJECT, SERVER, tx);

      expect(mockRepo.findServer).toHaveBeenCalledWith(SERVER, tx);
      expect(mockRepo.findMembership).toHaveBeenCalledWith(SERVER, MEMBER, tx);
      expect(mockRepo.hasProjectServer).toHaveBeenCalledWith(
        PROJECT,
        SERVER,
        tx,
      );
      expect(mockRepo.findAllowedRoleIds).toHaveBeenCalledWith(PROJECT, tx);
      expect(mockRepo.findMemberRoleIdsInServer).toHaveBeenCalledWith(
        MEMBER,
        SERVER,
        tx,
      );
    });
  });

  describe('mayUse', () => {
    it('returns true when check allows', async () => {
      await expect(service.mayUse(MEMBER, PROJECT, SERVER)).resolves.toBe(true);
    });

    it('returns false when check denies', async () => {
      mockRepo.findMembership.mockResolvedValue(null);

      await expect(service.mayUse(MEMBER, PROJECT, SERVER)).resolves.toBe(
        false,
      );
    });
  });
});
