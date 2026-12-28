import { Controller, Get, Header } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  JwksResponseDto,
  OpenIdConfigurationDto,
} from './dto/keys-response.dto';
import { KeysService } from './keys.service';

/** Cached by projects and proxies for 5 minutes, less than the publish-ahead time. */
const PUBLIC_CACHE = 'public, max-age=300';

/**
 * The public side of MCID's token keys: no credentials, so any project
 * backend can fetch them and verify tokens without calling MCID per request.
 */
@ApiTags('Signing Keys')
@Controller()
export class KeysController {
  constructor(
    private readonly keys: KeysService,
    private readonly config: ConfigService,
  ) {}

  @Get('oauth/jwks')
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiOperation({
    summary: 'Get the public keys MCID signs tokens with',
    description:
      'A JSON Web Key Set (RFC 7517). Verify a token with the key whose `kid` matches the token header. Keys rotate every week; a new key appears a day before it signs, so a JWKS cached for up to 5 minutes is always enough. Public, no credentials.',
  })
  @ApiOkResponse({
    type: JwksResponseDto,
    description: 'The published keys.',
  })
  jwks() {
    return this.keys.jwks();
  }

  @Get('.well-known/openid-configuration')
  @Header('Cache-Control', PUBLIC_CACHE)
  @ApiOperation({
    summary: 'Get the discovery document',
    description:
      'OpenID Connect Discovery: the issuer and where its keys are. It lists only what MCID serves today; the authorization, token and userinfo endpoints are added as they ship. Public, no credentials.',
  })
  @ApiOkResponse({
    type: OpenIdConfigurationDto,
    description: 'The discovery document.',
  })
  discovery(): OpenIdConfigurationDto {
    const base = this.config
      .get<string>('app.baseUrl', 'http://localhost:3000')
      .replace(/\/+$/, '');
    const issuer = `${base}/${this.config.get<string>('app.apiPrefix', 'api')}`;
    return { issuer, jwks_uri: `${issuer}/oauth/jwks` };
  }
}
