import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { ProjectAccessRepository } from './project-access.repository';

@Module({
  imports: [AuditModule],
  providers: [ProjectAccessRepository],
  exports: [],
})
export class ProjectAccessModule {}
