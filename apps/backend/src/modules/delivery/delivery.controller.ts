import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UsePipes,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  assignDriverSchema,
  deliveryStatusUpdateSchema,
  deliveryZoneSchema,
  deliveryZoneUpdateSchema,
  type DeliveryStatusDto,
  type SessionUser,
} from '@tellerklar-restaurant/types';
import { Auth } from '../../common/decorators/auth.decorator';
import { AuditAction } from '../../audit/audit-action';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { BranchAccessService } from '../../common/services/branch-access.service';
import {
  BillShareService,
  TRACK_TTL_SECONDS,
} from '../bill-share/bill-share.service';
import { DeliveryService } from './delivery.service';

@ApiTags('delivery')
@Controller('v1/delivery')
export class DeliveryController {
  constructor(
    private readonly delivery: DeliveryService,
    private readonly branchAccess: BranchAccessService,
    private readonly links: BillShareService,
  ) {}

  // A link the customer can open to watch this delivery. The token is signed and expires after 12 hours.
  @Auth('delivery.manage')
  @AuditAction('delivery.track_link', 'Order')
  @Post('orders/:orderId/track-link')
  async trackLink(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('orderId') orderId: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    await this.delivery.assertDeliveryOrder(branchId, orderId);
    return {
      token: this.links.issueTrackToken(orderId, branchId),
      expiresInSeconds: TRACK_TTL_SECONDS,
    };
  }

  @Auth('delivery.manage')
  @Get('zones')
  async zones(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.listZones(branchId);
  }

  @Auth('delivery.manage')
  @AuditAction('delivery_zone.created', 'DeliveryZone')
  @Post('zones')
  @UsePipes(new ZodValidationPipe(deliveryZoneSchema))
  async createZone(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Body() body: never,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.createZone(branchId, body);
  }

  @Auth('delivery.manage')
  @AuditAction('delivery_zone.updated', 'DeliveryZone')
  @Patch('zones/:id')
  @UsePipes(new ZodValidationPipe(deliveryZoneUpdateSchema))
  async updateZone(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
    @Body() body: never,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.updateZone(branchId, id, body);
  }

  @Auth('delivery.manage')
  @AuditAction('delivery_zone.deleted', 'DeliveryZone')
  @Delete('zones/:id')
  async deleteZone(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.deleteZone(branchId, id);
  }

  @Auth('delivery.manage')
  @Get('drivers')
  async drivers(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.listDrivers(branchId);
  }

  @Auth('delivery.manage')
  @Get()
  async list(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Query('history') history?: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.list(branchId, history === 'true');
  }

  @Auth('delivery.manage')
  @AuditAction('delivery.driver_assigned', 'Order')
  @Patch(':orderId/assign')
  @UsePipes(new ZodValidationPipe(assignDriverSchema))
  async assign(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('orderId') orderId: string,
    @Body() body: { driverId: string; reason?: string },
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.assignDriver(
      branchId,
      orderId,
      body.driverId,
      u.id,
      body.reason,
    );
  }

  @Auth('delivery.manage')
  @Get(':orderId/assignments')
  async assignments(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('orderId') orderId: string,
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.assignmentHistory(branchId, orderId);
  }

  @Auth('delivery.manage')
  @Patch(':orderId/status')
  @UsePipes(new ZodValidationPipe(deliveryStatusUpdateSchema))
  async status(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('orderId') orderId: string,
    @Body() body: { status: DeliveryStatusDto },
  ) {
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.delivery.setStatus(
      branchId,
      orderId,
      body.status,
      undefined,
      u.id,
    );
  }
}
