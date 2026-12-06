import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  JournalAdjustmentDto,
  StockReceiptDto,
  StockTakeDto,
} from '@tellerklar-restaurant/types';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { toCsv } from '../reports/csv';
import { StockService } from './stock.service';
import { toBaseQuantity } from './units';

/** Days of recent usage the reorder list looks at, and how few days of cover count as "running out". */
const REORDER_USAGE_DAYS = 30;
const REORDER_LEAD_DAYS = 3;
const Dec = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

export interface JournalFilters {
  from?: Date;
  to?: Date;
  ingredientId?: string;
  type?: string;
  productionEntryId?: string;
  wasteEntryId?: string;
  locationId?: string;
  cursor?: string;
  take?: number;
}

// The stock journal is the StockMovement ledger itself, read in one place: every receipt, production
// use, production output, waste, sale, adjustment and reversal, newest first, with who made it and
// which record it belongs to. Rows are only ever appended.
@Injectable()
export class StockJournalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stock: StockService,
    private readonly audit: AuditService,
  ) {}

  /** Receive raw material: one batch, one RECEIPT movement, balance updated in the same transaction. */
  async receive(branchId: string, userId: string, dto: StockReceiptDto) {
    if (dto.idempotencyKey) {
      const dup = await this.prisma.stockBatch.findFirst({
        where: { branchId, batchNumber: `K:${dto.idempotencyKey}` },
        include: { stockMovements: true },
      });
      if (dup) return dup;
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${dto.ingredientId} FOR UPDATE`;
        const ing = await tx.ingredient.findFirst({
          where: { id: dto.ingredientId, branchId },
        });
        if (!ing) throw new NotFoundException('Stock item not found');
        const qty = toBaseQuantity(
          dto.quantity,
          dto.unit,
          ing.unit,
          ing.conversions,
          ing.name,
        );
        const supplier = dto.supplierId
          ? await tx.supplier.findFirst({
              where: { id: dto.supplierId, branchId },
              select: { name: true },
            })
          : null;
        if (dto.supplierId && !supplier)
          throw new BadRequestException('Supplier not found');
        const rate =
          dto.unitCost !== undefined && dto.unitCost !== ''
            ? Dec(dto.unitCost)
            : null;
        if (rate && (!rate.isFinite() || rate.isNegative()))
          throw new BadRequestException('The cost must be zero or more');
        const batch = await tx.stockBatch.create({
          data: {
            branchId,
            ingredientId: ing.id,
            batchNumber: dto.idempotencyKey
              ? `K:${dto.idempotencyKey}`
              : dto.reference || 'RCV',
            idempotencyKey: dto.idempotencyKey || null,
            quantityReceived: qty,
            quantityRemaining: qty,
            unitCost: rate ?? 0,
            expiryDate: dto.expiryDate,
            receivedAt: dto.receivedAt ?? new Date(),
          },
        });
        const note = [
          supplier?.name && `From ${supplier.name}`,
          dto.reference && `Ref ${dto.reference}`,
          dto.location && `At ${dto.location}`,
          dto.note,
        ]
          .filter(Boolean)
          .join(' · ');
        await tx.stockMovement.create({
          data: {
            branchId,
            ingredientId: ing.id,
            batchId: batch.id,
            type: 'RECEIPT',
            quantity: qty,
            note: note || 'Stock received',
            createdById: userId,
            deviceId: dto.deviceId,
          },
        });
        const oldStock = Dec(ing.currentStock);
        const avg = rate
          ? oldStock.lte(0)
            ? rate
            : oldStock
                .mul(ing.costPerUnit)
                .plus(qty.mul(rate))
                .div(oldStock.plus(qty))
                .toDecimalPlaces(4, Prisma.Decimal.ROUND_HALF_UP)
          : null;
        await tx.ingredient.update({
          where: { id: ing.id },
          data: {
            currentStock: oldStock.plus(qty),
            ...(avg ? { costPerUnit: avg } : {}),
          },
        });
        await this.audit.record(
          {
            userId,
            action: 'stock.receive',
            entity: 'Ingredient',
            entityId: ing.id,
            metadata: { qty: qty.toString(), reference: dto.reference },
          },
          tx,
        );
        return tx.stockBatch.findUniqueOrThrow({
          where: { id: batch.id },
          include: { stockMovements: true },
        });
      });
    } catch (e) {
      // Concurrent copies of one request race on the unique key (P2002), or give up waiting for the row locks the
      // first copy holds (P2028 start timeout, P2034 conflict). In all three the first copy is the one that counts:
      // wait briefly for it to commit and return its result instead of surfacing a 500 for a duplicate.
      if (
        dto.idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        ['P2002', 'P2028', 'P2034'].includes(e.code)
      ) {
        for (let attempt = 0; attempt < 15; attempt++) {
          const winner = await this.prisma.stockTake.findUnique({
            where: {
              branchId_idempotencyKey: {
                branchId,
                idempotencyKey: dto.idempotencyKey,
              },
            },
          });
          if (winner) return winner;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      throw e;
    }
  }

  // ---- stock take (the shelf count) ------------------------------------------------------

  async stockTake(branchId: string, userId: string, dto: StockTakeDto) {
    if (dto.idempotencyKey) {
      const dup = await this.prisma.stockTake.findUnique({
        where: {
          branchId_idempotencyKey: {
            branchId,
            idempotencyKey: dto.idempotencyKey,
          },
        },
      });
      if (dup) return dup;
    }
    try {
      const { saved, out } = await this.prisma.$transaction(async (tx) => {
        const ids = [...new Set(dto.lines.map((l) => l.ingredientId))].sort();
        if (ids.length !== dto.lines.length)
          throw new BadRequestException('An item is on the sheet twice');
        for (const id of ids)
          await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${id} FOR UPDATE`;
        const items = await tx.ingredient.findMany({
          where: { id: { in: ids }, branchId },
        });
        if (items.length !== ids.length)
          throw new NotFoundException('A counted item was not found');
        const byId = new Map(items.map((i) => [i.id, i]));
        // When the sheet is for a place the restaurant has set up, the count is compared with what was
        // recorded IN that place, and the place's level is set to the count; the item's total moves by the difference.
        const place = dto.area
          ? await tx.stockLocation.findFirst({
              where: { branchId, name: dto.area, isActive: true },
            })
          : null;
        const placeLevels = place
          ? new Map(
              (
                await tx.stockLevel.findMany({
                  where: { locationId: place.id, ingredientId: { in: ids } },
                })
              ).map((l) => [l.ingredientId, l.quantity]),
            )
          : null;
        const take = await tx.stockTake.create({
          data: {
            branchId,
            takenAt: dto.takenAt ?? new Date(),
            area: dto.area,
            note: dto.note,
            idempotencyKey: dto.idempotencyKey,
            deviceId: dto.deviceId,
            createdById: userId,
            lines: [],
          },
        });
        const out: {
          ingredientId: string;
          name: string;
          unit: string;
          expected: string;
          counted: string;
          difference: string;
        }[] = [];
        for (const l of dto.lines) {
          const ing = byId.get(l.ingredientId)!;
          const counted = Dec(l.counted).isZero()
            ? Dec(0)
            : toBaseQuantity(
                l.counted,
                l.unit,
                ing.unit,
                ing.conversions,
                ing.name,
              );
          if (Dec(l.counted).isNegative())
            throw new BadRequestException(
              `${ing.name}: a count cannot be negative`,
            );
          const expected = placeLevels
            ? Dec(placeLevels.get(ing.id) ?? 0)
            : Dec(ing.currentStock);
          const diff = counted.minus(expected);
          out.push({
            ingredientId: ing.id,
            name: ing.name,
            unit: ing.unit,
            expected: expected.toString(),
            counted: counted.toString(),
            difference: diff.toString(),
          });
          if (diff.isZero()) continue;
          if (place)
            await tx.stockLevel.upsert({
              where: {
                ingredientId_locationId: {
                  ingredientId: ing.id,
                  locationId: place.id,
                },
              },
              create: {
                ingredientId: ing.id,
                locationId: place.id,
                quantity: counted,
              },
              update: { quantity: counted },
            });
          const note = `Stock take: counted ${counted.toString()}, system had ${expected.toString()}${dto.area ? ` (${dto.area})` : ''}`;
          if (diff.isNegative()) {
            await this.stock.consumeStock(tx, branchId, ing.id, diff.abs(), {
              type: 'ADJUSTMENT',
              note,
              userId,
              allowNegative: false,
              refs: { deviceId: dto.deviceId },
            });
          } else {
            const batch = await tx.stockBatch.create({
              data: {
                branchId,
                ingredientId: ing.id,
                batchNumber: 'COUNT',
                quantityReceived: diff,
                quantityRemaining: diff,
                unitCost: 0,
              },
            });
            await tx.stockMovement.create({
              data: {
                branchId,
                ingredientId: ing.id,
                batchId: batch.id,
                type: 'ADJUSTMENT',
                quantity: diff,
                note,
                createdById: userId,
                deviceId: dto.deviceId,
              },
            });
            await tx.ingredient.update({
              where: { id: ing.id },
              data: { currentStock: Dec(ing.currentStock).plus(diff) },
            });
          }
        }
        const saved = await tx.stockTake.update({
          where: { id: take.id },
          data: { lines: out },
        });
        return { saved, out };
      });
      // Audit AFTER the commit, through the normal client: recording it inside the transaction needs a second
      // pool connection while the transaction holds one, which deadlocks once concurrent requests fill the pool.
      await this.audit.record({
        userId,
        action: 'stock.take',
        entity: 'StockTake',
        entityId: saved.id,
        metadata: {
          items: out.length,
          changed: out.filter((o) => o.difference !== '0').length,
        },
      });
      return saved;
    } catch (e) {
      if (
        dto.idempotencyKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const winner = await this.prisma.stockTake.findUnique({
          where: {
            branchId_idempotencyKey: {
              branchId,
              idempotencyKey: dto.idempotencyKey,
            },
          },
        });
        if (winner) return winner;
      }
      throw e;
    }
  }

  listStockTakes(branchId: string) {
    return this.prisma.stockTake.findMany({
      where: { branchId },
      orderBy: { takenAt: 'desc' },
      take: 30,
    });
  }

  // ---- what a kitchen needs to look at every morning ----------------------------------------

  /** Stock that will go off soon (or already has), oldest first, so it is used first. */
  async expiring(branchId: string, days: number) {
    const until = new Date(Date.now() + days * 86_400_000);
    const rows = await this.prisma.stockBatch.findMany({
      where: {
        branchId,
        quantityRemaining: { gt: 0 },
        expiryDate: { not: null, lte: until },
      },
      include: {
        ingredient: {
          select: { id: true, name: true, unit: true, storageLocation: true },
        },
      },
      orderBy: { expiryDate: 'asc' },
      take: 200,
    });
    const now = Date.now();
    return rows.map((b) => ({
      batchId: b.id,
      ingredientId: b.ingredientId,
      name: b.ingredient.name,
      unit: b.ingredient.unit,
      storageLocation: b.ingredient.storageLocation,
      quantity: b.quantityRemaining.toString(),
      expiryDate: b.expiryDate,
      expired: b.expiryDate!.getTime() < now,
      daysLeft: Math.ceil((b.expiryDate!.getTime() - now) / 86_400_000),
    }));
  }

  /** Items at or under their minimum, with how much to buy to get back to the par level. */
  /**
   * What to buy. An item is listed when it is at or below its minimum, or when recent usage says it runs out within
   * REORDER_LEAD_DAYS. Stock already on order (sent or part-received purchase orders) is counted, so the list does
   * not tell you to buy what is on its way. Usage is the net of the last 30 days of use, production use and waste,
   * less sales returned to stock. The supplier and price shown are from the most recent receipt of the item.
   */
  async reorderList(branchId: string) {
    const since = new Date(Date.now() - REORDER_USAGE_DAYS * 86_400_000);
    const [items, usage, onOrderRows, lastReceipts] = await Promise.all([
      this.prisma.ingredient.findMany({
        where: { branchId, isActive: true, kind: 'PURCHASED' },
        select: {
          id: true,
          name: true,
          unit: true,
          category: true,
          currentStock: true,
          reorderLevel: true,
          parLevel: true,
          storageLocation: true,
        },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.stockMovement.groupBy({
        by: ['ingredientId'],
        where: {
          branchId,
          createdAt: { gte: since },
          type: { in: ['CONSUMPTION', 'REVERSAL', 'PRODUCTION_USE', 'WASTE'] },
        },
        _sum: { quantity: true },
      }),
      this.prisma.purchaseOrderItem.findMany({
        where: {
          purchaseOrder: {
            branchId,
            status: { in: ['SENT', 'PARTIALLY_RECEIVED'] },
          },
        },
        select: {
          ingredientId: true,
          quantityOrdered: true,
          quantityReceived: true,
        },
      }),
      this.prisma.goodsReceiptItem.findMany({
        where: { goodsReceipt: { branchId } },
        orderBy: { goodsReceipt: { receivedAt: 'desc' } },
        distinct: ['ingredientId'],
        select: {
          ingredientId: true,
          unitCost: true,
          goodsReceipt: {
            select: { supplier: { select: { id: true, name: true } } },
          },
        },
      }),
    ]);
    const used = new Map(
      usage.map((u) => [
        u.ingredientId,
        // movements are signed (use is negative), so net use is the negated sum
        Dec(u._sum.quantity ?? 0).negated(),
      ]),
    );
    const onOrder = new Map<string, Prisma.Decimal>();
    for (const r of onOrderRows) {
      const open = Dec(r.quantityOrdered).minus(r.quantityReceived);
      if (open.gt(0))
        onOrder.set(
          r.ingredientId,
          (onOrder.get(r.ingredientId) ?? Dec(0)).plus(open),
        );
    }
    const last = new Map(lastReceipts.map((r) => [r.ingredientId, r]));

    return items.flatMap((i) => {
      const stock = Dec(i.currentStock);
      const daily = (used.get(i.id) ?? Dec(0)).div(REORDER_USAGE_DAYS);
      const perDay = daily.gt(0) ? daily : Dec(0);
      const daysLeft = perDay.gt(0) ? stock.div(perDay) : null;
      const belowMinimum =
        Dec(i.reorderLevel).gt(0) && stock.lte(i.reorderLevel);
      const runningOut = daysLeft !== null && daysLeft.lte(REORDER_LEAD_DAYS);
      if (!belowMinimum && !runningOut) return [];
      // Bring-up-to level: the set par, else twice the minimum, else a week of usage.
      const par = i.parLevel
        ? Dec(i.parLevel)
        : Dec(i.reorderLevel).gt(0)
          ? Dec(i.reorderLevel).mul(2)
          : perDay.mul(7);
      const incoming = onOrder.get(i.id) ?? Dec(0);
      const gross = par.minus(stock);
      const toBuy = Prisma.Decimal.max(gross.minus(incoming), Dec(0));
      const lr = last.get(i.id);
      return [
        {
          id: i.id,
          name: i.name,
          unit: i.unit,
          category: i.category,
          storageLocation: i.storageLocation,
          inStock: i.currentStock.toString(),
          minimum: i.reorderLevel.toString(),
          par: par.toDecimalPlaces(3).toString(),
          onOrder: incoming.toString(),
          avgDailyUse: perDay.toDecimalPlaces(3).toString(),
          daysLeft: daysLeft ? daysLeft.toDecimalPlaces(1).toNumber() : null,
          toBuy: toBuy.toDecimalPlaces(3).toString(),
          supplier: lr?.goodsReceipt.supplier ?? null,
          lastUnitCost: lr ? lr.unitCost.toString() : null,
          estCost: lr ? toBuy.mul(lr.unitCost).toFixed(2) : null,
        },
      ];
    });
  }

  async reorderCsv(branchId: string) {
    const rows = await this.reorderList(branchId);
    return toCsv(
      [
        'Item',
        'Category',
        'Storage',
        'In stock',
        'Minimum',
        'Bring up to',
        'On order',
        'Days left',
        'To buy',
        'Unit',
        'Supplier',
        'Last price',
        'Est. cost',
      ],
      rows.map((r) => [
        r.name,
        r.category,
        r.storageLocation,
        r.inStock,
        r.minimum,
        r.par,
        r.onOrder,
        r.daysLeft,
        r.toBuy,
        r.unit,
        r.supplier?.name,
        r.lastUnitCost,
        r.estCost,
      ]),
    );
  }

  /** Signed correction, reason mandatory, never below zero. */
  async adjust(branchId: string, userId: string, dto: JournalAdjustmentDto) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${dto.ingredientId} FOR UPDATE`;
      const ing = await tx.ingredient.findFirst({
        where: { id: dto.ingredientId, branchId },
      });
      if (!ing) throw new NotFoundException('Stock item not found');
      const qty = toBaseQuantity(
        dto.quantity,
        dto.unit,
        ing.unit,
        ing.conversions,
        ing.name,
      );
      if (dto.direction === 'REMOVE') {
        await this.stock.consumeStock(tx, branchId, ing.id, qty, {
          type: 'ADJUSTMENT',
          note: dto.reason,
          userId,
          allowNegative: false,
          refs: { deviceId: dto.deviceId },
        });
      } else {
        const batch = await tx.stockBatch.create({
          data: {
            branchId,
            ingredientId: ing.id,
            batchNumber: 'ADJ',
            quantityReceived: qty,
            quantityRemaining: qty,
            unitCost: 0,
          },
        });
        await tx.stockMovement.create({
          data: {
            branchId,
            ingredientId: ing.id,
            batchId: batch.id,
            type: 'ADJUSTMENT',
            quantity: qty,
            note: dto.reason,
            createdById: userId,
            deviceId: dto.deviceId,
          },
        });
        await tx.ingredient.update({
          where: { id: ing.id },
          data: { currentStock: Dec(ing.currentStock).plus(qty) },
        });
      }
      await this.audit.record(
        {
          userId,
          action: 'stock.adjust',
          entity: 'Ingredient',
          entityId: ing.id,
          metadata: {
            direction: dto.direction,
            qty: qty.toString(),
            reason: dto.reason,
          },
        },
        tx,
      );
      return tx.ingredient.findUniqueOrThrow({
        where: { id: ing.id },
        select: { id: true, name: true, unit: true, currentStock: true },
      });
    });
  }

  private where(
    branchId: string,
    f: JournalFilters,
  ): Prisma.StockMovementWhereInput {
    return {
      branchId,
      ...(f.ingredientId ? { ingredientId: f.ingredientId } : {}),
      ...(f.type ? { type: f.type as never } : {}),
      ...(f.productionEntryId
        ? { productionEntryId: f.productionEntryId }
        : {}),
      ...(f.wasteEntryId ? { wasteEntryId: f.wasteEntryId } : {}),
      ...(f.locationId ? { locationId: f.locationId } : {}),
      ...(f.from || f.to
        ? {
            createdAt: {
              ...(f.from ? { gte: f.from } : {}),
              ...(f.to ? { lte: f.to } : {}),
            },
          }
        : {}),
    };
  }

  async list(branchId: string, f: JournalFilters) {
    const take = Math.min(f.take ?? 100, 500);
    const rows = await this.prisma.stockMovement.findMany({
      where: this.where(branchId, f),
      include: {
        ingredient: { select: { id: true, name: true, unit: true } },
        createdBy: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(f.cursor ? { cursor: { id: f.cursor }, skip: 1 } : {}),
    });
    const more = rows.length > take;
    const page = more ? rows.slice(0, take) : rows;
    return { items: page, nextCursor: more ? page[page.length - 1].id : null };
  }

  /** Stock on hand for every active item: the number the journal's movements add up to. */
  async balances(branchId: string) {
    const items = await this.prisma.ingredient.findMany({
      where: { branchId, isActive: true },
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        unit: true,
        kind: true,
        category: true,
        storageLocation: true,
        currentStock: true,
        reorderLevel: true,
        conversions: true,
      },
    });
    return items;
  }

  /**
   * Stock summary per item for a date range: opening, then each kind of movement, then closing.
   * Everything is summed from the StockMovement ledger, so it reconciles with the journal by
   * construction: closing = opening + every movement in the range. Moving stock between areas
   * does not change an item's total, so it is not a column.
   */
  async summary(
    branchId: string,
    f: { from?: Date; to?: Date; ingredientId?: string },
  ) {
    const itemWhere: Prisma.IngredientWhereInput = {
      branchId,
      ...(f.ingredientId ? { id: f.ingredientId } : {}),
    };
    const items = await this.prisma.ingredient.findMany({
      where: itemWhere,
      orderBy: [{ kind: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        unit: true,
        kind: true,
        category: true,
        storageLocation: true,
        currentStock: true,
        isActive: true,
      },
    });
    const ids = items.map((i) => i.id);
    const base = { branchId, ingredientId: { in: ids } };
    const [before, within] = await Promise.all([
      f.from
        ? this.prisma.stockMovement.groupBy({
            by: ['ingredientId'],
            where: { ...base, createdAt: { lt: f.from } },
            _sum: { quantity: true },
          })
        : Promise.resolve(
            [] as {
              ingredientId: string;
              _sum: { quantity: Prisma.Decimal | null };
            }[],
          ),
      this.prisma.stockMovement.groupBy({
        by: ['ingredientId', 'type'],
        where: {
          ...base,
          ...(f.from || f.to
            ? {
                createdAt: {
                  ...(f.from ? { gte: f.from } : {}),
                  ...(f.to ? { lte: f.to } : {}),
                },
              }
            : {}),
        },
        _sum: { quantity: true },
      }),
    ]);
    const open = new Map(
      before.map((b) => [b.ingredientId, b._sum.quantity ?? Dec(0)]),
    );
    const by = new Map<string, Record<string, Prisma.Decimal>>();
    for (const w of within) {
      const m = by.get(w.ingredientId) ?? {};
      m[w.type] = w._sum.quantity ?? Dec(0);
      by.set(w.ingredientId, m);
    }
    const z = Dec(0);
    const rows = items
      .map((i) => {
        const m = by.get(i.id) ?? {};
        const opening = open.get(i.id) ?? z;
        const receipts = m.RECEIPT ?? z;
        const used = m.PRODUCTION_USE ?? z;
        const made = m.PRODUCTION ?? z;
        const sold = m.CONSUMPTION ?? z;
        const waste = m.WASTE ?? z;
        const adjustments = (m.ADJUSTMENT ?? z)
          .add(m.REVERSAL ?? z)
          .add(m.OPENING ?? z);
        const closing = opening
          .add(receipts)
          .add(used)
          .add(made)
          .add(sold)
          .add(waste)
          .add(adjustments);
        return {
          i,
          opening,
          receipts,
          used,
          made,
          sold,
          waste,
          adjustments,
          closing,
        };
      })
      .filter(
        (r) =>
          r.i.isActive ||
          !r.opening.isZero() ||
          !r.closing.isZero() ||
          !r.receipts.isZero() ||
          !r.used.isZero() ||
          !r.made.isZero(),
      );
    return {
      note: "Opening is the sum of every stock movement before the start date; closing is opening plus every movement in the range. Quantities in each item's own stock unit. Consumption and waste are negative; moving stock between areas does not change an item's total.",
      rows: rows.map((r) => ({
        ingredientId: r.i.id,
        name: r.i.name,
        unit: r.i.unit,
        kind: r.i.kind,
        category: r.i.category,
        location: r.i.storageLocation,
        opening: r.opening.toString(),
        receipts: r.receipts.toString(),
        manufacturingUsed: r.used.toString(),
        manufacturingProduced: r.made.toString(),
        sales: r.sold.toString(),
        waste: r.waste.toString(),
        adjustments: r.adjustments.toString(),
        closing: r.closing.toString(),
        // Only meaningful when the range runs to now: a closing that differs from the item's live stock means the ledger and the balance disagree.
        liveStock: f.to ? null : r.i.currentStock.toString(),
      })),
    };
  }

  async summaryCsv(
    branchId: string,
    f: { from?: Date; to?: Date; ingredientId?: string },
  ) {
    const { rows } = await this.summary(branchId, f);
    return toCsv(
      [
        'Item',
        'Unit',
        'Type',
        'Location',
        'Opening',
        'Purchases/receipts',
        'Manufacturing consumption',
        'Manufacturing production',
        'Sales',
        'Waste',
        'Adjustments',
        'Closing',
      ],
      rows.map((r) => [
        r.name,
        r.unit,
        r.kind === 'PREPARED' ? 'Finished' : 'Raw material',
        r.location,
        r.opening,
        r.receipts,
        r.manufacturingUsed,
        r.manufacturingProduced,
        r.sales,
        r.waste,
        r.adjustments,
        r.closing,
      ]),
    );
  }

  async exportCsv(branchId: string, f: JournalFilters) {
    const { items } = await this.list(branchId, {
      ...f,
      take: 500,
      cursor: undefined,
    });
    const places = new Map(
      (await this.prisma.stockLocation.findMany({ where: { branchId } })).map(
        (p) => [p.id, p.name],
      ),
    );
    return toCsv(
      [
        'Movement',
        'When',
        'Item',
        'Type',
        'Signed quantity',
        'Unit',
        'By',
        'Production entry',
        'Waste entry',
        'Device',
        'Place',
        'Note',
      ],
      items.map((m) => [
        m.id,
        m.createdAt,
        m.ingredient.name,
        m.type,
        m.quantity.toString(),
        m.ingredient.unit,
        m.createdBy.name,
        m.productionEntryId,
        m.wasteEntryId,
        m.deviceId,
        m.locationId ? (places.get(m.locationId) ?? 'Place removed') : '',
        m.note,
      ]),
    );
  }
}
