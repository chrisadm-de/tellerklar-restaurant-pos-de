/**
 * fiskaltrust-de.module.ts — KassenSichV fiscalisation (Germany)
 *
 * Registers the service and controller. Exports the service so OrdersModule can
 * call recordPaidOrder() during checkout, in the same transaction as the
 * OPEN→PAID update.
 *
 * Parallel to VerifactuModule (Spain); both are selected per branch by the
 * fiscal dispatcher.
 *
 * License: AGPL-3.0-only (same as TellerKlar)
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../../audit/audit.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { FiskaltrustDeConfigService } from './fiskaltrust-de.config';
import { FiskaltrustDeController } from './fiskaltrust-de.controller';
import { FiskaltrustDeService } from './fiskaltrust-de.service';
import { BranchAccessService } from '../../common/services/branch-access.service';

@Module({
  imports: [ConfigModule, AuditModule, PrismaModule],
  controllers: [FiskaltrustDeController],
  providers: [
    FiskaltrustDeService,
    FiskaltrustDeConfigService,
    BranchAccessService,
  ],
  exports: [FiskaltrustDeService, FiskaltrustDeConfigService],
})
export class FiskaltrustDeModule {}
