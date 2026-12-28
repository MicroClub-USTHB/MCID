import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Request } from 'express';
import { RootOnly } from '../../common/decorators/admin-access.decorator';
import { AdminAccessGuard } from '../../common/guards/admin-access.guard';
import { extractClientInfo } from '../../common/utils/client-info.util';
import {
  SigningKeySummaryDto,
  WithdrawSigningKeyResponseDto,
} from './dto/keys-response.dto';
import { KeysService } from './keys.service';

type RequestWithMember = Request & { memberId: string };

/**
 * Root admins see the signing keys and can withdraw one at once, for example
 * when it may have leaked. Not a catalog resource, so it cannot be granted.
 */
@ApiTags('Admin Signing Keys')
@ApiBearerAuth('session-token')
@ApiUnauthorizedResponse({ description: 'Missing or invalid admin session.' })
@ApiForbiddenResponse({ description: 'Root admin access required.' })
@Controller('admin/signing-keys')
@UseGuards(AdminAccessGuard)
@RootOnly()
export class AdminSigningKeysController {
  constructor(private readonly keys: KeysService) {}

  @Get()
  @ApiOperation({
    summary: 'List the signing keys',
    description:
      'Every key, oldest first, with its stage. Never includes private key material.',
  })
  @ApiOkResponse({
    type: [SigningKeySummaryDto],
    description: 'The keys, oldest first.',
  })
  list() {
    return this.keys.list();
  }

  @Post(':kid/withdraw')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Withdraw a signing key',
    description:
      'Takes the key out of the JWKS at once, so tokens it signed stop verifying once projects refetch the JWKS. If it was signing, the next key signs from now on, or a new one is created. Audited as `access` / `signing_key_withdrawn`.',
  })
  @ApiOkResponse({
    type: WithdrawSigningKeyResponseDto,
    description: 'The withdrawn key and the key that signs from now on.',
  })
  @ApiNotFoundResponse({
    description: 'No key with this kid is published now.',
  })
  withdraw(@Param('kid') kid: string, @Req() req: RequestWithMember) {
    return this.keys.withdraw(kid, {
      memberId: req.memberId,
      ...extractClientInfo(req),
    });
  }
}
