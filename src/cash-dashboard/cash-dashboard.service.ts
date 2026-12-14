//src/cash-dashboard/cash-dashboard.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import { ManualCashDto } from './dto/manual-cash.dto';
import { CreateManualCashEntryDto } from './dto/manual-cash-entry.dto';

@Injectable()
export class CashDashboardService {
    constructor(
        private prisma: PrismaService,
    ) { }

    // A sale is test data when its customer is a test customer, or when any
    // line holds a test product. Test data stays out of the cash report.
    private notTestSales() {
        return {
            AND: [
                {
                    OR: [
                        { CustomerId: null },
                        { Customers: { IsTestCustomer: false } },
                    ],
                },
                {
                    SaleItems: {
                        none: { Products: { IsTestProduct: true } },
                    },
                },
                {
                    // A fully returned test sale has no items left, so also
                    // look at what was returned.
                    NOT: {
                        SaleReturns: {
                            some: {
                                SaleReturnItems: {
                                    some: { Products: { IsTestProduct: true } },
                                },
                            },
                        },
                    },
                },
            ],
        };
    }

    // Invoice numbers and cheque numbers that belong to test sales or test
    // purchases. Cash rows that point to one of them are test data.
    private async testReferenceIds(): Promise<string[]> {
        const testSales = await this.prisma.sales.findMany({
            where: { NOT: this.notTestSales() },
            select: { Id: true, InvoiceNumber: true, CustomerId: true },
        });
        const testSaleIds = testSales.map((s) => s.Id);
        const testCustomerIds = [
            ...new Set(
                testSales.map((s) => s.CustomerId).filter(Boolean) as string[],
            ),
        ];

        const testPurchases = await this.prisma.purchases.findMany({
            where: {
                OR: [
                    { Suppliers: { IsTestSupplier: true } },
                    {
                        PurchaseItems: {
                            some: { Products: { IsTestProduct: true } },
                        },
                    },
                ],
            },
            select: { Id: true, InvoiceNumber: true, SupplierId: true },
        });
        const testPurchaseIds = testPurchases.map((p) => p.Id);
        const testSupplierIds = [
            ...new Set(
                testPurchases
                    .map((p) => p.SupplierId)
                    .filter(Boolean) as string[],
            ),
        ];

        const creditCheques = await this.prisma.creditPayments.findMany({
            where: {
                PaymentMethod: 'cheque',
                Reference: { not: null },
                OR: [
                    ...(testSaleIds.length > 0
                        ? [{ SaleId: { in: testSaleIds } }]
                        : []),
                    ...(testCustomerIds.length > 0
                        ? [{ CustomerId: { in: testCustomerIds } }]
                        : []),
                ],
            },
            select: { Reference: true },
        });

        const supplierCheques = await this.prisma.supplierPayments.findMany({
            where: {
                PaymentMethod: 'Cheque',
                ChequeNumber: { not: null },
                OR: [
                    ...(testPurchaseIds.length > 0
                        ? [{ PurchaseId: { in: testPurchaseIds } }]
                        : []),
                    ...(testSupplierIds.length > 0
                        ? [{ SupplierId: { in: testSupplierIds } }]
                        : []),
                ],
            },
            select: { ChequeNumber: true },
        });

        return [
            ...new Set([
                ...testSales.map((s) => s.InvoiceNumber),
                ...testPurchases.map((p) => p.InvoiceNumber),
                ...creditCheques.map((c) => c.Reference as string),
                ...supplierCheques.map((s) => s.ChequeNumber as string),
            ]),
        ];
    }

    async getDaily(date: Date) {
        // Convert to UTC to handle timezones correctly
        const utcDate = new Date(
            Date.UTC(
                date.getFullYear(),
                date.getMonth(),
                date.getDate(),
            ),
        );

        const start = utcDate;
        const end = new Date(start);
        end.setUTCDate(end.getUTCDate() + 1);

        // Reference numbers of every test record, not only the records made
        // today. A payment today can point to a test invoice made weeks ago,
        // and that money must stay out of the drawer totals too.
        const testInvoices = await this.testReferenceIds();

        // ============================================================
        // 1. GET CASH LEDGER ENTRIES (Manual cash + Physical drawer)
        // ============================================================
        const entries = await this.prisma.cashLedgerEntries.findMany({
            where: {
                Date: {
                    gte: start,
                    lt: end,
                },
                ...(testInvoices.length > 0
                    ? {
                        OR: [
                            { ReferenceId: null },
                            { ReferenceId: { notIn: testInvoices } },
                        ],
                    }
                    : {}),
            },
            orderBy: {
                Date: 'asc',
            },
        });

        const totalIn = entries
            .filter((x) => x.Type === 'IN')
            .reduce((sum, x) => sum + Number(x.Amount), 0);

        const totalOut = entries
            .filter((x) => x.Type === 'OUT')
            .reduce((sum, x) => sum + Number(x.Amount), 0);

        const cashBalance = totalIn - totalOut;

        // ============================================================
        // 2. GET SALES STATS (Separated by the new 'paymentMode' column)
        // ============================================================
        // We run these queries in a transaction to ensure data consistency.
        const [cashSalesAgg, cardSalesAgg, creditSalesAgg] =
            await this.prisma.$transaction([
                // Cash Sales
                this.prisma.sales.aggregate({
                    _sum: { PaidAmount: true },
                    where: {
                        CreatedAt: {
                            gte: start,
                            lt: end,
                        },
                        paymentMode: 'cash',
                        ...this.notTestSales(),
                    },
                }),
                // Card Sales
                this.prisma.sales.aggregate({
                    _sum: { PaidAmount: true },
                    where: {
                        CreatedAt: {
                            gte: start,
                            lt: end,
                        },
                        paymentMode: 'card',
                        ...this.notTestSales(),
                    },
                }),
                // Credit Sales
                this.prisma.sales.aggregate({
                    _sum: { PaidAmount: true },
                    where: {
                        CreatedAt: {
                            gte: start,
                            lt: end,
                        },
                        paymentMode: 'credit',
                        ...this.notTestSales(),
                    },
                }),
            ]);

        const cashSales = Number(cashSalesAgg._sum?.PaidAmount ?? 0);
        const cardSales = Number(cardSalesAgg._sum?.PaidAmount ?? 0);
        const creditSales = Number(creditSalesAgg._sum?.PaidAmount ?? 0);

        // ============================================================
        // 3. RETURN PERFECTLY SEPARATED DATA
        // ============================================================
        return {
            date: start,

            // Cash Ledger Stats (Physical drawer & manual entries)
            totalIn,
            totalOut,
            cashBalance,

            // Sales Stats (Broken down by payment type)
            cashSales,
            cardSales,
            creditSales,

            // Grand total of all revenue for the day
            grandTotal: cashSales + cardSales + creditSales,

            // The raw ledger entries (for the table)
            entries,
        };
    }

    async addManualCash(dto: ManualCashDto) {
        if (dto.amount <= 0) {
            throw new BadRequestException('Amount must be greater than zero');
        }

        await this.prisma.cashLedgerEntries.create({
            data: {
                Id: crypto.randomUUID(),
                Date: new Date(),
                CreatedAt: new Date(),
                Type: dto.type,
                Amount: dto.amount,
                Category: dto.category,
                Description: dto.description ?? 'Manual Cash Entry',
                ReferenceId: null,
            },
        });

        return {
            message: 'Manual cash entry added successfully',
        };
    }


    // ============================================================
    // MANUAL CASH ENTRIES (dedicated table, independent of sales)
    // ============================================================
    async createManualCashEntry(dto: CreateManualCashEntryDto) {
        if (dto.amount <= 0) {
            throw new BadRequestException('Amount must be greater than zero');
        }

        const entry = await this.prisma.manualCashEntries.create({
            data: {
                Id: crypto.randomUUID(),
                Date: new Date(),
                Type: dto.type,
                Amount: dto.amount,
                Category: dto.category,
                Description: dto.description,
            },
        });

        return {
            message: 'Manual cash entry added successfully',
            entry: {
                id: entry.Id,
                date: entry.Date,
                type: entry.Type,
                amount: Number(entry.Amount),
                category: entry.Category,
                description: entry.Description,
            },
        };
    }

    async getManualCashEntries(filters?: {
        type?: 'IN' | 'OUT';
        category?: string;
        startDate?: string;
        endDate?: string;
    }) {
        const where: any = {};

        if (filters?.type) {
            where.Type = filters.type;
        }

        if (filters?.category) {
            where.Category = filters.category;
        }

        if (filters?.startDate || filters?.endDate) {
            where.Date = {};
            if (filters.startDate) {
                where.Date.gte = new Date(filters.startDate);
            }
            if (filters.endDate) {
                const end = new Date(filters.endDate);
                end.setUTCDate(end.getUTCDate() + 1);
                where.Date.lt = end;
            }
        }

        // Fetch ascending so running balance is correct
        const entries = await this.prisma.manualCashEntries.findMany({
            where,
            orderBy: { Date: 'asc' },
        });

        // Compute running balance chronologically
        let running = 0;
        const withRunning = entries.map((e) => {
            const amount = Number(e.Amount);
            running += e.Type === 'IN' ? amount : -amount;

            return {
                id: e.Id,
                date: e.Date,
                type: e.Type,
                amount,
                category: e.Category,
                description: e.Description,
                runningBalance: running,
            };
        });

        // Display newest first (running balance already baked in)
        const displayed = [...withRunning].reverse();

        // Filtered totals
        const filteredIn = entries
            .filter((e) => e.Type === 'IN')
            .reduce((s, e) => s + Number(e.Amount), 0);

        const filteredOut = entries
            .filter((e) => e.Type === 'OUT')
            .reduce((s, e) => s + Number(e.Amount), 0);

        // All-time totals (independent of filters) — the true balance
        const allTime = await this.prisma.manualCashEntries.findMany({
            select: { Type: true, Amount: true },
        });

        const allTimeIn = allTime
            .filter((e) => e.Type === 'IN')
            .reduce((s, e) => s + Number(e.Amount), 0);

        const allTimeOut = allTime
            .filter((e) => e.Type === 'OUT')
            .reduce((s, e) => s + Number(e.Amount), 0);

        return {
            entries: displayed,
            totals: {
                filteredIn,
                filteredOut,
                filteredBalance: filteredIn - filteredOut,
                allTimeIn,
                allTimeOut,
                allTimeBalance: allTimeIn - allTimeOut,
                count: entries.length,
            },
        };
    }

    async deleteManualCashEntry(id: string) {
        const entry = await this.prisma.manualCashEntries.findUnique({
            where: { Id: id },
        });

        if (!entry) {
            throw new NotFoundException('Entry not found');
        }

        await this.prisma.manualCashEntries.delete({ where: { Id: id } });

        return { message: 'Entry deleted successfully' };
    }
}