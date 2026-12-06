import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import type { SessionUser } from '@tellerklar-restaurant/types';
import { Auth } from '../../common/decorators/auth.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { BranchAccessService } from '../../common/services/branch-access.service';
import { toCsv } from './csv';
import { EXPORT_TYPES, isExportFormat } from './export';
import { renderReportOffloaded as renderReport } from './export-offload';
import { assertCanViewReport, ReportsService } from './reports.service';

@ApiTags('reports')
@Controller('v1/reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly branchAccess: BranchAccessService,
  ) {}

  @Auth('reports.access')
  @Get()
  catalog(@CurrentUser() u: SessionUser) {
    return this.reports.catalog(u.permissions);
  }

  // Read-only view of one bill for report viewers. Declared before ':key' so "bills" is not read as a report key.
  @Auth('reports.access')
  @Get('bills/:orderId')
  async bill(
    @CurrentUser() u: SessionUser,
    @Param('orderId') orderId: string,
    @Query('branchId') branchId: string,
  ) {
    assertCanViewReport(u.permissions, 'invoices');
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.reports.bill(branchId, orderId);
  }

  @Auth('reports.access')
  @Get(':key')
  async run(
    @CurrentUser() u: SessionUser,
    @Param('key') key: string,
    @Query('branchId') branchId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    assertCanViewReport(u.permissions, key);
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    return this.reports.run(key, branchId, from, to);
  }

  // Exporting takes the extra data.export permission on top of viewing.
  @Auth('reports.access', 'data.export')
  @Get(':key/csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  async csv(
    @CurrentUser() u: SessionUser,
    @Param('key') key: string,
    @Query('branchId') branchId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    assertCanViewReport(u.permissions, key);
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    const r = await this.reports.run(key, branchId, from, to);
    return toCsv(r.columns, r.totals ? [...r.rows, r.totals] : r.rows);
  }

  // Excel / PDF / CSV through one endpoint. Same permissions as the CSV one.
  @Auth('reports.access', 'data.export')
  @Get(':key/export')
  async export(
    @CurrentUser() u: SessionUser,
    @Param('key') key: string,
    @Query('branchId') branchId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('format') format = 'xlsx',
    @Res() res: Response,
  ) {
    if (!isExportFormat(format))
      throw new BadRequestException('format must be csv, xlsx or pdf');
    assertCanViewReport(u.permissions, key);
    await this.branchAccess.assertAccess(u.restaurantId, branchId);
    const r = await this.reports.run(key, branchId, from, to);
    const body = await renderReport(r, format, `${from} to ${to}`);
    const t = EXPORT_TYPES[format];
    res.setHeader('Content-Type', t.mime);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${key}_${from}_${to}.${t.ext}"`,
    );
    res.send(body);
  }
}
