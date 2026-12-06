import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  allergenRevisionSchema,
  allergenReviewSchema,
  allergenSettingsSchema,
  allergenSubjectKindSchema,
  type AllergenRevisionDto,
  type AllergenReviewDto,
  type AllergenSettingsDto,
  type SessionUser,
} from '@tellerklar-restaurant/types';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { AllergensService } from './allergens.service';

@ApiTags('allergens')
@Controller('v1/allergens')
export class AllergensController {
  constructor(
    private readonly service: AllergensService,
    private readonly access: BranchAccessService,
  ) {}

  private kind(value: unknown) {
    const result = allergenSubjectKindSchema.safeParse(value);
    if (!result.success)
      throw new BadRequestException('Invalid allergen subject type');
    return result.data;
  }

  @Auth('allergens.view')
  @Get()
  async workspace(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.access.assertAccess(user.restaurantId, branchId);
    return this.service.workspace(branchId);
  }

  @Auth('allergens.manage')
  @Put('settings')
  async settings(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
    @Body(new ZodValidationPipe(allergenSettingsSchema))
    dto: AllergenSettingsDto,
  ) {
    await this.access.assertAccess(user.restaurantId, branchId);
    return this.service.saveSettings(branchId, dto, user);
  }

  @Auth('allergens.view')
  @Get(':kind/:id')
  async subject(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
    @Param('kind') kind: 'ingredient' | 'menu' | 'modifier',
    @Param('id') id: string,
  ) {
    await this.access.assertAccess(user.restaurantId, branchId);
    return this.service.subject(branchId, this.kind(kind), id);
  }

  @Auth('allergens.manage')
  @Post(':kind/:id/revisions')
  async revision(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
    @Param('kind') kind: 'ingredient' | 'menu' | 'modifier',
    @Param('id') id: string,
    @Body(new ZodValidationPipe(allergenRevisionSchema))
    dto: AllergenRevisionDto,
  ) {
    await this.access.assertAccess(user.restaurantId, branchId);
    return this.service.saveRevision(branchId, this.kind(kind), id, dto, user);
  }

  @Auth('allergens.review')
  @Post(':kind/:id/reviews')
  async review(
    @CurrentUser() user: SessionUser,
    @Query('branchId') branchId: string,
    @Param('kind') kind: 'ingredient' | 'menu' | 'modifier',
    @Param('id') id: string,
    @Body(new ZodValidationPipe(allergenReviewSchema)) dto: AllergenReviewDto,
  ) {
    await this.access.assertAccess(user.restaurantId, branchId);
    return this.service.review(branchId, this.kind(kind), id, dto, user);
  }
}
