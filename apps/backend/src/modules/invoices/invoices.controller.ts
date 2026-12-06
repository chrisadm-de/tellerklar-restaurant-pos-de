// invoices.controller.ts — B2B invoice endpoints (invoices.manage permission).

import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UsePipes,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  createInvoiceSchema,
  invoiceCustomerBillingSchema,
  invoiceListQuerySchema,
  sendInvoiceEmailSchema,
  type CreateInvoiceDto,
  type InvoiceCustomerBillingDto,
  type InvoiceListQueryDto,
  type SendInvoiceEmailDto,
  type SessionUser,
} from '@tellerklar-restaurant/types';
import { Auth } from '../../common/decorators/auth.decorator';
import { AuditAction } from '../../audit/audit-action';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { InvoicesService } from './invoices.service';

@ApiTags('invoices')
@Controller('v1/invoices')
export class InvoicesController {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly branchAccess: BranchAccessService,
  ) {}

  private access(u: SessionUser, branchId: string) {
    return this.branchAccess.assertAccess(u.restaurantId, branchId);
  }

  @Auth('invoices.manage')
  @Post()
  @UsePipes(new ZodValidationPipe(createInvoiceSchema))
  @AuditAction('invoice.issued', 'OutgoingInvoice')
  async create(@CurrentUser() u: SessionUser, @Body() dto: CreateInvoiceDto) {
    await this.access(u, dto.branchId);
    return this.invoices.create(dto);
  }

  @Auth('invoices.manage')
  @Get()
  @UsePipes(new ZodValidationPipe(invoiceListQuerySchema))
  async list(@CurrentUser() u: SessionUser, @Query() q: InvoiceListQueryDto) {
    await this.access(u, q.branchId);
    return this.invoices.list(q);
  }

  @Auth('invoices.manage')
  @Get(':id')
  async get(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.invoices.get(branchId, id);
  }

  /** XRechnung 3.0.2 CII document (application/xml download). */
  @Auth('invoices.manage')
  @Get(':id/xrechnung')
  async exportCii(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.invoices.exportCii(branchId, id);
  }

  /** E-mails the invoice with the XRechnung XML attached. */
  @Auth('invoices.manage')
  @Post(':id/email')
  @UsePipes(new ZodValidationPipe(sendInvoiceEmailSchema))
  @AuditAction('invoice.emailed', 'OutgoingInvoice')
  async sendEmail(
    @CurrentUser() u: SessionUser,
    @Param('id') id: string,
    @Body() dto: SendInvoiceEmailDto,
  ) {
    await this.access(u, dto.branchId);
    return this.invoices.sendByEmail(dto.branchId, id, dto.to);
  }

  @Auth('invoices.manage')
  @Patch(':id/paid')
  @AuditAction('invoice.paid', 'OutgoingInvoice')
  async markPaid(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('id') id: string,
  ) {
    await this.access(u, branchId);
    return this.invoices.markPaid(branchId, id);
  }

  @Auth('invoices.manage')
  @Patch('customers/:customerId/billing')
  @UsePipes(new ZodValidationPipe(invoiceCustomerBillingSchema))
  @AuditAction('invoice.customer_billing_updated', 'Customer')
  async updateCustomerBilling(
    @CurrentUser() u: SessionUser,
    @Query('branchId') branchId: string,
    @Param('customerId') customerId: string,
    @Body() dto: InvoiceCustomerBillingDto,
  ) {
    await this.access(u, branchId);
    return this.invoices.updateCustomerBilling(branchId, customerId, dto);
  }
}
