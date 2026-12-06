import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
  UsePipes,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  assertValidImageSignature,
  imageUploadOptions,
} from '../../common/upload/image-upload.config';
import { ApiTags } from '@nestjs/swagger';
import {
  ingredientUnitSchema,
  type IngredientUnit,
  productionQualitySchema,
  correctProductionSchema,
  decisionSchema,
  journalAdjustmentSchema,
  stockReceiptSchema,
  stockTakeSchema,
  stockLocationSchema,
  locationTransferSchema,
  type StockLocationDto,
  type LocationTransferDto,
  type StockTakeDto,
  type JournalAdjustmentDto,
  type StockReceiptDto,
  permissionSatisfied,
  productionEntrySchema,
  productRecipeSchema,
  type ProductRecipeDto,
  reasonSchema,
  stockJournalEntrySchema,
  stockJournalDraftSchema,
  type StockJournalEntryDto,
  type StockJournalDraftDto,
  type StockJournalType,
  wasteEntrySchema,
  type CorrectProductionDto,
  type ProductionEntryDto,
  type SessionUser,
  type WasteEntryDto,
} from '@tellerklar-restaurant/types';
import { z } from 'zod';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { PrismaService } from '../../prisma/prisma.service';
import { toCsv } from '../reports/csv';
import { allowedUnits } from './units';
import {
  ProductionService,
  type ProductionFilters,
} from './production.service';
import { StockJournalService } from './stock-journal.service';
import {
  StockJournalEntriesService,
  type JournalKind,
} from './stock-journal-entries.service';
import { ManufacturingService } from './manufacturing.service';
import { RecipesService } from './recipes.service';
import {
  ProductionReportsService,
  type ReportFilters,
} from './production-reports.service';
import { StockLocationsService } from './stock-locations.service';
import {
  WasteEntriesService,
  type WasteFilters,
} from './waste-entries.service';

const date = (v?: string) => {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const prodFilters = (
  q: Record<string, string | undefined>,
): ProductionFilters => ({
  from: date(q.from),
  to: date(q.to),
  productId: q.productId || undefined,
  location: q.location || undefined,
  shift: q.shift || undefined,
  employeeId: q.employeeId || undefined,
  status: (['DRAFT', 'POSTED', 'VOIDED'] as const).find((s) => s === q.status),
});
const wasteFilters = (q: Record<string, string | undefined>): WasteFilters => ({
  from: date(q.from),
  to: date(q.to),
  ingredientId: q.ingredientId || undefined,
  reason: q.reason || undefined,
  shift: q.shift || undefined,
  employeeId: q.employeeId || undefined,
  location: q.location || undefined,
  kind: q.kind === 'INGREDIENT' || q.kind === 'FINISHED' ? q.kind : undefined,
  status: q.status || undefined,
});
const reason = new ZodValidationPipe(reasonSchema);
const voucherPreviewSchema = productionEntrySchema.pick({
  inputs: true,
  outputs: true,
  costing: true,
  allocationMethod: true,
});
const reportFilters = (q: Record<string, string>): ReportFilters => ({
  from: /^\d{4}-\d{2}-\d{2}$/.test(q.from ?? '') ? q.from : undefined,
  to: /^\d{4}-\d{2}-\d{2}$/.test(q.to ?? '') ? q.to : undefined,
  productId: q.productId || undefined,
  batchRef: q.batchRef || undefined,
  po: q.po || undefined,
  locationId: q.locationId || undefined,
  recipeId: q.recipeId || undefined,
});
const previewSchema = productionEntrySchema.pick({
  inputs: true,
  outputs: true,
});

@ApiTags('stock-journal')
@Controller('v1/inventory')
export class StockJournalController {
  constructor(
    private readonly journal: StockJournalService,
    private readonly production: ProductionService,
    private readonly waste: WasteEntriesService,
    private readonly locations: StockLocationsService,
    private readonly mfg: ManufacturingService,
    private readonly recipes: RecipesService,
    private readonly prodReports: ProductionReportsService,
    private readonly prisma: PrismaService,
    private readonly entries: StockJournalEntriesService,
    private readonly branchAccess: BranchAccessService,
  ) {}

  private access(u: SessionUser, branchId: string) {
    return this.branchAccess.assertAccess(u.restaurantId, branchId);
  }

  private opts(u: SessionUser) {
    return { canPrice: permissionSatisfied(u.permissions, 'menu.price') };
  }

  // ---- stock journal entries: transfer, waste, correction (production has its own routes) ----------------

  /** Waste is a kitchen job (production.record); moving stock between places and correcting counts need journal.manage. */
  private assertKind(u: SessionUser, type: StockJournalType) {
    const need = type === 'WASTE' ? 'production.record' : 'journal.manage';
    if (!permissionSatisfied(u.permissions, need))
      throw new ForbiddenException(
        type === 'WASTE'
          ? 'Recording waste needs the production permission.'
          : 'Transfers and stock corrections need the Stock Journal manager permission.',
      );
  }

  private caller(u: SessionUser) {
    return {
      canApproveWaste: permissionSatisfied(u.permissions, 'production.void'),
    };
  }

  private async entryType(branchId: string, id: string) {
    const e = await this.prisma.stockJournalEntry.findFirst({
      where: { id, branchId },
      select: { type: true },
    });
    if (!e) throw new BadRequestException('Stock journal entry not found');
    return e.type;
  }

  private entryFilters(u: SessionUser, q: Record<string, string>) {
    const kinds: JournalKind[] = ['PRODUCTION', 'WASTE'];
    if (permissionSatisfied(u.permissions, 'journal.manage'))
      kinds.push('TRANSFER', 'CORRECTION');
    return {
      q: q.q?.slice(0, 80) || undefined,
      type: (['PRODUCTION', 'TRANSFER', 'WASTE', 'CORRECTION'] as const).find(
        (t) => t === q.type,
      ),
      status: (['DRAFT', 'POSTED', 'VOIDED'] as const).find(
        (t) => t === q.status,
      ),
      from: date(q.from),
      to: date(q.to),
      locationId: q.locationId || undefined,
      sort: q.sort === 'ref' ? ('ref' as const) : ('date' as const),
      dir: q.dir === 'asc' ? ('asc' as const) : ('desc' as const),
      includeProduction: true,
      kinds,
    };
  }

  @Auth('production.record')
  @Get('journal/entries')
  async listEntries(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    const rows = await this.entries.list(branchId, this.entryFilters(u, q));
    // Values come from average costs: only for people who may see production costs.
    return permissionSatisfied(u.permissions, 'production.report')
      ? rows
      : rows.map((r) => ({ ...r, value: null }));
  }

  /** The list as a spreadsheet: one row per item line, with the same filters and the same visibility rules. */
  @Auth('production.record')
  @Get('journal/entries.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportEntries(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    const showValue = permissionSatisfied(u.permissions, 'production.report');
    const rows = await this.entries.list(
      branchId,
      this.entryFilters(u, q),
      5000,
    );
    const out: (string | number | null)[][] = [];
    for (const r of rows) {
      const lines = [
        ...r.out.map((l) => ['Out', l] as const),
        ...r.in.map((l) => ['In', l] as const),
      ];
      lines.forEach(([dir, l], i) =>
        out.push([
          r.entryNo,
          r.kind,
          r.status,
          r.date,
          dir,
          l.name,
          l.quantity,
          l.unit,
          l.place,
          r.reason,
          i === 0 && showValue ? r.value : null,
          r.createdBy,
          r.postedBy,
          r.postedAt,
        ]),
      );
    }
    return toCsv(
      [
        'Reference',
        'Type',
        'Status',
        'Date',
        'Direction',
        'Item',
        'Quantity',
        'Unit',
        'Place',
        'Reason',
        'Value (entry, average cost)',
        'Created by',
        'Posted by',
        'Posted at',
      ],
      out,
    );
  }

  private hideCost<
    T extends {
      value: string | null;
      lines: { value: string | null; unitCost: unknown }[];
    },
  >(u: SessionUser, e: T): T {
    if (permissionSatisfied(u.permissions, 'production.report')) return e;
    return {
      ...e,
      value: null,
      lines: e.lines.map((l) => ({ ...l, value: null, unitCost: null })),
    };
  }

  @Auth('production.record')
  @Post('journal/entries')
  async createEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body(new ZodValidationPipe(stockJournalEntrySchema))
    body: StockJournalEntryDto,
  ) {
    await this.access(u, branchId);
    this.assertKind(u, body.type);
    return this.hideCost(
      u,
      await this.entries.create(branchId, u.id, body, this.caller(u)),
    );
  }

  @Auth('production.record')
  @Get('journal/entries/:id')
  async getEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    this.assertKind(u, await this.entryType(branchId, id));
    return this.hideCost(u, await this.entries.get(branchId, id));
  }

  @Auth('production.record')
  @Patch('journal/entries/:id')
  async updateEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(stockJournalDraftSchema))
    body: StockJournalDraftDto,
  ) {
    await this.access(u, branchId);
    this.assertKind(u, await this.entryType(branchId, id));
    return this.hideCost(
      u,
      await this.entries.updateDraft(branchId, u.id, id, body),
    );
  }

  @Auth('production.record')
  @Delete('journal/entries/:id')
  async deleteEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    this.assertKind(u, await this.entryType(branchId, id));
    return this.entries.deleteDraft(branchId, u.id, id);
  }

  @Auth('production.record')
  @Post('journal/entries/:id/post')
  async postEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    this.assertKind(u, await this.entryType(branchId, id));
    return this.hideCost(
      u,
      await this.entries.post(branchId, u.id, id, this.caller(u)),
    );
  }

  @Auth('production.void')
  @Post('journal/entries/:id/void')
  async voidEntry(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(reason) body: { reason: string },
  ) {
    await this.access(u, branchId);
    this.assertKind(u, await this.entryType(branchId, id));
    return this.hideCost(
      u,
      await this.entries.void(branchId, u.id, id, body.reason),
    );
  }

  // ---- stock journal (the ledger) ------------------------------------------------------------

  @Auth('inventory.manage')
  @Get('journal')
  async list(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.journal.list(branchId, {
      from: date(q.from),
      to: date(q.to),
      ingredientId: q.ingredientId || undefined,
      type: q.type || undefined,
      productionEntryId: q.productionEntryId || undefined,
      wasteEntryId: q.wasteEntryId || undefined,
      locationId: q.locationId || undefined,
      cursor: q.cursor || undefined,
      take: q.take ? Number(q.take) : undefined,
    });
  }

  @Auth('inventory.manage')
  @Get('journal/balances')
  async balances(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.journal.balances(branchId);
  }

  @Auth('inventory.manage')
  @Get('journal/summary')
  async summary(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.journal.summary(branchId, {
      from: date(q.from),
      to: date(q.to),
      ingredientId: q.ingredientId || undefined,
    });
  }

  @Auth('inventory.manage')
  @Get('journal/summary.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async summaryCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.journal.summaryCsv(branchId, {
      from: date(q.from),
      to: date(q.to),
      ingredientId: q.ingredientId || undefined,
    });
  }

  @Auth('inventory.manage')
  @Get('journal/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportJournal(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.journal.exportCsv(branchId, {
      from: date(q.from),
      to: date(q.to),
      ingredientId: q.ingredientId || undefined,
      type: q.type || undefined,
    });
  }

  // ---- places stock is kept in -------------------------------------------------------------

  @Auth('production.record') // place names only: cooks pick a place on vouchers and waste
  @Get('locations')
  async listLocations(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.locations.list(branchId);
  }

  @Auth('inventory.manage')
  @Get('locations/matrix')
  async matrix(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.locations.matrix(branchId);
  }

  @Auth('inventory.manage')
  @Post('locations')
  @UsePipes(new ZodValidationPipe(stockLocationSchema))
  async createLocation(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.locations.create(branchId, body as StockLocationDto);
  }

  @Auth('inventory.manage')
  @Patch('locations/:id')
  async updateLocation(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(stockLocationSchema.partial()))
    body: Partial<StockLocationDto>,
  ) {
    await this.access(u, branchId);
    return this.locations.update(branchId, id, body);
  }

  @Auth('inventory.manage')
  @Get('locations/transfers')
  async locationTransfers(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.locations.transfers(branchId);
  }

  @Auth('inventory.manage')
  @Post('locations/transfers')
  @UsePipes(new ZodValidationPipe(locationTransferSchema))
  async locationTransfer(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.locations.transfer(branchId, u.id, body as LocationTransferDto);
  }

  @Auth('inventory.manage')
  @Post('journal/stock-takes')
  @UsePipes(new ZodValidationPipe(stockTakeSchema))
  async stockTake(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.journal.stockTake(branchId, u.id, body as StockTakeDto);
  }

  @Auth('inventory.manage')
  @Get('journal/stock-takes')
  async stockTakes(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.journal.listStockTakes(branchId);
  }

  @Auth('inventory.manage')
  @Get('journal/expiring')
  async expiring(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query('days') days?: string,
  ) {
    await this.access(u, branchId);
    return this.journal.expiring(
      branchId,
      Math.min(60, Math.max(0, Number(days) || 7)),
    );
  }

  @Auth('inventory.manage')
  @Get('journal/reorder')
  async reorder(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.journal.reorderList(branchId);
  }

  @Auth('inventory.manage')
  @Get('journal/reorder.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async reorderCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.journal.reorderCsv(branchId);
  }

  @Auth('inventory.manage')
  @Post('journal/receipts')
  @UsePipes(new ZodValidationPipe(stockReceiptSchema))
  async receive(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.journal.receive(branchId, u.id, body as StockReceiptDto);
  }

  @Auth('inventory.manage')
  @Post('journal/adjustments')
  @UsePipes(new ZodValidationPipe(journalAdjustmentSchema))
  async adjust(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.journal.adjust(branchId, u.id, body as JournalAdjustmentDto);
  }

  // ---- items a cook can pick (no inventory.manage needed) ------------------------------------

  @Auth('production.record')
  @Get('production/items')
  async items(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    const rows = await this.prisma.ingredient.findMany({
      where: { branchId, isActive: true },
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        unit: true,
        kind: true,
        category: true,
        currentStock: true,
        conversions: true,
        costPerUnit: true,
      },
    });
    // The average cost is shown (for the journal's value preview) only to people who may see production costs.
    const showCost = permissionSatisfied(u.permissions, 'production.report');
    // Which stock items already have a POS menu entry that sells them (so the voucher offers "Put on POS menu" only for the rest).
    const sold = await this.prisma.menuItem.findMany({
      where: {
        branchId,
        inventoryTracking: 'DIRECT',
        stockIngredientId: { not: null },
      },
      select: { stockIngredientId: true },
    });
    const onMenu = new Set(sold.map((m) => m.stockIngredientId));
    return rows.map(({ costPerUnit, ...r }) => ({
      ...r,
      onMenu: onMenu.has(r.id),
      units: allowedUnits(r.unit, r.conversions),
      ...(showCost ? { costPerUnit: costPerUnit.toString() } : {}),
    }));
  }

  // Menu items (Fried Rice, Momo...) a cook can produce in a Stock Journal voucher but that have no stock item yet.
  @Auth('production.record')
  @Get('production/menu-items')
  async producibleMenuItems(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    const rows = await this.prisma.menuItem.findMany({
      where: {
        branchId,
        isActive: true,
        isCombo: false,
        NOT: { inventoryTracking: 'DIRECT', stockIngredientId: { not: null } },
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        inventoryTracking: true,
        category: { select: { name: true } },
      },
    });
    return rows.map((m) => ({
      id: m.id,
      name: m.name,
      category: m.category.name,
      inventoryTracking: m.inventoryTracking,
    }));
  }

  // Makes a menu item producible: creates (or reuses) a finished-product stock item with the menu item's name and
  // links the menu item to it (DIRECT, one per sale), in one transaction. The menu price and tax are not touched.
  @Auth('journal.manage')
  @Post('production/menu-items/:id/stock-item')
  @UsePipes(new ZodValidationPipe(z.object({ unit: ingredientUnitSchema })))
  async makeMenuItemProducible(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body() body: { unit: IngredientUnit },
  ) {
    await this.access(u, branchId);
    return this.prisma.$transaction(async (tx) => {
      const item = await tx.menuItem.findFirst({
        where: { id, branchId },
        select: {
          id: true,
          name: true,
          isCombo: true,
          inventoryTracking: true,
          stockIngredientId: true,
        },
      });
      if (!item) throw new BadRequestException('Menu item not found');
      if (item.isCombo)
        throw new BadRequestException('A combo cannot be produced as one item');
      if (item.inventoryTracking === 'DIRECT' && item.stockIngredientId)
        return { id: item.stockIngredientId };
      const same = await tx.ingredient.findFirst({
        where: { branchId, name: { equals: item.name, mode: 'insensitive' } },
        select: { id: true, kind: true },
      });
      if (same && same.kind !== 'PREPARED') {
        throw new ConflictException(
          `A raw material called ${item.name} already exists. Rename one of them first.`,
        );
      }
      const ing =
        same ??
        (await tx.ingredient.create({
          data: {
            branchId,
            name: item.name,
            unit: body.unit,
            kind: 'PREPARED',
            reorderLevel: 0,
          },
          select: { id: true },
        }));
      await tx.menuItem.update({
        where: { id: item.id },
        data: {
          inventoryTracking: 'DIRECT',
          stockIngredientId: ing.id,
          stockQuantityPerSale: 1,
        },
      });
      return { id: ing.id };
    });
  }

  // ---- production -----------------------------------------------------------------------------

  @Auth('production.record')
  @Get('production')
  async listProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.production.list(branchId, prodFilters(q));
  }

  @Auth('production.record')
  @Get('production/report')
  async report(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.production.report(branchId, prodFilters(q));
  }

  @Auth('production.record')
  @Get('production/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async exportProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.production.exportCsv(branchId, prodFilters(q));
  }

  @Auth('production.record')
  @Get('production/suggest/:productId')
  async suggest(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('productId') productId: string,
  ) {
    await this.access(u, branchId);
    return this.production.suggestInputs(branchId, productId);
  }

  @Auth('production.record')
  @Post('production/preview')
  @UsePipes(new ZodValidationPipe(previewSchema))
  async preview(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.production.preview(
      branchId,
      body as z.infer<typeof previewSchema>,
    );
  }

  @Auth('production.record')
  @Post('production')
  @UsePipes(new ZodValidationPipe(productionEntrySchema))
  async createProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    const dto = body as ProductionEntryDto;
    // Drafting needs production.record; posting needs production.post; changing a menu price needs menu.price.
    if (dto.post && !permissionSatisfied(u.permissions, 'production.post'))
      throw new ForbiddenException(
        'You can save a draft, but posting needs the post permission.',
      );
    return this.production.create(branchId, u.id, dto, this.opts(u));
  }

  @Auth('production.record')
  @Get('production/:id')
  async getProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.production.get(branchId, id);
  }

  @Auth('production.record')
  @Patch('production/:id')
  @UsePipes(new ZodValidationPipe(productionEntrySchema.omit({ post: true })))
  async updateProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.production.updateDraft(
      branchId,
      u.id,
      id,
      body as never,
      this.opts(u),
    );
  }

  @Auth('production.record')
  @Delete('production/:id')
  async deleteProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.production.deleteDraft(branchId, id);
  }

  @Auth('production.post')
  @Post('production/:id/post')
  async postProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.production.post(branchId, u.id, id, undefined, this.opts(u));
  }

  @Auth('production.quality')
  @Patch('production/:id/quality')
  @UsePipes(new ZodValidationPipe(productionQualitySchema))
  async recordQuality(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.production.recordQuality(branchId, u.id, id, body as never);
  }

  @Auth('production.void')
  @Post('production/:id/void')
  async voidProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(reason) body: { reason: string },
  ) {
    await this.access(u, branchId);
    return this.production.void(branchId, u.id, id, body.reason);
  }

  @Auth('production.void')
  @Post('production/:id/correct')
  async correctProduction(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(correctProductionSchema))
    body: CorrectProductionDto,
  ) {
    await this.access(u, branchId);
    return this.production.correct(branchId, u.id, id, body, this.opts(u));
  }

  // ---- manufacturing journal v2: voucher preview, recipes, daily report, analysis, POS costs -----------

  @Auth('production.record')
  @Post('production/voucher-preview')
  async voucherPreview(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body(new ZodValidationPipe(voucherPreviewSchema))
    body: z.infer<typeof voucherPreviewSchema>,
  ) {
    await this.access(u, branchId);
    return this.production.voucherPreview(branchId, body);
  }

  @Auth('production.record')
  @Get('recipes')
  async listRecipes(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query('productId') productId?: string,
    @Query('all') all?: string,
  ) {
    await this.access(u, branchId);
    return this.recipes.list(branchId, productId || undefined, all === '1');
  }

  @Auth('production.record')
  @Get('recipes/fill')
  async fillRecipe(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query('kind') kind: string,
    @Query('id') id: string,
    @Query('quantity') quantity: string,
  ) {
    await this.access(u, branchId);
    return this.recipes.fill(
      branchId,
      kind === 'MENU' ? 'MENU' : 'RECIPE',
      id,
      quantity,
    );
  }

  @Auth('inventory.manage')
  @Post('recipes')
  async createRecipe(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body(new ZodValidationPipe(productRecipeSchema)) body: ProductRecipeDto,
  ) {
    await this.access(u, branchId);
    return this.recipes.create(branchId, u.id, body);
  }

  @Auth('inventory.manage')
  @Patch('recipes/:id')
  async updateRecipe(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(productRecipeSchema)) body: ProductRecipeDto,
  ) {
    await this.access(u, branchId);
    return this.recipes.update(branchId, u.id, id, body);
  }

  @Auth('inventory.manage')
  @Post('recipes/:id/active')
  async setRecipeActive(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(z.object({ isActive: z.boolean() })))
    body: { isActive: boolean },
  ) {
    await this.access(u, branchId);
    return this.recipes.setActive(branchId, u.id, id, body.isActive);
  }

  @Auth('production.report')
  @Get('manufacturing/daily')
  async dailyReport(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.prodReports.daily(branchId, reportFilters(q));
  }

  @Auth('production.report')
  @Get('manufacturing/daily.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async dailyReportCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.prodReports.dailyCsv(branchId, reportFilters(q));
  }

  @Auth('production.report')
  @Get('manufacturing/analysis')
  async analysisReport(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.prodReports.analysis(branchId, reportFilters(q));
  }

  @Auth('production.report')
  @Get('manufacturing/analysis.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async analysisReportCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.prodReports.analysisCsv(branchId, reportFilters(q));
  }

  /** POS: selling price beside the latest posted production cost. Needs the report permission, like every cost figure. */
  @Auth('production.report')
  @Get('manufacturing/menu-costs')
  async menuCosts(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return this.prodReports.menuCosts(branchId);
  }

  // ---- manufacturing (costed production) --------------------------------------------------------

  @Auth('production.record')
  @Get('manufacturing/settings')
  async mfgSettings(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access(u, branchId);
    return {
      ...(await this.mfg.settings(u.restaurantId, branchId)),
      canPost: permissionSatisfied(u.permissions, 'production.post'),
      canPrice: permissionSatisfied(u.permissions, 'menu.price'),
      canReport: permissionSatisfied(u.permissions, 'production.report'),
      canQuality: permissionSatisfied(u.permissions, 'production.quality'),
    };
  }

  @Auth('settings.manage')
  @Patch('manufacturing/settings')
  async setMfg(
    @CurrentUser() u: SessionUser,
    @Body(
      new ZodValidationPipe(
        z.object({
          enabled: z.boolean().optional(),
          requireTableSession: z.boolean().optional(),
        }),
      ),
    )
    body: { enabled?: boolean; requireTableSession?: boolean },
  ) {
    return this.mfg.setEnabled(u.restaurantId, body);
  }

  @Auth('production.record')
  @Post('manufacturing/preview')
  @UsePipes(
    new ZodValidationPipe(
      previewSchema.extend({ costing: productionEntrySchema.shape.costing }),
    ),
  )
  async mfgPreview(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    return this.mfg.preview(branchId, body as never);
  }

  @Auth('production.record')
  @Get('manufacturing/prefill/:ingredientId')
  async mfgPrefill(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('ingredientId') ingredientId: string,
    @Query('quantity') quantity?: string,
  ) {
    await this.access(u, branchId);
    return this.mfg.prefill(branchId, ingredientId, quantity ?? '1');
  }

  @Auth('production.report')
  @Get('manufacturing/report')
  async mfgReport(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.mfg.report(branchId, {
      from: date(q.from),
      to: date(q.to),
      itemId: q.itemId || undefined,
      status: q.status || undefined,
    });
  }

  @Auth('production.report')
  @Get('manufacturing/report.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async mfgCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.mfg.csv(branchId, q.section ?? 'batches', {
      from: date(q.from),
      to: date(q.to),
      itemId: q.itemId || undefined,
    });
  }

  // ---- waste ------------------------------------------------------------------------------------

  @Auth('production.record')
  @Get('waste/entries')
  async listWaste(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.waste.list(branchId, wasteFilters(q));
  }

  @Auth('production.record')
  @Get('waste/report')
  async wasteReport(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.waste.report(branchId, wasteFilters(q));
  }

  @Auth('production.record')
  @Get('waste/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async wasteCsv(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query() q: Record<string, string>,
  ) {
    await this.access(u, branchId);
    return this.waste.exportCsv(branchId, wasteFilters(q));
  }

  @Auth('production.record')
  @Post('waste/photo')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  wastePhoto(@UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded');
    assertValidImageSignature(file.path);
    return { url: `/api/uploads/${file.filename}` };
  }

  @Auth('production.record')
  @Post('waste/entries')
  @UsePipes(new ZodValidationPipe(wasteEntrySchema))
  async createWaste(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: unknown,
  ) {
    await this.access(u, branchId);
    const canApprove = permissionSatisfied(u.permissions, 'production.void');
    return this.waste.create(branchId, u.id, body as WasteEntryDto, canApprove);
  }

  @Auth('production.void')
  @Post('waste/entries/:id/approve')
  async approveWaste(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decisionSchema)) body: { note?: string },
  ) {
    await this.access(u, branchId);
    return this.waste.approve(branchId, u.id, id, body.note);
  }

  @Auth('production.void')
  @Post('waste/entries/:id/reject')
  async rejectWaste(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(decisionSchema)) body: { note?: string },
  ) {
    await this.access(u, branchId);
    return this.waste.reject(branchId, u.id, id, body.note);
  }

  @Auth('production.void')
  @Post('waste/entries/:id/reverse')
  async reverseWaste(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body(reason) body: { reason: string },
  ) {
    await this.access(u, branchId);
    return this.waste.reverse(branchId, u.id, id, body.reason);
  }
}
