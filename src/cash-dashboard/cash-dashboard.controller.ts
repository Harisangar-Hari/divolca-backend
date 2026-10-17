import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';

import { CashDashboardService } from './cash-dashboard.service';
import { ManualCashDto } from './dto/manual-cash.dto';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { ApiOperation } from '@nestjs/swagger';
import { CreateManualCashEntryDto } from './dto/manual-cash-entry.dto';

@Controller('cash-dashboard')
export class CashDashboardController {
    constructor(private service: CashDashboardService) { }

    @Get('daily')
    @Permissions('canViewCashDashboard')
    async getDaily(@Query('date') date: string) {
        return this.service.getDaily(new Date(date));
    }

    @Post('manual')
    @Permissions('canCreateExpenses')
    async addManualCash(@Body() dto: ManualCashDto) {
        return this.service.addManualCash(dto);
    }


    // ============================
    // MANUAL CASH ENTRIES (new table)
    // ============================
    @Post('manual-entries')
    @Permissions('canCreateExpenses')
    @ApiOperation({ summary: 'Create a manual cash entry' })
    async createManualCashEntry(
        @Body() dto: CreateManualCashEntryDto,
    ) {
        return this.service.createManualCashEntry(dto);
    }

    @Get('manual-entries')
    @Permissions('canViewCashDashboard')
    @ApiOperation({ summary: 'List manual cash entries' })
    async getManualCashEntries(
        @Query('type') type?: 'IN' | 'OUT',
        @Query('category') category?: string,
        @Query('startDate') startDate?: string,
        @Query('endDate') endDate?: string,
    ) {
        return this.service.getManualCashEntries({
            type,
            category,
            startDate,
            endDate,
        });
    }

    @Delete('manual-entries/:id')
    @Permissions('canCreateExpenses')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Delete a manual cash entry' })
    async deleteManualCashEntry(@Param('id') id: string) {
        return this.service.deleteManualCashEntry(id);
    }
}