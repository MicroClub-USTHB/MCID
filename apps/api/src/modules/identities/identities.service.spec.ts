import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { IdentitiesService } from './identities.service';

describe('IdentitiesService', () => {
  let repository: {
    memberExists: jest.Mock;
    findOwner: jest.Mock;
    upsert: jest.Mock;
    remove: jest.Mock;
    list: jest.Mock;
    linkVerified: jest.Mock;
  };
  let audit: { logAction: jest.Mock };
  let service: IdentitiesService;

  beforeEach(() => {
    repository = {
      memberExists: jest.fn().mockResolvedValue(true),
      findOwner: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockImplementation((data) => Promise.resolve(data)),
      remove: jest.fn().mockResolvedValue(true),
      list: jest.fn().mockResolvedValue([]),
      linkVerified: jest.fn(),
    };
    audit = { logAction: jest.fn() };
    service = new IdentitiesService(repository as never, audit as never);
  });

  it('normalises a GitHub handle (case, @, spaces) before storing', async () => {
    await service.link('m1', 'github', '  @Octo-Cat ');
    expect(repository.upsert).toHaveBeenCalledWith({
      memberId: 'm1',
      provider: 'github',
      handle: 'octo-cat',
    });
  });

  it.each(['', 'a b', '-lead', 'trail-', 'dou--ble', 'x'.repeat(40), 'ü'])(
    'rejects the invalid GitHub handle %j',
    async (handle) => {
      await expect(service.link('m1', 'github', handle)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(repository.upsert).not.toHaveBeenCalled();
    },
  );

  it('rejects an unknown provider', async () => {
    await expect(service.link('m1', 'myspace', 'tom')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects an unknown member', async () => {
    repository.memberExists.mockResolvedValue(false);
    await expect(
      service.link('ghost', 'github', 'octo'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an account already linked to someone else', async () => {
    repository.findOwner.mockResolvedValue('other-member');
    await expect(service.link('m1', 'github', 'octo')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('lets a member re-submit their own account', async () => {
    repository.findOwner.mockResolvedValue('m1');
    await expect(service.link('m1', 'github', 'octo')).resolves.toBeDefined();
  });

  it('maps a provider+handle unique violation to ConflictException', async () => {
    repository.upsert.mockRejectedValueOnce({
      cause: {
        code: '23505',
        constraint: 'uq_member_identities_provider_handle',
      },
    });
    await expect(service.link('m1', 'github', 'octo')).rejects.toThrow(
      new ConflictException(
        'This github account is already linked to another member',
      ),
    );
  });

  it('rethrows unrelated unique violations', async () => {
    const error = {
      code: '23505',
      constraint: 'uq_member_identities_member_provider',
    };
    repository.upsert.mockRejectedValueOnce(error);
    await expect(service.link('m1', 'github', 'octo')).rejects.toBe(error);
  });

  it('unlink throws when nothing was linked', async () => {
    repository.remove.mockResolvedValue(false);
    await expect(service.unlink('m1', 'github')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  describe('linkVerified', () => {
    const verifiedAt = new Date('2026-12-24T10:00:00.000Z');
    const linked = (replaced: string[] = []) => ({
      status: 'linked',
      identity: {
        memberId: 'm1',
        provider: 'github',
        handle: 'octo-cat',
        externalId: '583231',
        verifiedAt,
      },
      replaced,
    });
    const call = (handle = 'Octo-Cat', externalId = '583231') =>
      service.linkVerified({
        projectId: 'p1',
        serverId: 's1',
        memberId: 'm1',
        provider: 'github',
        handle,
        externalId,
      });

    beforeEach(() => {
      repository.linkVerified.mockResolvedValue(linked());
    });

    it('saves the normalised handle and the provider id as verified', async () => {
      await expect(call()).resolves.toEqual({
        memberId: 'm1',
        provider: 'github',
        handle: 'octo-cat',
        externalId: '583231',
        verified: true,
        verifiedAt: '2026-12-24T10:00:00.000Z',
      });
      expect(repository.linkVerified).toHaveBeenCalledWith({
        serverId: 's1',
        memberId: 'm1',
        provider: 'github',
        handle: 'octo-cat',
        externalId: '583231',
      });
    });

    it('rejects an unknown provider, a bad handle and a bad GitHub id', async () => {
      await expect(
        service.linkVerified({
          projectId: 'p1',
          serverId: 's1',
          memberId: 'm1',
          provider: 'myspace',
          handle: 'tom',
          externalId: '1',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(call('no good!')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      for (const id of ['', 'abc', '-1', '1'.repeat(21)]) {
        await expect(call('octo', id)).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(repository.linkVerified).not.toHaveBeenCalled();
    });

    it('answers 404 when the member is not in the server', async () => {
      repository.linkVerified.mockResolvedValue({ status: 'not_member' });
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
      expect(audit.logAction).not.toHaveBeenCalled();
    });

    it('answers 409 when another member already verified the account', async () => {
      repository.linkVerified.mockResolvedValue({ status: 'taken' });
      await expect(call()).rejects.toThrow(
        new ConflictException(
          'This github account is already verified for another member',
        ),
      );
    });

    it('maps a unique violation from a concurrent claim to 409', async () => {
      repository.linkVerified.mockRejectedValue({
        code: '23505',
        constraint: 'uq_member_identities_provider_handle',
      });
      await expect(call()).rejects.toBeInstanceOf(ConflictException);
    });

    it('audits the verification', async () => {
      await call();
      expect(audit.logAction).toHaveBeenCalledWith({
        actionType: 'member',
        action: 'identity_verified',
        entityType: 'member',
        entityId: 'm1',
        details: {
          projectId: 'p1',
          serverId: 's1',
          provider: 'github',
          handle: 'octo-cat',
          externalId: '583231',
          replacedMemberIds: [],
        },
        severity: 'info',
      });
    });

    it('audits as a warning when it took the account from unverified links', async () => {
      repository.linkVerified.mockResolvedValue(linked(['m2']));
      await call();
      expect(audit.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({ replacedMemberIds: ['m2'] }),
          severity: 'warning',
        }),
      );
    });
  });
});
