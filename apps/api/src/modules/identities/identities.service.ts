import {
  BadRequestException,
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { DrizzleTx } from '../../database/database.constants';
import { AuditService } from '../audit/audit.service';
import { IdentitiesRepository } from './identities.repository';
import {
  IDENTITY_PROVIDERS,
  isIdentityProvider,
  type IdentityProvider,
} from './identity-providers';

@Injectable()
export class IdentitiesService {
  constructor(
    private readonly repository: IdentitiesRepository,
    // audit.service imports projects.service, which leads back here.
    @Inject(forwardRef(() => AuditService))
    private readonly auditService: AuditService,
  ) {}

  /**
   * Checks a (member, handle) pair without writing anything, so a bad
   * submission can be refused before it is stored. Returns the handle in its
   * canonical form.
   */
  async assertLinkable(
    memberId: string,
    provider: string,
    rawHandle: string,
    tx?: DrizzleTx,
  ): Promise<string> {
    if (!isIdentityProvider(provider)) {
      throw new BadRequestException(`Unknown identity provider "${provider}"`);
    }
    const handle = IDENTITY_PROVIDERS[provider].normalizeHandle(rawHandle);
    if (handle === null) {
      throw new BadRequestException(
        `"${rawHandle}" is not a valid ${provider} username`,
      );
    }
    const exists = tx
      ? await this.repository.memberExists(memberId, tx)
      : await this.repository.memberExists(memberId);
    if (!exists) {
      throw new NotFoundException('Member not found');
    }
    const owner = tx
      ? await this.repository.findOwner(provider, handle, tx)
      : await this.repository.findOwner(provider, handle);
    if (owner !== null && owner !== memberId) {
      throw new ConflictException(
        `This ${provider} account is already linked to another member`,
      );
    }
    return handle;
  }

  async link(
    memberId: string,
    provider: string,
    rawHandle: string,
    tx?: DrizzleTx,
  ) {
    const handle = tx
      ? await this.assertLinkable(memberId, provider, rawHandle, tx)
      : await this.assertLinkable(memberId, provider, rawHandle);
    try {
      return await (tx
        ? this.repository.upsert({ memberId, provider, handle }, tx)
        : this.repository.upsert({ memberId, provider, handle }));
    } catch (error) {
      if (isProviderHandleConflict(error)) {
        throw new ConflictException(
          `This ${provider} account is already linked to another member`,
        );
      }
      throw error;
    }
  }

  async unlink(memberId: string, provider: string): Promise<void> {
    if (!(await this.repository.remove(memberId, provider))) {
      throw new NotFoundException('No such identity');
    }
  }

  list(provider: IdentityProvider, roleIds?: string[]) {
    return this.repository.list(provider, roleIds);
  }

  /**
   * Saves an account the calling project proved the member owns (for GitHub,
   * through a GitHub sign-in). It replaces another member's unverified link to
   * the same account, and is refused when another member verified it first.
   */
  async linkVerified(input: {
    projectId: string;
    serverId: string;
    memberId: string;
    provider: string;
    handle: string;
    externalId: string;
  }) {
    const { provider } = input;
    if (!isIdentityProvider(provider)) {
      throw new BadRequestException(`Unknown identity provider "${provider}"`);
    }
    const rule = IDENTITY_PROVIDERS[provider];
    const handle = rule.normalizeHandle(input.handle);
    if (handle === null) {
      throw new BadRequestException(
        `"${input.handle}" is not a valid ${provider} username`,
      );
    }
    const externalId = rule.normalizeExternalId(input.externalId);
    if (externalId === null) {
      throw new BadRequestException(
        `"${input.externalId}" is not a valid ${provider} account id`,
      );
    }

    let result: Awaited<ReturnType<IdentitiesRepository['linkVerified']>>;
    try {
      result = await this.repository.linkVerified({
        serverId: input.serverId,
        memberId: input.memberId,
        provider,
        handle,
        externalId,
      });
    } catch (error) {
      // Two verified claims for one account at once: the unique index decides.
      if (isProviderHandleConflict(error)) {
        throw new ConflictException(
          `This ${provider} account is already verified for another member`,
        );
      }
      throw error;
    }

    if (result.status === 'not_member') {
      throw new NotFoundException('Member not found in this server');
    }
    if (result.status === 'taken') {
      throw new ConflictException(
        `This ${provider} account is already verified for another member`,
      );
    }

    this.auditService.logAction({
      actionType: 'member',
      action: 'identity_verified',
      entityType: 'member',
      entityId: input.memberId,
      details: {
        projectId: input.projectId,
        serverId: input.serverId,
        provider,
        handle,
        externalId,
        replacedMemberIds: result.replaced,
      },
      // Taking an account from another member's link is worth a look.
      severity: result.replaced.length > 0 ? 'warning' : 'info',
    });

    const { identity } = result;
    return {
      memberId: identity.memberId,
      provider: identity.provider,
      handle: identity.handle,
      externalId: identity.externalId,
      verified: true,
      verifiedAt: identity.verifiedAt?.toISOString() ?? null,
    };
  }
}

function isProviderHandleConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    constraint?: unknown;
    cause?: { code?: unknown; constraint?: unknown };
  };
  const pg = err.code === '23505' ? err : err.cause;
  return (
    pg?.code === '23505' &&
    pg.constraint === 'uq_member_identities_provider_handle'
  );
}
