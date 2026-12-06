import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { foreignKeyViolation } from '../../common/foreign-key-error';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { websiteBlockedItemsWhere } from './website-orderable';
import {
  canTransitionKot,
  KOT_STARTED_STATUSES,
  type BillPreviewDto,
  type CartItemDto,
  type CheckoutDto,
  type CreateOrderDto,
  type RefundDto,
  type SessionUser,
  type UpdateOrderDto,
  type UpdateOrderItemDto,
} from '@tellerklar-restaurant/types';
import { AuditService } from '../../audit/audit.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { GiftCardsService } from '../gift-cards/gift-cards.service';
import { InventoryService } from '../inventory/inventory.service';
import { MarketingService } from '../marketing/marketing.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { resolveProfile } from './escpos/encoder';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMenuItemsAvailable } from '../menu/item-availability';
import { assertSaleCurrency, moneyFormatter } from '../../common/money';
import { zonedRange } from '../../common/time';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import {
  computeOrderTotals,
  priceLine,
  round2,
  toEffectiveInclusiveUnitPrice,
} from './pricing';
import { joinOrderNotes } from './order-notes';
import {
  affordableLoyaltyPoints,
  computeBill,
  assertManualDiscountAllowed,
  discountPercentOf,
  manualDiscountEntry,
  settlePayments,
  type Bill,
} from './settlement';
import type { SplitOrderDto, TaxMode } from '@tellerklar-restaurant/types';
import {
  adjustOnlinePrice,
  type OnlinePriceAdjust,
} from '../../common/online-price';
import { ReferralsService } from '../referrals/referrals.service';
import { VerifactuService } from '../verifactu/verifactu.service';
import { MyDataService } from '../mydata/mydata.service';
import { FiskaltrustDeService } from '../fiskaltrust-de/fiskaltrust-de.service';
import { fromMinor } from '../../payment-gateways/money';

const KOT_FORWARD_STATUSES = [
  'HELD',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'SERVED',
] as const;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly giftCards: GiftCardsService,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly marketing: MarketingService,
    private readonly webhooks: WebhooksService,
    private readonly verifactu: VerifactuService,
    private readonly mydata: MyDataService,
    private readonly fiskaltrustDe: FiskaltrustDeService,
    private readonly referrals: ReferralsService,
  ) {}

  async listOpen(branchId: string, tableId?: string) {
    return this.prisma.order.findMany({
      where: { branchId, status: 'OPEN', ...(tableId ? { tableId } : {}) },
      include: { table: true, items: true, customer: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getOrder(branchId: string, id: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, branchId },
      include: {
        table: true,
        customer: true,
        items: { include: { modifiers: true, menuItem: true } },
        kots: { include: { items: true, station: true } },
        payments: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  async printerProfile(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        printerPaperWidthMm: true,
        printerCodepage: true,
        printerColumns: true,
      },
    });
    return resolveProfile({
      paperWidthMm: branch?.printerPaperWidthMm,
      codepage: branch?.printerCodepage,
      columns: branch?.printerColumns,
    });
  }

  async getReceiptData(branchId: string, id: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, branchId },
      include: {
        table: true,
        customer: true,
        items: { include: { modifiers: true } },
        payments: true,
        branch: { include: { restaurant: true } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  // Customer-facing channels (website / QR / integration) must never accept
  // an item from a category the owner switched off under "Show on website" —
  // hiding it from the menu listing alone would still let someone order it
  // with a known item id.
  private async assertOrderableOnWebsite(
    branchId: string,
    menuItemIds: string[],
  ) {
    const hidden = await this.prisma.menuItem.findMany({
      where: websiteBlockedItemsWhere(branchId, menuItemIds),
      select: { name: true },
    });
    if (hidden.length > 0) {
      throw new BadRequestException(
        `${hidden.map((h) => `"${h.name}"`).join(', ')} is not available for online ordering`,
      );
    }
  }

  /** Serialize a new sale with a staff pause; concurrent sales can share these locks. */
  private async assertItemsForSale(
    tx: Prisma.TransactionClient,
    branchId: string,
    ids: string[],
  ) {
    const items = await tx.$queryRaw<
      { id: string; isActive: boolean; pausedUntil: Date | null }[]
    >`
      SELECT id, "isActive", "pausedUntil" FROM menu_items
      WHERE "branchId" = ${branchId} AND id IN (${Prisma.join(ids)})
      ORDER BY id FOR SHARE
    `;
    assertMenuItemsAvailable(ids, items);
  }

  private async getBranchTaxMode(branchId: string): Promise<TaxMode> {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { taxMode: true },
    });
    // Falls back to INCLUSIVE (the schema default, and the only mode that
    // existed before multi-region tax) if the branch somehow can't be
    // found here — createOrder/addItems already 404 earlier when the
    // branch itself is invalid, so this is just belt-and-suspenders.
    return branch?.taxMode ?? 'INCLUSIVE';
  }

  async createOrder(
    branchId: string,
    userId: string,
    dto: CreateOrderDto,
    options: {
      channel?: 'STAFF' | 'ONLINE';
      requireAcceptance?: boolean;
      clientRequestId?: string;
      integrationKeyId?: string;
      clientRequestHash?: string;
      externalSource?: string;
      externalOrderId?: string;
      externalCustomerRef?: string;
      /** Refuse the order when its item total is below this (website / API orders). */
      minOrderAmount?: number;
      /** Website pricing change from Settings (cheaper / costlier). */
      priceAdjust?: OnlinePriceAdjust | null;
      /**
       * A sale that already happened (taken on a phone with no connection and
       * sent later): stamped with when it was sold, and it never reaches the
       * kitchen, occupies a table or raises a "new order" alert.
       */
      historical?: { createdAt: Date; currency?: string };
      /** Table self-ordering: how the guest will pay, and whether the kitchen waits for an online payment. */
      payIntent?: 'CASH' | 'ONLINE';
      heldForPayment?: boolean;
    } = {},
  ) {
    const channel = options.channel ?? 'STAFF';
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        taxMode: true,
        autoConfirmOrders: true,
        restaurant: { select: { currency: true } },
      },
    });
    if (!branch) throw new NotFoundException('Branch not found');
    const { taxMode } = branch;
    const currency = branch.restaurant.currency;
    // Online orders wait for staff approval unless this branch auto-confirms them.
    let acceptance: 'NOT_REQUIRED' | 'PENDING' | 'ACCEPTED' = 'NOT_REQUIRED';
    if (options.requireAcceptance) {
      acceptance = branch.autoConfirmOrders ? 'ACCEPTED' : 'PENDING';
    }
    const menuItemIds = [...new Set(dto.items.map((i) => i.menuItemId))];
    if (channel === 'ONLINE')
      await this.assertOrderableOnWebsite(branchId, menuItemIds);
    const menuItems = await this.prisma.menuItem.findMany({
      where: { id: { in: menuItemIds }, branchId, isActive: true },
    });
    if (menuItems.length !== menuItemIds.length) {
      throw new BadRequestException(
        'One or more menu items are invalid for this branch',
      );
    }
    const adjust = options.priceAdjust ?? null;
    const menuItemById = new Map(
      menuItems.map((m) => [
        m.id,
        adjust
          ? {
              ...m,
              price: new Prisma.Decimal(
                adjustOnlinePrice(Number(m.price), adjust),
              ),
              halfPrice:
                m.halfPrice == null
                  ? null
                  : new Prisma.Decimal(
                      adjustOnlinePrice(Number(m.halfPrice), adjust),
                    ),
            }
          : m,
      ]),
    );

    const modifierIds = [...new Set(dto.items.flatMap((i) => i.modifierIds))];
    const modifiers = await this.prisma.modifier.findMany({
      where: { id: { in: modifierIds }, isActive: true },
    });
    const modifierById = new Map(modifiers.map((m) => [m.id, m]));
    if (modifiers.length !== modifierIds.length) {
      throw new BadRequestException('One or more modifiers are invalid');
    }
    await this.validateModifierSelections(
      branchId,
      dto.items,
      channel === 'ONLINE',
    );

    // A client-supplied tableId/customerId that belongs to a different
    // branch/restaurant must never be trusted directly: without this check,
    // the order below would create a real FK link to another tenant's
    // table (and flip its status to OCCUPIED) or customer, and this
    // branch's own staff could then read that other tenant's table/customer
    // details back out via getOrder()/getReceiptData()'s `include`.
    if (dto.tableId) {
      const table = await this.prisma.table.findFirst({
        where: { id: dto.tableId, floor: { branchId } },
        select: { id: true },
      });
      if (!table) {
        throw new BadRequestException('Table is invalid for this branch');
      }
    }
    if (dto.customerId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: dto.customerId, branchId },
        select: { id: true },
      });
      if (!customer) {
        throw new BadRequestException('Customer is invalid for this branch');
      }
    }

    const recipeVersionByStockIng = await this.recipeVersionByStockIngredient(
      branchId,
      menuItemById,
    );
    const lineInputs = dto.items.map((cartItem) =>
      this.buildLine(
        cartItem,
        menuItemById,
        modifierById,
        taxMode,
        channel !== 'ONLINE',
        recipeVersionByStockIng,
      ),
    );
    const totals = computeOrderTotals(lineInputs.map((l) => l.priced));
    if (options.minOrderAmount && totals.subtotal < options.minOrderAmount) {
      const money = moneyFormatter(currency);
      throw new BadRequestException(
        `Minimum order for online ordering is ${money.format(options.minOrderAmount)}. Your items come to ${money.format(totals.subtotal)}.`,
      );
    }

    // Delivery: the pincode must fall in one of this branch's active zones
    // and the item total must clear the zone's minimum. The zone's fee/ETA
    // are snapshotted onto the order.
    let delivery: Pick<
      Prisma.OrderUncheckedCreateInput,
      | 'deliveryZoneId'
      | 'deliveryFee'
      | 'deliveryAddress'
      | 'deliveryLat'
      | 'deliveryLng'
      | 'deliveryPlace'
      | 'deliveryPincode'
      | 'deliveryPhone'
      | 'deliveryStatus'
      | 'deliveryEtaAt'
    > | null = null;
    if (dto.type === 'DELIVERY') {
      // Zone rules only apply once a branch has defined zones. Until then
      // delivery orders behave as before (no fee, address may travel in the
      // notes), so existing website integrations keep working.
      const hasZones =
        (await this.prisma.deliveryZone.count({
          where: { branchId, isActive: true },
        })) > 0;
      if (hasZones && !dto.delivery) {
        throw new BadRequestException(
          'Delivery orders need an address, pincode and phone',
        );
      }
      delivery = {
        deliveryStatus: 'UNASSIGNED',
        deliveryAddress: dto.delivery?.address,
        deliveryLat: dto.delivery?.lat,
        deliveryLng: dto.delivery?.lng,
        deliveryPlace: dto.delivery?.place,
        deliveryPincode: dto.delivery?.pincode,
        deliveryPhone: dto.delivery?.phone,
      };
      if (hasZones && dto.delivery) {
        const zone = await this.prisma.deliveryZone.findFirst({
          where: {
            branchId,
            isActive: true,
            pincodes: { has: dto.delivery.pincode },
          },
        });
        if (!zone) {
          throw new BadRequestException(
            'Sorry, we do not deliver to that pincode',
          );
        }
        if (totals.subtotal < Number(zone.minOrderAmount)) {
          throw new BadRequestException(
            `Minimum order for ${zone.name} is ${moneyFormatter(currency).format(Number(zone.minOrderAmount))}`,
          );
        }
        delivery.deliveryZoneId = zone.id;
        delivery.deliveryFee = zone.fee;
        delivery.deliveryEtaAt = new Date(
          Date.now() + zone.etaMinutes * 60_000,
        );
      }
    }
    let scheduledFor: Date | undefined;
    if (dto.scheduledFor) {
      scheduledFor = new Date(dto.scheduledFor);
      if (scheduledFor.getTime() < Date.now() + 10 * 60_000) {
        throw new BadRequestException(
          'Scheduled time must be at least 10 minutes from now',
        );
      }
    }

    const order = await this.prisma.$transaction(async (tx) => {
      if (options.historical?.currency) {
        // Keep a simultaneous change in Settings ordered with the sale insert.
        const [restaurant] = await tx.$queryRaw<{ currency: string }[]>`
          SELECT r.currency FROM restaurants r JOIN branches b ON b."restaurantId" = r.id
          WHERE b.id = ${branchId} FOR SHARE OF r
        `;
        if (!restaurant) throw new NotFoundException('Restaurant not found');
        assertSaleCurrency(options.historical.currency, restaurant.currency);
      }
      // An offline sale already happened. A later pause cannot invalidate it on sync.
      if (!options.historical)
        await this.assertItemsForSale(tx, branchId, menuItemIds);
      // The number is chosen inside the transaction under a per-branch, per-day lock. Choosing it before (read the latest,
      // add one) let simultaneous orders pick the same number, and all but one were refused with a conflict.
      const orderNumber = await this.nextOrderNumber(branchId, tx);
      const created = await tx.order.create({
        data: {
          branchId,
          orderNumber,
          type: dto.type,
          channel,
          acceptance,
          payIntent: options.payIntent ?? null,
          heldForPayment: options.heldForPayment ?? false,
          tableId: dto.tableId,
          guestCount: dto.guestCount,
          customerId: dto.customerId,
          guestName: dto.guestName,
          notes: dto.notes,
          clientRequestId: options.clientRequestId,
          ...(options.historical
            ? { createdAt: options.historical.createdAt }
            : {}),
          integrationKeyId: options.integrationKeyId,
          clientRequestHash: options.clientRequestHash,
          externalSource: options.externalSource,
          externalOrderId: options.externalOrderId,
          externalCustomerRef: options.externalCustomerRef,
          createdById: userId,
          subtotal: totals.subtotal,
          taxAmount: totals.taxAmount,
          discountAmount: 0,
          totalAmount: totals.subtotal,
          scheduledFor,
          ...(delivery
            ? {
                deliveryZoneId: delivery.deliveryZoneId,
                deliveryFee: delivery.deliveryFee,
                deliveryAddress: delivery.deliveryAddress,
                deliveryPincode: delivery.deliveryPincode,
                deliveryPhone: delivery.deliveryPhone,
                deliveryLat: delivery.deliveryLat,
                deliveryLng: delivery.deliveryLng,
                deliveryPlace: delivery.deliveryPlace,
                deliveryStatus: delivery.deliveryStatus,
                deliveryEtaAt: delivery.deliveryEtaAt,
              }
            : {}),
          items: {
            create: lineInputs.map((line) => ({
              menuItem: { connect: { id: line.menuItem.id } },
              nameSnapshot: line.menuItem.name,
              unitPriceSnapshot: line.menuItem.price,
              taxRateSnapshot: line.menuItem.taxRatePercent,
              recipeVersion: line.menuItem.recipeVersion,
              quantity: line.cartItem.quantity,
              lineTotal: line.priced.lineTotal,
              kitchenNote: line.cartItem.kitchenNote,
              // Half / Full / Custom as ordered (the name also says it); kept so a line can be told apart later.
              portion: line.cartItem.portion ?? null,
              modifiers: {
                create: line.selectedModifiers.map((m) => ({
                  modifier: { connect: { id: m.id } },
                  nameSnapshot: m.name,
                  priceAdjSnapshot: m.priceAdjustment,
                })),
              },
            })),
          },
        },
        include: { items: true },
      });

      if (dto.tableId && !options.historical) {
        await tx.table.update({
          where: { id: dto.tableId },
          data: { status: 'OCCUPIED', statusSince: new Date() },
        });
      }

      // A pending online order must not reach the kitchen until accepted
      // (acceptOrder() generates the tickets then).
      // A scheduled order also waits: releaseDueScheduledOrders() sends it to
      // the kitchen shortly before its time.
      if (
        acceptance !== 'PENDING' &&
        !options.heldForPayment &&
        !this.isDeferred(scheduledFor) &&
        !options.historical
      ) {
        await this.generateKots(tx, created.id, branchId, created.items);
      }

      return created;
    });

    if (options.historical) return this.getOrder(branchId, order.id);

    // `acceptance` rides along so a kitchen screen can sound the alert for an
    // order that is waiting on a yes/no (it has no ticket to announce yet).
    this.realtime.emitToBranch(branchId, 'order.created', {
      id: order.id,
      acceptance,
    });

    const full = await this.getOrder(branchId, order.id);

    // "New order" is targeted by permission, not a hardcoded role — any
    // custom role holding kds.manage (the same key that gates the KDS
    // screens themselves, see packages/types/src/permissions.ts) gets it,
    // so a renamed/custom kitchen role never silently stops receiving
    // orders. Best-effort: a notification failure must never fail order
    // creation, which has already committed by this point — log and move on.
    try {
      const who = full.guestName ?? full.customer?.name ?? undefined;
      if (acceptance === 'PENDING') {
        // Needs a decision: goes to anyone who can accept/cancel orders.
        await this.notifications.notifyByPermission(branchId, 'orders.accept', {
          type: 'order.pending',
          title: 'New online order — accept?',
          body: `Order ${full.orderNumber} (${full.type.replace('_', ' ')})${who ? ` — ${who}` : ''} · ${moneyFormatter(currency).format(Number(full.totalAmount))}`,
          entity: 'Order',
          entityId: full.id,
        });
      } else if (!options.heldForPayment) {
        await this.notifications.notifyByPermission(branchId, 'kds.manage', {
          type: 'order.new',
          title: channel === 'ONLINE' ? 'New online order' : 'New order',
          body: full.table
            ? `Order ${full.orderNumber} — Table ${full.table.number}`
            : `Order ${full.orderNumber} (${full.type})`,
          entity: 'Order',
          entityId: full.id,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Failed to send new-order notification for order ${full.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    void this.webhooks.emitForBranch(branchId, 'order.created', {
      orderId: full.id,
      orderNumber: full.orderNumber,
      type: full.type,
      channel: full.channel,
      total: Number(full.totalAmount),
      deliveryAddress: full.deliveryAddress,
      deliveryPhone: full.deliveryPhone,
      scheduledFor: full.scheduledFor,
    });

    return full;
  }

  async addItems(
    branchId: string,
    orderId: string,
    items: CartItemDto[],
    options: { enforceModifierLimits?: boolean; websiteOnly?: boolean } = {},
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true, payments: { select: { id: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    this.assertNoPayments(order);
    await this.validateModifierSelections(
      branchId,
      items,
      options.enforceModifierLimits ?? false,
    );
    if (order.status !== 'OPEN') {
      throw new BadRequestException('Order is not open — cannot add items');
    }

    const menuItemIds = [...new Set(items.map((i) => i.menuItemId))];
    if (options.websiteOnly)
      await this.assertOrderableOnWebsite(branchId, menuItemIds);
    const menuItems = await this.prisma.menuItem.findMany({
      where: { id: { in: menuItemIds }, branchId, isActive: true },
    });
    if (menuItems.length !== menuItemIds.length) {
      throw new BadRequestException(
        'One or more menu items are invalid for this branch',
      );
    }
    const menuItemById = new Map(menuItems.map((m) => [m.id, m]));
    const taxMode = await this.getBranchTaxMode(branchId);

    const modifierIds = [...new Set(items.flatMap((i) => i.modifierIds))];
    const modifiers = await this.prisma.modifier.findMany({
      where: { id: { in: modifierIds }, isActive: true },
    });
    const modifierById = new Map(modifiers.map((m) => [m.id, m]));
    if (modifiers.length !== modifierIds.length) {
      throw new BadRequestException('One or more modifiers are invalid');
    }

    const recipeVersionByStockIng = await this.recipeVersionByStockIngredient(
      branchId,
      menuItemById,
    );
    const lineInputs = items.map((cartItem) =>
      this.buildLine(
        cartItem,
        menuItemById,
        modifierById,
        taxMode,
        !options.websiteOnly && !options.enforceModifierLimits,
        recipeVersionByStockIng,
      ),
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, orderId);
      await this.assertItemsForSale(tx, branchId, menuItemIds);
      const newItems = await Promise.all(
        lineInputs.map((line) =>
          tx.orderItem.create({
            data: {
              orderId,
              menuItemId: line.menuItem.id,
              nameSnapshot: line.menuItem.name,
              unitPriceSnapshot: line.menuItem.price,
              taxRateSnapshot: line.menuItem.taxRatePercent,
              recipeVersion: line.menuItem.recipeVersion,
              quantity: line.cartItem.quantity,
              lineTotal: line.priced.lineTotal,
              kitchenNote: line.cartItem.kitchenNote,
              // Half / Full / Custom as ordered (the name also says it); kept so a line can be told apart later.
              portion: line.cartItem.portion ?? null,
              modifiers: {
                create: line.selectedModifiers.map((m) => ({
                  modifier: { connect: { id: m.id } },
                  nameSnapshot: m.name,
                  priceAdjSnapshot: m.priceAdjustment,
                })),
              },
            },
          }),
        ),
      );

      const allLines = [...order.items, ...newItems].map((item) =>
        priceLine({
          quantity: item.quantity,
          unitPriceInclusive: Number(item.lineTotal) / item.quantity,
          taxRatePercent: Number(item.taxRateSnapshot),
        }),
      );
      const totals = computeOrderTotals(allLines);

      const result = await tx.order.update({
        where: { id: orderId },
        data: {
          subtotal: totals.subtotal,
          taxAmount: totals.taxAmount,
          totalAmount: totals.subtotal,
        },
      });

      // An order still waiting for its online payment sends nothing to the kitchen, including extra rounds.
      if (!order.heldForPayment)
        await this.generateKots(tx, orderId, branchId, newItems);

      return result;
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });
    return this.getOrder(branchId, updated.id);
  }

  // Realistic floor rule: once the kitchen has actually started cooking (or
  // finished) any ticket, the order can no longer be cancelled from the
  // floor — food already in progress must be voided/wasted through
  // inventory instead, not silently disappeared. Cancelling is only safe
  // while every KOT is still NEW/ACCEPTED (queued, not yet fired).
  // Dashboard Orders page. `tab` picks the lifecycle bucket; `channel`/`type`
  // are the Online/Offline and Takeaway/Delivery/Dine-in classifiers.
  async listForManagement(
    branchId: string,
    filters: {
      tab?: 'pending' | 'active' | 'history';
      channel?: 'STAFF' | 'ONLINE';
      type?: string;
      /** History tab: a custom date window (YYYY-MM-DD, inclusive) instead of the last 7 days. */
      from?: string;
      to?: string;
      /** History tab: bill number or guest name contains this text. */
      q?: string;
    },
  ) {
    const tab = filters.tab ?? 'active';
    const branchRow = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { restaurant: { select: { timezone: true } } },
    });
    const tz = branchRow?.restaurant.timezone ?? 'Asia/Kolkata';
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const window =
      filters.from &&
      filters.to &&
      day.test(filters.from) &&
      day.test(filters.to)
        ? zonedRange(filters.from, filters.to, tz)
        : { gte: new Date(Date.now() - 7 * 86_400_000) };
    const q = filters.q?.trim();
    const statusWhere: Prisma.OrderWhereInput =
      tab === 'pending'
        ? { status: 'OPEN', acceptance: 'PENDING' }
        : tab === 'active'
          ? {
              status: { in: ['OPEN', 'BILLED'] },
              acceptance: { not: 'PENDING' },
            }
          : {
              OR: [
                { status: { in: ['PAID', 'CANCELLED'] } },
                { acceptance: 'REJECTED' },
              ],
              createdAt: window,
            };
    return this.prisma.order.findMany({
      where: {
        branchId,
        ...statusWhere,
        ...(filters.channel ? { channel: filters.channel } : {}),
        ...(filters.type ? { type: filters.type as never } : {}),
        ...(tab === 'history' && q
          ? {
              OR: [
                { orderNumber: { contains: q, mode: 'insensitive' as const } },
                { guestName: { contains: q, mode: 'insensitive' as const } },
                {
                  customer: {
                    name: { contains: q, mode: 'insensitive' as const },
                  },
                },
              ],
            }
          : {}),
      },
      include: { table: true, customer: true, items: true },
      orderBy: { createdAt: 'desc' },
      take: tab === 'history' ? 500 : 200,
    });
  }

  /**
   * Table self-ordering with online payment: the order waited for the money. Once it is paid (or staff decide to
   * take it anyway) this sends it to the kitchen, exactly once. Returns false if there was nothing to release.
   */
  async releaseHeldOrder(branchId: string, orderId: string): Promise<boolean> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true },
    });
    if (!order || !order.heldForPayment || order.status === 'CANCELLED')
      return false;
    const released = await this.prisma.$transaction(async (tx) => {
      const flipped = await tx.order.updateMany({
        where: {
          id: orderId,
          heldForPayment: true,
          status: { not: 'CANCELLED' },
        },
        data: { heldForPayment: false },
      });
      if (flipped.count === 0) return false;
      await this.generateKots(tx, orderId, branchId, order.items);
      return true;
    });
    if (!released) return false;
    this.realtime.emitToBranch(branchId, 'order.created', {
      id: orderId,
      acceptance: order.acceptance,
    });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    try {
      await this.notifications.notifyByPermission(branchId, 'kds.manage', {
        type: 'order.new',
        title: 'New table order (paid)',
        body: `Order ${order.orderNumber}`,
        entity: 'Order',
        entityId: orderId,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to notify the kitchen about order ${orderId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await this.audit.record({
      userId: null,
      action: 'order.released_to_kitchen',
      entity: 'Order',
      entityId: orderId,
      metadata: { reason: 'payment confirmed or staff released' },
    });
    return true;
  }

  async acceptOrder(branchId: string, orderId: string, userId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'OPEN' || order.acceptance !== 'PENDING') {
      throw new ConflictException(
        order.acceptance === 'ACCEPTED'
          ? 'This order was already accepted'
          : order.acceptance === 'REJECTED' || order.status === 'CANCELLED'
            ? 'This order was already declined or cancelled'
            : 'This order is not waiting for acceptance',
      );
    }
    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set: two staff tapping Accept at once (or a double tap)
      // must not both pass, or the kitchen would get the tickets twice.
      const flipped = await tx.order.updateMany({
        where: { id: orderId, status: 'OPEN', acceptance: 'PENDING' },
        data: {
          acceptance: 'ACCEPTED',
          acceptedAt: new Date(),
          acceptedById: userId,
        },
      });
      if (flipped.count === 0) {
        throw new ConflictException(
          'This order was just accepted or declined by someone else',
        );
      }
      if (!this.isDeferred(order.scheduledFor ?? undefined)) {
        await this.generateKots(tx, orderId, branchId, order.items);
      }
    });
    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: orderId,
      acceptance: 'ACCEPTED',
    });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    await this.audit.record({
      userId,
      action: 'order.accepted',
      entity: 'Order',
      entityId: orderId,
      metadata: { orderNumber: order.orderNumber, type: order.type },
    });
    try {
      await this.notifications.notifyByPermission(branchId, 'kds.manage', {
        type: 'order.new',
        title: 'New online order',
        body: `Order ${order.orderNumber} (${order.type.replace('_', ' ')})`,
        entity: 'Order',
        entityId: orderId,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to notify kitchen of accepted order ${orderId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.getOrder(branchId, orderId);
  }

  // Declining an incoming order. The order is kept (acceptance REJECTED,
  // status CANCELLED, source ONLINE_DECLINED) with who declined it and why;
  // nothing is deleted.
  async rejectOrder(
    branchId: string,
    orderId: string,
    userId: string,
    reason: string,
  ) {
    return this.withdrawOrder(branchId, orderId, userId, {
      reason,
      source: 'ONLINE_DECLINED',
      declineIncoming: true,
    });
  }

  // Permanently removes finished (PAID / CANCELLED) orders. Admin-only twice
  // over — the orders.delete permission AND an OWNER/ADMINISTRATOR role — and
  // the caller must re-enter their own password. Each removed order leaves an
  // audit row carrying a snapshot so the sale can still be reconstructed.
  async deleteFinishedOrders(
    branchId: string,
    actor: SessionUser,
    orderIds: string[],
    password: string,
  ) {
    if (!['OWNER', 'ADMINISTRATOR'].includes(actor.roleName)) {
      throw new ForbiddenException('Only an admin can delete transactions');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { passwordHash: true },
    });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new ForbiddenException('Incorrect admin password');
    }

    const ids = [...new Set(orderIds)];
    if (!ids.length) return { deleted: 0 };
    await this.prisma.$transaction(async (tx) => {
      // Keep the eligibility check and audit snapshot consistent with the
      // delete. Acquire overlapping batch locks in the same order.
      const lockedOrders = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM orders
        WHERE "branchId" = ${branchId} AND id IN (${Prisma.join(ids)})
        ORDER BY id FOR UPDATE
      `;
      if (lockedOrders.length !== ids.length) {
        throw new NotFoundException(
          'Some selected transactions no longer exist',
        );
      }
      const orders = await tx.order.findMany({
        where: { id: { in: ids }, branchId },
        include: { items: true },
      });
      const live = orders.filter(
        (o) => !['PAID', 'CANCELLED'].includes(o.status),
      );
      if (live.length > 0) {
        throw new BadRequestException(
          `Only finished transactions can be deleted — ${live
            .map((o) => `#${o.orderNumber}`)
            .join(', ')} still in progress`,
        );
      }

      try {
        // The database enforces the same retention rules for sync and SQL.
        // A fiscal rejection below rolls back this entire batch as well.
        await tx.order.deleteMany({ where: { id: { in: ids }, branchId } });
      } catch (error) {
        const fk = foreignKeyViolation(error);
        if (
          fk &&
          [
            'payments_orderId_fkey',
            'refunds_orderId_fkey',
            'gateway_order_history',
          ].includes(fk.constraint)
        ) {
          throw new ConflictException(
            'Orders with payment or refund history cannot be deleted. Refund or void the transaction as appropriate, or review pending gateway activity.',
          );
        }
        throw error;
      }

      const invoiced = await this.verifactu.ordersWithRecords(ids, tx);
      if (invoiced.length > 0) {
        throw new BadRequestException(
          'Sales with a VERI*FACTU invoice cannot be deleted - the fiscal log must keep them. Refund the sale instead.',
        );
      }
      await tx.auditLog.createMany({
        data: orders.map((o) => ({
          userId: actor.id,
          action: 'order.deleted',
          entity: 'Order',
          entityId: o.id,
          metadata: {
            orderNumber: o.orderNumber,
            status: o.status,
            type: o.type,
            totalAmount: o.totalAmount.toString(),
            createdAt: o.createdAt.toISOString(),
            items: o.items.map((i) => `${i.quantity}x ${i.nameSnapshot}`),
            payments: [],
          },
        })),
      });
    });
    this.realtime.emitToBranch(branchId, 'order.deleted', { orderIds: ids });
    return { deleted: ids.length };
  }

  // Frees a table only when nothing else is still open on it. Two bills can
  // share a table (a second round opened separately, a QR order), so "this
  // order is done" must not blank the table out from under the other one.
  private async releaseTableIfIdle(
    tx: Prisma.TransactionClient,
    tableId: string | null,
    exceptOrderId: string,
  ) {
    if (!tableId) return;
    const stillOpen = await tx.order.count({
      where: { tableId, status: 'OPEN', id: { not: exceptOrderId } },
    });
    if (stillOpen === 0) {
      await tx.table.update({
        where: { id: tableId },
        data: { status: 'AVAILABLE', statusSince: new Date() },
      });
      // The next guests at this table need a fresh code: the old code and every phone that held it stop working.
      await tx.tableSession.updateMany({
        where: { tableId, status: 'ACTIVE' },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          closedReason: 'Table cleared',
        },
      });
    }
  }

  async printerTarget(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        printerConnection: true,
        printerHost: true,
        printerPort: true,
      },
    });
    return (
      branch ?? {
        printerConnection: 'USB',
        printerHost: null,
        printerPort: 9100,
      }
    );
  }

  /**
   * Take the same order row lock checkout uses and re-check that no payment
   * has landed since the validation read. Item edits, cancellation and merge
   * all mutate a bill that checkout may be settling concurrently; without
   * this a PAID total can be overwritten by a stale edit.
   */
  private async assertOrderEditableInTx(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<void> {
    const locked = await tx.order.updateMany({
      where: { id: orderId, status: 'OPEN', payments: { none: {} } },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) {
      throw new ConflictException(
        'This bill was paid or changed by another request — refresh and retry',
      );
    }
  }

  // Cancels an unpaid order. Rules (unchanged): only OPEN orders, and not
  // once the kitchen has started cooking. An OPEN order has taken no payment
  // and no stock (stock leaves at checkout), so there is nothing to reverse;
  // paid orders go through refund() instead. The status flip is conditional on
  // OPEN, so a checkout racing this call can never end up both PAID and
  // CANCELLED.
  async cancelOrder(
    branchId: string,
    orderId: string,
    userId: string,
    reason?: string,
    options: { source?: 'STAFF' | 'CUSTOMER'; confirmStarted?: boolean } = {},
  ) {
    return this.withdrawOrder(branchId, orderId, userId, {
      reason,
      source: options.source ?? 'STAFF',
      confirmStarted: options.confirmStarted,
    });
  }

  // The one path that takes an order off the floor, whoever asked for it:
  // staff, the guest, the kitchen refusing the only ticket, or a declined
  // online order. The record always stays (status CANCELLED + source + reason
  // + who/when + audit row); money and stock are untouched because neither
  // has moved before payment.
  private async withdrawOrder(
    branchId: string,
    orderId: string,
    userId: string,
    options: {
      reason?: string;
      source: 'STAFF' | 'CUSTOMER' | 'KITCHEN_REJECTED' | 'ONLINE_DECLINED';
      confirmStarted?: boolean;
      declineIncoming?: boolean;
    },
  ) {
    const reason = options.reason?.trim() || undefined;
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { kots: true, payments: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (options.declineIncoming) {
      if (order.status !== 'OPEN' || order.acceptance !== 'PENDING') {
        throw new ConflictException(
          'This order is not waiting for acceptance - it may already have been accepted or declined',
        );
      }
    } else if (order.status !== 'OPEN') {
      throw new BadRequestException(
        order.status === 'PAID'
          ? 'This bill is already paid - use Refund to reverse it'
          : 'Only an open order can be cancelled',
      );
    }
    if (order.payments.length > 0) {
      throw new BadRequestException(
        'This order already has a payment - refund it instead of cancelling',
      );
    }
    const statuses = order.kots.map((k) => k.status);
    if (statuses.includes('SERVED')) {
      throw new BadRequestException(
        'Part of this order was already served - remove the items that were not served instead of cancelling it',
      );
    }
    const alreadyStarted = statuses.some((st) =>
      (KOT_STARTED_STATUSES as readonly string[]).includes(st),
    );
    if (alreadyStarted && !options.confirmStarted) {
      throw new ConflictException({
        statusCode: 409,
        code: 'KITCHEN_STARTED',
        message:
          'The kitchen has already started this order. Confirm to cancel it anyway - the food in progress will be wasted.',
      });
    }
    const pastNew = statuses.some((st) => st !== 'NEW' && st !== 'CANCELLED');
    if (!reason && (pastNew || options.declineIncoming)) {
      throw new BadRequestException('A reason is required');
    }

    await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, orderId);
      const flipped = await tx.order.updateMany({
        where: {
          id: orderId,
          status: 'OPEN',
          payments: { none: {} },
          ...(options.declineIncoming ? { acceptance: 'PENDING' } : {}),
        },
        data: {
          status: 'CANCELLED',
          cancelReason: reason ?? null,
          cancelledAt: new Date(),
          cancelledById: userId,
          cancelSource: options.source,
          ...(options.declineIncoming ? { acceptance: 'REJECTED' } : {}),
        },
      });
      if (flipped.count === 0) {
        throw new ConflictException(
          'This order was just paid or changed - refresh and check it',
        );
      }
      await tx.kot.updateMany({
        where: {
          orderId,
          status: { notIn: ['SERVED', 'CANCELLED', 'REJECTED'] },
        },
        data: { status: 'CANCELLED' },
      });
      await tx.kotItem.updateMany({
        where: {
          kot: { orderId },
          status: { notIn: ['SERVED', 'CANCELLED'] },
        },
        data: { status: 'CANCELLED' },
      });
      await this.releaseTableIfIdle(tx, order.tableId, orderId);
    });

    this.emitOrderWithdrawn(branchId, orderId, order.tableId);

    await this.audit.record({
      userId,
      action: options.declineIncoming ? 'order.declined' : 'order.cancelled',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: order.orderNumber,
        tableId: order.tableId,
        type: order.type,
        source: options.source,
        reason: reason ?? null,
        kitchenStarted: alreadyStarted,
        ticketStatuses: statuses,
        total: order.totalAmount.toString(),
      },
    });
    void this.webhooks.emitForBranch(branchId, 'order.cancelled', {
      orderId,
      orderNumber: order.orderNumber,
      type: order.type,
    });

    return this.getOrder(branchId, orderId);
  }

  private emitOrderWithdrawn(
    branchId: string,
    orderId: string,
    tableId: string | null,
  ) {
    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: orderId,
      status: 'CANCELLED',
    });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    if (tableId) {
      this.realtime.emitToBranch(branchId, 'table.updated', { id: tableId });
    }
  }

  private async recomputeTotals(tx: Prisma.TransactionClient, orderId: string) {
    const items = await tx.orderItem.findMany({ where: { orderId } });
    const totals = computeOrderTotals(
      items.map((item) =>
        priceLine({
          quantity: item.quantity,
          unitPriceInclusive: Number(item.lineTotal) / item.quantity,
          taxRatePercent: Number(item.taxRateSnapshot),
        }),
      ),
    );
    await tx.order.update({
      where: { id: orderId },
      data: {
        subtotal: totals.subtotal,
        taxAmount: totals.taxAmount,
        totalAmount: totals.subtotal,
      },
    });
  }

  private async editableOrder(branchId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true, payments: { select: { id: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'OPEN') {
      throw new BadRequestException(
        order.status === 'PAID'
          ? 'This bill is paid and cannot be edited - use Refund to correct it'
          : 'Only an open bill can be edited',
      );
    }
    this.assertNoPayments(order);
    return order;
  }

  // Once a part-payment is on a bill its figures are fixed (see resolveBill),
  // so lines can no longer be added, changed or removed under it.
  private assertNoPayments(order: { payments: unknown[] }) {
    if (order.payments.length > 0) {
      throw new ConflictException(
        'A payment has already been taken on this bill - settle the balance, or refund, before changing the items',
      );
    }
  }

  // Header corrections on an open bill. Moving to another table keeps the
  // order (and its tickets) intact and fixes both tables' status together.
  async updateOrder(
    branchId: string,
    orderId: string,
    userId: string,
    dto: UpdateOrderDto,
  ) {
    const order = await this.editableOrder(branchId, orderId);

    if (dto.customerId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: dto.customerId, branchId },
        select: { id: true },
      });
      if (!customer) throw new BadRequestException('Customer not found');
    }

    const moving = dto.tableId && dto.tableId !== order.tableId;
    if (moving) {
      if (order.type !== 'DINE_IN') {
        throw new BadRequestException('Only dine-in bills have a table');
      }
      const target = await this.prisma.table.findFirst({
        where: { id: dto.tableId, floor: { branchId } },
      });
      if (!target) throw new BadRequestException('Table not found');
      if (target.status === 'OUT_OF_SERVICE') {
        throw new BadRequestException('That table is out of service');
      }
      const occupant = await this.prisma.order.findFirst({
        where: { tableId: target.id, status: 'OPEN', id: { not: orderId } },
        select: { orderNumber: true },
      });
      if (occupant) {
        throw new ConflictException(
          `That table already has open bill #${occupant.orderNumber} - merge the bills instead`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, orderId);
      await tx.order.update({
        where: { id: orderId },
        data: {
          ...(moving ? { tableId: dto.tableId } : {}),
          ...(dto.guestName !== undefined ? { guestName: dto.guestName } : {}),
          ...(dto.guestCount !== undefined
            ? { guestCount: dto.guestCount }
            : {}),
          ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
          ...(dto.customerId !== undefined
            ? { customerId: dto.customerId }
            : {}),
        },
      });
      if (moving) {
        await tx.table.update({
          where: { id: dto.tableId },
          data: { status: 'OCCUPIED', statusSince: new Date() },
        });
        await this.releaseTableIfIdle(tx, order.tableId, orderId);
      }
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    if (moving) {
      for (const id of [order.tableId, dto.tableId]) {
        if (id) this.realtime.emitToBranch(branchId, 'table.updated', { id });
      }
    }
    await this.audit.record({
      userId,
      action: moving ? 'order.table_changed' : 'order.edited',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: order.orderNumber,
        changes: dto as unknown as Prisma.InputJsonValue,
        fromTableId: order.tableId,
      },
    });
    return this.getOrder(branchId, orderId);
  }

  // The kitchen must not lose track of food it is already making, so a line
  // can only be lowered/removed while its ticket is still queued.
  private async assertLineNotStarted(
    tx: Prisma.TransactionClient,
    itemId: string,
  ) {
    const started = await tx.kotItem.findFirst({
      where: {
        orderItemId: itemId,
        OR: [
          { status: { in: ['PREPARING', 'READY', 'SERVED'] } },
          { kot: { status: { in: ['PREPARING', 'READY', 'SERVED'] } } },
        ],
      },
    });
    if (started) {
      throw new ConflictException(
        'The kitchen has already started this item - it can no longer be changed here',
      );
    }
  }

  async updateOrderItem(
    branchId: string,
    orderId: string,
    itemId: string,
    userId: string,
    dto: UpdateOrderItemDto,
  ) {
    const order = await this.editableOrder(branchId, orderId);
    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Item not found on this bill');
    if (dto.quantity > item.quantity) {
      throw new BadRequestException(
        'To order more, add the item again so the kitchen gets a new ticket',
      );
    }
    if (dto.quantity === item.quantity) return this.getOrder(branchId, orderId);

    await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, orderId);
      await this.assertLineNotStarted(tx, itemId);
      const unit = Number(item.lineTotal) / item.quantity;
      await tx.orderItem.update({
        where: { id: itemId },
        data: {
          quantity: dto.quantity,
          lineTotal: round2(unit * dto.quantity),
        },
      });
      await this.recomputeTotals(tx, orderId);
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    await this.audit.record({
      userId,
      action: 'order.item_changed',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: order.orderNumber,
        item: item.nameSnapshot,
        from: item.quantity,
        to: dto.quantity,
        reason: dto.reason ?? null,
      },
    });
    return this.getOrder(branchId, orderId);
  }

  async removeOrderItem(
    branchId: string,
    orderId: string,
    itemId: string,
    userId: string,
    reason: string,
  ) {
    const order = await this.editableOrder(branchId, orderId);
    const item = order.items.find((i) => i.id === itemId);
    if (!item) throw new NotFoundException('Item not found on this bill');
    if (order.items.length === 1) {
      throw new BadRequestException(
        'This is the only item - cancel the order instead',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, orderId);
      await this.assertLineNotStarted(tx, itemId);
      await tx.orderItem.delete({ where: { id: itemId } });
      // A ticket left with nothing on it is cancelled, not left dangling.
      const empty = await tx.kot.findMany({
        where: { orderId, items: { none: {} }, status: { not: 'CANCELLED' } },
        select: { id: true },
      });
      if (empty.length > 0) {
        await tx.kot.updateMany({
          where: { id: { in: empty.map((k) => k.id) } },
          data: { status: 'CANCELLED' },
        });
      }
      await this.recomputeTotals(tx, orderId);
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });
    this.realtime.emitToBranch(branchId, 'kot.updated', { orderId });
    await this.audit.record({
      userId,
      action: 'order.item_removed',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: order.orderNumber,
        item: item.nameSnapshot,
        quantity: item.quantity,
        lineTotal: item.lineTotal.toString(),
        reason,
      },
    });
    return this.getOrder(branchId, orderId);
  }

  async previewDiscount(
    branchId: string,
    orderId: string,
    couponCode?: string,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId, status: 'OPEN' },
      include: { items: true },
    });
    if (!order) throw new NotFoundException('Open order not found');
    const subtotal = round2(
      order.items.reduce((sum, i) => sum + Number(i.lineTotal), 0),
    );
    const d = await this.marketing.resolveCheckoutDiscount(
      branchId,
      subtotal,
      couponCode,
    );
    return {
      amount: d.amount,
      couponCode: d.couponCode ?? null,
      promotionName: d.promotionName ?? null,
    };
  }

  // Everything that decides what a bill comes to, from the order as it stands
  // plus what the cashier entered. Once a payment has been taken the figures
  // are locked to what was stored then (a later round of payments must settle
  // the same bill), and further adjustments are refused rather than ignored.
  private async resolveBill(
    branchId: string,
    order: Prisma.OrderGetPayload<{
      include: { items: true; payments: true; customer: true };
    }>,
    adj: BillPreviewDto,
    customerId: string | null,
    /**
     * Inside a checkout transaction the branch and coupon lookups must NOT open a second pool connection (the
     * transaction already holds one; concurrent checkouts then deadlock on a full pool). The caller passes what it
     * resolved before the transaction began.
     */
    preResolved?: {
      branch: Prisma.BranchGetPayload<{ include: { restaurant: true } }>;
      auto: Awaited<ReturnType<MarketingService['resolveCheckoutDiscount']>>;
    },
  ) {
    const paid = round2(
      order.payments.reduce((sum, p) => sum + Number(p.amount), 0),
    );
    const locked = order.payments.length > 0;
    const asked =
      (adj.discountPercent ?? 0) > 0 ||
      (adj.discountFlat ?? 0) > 0 ||
      (adj.tipAmount ?? 0) > 0 ||
      (adj.loyaltyPointsToRedeem ?? 0) > 0 ||
      !!adj.couponCode;

    if (locked) {
      if (asked) {
        throw new BadRequestException(
          'Discount, tip and loyalty points are locked once a payment has been taken on this bill',
        );
      }
      const bill: Bill = {
        subtotal: Number(order.subtotal),
        discountAmount: Number(order.discountAmount),
        discountPercent: discountPercentOf(
          Number(order.subtotal),
          Number(order.discountAmount),
        ),
        taxAmount: Number(order.taxAmount),
        loyaltyDiscountAmount: Number(order.loyaltyDiscountAmount),
        tipAmount: Number(order.tipAmount),
        deliveryFee: Number(order.deliveryFee),
        totalDue: Number(order.totalAmount),
      };
      return {
        bill,
        locked,
        paid,
        auto: { amount: 0 } as {
          amount: number;
          couponId?: string;
          couponCode?: string | null;
          promotionName?: string | null;
        },
        pointsToRedeem: order.loyaltyPointsRedeemed,
      };
    }

    const branch =
      preResolved?.branch ??
      (await this.prisma.branch.findUniqueOrThrow({
        where: { id: branchId },
        include: { restaurant: true },
      }));
    const lines = order.items.map((item) =>
      priceLine({
        quantity: item.quantity,
        unitPriceInclusive: Number(item.lineTotal) / item.quantity,
        taxRatePercent: Number(item.taxRateSnapshot),
      }),
    );
    // Coupon / happy-hour discount, worked out on the bill's own subtotal and
    // added to any manual discount. A bad coupon code throws here, before
    // anything is charged.
    const auto =
      preResolved?.auto ??
      (await this.marketing.resolveCheckoutDiscount(
        branchId,
        round2(lines.reduce((sum, l) => sum + l.lineTotal, 0)),
        adj.couponCode,
      ));
    // Points a guest asked to use when ordering online apply here unless staff
    // choose otherwise; they are capped at the balance so an out-of-date
    // request can never block taking payment.
    const requestedPoints =
      adj.loyaltyPointsToRedeem ??
      Math.min(order.requestedRedeemPoints, order.customer?.loyaltyPoints ?? 0);
    if (requestedPoints > 0 && !customerId) {
      throw new BadRequestException(
        'Cannot redeem loyalty points without a customer on the order',
      );
    }
    const pointValue = Number(branch.restaurant.loyaltyPointValue);
    const beforeLoyalty = computeBill({
      lines,
      discountPercent: adj.discountPercent,
      discountFlat: adj.discountFlat,
      autoDiscount: auto.amount,
      loyaltyDiscountRequested: 0,
      tip: adj.tipAmount,
      deliveryFee: Number(order.deliveryFee),
    });
    // computeBill caps the *currency* discount, but the caller then debits the
    // raw point count. Cap the points themselves to what the bill is worth so
    // a ₹100 bill cannot burn 1,000 points for a ₹100 discount.
    const pointsToRedeem = affordableLoyaltyPoints(
      beforeLoyalty.totalDue,
      pointValue,
      requestedPoints,
    );
    const bill = computeBill({
      lines,
      discountPercent: adj.discountPercent,
      discountFlat: adj.discountFlat,
      autoDiscount: auto.amount,
      loyaltyDiscountRequested: pointsToRedeem * pointValue,
      tip: adj.tipAmount,
      deliveryFee: Number(order.deliveryFee),
    });
    return { bill, locked, paid, auto, pointsToRedeem, branch };
  }

  // The figures a bill would settle at right now - what the Print Bill button
  // and the payment summary show. Read-only: nothing is saved, no status
  // changes, so it can be run any number of times.
  async previewBill(branchId: string, orderId: string, adj: BillPreviewDto) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true, payments: true, customer: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === 'CANCELLED') {
      throw new BadRequestException('This order was cancelled');
    }
    if (order.status === 'PAID') {
      const total = Number(order.totalAmount);
      return {
        locked: true,
        status: order.status,
        subtotal: Number(order.subtotal),
        discountAmount: Number(order.discountAmount),
        discountPercent: discountPercentOf(
          Number(order.subtotal),
          Number(order.discountAmount),
        ),
        discountType: order.discountType,
        discountValue: order.discountValue ? Number(order.discountValue) : null,
        couponCode: order.couponCode,
        promotionName: order.promotionName,
        taxAmount: Number(order.taxAmount),
        loyaltyPointsRedeemed: order.loyaltyPointsRedeemed,
        loyaltyDiscountAmount: Number(order.loyaltyDiscountAmount),
        tipAmount: Number(order.tipAmount),
        deliveryFee: Number(order.deliveryFee),
        totalDue: total,
        amountPaid: total,
        balanceDue: 0,
      };
    }
    const customerId = order.customerId;
    const { bill, locked, paid, auto, pointsToRedeem } = await this.resolveBill(
      branchId,
      order,
      adj,
      customerId,
    );
    const entry = locked
      ? order.discountType
        ? {
            type: order.discountType,
            value: Number(order.discountValue ?? 0),
          }
        : null
      : manualDiscountEntry(adj.discountPercent ?? 0, adj.discountFlat ?? 0);
    return {
      locked,
      status: order.status,
      ...bill,
      discountType: entry?.type ?? null,
      discountValue: entry?.value ?? null,
      couponCode: locked ? order.couponCode : (auto.couponCode ?? null),
      promotionName: locked
        ? order.promotionName
        : (auto.promotionName ?? null),
      loyaltyPointsRedeemed:
        bill.loyaltyDiscountAmount > 0 ? pointsToRedeem : 0,
      amountPaid: paid,
      balanceDue: Math.max(round2(bill.totalDue - paid), 0),
    };
  }

  // Receipt data plus the numbers to print for it. A paid order prints what
  // was stored; an open one prints the bill as previewed, marked provisional,
  // so the paper always matches what Complete Payment will charge.
  async getBillForPrint(
    branchId: string,
    orderId: string,
    adj: BillPreviewDto,
  ) {
    const [order, view] = await Promise.all([
      this.getReceiptData(branchId, orderId),
      this.previewBill(branchId, orderId, adj),
    ]);
    const open = order.status !== 'PAID';
    return {
      order,
      overrides: {
        subtotal: view.subtotal,
        discountAmount: view.discountAmount,
        discountPercent: view.discountPercent,
        taxAmount: view.taxAmount,
        tipAmount: view.tipAmount,
        deliveryFee: view.deliveryFee,
        loyaltyPointsRedeemed: view.loyaltyPointsRedeemed,
        loyaltyDiscountAmount: view.loyaltyDiscountAmount,
        totalAmount: view.totalDue,
        amountPaid: view.amountPaid,
        balanceDue: view.balanceDue,
        isProvisional: open,
      },
    };
  }

  async recordBillPrinted(
    branchId: string,
    orderId: string,
    userId: string,
    channel: 'PRINT' | 'QR_SHARE' = 'PRINT',
  ) {
    await this.audit.record({
      userId,
      action: 'order.bill_printed',
      entity: 'Order',
      entityId: orderId,
      metadata: { branchId, channel },
    });
  }

  async checkout(
    branchId: string,
    orderId: string,
    userId: string,
    dto: CheckoutDto,
    mayExceedDiscountCap = false,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
      include: { items: true, customer: true, payments: true },
    });
    if (!order) throw new NotFoundException('Order not found');

    // A retry of an attempt that already went through gets that result back.
    if (dto.requestId) {
      const replay = order.payments.some(
        (p) => p.clientRequestId === dto.requestId,
      );
      if (replay) return this.checkoutResult(branchId, orderId);
    }
    if (order.status !== 'OPEN') {
      throw new BadRequestException('Order is not open for checkout');
    }
    // Accepting is a separate decision from paying: an incoming order nobody
    // has accepted yet cannot be settled.
    if (order.acceptance === 'PENDING') {
      throw new ConflictException(
        'This order has not been accepted yet - accept it before taking payment',
      );
    }

    const branch = await this.prisma.branch.findUniqueOrThrow({
      where: { id: branchId },
      include: { restaurant: true },
    });
    const loyaltyEarnPerCurrency = branch.restaurant.loyaltyEarnPerCurrency;

    // A customer can be attached at billing time instead of when the order
    // was opened — walk-ins don't need a name up front, staff can add one
    // once the guest is ready to pay. Falls back to whatever was already on
    // the order (e.g. attached via QR order or set at cart time).
    let effectiveCustomerId = order.customerId;
    if (!effectiveCustomerId && dto.customerId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: dto.customerId, branchId },
      });
      if (!customer) throw new BadRequestException('Customer not found');
      effectiveCustomerId = customer.id;
    }

    const firstBill = await this.resolveBill(
      branchId,
      order,
      dto,
      effectiveCustomerId,
    );
    let { bill, locked, paid, auto, pointsToRedeem } = firstBill;
    const preSubtotal = round2(
      order.items.reduce((sum, i) => sum + Number(i.lineTotal), 0),
    );
    let balance = round2(bill.totalDue - paid);
    let paidAlready = paid;
    const entry = manualDiscountEntry(
      dto.discountPercent ?? 0,
      dto.discountFlat ?? 0,
    );
    // Only the first payment fixes the discount; later part-payments reuse it.
    if (!locked) {
      assertManualDiscountAllowed({
        subtotal: bill.subtotal,
        discountPercent: dto.discountPercent,
        discountFlat: dto.discountFlat,
        maxPercent: Number(branch.restaurant.maxManualDiscountPercent),
        requireReason: branch.restaurant.requireDiscountReason,
        reason: dto.discountReason,
        mayExceedCap: mayExceedDiscountCap,
      });
    }

    let stockSkipped: { menuItemId: string; name: string; reason: string }[] =
      [];
    let settlement!: ReturnType<typeof settlePayments>;
    let replayedInTx = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        // Serialize checkouts for this bill. A partial payment deliberately
        // leaves the order OPEN, so `status:'OPEN'` alone is not a concurrency
        // guard: without the row lock two tills can both validate against the
        // same stale `paid` amount and overpay the bill.
        await tx.order.update({
          where: { id: orderId },
          data: { updatedAt: new Date() },
        });
        // Re-read the whole bill after the lock: the earlier read can observe a
        // different committed state than the payments (READ COMMITTED), and a
        // concurrent discount change must not leave a stale total in `bill`.
        const freshOrder = await tx.order.findFirst({
          where: { id: orderId, branchId },
          include: { items: true, payments: true, customer: true },
        });
        if (!freshOrder) throw new NotFoundException('Order not found');
        // The coupon and branch lookups were done before the transaction (see resolveBill). They depend on the
        // bill's subtotal, so if items were added or removed in between, ask the cashier to retry.
        if (
          round2(
            freshOrder.items.reduce((sum, i) => sum + Number(i.lineTotal), 0),
          ) !== preSubtotal
        ) {
          throw new ConflictException(
            'The bill changed while you were checking out. Refresh and retry.',
          );
        }
        ({ bill, locked, paid, auto, pointsToRedeem } = await this.resolveBill(
          branchId,
          freshOrder,
          dto,
          effectiveCustomerId,
          firstBill.branch
            ? {
                branch: firstBill.branch,
                auto: firstBill.auto,
              }
            : undefined,
        ));
        balance = round2(bill.totalDue - paid);
        const freshPayments = freshOrder.payments as Array<{
          amount: Prisma.Decimal;
          clientRequestId: string | null;
        }>;
        // The first read happened before the row lock. A concurrent copy of
        // the SAME request may have committed in between; that is a replay,
        // not a conflict, and must return its normal replay result.
        if (
          dto.requestId &&
          freshPayments.some((p) => p.clientRequestId === dto.requestId)
        ) {
          replayedInTx = true;
          return;
        }
        if (!locked && freshPayments.length > 0) {
          throw new ConflictException(
            'The bill was paid by another request while you were checking out. Refresh and retry.',
          );
        }
        paidAlready = round2(
          freshPayments.reduce((sum, p) => sum + Number(p.amount), 0),
        );
        balance = round2(bill.totalDue - paidAlready);
        let actualPointsRedeemed = order.loyaltyPointsRedeemed;
        let loyaltyDiscountAmount = Number(order.loyaltyDiscountAmount);

        if (!locked) {
          loyaltyDiscountAmount = 0;
          actualPointsRedeemed = 0;
          if (auto.couponId) {
            await this.marketing.redeemCoupon(tx, auto.couponId);
          }
          if (pointsToRedeem > 0 && effectiveCustomerId) {
            const customer = await tx.customer.findUniqueOrThrow({
              where: { id: effectiveCustomerId },
            });
            if (customer.loyaltyPoints < pointsToRedeem) {
              throw new BadRequestException(
                `Customer only has ${customer.loyaltyPoints} loyalty points available`,
              );
            }
            actualPointsRedeemed = pointsToRedeem;
            loyaltyDiscountAmount = bill.loyaltyDiscountAmount;
            // Guarded atomic decrement, not a read-then-write `set`: two
            // concurrent checkouts redeeming points for the same customer
            // could otherwise both read the same stale balance and one
            // redemption would be silently lost. The `loyaltyPoints: { gte }`
            // guard only lets the update through if the balance is still
            // sufficient at update time.
            const redeemResult = await tx.customer.updateMany({
              where: {
                id: effectiveCustomerId,
                loyaltyPoints: { gte: pointsToRedeem },
              },
              data: { loyaltyPoints: { decrement: pointsToRedeem } },
            });
            if (redeemResult.count === 0) {
              throw new BadRequestException(
                'Customer loyalty balance changed — please retry checkout',
              );
            }
            await this.referrals.recordOrderPoints(tx, {
              branchId,
              customerId: effectiveCustomerId,
              orderId,
              earned: 0,
              redeemed: pointsToRedeem,
            });
          }
        }

        const manualTotal = round2(
          dto.payments.reduce((sum, p) => sum + p.amount, 0),
        );
        let giftCardApplied = 0;
        if (dto.giftCardCode) {
          const remainingAfterManual = round2(balance - manualTotal);
          if (remainingAfterManual > 0) {
            const result = await this.giftCards.debit(
              tx,
              branchId,
              dto.giftCardCode,
              remainingAfterManual,
            );
            giftCardApplied = result.amountApplied;
            await tx.giftCardRedemption.create({
              data: {
                giftCardId: result.giftCardId,
                orderId,
                amount: giftCardApplied,
              },
            });
          }
        }

        settlement = settlePayments({
          balance,
          payments: dto.payments,
          giftCardApplied,
          allowPartial: dto.allowPartial,
        });

        // Store credit is tender just like a gift card: debit the wallet for
        // the amount actually applied (after cash over-tender is normalised)
        // inside this same transaction. Without this the order went PAID with
        // a STORE_CREDIT row while the customer kept their money.
        const storeCreditAmount = round2(
          settlement.payments
            .filter((p) => p.method === 'STORE_CREDIT')
            .reduce((sum, p) => sum + p.amount, 0),
        );
        if (storeCreditAmount > 0) {
          await this.debitStoreCredit(tx, {
            branchId,
            customerId: freshOrder.customerId ?? effectiveCustomerId,
            amount: storeCreditAmount,
          });
        }

        const paymentRows = settlement.payments.map((p, i) => ({
          method: p.method as never,
          amount: p.amount,
          tendered: p.tendered,
          changeGiven: p.changeGiven,
          reference: p.reference,
          createdById: userId,
          clientRequestId: i === 0 ? (dto.requestId ?? null) : null,
        }));
        if (giftCardApplied > 0) {
          paymentRows.push({
            method: 'GIFT_CARD' as never,
            amount: giftCardApplied,
            tendered: null,
            changeGiven: null,
            reference: dto.giftCardCode,
            createdById: userId,
            clientRequestId:
              paymentRows.length === 0 ? (dto.requestId ?? null) : null,
          });
        }

        // The bill's figures are fixed by the first payment, whether or not
        // it settles the bill.
        const lockedFigures = locked
          ? {}
          : {
              ...(effectiveCustomerId && !order.customerId
                ? { customerId: effectiveCustomerId }
                : {}),
              discountAmount: bill.discountAmount,
              discountType: entry?.type ?? null,
              discountValue: entry?.value ?? null,
              discountReason: entry
                ? (dto.discountReason?.trim() ?? null)
                : null,
              taxAmount: bill.taxAmount,
              couponCode: auto.couponCode ?? null,
              promotionName: auto.promotionName ?? null,
              loyaltyPointsRedeemed: actualPointsRedeemed,
              loyaltyDiscountAmount,
              tipAmount: bill.tipAmount,
              totalAmount: bill.totalDue,
            };

        if (!settlement.fullyPaid) {
          await tx.order.update({
            where: { id: orderId, status: 'OPEN' },
            data: { ...lockedFigures, payments: { create: paymentRows } },
          });
          return;
        }

        // Stock moves exactly once, in this same transaction as the
        // OPEN->PAID update below (a losing concurrent checkout rolls its
        // deduction back). Shortages never block the sale; unmapped tracked
        // items are reported after commit instead of being skipped silently.
        const deduction = await this.inventory.deductForOrder(
          tx,
          branchId,
          userId,
          orderId,
          order.items.map((item) => ({
            menuItemId: item.menuItemId,
            quantity: item.quantity,
          })),
        );
        stockSkipped = deduction.skipped;

        await this.releaseTableIfIdle(tx, order.tableId, orderId);

        // Loyalty earn on net spend (excluding tip), only once the sale is
        // actually paid — an atomic increment (race-free by construction, no
        // read-then-write window) rather than a computed `set`.
        if (effectiveCustomerId) {
          const netSpend = round2(
            bill.subtotal - bill.discountAmount - loyaltyDiscountAmount,
          );
          const pointsEarned = Math.floor(netSpend / loyaltyEarnPerCurrency);
          if (pointsEarned > 0) {
            await tx.customer.update({
              where: { id: effectiveCustomerId },
              data: { loyaltyPoints: { increment: pointsEarned } },
            });
            await this.referrals.recordOrderPoints(tx, {
              branchId,
              customerId: effectiveCustomerId,
              orderId,
              earned: pointsEarned,
              redeemed: 0,
            });
          }
          // First paid purchase of a referred customer: pays both sides, once.
          await this.referrals.onOrderPaid(tx, {
            id: orderId,
            branchId,
            customerId: effectiveCustomerId,
            totalAmount: bill.totalDue,
            foodValue: bill.subtotal,
          });
        }

        // `status: 'OPEN'` in the where clause is the actual concurrency
        // guard: the initial status check above ran outside this
        // transaction, so two simultaneous checkout requests for the same
        // order could otherwise both pass it and both reach here, producing
        // two payment rows, a double inventory deduction and double loyalty
        // points. This update only succeeds if the row is still OPEN at
        // commit time; Prisma throws P2025 (caught below) for the loser, and
        // the whole transaction — including the gift card debit and loyalty
        // changes already applied above — rolls back with it.
        await tx.order.update({
          where: { id: orderId, status: 'OPEN' },
          data: {
            ...lockedFigures,
            status: 'PAID',
            billedAt: new Date(),
            payments: { create: paymentRows },
          },
        });
        // Spain VERI*FACTU: the sale's fiscal record is written in this same transaction, so a sale
        // is never paid without it (and a failure to produce it rolls the payment back).
        await this.verifactu.recordPaidOrder(tx, orderId);
        // Greece myDATA (AADE): same transaction, same guarantee. A no-op unless
        // myDATA is enabled for this deployment (see MyDataService.isEnabled).
        await this.mydata.recordPaidOrder(tx, orderId);
        // Germany KassenSichV (TSE): same transaction, same guarantee. The
        // service is a no-op unless it is enabled AND the branch country is DE,
        // so a German branch can never be fiscalised with Greek/Indian rules.
        await this.fiskaltrustDe.recordPaidOrder(tx, orderId);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2025') {
          throw new ConflictException(
            'This order was already checked out by another request.',
          );
        }
        // Same requestId arrived twice at once: the second is a replay.
        if (err.code === 'P2002' && dto.requestId) {
          return this.checkoutResult(branchId, orderId);
        }
      }
      throw err;
    }
    if (replayedInTx) return this.checkoutResult(branchId, orderId);

    const updated = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { payments: true, table: true },
    });

    if (stockSkipped.length > 0) {
      this.logger.warn(
        `Order ${updated.orderNumber}: no stock deducted for ${stockSkipped
          .map((s) => `${s.name} (${s.reason})`)
          .join(', ')}`,
      );
      await this.audit.record({
        userId,
        action: 'inventory.deduction_skipped',
        entity: 'Order',
        entityId: orderId,
        metadata: { orderNumber: updated.orderNumber, items: stockSkipped },
      });
    }

    await this.audit.record({
      userId,
      action: settlement.fullyPaid
        ? 'order.paid'
        : 'order.partial_payment_recorded',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: updated.orderNumber,
        amountDue: bill.totalDue,
        paidNow: settlement.paidNow,
        balanceAfter: settlement.balanceAfter,
        changeDue: settlement.changeDue,
        methods: settlement.payments.map((p) => `${p.method}:${p.amount}`),
      },
    });

    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: updated.id,
      ...(settlement.fullyPaid
        ? { status: 'PAID' }
        : { balanceDue: settlement.balanceAfter }),
    });
    if (settlement.fullyPaid) {
      if (order.tableId) {
        this.realtime.emitToBranch(branchId, 'table.updated', {
          id: order.tableId,
        });
      }
      void this.webhooks.emitForBranch(branchId, 'order.paid', {
        orderId: updated.id,
        orderNumber: updated.orderNumber,
        type: updated.type,
        total: Number(updated.totalAmount),
        tip: Number(updated.tipAmount),
        discount: Number(updated.discountAmount),
        couponCode: updated.couponCode,
        payments: updated.payments.map((p) => ({
          method: p.method,
          amount: Number(p.amount),
        })),
      });
    }
    return {
      ...updated,
      settlement: {
        amountDue: bill.totalDue,
        amountPaid: round2(paidAlready + settlement.paidNow),
        balanceDue: settlement.balanceAfter,
        changeDue: settlement.changeDue,
        fullyPaid: settlement.fullyPaid,
      },
    };
  }

  // Current settlement state of an order, for answering a replayed request.
  private async checkoutResult(branchId: string, orderId: string) {
    const updated = await this.prisma.order.findFirstOrThrow({
      where: { id: orderId, branchId },
      include: { payments: true, table: true },
    });
    const amountPaid = round2(
      updated.payments.reduce((sum, p) => sum + Number(p.amount), 0),
    );
    const total = Number(updated.totalAmount);
    return {
      ...updated,
      settlement: {
        amountDue: total,
        amountPaid,
        balanceDue:
          updated.status === 'PAID'
            ? 0
            : Math.max(round2(total - amountPaid), 0),
        changeDue: round2(
          updated.payments.reduce(
            (sum, p) => sum + Number(p.changeGiven ?? 0),
            0,
          ),
        ),
        fullyPaid: updated.status === 'PAID',
      },
    };
  }

  /**
   * Points earned and redeemed on an order follow the money. A full refund
   * returns every point; a partial refund returns the proportion that was
   * refunded. Reversals are prorated against the *cumulative* refunded amount
   * in integer cents, so several partial refunds cannot each round up to more
   * than the original earn. Each ledger row is keyed by refund id so a replay
   * is a no-op, and an uncollectable reversal is recorded as pending instead of
   * failing the monetary refund (the points may already have been spent).
   */
  private async reverseRefundPoints(
    tx: Prisma.TransactionClient,
    a: {
      branchId: string;
      orderId: string;
      customerId: string | null;
      refundId: string;
      refundAmount: number;
      totalAmount: number;
      /** Portion of the bill paid with money (total minus loyalty tender). */
      moneyPaid: number;
      alreadyRefunded: number;
      pointsRedeemed: number;
    },
  ) {
    const [earn, redeem, prior] = await Promise.all([
      tx.pointsLedger.findUnique({
        where: { idempotencyKey: `earn:${a.orderId}` },
      }),
      tx.pointsLedger.findUnique({
        where: { idempotencyKey: `redeem:${a.orderId}` },
      }),
      tx.pointsLedger.findMany({
        where: {
          orderId: a.orderId,
          reason: {
            in: [
              'REFUND_EARN_REVERSAL',
              'REFUND_EARN_REVERSAL_PENDING',
              'REFUND_REDEEM_RESTORATION',
            ],
          },
        },
        select: { reason: true, delta: true },
      }),
    ]);
    const earned = Math.max(earn?.delta ?? 0, 0);
    const redeemed = Math.max(a.pointsRedeemed, -(redeem?.delta ?? 0));
    if (!earned && !redeemed) return;
    // A detached ledger entry still belongs to the deleted customer. Only
    // legacy redemptions without a ledger entry use the order's customer.
    const earnCustomer = earn?.customerId ?? null;
    const redeemCustomer = redeem ? redeem.customerId : a.customerId;
    if (!earnCustomer && !redeemCustomer) return;

    const priorReversedEarn = prior
      .filter((r) =>
        ['REFUND_EARN_REVERSAL', 'REFUND_EARN_REVERSAL_PENDING'].includes(
          r.reason,
        ),
      )
      .reduce((n, r) => n - r.delta, 0);
    const priorRestoredRedeem = prior
      .filter((r) => r.reason === 'REFUND_REDEEM_RESTORATION')
      .reduce((n, r) => n + r.delta, 0);
    const totalCents = Math.round(a.totalAmount * 100);
    const refundedCents = Math.round(
      (a.alreadyRefunded + a.refundAmount) * 100,
    );
    const share = totalCents <= 0 ? 1 : Math.min(1, refundedCents / totalCents);
    // Redeemed points are returned in proportion to the money actually
    // refunded, relative to the money originally paid. Using totalAmount here
    // would leave some points unreturned after the money portion is fully
    // refunded (e.g. 60 money + 40 points on a 100 bill).
    const moneyCents = Math.round(Math.max(0, a.moneyPaid) * 100);
    const redeemShare =
      moneyCents <= 0 ? 0 : Math.min(1, refundedCents / moneyCents);
    const reverseEarn = Math.max(
      0,
      Math.floor(earned * share) - priorReversedEarn,
    );
    const restoreRedeem = Math.max(
      0,
      Math.floor(redeemed * redeemShare) - priorRestoredRedeem,
    );
    if (!reverseEarn && !restoreRedeem) return;

    const balances = new Map<string, number>();
    const balanceFor = async (id: string) => {
      if (!balances.has(id)) {
        const c = await tx.customer.findUnique({
          where: { id },
          select: { loyaltyPoints: true },
        });
        balances.set(id, c ? Number(c.loyaltyPoints) : NaN);
      }
      return balances.get(id) as number;
    };
    const credit = async (id: string | null, amount: number) => {
      if (!id || amount <= 0) return;
      const bal = await balanceFor(id);
      if (Number.isNaN(bal)) return;
      await tx.customer.update({
        where: { id },
        data: { loyaltyPoints: { increment: amount } },
      });
      balances.set(id, bal + amount);
    };
    const debit = async (id: string | null, amount: number) => {
      if (!id || amount <= 0) return 0;
      const bal = await balanceFor(id);
      if (Number.isNaN(bal)) return 0;
      const taken = Math.min(amount, Math.max(0, bal));
      if (taken > 0) {
        await tx.customer.update({
          where: { id },
          data: { loyaltyPoints: { decrement: taken } },
        });
        balances.set(id, bal - taken);
      }
      return taken;
    };

    // Credit restored points first: if the same customer earned and redeemed
    // on this order, the restoration can cover the earn reversal.
    await credit(redeemCustomer, restoreRedeem);
    const collected = await debit(earnCustomer, reverseEarn);
    const shortfall = reverseEarn - collected;

    const rows: Prisma.PointsLedgerCreateManyInput[] = [];
    if (earnCustomer && collected > 0) {
      rows.push({
        branchId: a.branchId,
        customerId: earnCustomer,
        delta: -collected,
        reason: 'REFUND_EARN_REVERSAL',
        orderId: a.orderId,
        idempotencyKey: `refund:${a.refundId}:earn`,
      });
    }
    if (earnCustomer && shortfall > 0) {
      // Records the debt without touching the balance or blocking the refund.
      rows.push({
        branchId: a.branchId,
        customerId: earnCustomer,
        delta: -shortfall,
        reason: 'REFUND_EARN_REVERSAL_PENDING',
        orderId: a.orderId,
        idempotencyKey: `refund:${a.refundId}:earn-pending`,
      });
    }
    if (redeemCustomer && restoreRedeem > 0) {
      rows.push({
        branchId: a.branchId,
        customerId: redeemCustomer,
        delta: restoreRedeem,
        reason: 'REFUND_REDEEM_RESTORATION',
        orderId: a.orderId,
        idempotencyKey: `refund:${a.refundId}:redeem`,
      });
    }
    if (rows.length) {
      await tx.pointsLedger.createMany({ data: rows, skipDuplicates: true });
    }
  }

  /**
   * Store credit is real tender: accepting it must take the money out of the
   * customer's wallet in the same transaction that records the payment. A
   * guarded updateMany closes the same race as loyalty/gift-card redemption —
   * two concurrent checkouts must not both spend the same balance.
   */
  private async debitStoreCredit(
    tx: Prisma.TransactionClient,
    args: { branchId: string; customerId: string | null; amount: number },
  ): Promise<void> {
    const amount = round2(args.amount);
    if (amount <= 0) return;
    if (!args.customerId) {
      throw new BadRequestException(
        'Store credit requires a customer on the bill',
      );
    }
    const customer = await tx.customer.findFirst({
      where: { id: args.customerId, branchId: args.branchId },
      select: { walletBalance: true },
    });
    if (!customer) {
      throw new BadRequestException('Customer not found for this branch');
    }
    const available = Number(customer.walletBalance);
    if (available < amount) {
      throw new BadRequestException(
        `Customer only has ${available} in store credit`,
      );
    }
    const result = await tx.customer.updateMany({
      where: {
        id: args.customerId,
        branchId: args.branchId,
        walletBalance: { gte: amount },
      },
      data: { walletBalance: { decrement: amount } },
    });
    if (result.count === 0) {
      throw new BadRequestException(
        'Store-credit balance changed — please retry checkout',
      );
    }
  }

  /**
   * A refund issued back to a gift card must credit EXACTLY the amount the
   * refund record says, so the books and the card balance never disagree.
   *
   * Policy:
   *  - Only value the customer actually paid with a gift card can go back to a
   *    gift card. The ceiling is (total redeemed on the order) minus (earlier
   *    GIFT_CARD refunds on the order). A bigger request is refused with a
   *    message telling the cashier to refund the rest by cash or store credit.
   *  - An order with no gift-card payment cannot be refunded to a gift card.
   *  - With several redemptions (several cards, or several visits), value is
   *    returned in redemption order: cumulative refunds fill the first
   *    redemption, then the next. The credit for this refund is the difference
   *    between the cumulative allocation after and before it, in whole cents,
   *    so the credits always sum to the refund and repeated partial refunds
   *    can never drift by a rounding cent.
   *  - Mixed tender is handled by the same ceiling: a Rs100 bill paid Rs60 by
   *    card and Rs40 cash can send at most Rs60 back to the card. The rest goes
   *    back through the cash channel.
   */
  private async creditGiftCardsForRefund(
    tx: Prisma.TransactionClient,
    args: {
      branchId: string;
      orderId: string;
      refundAmount: number;
      priorGiftCardRefunded: number;
    },
  ): Promise<void> {
    const redemptions = await tx.giftCardRedemption.findMany({
      where: { orderId: args.orderId },
      select: { giftCardId: true, amount: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const cents = (n: number) => Math.round(n * 100);
    const redeemed = redemptions.map((r) => cents(Number(r.amount)));
    const totalRedeemed = redeemed.reduce((a, b) => a + b, 0);
    if (totalRedeemed === 0) {
      throw new BadRequestException(
        'This order was not paid with a gift card, so it cannot be refunded to one. Refund it by cash or store credit instead.',
      );
    }
    const prior = cents(args.priorGiftCardRefunded);
    const now = cents(args.refundAmount);
    if (prior + now > totalRedeemed) {
      const room = Math.max(0, totalRedeemed - prior) / 100;
      throw new BadRequestException(
        `Only ${room.toFixed(2)} can still go back to a gift card on this order (that is what was paid with one). Refund the rest by cash or store credit.`,
      );
    }
    // Cumulative fill: how much of redemption i is covered once `upTo` cents
    // have been refunded to cards.
    const fill = (upTo: number) => {
      let left = upTo;
      return redeemed.map((r) => {
        const used = Math.min(r, left);
        left -= used;
        return used;
      });
    };
    const before = fill(prior);
    const after = fill(prior + now);
    // One card may hold several redemptions: merge before crediting.
    const perCard = new Map<string, number>();
    redemptions.forEach((r, i) => {
      const delta = after[i] - before[i];
      if (delta > 0)
        perCard.set(r.giftCardId, (perCard.get(r.giftCardId) ?? 0) + delta);
    });
    for (const [giftCardId, c] of perCard) {
      await this.giftCards.credit(tx, args.branchId, giftCardId, c / 100);
    }
  }

  async refund(
    branchId: string,
    orderId: string,
    userId: string,
    dto: RefundDto,
    /** A phone's event id: stored on the refund, so the same refund sent twice is refused by the unique index. */
    clientRequestId?: string,
    /** Gateway reservation being finalized: excluded from the hold total and linked atomically below. */
    excludeReservationId?: string,
  ) {
    // The REST route validates this with a schema, but other callers (the MCP tools) reach this method directly:
    // a zero or negative "refund" would be stored as a ledger entry and raise what can still be refunded.
    if (!Number.isFinite(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException('A refund must be more than zero');
    }
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, branchId },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'PAID') {
      throw new BadRequestException('Only a paid order can be refunded');
    }
    // There is no wallet to credit on a walk-in bill. Refusing here is
    // essential: otherwise the Refund row is created, the refundable balance
    // drops to zero, and the guest receives nothing but can never be paid by
    // another method.
    if (dto.method === 'STORE_CREDIT' && !order.customerId) {
      throw new BadRequestException(
        'This bill has no customer wallet to refund store credit to. Refund it by cash instead.',
      );
    }

    const refund = await this.prisma.$transaction(async (tx) => {
      // Row lock: bumping the order row here (rather than only reading it)
      // holds a Postgres row lock for the rest of this transaction, so a
      // second concurrent refund request on the same order blocks here
      // until the first commits — then its own re-read of `refunds` below
      // sees the first refund and correctly recomputes what's still
      // refundable. Without this, two simultaneous refund requests could
      // both read the same pre-refund `refundable` amount and together
      // refund more than the order was ever paid for.
      await tx.order.update({
        where: { id: orderId },
        data: { updatedAt: new Date() },
      });
      const refunds = await tx.refund.findMany({ where: { orderId } });
      const alreadyRefunded = round2(
        refunds.reduce((sum, r) => sum + Number(r.amount), 0),
      );
      // A gateway refund reserves its amount before the provider is called.
      // Standalone cash/store-credit refunds must respect that hold too, or
      // both channels can pay out while the provider call is still in flight.
      // Rows already linked to a local Refund are recorded in `refunds` above,
      // so only unlinked reservations are counted here.
      const reservations = await tx.gatewayRefund.findMany({
        where: {
          orderId,
          refundId: null,
          status: { in: ['PENDING', 'SUCCEEDED', 'NEEDS_REVIEW'] },
          ...(excludeReservationId
            ? { id: { not: excludeReservationId } }
            : {}),
        },
        select: { amountMinor: true, currency: true },
      });
      const held = round2(
        reservations.reduce(
          (sum, r) => sum + fromMinor(r.amountMinor, r.currency),
          0,
        ),
      );
      // Loyalty points are tender, not a price reduction: that part of the
      // bill was never paid in money and is restored as points below. Capping
      // money refunds to the cash/card/UPI portion prevents paying it twice.
      const moneyPaid = round2(
        Number(order.totalAmount) - Number(order.loyaltyDiscountAmount),
      );
      const refundable = round2(moneyPaid - alreadyRefunded - held);
      if (dto.amount > refundable) {
        throw new BadRequestException(
          `Cannot refund ${dto.amount} — only ${refundable} can be refunded in money on this order (loyalty points are returned as points)`,
        );
      }

      const created = await tx.refund.create({
        data: {
          orderId,
          amount: dto.amount,
          reason: dto.reason,
          method: dto.method,
          createdById: userId,
          ...(clientRequestId ? { clientRequestId } : {}),
        },
      });
      if (excludeReservationId) {
        // Consume the gateway hold in this same transaction. If the link write
        // later failed outside it, the hold would be counted twice (local
        // Refund + still-unlinked gateway row) and block future refunds.
        await tx.gatewayRefund.update({
          where: { id: excludeReservationId },
          data: { refundId: created.id },
        });
      }
      // Only a refund *back to the card* restores its balance. A cash or
      // store-credit refund pays the customer through that other channel;
      // crediting the card as well would pay them twice.
      if (dto.method === 'GIFT_CARD') {
        const priorGiftCardRefunded = round2(
          refunds
            .filter((r) => r.method === 'GIFT_CARD')
            .reduce((sum, r) => sum + Number(r.amount), 0),
        );
        await this.creditGiftCardsForRefund(tx, {
          branchId,
          orderId,
          refundAmount: dto.amount,
          priorGiftCardRefunded,
        });
      }
      await this.verifactu.recordRefund(tx, orderId, created.id, dto.amount);
      // Greece myDATA: same guarantee as the sale — money may not leave without
      // a fiscal record. A refund of a paid sale is a new document flagged
      // IsReturn/IsRefund; it references the original sale receipt.
      await this.mydata.recordRefund(
        tx,
        orderId,
        created.id,
        dto.amount,
        dto.method,
        dto.returnedItems,
      );
      // Germany KassenSichV: same guarantee. A refund of a paid sale is its own
      // receipt flagged as a return, referencing the original sale. No-op unless
      // enabled AND the branch country is DE.
      await this.fiskaltrustDe.recordRefund(
        tx,
        orderId,
        created.id,
        dto.amount,
        dto.method,
        dto.returnedItems,
      );

      await this.reverseRefundPoints(tx, {
        branchId,
        orderId,
        customerId: order.customerId,
        refundId: created.id,
        refundAmount: dto.amount,
        totalAmount: Number(order.totalAmount),
        moneyPaid,
        alreadyRefunded,
        pointsRedeemed: order.loyaltyPointsRedeemed,
      });

      // Money-only refunds never touch stock. Stock comes back only for the
      // units the staff member says were physically returned, capped at what
      // was sold minus what earlier refunds already returned, as compensating
      // REVERSAL movements (the original consumption rows stay untouched).
      if (dto.returnedItems?.length) {
        const items = await tx.orderItem.findMany({
          where: { orderId },
          include: { stockReturns: true },
        });
        const byId = new Map(items.map((i) => [i.id, i]));
        const lines: { menuItemId: string; quantity: number }[] = [];
        for (const ret of dto.returnedItems) {
          const item = byId.get(ret.orderItemId);
          if (!item) {
            throw new BadRequestException(
              'Returned item does not belong to this order',
            );
          }
          const alreadyReturned = item.stockReturns.reduce(
            (sum, r) => sum + r.quantity,
            0,
          );
          if (ret.quantity > item.quantity - alreadyReturned) {
            throw new BadRequestException(
              `Cannot return ${ret.quantity} x ${item.nameSnapshot} — only ${item.quantity - alreadyReturned} left to return`,
            );
          }
          await tx.orderItemStockReturn.create({
            data: {
              orderItemId: item.id,
              refundId: created.id,
              quantity: ret.quantity,
            },
          });
          item.stockReturns.push({ quantity: ret.quantity } as never);
          lines.push({ menuItemId: item.menuItemId, quantity: ret.quantity });
        }
        await this.inventory.restoreForReturn(
          tx,
          branchId,
          userId,
          orderId,
          lines,
        );
      }

      if (dto.method === 'STORE_CREDIT' && order.customerId) {
        // Atomic increment, not read-then-write: two concurrent
        // STORE_CREDIT refunds for the same customer (from different
        // orders) could otherwise both read the same stale walletBalance
        // and one credit would be silently lost.
        const credited = await tx.customer.updateMany({
          where: { id: order.customerId, branchId },
          data: { walletBalance: { increment: dto.amount } },
        });
        if (credited.count === 0) {
          throw new BadRequestException(
            'Customer no longer exists — cannot credit store credit',
          );
        }
      }

      return created;
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });

    await this.audit.record({
      userId,
      action: 'order.refunded',
      entity: 'Order',
      entityId: orderId,
      metadata: {
        orderNumber: order.orderNumber,
        amount: dto.amount,
        method: dto.method,
        reason: dto.reason,
      },
    });

    return refund;
  }

  async mergeOrders(
    branchId: string,
    targetOrderId: string,
    sourceOrderId: string,
  ) {
    if (targetOrderId === sourceOrderId) {
      throw new BadRequestException('Cannot merge an order into itself');
    }
    const [target, source] = await Promise.all([
      this.prisma.order.findFirst({
        where: { id: targetOrderId, branchId },
        include: { payments: { select: { id: true } } },
      }),
      this.prisma.order.findFirst({
        where: { id: sourceOrderId, branchId },
        include: { payments: { select: { id: true } } },
      }),
    ]);
    if (!target || !source) throw new NotFoundException('Order not found');
    if (target.status !== 'OPEN' || source.status !== 'OPEN') {
      throw new BadRequestException('Both orders must be open to merge');
    }
    this.assertNoPayments(target);
    this.assertNoPayments(source);

    const updated = await this.prisma.$transaction(async (tx) => {
      // Both orders are locked; always acquire in id order so two concurrent
      // merges in opposite directions cannot deadlock.
      for (const id of [targetOrderId, sourceOrderId].sort()) {
        await this.assertOrderEditableInTx(tx, id);
      }
      await tx.orderItem.updateMany({
        where: { orderId: sourceOrderId },
        data: { orderId: targetOrderId },
      });
      await tx.kot.updateMany({
        where: { orderId: sourceOrderId },
        data: { orderId: targetOrderId },
      });

      const items = await tx.orderItem.findMany({
        where: { orderId: targetOrderId },
      });
      const lines = items.map((item) =>
        priceLine({
          quantity: item.quantity,
          unitPriceInclusive: Number(item.lineTotal) / item.quantity,
          taxRatePercent: Number(item.taxRateSnapshot),
        }),
      );
      // Discount is intentionally not recomputed here — it's re-entered at
      // checkout time for the merged bill, same as any other order.
      const totals = computeOrderTotals(lines);

      // The source's items (and any allergy warning written on its order) now live
      // on the target; the kitchen only reads the target's notes from here on.
      const result = await tx.order.update({
        where: { id: targetOrderId },
        data: {
          subtotal: totals.subtotal,
          taxAmount: totals.taxAmount,
          totalAmount: totals.subtotal,
          ...(source.notes?.trim()
            ? {
                notes: joinOrderNotes(
                  target.notes,
                  `${source.orderNumber}: ${source.notes}`,
                ),
              }
            : {}),
        },
        include: { items: true },
      });

      await tx.order.update({
        where: { id: sourceOrderId },
        data: {
          status: 'CANCELLED',
          notes: joinOrderNotes(
            `Merged into order ${target.orderNumber}`,
            source.notes,
          ),
        },
      });

      if (source.tableId && source.tableId !== target.tableId) {
        await this.releaseTableIfIdle(tx, source.tableId, sourceOrderId);
      }

      return result;
    });

    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: targetOrderId,
    });
    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: sourceOrderId,
    });
    return this.getOrder(branchId, updated.id);
  }

  /**
   * Split one open bill into a second open bill holding some of its lines, so each guest pays their own
   * (each is then checked out as usual, with any payment methods). Whole lines move, or part of a line's quantity:
   * the moved share of the line total is rounded to cents and the remainder keeps the exact complement, so the
   * two bills always add up to the original. Nothing may be paid on the bill yet, and at least one line stays.
   * A retried requestId returns the bill the first call created.
   */
  async splitOrder(
    branchId: string,
    orderId: string,
    userId: string,
    dto: SplitOrderDto,
  ) {
    const replay = await this.prisma.order.findFirst({
      where: { branchId, clientRequestId: `split:${dto.requestId}` },
      select: { id: true },
    });
    if (replay) return this.getOrder(branchId, replay.id);

    const created = await this.prisma.$transaction(async (tx) => {
      // Two splits of one bill must see each other's result.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND "branchId" = ${branchId} FOR UPDATE`;
      // A copy of this same request that was waiting on the lock must not split a second time.
      const done = await tx.order.findFirst({
        where: { branchId, clientRequestId: `split:${dto.requestId}` },
      });
      if (done) return done;
      const order = await tx.order.findFirst({
        where: { id: orderId, branchId },
        include: {
          items: { include: { modifiers: true } },
          payments: { select: { id: true } },
        },
      });
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== 'OPEN')
        throw new BadRequestException('Only an open bill can be split');
      if (order.type === 'DELIVERY' || order.channel === 'ONLINE')
        throw new BadRequestException(
          'Delivery and online orders cannot be split',
        );
      this.assertNoPayments(order);

      const live = order.items.filter((i) => i.status !== 'CANCELLED');
      const byId = new Map(live.map((i) => [i.id, i]));
      const want = new Map<string, number>();
      for (const l of dto.lines)
        want.set(l.orderItemId, (want.get(l.orderItemId) ?? 0) + l.quantity);
      for (const [id, q] of want) {
        const item = byId.get(id);
        if (!item) throw new BadRequestException('A line is not on this bill');
        if (q > item.quantity)
          throw new BadRequestException(
            `Only ${item.quantity} of ${item.nameSnapshot} on this bill`,
          );
      }
      const staying = live.reduce(
        (n, i) => n + (i.quantity - (want.get(i.id) ?? 0)),
        0,
      );
      if (staying === 0)
        throw new BadRequestException(
          'Leave at least one item on the original bill',
        );

      const orderNumber = await this.nextOrderNumber(branchId, tx);
      const child = await tx.order.create({
        data: {
          branchId,
          orderNumber,
          type: order.type,
          channel: order.channel,
          acceptance: order.acceptance,
          tableId: order.tableId,
          guestCount: order.guestCount,
          customerId: order.customerId,
          guestName: order.guestName,
          notes: joinOrderNotes(order.notes, `Split from ${order.orderNumber}`),
          clientRequestId: `split:${dto.requestId}`,
          createdById: userId,
          subtotal: 0,
          taxAmount: 0,
          discountAmount: 0,
          totalAmount: 0,
        },
      });

      for (const [id, q] of want) {
        const item = byId.get(id)!;
        if (q === item.quantity) {
          await tx.orderItem.update({
            where: { id },
            data: { orderId: child.id },
          });
          continue;
        }
        // Part of the line: the moved share is rounded to cents, the original keeps the exact remainder.
        const total = new Prisma.Decimal(item.lineTotal);
        const moved = total.mul(q).div(item.quantity).toDecimalPlaces(2);
        await tx.orderItem.update({
          where: { id },
          data: { quantity: item.quantity - q, lineTotal: total.minus(moved) },
        });
        await tx.orderItem.create({
          data: {
            orderId: child.id,
            menuItemId: item.menuItemId,
            nameSnapshot: item.nameSnapshot,
            unitPriceSnapshot: item.unitPriceSnapshot,
            taxRateSnapshot: item.taxRateSnapshot,
            recipeVersion: item.recipeVersion,
            quantity: q,
            lineTotal: moved,
            kitchenNote: item.kitchenNote,
            status: item.status,
            portion: item.portion,
            portionRatio: item.portionRatio,
            modifiers: {
              create: item.modifiers.map((m) => ({
                modifierId: m.modifierId,
                nameSnapshot: m.nameSnapshot,
                priceAdjSnapshot: m.priceAdjSnapshot,
              })),
            },
          },
        });
      }

      for (const id of [orderId, child.id]) {
        const rows = await tx.orderItem.findMany({
          where: { orderId: id, status: { not: 'CANCELLED' } },
        });
        const totals = computeOrderTotals(
          rows.map((r) =>
            priceLine({
              quantity: r.quantity,
              unitPriceInclusive: Number(r.lineTotal) / r.quantity,
              taxRatePercent: Number(r.taxRateSnapshot),
            }),
          ),
        );
        await tx.order.update({
          where: { id },
          data: {
            subtotal: totals.subtotal,
            taxAmount: totals.taxAmount,
            totalAmount: totals.subtotal,
          },
        });
      }
      return child;
    });

    this.realtime.emitToBranch(branchId, 'order.updated', { id: orderId });
    this.realtime.emitToBranch(branchId, 'order.updated', { id: created.id });
    return this.getOrder(branchId, created.id);
  }

  /**
   * One query for every stock ingredient on the cart: the active
   * ProductRecipe version per stock ingredient id, snapped onto each order
   * line at sale time (null when the item has no stock ingredient or no
   * active recipe). Batched here so buildLine stays pure and order creation
   * does not issue one recipe query per cart line.
   */
  private async recipeVersionByStockIngredient(
    branchId: string,
    menuItemById: Map<string, Prisma.MenuItemGetPayload<Record<string, never>>>,
  ): Promise<Map<string, number>> {
    const ids = [
      ...new Set(
        [...menuItemById.values()]
          .map((m) => m.stockIngredientId)
          .filter((id): id is string => id != null),
      ),
    ];
    const byStock = new Map<string, number>();
    if (!ids.length) return byStock;
    const recipes = await this.prisma.productRecipe.findMany({
      where: { branchId, outputIngredientId: { in: ids }, isActive: true },
      select: { outputIngredientId: true, version: true },
      orderBy: [{ outputIngredientId: 'asc' }, { version: 'desc' }],
    });
    for (const r of recipes) {
      if (!byStock.has(r.outputIngredientId))
        byStock.set(r.outputIngredientId, r.version);
    }
    return byStock;
  }

  private buildLine(
    cartItem: CartItemDto,
    menuItemById: Map<string, Prisma.MenuItemGetPayload<Record<string, never>>>,
    modifierById: Map<string, Prisma.ModifierGetPayload<Record<string, never>>>,
    taxMode: TaxMode,
    allowCustomPortion: boolean,
    recipeVersionByStockIng: Map<string, number> = new Map(),
  ) {
    const menuItem = menuItemById.get(cartItem.menuItemId);
    if (!menuItem) throw new BadRequestException('Menu item not found');

    // Portion decides the base price and a label baked into the name
    // snapshot, so KOTs, receipts, KDS and reports all show "(Half)" etc.
    let portionBase = Number(menuItem.price);
    let portionSuffix = '';
    if (cartItem.portion === 'HALF' || cartItem.portion === 'FULL') {
      if (menuItem.halfPrice == null) {
        throw new BadRequestException(
          `${menuItem.name} has no half/full portions`,
        );
      }
      if (cartItem.portion === 'HALF') portionBase = Number(menuItem.halfPrice);
      // Staff may type their own price for Half/Full too.
      if (allowCustomPortion && cartItem.customPrice != null) {
        portionBase = cartItem.customPrice;
      }
      portionSuffix = cartItem.portion === 'HALF' ? ' (Half)' : ' (Full)';
    } else if (cartItem.portion === 'CUSTOM') {
      if (!allowCustomPortion) {
        throw new BadRequestException('Custom portions are staff-only');
      }
      if (cartItem.customPrice == null) {
        throw new BadRequestException('Custom portion needs a price');
      }
      portionBase = cartItem.customPrice;
      portionSuffix = ` (${cartItem.customLabel || 'Custom'})`;
    }

    const selectedModifiers = cartItem.modifierIds.map((id) => {
      const modifier = modifierById.get(id);
      if (!modifier) throw new BadRequestException('Modifier not found');
      return modifier;
    });

    const basePrice = portionBase;
    const modifierTotal = selectedModifiers.reduce(
      (sum, m) => sum + Number(m.priceAdjustment),
      0,
    );
    const taxRatePercent = Number(menuItem.taxRatePercent);
    // In EXCLUSIVE mode (US sales tax) menuItem.price + modifiers is the
    // pre-tax price, so it's grossed up to the inclusive amount here — the
    // one conversion point; everything past this line (priceLine, the
    // stored lineTotal/unitPriceSnapshot, receipts) works off that
    // inclusive figure exactly as the original India-only pricing did, so
    // "qty × unit price" on a receipt still reconciles to the line total.
    const unitPriceInclusive = toEffectiveInclusiveUnitPrice(
      round2(basePrice + modifierTotal),
      taxRatePercent,
      taxMode,
    );

    const priced = priceLine({
      quantity: cartItem.quantity,
      unitPriceInclusive,
      taxRatePercent,
    });

    return {
      cartItem,
      menuItem: {
        id: menuItem.id,
        name: menuItem.name + portionSuffix,
        // This becomes OrderItem.unitPriceSnapshot. It must be the full
        // inclusive per-unit price (base + modifiers, grossed up for
        // EXCLUSIVE tax), otherwise the receipt shows a rate that cannot be
        // multiplied by the quantity to reach its own line total. Modifier
        // names are printed under the item, so they are not double-counted.
        price: unitPriceInclusive,
        taxRatePercent,
        // Active recipe version for this item's stock ingredient, looked up
        // once per order (batched); null when there is none.
        recipeVersion: menuItem.stockIngredientId
          ? (recipeVersionByStockIng.get(menuItem.stockIngredientId) ?? null)
          : null,
      },
      selectedModifiers,
      priced,
    };
  }

  // Next number for today: highest existing sequence + 1, not a row count. A
  // count collides with an existing number as soon as any earlier order of the
  // day has been deleted (orders.delete), and that surfaced as a 409 on the
  // unique (branchId, orderNumber) index.
  private async nextOrderNumber(
    branchId: string,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    // Held until the transaction ends, so the next order sees this one's number. (executeRaw: the function returns void.)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'order-number:' + branchId + ':' + datePart}))`;
    const latest = await tx.order.findFirst({
      where: { branchId, orderNumber: { startsWith: `${datePart}-` } },
      orderBy: { orderNumber: 'desc' },
      select: { orderNumber: true },
    });
    const last = latest ? Number(latest.orderNumber.split('-')[1]) : 0;
    const next = (Number.isFinite(last) ? last : 0) + 1;
    return `${datePart}-${String(next).padStart(4, '0')}`;
  }

  /**
   * Every selected modifier must belong to a group attached to that menu
   * item in this branch — otherwise a caller could price an item with some
   * other item's (or another tenant's) modifiers. For guest-facing orders
   * the group's min/max/required limits are enforced too.
   */
  private async validateModifierSelections(
    branchId: string,
    items: CartItemDto[],
    enforceLimits: boolean,
  ) {
    if (!enforceLimits && items.every((i) => i.modifierIds.length === 0))
      return;
    const links = await this.prisma.menuItemModifierGroup.findMany({
      where: {
        menuItemId: { in: [...new Set(items.map((i) => i.menuItemId))] },
        modifierGroup: { branchId },
      },
      include: {
        modifierGroup: {
          include: {
            modifiers: { where: { isActive: true }, select: { id: true } },
          },
        },
      },
    });
    for (const item of items) {
      const groups = links
        .filter((l) => l.menuItemId === item.menuItemId)
        .map((l) => l.modifierGroup);
      const allowed = new Set(
        groups.flatMap((g) => g.modifiers.map((m) => m.id)),
      );
      if (item.modifierIds.some((id) => !allowed.has(id))) {
        throw new BadRequestException(
          'A selected option is not available for this item',
        );
      }
      if (!enforceLimits) continue;
      for (const g of groups) {
        const picked = item.modifierIds.filter((id) =>
          g.modifiers.some((m) => m.id === id),
        ).length;
        const min = g.isRequired ? Math.max(1, g.minSelect) : g.minSelect;
        if (picked < min || picked > g.maxSelect) {
          throw new BadRequestException(
            `Choose ${min === g.maxSelect ? min : `${min}–${g.maxSelect}`} option(s) for "${g.name}"`,
          );
        }
      }
    }
  }

  /** True when a scheduled order is still too far off to cook. */
  private isDeferred(scheduledFor?: Date): boolean {
    return (
      !!scheduledFor &&
      scheduledFor.getTime() > Date.now() + OrdersService.SCHEDULE_LEAD_MS
    );
  }

  private static readonly SCHEDULE_LEAD_MS = 25 * 60_000;

  /**
   * Sends scheduled orders to the kitchen once they are within the lead
   * window. Safe to call repeatedly: an order that already has tickets (or
   * is still awaiting acceptance / was rejected) is skipped.
   */
  async releaseDueScheduledOrders(): Promise<number> {
    const due = await this.prisma.order.findMany({
      where: {
        status: 'OPEN',
        acceptance: { in: ['NOT_REQUIRED', 'ACCEPTED'] },
        scheduledFor: {
          lte: new Date(Date.now() + OrdersService.SCHEDULE_LEAD_MS),
        },
        kots: { none: {} },
      },
      include: { items: true },
    });
    if (due.length === 0) return 0;
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: [...new Set(due.map((o) => o.branchId))] } },
      select: { id: true, ticketMode: true },
    });
    const ticketModeByBranch = new Map(
      branches.map((b) => [b.id, b.ticketMode]),
    );
    for (const order of due) {
      const branch = { ticketMode: ticketModeByBranch.get(order.branchId) };
      // BILL_ONLY branches have no kitchen to release to for counter-service
      // (staff POS) orders — skip them so they don't get re-processed.
      if (branch?.ticketMode === 'BILL_ONLY' && order.channel === 'STAFF') {
        // Clear scheduledFor so this order isn't re-evaluated every run.
        await this.prisma.order.update({
          where: { id: order.id },
          data: { scheduledFor: null },
        });
        continue;
      }
      const created = await this.prisma.$transaction((tx) =>
        this.generateKots(tx, order.id, order.branchId, order.items),
      );
      if (!created) continue;
      this.realtime.emitToBranch(order.branchId, 'kot.updated', {
        orderId: order.id,
      });
      try {
        await this.notifications.notifyByPermission(
          order.branchId,
          'kds.manage',
          {
            type: 'order.new',
            title: 'Scheduled order is due',
            body: `Order ${order.orderNumber} (${order.type.replace('_', ' ')})`,
            entity: 'Order',
            entityId: order.id,
          },
        );
      } catch (err) {
        this.logger.warn(
          `Failed to notify scheduled order ${order.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return due.length;
  }

  private async generateKots(
    tx: Prisma.TransactionClient,
    orderId: string,
    branchId: string,
    orderItems: { id: string; menuItemId: string }[],
  ): Promise<boolean> {
    // Branches that do not run a Kitchen Display opt out of kitchen tickets
    // for counter-service (staff POS) orders: those are bills only. QR, kiosk
    // and online orders still reach the kitchen so food gets prepared.
    const branch = await tx.branch.findUnique({
      where: { id: branchId },
      select: { ticketMode: true },
    });
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { channel: true },
    });
    if (branch?.ticketMode === 'BILL_ONLY' && order?.channel === 'STAFF') {
      return false;
    }
    const stationLookup = await tx.menuItem.findMany({
      where: { id: { in: orderItems.map((i) => i.menuItemId) } },
      select: { id: true, stationId: true },
    });
    const stationByMenuItem = new Map(
      stationLookup.map((m) => [m.id, m.stationId]),
    );

    const itemsByStation = new Map<string | null, typeof orderItems>();
    for (const item of orderItems) {
      const stationId = stationByMenuItem.get(item.menuItemId) ?? null;
      const bucket = itemsByStation.get(stationId) ?? [];
      bucket.push(item);
      itemsByStation.set(stationId, bucket);
    }

    // Start after any KOTs this order already has — addItems() can call this
    // a second time for a later round, and ticket numbers must stay unique
    // per order for kitchen staff to tell rounds apart.
    let ticketSeq = (await tx.kot.count({ where: { orderId } })) + 1;
    for (const [stationId, items] of itemsByStation) {
      const kot = await tx.kot.create({
        data: {
          orderId,
          stationId: stationId ?? undefined,
          ticketNumber: `${orderId.slice(-6)}-${ticketSeq++}`,
          items: { create: items.map((item) => ({ orderItemId: item.id })) },
        },
      });
      this.realtime.emitToBranch(branchId, 'kot.created', {
        id: kot.id,
        stationId,
      });
    }
    return true;
  }

  // Moves a kitchen ticket one step forward (NEW -> ACCEPTED -> PREPARING ->
  // READY -> SERVED). The move is checked against the shared state machine and
  // applied as a compare-and-set on the status the caller saw, so a stale
  // screen or a double tap can neither skip a step nor repeat one. Asking for
  // the status the ticket already has is a harmless no-op (no second
  // timestamp, event or notification).
  async updateKotStatus(
    branchId: string,
    kotId: string,
    status: string,
    userId?: string,
  ) {
    if (!(KOT_FORWARD_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(
        'A ticket can only move to accepted, preparing, ready or served - use reject to decline it',
      );
    }
    const target = status as (typeof KOT_FORWARD_STATUSES)[number];
    const kot = await this.prisma.kot.findFirst({
      where: { id: kotId, order: { branchId } },
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            table: { select: { assignedWaiterId: true, number: true } },
          },
        },
      },
    });
    if (!kot) throw new NotFoundException('KOT not found');
    if (kot.status === target) return kot;
    if (!canTransitionKot(kot.status, target)) {
      throw new ConflictException(
        `This ticket is ${kot.status.toLowerCase()} - it cannot move to ${target.toLowerCase()}. Refresh to see its current state.`,
      );
    }

    const now = new Date();
    const stamps: Prisma.KotUpdateManyMutationInput = {};
    if (target === 'HELD') stamps.heldAt = now;
    if (target === 'ACCEPTED') stamps.acceptedAt = now;
    if (target === 'READY') stamps.readyAt = now;
    if (target === 'SERVED') stamps.servedAt = now;

    const updated = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.kot.updateMany({
        where: { id: kotId, status: kot.status },
        data: {
          status: target,
          ...stamps,
          ...(target === 'ACCEPTED' && userId ? { acceptedById: userId } : {}),
        },
      });
      if (moved.count === 0) {
        throw new ConflictException(
          'This ticket was just updated by someone else - refresh to see its current state',
        );
      }
      // KotItems have no HELD status: they stay NEW while the ticket waits on
      // hold and advance when it is fired.
      if (target !== 'HELD') {
        await tx.kotItem.updateMany({
          where: { kotId },
          data: { status: target },
        });
      }
      return tx.kot.findUniqueOrThrow({ where: { id: kotId } });
    });

    this.realtime.emitToBranch(branchId, 'kot.updated', updated);
    this.realtime.emitToBranch(branchId, 'order.updated', {
      id: kot.order.id,
    });
    await this.audit.record({
      userId,
      action: 'kot.status_changed',
      entity: 'Kot',
      entityId: kotId,
      metadata: {
        orderNumber: kot.order.orderNumber,
        ticketNumber: kot.ticketNumber,
        from: kot.status,
        to: target,
      },
    });

    // Waiter assignment lives on Table (assignedWaiterId), not Order — a
    // KOT's order carries a table only for dine-in; takeaway/delivery orders
    // have no table and therefore no assigned waiter to notify, which is
    // exactly the "skip silently if not set" case.
    const assignedWaiterId = kot.order.table?.assignedWaiterId;
    if (target === 'READY' && assignedWaiterId) {
      try {
        await this.notifications.notifyUser(assignedWaiterId, branchId, {
          type: 'order.ready',
          title: 'Order ready',
          body: kot.order.table
            ? `Order ${kot.order.orderNumber} — Table ${kot.order.table.number} is ready to serve`
            : `Order ${kot.order.orderNumber} is ready to serve`,
          entity: 'Order',
          entityId: kot.order.id,
        });
      } catch (err) {
        this.logger.warn(
          `Failed to send order.ready notification for order ${kot.order.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return updated;
  }

  // The kitchen declining a ticket. It is never a silent disappearance: the
  // ticket is kept as REJECTED with who/when/why, the guest-facing order is
  // updated to match, and an audit row is written.
  //   - NEW / ACCEPTED: any kitchen user may reject.
  //   - PREPARING: food is already in progress, so the caller must confirm it
  //     explicitly and hold orders.cancel as well (checked by the controller
  //     via `mayRejectStarted`).
  //   - READY / SERVED / already withdrawn: not rejectable.
  // If this was the order's only live ticket and nothing is paid, the whole
  // order is withdrawn (source KITCHEN_REJECTED) so the table is freed and the
  // order stops showing as open. If other rounds are still live, only this
  // ticket's lines come off the bill.
  async rejectKot(
    branchId: string,
    kotId: string,
    userId: string,
    input: {
      reason: string;
      confirmStarted?: boolean;
      mayRejectStarted: boolean;
    },
  ) {
    const reason = input.reason.trim();
    if (!reason) throw new BadRequestException('A reason is required');
    const kot = await this.prisma.kot.findFirst({
      where: { id: kotId, order: { branchId } },
      include: {
        items: { include: { orderItem: true } },
        order: { include: { kots: true, payments: true } },
      },
    });
    if (!kot) throw new NotFoundException('KOT not found');
    const current = kot.status;
    if (current === 'REJECTED') return kot;
    if (!canTransitionKot(current, 'REJECTED')) {
      throw new ConflictException(
        `This ticket is ${current.toLowerCase()} - it can no longer be rejected`,
      );
    }
    const started = (KOT_STARTED_STATUSES as readonly string[]).includes(
      current,
    );
    if (started) {
      if (!input.mayRejectStarted) {
        throw new ForbiddenException(
          'The kitchen has already started this ticket - only a manager can reject it',
        );
      }
      if (!input.confirmStarted) {
        throw new ConflictException({
          statusCode: 409,
          code: 'KITCHEN_STARTED',
          message:
            'This ticket is already being prepared. Confirm to reject it anyway - the food in progress will be wasted.',
        });
      }
    }
    const order = kot.order;
    if (order.status !== 'OPEN') {
      throw new ConflictException('This order is no longer open');
    }
    if (order.payments.length > 0) {
      throw new BadRequestException(
        'This order already has a payment - refund it instead of rejecting a ticket',
      );
    }

    const otherLive = order.kots.some(
      (k) => k.id !== kotId && !['CANCELLED', 'REJECTED'].includes(k.status),
    );
    const lineIds = kot.items.map((i) => i.orderItemId);
    const rejectedLines = kot.items.map((i) => ({
      item: i.orderItem.nameSnapshot,
      quantity: i.orderItem.quantity,
      lineTotal: i.orderItem.lineTotal.toString(),
    }));

    await this.prisma.$transaction(async (tx) => {
      await this.assertOrderEditableInTx(tx, order.id);
      const moved = await tx.kot.updateMany({
        where: { id: kotId, status: kot.status },
        data: {
          status: 'REJECTED',
          rejectedAt: new Date(),
          rejectedById: userId,
          rejectReason: reason,
        },
      });
      if (moved.count === 0) {
        throw new ConflictException(
          'This ticket was just updated by someone else - refresh to see its current state',
        );
      }
      await tx.kotItem.updateMany({
        where: { kotId },
        data: { status: 'CANCELLED' },
      });

      if (!otherLive) {
        const flipped = await tx.order.updateMany({
          where: { id: order.id, status: 'OPEN' },
          data: {
            status: 'CANCELLED',
            cancelReason: reason,
            cancelledAt: new Date(),
            cancelledById: userId,
            cancelSource: 'KITCHEN_REJECTED',
          },
        });
        if (flipped.count === 0) {
          throw new ConflictException(
            'This order was just paid or changed - refresh and check it',
          );
        }
        await this.releaseTableIfIdle(tx, order.tableId, order.id);
        return;
      }

      // Another round is still being worked: take only this ticket's lines
      // off the bill so the guest is not charged for what was refused. Its
      // KotItem rows are removed with the lines, so the rejected lines are
      // preserved in the audit snapshot below.
      if (lineIds.length > 0) {
        await tx.orderItem.deleteMany({ where: { id: { in: lineIds } } });
        await this.recomputeTotals(tx, order.id);
      }
    });

    this.realtime.emitToBranch(branchId, 'kot.updated', {
      id: kotId,
      orderId: order.id,
      status: 'REJECTED',
    });
    this.emitOrderWithdrawn(
      branchId,
      order.id,
      otherLive ? null : order.tableId,
    );
    if (otherLive) {
      this.realtime.emitToBranch(branchId, 'order.updated', { id: order.id });
    }
    await this.audit.record({
      userId,
      action: 'kot.rejected',
      entity: 'Kot',
      entityId: kotId,
      metadata: {
        orderNumber: order.orderNumber,
        ticketNumber: kot.ticketNumber,
        from: current,
        reason,
        wholeOrderCancelled: !otherLive,
        kitchenStarted: started,
        lines: rejectedLines,
      },
    });

    try {
      await this.notifications.notifyByPermission(branchId, 'orders.create', {
        type: 'order.rejected',
        title: 'Kitchen rejected a ticket',
        body: `Order ${order.orderNumber}: ${reason}`,
        entity: 'Order',
        entityId: order.id,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to notify staff of rejected ticket ${kotId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return this.prisma.kot.findUniqueOrThrow({ where: { id: kotId } });
  }

  async setKotPriority(branchId: string, kotId: string, isPriority: boolean) {
    const kot = await this.prisma.kot.findFirst({
      where: { id: kotId, order: { branchId } },
    });
    if (!kot) throw new NotFoundException('KOT not found');

    const updated = await this.prisma.kot.update({
      where: { id: kotId },
      data: { isPriority },
    });
    this.realtime.emitToBranch(branchId, 'kot.updated', updated);
    return updated;
  }
}
