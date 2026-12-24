import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

export class LinkVerifiedIdentityDto {
  @ApiProperty({
    description:
      'The username the provider returned for the signed-in account (for GitHub, `login` from `GET /user`).',
    example: 'octocat',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  handle!: string;

  @ApiProperty({
    description:
      "The provider's stable account id (for GitHub, the numeric `id` from `GET /user`). It identifies the account after a username change.",
    example: '583231',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  externalId!: string;
}

export class VerifiedIdentityResponseDto {
  @ApiProperty({ example: '123456789012345678' })
  memberId!: string;

  @ApiProperty({ example: 'github' })
  provider!: string;

  @ApiProperty({ example: 'octocat', description: 'Stored lowercase.' })
  handle!: string;

  @ApiProperty({ example: '583231', nullable: true, type: String })
  externalId!: string | null;

  @ApiProperty({ example: true })
  verified!: boolean;

  @ApiProperty({
    example: '2026-12-24T10:00:00.000Z',
    nullable: true,
    type: String,
  })
  verifiedAt!: string | null;
}
