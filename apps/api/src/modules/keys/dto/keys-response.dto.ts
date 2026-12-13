import { ApiProperty } from '@nestjs/swagger';

/** One public signing key, as RFC 7517 describes it. */
export class PublicJwkDto {
  @ApiProperty({ enum: ['EC'], description: 'Key type' })
  kty!: 'EC';

  @ApiProperty({ enum: ['P-256'], description: 'Curve' })
  crv!: 'P-256';

  @ApiProperty({ description: 'X coordinate, base64url' })
  x!: string;

  @ApiProperty({ description: 'Y coordinate, base64url' })
  y!: string;

  @ApiProperty({
    description:
      'Key ID: the RFC 7638 thumbprint of the key. A token names the key that signed it with this value.',
    example: 'oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U',
  })
  kid!: string;

  @ApiProperty({ enum: ['ES256'], description: 'Signing algorithm' })
  alg!: 'ES256';

  @ApiProperty({ enum: ['sig'], description: 'Used for signatures' })
  use!: 'sig';
}

export class JwksResponseDto {
  @ApiProperty({
    type: [PublicJwkDto],
    description:
      'Every key published now: the one signing, the next one (published a day before it signs) and the previous one (kept a day after it stops). Empty until the first key exists.',
  })
  keys!: PublicJwkDto[];
}

export class OpenIdConfigurationDto {
  @ApiProperty({
    description:
      'The issuer: the API base address, `<BASE_URL>/api`. Tokens carry it in `iss`.',
    example: 'https://mcid.microclub.info/api',
  })
  issuer!: string;

  @ApiProperty({
    description: 'Where the public signing keys are published.',
    example: 'https://mcid.microclub.info/api/oauth/jwks',
  })
  jwks_uri!: string;
}
