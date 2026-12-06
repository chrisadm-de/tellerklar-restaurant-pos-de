import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/audit/audit.service';
import { AllergenGraphService } from '../src/modules/allergens/allergen-graph.service';
import { AllergensService } from '../src/modules/allergens/allergens.service';
import { AllergenRevisionDto } from '@tellerklar-restaurant/types';

const run = process.env.ALLERGENS_E2E ? describe : describe.skip;
run('Allergen evidence with PostgreSQL', () => {
  const prisma = new PrismaService();
  const audit = new AuditService(prisma);
  const service = new AllergensService(
    prisma,
    audit,
    new AllergenGraphService(prisma),
  );
  let branchId: string;
  let otherBranchId: string;
  let ingredientId: string;
  let actor: { id: string; name: string; restaurantId: string };
  let revisionId: string;

  beforeAll(async () => {
    const restaurant = await prisma.restaurant.create({
      data: {
        name: `Allergen test ${randomUUID()}`,
        currency: 'BRL',
        timezone: 'America/Sao_Paulo',
      },
    });
    const branch = await prisma.branch.create({
      data: { restaurantId: restaurant.id, name: 'Evidence branch' },
    });
    const other = await prisma.branch.create({
      data: { restaurantId: restaurant.id, name: 'Other branch' },
    });
    branchId = branch.id;
    otherBranchId = other.id;
    const role = await prisma.role.create({
      data: { restaurantId: restaurant.id, name: 'OWNER', label: 'Owner' },
    });
    const user = await prisma.user.create({
      data: {
        restaurantId: restaurant.id,
        roleId: role.id,
        name: 'Evidence reviewer',
        passwordHash: 'test-only',
      },
    });
    actor = { id: user.id, name: user.name, restaurantId: restaurant.id };
    ingredientId = (
      await prisma.ingredient.create({
        data: { branchId, name: 'Test flour', unit: 'KG' },
      })
    ).id;
    await service.saveSettings(
      branchId,
      {
        enabled: true,
        expectedVersion: null,
        reference: 'Synthetic test catalog',
        catalog: [{ code: 'milk', name: 'Milk' }],
      },
      actor,
    );
  });
  afterAll(() => prisma.$disconnect());
  const draft = (): AllergenRevisionDto => ({
    expectedHeads: [],
    sourceScope: 'Whole product, all current sources',
    sources: [
      {
        supplierId: null,
        reference: 'Synthetic supplier sheet',
        evidenceDate: '2026-01-01',
        results: { milk: 'DECLARED_ABSENT' },
      },
    ],
  });

  it('records and reviews exact evidence, then invalidates it after product substitution', async () => {
    revisionId = (
      await service.saveRevision(
        branchId,
        'ingredient',
        ingredientId,
        draft(),
        actor,
      )
    ).id;
    let result = await service.subject(branchId, 'ingredient', ingredientId);
    expect(result.summary.complete).toBe(false);
    await service.review(
      branchId,
      'ingredient',
      ingredientId,
      {
        revisionId,
        fingerprint: result.fingerprint,
        expectedReviewHeads: [],
        coverageConfirmed: true,
        nextReviewAt: null,
      },
      actor,
    );
    result = await service.subject(branchId, 'ingredient', ingredientId);
    expect(result.summary.complete).toBe(true);
    await prisma.ingredient.update({
      where: { id: ingredientId },
      data: { sku: 'replacement-specification' },
    });
    expect(
      (await service.subject(branchId, 'ingredient', ingredientId)).summary
        .complete,
    ).toBe(false);
    expect(
      (await service.subject(branchId, 'ingredient', ingredientId)).history[0]
        .reviews,
    ).toHaveLength(1);
  });
  it('prevents rewriting or deleting evidence and supports identical sync replay', async () => {
    await expect(
      prisma.allergenRevision.update({
        where: { id: revisionId },
        data: { sourceScope: 'Rewritten' },
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.allergenRevision.delete({ where: { id: revisionId } }),
    ).rejects.toThrow(/append-only/);
    const record = await prisma.allergenRevision.findUniqueOrThrow({
      where: { id: revisionId },
    });
    await expect(
      prisma.allergenSource.create({
        data: {
          revisionId,
          reference: 'Added after the review',
          evidenceDate: '2026-01-01',
          results: { milk: 'DECLARED_ABSENT' },
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    await expect(
      prisma.allergenRevision.update({
        where: { id: revisionId },
        data: { sourceScope: record.sourceScope },
      }),
    ).resolves.toMatchObject({ id: revisionId });
  });
  it('rejects cross-branch references in the service and at the database boundary', async () => {
    await expect(
      service.subject(otherBranchId, 'ingredient', ingredientId),
    ).rejects.toThrow('not found');
    const foreign = await prisma.ingredient.create({
      data: { branchId: otherBranchId, name: 'Foreign flour', unit: 'KG' },
    });
    await expect(
      prisma.allergenSubject.create({
        data: { branchId, ingredientId: foreign.id },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    const supplier = await prisma.supplier.create({
      data: { branchId: otherBranchId, name: 'Foreign supplier' },
    });
    const data = draft();
    data.expectedHeads = [revisionId];
    data.sources[0].supplierId = supplier.id;
    await expect(
      service.saveRevision(branchId, 'ingredient', ingredientId, data, actor),
    ).rejects.toThrow(/belong to this branch/);
  });
  it('rolls back a revision when the required audit write fails', async () => {
    const before = await prisma.allergenRevision.count();
    const spy = jest
      .spyOn(audit, 'record')
      .mockRejectedValueOnce(new Error('audit unavailable'));
    const data = draft();
    data.expectedHeads = [revisionId];
    await expect(
      service.saveRevision(branchId, 'ingredient', ingredientId, data, actor),
    ).rejects.toThrow('audit unavailable');
    expect(await prisma.allergenRevision.count()).toBe(before);
    spy.mockRestore();
  });
  it('rejects stale review tabs and retains concurrent review heads until reconciliation', async () => {
    const before = await service.subject(branchId, 'ingredient', ingredientId);
    const dto = {
      revisionId,
      fingerprint: before.fingerprint,
      expectedReviewHeads: before.reviewHeads,
      coverageConfirmed: true as const,
      nextReviewAt: null,
    };
    const first = await service.review(
      branchId,
      'ingredient',
      ingredientId,
      dto,
      actor,
    );
    await expect(
      service.review(branchId, 'ingredient', ingredientId, dto, actor),
    ).rejects.toThrow('Reload and inspect');
    await prisma.allergenReview.create({
      data: {
        revisionId,
        parentIds: before.reviewHeads,
        fingerprint: before.fingerprint,
        coverageConfirmed: true,
        reviewedById: actor.id,
        reviewedByName: actor.name,
        nextReviewAt: new Date('2026-01-01'),
      },
    });
    const conflict = await service.subject(
      branchId,
      'ingredient',
      ingredientId,
    );
    expect(conflict.reviewHeads).toContain(first.id);
    expect(conflict.reviewHeads).toHaveLength(2);
    expect(conflict.summary.complete).toBe(false);
    await service.review(
      branchId,
      'ingredient',
      ingredientId,
      { ...dto, expectedReviewHeads: conflict.reviewHeads },
      actor,
    );
    const resolved = await service.subject(
      branchId,
      'ingredient',
      ingredientId,
    );
    expect(resolved.reviewHeads).toHaveLength(1);
    expect(resolved.reasons.join(' ')).not.toContain('Conflicting reviews');
  });
  it('shows a newly arrived supplier as incomplete without changing the declaration', async () => {
    const supplier = await prisma.supplier.create({
      data: { branchId, name: 'New supplier' },
    });
    const receipt = await prisma.goodsReceipt.create({
      data: {
        branchId,
        supplierId: supplier.id,
        grnNumber: `GR-${randomUUID()}`,
        receivedById: actor.id,
        items: {
          create: {
            ingredientId,
            quantity: 2,
            unitCost: 1,
            batchNumber: 'source-test',
          },
        },
      },
      include: { items: true },
    });
    const before = await service.subject(branchId, 'ingredient', ingredientId);
    await service.review(
      branchId,
      'ingredient',
      ingredientId,
      {
        revisionId,
        fingerprint: before.fingerprint,
        expectedReviewHeads: before.reviewHeads,
        coverageConfirmed: true,
        nextReviewAt: null,
      },
      actor,
    );
    await prisma.stockBatch.create({
      data: {
        branchId,
        ingredientId,
        goodsReceiptItemId: receipt.items[0].id,
        batchNumber: 'new-source',
        quantityReceived: 2,
        quantityRemaining: 2,
        unitCost: 1,
      },
    });
    const result = await service.subject(branchId, 'ingredient', ingredientId);
    expect(result.summary.complete).toBe(false);
    expect(result.reasons.join(' ')).toContain('undeclared supplier');
  });

  it('loads nested recipes and preserves a known warning beside an unknown alternative', async () => {
    const make = (name: string, kind: 'PURCHASED' | 'PREPARED' = 'PURCHASED') =>
      prisma.ingredient.create({ data: { branchId, name, kind, unit: 'KG' } });
    const [milk, unknown, sauce] = await Promise.all([
      make('Nested milk'),
      make('Unknown alternative'),
      make('Nested sauce', 'PREPARED'),
    ]);
    const declaration = draft();
    declaration.sources[0].results.milk = 'PRESENT';
    const revision = await service.saveRevision(
      branchId,
      'ingredient',
      milk.id,
      declaration,
      actor,
    );
    const inspected = await service.subject(branchId, 'ingredient', milk.id);
    await service.review(
      branchId,
      'ingredient',
      milk.id,
      {
        revisionId: revision.id,
        fingerprint: inspected.fingerprint,
        expectedReviewHeads: [],
        coverageConfirmed: true,
        nextReviewAt: null,
      },
      actor,
    );
    await prisma.preparation.create({
      data: {
        branchId,
        outputIngredientId: sauce.id,
        batchOutputQty: 1,
        lines: { create: { ingredientId: milk.id, quantity: 1, unit: 'KG' } },
      },
    });
    await prisma.productRecipe.create({
      data: {
        branchId,
        outputIngredientId: sauce.id,
        name: 'Alternative recipe',
        baseOutputQty: 1,
        lines: {
          create: { ingredientId: unknown.id, quantity: 1, unit: 'KG' },
        },
      },
    });
    const category = await prisma.menuCategory.create({
      data: { branchId, name: 'Allergen composition tests' },
    });
    const dish = await prisma.menuItem.create({
      data: {
        branchId,
        categoryId: category.id,
        name: 'Nested dish',
        price: 10,
        recipeLines: {
          create: { ingredientId: sauce.id, quantity: 1, unit: 'KG' },
        },
      },
    });
    const summaries = await service.publicSummaries(branchId);
    expect(summaries[`menu:${dish.id}`]).toMatchObject({
      complete: false,
      includesAlternatives: true,
      results: [{ code: 'milk', name: 'Milk', state: 'PRESENT' }],
    });
    const text = JSON.stringify(summaries);
    expect(text).not.toContain('Synthetic supplier sheet');
    expect(text).not.toContain(actor.id);
    expect(text).not.toContain('fingerprint');
  });

  it('rejects competing online revisions instead of silently picking one', async () => {
    const ingredient = await prisma.ingredient.create({
      data: { branchId, name: 'Concurrent declaration', unit: 'KG' },
    });
    const outcomes = await Promise.allSettled([
      service.saveRevision(
        branchId,
        'ingredient',
        ingredient.id,
        draft(),
        actor,
      ),
      service.saveRevision(
        branchId,
        'ingredient',
        ingredient.id,
        draft(),
        actor,
      ),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const result = await service.subject(branchId, 'ingredient', ingredient.id);
    expect(result.heads).toHaveLength(1);
  });

  it('retains the original catalog and requires a new revision after the list changes', async () => {
    const config = await service.settings(branchId);
    await service.saveSettings(
      branchId,
      {
        enabled: true,
        expectedVersion: config!.version,
        reference: 'Updated test list',
        catalog: [
          { code: 'milk', name: 'Milk' },
          { code: 'sesame', name: 'Sesame' },
        ],
      },
      actor,
    );
    const result = await service.subject(branchId, 'ingredient', ingredientId);
    expect(result.summary.complete).toBe(false);
    expect(result.reasons.join(' ')).toContain('earlier allergen list');
    expect(result.history[0].catalog).toEqual([{ code: 'milk', name: 'Milk' }]);
  });
  it('keeps removed catalog warnings through an incomplete replacement and review', async () => {
    const ingredient = await prisma.ingredient.create({
      data: { branchId, name: 'Historical milk', unit: 'KG' },
    });
    const first = draft();
    first.sources[0].results = { milk: 'PRESENT', sesame: 'DECLARED_ABSENT' };
    await service.saveRevision(
      branchId,
      'ingredient',
      ingredient.id,
      first,
      actor,
    );
    const config = await service.settings(branchId);
    await service.saveSettings(
      branchId,
      {
        enabled: true,
        expectedVersion: config!.version,
        reference: 'Updated catalog',
        catalog: [{ code: 'sesame', name: 'Sesame' }],
      },
      actor,
    );
    const before = await service.subject(branchId, 'ingredient', ingredient.id);
    const replacement = draft();
    replacement.expectedHeads = before.heads;
    replacement.sources[0].results = { sesame: 'UNKNOWN' };
    await service.saveRevision(
      branchId,
      'ingredient',
      ingredient.id,
      replacement,
      actor,
    );
    let result = await service.subject(branchId, 'ingredient', ingredient.id);
    expect(result.summary.legacyWarnings).toContain('Milk');
    await service.review(
      branchId,
      'ingredient',
      ingredient.id,
      {
        revisionId: result.heads[0],
        fingerprint: result.fingerprint,
        expectedReviewHeads: result.reviewHeads,
        coverageConfirmed: true,
        nextReviewAt: null,
      },
      actor,
    );
    result = await service.subject(branchId, 'ingredient', ingredient.id);
    expect(result.summary.complete).toBe(false);
    expect(result.summary.legacyWarnings).toContain('Milk');
  });
});
