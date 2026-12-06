import { storedTimeZone } from '../../common/time';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  resolveTaxLabel,
  type KioskOrderDto,
} from '@tellerklar-restaurant/types';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { assertMenuItemsAvailable } from '../menu/item-availability';
import { OrdersService } from '../orders/orders.service';
import { PublicMenuService } from './public-menu.service';

const SERVICE_LABEL = { DINE_IN: 'Dine-in', TAKEAWAY: 'Takeaway' } as const;
const MAX_ORDER_ATTEMPTS = 3;

/**
 * Self-service kiosk, reached only through the branch's opaque kioskToken.
 * Deliberately narrow: it can read the customer-visible menu and create one
 * KIOSK order at a time — never read back an order, list orders or touch any
 * staff data. Prices, modifiers and tax are all recomputed by OrdersService
 * (the same code the POS uses); nothing the client sends is trusted for money.
 */
@Injectable()
export class PublicKioskService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
    private readonly publicMenu: PublicMenuService,
  ) {}

  private async resolveBranch(kioskToken: string) {
    // A short/garbage token can never match; avoids a pointless query.
    if (!/^[a-f0-9]{32}$/.test(kioskToken)) {
      throw new NotFoundException('This kiosk is not available');
    }
    const branch = await this.prisma.branch.findUnique({
      where: { kioskToken },
      include: { restaurant: true },
    });
    if (!branch || !branch.isActive) {
      throw new NotFoundException('This kiosk is not available');
    }
    return branch;
  }

  async getMenu(kioskToken: string) {
    const branch = await this.resolveBranch(kioskToken);
    const categories = await this.publicMenu.menuCategoriesForBranch(branch.id);
    return {
      restaurantName: branch.restaurant.name,
      branchName: branch.name,
      logoUrl: branch.restaurant.logoUrl ?? null,
      currency: branch.restaurant.currency,
      timezone: storedTimeZone(branch.restaurant.timezone),
      country: branch.country,
      taxMode: branch.taxMode,
      taxLabel: resolveTaxLabel(branch.taxRegime, branch.taxLabel),
      services: {
        dineIn: branch.kioskDineInEnabled,
        takeaway: branch.kioskTakeawayEnabled,
      },
      // Empty categories are not worth a button on a touchscreen.
      categories: categories.filter((c) => c.items.length > 0),
    };
  }

  async createOrder(kioskToken: string, dto: KioskOrderDto) {
    const branch = await this.resolveBranch(kioskToken);
    if (
      (dto.serviceType === 'DINE_IN' && !branch.kioskDineInEnabled) ||
      (dto.serviceType === 'TAKEAWAY' && !branch.kioskTakeawayEnabled)
    ) {
      throw new BadRequestException('That service option is not available');
    }

    // Retry of a submit we already completed: hand back the same order.
    const existing = await this.findByRequestId(branch.id, dto.requestId);
    if (existing) return this.present(existing, branch.restaurant.currency);

    await this.assertAvailable(branch.id, dto.items);

    const createdById = await this.resolveActor(branch.id);

    for (let attempt = 1; ; attempt++) {
      try {
        const order = await this.ordersService.createOrder(
          branch.id,
          createdById,
          {
            type: 'KIOSK',
            notes: `Kiosk · ${SERVICE_LABEL[dto.serviceType]}`,
            items: dto.items.map((i) => ({
              menuItemId: i.menuItemId,
              quantity: i.quantity,
              modifierIds: i.modifierIds,
            })),
          },
          // ONLINE channel => category visibility + guest modifier limits
          // are enforced. No requireAcceptance: a kiosk order goes straight
          // to the KDS, payment is taken separately at the counter.
          { channel: 'ONLINE', clientRequestId: dto.requestId },
        );
        return this.present(order, branch.restaurant.currency);
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          // Either a concurrent duplicate submit (same requestId) ...
          const dup = await this.findByRequestId(branch.id, dto.requestId);
          if (dup) return this.present(dup, branch.restaurant.currency);
          // ... or two orders racing for the same daily order number.
          if (attempt < MAX_ORDER_ATTEMPTS) continue;
        }
        throw err;
      }
    }
  }

  private findByRequestId(branchId: string, clientRequestId: string) {
    // Scoped to the kiosk's own order type: @@unique([branchId, clientRequestId])
    // already prevents a second order under the same key, but a staff/offline
    // order can carry a client-generated key too. Without the type filter a
    // kiosk retry with a guessed key would return that unrelated order's items
    // and totals to an unauthenticated guest.
    return this.prisma.order.findFirst({
      where: { branchId, clientRequestId, type: 'KIOSK' },
      include: { items: true },
    });
  }

  /** Items switched off (or removed) since the kiosk loaded its menu. */
  private async assertAvailable(
    branchId: string,
    items: KioskOrderDto['items'],
  ) {
    const ids = [...new Set(items.map((i) => i.menuItemId))];
    const found = await this.prisma.menuItem.findMany({
      where: { id: { in: ids }, branchId },
      select: {
        id: true,
        isActive: true,
        pausedUntil: true,
        category: { select: { isActive: true } },
      },
    });
    assertMenuItemsAvailable(ids, found);
  }

  // Order.createdById is a required FK and a kiosk has no staff login:
  // attribute to the first staff member linked to the branch, exactly as the
  // table-QR flow does when no waiter is assigned.
  private async resolveActor(branchId: string) {
    const link = await this.prisma.userBranch.findFirst({
      where: { branchId },
      orderBy: { userId: 'asc' },
    });
    if (!link) {
      throw new NotFoundException(
        'This branch has no staff to receive the order',
      );
    }
    return link.userId;
  }

  // Only what the confirmation/ticket needs: no ids, no staff, no payments.
  private present(
    order: {
      orderNumber: string;
      subtotal: Prisma.Decimal;
      taxAmount: Prisma.Decimal;
      totalAmount: Prisma.Decimal;
      createdAt: Date;
      notes: string | null;
      items: {
        nameSnapshot: string;
        quantity: number;
        lineTotal: Prisma.Decimal;
      }[];
    },
    currency: string,
  ) {
    return {
      orderNumber: order.orderNumber,
      createdAt: order.createdAt,
      currency,
      items: order.items.map((i) => ({
        name: i.nameSnapshot,
        quantity: i.quantity,
        lineTotal: i.lineTotal.toString(),
      })),
      subtotal: order.subtotal.toString(),
      taxAmount: order.taxAmount.toString(),
      totalAmount: order.totalAmount.toString(),
      // Kiosk orders are never paid by the kiosk itself.
      paid: false,
    };
  }
}
