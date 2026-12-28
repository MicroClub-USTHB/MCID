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

export class SigningKeySummaryDto {
  @ApiProperty({ description: 'Key ID' })
  kid!: string;

  @ApiProperty({ enum: ['ES256'] })
  alg!: string;

  @ApiProperty({
    enum: ['pending', 'signing', 'retiring', 'unpublished'],
    description:
      '`pending`: published, signs later. `signing`: signs now. `retiring`: published, no longer signs. `unpublished`: out of the JWKS (retired or withdrawn).',
  })
  status!: 'pending' | 'signing' | 'retiring' | 'unpublished';

  @ApiProperty({ format: 'date-time', description: 'When it starts signing' })
  signFrom!: string;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    description: 'When it leaves the JWKS; null while no date is set',
  })
  unpublishAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export class WithdrawSigningKeyResponseDto {
  @ApiProperty({ description: 'The key taken out of the JWKS' })
  withdrawn!: string;

  @ApiProperty({
    nullable: true,
    type: String,
    description:
      'The key that signs from now on; null only when SIGNING_MASTER_KEY is not set',
  })
  signer!: string | null;
}
