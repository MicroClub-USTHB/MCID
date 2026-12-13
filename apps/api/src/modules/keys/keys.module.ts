import { Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AdminSigningKeysController } from './admin-signing-keys.controller';
import { KeysController } from './keys.controller';
import { KeysRepository } from './keys.repository';
import { KeysService } from './keys.service';

/**
 * The keys MCID signs its tokens with. KeysService is the only code that
 * opens a private key; other modules ask it for a signer.
 */
@Module({
  imports: [AuditModule],
  controllers: [KeysController, AdminSigningKeysController],
  providers: [KeysService, KeysRepository],
  exports: [KeysService],
})
export class KeysModule implements OnModuleInit, OnModuleDestroy {
  constructor(private readonly keys: KeysService) {}

  onModuleInit() {
    if (process.env.NODE_ENV !== 'test') {
      this.keys.startSchedule();
    }
  }

  onModuleDestroy() {
    this.keys.stopSchedule();
  }
}
