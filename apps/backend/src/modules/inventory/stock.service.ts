import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, type StockMovementType } from '@prisma/client';
import type { StockAdjustmentDto } from '@tellerklar-restaurant/types';
import { PrismaService } from '../../prisma/prisma.service';
import { round3 } from '../../common/money';
import { NotificationsService } from '../../notifications/notifications.service';

type Tx = Prisma.TransactionClient;
const Dec = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

// Links a movement to the journal record that caused it.
export interface MovementRefs {
  productionEntryId?: string;
  wasteEntryId?: string;
  deviceId?: string;
  journalEntryId?: string;
}

export interface StockConsumptionPortion {
  batchId: string | null;
  quantity: number;
  unitCost: number;
}

@Injectable()
export class StockService {
  private readonly log = new Logger(StockService.name);
  /** Ingredient id -> when we last alerted, so a dip that wobbles around the level does not ring twice. */
  private readonly lowStockAlerted = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /**
   * Low-stock alert, sent when a use of stock takes an ingredient from above its reorder level to at or below it.
   * Only the crossing rings (not every later sale), at most once per ingredient per 6 hours. It runs after the
   * caller's transaction: it re-reads the committed stock, so a sale that rolled back never alerts.
   */
  private scheduleLowStockAlert(branchId: string, ingredientId: string) {
    if (!this.notifications) return;
    const last = this.lowStockAlerted.get(ingredientId) ?? 0;
    if (Date.now() - last < 6 * 3600_000) return;
    setTimeout(() => {
      void (async () => {
        const ing = await this.prisma.ingredient.findFirst({
          where: { id: ingredientId, branchId },
          select: {
            name: true,
            unit: true,
            currentStock: true,
            reorderLevel: true,
          },
        });
        if (
          !ing ||
          Dec(ing.reorderLevel).lte(0) ||
          Dec(ing.currentStock).gt(ing.reorderLevel)
        )
          return;
        if (
          Date.now() - (this.lowStockAlerted.get(ingredientId) ?? 0) <
          6 * 3600_000
        )
          return;
        this.lowStockAlerted.set(ingredientId, Date.now());
        const unit = String(ing.unit).toLowerCase();
        await this.notifications!.notifyByPermission(
          branchId,
          'inventory.manage',
          {
            type: 'stock.low',
            title: `Low stock: ${ing.name}`,
            body: `${Dec(ing.currentStock).toDecimalPlaces(3).toString()} ${unit} left (reorder level ${Dec(ing.reorderLevel).toString()} ${unit}).`,
            entity: 'Ingredient',
            entityId: ingredientId,
          },
        );
      })().catch((e: Error) =>
        this.log.warn(`Low-stock alert failed: ${e.message}`),
      );
    }, 2_000).unref?.();
  }

  private async lockIngredient(tx: Tx, branchId: string, ingredientId: string) {
    // Read balances only after a waiting transaction has acquired the lock.
    await tx.$queryRaw`SELECT id FROM ingredients WHERE id = ${ingredientId} AND "branchId" = ${branchId} FOR UPDATE`;
    const ingredient = await tx.ingredient.findFirst({
      where: { id: ingredientId, branchId },
    });
    if (!ingredient) throw new NotFoundException('Ingredient not found');
    return ingredient;
  }

  listMovements(branchId: string, ingredientId: string) {
    return this.prisma.stockMovement.findMany({
      where: { branchId, ingredientId },
      include: { createdBy: { select: { id: true, name: true } }, batch: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  listBatches(branchId: string, ingredientId: string) {
    return this.prisma.stockBatch.findMany({
      where: { branchId, ingredientId },
      orderBy: { receivedAt: 'desc' },
    });
  }

  // Shared FIFO consumption core — draws from the oldest StockBatch first,
  // logs one StockMovement per batch touched (each carrying that batch's
  // own cost), and updates Ingredient.currentStock. Used by both waste
  // logging (blocks over-consumption) and order-checkout ingredient
  // deduction (allows going negative — see allowNegative below).
  //
  // Takes the caller's own transaction client rather than opening one
  // itself, so it composes into a larger transaction (order checkout) as
  // cleanly as it runs standalone (waste logging) — the caller owns the
  // atomicity boundary. Ingredient and batches are both read fresh via
  // `tx` as the FIRST thing this does, not from a pre-transaction snapshot
  // the caller might be holding — narrows the concurrent-request race on
  // a shared ingredient's stock to the transaction's own duration, the
  // same discipline `orders.service.ts` already applies to loyalty-point
  // redemption (re-read the mutable balance inside the transaction, not
  // before it).
  async consumeStock(
    tx: Tx,
    branchId: string,
    ingredientId: string,
    quantity: Prisma.Decimal.Value,
    opts: {
      type: StockMovementType;
      note?: string;
      userId: string;
      allowNegative?: boolean;
      orderId?: string;
      refs?: MovementRefs;
    },
  ): Promise<StockConsumptionPortion[]> {
    const ingredient = await this.lockIngredient(tx, branchId, ingredientId);

    const batches = await tx.stockBatch.findMany({
      where: { branchId, ingredientId, quantityRemaining: { gt: 0 } },
      orderBy: { receivedAt: 'asc' },
    });

    // All arithmetic below is exact decimal (Prisma.Decimal), never a binary float.
    const wanted = Dec(quantity);
    const availableFromBatches = batches.reduce(
      (sum, bt) => sum.plus(bt.quantityRemaining),
      Dec(0),
    );
    // Manual adjustments (`adjustStock`) change currentStock without touching
    // batches, so the two can disagree. With batches present, only the amount
    // that BOTH sources agree is safe to consume with allowNegative=false;
    // using the batch sum alone can drive currentStock below zero.
    const available =
      batches.length > 0
        ? Prisma.Decimal.min(Dec(ingredient.currentStock), availableFromBatches)
        : Dec(ingredient.currentStock);

    if (wanted.gt(available) && !opts.allowNegative) {
      throw new BadRequestException(
        `Cannot use ${wanted.toString()} ${ingredient.unit} of ${ingredient.name} — only ${available.toString()} in stock`,
      );
    }

    const portions: StockConsumptionPortion[] = [];
    let remaining = wanted;
    const refs = opts.refs ?? {};

    for (const batch of batches) {
      if (remaining.lte(0)) break;
      const consumeQty = Prisma.Decimal.min(remaining, batch.quantityRemaining);

      await tx.stockBatch.update({
        where: { id: batch.id },
        data: {
          quantityRemaining: Dec(batch.quantityRemaining).minus(consumeQty),
        },
      });
      await tx.stockMovement.create({
        data: {
          branchId,
          ingredientId,
          batchId: batch.id,
          type: opts.type,
          quantity: consumeQty.negated(),
          note: opts.note,
          createdById: opts.userId,
          orderId: opts.orderId,
          ...refs,
        },
      });
      portions.push({
        batchId: batch.id,
        quantity: consumeQty.toNumber(),
        unitCost: Number(batch.unitCost),
      });
      remaining = remaining.minus(consumeQty);
    }

    if (remaining.gt(0)) {
      // Either no batch history at all, or (allowNegative only) demand
      // exceeded every batch on hand — book the rest against the
      // ingredient directly at its current weighted-average cost.
      await tx.stockMovement.create({
        data: {
          branchId,
          ingredientId,
          type: opts.type,
          quantity: remaining.negated(),
          note: opts.note,
          createdById: opts.userId,
          orderId: opts.orderId,
          ...refs,
        },
      });
      portions.push({
        batchId: null,
        quantity: remaining.toNumber(),
        unitCost: Number(ingredient.costPerUnit),
      });
    }

    const after = Dec(ingredient.currentStock).minus(wanted);
    await tx.ingredient.update({
      where: { id: ingredientId },
      data: { currentStock: after },
    });
    const level = Dec(ingredient.reorderLevel);
    if (
      level.gt(0) &&
      Dec(ingredient.currentStock).gt(level) &&
      after.lte(level)
    ) {
      this.scheduleLowStockAlert(branchId, ingredientId);
    }

    return portions;
  }

  // Compensating entry for sold units that physically came back. Never edits
  // or deletes the original CONSUMPTION rows: it appends REVERSAL movements,
  // returns quantity to the batches the sale drew from, and is capped at what
  // the order consumed minus what earlier reversals already restored.
  async restoreStock(
    tx: Tx,
    branchId: string,
    ingredientId: string,
    quantity: number,
    opts: { userId: string; orderId: string; note?: string },
  ): Promise<number> {
    const ingredient = await this.lockIngredient(tx, branchId, ingredientId);

    const moves = await tx.stockMovement.findMany({
      where: { orderId: opts.orderId, ingredientId },
      orderBy: { createdAt: 'asc' },
    });
    const consumed = moves
      .filter((m) => m.type === 'CONSUMPTION')
      .reduce((sum, m) => sum + -Number(m.quantity), 0);
    const reversed = moves
      .filter((m) => m.type === 'REVERSAL')
      .reduce((sum, m) => sum + Number(m.quantity), 0);
    let remaining = round3(Math.min(quantity, consumed - reversed));
    if (remaining <= 0) return 0;
    const restored = remaining;

    // Put units back onto the batch each came from (newest batch first), never
    // exceeding what that batch gave up minus what earlier reversals returned.
    const room = new Map<string | null, number>();
    for (const m of moves) {
      const key = m.batchId;
      if (m.type === 'CONSUMPTION') {
        room.set(key, round3((room.get(key) ?? 0) + -Number(m.quantity)));
      } else if (m.type === 'REVERSAL') {
        room.set(key, round3((room.get(key) ?? 0) - Number(m.quantity)));
      }
    }
    for (const [batchId, available] of [...room.entries()].reverse()) {
      if (remaining <= 0) break;
      const back = Math.min(remaining, available);
      if (back <= 0) continue;
      if (batchId) {
        const batch = await tx.stockBatch.findUnique({
          where: { id: batchId },
        });
        if (batch) {
          await tx.stockBatch.update({
            where: { id: batch.id },
            data: {
              quantityRemaining: round3(Number(batch.quantityRemaining) + back),
            },
          });
        }
      }
      await tx.stockMovement.create({
        data: {
          branchId,
          ingredientId,
          batchId,
          type: 'REVERSAL',
          quantity: back,
          note: opts.note,
          createdById: opts.userId,
          orderId: opts.orderId,
        },
      });
      remaining = round3(remaining - back);
    }

    await tx.ingredient.update({
      where: { id: ingredientId },
      data: {
        currentStock: round3(Number(ingredient.currentStock) + restored),
      },
    });
    return restored;
  }

  // Manual correction (stocktake variance, data-entry fix) — NOT for
  // receiving stock (use a GRN, which carries cost/batch/supplier info) or
  // wasting stock (use the waste log, which carries a reason). This is the
  // narrow escape hatch for "the physical count doesn't match the system."
  async adjustStock(
    branchId: string,
    userId: string,
    ingredientId: string,
    dto: StockAdjustmentDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const ingredient = await this.lockIngredient(tx, branchId, ingredientId);

      const newStock = round3(Number(ingredient.currentStock) + dto.quantity);
      if (newStock < 0) {
        throw new BadRequestException('Adjustment would take stock below zero');
      }

      await tx.ingredient.update({
        where: { id: ingredientId },
        data: { currentStock: newStock },
      });
      return tx.stockMovement.create({
        data: {
          branchId,
          ingredientId,
          type: 'ADJUSTMENT',
          quantity: dto.quantity,
          note: dto.note,
          createdById: userId,
        },
      });
    });
  }
}
