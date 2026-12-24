import { Module } from '@nestjs/common';
import { ProjectsModule } from '../projects/projects.module';
import { IdentitiesController } from './identities.controller';
import { IdentitiesModule } from './identities.module';
import { MemberIdentitiesController } from './member-identities.controller';

/** HTTP surface for linked accounts. ProjectsModule is here for ApiKeyGuard only. */
@Module({
  imports: [ProjectsModule, IdentitiesModule],
  controllers: [IdentitiesController, MemberIdentitiesController],
})
export class IdentitiesApiModule {}
