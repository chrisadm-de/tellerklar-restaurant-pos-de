// invoices.module.ts — B2B outgoing invoices (stage 1).

import { Module } from '@nestjs/common';
import { AuditModule } from '../../audit/audit.module';
import { FiskaltrustDeModule } from '../fiskaltrust-de/fiskaltrust-de.module';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

@Module({
  imports: [AuditModule, FiskaltrustDeModule],
  controllers: [InvoicesController],
  providers: [InvoicesService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
