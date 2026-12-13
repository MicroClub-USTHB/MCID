import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';

@Module({
  imports: [AuditModule],
  providers: [ProjectAccessRepository, ProjectAccessService],
  exports: [ProjectAccessService],
})
export class ProjectAccessModule {}
