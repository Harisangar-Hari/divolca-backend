import { Controller, Get, Param, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { CustomerLedgerService } from './customer-ledger.service';
import { Permissions } from '../auth/decorators/permissions.decorator';

@Controller('customer-ledger')
export class CustomerLedgerController {
    constructor(private service: CustomerLedgerService) { }

    @Get(':customerId')
    @Permissions('canViewCustomers')
    async getLedger(@Param('customerId') customerId: string) {
        return this.service.getLedger(customerId);
    }

    @Post(':customerId/export/excel')
    @Permissions('canViewCustomers')
    async exportExcel(
        @Param('customerId') customerId: string,
        @Res() res: Response,
    ) {
        try {
            const result = await this.service.exportLedgerToExcel(customerId);
            res.setHeader('Content-Type', result.contentType);
            res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
            res.setHeader('Content-Length', result.buffer.length);
            res.end(result.buffer);
        } catch (error: unknown) {
            console.error('Customer ledger Excel export error:', error);
            if (error instanceof Error) {
                res.status(500).json({ message: 'Failed to export ledger', error: error.message });
            } else {
                res.status(500).json({ message: 'Failed to export ledger' });
            }
        }
    }

    @Post(':customerId/export/pdf')
    @Permissions('canViewCustomers')
    async exportPDF(
        @Param('customerId') customerId: string,
        @Res() res: Response,
    ) {
        try {
            const result = await this.service.exportLedgerToPDF(customerId);
            res.setHeader('Content-Type', result.contentType);
            res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
            res.setHeader('Content-Length', result.buffer.length);
            res.setHeader('Cache-Control', 'no-cache');
            res.end(result.buffer);
        } catch (error: unknown) {
            console.error('Customer ledger PDF export error:', error);
            if (error instanceof Error) {
                res.status(500).json({ message: 'Failed to export ledger', error: error.message });
            } else {
                res.status(500).json({ message: 'Failed to export ledger' });
            }
        }
    }
}
