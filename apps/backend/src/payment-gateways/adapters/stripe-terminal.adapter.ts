import { createHash } from 'crypto';
import {
  GatewayError,
  type CreatePaymentInput,
  type CreatePaymentResult,
  type GatewayContext,
  type PaymentGatewayAdapter,
  type RefundResult,
  type RefundInput,
  type RefundRemoteStatus,
  type RemoteStatus,
  type TestOutcome,
  type VerifiedWebhook,
} from './adapter';
import { gatewayFetch } from './http';
import { hmacHex, safeEqual } from './signature';
import { stripeAdapter } from './stripe.adapter';

// Stripe Terminal (server-driven). A PaymentIntent is created server-side and
// handed to a assigned physical reader; the reader collects the card and the
// same secret key is polled (and webhooked) for the outcome. Docs:
//   https://docs.stripe.com/api/payment_intents/create (card_present)
//   https://docs.stripe.com/api/terminal/readers/process_payment_intent
//   https://docs.stripe.com/terminal/payments/collect-card-payment
const API = 'https://api.stripe.com';
const TOLERANCE_SECONDS = 300;

const form = (pairs: [string, string][]) =>
  pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

const auth = (c: GatewayContext) => ({
  Authorization: `Bearer ${c.credentials.secretKey}`,
});

const readerFieldHelp =
  'Dashboard → Terminal → Readers, or POST /v1/terminal/readers. Starts with tmr_. For the test simulator use the registration code "simulated-wpe" when creating the reader.';

interface ReaderAction {
  type?: string;
  status?: string;
  failure_code?: string | null;
  failure_message?: string | null;
  process_payment_intent?: { payment_intent?: string | null } | null;
}
interface Reader {
  object?: string;
  id?: string;
  label?: string;
  device_type?: string;
  status?: string;
  serial_number?: string;
  action?: ReaderAction | null;
}

/** A reader busy with an earlier attempt must be cleared before a new one. */
async function freeReader(ctx: GatewayContext, readerId: string) {
  const r = await gatewayFetch<Reader>(
    `${API}/v1/terminal/readers/${encodeURIComponent(readerId)}`,
    { headers: auth(ctx) },
  );
  if (r.action?.status === 'in_progress') {
    // Cancel the stale action; if this fails the process call below fails
    // with a readable "reader busy" error, so the error is never swallowed
    // silently. A no-op cancel_action on an idle reader is accepted by Stripe.
    await gatewayFetch(
      `${API}/v1/terminal/readers/${encodeURIComponent(readerId)}/cancel_action`,
      { method: 'POST', headers: auth(ctx), body: '' },
    );
  }
  return r;
}

export const stripeTerminalAdapter: PaymentGatewayAdapter = {
  key: 'stripe-terminal',
  name: 'Stripe Terminal',
  docsUrl: 'https://docs.stripe.com/terminal/payments/collect-card-payment',
  integration: 'Cloud-terminal: PaymentIntent handed to a Stripe reader',
  limitations: [
    'Needs a Stripe Terminal reader assigned to this restaurant; the bill closes only when Stripe confirms the card charge.',
    'A card payment that the customer abandons on the reader stays "waiting" until the bill is paid another way and the cashier issues a new attempt; Stripe does not report abandoned reader sessions through this API surface.',
    'No customer-facing QR/link payment: a terminal charge is started from the POS checkout panel; the guest QR pay page needs a hosted-checkout gateway like Stripe Checkout.',
    'Test mode only settles against the simulated reader (registration code simulated-wpe); no real money moves.',
  ],
  fields: [
    {
      key: 'secretKey',
      label: 'Secret or restricted API key',
      secret: true,
      required: true,
      help: 'Dashboard → Developers → API keys. A restricted key needs write access to PaymentIntents and Terminal readers.',
      validate: stripeAdapter.fields[0].validate,
    },
    {
      key: 'readerId',
      label: 'Terminal reader ID (tmr_…)',
      secret: false,
      required: true,
      help: readerFieldHelp,
      validate: (v) =>
        v.startsWith('tmr_') ? null : 'A reader ID starts with tmr_',
    },
    {
      key: 'webhookSecret',
      label: 'Webhook signing secret',
      secret: true,
      required: true,
      help: 'Starts with whsec_. Create a webhook endpoint for payment_intent.succeeded, payment_intent.payment_failed, payment_intent.canceled and payment_intent.amount_capturable_updated.',
      validate: (v) =>
        v.startsWith('whsec_') ? null : 'A signing secret starts with whsec_',
    },
  ],

  async testConnection(ctx): Promise<TestOutcome> {
    try {
      const r = await gatewayFetch<Reader>(
        `${API}/v1/terminal/readers/${encodeURIComponent(ctx.credentials.readerId)}`,
        { headers: auth(ctx) },
      );
      if (r.object !== undefined && !r.id)
        return { ok: false, message: 'Stripe returned no reader for that ID' };
      return {
        ok: true,
        message: `Reader ${r.label ?? r.id} (${r.device_type ?? '?'}) is ${r.status ?? 'unknown'}.`,
      };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },

  /**
   * TEST mode only: simulate a customer tapping a card on the reader.
   *
   * A server-driven Terminal integration gets no automatic card presentment:
   * the PaymentIntent handed to the reader sits at requires_payment_method
   * until the test helper below is called. Docs:
   *   POST /v1/test_helpers/terminal/readers/{id}/present_payment_method
   *   https://docs.stripe.com/api/terminal/readers/present_payment_method
   * No real money is involved: the endpoint exists only in test mode, and
   * callers refuse to reach it in LIVE.
   */
  async simulateCardPresentment(ctx): Promise<void> {
    if (ctx.mode !== 'TEST') {
      throw new GatewayError(
        'Simulated card presentment is only available in Test mode',
        400,
      );
    }
    const readerId = ctx.credentials.readerId;
    if (!readerId) throw new GatewayError('No terminal reader is configured');

    // The reader must be running a process_payment_intent action; presenting
    // a card with nothing pending is rejected by Stripe. Checking first turns
    // that into a readable message instead of a confusing provider error.
    const r = await gatewayFetch<Reader>(
      `${API}/v1/terminal/readers/${encodeURIComponent(readerId)}`,
      { headers: auth(ctx) },
    );
    if (!r.action || r.action.type !== 'process_payment_intent') {
      throw new GatewayError(
        'The reader is not waiting for a card. Create the payment again and simulate the tap while it is waiting.',
        400,
      );
    }
    await gatewayFetch(
      `${API}/v1/test_helpers/terminal/readers/${encodeURIComponent(readerId)}/present_payment_method`,
      {
        method: 'POST',
        headers: {
          ...auth(ctx),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: '',
      },
    );
  },

  async createPayment(
    ctx,
    i: CreatePaymentInput,
  ): Promise<CreatePaymentResult> {
    const readerId = ctx.credentials.readerId;
    if (!readerId) throw new GatewayError('No terminal reader is configured');

    // Creating the intent and handing it to the reader are two provider calls;
    // both are idempotent on our reference, so a retry never double-charges.
    const pi = await gatewayFetch<{
      id: string;
      status: string;
    }>(`${API}/v1/payment_intents`, {
      method: 'POST',
      headers: {
        ...auth(ctx),
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': i.reference,
      },
      body: form([
        ['amount', String(i.amountMinor)],
        ['currency', i.currency.toLowerCase()],
        // `payment_method_types[]` was removed by Stripe (2026-11-18.endive):
        // the call now fails with "The `payment_method_types` parameter is no
        // longer supported". Terminal payments must name card_present in
        // `allowed_payment_method_types[]` instead. Verified against
        // https://docs.stripe.com/terminal/payments/collect-card-payment.md
        // (?terminal-sdk-platform=server-driven) on 2026-12-10.
        ['allowed_payment_method_types[]', 'card_present'],
        ['capture_method', 'automatic'],
        ['metadata[gatewayPaymentId]', i.reference],
        ['description', i.description.slice(0, 500)],
      ]),
    });

    await freeReader(ctx, readerId);

    const r = await gatewayFetch<Reader>(
      `${API}/v1/terminal/readers/${encodeURIComponent(readerId)}/process_payment_intent`,
      {
        method: 'POST',
        headers: {
          ...auth(ctx),
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': `${i.reference}-process`,
        },
        body: form([['payment_intent', pi.id]]),
      },
    );
    if (r.action?.failure_code) {
      throw new GatewayError(
        `The reader rejected the payment (${r.action.failure_code})`,
        400,
      );
    }
    // No checkout URL exists for a physical terminal; the POS watches the
    // payment status instead. providerRef is the PaymentIntent id.
    return { providerRef: pi.id, checkoutUrl: '' };
  },

  async fetchStatus(ctx, providerRef): Promise<RemoteStatus> {
    const p = await gatewayFetch<{
      id: string;
      status: string;
      amount: number;
      amount_received: number;
      currency: string;
      metadata?: Record<string, string>;
      latest_charge?:
        | string
        | {
            id: string;
            created?: number | null;
            payment_method_details?:
              | {
                  card?: {
                    funding?: string;
                    brand?: string;
                    description?: string | null;
                    last4?: string;
                  } | null;
                  card_present?: {
                    funding?: string;
                    brand?: string;
                    description?: string | null;
                    last4?: string;
                    network?: string;
                    reader?: string | null;
                    receipt?: {
                      authorization_code?: string | null;
                    } | null;
                  } | null;
                }
              | null;
          }
        | null;
    }>(
      `${API}/v1/payment_intents/${encodeURIComponent(providerRef)}` +
        '?expand[]=latest_charge.payment_method_details',
      { headers: auth(ctx) },
    );
    // A PI handed to a reader sits at "requires_payment_method" until a card
    // is presented, so that status alone cannot distinguish "the customer is
    // tapping now" from "everyone walked away". The reader's action decides:
    // busy or finished (failed/succeeded collection) keeps the attempt live;
    // an idle reader with an uncollected PI is an abandoned attempt.
    let readerBusy = false;
    const readerId = ctx.credentials.readerId;
    if (p.status === 'requires_payment_method' && readerId) {
      try {
        const r = await gatewayFetch<Reader>(
          `${API}/v1/terminal/readers/${encodeURIComponent(readerId)}`,
          { headers: auth(ctx) },
        );
        readerBusy = !!r.action && r.action.status !== 'failed';
      } catch {
        // Reader unreachable: never expire a live attempt because of it.
        readerBusy = true;
      }
    }
    const state: RemoteStatus['state'] =
      p.status === 'succeeded'
        ? 'PAID'
        : p.status === 'canceled'
          ? 'EXPIRED'
          : p.status === 'requires_payment_method' && !readerBusy
            ? // The reader never collected a card (abandoned, or the action
              // already failed); treat it like an expired link so the cashier
              // can retry.
              'EXPIRED'
            : 'PENDING';
    const paid = p.status === 'succeeded' ? p.amount_received || p.amount : 0;
    const charge =
      typeof p.latest_charge === 'string'
        ? p.latest_charge
        : (p.latest_charge?.id ?? null);
    // The funding of the card the reader collected (debit/credit/...): the
    // German fiscal receipt must book EC- vs Kreditkarte from it, so it
    // travels with the status instead of being dropped here.
    const details =
      typeof p.latest_charge === 'object' && p.latest_charge !== null
        ? (p.latest_charge.payment_method_details ?? null)
        : null;
    const cardFunding =
      details?.card?.funding ??
      details?.card_present?.funding ??
      null;
    // Terminal readers collect card_present charges; the physical-card block
    // (brand, last4, authorisation, reading reader) is what the fiscal
    // receipt's pay-item lines need. Null when it is not a card charge.
    const cp = details?.card_present;
    const readerRef = cp?.reader;
    let readerSerial: string | null = readerRef ?? null;
    if (readerRef && readerRef === readerId) {
      // readerId is the reader's id (tmr_…); resolve its serial for the slip.
      try {
        const r = await gatewayFetch<Reader>(
          `${API}/v1/terminal/readers/${encodeURIComponent(readerRef)}`,
          { headers: auth(ctx) },
        );
        readerSerial = r.serial_number ?? r.id ?? readerRef;
      } catch {
        readerSerial = readerRef; // never lose the block over a lookup failure
      }
    }
    const cardTerminal = cp
      ? {
          network: cp.network ?? cp.brand ?? 'CARD',
          description: cp.description ?? null,
          last4: String(cp.last4 ?? '').padStart(4, 'X'),
          authorizationCode: cp.receipt?.authorization_code ?? null,
          readerId: readerSerial,
          chargedAt:
            (p.latest_charge as { created?: number | null }).created != null
              ? new Date(
                  (p.latest_charge as { created: number }).created * 1000,
                ).toISOString()
              : null,
        }
      : null;
    return {
      state,
      paidMinor: paid,
      requestedMinor: p.amount,
      currency: (p.currency ?? '').toUpperCase(),
      reference: p.metadata?.gatewayPaymentId ?? null,
      providerPaymentId: charge ?? p.id,
      cardFunding,
      cardTerminal,
    };
  },

  // Refunds work against the captured PaymentIntent exactly like hosted
  // Checkout; the same secret key and Stripe refund endpoints apply.
  refund(ctx, i: RefundInput): Promise<RefundResult> {
    return stripeAdapter.refund!(ctx, i);
  },
  fetchRefundStatus(ctx, providerRefundId): Promise<RefundRemoteStatus> {
    return stripeAdapter.fetchRefundStatus!(ctx, providerRefundId);
  },

  verifyWebhook(ctx, headers, rawBody): VerifiedWebhook {
    const secret = ctx.credentials.webhookSecret;
    const header = headers['stripe-signature'];
    if (!secret || !header) throw new GatewayError('Missing webhook signature');
    let t = '';
    const v1: string[] = [];
    for (const part of header.split(',')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k === 't') t = v;
      else if (k === 'v1') v1.push(v); // v0 and any other scheme are ignored
    }
    const ts = Number(t);
    if (!ts || v1.length === 0)
      throw new GatewayError('Malformed webhook signature');
    if (Math.abs(Date.now() / 1000 - ts) > TOLERANCE_SECONDS) {
      throw new GatewayError('Webhook timestamp outside the allowed window');
    }
    const expected = hmacHex(secret, `${t}.${rawBody}`);
    if (!v1.some((sig) => safeEqual(sig, expected))) {
      throw new GatewayError('Webhook signature mismatch');
    }
    const ev = JSON.parse(rawBody) as {
      id?: string;
      type?: string;
      data?: { object?: { id?: string; object?: string } };
    };
    const obj = ev.data?.object;
    const about =
      ev.type?.startsWith('payment_intent.') &&
      obj?.object === 'payment_intent';
    return {
      eventId: ev.id ?? createHash('sha256').update(rawBody).digest('hex'),
      providerRef: about && obj?.id ? obj.id : null,
    };
  },
};
