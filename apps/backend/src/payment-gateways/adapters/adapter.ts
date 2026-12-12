// The contract every payment gateway implements. Each adapter owns its
// provider's request shapes, status vocabulary and webhook signature scheme;
// nothing outside this folder knows how any one gateway works.
//
// Security rule for adapters: a webhook only PROVES the sender and names the
// payment. It never decides the outcome. The outcome always comes from
// `fetchStatus`, a server-to-server call made with the merchant's secret.

export type GatewayModeKey = 'TEST' | 'LIVE';

export interface GatewayField {
  key: string;
  label: string;
  /** Secret fields are encrypted at rest, write-only in the UI, never returned. */
  secret: boolean;
  required: boolean;
  help?: string;
  /** Shape check run before saving, e.g. key prefix per mode. */
  validate?: (value: string, mode: GatewayModeKey) => string | null;
}

export interface GatewayContext {
  mode: GatewayModeKey;
  credentials: Record<string, string>;
}

export interface CreatePaymentInput {
  amountMinor: number;
  currency: string;
  /** Our GatewayPayment id; the provider echoes it back. */
  reference: string;
  description: string;
  returnUrl: string;
  /** Server-to-server notification URL, for providers that take one per request. */
  notifyUrl: string;
  customer?: { name?: string; phone?: string; email?: string };
}

export interface CreatePaymentResult {
  providerRef: string;
  checkoutUrl: string;
}

export interface RemoteStatus {
  state: 'PAID' | 'PENDING' | 'FAILED' | 'EXPIRED';
  /** What the provider says was actually paid (minor units). */
  paidMinor: number;
  /** What the provider says was requested (minor units). */
  requestedMinor: number;
  currency: string;
  /** Our reference as the provider stored it, when it echoes one. */
  reference?: string | null;
  providerPaymentId?: string | null;
  /**
   * Card funding the provider reported for the captured charge
   * ('debit' | 'credit' | 'prepaid' | ...), when the payment was a card.
   * Distinguishes EC-/Debitkarte from Kreditkarte in the German fiscal
   * receipt; optional because links, wallets and non-card providers have none.
   */
  cardFunding?: string | null;
  /**
   * Terminal-charge details the provider reported for a card payment, when
   * it exposes them: card network, masked number, authorisation code and the
   * reading reader. Rendered as cbPayItemLines on the German fiscal receipt
   * and on the printed bill. Null for non-card and non-terminal charges.
   */
  cardTerminal?: {
    /** Card network / brand, e.g. 'visa' or 'mastercard'. */
    network: string;
    /** Provider's product description, e.g. 'Visa Classic'; null when absent. */
    description?: string | null;
    /** Last four digits of the PAN. */
    last4: string;
    /** Provider's authorisation code, null when the charge carries none. */
    authorizationCode: string | null;
    /** Serial/ID of the reader that collected the card. */
    readerId: string | null;
    /** Charging moment as an ISO-8601 string (UTC). */
    chargedAt: string | null;
  } | null;
}

export interface VerifiedWebhook {
  /** Unique per provider event, for duplicate suppression. */
  eventId: string;
  /**
   * A provider-supplied id that older deployments used as the dedup key. It
   * is untrusted, so it is only used to recognise events recorded before we
   * switched to signed-body hashes — never as the primary key.
   */
  legacyEventId?: string | null;
  /** The hosted checkout this event is about, or null if it is not about one. */
  providerRef: string | null;
}

export interface RefundInput {
  /** The provider's id for the captured payment (what the refund is made against). */
  providerPaymentId: string;
  amountMinor: number;
  currency: string;
  /** Our GatewayRefund id; used as the provider-side idempotency key where one exists. */
  reference: string;
}

export interface RefundResult {
  providerRefundId: string;
  /** `PENDING` = accepted and still processing at the provider. */
  state: 'DONE' | 'PENDING';
}

/** Result of asking the provider what actually happened to a refund. */
export interface RefundRemoteStatus {
  providerRefundId: string;
  state: 'DONE' | 'PENDING' | 'FAILED';
}

export interface TestOutcome {
  ok: boolean;
  message: string;
}

export interface PaymentGatewayAdapter {
  readonly key: string;
  readonly name: string;
  readonly docsUrl: string;
  readonly integration: string;
  /** Which fields are needed. Webhook secret is required to accept webhooks. */
  readonly fields: GatewayField[];
  /** Cashfree-style providers insist on a payer phone. */
  readonly requiresCustomerPhone?: boolean;
  /** Honest list of what is not implemented. */
  readonly limitations: string[];
  /**
   * Refund against a captured payment. Absent = this adapter cannot refund and
   * the UI says so. Must throw GatewayError on a definite rejection; a thrown
   * `GatewayError` with no `status` means the outcome is unknown (timeout).
   */
  refund?(ctx: GatewayContext, input: RefundInput): Promise<RefundResult>;
  /**
   * Provider-side lookup for a refund whose result we never recorded (e.g. the
   * process died between the refund call and the follow-up write). Absent =
   * this adapter cannot verify refunds; stale rows stay in the review list.
   */
  fetchRefundStatus?(
    ctx: GatewayContext,
    providerRefundId: string,
  ): Promise<RefundRemoteStatus>;

  /**
   * TEST mode only: make a provider-side simulator act as if a customer
   * presented a card. Absent = this provider has no such simulator. Callers
   * must refuse to invoke it outside TEST mode; it never moves real money.
   */
  simulateCardPresentment?(ctx: GatewayContext): Promise<void>;

  testConnection(ctx: GatewayContext): Promise<TestOutcome>;
  createPayment(
    ctx: GatewayContext,
    input: CreatePaymentInput,
  ): Promise<CreatePaymentResult>;
  fetchStatus(ctx: GatewayContext, providerRef: string): Promise<RemoteStatus>;
  /** Throws if the signature is missing, wrong or too old. */
  verifyWebhook(
    ctx: GatewayContext,
    headers: Record<string, string | undefined>,
    rawBody: string,
  ): VerifiedWebhook;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
