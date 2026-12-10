import { createHmac } from 'crypto';
import { stripeTerminalAdapter } from './adapters/stripe-terminal.adapter';
import { stripeAdapter } from './adapters/stripe.adapter';
import { BUILTIN_CATALOG } from './catalog-data';
import { getAdapter } from './adapters/registry';

const hex = (k: string, d: string) =>
  createHmac('sha256', k).update(d).digest('hex');
const now = () => Math.floor(Date.now() / 1000);

const ctx = (creds: Record<string, string>) => ({
  mode: 'TEST' as const,
  credentials: creds,
});

const ok = (body: unknown) =>
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));

afterEach(() => jest.restoreAllMocks());

describe('Stripe Terminal webhook verification', () => {
  const secret = 'whsec_test';
  const c = ctx({ webhookSecret: secret });
  const body = JSON.stringify({
    id: 'evt_1',
    type: 'payment_intent.succeeded',
    data: { object: { object: 'payment_intent', id: 'pi_1' } },
  });
  const sign = (t: number, b = body, s = secret) =>
    `t=${t},v1=${hex(s, `${t}.${b}`)}`;

  it('accepts a valid signature and names the payment intent', () => {
    const r = stripeTerminalAdapter.verifyWebhook(
      c,
      { 'stripe-signature': sign(now()) },
      body,
    );
    expect(r).toEqual({ eventId: 'evt_1', providerRef: 'pi_1' });
  });

  it('rejects a tampered body, wrong secret, stale timestamp, missing header', () => {
    expect(() =>
      stripeTerminalAdapter.verifyWebhook(
        c,
        { 'stripe-signature': sign(now()) },
        body + ' ',
      ),
    ).toThrow();
    expect(() =>
      stripeTerminalAdapter.verifyWebhook(
        c,
        { 'stripe-signature': sign(now(), body, 'whsec_other') },
        body,
      ),
    ).toThrow();
    expect(() =>
      stripeTerminalAdapter.verifyWebhook(
        c,
        { 'stripe-signature': sign(now() - 3600) },
        body,
      ),
    ).toThrow();
    expect(() => stripeTerminalAdapter.verifyWebhook(c, {}, body)).toThrow();
  });

  it('ignores events that are not about a payment intent (e.g. reader events)', () => {
    const b = JSON.stringify({
      id: 'evt_2',
      type: 'terminal.reader.action_succeeded',
      data: { object: { object: 'terminal.reader', id: 'tmr_1' } },
    });
    const t = now();
    const r = stripeTerminalAdapter.verifyWebhook(
      c,
      { 'stripe-signature': `t=${t},v1=${hex(secret, `${t}.${b}`)}` },
      b,
    );
    expect(r.providerRef).toBeNull();
  });
});

describe('Stripe Terminal createPayment', () => {
  const c = ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' });
  const input = {
    amountMinor: 2000,
    currency: 'EUR',
    reference: 'gp1',
    description: 'Restaurant - order 42',
    returnUrl: 'https://pos.example/pay/return',
    notifyUrl: 'https://pos.example/api/v1/webhook',
  };

  it('creates a card_present PaymentIntent and hands it to the reader', async () => {
    const bodies: unknown[] = [
      { id: 'pi_1', status: 'requires_payment_method' },
      { id: 'tmr_1', action: null },
      { id: 'tmr_1', action: { status: 'in_progress' } },
    ];
    const f = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 }),
        ),
      );
    const r = await stripeTerminalAdapter.createPayment(c, input);
    const calls = f.mock.calls as [string, RequestInit][];
    const bodyOf = (init: RequestInit) => String(init.body as string);
    // The PI create goes to /v1/payment_intents with card_present and the
    // reference as both metadata and idempotency key.
    expect(calls[0][0]).toBe('https://api.stripe.com/v1/payment_intents');
    // Stripe removed `payment_method_types[]`; Terminal requires
    // `allowed_payment_method_types[]` (docs checked 2026-12-10).
    expect(bodyOf(calls[0][1])).toContain(
      'allowed_payment_method_types%5B%5D=card_present',
    );
    // Bare `payment_method_types` (no allowed_ prefix) is what Stripe removed.
    expect(bodyOf(calls[0][1])).not.toMatch(/(?:^|&)payment_method_types/);
    expect(bodyOf(calls[0][1])).toContain('amount=2000');
    expect(bodyOf(calls[0][1])).toContain('currency=eur');
    expect(bodyOf(calls[0][1])).toContain('metadata%5BgatewayPaymentId%5D=gp1');
    expect(
      (calls[0][1].headers as Record<string, string>)['Idempotency-Key'],
    ).toBe('gp1');
    // Then the reader process call carries the PI id.
    expect(calls[calls.length - 1][0]).toBe(
      'https://api.stripe.com/v1/terminal/readers/tmr_1/process_payment_intent',
    );
    expect(bodyOf(calls[calls.length - 1][1])).toContain('payment_intent=pi_1');
    // No checkout URL: the POS watches status instead of opening a page.
    expect(r).toEqual({ providerRef: 'pi_1', checkoutUrl: '' });
  });

  it('cancels a reader busy with a stale action before the new one', async () => {
    let call = 0;
    jest.spyOn(global, 'fetch').mockImplementation(() => {
      const res = (body: unknown) =>
        Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      const n2 = ++call;
      if (n2 === 1) return res({ id: 'pi_1' });
      if (n2 === 2)
        return res({
          id: 'tmr_1',
          action: { status: 'in_progress', type: 'process_payment_intent' },
        });
      if (n2 === 3) return res({ id: 'tmr_1' });
      return res({ id: 'tmr_1', action: { status: 'succeeded' } });
    });
    const r = await stripeTerminalAdapter.createPayment(c, input);
    const calls = (jest.spyOn(global, 'fetch').mock.calls ?? []) as unknown as [
      string,
      RequestInit,
    ][];
    expect(calls[2][0]).toContain('/cancel_action');
    expect(r.providerRef).toBe('pi_1');
  });

  it('maps an idle reader + uncollected intent to EXPIRED, a busy reader to PENDING', async () => {
    const c2 = ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' });
    // Idle reader: the customer never tapped; the attempt may be abandoned.
    const f = ok({
      id: 'pi_1',
      status: 'requires_payment_method',
      amount: 2000,
      amount_received: 0,
      currency: 'eur',
      metadata: { gatewayPaymentId: 'gp1' },
    });
    // first call = PI fetch, second = reader fetch
    let n = 0;
    f.mockImplementation(() => {
      n++;
      return Promise.resolve(
        new Response(
          JSON.stringify(
            n === 1
              ? {
                  id: 'pi_1',
                  status: 'requires_payment_method',
                  amount: 2000,
                  amount_received: 0,
                  currency: 'eur',
                  metadata: { gatewayPaymentId: 'gp1' },
                }
              : { id: 'tmr_1', action: null },
          ),
          { status: 200 },
        ),
      );
    });
    const s = await stripeTerminalAdapter.fetchStatus(c2, 'pi_1');
    expect(s.state).toBe('EXPIRED');

    n = 0;
    f.mockImplementation(() => {
      n++;
      return Promise.resolve(
        new Response(
          JSON.stringify(
            n === 1
              ? {
                  id: 'pi_1',
                  status: 'requires_payment_method',
                  amount: 2000,
                  amount_received: 0,
                  currency: 'eur',
                  metadata: { gatewayPaymentId: 'gp1' },
                }
              : { id: 'tmr_1', action: { status: 'in_progress' } },
          ),
          { status: 200 },
        ),
      );
    });
    const live = await stripeTerminalAdapter.fetchStatus(c2, 'pi_1');
    expect(live.state).toBe('PENDING');
  });

  it('maps succeeded to PAID with the charged amount and charge id', async () => {
    ok({
      id: 'pi_1',
      status: 'succeeded',
      amount: 2000,
      amount_received: 2000,
      currency: 'eur',
      metadata: { gatewayPaymentId: 'gp1' },
      latest_charge: 'ch_1',
    });
    const s = await stripeTerminalAdapter.fetchStatus(
      ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' }),
      'pi_1',
    );
    expect(s.state).toBe('PAID');
    expect(s.paidMinor).toBe(2000);
    expect(s.providerPaymentId).toBe('ch_1');
    expect(s.reference).toBe('gp1');
  });

  it('validates the reader id field and reuses the Stripe secret key validation', () => {
    const readerField = stripeTerminalAdapter.fields.find(
      (x) => x.key === 'readerId',
    )!;
    const secretField = stripeTerminalAdapter.fields.find(
      (x) => x.key === 'secretKey',
    )!;
    expect(readerField.validate!('pi_123', 'TEST')).toMatch(/tmr_/);
    expect(readerField.validate!('tmr_123', 'TEST')).toBeNull();
    expect(secretField.validate!('sk_test_abc', 'TEST')).toBeNull();
  });

  it('testConnection reports the reader', async () => {
    ok({
      id: 'tmr_1',
      label: 'Front desk',
      device_type: 'wisepos_e',
      status: 'online',
    });
    const r = await stripeTerminalAdapter.testConnection(
      ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' }),
    );
    expect(r.ok).toBe(true);
    expect(r.message).toContain('Front desk');
  });

  describe('simulateCardPresentment (test helper)', () => {
    const c = ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' });

    it('presents a card on a reader that is waiting for one', async () => {
      let n = 0;
      const f = jest.spyOn(global, 'fetch').mockImplementation(() => {
        n++;
        const body = {
          id: 'tmr_1',
          action: { type: 'process_payment_intent', status: 'in_progress' },
        };
        return Promise.resolve(
          new Response(JSON.stringify(body), { status: 200 }),
        );
      });
      await stripeTerminalAdapter.simulateCardPresentment!(c);
      const calls = f.mock.calls as [string, RequestInit][];
      // First a reader read (is an action pending?), then the helper.
      expect(calls[0][0]).toBe(
        'https://api.stripe.com/v1/terminal/readers/tmr_1',
      );
      expect(calls[1][0]).toBe(
        'https://api.stripe.com/v1/test_helpers/terminal/readers/tmr_1/present_payment_method',
      );
      expect(calls[1][1].method).toBe('POST');
      expect(n).toBe(2);
    });

    it('refuses in LIVE mode without calling the provider at all', async () => {
      const f = jest.spyOn(global, 'fetch');
      await expect(
        stripeTerminalAdapter.simulateCardPresentment!({
          mode: 'LIVE',
          credentials: { secretKey: 'sk_live_x', readerId: 'tmr_1' },
        }),
      ).rejects.toThrow(/only available in Test mode/i);
      expect(f).not.toHaveBeenCalled();
    });

    it('refuses when the reader is idle instead of sending a no-op', async () => {
      const f = ok({ id: 'tmr_1', action: null });
      await expect(
        stripeTerminalAdapter.simulateCardPresentment!(c),
      ).rejects.toThrow(/not waiting for a card/i);
      expect(f).toHaveBeenCalledTimes(1);
      expect((f.mock.calls[0] as unknown as [string])[0]).not.toContain(
        'test_helpers',
      );
    });

    it('is not implemented by adapters without a simulator', () => {
      // The optional method is absent, not merely falsy: callers guard on the
      // presence of the function before using it.
      expect('simulateCardPresentment' in stripeAdapter).toBe(false);
    });
  });

  it('refunds delegate to the hosted-checkout adapter (same secret, /v1/refunds)', async () => {
    const spy = jest
      .spyOn(stripeAdapter, 'refund')
      .mockResolvedValue({ providerRefundId: 're_1', state: 'DONE' });
    const r = await stripeTerminalAdapter.refund!(
      ctx({ secretKey: 'sk_test_x', readerId: 'tmr_1' }),
      {
        providerPaymentId: 'pi_9',
        amountMinor: 500,
        currency: 'EUR',
        reference: 'gr1',
      },
    );
    expect(spy).toHaveBeenCalled();
    expect(r).toEqual({ providerRefundId: 're_1', state: 'DONE' });
  });
});

describe('catalog: stripe-terminal', () => {
  it('has a working adapter and is listed for Germany', () => {
    const e = BUILTIN_CATALOG.find((x) => x.key === 'stripe-terminal')!;
    expect(e.adapter).toBe('stripe-terminal');
    expect(getAdapter('stripe-terminal')).not.toBeNull();
    expect(e.countries).toContain('DE');
    expect(getAdapter(e.adapter)!.key).toBe('stripe-terminal');
  });
});
