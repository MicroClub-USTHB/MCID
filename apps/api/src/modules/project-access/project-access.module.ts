import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { ProjectAccessRepository } from './project-access.repository';
import { ProjectAccessService } from './project-access.service';
import { SessionRevocationService } from './session-revocation.service';

@Module({
  imports: [AuditModule],
  providers: [
    ProjectAccessRepository,
    ProjectAccessService,
    SessionRevocationService,
  ],
  exports: [ProjectAccessService, SessionRevocationService],
})
export class ProjectAccessModule {}
