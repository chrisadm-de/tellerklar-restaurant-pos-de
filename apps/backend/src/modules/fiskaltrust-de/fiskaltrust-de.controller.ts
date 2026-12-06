/**
 * fiskaltrust-de.controller.ts — REST endpoints for the German fiscal module
 *
 *   GET  /v1/fiskaltrust-de/health           — is the middleware reachable?
 *   GET  /v1/fiskaltrust-de/stats            — submitted / pending / failed
 *   GET  /v1/fiskaltrust-de/receipt/:orderId — receipt data for printing
 *
 * License: AGPL-3.0-only (same as TellerKlar)
 */

import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';
import type { SessionUser } from '@tellerklar-restaurant/types';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FiskaltrustDeService } from './fiskaltrust-de.service';

// Order ids are Prisma cuid2, not RFC-4122 UUIDs — a .uuid() check rejected
// every real order with 400 (the bug myDATA hit). Accept both.
const orderIdSchema = z
  .string()
  .refine(
    (v) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        v,
      ) || /^c[a-z0-9]{20,40}$/i.test(v),
    { message: 'orderId must be a UUID or cuid2' },
  );

@ApiTags('fiskaltrust-de')
@Controller('v1/fiskaltrust-de')
export class FiskaltrustDeController {
  constructor(
    private readonly service: FiskaltrustDeService,
    private readonly branchAccess: BranchAccessService,
    private readonly prisma: PrismaService,
  ) {}

  @Auth('settings.manage')
  @Get('health')
  @ApiOperation({
    summary: 'Prüft, ob die fiskaltrust.Middleware erreichbar ist',
  })
  async health() {
    const reachable = await this.service.health();
    return {
      enabled: this.service.isEnabled,
      mode: this.service.currentMode,
      sandbox: this.service.isSandbox,
      reachable,
    };
  }

  @Auth('reports.access')
  @Get('stats')
  @ApiQuery({ name: 'branchId', required: false })
  @ApiOperation({ summary: 'Signierte/ausstehende/fehlgeschlagene Belege' })
  async stats(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId?: string,
  ) {
    if (branchId)
      await this.branchAccess.assertAccess(user.restaurantId, branchId);
    return this.service.stats(branchId);
  }

  @Auth('reports.access')
  @Get('receipt/:orderId')
  @ApiOperation({ summary: 'Belegdaten für den Bon-Druck (QR, TSE-Daten)' })
  async receipt(
    @CurrentUser() user: SessionUser,
    @Param('orderId') orderId: string,
  ) {
    const parsed = orderIdSchema.safeParse(orderId);
    if (!parsed.success) throw new BadRequestException('Invalid orderId');

    // Resolve the order's branch before asserting access — never treat the
    // orderId as a branchId (that was a cross-tenant bug in myDATA).
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { branchId: true },
    });
    if (!order) throw new BadRequestException(`Order ${orderId} not found`);
    await this.branchAccess.assertAccess(user.restaurantId, order.branchId);

    const data = await this.service.getReceiptData(orderId);
    return data ? { submitted: true, ...data } : { submitted: false };
  }

  /**
   * Requeues one FAILED receipt for signing; ?force=true also recovers a row
   * stranded in SIGNING by a crash (may duplicate a TSE signature — the
   * operator must check the fiskaltrust portal queue afterwards).
   */
  @Auth('settings.manage')
  @Post('receipts/:receiptId/requeue')
  @ApiOperation({
    summary:
      'Stellt einen fehlgeschlagenen Beleg zum erneuten Signieren zurück in die Warteschlange; force=true auch für beim Signieren abgestürzte SIGNING-Belege',
  })
  async requeue(
    @Param('receiptId') receiptId: string,
    @Query('force') force?: string,
  ) {
    return this.service.requeueFailed(receiptId, force === 'true');
  }
}
