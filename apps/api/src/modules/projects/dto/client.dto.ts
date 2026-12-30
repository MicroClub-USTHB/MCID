import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export enum ClientKindDto {
  WEB = 'web',
  SPA = 'spa',
  NATIVE = 'native',
  SERVICE = 'service',
}

export class CreateClientDto {
  @ApiProperty({ example: 'Events web' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name: string;

  @ApiProperty({ enum: ClientKindDto })
  @IsEnum(ClientKindDto)
  kind: ClientKindDto;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  postLogoutRedirectUris?: string[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  backchannelLogoutUri?: string | null;
}

export class UpdateClientDto {
  @ApiPropertyOptional({ example: 'Events web' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional({ enum: ClientKindDto })
  @IsOptional()
  @IsEnum(ClientKindDto)
  kind?: ClientKindDto;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  postLogoutRedirectUris?: string[];

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  backchannelLogoutUri?: string | null;
}

export class ClientRedirectUriDto {
  @ApiProperty({ example: 'https://events.example.com/callback' })
  @IsString()
  @MinLength(1)
  uri: string;
}

export class ClientResponseDto {
  @ApiProperty() clientId: string;
  @ApiProperty() projectId: string;
  @ApiProperty() name: string;
  @ApiProperty({ enum: ClientKindDto }) kind: ClientKindDto;
  @ApiProperty({ enum: ['client_secret_basic', 'none'] }) authMethod: string;
  @ApiPropertyOptional({ nullable: true }) secretPrefix: string | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  secretCreatedAt: Date | null;
  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  secretLastUsedAt: Date | null;
  @ApiProperty({ type: [String] }) postLogoutRedirectUris: string[];
  @ApiPropertyOptional({ nullable: true }) backchannelLogoutUri: string | null;
  @ApiProperty() isActive: boolean;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt: Date;
  @ApiProperty({ type: String, format: 'date-time' }) updatedAt: Date;
  @ApiProperty({ type: [String] }) redirectUris: string[];
}

export class ClientCreatedResponseDto extends ClientResponseDto {
  @ApiPropertyOptional({ description: 'Shown once for confidential clients.' })
  clientSecret?: string;
}
