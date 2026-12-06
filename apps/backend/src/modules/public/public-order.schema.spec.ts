import { publicOrderSchema } from '@tellerklar-restaurant/types';

describe('public order schema', () => {
  const basket = {
    guestName: 'Asha',
    items: [{ menuItemId: 'm1', quantity: 1, modifierIds: [] }],
  };

  it('accepts an ordinary guest basket', () => {
    expect(publicOrderSchema.parse(basket)).toMatchObject(basket);
  });

  it('strips staff-only portion and custom pricing fields', () => {
    const parsed = publicOrderSchema.parse({
      ...basket,
      items: [
        {
          ...basket.items[0],
          portion: 'HALF',
          customPrice: 1,
          customLabel: 'half',
        },
      ],
    });
    expect(parsed.items[0]).toEqual(basket.items[0]);
  });

  it('rejects empty or oversized menuItemId', () => {
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [{ menuItemId: '', quantity: 1 }],
      }),
    ).toThrow();
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [{ menuItemId: 'x'.repeat(65), quantity: 1 }],
      }),
    ).toThrow();
  });

  it('accepts quantity 20 and rejects quantity over 20', () => {
    expect(
      publicOrderSchema.parse({
        ...basket,
        items: [{ menuItemId: 'm1', quantity: 20 }],
      }).items[0].quantity,
    ).toBe(20);
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [{ menuItemId: 'm1', quantity: 21 }],
      }),
    ).toThrow();
  });

  it('bounds modifierIds to 30 non-empty items of at most 64 chars', () => {
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [{ menuItemId: 'm1', quantity: 1, modifierIds: [''] }],
      }),
    ).toThrow();
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [
          { menuItemId: 'm1', quantity: 1, modifierIds: ['x'.repeat(65)] },
        ],
      }),
    ).toThrow();
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [
          {
            menuItemId: 'm1',
            quantity: 1,
            modifierIds: Array.from({ length: 31 }, (_, i) => `mod-${i}`),
          },
        ],
      }),
    ).toThrow();
  });

  it('trims kitchenNote and rejects notes longer than 200 chars', () => {
    const parsed = publicOrderSchema.parse({
      ...basket,
      items: [{ menuItemId: 'm1', quantity: 1, kitchenNote: '  no onion  ' }],
    });
    expect(parsed.items[0].kitchenNote).toBe('no onion');
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [
          { menuItemId: 'm1', quantity: 1, kitchenNote: 'a'.repeat(201) },
        ],
      }),
    ).toThrow();
  });

  it('accepts 50 items and rejects more than 50 items in one order', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      menuItemId: `m-${i}`,
      quantity: 1,
    }));
    expect(
      publicOrderSchema.parse({ ...basket, items: fifty }).items,
    ).toHaveLength(50);
    expect(() =>
      publicOrderSchema.parse({
        ...basket,
        items: [...fifty, { menuItemId: 'm-51', quantity: 1 }],
      }),
    ).toThrow();
  });
});
