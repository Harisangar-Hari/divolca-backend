//src/customer-ledger/customer-ledger.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { PrismaService } from '../prisma/prisma.service';
import { renderTablePDF } from '../reports/report-pdf.util';

interface LedgerExportResult {
    buffer: Buffer;
    filename: string;
    contentType: string;
}

@Injectable()
export class CustomerLedgerService {

    constructor(
        private prisma: PrismaService
    ) { }

    private money(value: unknown) {
        const amount = Number(value || 0);
        // Round first so a tiny negative value cannot print as "-0.00"
        const rounded = Math.round(amount * 100) / 100;
        return (rounded === 0 ? 0 : rounded).toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        });
    }

    private dateText(value: unknown) {
        if (!value) return '-';
        const date = new Date(value as string | Date);
        if (Number.isNaN(date.getTime())) return '-';
        return date.toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
        });
    }

    private methodLabel(method?: string | null, reference?: string | null) {
        const value = (method || 'cash').toLowerCase();
        if (value === 'cheque' || value === 'check') {
            return reference ? `Cheque #${reference}` : 'Cheque';
        }
        if (value === 'card') return 'Card';
        if (value === 'bank_transfer' || value === 'bank transfer' || value === 'bank') {
            return 'Bank transfer';
        }
        return 'Cash';
    }

    private typeLabel(baseType: string) {
        const labels: Record<string, string> = {
            SALE: 'Sale',
            PAYMENT: 'Payment',
            RETURN: 'Return',
            CANCELLATION: 'Cancellation',
            CANCELLATION_REVERSAL: 'Reversal',
            EDIT_ADJUSTMENT: 'Adjustment',
            CHEQUE_PENDING: 'Cheque Pending',
            CHEQUE_CLEARED: 'Cheque Cleared',
            CHEQUE_BOUNCED: 'Cheque Bounced',
            CHEQUE_ADVANCE_CLEARED: 'Advance Cleared',
            CHEQUE_ADVANCE_BOUNCED: 'Advance Bounced',
        };
        return labels[baseType] || baseType.replace(/_/g, ' ');
    }

    async getLedger(customerId: string) {
        const customer = await this.prisma.customers.findUnique({
            where: { Id: customerId },
        });

        if (!customer) {
            throw new NotFoundException('Customer not found');
        }

        const ledger = await this.prisma.customerLedgerEntries.findMany({
            where: { CustomerId: customerId },
            include: {
                Sales: { select: { InvoiceNumber: true } },
                SaleReturns: { select: { RefundMethod: true } },
            },
            orderBy: { CreatedAt: 'asc' },
        });

        // Payments hold the method (cash, cheque, card, bank transfer) and the
        // cheque/bank reference. The ledger row only knows the invoice, so we
        // match the payment to the row to build a clear description.
        const payments = await this.prisma.creditPayments.findMany({
            where: {
                OR: [
                    { CustomerId: customerId },
                    { Sales: { CustomerId: customerId } },
                ],
            },
            select: {
                Id: true,
                SaleId: true,
                Amount: true,
                PaidAt: true,
                PaymentMethod: true,
                Reference: true,
            },
        });

        const entries = ledger.map((entry) => {
            const rawType = entry.Type || '';
            const typeMatch = rawType.match(/^([A-Z_]+)/);
            const baseType = typeMatch ? typeMatch[1] : rawType;
            const chequeMatch = rawType.match(/\(Cheque #([^)]+)\)/);
            const invoice = entry.Sales?.InvoiceNumber || null;
            const invoiceText = invoice ? `Invoice ${invoice}` : 'No invoice linked';
            let description = '';

            switch (baseType) {
                case 'SALE':
                    description = `Credit sale - ${invoiceText}`;
                    break;
                case 'PAYMENT': {
                    const debit = Number(entry.Debit || 0);
                    const createdAt = new Date(entry.CreatedAt).getTime();
                    const match = payments
                        .filter((p) => {
                            if (entry.SaleId && p.SaleId !== entry.SaleId) return false;
                            if (Math.abs(Number(p.Amount || 0) - debit) > 0.01) return false;
                            return Number.isFinite(createdAt);
                        })
                        .sort((a, b) => {
                            const da = Math.abs(new Date(a.PaidAt).getTime() - createdAt);
                            const db = Math.abs(new Date(b.PaidAt).getTime() - createdAt);
                            return da - db;
                        })[0];
                    const label = this.methodLabel(
                        match?.PaymentMethod,
                        match?.Reference,
                    );
                    description = `${label} payment - ${invoiceText}`;
                    break;
                }
                case 'RETURN': {
                    const method = entry.SaleReturns?.RefundMethod;
                    description = `Return${method ? ` (${method})` : ''} - ${invoiceText}`;
                    break;
                }
                case 'CANCELLATION':
                    description = `Invoice cancelled - ${invoiceText}`;
                    break;
                case 'CANCELLATION_REVERSAL':
                    description = `Cancellation reversal - ${invoiceText}`;
                    break;
                case 'EDIT_ADJUSTMENT':
                    description = `Invoice edit adjustment - ${invoiceText}`;
                    break;
                case 'CHEQUE_PENDING':
                    description = `Cheque${chequeMatch ? ` #${chequeMatch[1]}` : ''} pending - ${invoiceText}`;
                    break;
                case 'CHEQUE_CLEARED':
                    description = `Cheque${chequeMatch ? ` #${chequeMatch[1]}` : ''} cleared - ${invoiceText}`;
                    break;
                case 'CHEQUE_BOUNCED':
                    description = `Cheque${chequeMatch ? ` #${chequeMatch[1]}` : ''} bounced - ${invoiceText}`;
                    break;
                case 'CHEQUE_ADVANCE_CLEARED':
                    description = `Cheque advance cleared - ${invoiceText}`;
                    break;
                case 'CHEQUE_ADVANCE_BOUNCED':
                    description = `Cheque advance bounced - ${invoiceText}`;
                    break;
                default:
                    description = `${this.typeLabel(baseType)} - ${invoiceText}`;
                    break;
            }

            return {
                ...entry,
                BaseType: baseType,
                TypeLabel: this.typeLabel(baseType),
                InvoiceNumber: invoice,
                Description: description,
            };
        });

        const totalCredit = ledger.reduce(
            (sum, item) => sum + Number(item.Credit),
            0
        );

        const totalDebit = ledger.reduce(
            (sum, item) => sum + Number(item.Debit),
            0
        );

        return {
            customer: {
                Id: customer.Id,
                Name: customer.Name,
                Phone: customer.Phone,
            },
            summary: {
                totalCredit,
                totalDebit,
                balance: totalCredit - totalDebit,
            },
            entries,
        };
    }

    private safeName(name: string) {
        return (name || 'Customer').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Customer';
    }

    async exportLedgerToExcel(customerId: string): Promise<LedgerExportResult> {
        const data = await this.getLedger(customerId);
        const stamp = new Date().toISOString().split('T')[0];

        const rows: any[][] = [
            [`Customer Ledger - ${data.customer.Name}`],
            [`Phone: ${data.customer.Phone || '-'}`],
            [`Generated: ${new Date().toLocaleString('en-GB')}`],
            [],
            [
                'Date',
                'Type',
                'Description',
                'Invoice',
                'Debit (LKR)',
                'Credit (LKR)',
                'Balance (LKR)',
            ],
        ];

        let running = 0;
        for (const entry of data.entries) {
            running += Number(entry.Credit || 0) - Number(entry.Debit || 0);
            rows.push([
                this.dateText(entry.CreatedAt),
                entry.TypeLabel,
                entry.Description,
                entry.InvoiceNumber || '-',
                Number(entry.Debit || 0),
                Number(entry.Credit || 0),
                Math.round(running * 100) / 100,
            ]);
        }

        rows.push([]);
        rows.push([
            'TOTAL',
            '',
            `Balance: LKR ${this.money(data.summary.balance)}`,
            '',
            Math.round(data.summary.totalDebit * 100) / 100,
            Math.round(data.summary.totalCredit * 100) / 100,
            Math.round(data.summary.balance * 100) / 100,
        ]);

        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws['!cols'] = [
            { wch: 14 },
            { wch: 17 },
            { wch: 46 },
            { wch: 18 },
            { wch: 15 },
            { wch: 15 },
            { wch: 15 },
        ];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Customer Ledger');

        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        return {
            buffer,
            filename: `Customer_Ledger_${this.safeName(data.customer.Name)}_${stamp}.xlsx`,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        };
    }

    async exportLedgerToPDF(customerId: string): Promise<LedgerExportResult> {
        const data = await this.getLedger(customerId);
        const stamp = new Date().toISOString().split('T')[0];

        let running = 0;
        const rows = data.entries.map((entry) => {
            running += Number(entry.Credit || 0) - Number(entry.Debit || 0);
            const debit = Number(entry.Debit || 0);
            const credit = Number(entry.Credit || 0);
            return [
                this.dateText(entry.CreatedAt),
                entry.TypeLabel,
                entry.Description,
                debit > 0 ? this.money(debit) : '',
                credit > 0 ? this.money(credit) : '',
                this.money(running),
            ];
        });

        const buffer = await renderTablePDF({
            title: 'Customer Ledger',
            subtitle: `${data.customer.Name}  |  Phone: ${data.customer.Phone || '-'}`,
            summary: [
                `Entries: ${data.entries.length}`,
                `Total Invoiced: LKR ${this.money(data.summary.totalCredit)}`,
                `Total Paid: LKR ${this.money(data.summary.totalDebit)}`,
                `Balance: LKR ${this.money(data.summary.balance)}`,
            ],
            columns: [
                { label: 'Date', weight: 0.95 },
                { label: 'Type', weight: 1 },
                { label: 'Description', weight: 3.1 },
                { label: 'Debit (LKR)', weight: 1.1, align: 'right' },
                { label: 'Credit (LKR)', weight: 1.1, align: 'right' },
                { label: 'Balance (LKR)', weight: 1.15, align: 'right' },
            ],
            rows,
            footerRows: [
                [
                    'TOTAL',
                    '',
                    '',
                    this.money(data.summary.totalDebit),
                    this.money(data.summary.totalCredit),
                    this.money(data.summary.balance),
                ],
            ],
            emptyText: 'No ledger entries yet',
        });

        return {
            buffer,
            filename: `Customer_Ledger_${this.safeName(data.customer.Name)}_${stamp}.pdf`,
            contentType: 'application/pdf',
        };
    }
}
