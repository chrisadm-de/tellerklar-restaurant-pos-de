// invoices.module.ts — B2B outgoing invoices (stage 1).

import { Module } from '@nestjs/common';
import { AuditModule } from '../../audit/audit.module';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { BranchTimeService } from '../../common/services/branch-time.service';
import { FiskaltrustDeModule } from '../fiskaltrust-de/fiskaltrust-de.module';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

@Module({
  imports: [AuditModule, FiskaltrustDeModule],
  controllers: [InvoicesController],
  providers: [InvoicesService, BranchAccessService, BranchTimeService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
