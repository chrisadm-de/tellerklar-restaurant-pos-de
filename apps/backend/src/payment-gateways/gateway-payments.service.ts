import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  type GatewayPayment,
  type GatewayPaymentStatus,
  type GatewayRefund,
  type Order,
} from '@prisma/client';
import { round2 } from '../modules/orders/pricing';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../modules/orders/orders.service';
import {
  GatewayError,
  type GatewayModeKey,
  type RemoteStatus,
  type VerifiedWebhook,
} from './adapters/adapter';
import { getAdapter } from './adapters/registry';
import { fromMinor, toMinor } from './money';
import { cardTerminalLines } from './card-terminal-lines';

/** Parses the stored JSON line array, tolerating malformed rows. */
function safeLines(json: string | null): string[] | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return undefined;
    const lines = parsed.filter((l): l is string => typeof l === 'string');
    return lines.length > 0 ? lines : undefined;
  } catch {
    return undefined;
  }
}
import type { RefundDto } from '@tellerklar-restaurant/types';
import { PaymentGatewaysService } from './payment-gateways.service';

// A link already made for this exact bill is reused for this long, so a
// double-tap or a second cashier never creates a second chargeable link.
const REUSE_WINDOW_MS = 30 * 60_000;
// The public return page may be refreshed; never hit the provider more than once in this window per payment.
const MIN_REFRESH_GAP_MS = 2_000;
// A claim younger than this is assumed to still have a live checkout owner.
const RECOVERY_ABANDONED_MS = 2 * 60_000;
// Refusals that prove the provider did not create the refund. 429 and 5xx are
// deliberately absent: the request may have succeeded before the response was
// lost. 409 is absent too: providers use it for "a request with this
// idempotency key is still in flight" (Stripe), which says the first attempt
// may yet succeed. All of those keep the hold and go to review.
const DEFINITE_REFUND_REJECTIONS = new Set([400, 401, 403, 404, 422]);

export class WebhookRejected extends Error {}

@Injectable()
export class GatewayPaymentsService {
  private readonly logger = new Logger(GatewayPaymentsService.name);
  private readonly lastFetch = new Map<string, number>();
  // Serialises concurrent deliveries of the SAME signed event inside one
  // process. The DB unique key handles sequential deliveries and other
  // instances, but the check-then-record window below spans an awaited
  // refresh(), so two simultaneous copies can both pass the findUnique check
  // and both hit the provider. The first caller owns processing; the rest
  // await it and are told it was a duplicate.
  private readonly inFlightWebhooks = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: PaymentGatewaysService,
    private readonly orders: OrdersService,
  ) {}

  // ----- URLs ----------------------------------------------------------------

  /** Public base URL for redirects and webhooks. A caller-supplied origin is only honoured if it is in CORS_ORIGIN. */
  baseUrl(requestOrigin?: string): string {
    const allowed = (process.env.CORS_ORIGIN ?? 'http://localhost:1995')
      .split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean);
    const fixed = process.env.PUBLIC_BASE_URL?.trim().replace(/\/$/, '');
    const o = requestOrigin?.replace(/\/$/, '');
    if (o && allowed.includes(o)) return o;
    return fixed || allowed[0];
  }

  // ----- create --------------------------------------------------------------

  async create(
    restaurantId: string,
    branchId: string,
    orderId: string,
    userId: string,
    input: {
      customerPhone?: string;
      customerName?: string;
      origin?: string;
      /** Optional split-pay share requested by the cashier; capped below. */
      amount?: number;
    },
  ) {
    const branch = await this.prisma.branch.findFirst({
      where: { id: branchId, restaurantId },
      select: { id: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');

    const active = await this.gateways.active(restaurantId);
    if (!active) {
      throw new BadRequestException(
        'No online payment gateway is switched on. Set one up in Settings → Payment gateways.',
      );
    }
    const { connection, adapter } = active;
    const mode: GatewayModeKey = connection.mode;
    const keys = mode === 'TEST' ? connection.testKeys : connection.liveKeys;
    if (
      !adapter.fields
        .filter((f) => f.required)
        .every((f) => keys.includes(f.key))
    ) {
      throw new BadRequestException(
        `The ${mode === 'TEST' ? 'Test' : 'Live'} credentials are incomplete`,
      );
    }

    // The ceiling is ours, from the server-side bill. An explicit `amount` is
    // only ever accepted as a part of that remaining balance (split pay):
    // a link can never charge more than the bill still owes.
    const bill = await this.orders.previewBill(branchId, orderId, {});
    const balance = Number(bill.balanceDue);
    const restaurant = await this.prisma.restaurant.findUniqueOrThrow({
      where: { id: restaurantId },
      select: { currency: true, name: true },
    });
    const currency = restaurant.currency.toUpperCase();
    const requested = input.amount !== undefined ? round2(input.amount) : null;
    if (requested !== null && requested > balance) {
      throw new BadRequestException(
        `The link can charge at most the remaining balance (${balance}); ${requested} was requested`,
      );
    }
    const amountMinor = toMinor(requested ?? balance, currency);

    if (adapter.requiresCustomerPhone && !input.customerPhone) {
      throw new BadRequestException(
        `${adapter.name} needs the customer's phone number`,
      );
    }

    const { row, orderNumber } = await this.prisma.$transaction(async (tx) => {
      // Reserve the attempt while the order is still open. Deletion takes
      // this same lock and must see the CREATED row before it can proceed.
      const [order] = await tx.$queryRaw<
        Pick<Order, 'status' | 'acceptance' | 'orderNumber'>[]
      >`
        SELECT status, acceptance, "orderNumber" FROM orders
        WHERE id = ${orderId} AND "branchId" = ${branchId} FOR UPDATE
      `;
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== 'OPEN') {
        throw new BadRequestException('Order is not open for payment');
      }
      if (order.acceptance === 'PENDING') {
        throw new ConflictException('Accept this order before taking payment');
      }
      if (!(amountMinor > 0))
        throw new BadRequestException('Nothing is due on this order');

      const reusable = await tx.gatewayPayment.findFirst({
        where: {
          orderId,
          provider: connection.provider,
          mode,
          status: 'CREATED',
          amountMinor,
          currency,
          checkoutUrl: { not: null },
          createdAt: { gt: new Date(Date.now() - REUSE_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
      });
      const row =
        reusable ??
        (await tx.gatewayPayment.create({
          data: {
            restaurantId,
            branchId,
            orderId,
            provider: connection.provider,
            mode,
            amountMinor,
            currency,
            createdById: userId,
          },
        }));
      return { row, orderNumber: order.orderNumber };
    });
    if (row.checkoutUrl !== null) return this.present(row);

    const base = this.baseUrl(input.origin);
    try {
      const ctx = this.gateways.context(restaurantId, connection, mode);
      const r = await adapter.createPayment(ctx, {
        amountMinor,
        currency,
        reference: row.id,
        description: `${restaurant.name} - order ${orderNumber}`,
        returnUrl: `${base}/pay/return?gp=${row.id}`,
        notifyUrl: `${base}/api/v1/payment-gateways/webhook/${restaurantId}/${connection.provider}/${mode}`,
        customer: { name: input.customerName, phone: input.customerPhone },
      });
      const saved = await this.prisma.gatewayPayment.update({
        where: { id: row.id },
        data: { providerRef: r.providerRef, checkoutUrl: r.checkoutUrl },
      });
      return this.present(saved);
    } catch (e) {
      const msg =
        e instanceof GatewayError
          ? e.message
          : 'Could not create the payment link';
      await this.prisma.gatewayPayment.update({
        where: { id: row.id },
        data: { status: 'FAILED', note: msg.slice(0, 300) },
      });
      this.logger.warn(
        `Payment link failed (${connection.provider}/${mode}): ${msg}`,
      );
      throw new BadRequestException(msg);
    }
  }

  // ----- confirm ---------------------------------------------------------------

  /**
   * Re-reads the payment from the provider with the merchant's secret and acts
   * on THAT, never on what a browser or webhook body claimed.
   */
  async refresh(
    id: string,
    scope?: { restaurantId: string; branchId?: string },
  ) {
    const p = await this.prisma.gatewayPayment.findFirst({
      where: {
        id,
        ...(scope ? { restaurantId: scope.restaurantId } : {}),
        ...(scope?.branchId ? { branchId: scope.branchId } : {}),
      },
    });
    if (!p) throw new NotFoundException('Payment not found');
    if (
      !p.providerRef ||
      (p.status !== 'CREATED' && p.status !== 'NEEDS_REVIEW')
    ) {
      return this.present(p);
    }
    const last = this.lastFetch.get(p.id) ?? 0;
    if (Date.now() - last < MIN_REFRESH_GAP_MS) return this.present(p);
    this.lastFetch.set(p.id, Date.now());
    if (this.lastFetch.size > 5000) this.lastFetch.clear();

    const conn = await this.prisma.paymentGatewayConnection.findUnique({
      where: {
        restaurantId_provider: {
          restaurantId: p.restaurantId,
          provider: p.provider,
        },
      },
    });
    const entry = await this.prisma.paymentGatewayCatalogEntry.findFirst({
      where: {
        key: p.provider,
        OR: [{ restaurantId: p.restaurantId }, { restaurantId: null }],
      },
      orderBy: { restaurantId: 'desc' },
    });
    const adapter = getAdapter(entry?.adapter);
    if (!conn || !adapter) return this.present(p);

    let remote: RemoteStatus;
    try {
      remote = await adapter.fetchStatus(
        this.gateways.context(p.restaurantId, conn, p.mode),
        p.providerRef,
      );
    } catch (e) {
      this.logger.warn(
        `Status lookup failed for ${p.id}: ${(e as Error).message}`,
      );
      return this.present(p);
    }

    if (remote.state === 'EXPIRED') {
      return this.present(
        await this.updateUnclaimed(p.id, ['CREATED'], { status: 'EXPIRED' }),
      );
    }
    if (remote.state !== 'PAID') return this.present(p);

    // Paid: it must be exactly what we asked for, in the currency we asked for.
    const mismatch =
      remote.currency !== p.currency ||
      remote.paidMinor !== p.amountMinor ||
      (remote.reference != null && remote.reference !== p.id);
    if (mismatch) {
      return this.present(
        await this.updateUnclaimed(p.id, ['CREATED', 'NEEDS_REVIEW'], {
          status: 'NEEDS_REVIEW',
          providerPaymentId: remote.providerPaymentId ?? p.providerPaymentId,
          note: 'The provider reports an amount, currency or reference different from what was requested. Check it in the provider dashboard.',
        }),
      );
    }
    return this.present(
      await this.apply(p, remote.providerPaymentId ?? null, remote),
    );
  }

  /**
   * TEST mode only: ask the provider's simulator to present a card, then
   * re-read the payment so the caller sees the settled result instead of
   * having to wait for the next poll.
   *
   * Refuses in LIVE before any provider call: no adapter may move real money
   * through a test helper, and the mode is checked here so a UI bug cannot
   * route a live bill into simulation.
   */
  async simulateCardPresentment(
    id: string,
    scope: { restaurantId: string; branchId?: string },
  ) {
    const p = await this.prisma.gatewayPayment.findFirst({
      where: {
        id,
        restaurantId: scope.restaurantId,
        ...(scope.branchId ? { branchId: scope.branchId } : {}),
      },
    });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.mode !== 'TEST') {
      throw new BadRequestException(
        'Simulating a card is only possible in Test mode',
      );
    }
    if (p.status !== 'CREATED' || !p.providerRef) {
      throw new BadRequestException(
        'This payment is no longer waiting for a card',
      );
    }

    const conn = await this.prisma.paymentGatewayConnection.findUnique({
      where: {
        restaurantId_provider: {
          restaurantId: p.restaurantId,
          provider: p.provider,
        },
      },
    });
    const entry = await this.prisma.paymentGatewayCatalogEntry.findFirst({
      where: {
        key: p.provider,
        OR: [{ restaurantId: p.restaurantId }, { restaurantId: null }],
      },
      orderBy: { restaurantId: 'desc' },
    });
    const adapter = getAdapter(entry?.adapter);
    if (!conn || !adapter) throw new NotFoundException('Payment not found');
    if (!adapter.simulateCardPresentment) {
      throw new BadRequestException(
        'This gateway has no simulated card reader',
      );
    }

    try {
      await adapter.simulateCardPresentment(
        this.gateways.context(p.restaurantId, conn, p.mode),
      );
    } catch (e) {
      const msg =
        e instanceof GatewayError ? e.message : 'Could not simulate the card';
      this.logger.warn(`Card simulation failed for ${p.id}: ${msg}`);
      throw new BadRequestException(msg);
    }
    // The reader acknowledges asynchronously; refresh() is throttled, so drop
    // the last-fetch mark to make this immediate re-read actually hit Stripe.
    this.lastFetch.delete(p.id);
    return this.refresh(p.id, scope);
  }

  // A provider call runs outside the database. A slower poll or webhook must
  // not reopen a terminal attempt, or expire one already claimed for checkout.
  private async updateUnclaimed(
    id: string,
    statuses: GatewayPaymentStatus[],
    data: Prisma.GatewayPaymentUpdateManyMutationInput,
  ) {
    await this.prisma.gatewayPayment.updateMany({
      where: { id, status: { in: statuses }, appliedAt: null },
      data,
    });
    return this.prisma.gatewayPayment.findUniqueOrThrow({ where: { id } });
  }

  /** Settles the order once, however many times this is reached. */
  private async apply(
    p: GatewayPayment,
    providerPaymentId: string | null,
    remote?: RemoteStatus,
  ) {
    if (p.mode === 'TEST') {
      // A test payment proves the wiring but moved no money, so it must not
      // mark a real order as paid.
      return this.updateUnclaimed(p.id, ['CREATED', 'NEEDS_REVIEW'], {
        status: 'SUCCEEDED',
        providerPaymentId,
        note: 'Test payment: no real money moved and the order was left unpaid.',
      });
    }
    // Atomic claim: only one caller (webhook, return page, poll) gets past this.
    const claimed = await this.prisma.gatewayPayment.updateMany({
      where: {
        id: p.id,
        appliedAt: null,
        status: { in: ['CREATED', 'NEEDS_REVIEW'] },
      },
      data: {
        appliedAt: new Date(),
        providerPaymentId,
        ...(remote?.cardFunding ? { cardFunding: remote.cardFunding } : {}),
        ...(remote?.cardTerminal
          ? {
              cardTerminalLines: JSON.stringify(
                cardTerminalLines(
                  remote.cardTerminal,
                  fromMinor(p.amountMinor, p.currency).toFixed(2) +
                    ' ' +
                    p.currency,
                ),
              ),
            }
          : {}),
      },
    });
    if (claimed.count === 0) {
      const current = await this.prisma.gatewayPayment.findUniqueOrThrow({
        where: { id: p.id },
      });
      if (current.appliedAt && current.status !== 'SUCCEEDED') {
        // The crash window: another caller (or an earlier process) claimed the
        // payment, checkout committed, but the final status write never ran.
        // Check for the local Payment that checkout creates with our id as its
        // requestId, then finalize or flag it. Never silently return CREATED.
        const settled = await this.prisma.payment.findFirst({
          where: { orderId: current.orderId, clientRequestId: current.id },
          select: { id: true },
        });
        if (settled) {
          // Checkout committed before the kitchen release ran. Release now;
          // this is a no-op if the original owner already did it.
          try {
            await this.orders.releaseHeldOrder(
              current.branchId,
              current.orderId,
            );
          } catch (e) {
            this.logger.error(
              `Could not release order ${current.orderId} during recovery: ${(e as Error).message}`,
            );
          }
          return this.prisma.gatewayPayment.update({
            where: { id: current.id },
            data: { status: 'SUCCEEDED', note: null },
          });
        }
        // A second confirmation can arrive while the claim owner is still in
        // checkout. Give it time to commit before calling the claim abandoned.
        if (
          current.appliedAt &&
          Date.now() - current.appliedAt.getTime() < RECOVERY_ABANDONED_MS
        ) {
          return current;
        }
        // Conditional: the owner may have committed checkout (and written
        // SUCCEEDED) while we were looking. Never overwrite that result.
        await this.prisma.gatewayPayment.updateMany({
          where: {
            id: current.id,
            appliedAt: current.appliedAt,
            status: { in: ['CREATED', 'NEEDS_REVIEW'] },
          },
          data: {
            status: 'NEEDS_REVIEW',
            note: 'Payment was claimed but no local payment was recorded. Check the provider before retrying.',
          },
        });
        return this.prisma.gatewayPayment.findUniqueOrThrow({
          where: { id: current.id },
        });
      }
      return current;
    }
    try {
      // Zero-decimal currencies (JPY/KRW/VND...) are charged as whole units,
      // while the books keep two decimals. A 94.50 balance becomes a 95-unit
      // charge; recording 95 would over-tender and flag a confirmed payment
      // as NEEDS_REVIEW. Cap the booked amount at what the bill still owes.
      const bill = await this.orders.previewBill(p.branchId, p.orderId, {});
      const balanceDue = Number(bill.balanceDue);
      const booked = Math.min(fromMinor(p.amountMinor, p.currency), balanceDue);
      await this.orders.checkout(p.branchId, p.orderId, p.createdById, {
        payments: [
          {
            method: 'CARD',
            amount: booked,
            reference:
              `${p.provider}:${providerPaymentId ?? p.providerRef}`.slice(
                0,
                120,
              ),
            cardFunding: remote?.cardFunding ?? undefined,
            cardTerminalLines: remote?.cardTerminal
              ? cardTerminalLines(
                  remote.cardTerminal,
                  booked.toFixed(2) + ' ' + p.currency,
                )
              : undefined,
          },
        ],
        allowPartial: true,
        requestId: p.id,
      });
      // A table order that was waiting for this payment goes to the kitchen now, never before.
      // Isolated: a problem releasing the order must never turn a confirmed payment into "needs review".
      try {
        await this.orders.releaseHeldOrder(p.branchId, p.orderId);
      } catch (e) {
        this.logger.error(
          `Could not release order ${p.orderId} after payment: ${(e as Error).message}`,
        );
      }
      return await this.prisma.gatewayPayment.update({
        where: { id: p.id },
        data: { status: 'SUCCEEDED', note: null },
      });
    } catch (e) {
      // Money was taken but the bill would not accept it (changed, cancelled,
      // already paid). Never drop it silently: release the claim and flag it.
      this.logger.error(
        `Could not settle order ${p.orderId} for ${p.id}: ${(e as Error).message}`,
      );
      return this.prisma.gatewayPayment.update({
        where: { id: p.id },
        data: {
          status: 'NEEDS_REVIEW',
          appliedAt: null,
          note: `Payment received but the order could not be settled: ${(e as Error).message}`.slice(
            0,
            300,
          ),
        },
      });
    }
  }

  // ----- webhook -----------------------------------------------------------------

  async webhook(
    restaurantId: string,
    provider: string,
    mode: GatewayModeKey,
    headers: Record<string, string | undefined>,
    rawBody: string,
  ) {
    const conn = await this.prisma.paymentGatewayConnection.findUnique({
      where: { restaurantId_provider: { restaurantId, provider } },
    });
    const entry = await this.prisma.paymentGatewayCatalogEntry.findFirst({
      where: { key: provider, OR: [{ restaurantId }, { restaurantId: null }] },
      orderBy: { restaurantId: 'desc' },
    });
    const adapter = getAdapter(entry?.adapter);
    // One generic answer for every kind of failure, so the endpoint tells a caller nothing.
    if (!conn || !adapter) throw new WebhookRejected();

    let verified: VerifiedWebhook;
    try {
      verified = adapter.verifyWebhook(
        this.gateways.context(restaurantId, conn, mode),
        headers,
        rawBody,
      );
    } catch {
      throw new WebhookRejected();
    }

    // Only the signed-body hash is trusted for dedup. The legacy header is
    // not covered by the provider's HMAC, so a holder of a valid signed body
    // could pair it with an arbitrary old id and suppress a real event. A
    // legacy-only match therefore still runs refresh; both keys are recorded
    // afterwards so later deliveries of the same body hash dedupe normally.
    const keys = [
      verified.eventId,
      ...(verified.legacyEventId && verified.legacyEventId !== verified.eventId
        ? [verified.legacyEventId]
        : []),
    ];
    const flightKey = `${provider}:${mode}:${verified.eventId}`;
    const inFlight = this.inFlightWebhooks.get(flightKey);
    if (inFlight) {
      await inFlight;
      return { duplicate: true };
    }
    // Claim the key synchronously before ANY await, so a second delivery
    // arriving in the same tick sees the in-flight promise and waits.
    let finish!: () => void;
    const claim = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.inFlightWebhooks.set(flightKey, claim);

    try {
      const seen = await this.prisma.gatewayWebhookEvent.findUnique({
        where: {
          provider_mode_eventId: { provider, mode, eventId: verified.eventId },
        },
      });
      if (seen) return { duplicate: true };

      if (verified.providerRef) {
        const p = await this.prisma.gatewayPayment.findFirst({
          where: {
            restaurantId,
            provider,
            mode,
            providerRef: verified.providerRef,
          },
        });
        // Bypass the polling throttle: a signed event is a reason to look now.
        if (p) {
          this.lastFetch.delete(p.id);
          await this.refresh(p.id);
        }
      }
      // Recorded only after successful handling, so a failure is retried by
      // the provider.
      await this.prisma.gatewayWebhookEvent
        .createMany({
          data: keys.map((eventId) => ({ provider, mode, eventId })),
          skipDuplicates: true,
        })
        .catch(() => undefined);
      return { duplicate: false };
    } finally {
      this.inFlightWebhooks.delete(flightKey);
      finish();
    }
  }

  // ----- refunds -------------------------------------------------------------

  /**
   * Sends money back through the gateway that took it, then records the local
   * Refund. Order of operations is chosen so a failure can never lose track of
   * money: reserve -> provider (once) -> local record -> done. Anything
   * ambiguous (timeout, provider ok but local record failed) is flagged for a
   * person instead of being retried or guessed.
   */
  async refund(
    restaurantId: string,
    branchId: string,
    gatewayPaymentId: string,
    userId: string,
    input: {
      amount: number;
      reason?: string;
      returnedItems?: RefundDto['returnedItems'];
    },
  ) {
    const p = await this.prisma.gatewayPayment.findFirst({
      where: { id: gatewayPaymentId, restaurantId, branchId },
    });
    if (!p) throw new NotFoundException('Payment not found');
    if (p.mode === 'TEST') {
      throw new BadRequestException(
        'A test payment moved no money, so there is nothing to refund',
      );
    }
    if (p.status !== 'SUCCEEDED' || !p.appliedAt || !p.providerPaymentId) {
      throw new BadRequestException(
        'Only a confirmed, settled online payment can be refunded this way',
      );
    }
    const conn = await this.prisma.paymentGatewayConnection.findUnique({
      where: { restaurantId_provider: { restaurantId, provider: p.provider } },
    });
    const entry = await this.prisma.paymentGatewayCatalogEntry.findFirst({
      where: {
        key: p.provider,
        OR: [{ restaurantId }, { restaurantId: null }],
      },
      orderBy: { restaurantId: 'desc' },
    });
    const adapter = getAdapter(entry?.adapter);
    if (!conn || !adapter?.refund) {
      throw new BadRequestException(
        `${adapter?.name ?? 'This gateway'} refunds cannot be sent from TellerKlar. Refund it in the provider dashboard and record it as an Other refund.`,
      );
    }
    const amountMinor = toMinor(input.amount, p.currency);
    if (amountMinor <= 0)
      throw new BadRequestException('Enter an amount to refund');

    // Reserve the amount in one transaction. Both the order row and the
    // payment row are locked here: checking the local refundable balance
    // before the transaction let two concurrent gateway refunds on the same
    // order both pass, reach the provider, and pay the customer twice before
    // the local `orders.refund()` row lock rejected the second one.
    const row = await this.prisma.$transaction(async (tx) => {
      const lockedOrder = await tx.order.updateMany({
        where: { id: p.orderId, branchId },
        data: { updatedAt: new Date() },
      }); // per-order row lock
      if (lockedOrder.count === 0) {
        throw new BadRequestException('Only a paid order can be refunded');
      }
      await tx.gatewayPayment.update({
        where: { id: p.id },
        data: { updatedAt: new Date() },
      }); // row lock
      const order = await tx.order.findFirst({
        where: { id: p.orderId, branchId },
        select: { totalAmount: true, status: true },
      });
      if (!order || order.status !== 'PAID') {
        throw new BadRequestException('Only a paid order can be refunded');
      }
      const prior = await tx.refund.aggregate({
        where: { orderId: p.orderId },
        _sum: { amount: true },
      });
      // Refunds already sent to a provider but not yet recorded locally also
      // count against the order, otherwise a second payment on the same order
      // could exceed the book's refundable amount while the first is in flight.
      const heldForOrder = await tx.gatewayRefund.findMany({
        where: {
          orderId: p.orderId,
          // Once linked to a local Refund the amount is already in `prior`.
          // Counting it here as well would report only half the balance after
          // a successful refund. The per-payment limit below still counts all
          // rows, since that limits how much this payment can ever refund.
          refundId: null,
          status: { in: ['PENDING', 'SUCCEEDED', 'NEEDS_REVIEW'] },
          currency: p.currency,
        },
        select: { amountMinor: true },
      });
      const heldLocal = round2(
        heldForOrder.reduce(
          (sum, r) => sum + fromMinor(r.amountMinor, p.currency),
          0,
        ),
      );
      const localLeft = round2(
        Number(order.totalAmount) - Number(prior._sum.amount ?? 0) - heldLocal,
      );
      if (input.amount > localLeft) {
        throw new BadRequestException(
          `Only ${localLeft} remains refundable on this order`,
        );
      }
      const held = await tx.gatewayRefund.aggregate({
        where: {
          gatewayPaymentId: p.id,
          status: { in: ['PENDING', 'SUCCEEDED', 'NEEDS_REVIEW'] },
        },
        _sum: { amountMinor: true },
      });
      const left = p.amountMinor - (held._sum.amountMinor ?? 0);
      if (amountMinor > left) {
        throw new BadRequestException(
          `Only ${fromMinor(left, p.currency)} ${p.currency} of this payment can still be refunded`,
        );
      }
      return tx.gatewayRefund.create({
        data: {
          restaurantId,
          gatewayPaymentId: p.id,
          orderId: p.orderId,
          provider: p.provider,
          amountMinor,
          currency: p.currency,
          reason: input.reason,
          createdById: userId,
        },
      });
    });

    let providerRefundId: string;
    let providerState: 'DONE' | 'PENDING' = 'DONE';
    try {
      const r = await adapter.refund(
        this.gateways.context(restaurantId, conn, p.mode),
        {
          providerPaymentId: p.providerPaymentId,
          amountMinor,
          currency: p.currency,
          reference: row.id,
        },
      );
      providerRefundId = r.providerRefundId;
      providerState = r.state ?? 'DONE';
    } catch (e) {
      // Only an explicit client rejection proves the refund did not happen.
      // A 429 or 5xx may be returned *after* the provider accepted it, so it
      // must keep the hold and go to review rather than releasing it here.
      const status = e instanceof GatewayError ? e.status : undefined;
      const definite =
        status !== undefined && DEFINITE_REFUND_REJECTIONS.has(status);
      const msg = e instanceof GatewayError ? e.message : 'Refund failed';
      await this.prisma.gatewayRefund.update({
        where: { id: row.id },
        data: definite
          ? { status: 'FAILED', note: msg.slice(0, 300) }
          : {
              status: 'NEEDS_REVIEW',
              note: 'The provider did not answer, so it is unknown whether the refund went through. Check the provider dashboard before trying again.',
            },
      });
      throw new BadRequestException(
        definite
          ? msg
          : 'The provider did not answer. Check the provider dashboard before trying again; no refund was recorded here.',
      );
    }

    try {
      await this.orders.refund(
        branchId,
        p.orderId,
        userId,
        {
          amount: input.amount,
          method: 'CARD',
          cardFunding: p.cardFunding ?? undefined,
          cardTerminalLines: safeLines(p.cardTerminalLines),
          reason: input.reason
            ? `${input.reason} (via ${adapter.name})`
            : `Refunded via ${adapter.name}`,
          returnedItems: input.returnedItems,
        },
        undefined,
        row.id, // OrdersService links the reservation in its own transaction.
      );
      await this.prisma.gatewayRefund.update({
        where: { id: row.id },
        data: {
          // A provider that accepted the refund but has not finalised it must
          // stay reconcilable. A SUCCEEDED row is never revisited by
          // refundsNeedingReview(), so a later reversal would go unnoticed.
          // The local Refund above is linked via `refundId`, so the hold is
          // already counted in the book's paid-back total either way.
          status: providerState === 'PENDING' ? 'PENDING' : 'SUCCEEDED',
          providerRefundId,
          note:
            providerState === 'PENDING'
              ? 'The provider accepted this refund but has not finalised it yet. Its status is checked automatically.'
              : null,
        },
      });
      return {
        ok: true,
        providerRefundId,
        amount: input.amount,
        currency: p.currency,
      };
    } catch (e) {
      this.logger.error(
        `Refund ${row.id} sent to ${p.provider} but not recorded: ${(e as Error).message}`,
      );
      await this.prisma.gatewayRefund.update({
        where: { id: row.id },
        data: {
          status: 'NEEDS_REVIEW',
          providerRefundId,
          note: `Refunded at ${adapter.name} but could not be recorded in TellerKlar: ${(e as Error).message}`.slice(
            0,
            300,
          ),
        },
      });
      throw new ConflictException(
        `The refund was sent to ${adapter.name} but could not be recorded here. It is flagged for review under Settings → Payments.`,
      );
    }
  }

  /**
   * Ask the provider what happened to a refund whose result was never written.
   * We only change our row; we never re-send money or invent a local Refund.
   * A confirmed-but-unrecorded refund stays in the review list for an operator.
   */
  private async reconcileStaleRefund(r: GatewayRefund) {
    if (!r.providerRefundId) return; // provider call never got far enough to identify it
    const [payment, connection, entry] = await Promise.all([
      this.prisma.gatewayPayment.findUnique({
        where: { id: r.gatewayPaymentId },
        select: { mode: true },
      }),
      this.prisma.paymentGatewayConnection.findUnique({
        where: {
          restaurantId_provider: {
            restaurantId: r.restaurantId,
            provider: r.provider,
          },
        },
      }),
      this.prisma.paymentGatewayCatalogEntry.findFirst({
        where: {
          key: r.provider,
          OR: [{ restaurantId: r.restaurantId }, { restaurantId: null }],
        },
        orderBy: { restaurantId: 'desc' },
      }),
    ]);
    if (!payment || !connection) return;
    const adapter = getAdapter(entry?.adapter);
    if (!adapter?.fetchRefundStatus) return;
    try {
      const remote = await adapter.fetchRefundStatus(
        this.gateways.context(r.restaurantId, connection, payment.mode),
        r.providerRefundId,
      );
      if (remote.state === 'DONE') {
        await this.prisma.gatewayRefund.updateMany({
          where: { id: r.id, status: 'PENDING', refundId: r.refundId },
          data: r.refundId
            ? {
                status: 'SUCCEEDED',
                providerRefundId: remote.providerRefundId,
                note: null,
              }
            : {
                status: 'NEEDS_REVIEW',
                providerRefundId: remote.providerRefundId,
                note: 'The provider confirms this refund succeeded, but no local Refund was recorded. Record it manually; do not retry here.',
              },
        });
      } else if (remote.state === 'FAILED') {
        // Releases the hold: FAILED rows are no longer counted as refundable.
        await this.prisma.gatewayRefund.updateMany({
          where: { id: r.id, status: 'PENDING', refundId: r.refundId },
          data: {
            // A linked row still backs a local Refund that reduces the order's
            // refundable balance. Leave it in the review list with its note;
            // marking it FAILED would hide it from the only place an operator
            // can see that manual intervention is needed.
            status: r.refundId ? 'NEEDS_REVIEW' : 'FAILED',
            note: r.refundId
              ? 'The provider confirms this refund failed, but a local Refund was already recorded and still counts against the order. The customer has not been paid back through the gateway: pay them another way, then use "Mark as settled outside the gateway" in Settings > Payments to close this entry.'
              : 'The provider confirms this refund failed.',
          },
        });
      }
      // PENDING stays PENDING and is surfaced in the review list.
    } catch {
      // Provider unreachable or unknown refund: leave the row untouched.
    }
  }

  /**
   * Closes a refund the operator has checked by hand. Never talks to the
   * provider and never moves money.
   *  - NOT_REFUNDED_AT_PROVIDER: only for an entry with no local Refund. The
   *    owner checked the provider dashboard and no refund exists, so the hold
   *    is released and the order can be refunded again.
   *  - SETTLED_OUTSIDE_GATEWAY: only for an entry whose local Refund exists
   *    (the provider failed it). The local Refund stays as the record that the
   *    customer was owed the money; the owner has paid them another way.
   * The conditional update makes a double click or two owners racing a no-op.
   */
  async resolveRefundReview(
    restaurantId: string,
    id: string,
    userId: string,
    outcome: 'NOT_REFUNDED_AT_PROVIDER' | 'SETTLED_OUTSIDE_GATEWAY',
    note: string,
  ) {
    const row = await this.prisma.gatewayRefund.findFirst({
      where: { id, restaurantId },
    });
    if (!row) throw new NotFoundException('Refund not found');
    if (row.status !== 'NEEDS_REVIEW') {
      throw new BadRequestException('This refund is not waiting for review');
    }
    const linked = !!row.refundId;
    if (outcome === 'NOT_REFUNDED_AT_PROVIDER' && linked) {
      throw new BadRequestException(
        'A local Refund is already recorded for this entry, so the hold cannot be released. If the customer has been paid another way, mark it as settled outside the gateway.',
      );
    }
    if (outcome === 'SETTLED_OUTSIDE_GATEWAY' && !linked) {
      throw new BadRequestException(
        'No local Refund was recorded for this entry. If you checked the provider dashboard and no refund exists, choose "not refunded at provider" to release the hold.',
      );
    }
    const result = await this.prisma.gatewayRefund.updateMany({
      where: { id, restaurantId, status: 'NEEDS_REVIEW' },
      data: {
        status: 'FAILED',
        note:
          outcome === 'SETTLED_OUTSIDE_GATEWAY'
            ? `Closed by an owner: the customer was paid back outside the gateway. ${note}`
            : `Closed by an owner after checking the provider: no refund exists there. ${note}`,
      },
    });
    if (result.count === 0) {
      throw new BadRequestException('This refund is not waiting for review');
    }
    this.logger.log(`gateway refund ${id} closed by ${userId}: ${outcome}`);
    return { id, status: 'FAILED' as const };
  }

  /** Refunds that need a person, newest first (shown on Settings > Payments). */
  async refundsNeedingReview(restaurantId: string) {
    // A PENDING row is committed before the provider call. If the process dies
    // before the follow-up write, nothing else resolves it, yet it keeps a
    // hold on the whole order. Surface stale ones for an operator to check in
    // the provider dashboard; we never auto-release or finalise them here.
    const staleBefore = new Date(Date.now() - 10 * 60_000);
    const where: Prisma.GatewayRefundWhereInput = {
      restaurantId,
      OR: [
        { status: 'NEEDS_REVIEW' },
        { status: 'PENDING', createdAt: { lt: staleBefore } },
      ],
    };
    const stale = await this.prisma.gatewayRefund.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    // Reconcile with the provider before showing the list, then re-read so the
    // statuses and notes reflect what we just learned.
    await Promise.all(
      stale
        .filter((r) => r.status === 'PENDING')
        .map((r) => this.reconcileStaleRefund(r)),
    );
    const rows = await this.prisma.gatewayRefund.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      provider: r.provider,
      hasLocalRefund: !!r.refundId,
      status: r.status,
      amountMinor: r.amountMinor,
      currency: r.currency,
      note:
        r.status === 'PENDING'
          ? 'Stuck before the provider result was recorded. Check the provider dashboard; do not retry here.'
          : r.note,
      providerRefundId: r.providerRefundId,
      createdAt: r.createdAt,
    }));
  }

  async refundsForOrder(restaurantId: string, orderId: string) {
    const rows = await this.prisma.gatewayRefund.findMany({
      where: { restaurantId, orderId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      gatewayPaymentId: r.gatewayPaymentId,
      amountMinor: r.amountMinor,
      currency: r.currency,
      status: r.status,
      note: r.note,
      createdAt: r.createdAt,
    }));
  }

  // ----- reads -------------------------------------------------------------------

  async forOrder(restaurantId: string, branchId: string, orderId: string) {
    const rows = await this.prisma.gatewayPayment.findMany({
      where: { restaurantId, branchId, orderId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const refunds = await this.prisma.gatewayRefund.groupBy({
      by: ['gatewayPaymentId'],
      where: {
        restaurantId,
        orderId,
        status: { in: ['PENDING', 'SUCCEEDED', 'NEEDS_REVIEW'] },
      },
      _sum: { amountMinor: true },
    });
    const held = new Map(
      refunds.map((g) => [g.gatewayPaymentId, g._sum.amountMinor ?? 0]),
    );
    return rows.map((r) => ({
      ...this.present(r),
      refundableMinor:
        r.status === 'SUCCEEDED' && r.mode === 'LIVE' && r.appliedAt
          ? r.amountMinor - (held.get(r.id) ?? 0)
          : 0,
    }));
  }

  /** What a cashier needs to know to offer online payment, and nothing secret. */
  async activeSummary(restaurantId: string) {
    const a = await this.gateways.active(restaurantId);
    if (!a) return null;
    const keys =
      a.connection.mode === 'TEST'
        ? a.connection.testKeys
        : a.connection.liveKeys;
    const ready = a.adapter.fields
      .filter((f) => f.required)
      .every((f) => keys.includes(f.key));
    if (!ready) return null;
    return {
      provider: a.connection.provider,
      name: a.adapter.name,
      mode: a.connection.mode,
      requiresCustomerPhone: !!a.adapter.requiresCustomerPhone,
    };
  }

  /** Latest payments across the restaurant, so setup and flagged items can be inspected. */
  async recent(restaurantId: string) {
    const rows = await this.prisma.gatewayPayment.findMany({
      where: { restaurantId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map((r) => this.present(r));
  }

  /** Everything the payer-facing return page may learn: a status word, nothing else. */
  async publicStatus(id: string) {
    // Distinguish "no such payment" from a failure during settlement
    // recovery: the return page should retry operational errors, not tell the
    // customer their payment vanished.
    const exists = await this.prisma.gatewayPayment.findFirst({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Payment not found');
    const p = await this.refresh(id);
    return { status: p.status, test: p.mode === 'TEST' };
  }

  private present(p: GatewayPayment) {
    return {
      id: p.id,
      orderId: p.orderId,
      provider: p.provider,
      mode: p.mode,
      status: p.status,
      amountMinor: p.amountMinor,
      currency: p.currency,
      checkoutUrl: p.checkoutUrl,
      note: p.note,
      createdAt: p.createdAt,
    };
  }
}
