/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped by design */
// Standalone mode: the phone's snapshot and sales taken offline coming back.
//   STANDALONE_E2E=1 DATABASE_URL=... JWT_SECRET=x npx jest --config ./test/jest-e2e.json --runInBand standalone
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';

const run = process.env.STANDALONE_E2E ? describe : describe.skip;
const tag = String(Date.now()).slice(-8);

run('Standalone mode (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let owner: ReturnType<typeof request.agent>;
  let branchId: string;
  let itemId: string;
  let optItemId: string;
  let cheeseId: string;
  const http = () => request(app.getHttpServer());
  const saleBase = (n: number) => ({
    id: `offline-${tag}-${n}`,
    localNumber: `OFF-${n}`,
    soldAt: new Date(Date.now() - 3_600_000).toISOString(),
    type: 'TAKEAWAY',
  });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = mod.createNestApplication();
    app.use(cookieParser());
    app.setGlobalPrefix('api');
    await app.init();
    prisma = app.get(PrismaService);
    owner = request.agent(app.getHttpServer());
    await owner
      .post('/api/v1/auth/login')
      .send({ email: 'owner@demo.local', password: 'Password123!' })
      .expect(201);
    const me = (await owner.get('/api/v1/auth/me').expect(200)).body.user;
    // A plain dish (no required options, not a combo) on any branch of this restaurant.
    const dish = await prisma.menuItem.findFirstOrThrow({
      where: {
        isActive: true,
        isCombo: false,
        price: { gt: 0 },
        branch: { restaurantId: me.restaurantId },
        modifierGroups: { none: {} },
      },
    });
    branchId = dish.branchId;
    itemId = dish.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('the snapshot carries the menu, tables and what the receipt needs', async () => {
    const s = (
      await owner
        .get(`/api/v1/mobile/standalone/snapshot?branchId=${branchId}`)
        .expect(200)
    ).body;
    expect(s.branch.id).toBe(branchId);
    expect(s.items.length).toBeGreaterThan(0);
    expect(s.items[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        price: expect.any(Number),
        taxRate: expect.any(Number),
      }),
    );
    expect(s.categories.length).toBeGreaterThan(0);
    expect(s.restaurant.currency).toBeTruthy();
    expect(Array.isArray(s.floors)).toBe(true);
  });

  it('is closed to someone who is not signed in', async () => {
    await http()
      .get(`/api/v1/mobile/standalone/snapshot?branchId=${branchId}`)
      .expect(401);
    await http()
      .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
      .send({ sales: [] })
      .expect(401);
  });

  it('records an offline sale at the price the customer paid, once', async () => {
    const sale = {
      ...saleBase(1),
      items: [{ menuItemId: itemId, quantity: 2, unitPrice: 77 }],
      payments: [{ method: 'CASH', amount: 154, tendered: 200 }],
    };
    const first = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ deviceName: 'Test phone', sales: [sale] })
        .expect(201)
    ).body;
    expect(first.results[0].status).toBe('created');

    const order = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
      include: { items: true, payments: true, kots: true },
    });
    expect(order.status).toBe('PAID');
    expect(Number(order.totalAmount)).toBe(154);
    expect(Number(order.items[0].unitPriceSnapshot)).toBe(77);
    expect(order.payments).toHaveLength(1);
    expect(Number(order.payments[0].changeGiven)).toBe(46);
    expect(order.kots).toHaveLength(0); // never reaches the kitchen
    expect(order.notes).toContain('OFF-1');
    expect(order.createdAt.getTime()).toBeLessThan(Date.now() - 3_000_000);

    // The same sale sent again (a dropped reply) is not recorded twice.
    const again = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body;
    expect(again.results[0]).toEqual(
      expect.objectContaining({ status: 'duplicate', orderId: order.id }),
    );
    expect(
      await prisma.order.count({
        where: { branchId, clientRequestId: sale.id },
      }),
    ).toBe(1);
    expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(
      1,
    );
  });

  it('refuses a new sale in a different currency but acknowledges a recorded sale and accepts legacy phones', async () => {
    const { restaurant } = await prisma.branch.findUniqueOrThrow({
      where: { id: branchId },
      select: { restaurant: { select: { id: true, currency: true } } },
    });
    const price = Number(
      (await prisma.menuItem.findUniqueOrThrow({ where: { id: itemId } }))
        .price,
    );
    const makeSale = (n: number) => ({
      ...saleBase(n),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: price }],
      payments: [{ method: 'CASH', amount: price }],
    });
    const recorded = { ...makeSale(981), currency: restaurant.currency };
    const endpoint = `/api/v1/mobile/standalone/sales?branchId=${branchId}`;
    const first = (
      await owner
        .post(endpoint)
        .send({ sales: [recorded] })
        .expect(201)
    ).body.results[0];
    expect(first.status).toBe('created');

    const nextCurrency = restaurant.currency === 'EUR' ? 'USD' : 'EUR';
    const where = { id: restaurant.id };
    await prisma.restaurant.update({ where, data: { currency: nextCurrency } });
    try {
      const stale = {
        ...makeSale(982),
        currency: restaurant.currency,
        customer: { phone: `319${tag}` },
      };
      const legacy = makeSale(983);
      const { results } = (
        await owner
          .post(endpoint)
          .send({ sales: [recorded, stale, legacy] })
          .expect(201)
      ).body;
      expect(results).toMatchObject([
        { id: recorded.id, status: 'duplicate', orderId: first.orderId },
        { id: stale.id, status: 'refused', code: 'CURRENCY_MISMATCH' },
        { id: legacy.id, status: 'created' },
      ]);
      expect(
        await prisma.order.count({
          where: { branchId, clientRequestId: stale.id },
        }),
      ).toBe(0);
      expect(results[1].reason).toContain(restaurant.currency);
      expect(results[1].reason).toContain(nextCurrency);
      expect(
        await prisma.customer.count({
          where: { branchId, phone: stale.customer.phone },
        }),
      ).toBe(0);
      expect(
        await prisma.payment.count({ where: { orderId: first.orderId } }),
      ).toBe(1);
    } finally {
      await prisma.restaurant.update({
        where,
        data: { currency: restaurant.currency },
      });
    }
  });

  it("does not trust the phone's clock: a far-future sale is booked now and flagged, an ancient one is refused", async () => {
    const send = async (n: number, soldAt: string) =>
      (
        await owner
          .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
          .send({
            sales: [
              {
                ...saleBase(n),
                soldAt,
                items: [{ menuItemId: itemId, quantity: 1, unitPrice: 50 }],
                payments: [{ method: 'CASH', amount: 50 }],
              },
            ],
          })
          .expect(201)
      ).body.results[0];

    const future = await send(
      901,
      new Date(Date.now() + 5 * 86_400_000).toISOString(),
    );
    expect(future.status).toBe('created');
    const o = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: `offline-${tag}-901` },
    });
    expect(o.createdAt.getTime()).toBeLessThan(Date.now() + 60_000);
    expect(o.notes).toMatch(/clock was ahead/);

    const old = await send(
      902,
      new Date(Date.now() - 400 * 86_400_000).toISOString(),
    );
    expect(old.status).toBe('refused');
    expect(old.code).toBe('SALE_TOO_OLD');
    expect(
      await prisma.order.count({
        where: { branchId, clientRequestId: `offline-${tag}-902` },
      }),
    ).toBe(0);
  });

  it('applies a discount and a UPI payment', async () => {
    const sale = {
      ...saleBase(2),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 100 }],
      discountPercent: 10,
      payments: [{ method: 'UPI', amount: 90, reference: 'UPI123' }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body;
    expect(r.results[0].status).toBe('created');
    const order = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
    });
    expect(order.status).toBe('PAID');
    expect(Number(order.discountAmount)).toBe(10);
    expect(Number(order.totalAmount)).toBe(90);
  });

  it('refuses a sale whose payment does not cover it and leaves nothing open', async () => {
    const sale = {
      ...saleBase(3),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 100 }],
      payments: [{ method: 'CASH', amount: 40 }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body;
    expect(r.results[0].status).toBe('refused');
    const order = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
    });
    expect(order.status).toBe('CANCELLED');
  });

  it('refuses a dish that is not on this branch menu, without stopping the others', async () => {
    const good = {
      ...saleBase(4),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 50 }],
      payments: [{ method: 'CASH', amount: 50 }],
    };
    const bad = {
      ...saleBase(5),
      items: [{ menuItemId: 'not-a-real-dish', quantity: 1, unitPrice: 50 }],
      payments: [{ method: 'CASH', amount: 50 }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [bad, good] })
        .expect(201)
    ).body;
    expect(r.results.map((x: { status: string }) => x.status)).toEqual([
      'refused',
      'created',
    ]);
    expect(r.results[0].code).toBe('ITEM_UNAVAILABLE');
  });

  it('flags a sale charged at a price that is not the menu price, and keeps what the customer paid', async () => {
    const live = Number(
      (await prisma.menuItem.findUniqueOrThrow({ where: { id: itemId } }))
        .price,
    );
    const sale = {
      ...saleBase(6),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: live + 13 }],
      payments: [{ method: 'CASH', amount: live + 13 }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(r.status).toBe('created');
    expect(r.review).toEqual([
      expect.objectContaining({
        type: 'PRICE_CHANGED',
        menuItemId: itemId,
        phonePrice: live + 13,
        serverPrice: live,
      }),
    ]);
    const order = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
    });
    expect(Number(order.totalAmount)).toBe(live + 13);
    expect(order.notes).toContain('[Review:');
    // A resend answers 'duplicate' and does not change the order.
    const again = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(again.status).toBe('duplicate');
  });

  it('does not flag a sale at the current menu price', async () => {
    const live = Number(
      (await prisma.menuItem.findUniqueOrThrow({ where: { id: itemId } }))
        .price,
    );
    const sale = {
      ...saleBase(7),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: live }],
      payments: [{ method: 'CASH', amount: live }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(r.status).toBe('created');
    expect(r.review).toBeUndefined();
  });

  it('refuses a dish switched off on the server, then accepts the same sale once it is back (retry)', async () => {
    const live = Number(
      (await prisma.menuItem.findUniqueOrThrow({ where: { id: itemId } }))
        .price,
    );
    const sale = {
      ...saleBase(8),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: live }],
      payments: [{ method: 'CASH', amount: live }],
    };
    await prisma.menuItem.update({
      where: { id: itemId },
      data: { isActive: false },
    });
    try {
      const r = (
        await owner
          .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
          .send({ sales: [sale] })
          .expect(201)
      ).body.results[0];
      expect(r).toEqual(
        expect.objectContaining({
          status: 'refused',
          code: 'ITEM_UNAVAILABLE',
        }),
      );
      expect(
        await prisma.order.count({
          where: { branchId, clientRequestId: sale.id },
        }),
      ).toBe(0);
    } finally {
      await prisma.menuItem.update({
        where: { id: itemId },
        data: { isActive: true },
      });
    }
    const retried = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(retried.status).toBe('created');
    expect(
      await prisma.order.count({
        where: { branchId, clientRequestId: sale.id },
      }),
    ).toBe(1);
  });

  it('refuses one dish sold at two prices in a sale with the right code', async () => {
    const sale = {
      ...saleBase(9),
      items: [
        { menuItemId: itemId, quantity: 1, unitPrice: 10 },
        { menuItemId: itemId, quantity: 1, unitPrice: 20 },
      ],
      payments: [{ method: 'CASH', amount: 30 }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(r).toEqual(
      expect.objectContaining({ status: 'refused', code: 'PRICE_CONFLICT' }),
    );
  });

  it('says who it is without signing in, and nothing about the restaurant', async () => {
    const info = (await http().get('/api/v1/mobile/server-info').expect(200))
      .body;
    expect(info).toEqual(
      expect.objectContaining({
        product: 'tellerklar',
        apiVersion: 2,
        version: expect.any(String),
      }),
    );
    expect(info.capabilities).toEqual(
      expect.objectContaining({
        standaloneSalesSync: true,
        saleConflictCodes: true,
      }),
    );
    expect(JSON.stringify(info)).not.toMatch(/demo|restaurant/i);
  });

  it('refuses a payment that fails checkout with the payment code', async () => {
    const sale = {
      ...saleBase(10),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 100 }],
      payments: [{ method: 'CASH', amount: 40 }],
    };
    const r = (
      await owner
        .post(`/api/v1/mobile/standalone/sales?branchId=${branchId}`)
        .send({ sales: [sale] })
        .expect(201)
    ).body.results[0];
    expect(r).toEqual(
      expect.objectContaining({ status: 'refused', code: 'PAYMENT_REJECTED' }),
    );
  });

  // ---------------------------------------------- options, dues and phone books ---

  const post = (path: string, body: object) =>
    owner
      .post(`/api/v1/mobile/standalone/${path}?branchId=${branchId}`)
      .send(body);

  it('the snapshot carries add-ons, half prices, barcodes and the staff list', async () => {
    const dish = await prisma.menuItem.findUniqueOrThrow({
      where: { id: itemId },
    });
    const group = await prisma.modifierGroup.create({
      data: {
        branchId,
        name: `Extras ${tag}`,
        maxSelect: 3,
        modifiers: { create: [{ name: `Cheese ${tag}`, priceAdjustment: 30 }] },
      },
      include: { modifiers: true },
    });
    const opt = await prisma.menuItem.create({
      data: {
        branchId,
        categoryId: dish.categoryId,
        name: `Options dish ${tag}`,
        price: 200,
        halfPrice: 120,
        barcode: `89${tag}`,
        modifierGroups: { create: { modifierGroupId: group.id } },
      },
    });
    optItemId = opt.id;
    cheeseId = group.modifiers[0].id;
    const s = (
      await owner
        .get(`/api/v1/mobile/standalone/snapshot?branchId=${branchId}`)
        .expect(200)
    ).body;
    const it = s.items.find((i: { id: string }) => i.id === opt.id);
    expect(it).toEqual(
      expect.objectContaining({
        halfPrice: 120,
        barcode: `89${tag}`,
        sellOffline: true,
        options: [
          expect.objectContaining({
            id: group.id,
            max: 3,
            choices: [expect.objectContaining({ id: cheeseId, price: 30 })],
          }),
        ],
      }),
    );
    expect(s.staff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: expect.any(String), manager: true }),
      ]),
    );
  });

  it('records a half portion with an add-on at the menu price without a review flag', async () => {
    const sale = {
      ...saleBase(20),
      items: [
        {
          menuItemId: optItemId,
          quantity: 2,
          unitPrice: 150,
          portion: 'HALF',
          modifierIds: [cheeseId],
          note: 'extra crisp',
        },
        { menuItemId: optItemId, quantity: 1, unitPrice: 200 },
      ],
      tipAmount: 25,
      payments: [{ method: 'UPI', amount: 525 }],
    };
    const r = (await post('sales', { sales: [sale] }).expect(201)).body
      .results[0];
    expect(r.status).toBe('created');
    expect(r.review).toBeUndefined();
    const o = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
      include: { items: { include: { modifiers: true } } },
    });
    expect(o.status).toBe('PAID');
    expect(Number(o.subtotal)).toBe(500);
    expect(Number(o.tipAmount)).toBe(25);
    expect(Number(o.totalAmount)).toBe(525);
    const half = o.items.find((i) => i.portion === 'HALF')!;
    expect(half.modifiers).toHaveLength(1);
    expect(half.kitchenNote).toBe('extra crisp');
    expect(Number(half.lineTotal)).toBe(300);
  });

  it('prices an add-on line charged below the menu with the add-on kept separate', async () => {
    const sale = {
      ...saleBase(21),
      items: [
        {
          menuItemId: optItemId,
          quantity: 1,
          unitPrice: 220,
          modifierIds: [cheeseId],
        },
      ],
      payments: [{ method: 'CASH', amount: 220 }],
    };
    const r = (await post('sales', { sales: [sale] }).expect(201)).body
      .results[0];
    expect(r.status).toBe('created');
    expect(r.review[0]).toEqual(
      expect.objectContaining({ phonePrice: 220, serverPrice: 230 }),
    );
    const o = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
      include: { items: true },
    });
    expect(Number(o.totalAmount)).toBe(220);
    expect(Number(o.items[0].unitPriceSnapshot)).toBe(190); // 220 charged, 30 of it the add-on
  });

  it('keeps a pay-later sale open with the customer, then collects the rest once', async () => {
    const sale = {
      ...saleBase(22),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 100 }],
      payments: [{ method: 'CASH', amount: 30 }],
      payLater: true,
      customer: { name: 'Due Guest', phone: `90000 ${tag.slice(-5)}` },
    };
    expect(
      (await post('sales', { sales: [sale] }).expect(201)).body.results[0]
        .status,
    ).toBe('created');
    // Sent again: a duplicate, not a second order.
    expect(
      (await post('sales', { sales: [sale] }).expect(201)).body.results[0]
        .status,
    ).toBe('duplicate');
    const o = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
      include: { payments: true, customer: true },
    });
    expect(o.status).toBe('OPEN');
    expect(o.customer?.phone).toBe(`90000${tag.slice(-5)}`);
    expect(o.payments.map((p) => Number(p.amount))).toEqual([30]);

    const col = {
      idempotencyKey: `col-${tag}-1`,
      saleId: sale.id,
      payments: [{ method: 'UPI', amount: 70 }],
    };
    const c = (await post('collections', col).expect(201)).body;
    expect(c.orderStatus).toBe('PAID');
    await post('collections', col).expect(201); // repeat: same answer, no second payment
    const paid = await prisma.order.findFirstOrThrow({
      where: { id: o.id },
      include: { payments: true },
    });
    expect(paid.payments).toHaveLength(2);
  });

  it('refuses pay later without a customer phone', async () => {
    const sale = {
      ...saleBase(23),
      items: [{ menuItemId: itemId, quantity: 1, unitPrice: 100 }],
      payments: [],
      payLater: true,
    };
    await post('sales', { sales: [sale] }).expect(400);
  });

  it('records a phone refund and an expense once each, and keeps the phone cash count', async () => {
    const saleId = saleBase(20).id;
    const ref = {
      idempotencyKey: `ref-${tag}-1`,
      saleId,
      amount: 100,
      method: 'UPI',
      reason: 'Cold',
    };
    expect((await post('refunds', ref).expect(201)).body.status).toBe(
      'created',
    );
    expect((await post('refunds', ref).expect(201)).body.status).toBe(
      'duplicate',
    );
    const order = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: saleId },
      include: { refunds: true },
    });
    expect(order.refunds).toHaveLength(1);
    await post('refunds', {
      ...ref,
      idempotencyKey: `ref-${tag}-2`,
      saleId: 'not-a-real-sale-id',
    }).expect(409);

    const exp = {
      idempotencyKey: `exp-${tag}-1`,
      spentOn: '2026-11-15',
      note: 'Vegetables',
      category: 'Groceries',
      amount: 250,
      paidFromCash: true,
    };
    expect((await post('expenses', exp).expect(201)).body.status).toBe(
      'created',
    );
    expect((await post('expenses', exp).expect(201)).body.status).toBe(
      'duplicate',
    );
    expect(
      await prisma.expense.count({
        where: { clientRequestId: exp.idempotencyKey },
      }),
    ).toBe(1);

    const till = {
      idempotencyKey: `till-${tag}-1`,
      deviceId: `phone-${tag}`,
      deviceName: 'Counter phone',
      businessDate: '2026-11-15',
      openingFloat: 500,
      cashSales: 1200,
      cashRefunds: 0,
      cashExpenses: 250,
      expectedCash: 1450,
      countedCash: 1440,
      netSales: 1900,
      closedByName: 'Asha',
      closedAt: new Date().toISOString(),
    };
    await post('till-closings', till).expect(201);
    await post('till-closings', {
      ...till,
      idempotencyKey: `till-${tag}-2`,
      countedCash: 1450,
    }).expect(201);
    const rows = await prisma.phoneTillClosing.findMany({
      where: { branchId, deviceId: till.deviceId },
    });
    expect(rows).toHaveLength(1); // counted twice the same day: replaced, not added
    expect(Number(rows[0].variance)).toBe(0);
    const list = (
      await owner
        .get(`/api/v1/mobile/standalone/till-closings?branchId=${branchId}`)
        .expect(200)
    ).body;
    expect(list.some((x: { id: string }) => x.id === rows[0].id)).toBe(true);
  });

  it('a pay-later bill with nothing paid keeps its discount and service charge when collected', async () => {
    const sale = {
      ...saleBase(24),
      items: [{ menuItemId: itemId, quantity: 2, unitPrice: 100 }],
      payments: [],
      payLater: true,
      discountPercent: 10,
      discountReason: 'Regular',
      tipAmount: 9,
      customer: { phone: `91111${tag.slice(-5)}` },
    };
    expect(
      (await post('sales', { sales: [sale] }).expect(201)).body.results[0]
        .status,
    ).toBe('created');
    const o = await prisma.order.findFirstOrThrow({
      where: { branchId, clientRequestId: sale.id },
    });
    expect(o.status).toBe('OPEN');
    expect(Number(o.totalAmount)).toBe(189); // 200 - 20 + 9
    const c = (
      await post('collections', {
        idempotencyKey: `col-${tag}-24`,
        saleId: sale.id,
        payments: [{ method: 'CASH', amount: 189 }],
      }).expect(201)
    ).body;
    expect(c.orderStatus).toBe('PAID');
    const paid = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(Number(paid.totalAmount)).toBe(189);
    expect(Number(paid.discountAmount)).toBe(20);
    expect(Number(paid.tipAmount)).toBe(9);
  });
});
