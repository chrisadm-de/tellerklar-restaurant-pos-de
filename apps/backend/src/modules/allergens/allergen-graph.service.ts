import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { allergenSourceSchema } from '@tellerklar-restaurant/types';
import { PrismaService } from '../../prisma/prisma.service';
import {
  revisionHeads,
  type AllergenGraph,
  type AllergenNode,
} from './allergen-resolver';

@Injectable()
export class AllergenGraphService {
  constructor(private readonly prisma: PrismaService) {}

  async load(
    branchId: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<AllergenGraph> {
    const config = await tx.allergenConfig.findUnique({ where: { branchId } });
    const [ingredients, menu, modifiers, subjects, conflicts] =
      await Promise.all([
        tx.ingredient.findMany({
          where: { branchId },
          include: {
            preparation: { include: { lines: true } },
            productRecipes: {
              where: { isActive: true },
              include: { lines: true },
            },
            stockBatches: {
              where: { quantityRemaining: { gt: 0 } },
              include: {
                goodsReceiptItem: {
                  include: { goodsReceipt: { select: { supplierId: true } } },
                },
              },
            },
          },
        }),
        tx.menuItem.findMany({
          where: { branchId },
          include: {
            recipeLines: true,
            comboComponents: true,
            modifierGroups: {
              include: {
                modifierGroup: {
                  select: {
                    id: true,
                    modifiers: { select: { id: true, isActive: true } },
                  },
                },
              },
            },
          },
        }),
        tx.modifier.findMany({
          where: { group: { branchId } },
          include: { ingredientLines: true },
        }),
        tx.allergenSubject.findMany({
          where: { branchId },
          include: {
            revisions: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: {
                sources: {
                  orderBy: { id: 'asc' },
                  include: { supplier: true },
                },
                reviews: { orderBy: [{ reviewedAt: 'asc' }, { id: 'asc' }] },
              },
            },
          },
        }),
        tx.$queryRaw<
          { count: bigint }[]
        >`SELECT count(*) AS count FROM sync_conflicts WHERE status = 'OPEN' AND tbl = 'allergen_configs' AND "pkKey"::jsonb->>'branchId' = ${branchId}`,
      ]);
    const nodes: Record<string, AllergenNode> = {};
    const add = (
      kind: string,
      id: string,
      name: string,
      active: boolean,
      identity: unknown,
    ) => {
      const key = `${kind}:${id}`;
      const n: AllergenNode = {
        key,
        name,
        active,
        identity,
        dependencies: [],
        legacy: [],
        revisions: [],
        reviews: [],
        observedSupplierIds: [],
        unknownProvenance: false,
      };
      nodes[key] = n;
      return n;
    };
    for (const i of ingredients) {
      const recipes: {
        id: string;
        version: number;
        lines: {
          id: string;
          ingredientId: string;
          quantity: Prisma.Decimal;
          unit: string | null;
        }[];
      }[] = [
        ...(i.preparation ? [i.preparation] : []),
        ...i.productRecipes,
      ].sort((a, b) => a.id.localeCompare(b.id));
      const n = add('ingredient', i.id, i.name, i.isActive, {
        name: i.name,
        sku: i.sku,
        kind: i.kind,
        unit: i.unit,
        untrackedBatches: i.stockBatches
          .filter((b) => !b.goodsReceiptItem)
          .map((b) => b.id)
          .sort(),
        recipes: recipes.map((r) => ({
          id: r.id,
          version: r.version,
          lines: [...r.lines]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((l) => ({
              ingredientId: l.ingredientId,
              quantity: String(l.quantity),
              unit: l.unit,
            })),
        })),
      });
      n.dependencies = recipes.flatMap((r) =>
        r.lines.map((l) => ({
          key: `ingredient:${l.ingredientId}`,
          kind: 'recipe',
          quantity: String(l.quantity),
        })),
      );
      n.alternatives = recipes.length > 1;
      n.observedSupplierIds = [
        ...new Set(
          i.stockBatches.flatMap((b) =>
            b.goodsReceiptItem?.goodsReceipt.supplierId
              ? [b.goodsReceiptItem.goodsReceipt.supplierId]
              : [],
          ),
        ),
      ];
      n.unknownProvenance =
        i.kind === 'PURCHASED' &&
        (!i.stockBatches.length ||
          i.stockBatches.some((b) => !b.goodsReceiptItem));
    }
    for (const m of menu) {
      const n = add('menu', m.id, m.name, m.isActive, {
        name: m.name,
        sku: m.sku,
        description: m.description,
        tracking: m.inventoryTracking,
        stockIngredientId: m.stockIngredientId,
        stockQuantityPerSale: String(m.stockQuantityPerSale),
        isCombo: m.isCombo,
        modifiers: m.modifierGroups
          .map((g) => ({
            id: g.modifierGroup.id,
            ids: g.modifierGroup.modifiers
              .filter((x) => x.isActive)
              .map((x) => x.id)
              .sort(),
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      });
      n.legacy = m.allergens;
      n.dependencies = [
        ...m.recipeLines.map((l) => ({
          key: `ingredient:${l.ingredientId}`,
          kind: 'recipe',
          quantity: String(l.quantity),
        })),
        ...m.comboComponents.map((l) => ({
          key: `menu:${l.componentItemId}`,
          kind: 'combo',
          quantity: String(l.quantity),
        })),
        ...(m.stockIngredientId
          ? [
              {
                key: `ingredient:${m.stockIngredientId}`,
                kind: 'direct',
                quantity: String(m.stockQuantityPerSale),
              },
            ]
          : []),
      ];
    }
    for (const m of modifiers) {
      const n = add('modifier', m.id, m.name, m.isActive, {
        name: m.name,
        kitchenNote: m.kitchenNote,
      });
      n.dependencies = m.ingredientLines.map((l) => ({
        key: `ingredient:${l.ingredientId}`,
        kind: 'modifier',
        quantity: String(l.quantity),
      }));
    }
    for (const s of subjects) {
      const key = s.ingredientId
        ? `ingredient:${s.ingredientId}`
        : s.menuItemId
          ? `menu:${s.menuItemId}`
          : `modifier:${s.modifierId}`;
      const n = nodes[key];
      if (!n) continue;
      n.revisions = s.revisions.map((r) => ({
        id: r.id,
        parentIds: r.parentIds,
        sourceScope: r.sourceScope,
        sources: r.sources.map((source) => {
          const parsed = allergenSourceSchema.safeParse({
            ...source,
            validUntil: source.validUntil?.toISOString() ?? null,
          });
          return parsed.success
            ? parsed.data
            : {
                supplierId: source.supplierId,
                reference: source.reference,
                evidenceDate: source.evidenceDate,
                results: {},
              };
        }),
      }));
      n.reviews = s.revisions
        .flatMap((r) =>
          r.reviews.map((v) => ({
            ...v,
            reviewedAt: v.reviewedAt.toISOString(),
            nextReviewAt: v.nextReviewAt?.toISOString() ?? null,
          })),
        )
        .sort(
          (a, b) =>
            a.reviewedAt.localeCompare(b.reviewedAt) ||
            a.id.localeCompare(b.id),
        );
      const heads = new Set(revisionHeads(n.revisions).map((r) => r.id));
      const current = s.revisions.filter((r) => heads.has(r.id));
      n.sourceProblems = [];
      if (current.some((r) => r.catalogVersion !== config?.version))
        n.sourceProblems.push('Declaration uses an earlier allergen list');
      n.historicalWarnings = [];
      for (const r of s.revisions) {
        const recordedCatalog = r.catalog as AllergenGraph['catalog'];
        const activeCodes = new Set(
          ((config?.catalog ?? []) as AllergenGraph['catalog']).map(
            (a) => a.code,
          ),
        );
        for (const source of r.sources)
          for (const [code, state] of Object.entries(
            source.results as Record<string, string>,
          )) {
            if (
              !activeCodes.has(code) &&
              (state === 'PRESENT' || state === 'MAY_CONTAIN')
            )
              (heads.has(r.id) ? n.legacy : n.historicalWarnings).push(
                recordedCatalog.find((a) => a.code === code)?.name ?? code,
              );
          }
      }
      if (
        current.some(
          (r) =>
            !r.sourceIds.length ||
            r.sourceIds.length !== r.sources.length ||
            r.sources.some((source) => !r.sourceIds.includes(source.id)),
        )
      )
        n.sourceProblems.push('Source evidence has not fully synchronized');
      if (
        current.some((r) =>
          r.sources.some(
            (source) => source.supplier && !source.supplier.isActive,
          ),
        )
      )
        n.sourceProblems.push('Source supplier is inactive');
      // Supplier identity changes invalidate reviews; supplier contacts stay staff-only.
      n.identity = {
        composition: n.identity,
        suppliers: s.revisions.flatMap((r) =>
          r.sources
            .filter((x) => x.supplier)
            .map((x) => ({
              revisionId: r.id,
              id: x.supplier!.id,
              name: x.supplier!.name,
              notes: x.supplier!.notes,
              isActive: x.supplier!.isActive,
            })),
        ),
      };
    }
    return {
      enabled: config?.enabled ?? false,
      catalogVersion: config?.version ?? '',
      catalog: (config?.catalog ?? []) as AllergenGraph['catalog'],
      nodes,
      conflict: Number(conflicts[0]?.count ?? 0) > 0,
    };
  }
}
