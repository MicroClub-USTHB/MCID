import { Body, Controller, Param, Put, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiSecurity,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Request } from 'express';
import { RequireScope } from '../../common/decorators/require-scope.decorator';
import { ApiKeyGuard } from '../../common/guards/api-key.guard';
import * as schema from '../../database/entities';
import {
  LinkVerifiedIdentityDto,
  VerifiedIdentityResponseDto,
} from './dto/link-verified-identity.dto';
import { IdentitiesService } from './identities.service';
import { IDENTITY_PROVIDER_NAMES } from './identity-providers';

interface RequestWithProject extends Request {
  project?: typeof schema.projects.$inferSelect;
}

@ApiTags('Identities')
@ApiSecurity('api-key')
@Controller('servers/:serverId/members/:discordId/identities')
@UseGuards(ApiKeyGuard)
export class MemberIdentitiesController {
  constructor(private readonly service: IdentitiesService) {}

  @Put(':provider')
  @RequireScope('verify_identities')
  @ApiOperation({
    summary: 'Save an account the member proved they own',
    description:
      'For a project that made the member sign in with the provider (for GitHub, an OAuth ' +
      'sign-in) and read the account from it. The link is stored as verified. It replaces ' +
      "the member's own link and any other member's unverified link to the same username. " +
      'It is refused when another member already verified that account, by username or by id.',
  })
  @ApiParam({
    name: 'serverId',
    description: 'Discord server ID',
    example: '987654321098765432',
  })
  @ApiParam({
    name: 'discordId',
    description: 'Discord member ID',
    example: '123456789012345678',
  })
  @ApiParam({ name: 'provider', enum: IDENTITY_PROVIDER_NAMES })
  @ApiOkResponse({
    description: 'Link saved as verified',
    type: VerifiedIdentityResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Unknown provider, or invalid username or account id',
  })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid API key' })
  @ApiForbiddenResponse({
    description: 'Project lacks the verify_identities scope on this server',
  })
  @ApiNotFoundResponse({
    description: 'Server not found, or the member is not in it',
  })
  @ApiConflictResponse({
    description: 'Another member already verified this account',
  })
  linkVerified(
    @Param('serverId') serverId: string,
    @Param('discordId') discordId: string,
    @Param('provider') provider: string,
    @Body() dto: LinkVerifiedIdentityDto,
    @Req() req: RequestWithProject,
  ): Promise<VerifiedIdentityResponseDto> {
    return this.service.linkVerified({
      projectId: req.project!.id,
      serverId,
      memberId: discordId,
      provider,
      handle: dto.handle,
      externalId: dto.externalId,
    });
  }
}
