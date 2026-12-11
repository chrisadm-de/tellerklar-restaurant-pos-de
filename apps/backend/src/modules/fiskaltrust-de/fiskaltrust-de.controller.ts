/**
 * fiskaltrust-de.controller.ts — REST endpoints for the German fiscal module
 *
 *   GET  /v1/fiskaltrust-de/settings?branchId= — connection settings (no token)
 *   PUT  /v1/fiskaltrust-de/settings?branchId= — save them (token sealed)
 *   GET  /v1/fiskaltrust-de/health?branchId=   — is the middleware reachable?
 *   GET  /v1/fiskaltrust-de/stats?branchId=    — submitted / pending / failed
 *   GET  /v1/fiskaltrust-de/receipt/:orderId   — receipt data for printing
 *   POST /v1/fiskaltrust-de/receipts/:id/requeue — retry one failed receipt
 *
 * The CashBox GUID and access token are entered in Settings and stored per
 * branch; the token is sealed and never returned. Environment variables remain
 * the fallback for a branch without a row (existing BYODC installs).
 *
 * License: AGPL-3.0-only (same as TellerKlar)
 */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';
import type { SessionUser } from '@tellerklar-restaurant/types';
import { AuditService } from '../../audit/audit.service';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  FiskaltrustDeConfigService,
  type FtMode,
} from './fiskaltrust-de.config';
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

const settingsSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(['BYODC', 'CLOUD']),
  url: z.string().min(1).max(300),
  cashboxId: z.string().max(64).default(''),
  // Empty means "keep the stored token"; the form never sends it back.
  accessToken: z.string().max(300).optional(),
  sandbox: z.boolean(),
  posSystemId: z.string().max(80).default(''),
  terminalId: z.string().max(80).default(''),
});

@ApiTags('fiskaltrust-de')
@Controller('v1/fiskaltrust-de')
export class FiskaltrustDeController {
  constructor(
    private readonly service: FiskaltrustDeService,
    private readonly ftCfg: FiskaltrustDeConfigService,
    private readonly branchAccess: BranchAccessService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Auth('settings.manage')
  @Get('settings')
  @ApiQuery({ name: 'branchId', required: true })
  @ApiOperation({
    summary:
      'fiskaltrust-Verbindung dieser Filiale (ohne AccessToken im Klartext)',
  })
  async settings(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.branchAccess.assertAccess(user.restaurantId, branchId);
    return this.ftCfg.load(user.restaurantId, branchId);
  }

  @Auth('settings.manage')
  @Put('settings')
  @ApiQuery({ name: 'branchId', required: true })
  @ApiOperation({
    summary:
      'fiskaltrust-Verbindung speichern (AccessToken wird verschlüsselt abgelegt)',
  })
  async saveSettings(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.branchAccess.assertAccess(user.restaurantId, branchId);
    const parsed = settingsSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException(
        'Ungültige fiskaltrust-Einstellungen: ' +
          parsed.error.issues.map((i) => i.path.join('.')).join(', '),
      );
    const dto = parsed.data;
    const cashboxId = dto.cashboxId.trim();
    if (!FiskaltrustDeConfigService.validateCashBoxId(cashboxId))
      throw new BadRequestException(
        'Die CashBox-ID muss eine GUID sein (8-4-4-4-12 Hex-Zeichen), wie im fiskaltrust.Portal angezeigt.',
      );
    if (!/^https?:\/\//i.test(dto.url.trim()))
      throw new BadRequestException(
        'Die URL muss mit http:// oder https:// beginnen.',
      );
    if (dto.enabled && dto.mode === 'CLOUD' && !cashboxId)
      throw new BadRequestException(
        'Zum Aktivieren im Cloud-Modus CashBox-ID und AccessToken eintragen.',
      );

    const saved = await this.ftCfg.save(user.restaurantId, branchId, {
      enabled: dto.enabled,
      mode: dto.mode.toLowerCase() as FtMode,
      url: dto.url,
      cashboxId,
      accessToken: dto.accessToken,
      sandbox: dto.sandbox,
      posSystemId: dto.posSystemId,
      terminalId: dto.terminalId,
    });

    // Never log the token; record only whether one is now present.
    await this.audit.record({
      userId: user.id,
      action: 'fiskaltrust.settings_changed',
      entity: 'Branch',
      entityId: branchId,
      metadata: {
        enabled: saved.enabled,
        mode: saved.mode,
        url: saved.url,
        sandbox: saved.sandbox,
        hasAccessToken: saved.hasAccessToken,
      },
    });
    return saved;
  }

  @Auth('settings.manage')
  @Get('health')
  @ApiQuery({ name: 'branchId', required: false })
  @ApiOperation({
    summary: 'Prüft, ob die fiskaltrust.Middleware erreichbar ist',
  })
  async health(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId?: string,
  ) {
    if (branchId)
      await this.branchAccess.assertAccess(user.restaurantId, branchId);
    const cfg = branchId
      ? await this.ftCfg.load(user.restaurantId, branchId)
      : this.ftCfg.envView();
    const reachable = await this.service.health(branchId);
    return {
      enabled: cfg.enabled,
      mode: cfg.mode,
      sandbox: cfg.sandbox,
      source: cfg.source,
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
    @CurrentUser() user: SessionUser,
    @Param('receiptId') receiptId: string,
    @Query('force') force?: string,
  ) {
    // Scope the receipt to the caller's restaurant before touching it: this
    // endpoint used to accept any receipt id (a cross-tenant requeue). FtReceipt
    // has no branch relation, so join through the branch row by branchId.
    const row = await this.prisma.ftReceipt.findUnique({
      where: { id: receiptId },
      select: { branchId: true },
    });
    if (!row) throw new BadRequestException(`Receipt ${receiptId} not found`);
    const branch = await this.prisma.branch.findFirst({
      where: { id: row.branchId, restaurantId: user.restaurantId },
      select: { id: true },
    });
    if (!branch)
      throw new BadRequestException(`Receipt ${receiptId} not found`);
    return this.service.requeueFailed(receiptId, force === 'true');
  }
}
