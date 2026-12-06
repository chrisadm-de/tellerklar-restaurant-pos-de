import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type {
  AllergenRevisionDto,
  AllergenReviewDto,
  AllergenSettingsDto,
  AllergenSubjectKind,
  AllergenSummary,
} from '@tellerklar-restaurant/types';
import { AuditService } from '../../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AllergenGraphService } from './allergen-graph.service';
import {
  allergenFingerprint,
  createAllergenResolver,
} from './allergen-resolver';

type Actor = { id: string; name: string; restaurantId: string };
@Injectable()
export class AllergensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly loader: AllergenGraphService,
  ) {}

  private transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.prisma
      .$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 20000,
      })
      .catch((error) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          ['P2034', 'P2002'].includes(error.code)
        )
          throw new ConflictException(
            'Information changed. Reload before saving.',
          );
        throw error;
      });
  }
  settings(branchId: string) {
    return this.prisma.allergenConfig.findUnique({ where: { branchId } });
  }
  saveSettings(branchId: string, dto: AllergenSettingsDto, actor: Actor) {
    return this.transaction(async (tx) => {
      const current = await tx.allergenConfig.findUnique({
        where: { branchId },
      });
      if ((current?.version ?? null) !== dto.expectedVersion)
        throw new ConflictException(
          'The allergen list changed. Reload before saving.',
        );
      const data = {
        enabled: dto.enabled,
        catalog: dto.catalog,
        reference: dto.reference,
        version: randomUUID(),
      };
      const result = await tx.allergenConfig.upsert({
        where: { branchId },
        create: { branchId, ...data },
        update: data,
      });
      await this.audit.record(
        {
          userId: actor.id,
          action: 'allergens.settings',
          entity: 'AllergenConfig',
          entityId: branchId,
          metadata: {
            branchId,
            before: current?.version ?? null,
            version: data.version,
          },
        },
        tx,
      );
      return result;
    });
  }
  workspace(branchId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const graph = await this.loader.load(branchId, tx);
        const resolve = createAllergenResolver(graph);
        const [settings, suppliers] = await Promise.all([
          tx.allergenConfig.findUnique({ where: { branchId } }),
          tx.supplier.findMany({
            where: { branchId, isActive: true },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
          }),
        ]);
        return {
          settings,
          suppliers,
          subjects: Object.values(graph.nodes).map((n) => ({
            key: n.key,
            name: n.name,
            active: n.active,
            ...resolve(n.key),
          })),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
  async subject(branchId: string, kind: AllergenSubjectKind, id: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const graph = await this.loader.load(branchId, tx);
        const key = `${kind}:${id}`;
        const node = graph.nodes[key];
        if (!node)
          throw new NotFoundException(
            'Allergen subject not found in this branch',
          );
        const history = await tx.allergenSubject.findFirst({
          where: { branchId, ...this.subjectWhere(kind, id) },
          include: {
            revisions: {
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              include: {
                sources: {
                  include: { supplier: { select: { id: true, name: true } } },
                },
                reviews: { orderBy: { reviewedAt: 'desc' } },
              },
            },
          },
        });
        return {
          key,
          name: node.name,
          dependencies: node.dependencies.map((d) => ({
            ...d,
            name: graph.nodes[d.key]?.name ?? d.key,
          })),
          unknownProvenance: node.unknownProvenance,
          ...createAllergenResolver(graph)(key),
          history: history?.revisions ?? [],
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
  private subjectWhere(kind: AllergenSubjectKind, id: string) {
    return kind === 'ingredient'
      ? { ingredientId: id }
      : kind === 'menu'
        ? { menuItemId: id }
        : { modifierId: id };
  }
  saveRevision(
    branchId: string,
    kind: AllergenSubjectKind,
    id: string,
    dto: AllergenRevisionDto,
    actor: Actor,
  ) {
    return this.transaction(async (tx) => {
      const graph = await this.loader.load(branchId, tx);
      const key = `${kind}:${id}`;
      if (!graph.nodes[key])
        throw new NotFoundException(
          'Allergen subject not found in this branch',
        );
      if (!graph.enabled)
        throw new BadRequestException('Enable allergen declarations first');
      const current = createAllergenResolver(graph)(key);
      if (
        JSON.stringify([...dto.expectedHeads].sort()) !==
        JSON.stringify(current.heads)
      )
        throw new ConflictException(
          'Declaration changed. Reload before saving.',
        );
      const supplierIds = [
        ...new Set(
          dto.sources.flatMap((s) => (s.supplierId ? [s.supplierId] : [])),
        ),
      ];
      const suppliers = await tx.supplier.findMany({
        where: { id: { in: supplierIds }, branchId, isActive: true },
        select: { id: true },
      });
      if (suppliers.length !== supplierIds.length)
        throw new BadRequestException(
          'Every supplier must be active and belong to this branch',
        );
      const codes = new Set(graph.catalog.map((a) => a.code));
      if (
        dto.sources.some((s) =>
          Object.keys(s.results).some((c) => !codes.has(c)),
        )
      )
        throw new BadRequestException(
          'Declaration contains an allergen outside the branch list',
        );
      if (
        dto.sources.some(
          (s) => s.evidenceDate > new Date().toISOString().slice(0, 10),
        )
      )
        throw new BadRequestException('Evidence date cannot be in the future');
      let subject = await tx.allergenSubject.findFirst({
        where: { branchId, ...this.subjectWhere(kind, id) },
      });
      if (!subject)
        subject = await tx.allergenSubject.create({
          data: {
            id: allergenFingerprint({ branchId, key }),
            branchId,
            ...this.subjectWhere(kind, id),
          },
        });
      const sourceIds = dto.sources.map(() => randomUUID());
      const revision = await tx.allergenRevision.create({
        data: {
          subjectId: subject.id,
          parentIds: current.heads,
          sourceIds,
          catalogVersion: graph.catalogVersion,
          catalog: graph.catalog,
          sourceScope: dto.sourceScope,
          createdById: actor.id,
          createdByName: actor.name,
          sources: {
            create: dto.sources.map((s, index) => ({
              ...s,
              id: sourceIds[index],
              validUntil: s.validUntil ? new Date(s.validUntil) : null,
              results: s.results,
            })),
          },
        },
      });
      await this.audit.record(
        {
          userId: actor.id,
          action: 'allergens.revision',
          entity: 'AllergenRevision',
          entityId: revision.id,
          metadata: { branchId, subject: key, parentIds: current.heads },
        },
        tx,
      );
      return revision;
    });
  }
  review(
    branchId: string,
    kind: AllergenSubjectKind,
    id: string,
    dto: AllergenReviewDto,
    actor: Actor,
  ) {
    return this.transaction(async (tx) => {
      const graph = await this.loader.load(branchId, tx);
      const key = `${kind}:${id}`;
      if (!graph.nodes[key])
        throw new NotFoundException(
          'Allergen subject not found in this branch',
        );
      const current = createAllergenResolver(graph)(key);
      if (
        !graph.enabled ||
        current.heads.length !== 1 ||
        current.heads[0] !== dto.revisionId ||
        current.fingerprint !== dto.fingerprint ||
        JSON.stringify([...dto.expectedReviewHeads].sort()) !==
          JSON.stringify(current.reviewHeads)
      )
        throw new ConflictException(
          'Declaration or composition changed. Reload and inspect it again.',
        );
      if (dto.nextReviewAt && Date.parse(dto.nextReviewAt) <= Date.now())
        throw new BadRequestException('Next review must be in the future');
      const review = await tx.allergenReview.create({
        data: {
          revisionId: dto.revisionId,
          fingerprint: dto.fingerprint,
          coverageConfirmed: dto.coverageConfirmed,
          parentIds: current.reviewHeads,
          reviewedById: actor.id,
          reviewedByName: actor.name,
          nextReviewAt: dto.nextReviewAt ? new Date(dto.nextReviewAt) : null,
        },
      });
      await this.audit.record(
        {
          userId: actor.id,
          action: 'allergens.review',
          entity: 'AllergenReview',
          entityId: review.id,
          metadata: {
            branchId,
            subject: key,
            fingerprint: dto.fingerprint,
            revisionId: dto.revisionId,
          },
        },
        tx,
      );
      return review;
    });
  }
  async publicSummaries(
    branchId: string,
  ): Promise<Record<string, AllergenSummary>> {
    const settings = await this.settings(branchId);
    if (!settings?.enabled) return {};
    return this.prisma.$transaction(
      async (tx) => {
        const graph = await this.loader.load(branchId, tx);
        const resolve = createAllergenResolver(graph);
        return Object.fromEntries(
          Object.keys(graph.nodes)
            .filter((k) => !k.startsWith('ingredient:'))
            .map((k) => [k, resolve(k).summary]),
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
