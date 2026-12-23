// src/reports/reports.service.ts
import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import { renderTablePDF } from './report-pdf.util';

interface StockFilterOptions {
    categoryId?: string;
    brandId?: string;
    minStock?: number;
    maxStock?: number;
    search?: string;
}

interface DateFilterOptions {
    startDate?: Date;
    endDate?: Date;
    paymentMode?: string;
    includeCancelled?: boolean;
}

interface PDFResult {
    buffer: Buffer;
    filename: string;
    contentType: string;
}

interface ChequeReportFilters {
    startDate?: Date;
    endDate?: Date;
    month?: string; // YYYY-MM
    status?: string;
    search?: string;
}

/** Cheque removed from a report, so test/mistaken cheques can be hidden. */
export interface ChequeExclusionInput {
    /** Row key from the report (ChequeReportRow.Id) */
    key?: string;
    reason?: string;
}

export type ChequeReportType = 'credit' | 'supplier';


@Injectable()
export class ReportsService {
    constructor(private prisma: PrismaService) { }

    // ============================
    // STOCK IN HAND REPORT
    // ============================
    async getStockInHand() {
        const products = await this.prisma.products.findMany({
            where: { IsTestProduct: false },
            include: {
                Categories: true,
                Brands: true,
            },
            orderBy: {
                Name: 'asc',
            },
        });

        return products.map((product) => ({
            Id: product.Id,
            Name: product.Name,
            Barcode: product.Barcode,
            SKU: product.SKU,
            StockQty: product.StockQty,
            Unit: product.Unit,
            CostPrice: product.CostPrice,
            Price: product.Price,
            ReorderLevel: product.ReorderLevel,
            Category: product.Categories?.Name || null,
            CategoryId: product.CategoryId,
            Brand: product.Brands?.Name || null,
            BrandId: product.BrandId,
            Amount: Number(product.CostPrice) * product.StockQty,
            Status: product.StockQty <= product.ReorderLevel ? 'LOW_STOCK' : 'OK',
        }));
    }

    // ============================
    // TEST DATA RULE
    // A sale is test data when its customer is a test customer, or when
    // any line holds a test product. Reports must not show test data.
    // ============================
    private notTestSales(): Prisma.SalesWhereInput {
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

    // ============================
    // STOCK IN HAND WITH FILTERS
    // ============================
    async getStockInHandFiltered(options: StockFilterOptions) {
        const where: Prisma.ProductsWhereInput = {
            IsTestProduct: false,
        };

        if (options.categoryId) {
            where.CategoryId = options.categoryId;
        }

        if (options.brandId) {
            where.BrandId = options.brandId;
        }

        // ✅ FIXED: Properly build the StockQty filter
        const stockFilter: Prisma.IntFilter = {};

        if (options.minStock !== undefined) {
            stockFilter.gte = options.minStock;
        }

        if (options.maxStock !== undefined) {
            stockFilter.lte = options.maxStock;
        }

        if (Object.keys(stockFilter).length > 0) {
            where.StockQty = stockFilter;
        }

        if (options.search) {
            where.OR = [
                { Name: { contains: options.search, mode: 'insensitive' } },
                { Barcode: { contains: options.search } },
                { SKU: { contains: options.search, mode: 'insensitive' } },
            ];
        }

        const products = await this.prisma.products.findMany({
            where,
            include: {
                Categories: true,
                Brands: true,
            },
            orderBy: {
                Name: 'asc',
            },
        });

        return products.map((product) => ({
            Id: product.Id,
            Name: product.Name,
            Barcode: product.Barcode,
            SKU: product.SKU,
            StockQty: product.StockQty,
            Unit: product.Unit,
            CostPrice: product.CostPrice,
            Price: product.Price,
            ReorderLevel: product.ReorderLevel,
            Category: product.Categories?.Name || null,
            Brand: product.Brands?.Name || null,
            Amount: Number(product.CostPrice) * product.StockQty,
            Status: product.StockQty <= product.ReorderLevel ? 'LOW_STOCK' : 'OK',
        }));
    }

    // ============================
    // LOW STOCK REPORT
    // ============================
    async getLowStockItems() {
        const products = await this.prisma.products.findMany({
            where: {
                IsTestProduct: false,
                StockQty: {
                    lte: this.prisma.products.fields.ReorderLevel,
                },
            },
            include: {
                Categories: true,
                Brands: true,
            },
            orderBy: {
                Name: 'asc',
            },
        });

        return products.map((product) => ({
            Id: product.Id,
            Name: product.Name,
            Barcode: product.Barcode,
            SKU: product.SKU,
            StockQty: product.StockQty,
            ReorderLevel: product.ReorderLevel,
            Unit: product.Unit,
            CostPrice: product.CostPrice,
            Price: product.Price,
            Category: product.Categories?.Name || null,
            Brand: product.Brands?.Name || null,
            NeedToOrder: product.ReorderLevel - product.StockQty,
            Amount: Number(product.CostPrice) * product.StockQty,
        }));
    }

    // ============================
    // STOCK VALUE SUMMARY
    // ============================
    async getStockValueSummary() {
        const products = await this.prisma.products.findMany({
            where: { IsTestProduct: false },
            select: {
                StockQty: true,
                CostPrice: true,
                Price: true,
                Categories: {
                    select: {
                        Name: true,
                    },
                },
                Brands: {
                    select: {
                        Name: true,
                    },
                },
            },
        });

        let totalQuantity = 0;
        let totalCostValue = 0;
        let totalSellingValue = 0;

        const categorySummary: Record<string, { quantity: number; costValue: number; sellingValue: number }> = {};
        const brandSummary: Record<string, { quantity: number; costValue: number; sellingValue: number }> = {};

        products.forEach((product) => {
            const qty = product.StockQty || 0;
            const costValue = Number(product.CostPrice || 0) * qty;
            const sellingValue = Number(product.Price || 0) * qty;

            totalQuantity += qty;
            totalCostValue += costValue;
            totalSellingValue += sellingValue;

            const categoryName = product.Categories?.Name || 'Uncategorized';
            if (!categorySummary[categoryName]) {
                categorySummary[categoryName] = { quantity: 0, costValue: 0, sellingValue: 0 };
            }
            categorySummary[categoryName].quantity += qty;
            categorySummary[categoryName].costValue += costValue;
            categorySummary[categoryName].sellingValue += sellingValue;

            const brandName = product.Brands?.Name || 'Unbranded';
            if (!brandSummary[brandName]) {
                brandSummary[brandName] = { quantity: 0, costValue: 0, sellingValue: 0 };
            }
            brandSummary[brandName].quantity += qty;
            brandSummary[brandName].costValue += costValue;
            brandSummary[brandName].sellingValue += sellingValue;
        });

        return {
            total: {
                quantity: totalQuantity,
                costValue: totalCostValue,
                sellingValue: totalSellingValue,
                profitMargin: totalCostValue > 0 ? ((totalSellingValue - totalCostValue) / totalCostValue) * 100 : 0,
            },
            byCategory: Object.entries(categorySummary).map(([name, data]) => ({
                name,
                ...data,
                profitMargin: data.costValue > 0 ? ((data.sellingValue - data.costValue) / data.costValue) * 100 : 0,
            })),
            byBrand: Object.entries(brandSummary).map(([name, data]) => ({
                name,
                ...data,
                profitMargin: data.costValue > 0 ? ((data.sellingValue - data.costValue) / data.costValue) * 100 : 0,
            })),
        };
    }

    // ============================
    // EXPORT STOCK TO EXCEL
    // ============================
    async exportStockToExcel() {
        const products = await this.getStockInHand();

        const excelData = products.map((product) => ({
            'Item Name': product.Name,
            Barcode: product.Barcode,
            SKU: product.SKU,
            Category: product.Category || '-',
            Brand: product.Brand || '-',
            Quantity: product.StockQty,
            Unit: product.Unit,
            'Cost Price (LKR)': Number(product.CostPrice),
            'Selling Price (LKR)': Number(product.Price),
            'Total Value (LKR)': Number(product.Amount),
            'Reorder Level': product.ReorderLevel,
            Status: product.Status === 'LOW_STOCK' ? '⚠️ Low Stock' : '✅ OK',
        }));

        const ws = XLSX.utils.json_to_sheet(excelData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Stock In Hand');

        const colWidths = [
            { wch: 30 },
            { wch: 20 },
            { wch: 15 },
            { wch: 15 },
            { wch: 15 },
            { wch: 10 },
            { wch: 8 },
            { wch: 18 },
            { wch: 18 },
            { wch: 20 },
            { wch: 15 },
            { wch: 15 },
        ];
        ws['!cols'] = colWidths;

        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        return {
            buffer,
            filename: `Stock_In_Hand_${new Date().toISOString().split('T')[0]}.xlsx`,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        };
    }

    // ============================
    // EXPORT STOCK TO PDF
    // ============================
    // src/reports/reports.service.ts - Complete working PDF generation

    async exportStockToPDF(): Promise<PDFResult> {
        const products = await this.getStockInHand();

        // ✅ Import pdfkit with require (more reliable)
        const PDFDocument = require('pdfkit');

        // Create a new PDF document
        const doc = new PDFDocument({
            size: 'A4',
            layout: 'landscape',
            margins: { top: 30, bottom: 30, left: 30, right: 30 },
            bufferPages: true,
        });

        // Money with 2 decimals and thousands commas
        const money = (value: unknown) =>
            Number(value || 0).toLocaleString('en-US', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
            });

        // Shorten text so it never spills into the next column
        const fit = (value: unknown, maxWidth: number) => {
            const text = String(value ?? '-');
            if (doc.widthOfString(text) <= maxWidth) return text;
            let cut = text;
            while (cut.length > 1 && doc.widthOfString(`${cut}...`) > maxWidth) {
                cut = cut.slice(0, -1);
            }
            return `${cut}...`;
        };

        // Create a promise to handle the PDF generation
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];

            // Collect PDF data chunks
            doc.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
            });

            // When PDF is complete
            doc.on('end', () => {
                try {
                    const pdfBuffer = Buffer.concat(chunks);

                    // Validate the PDF
                    if (pdfBuffer.length === 0) {
                        reject(new Error('Generated PDF is empty'));
                        return;
                    }

                    // Check if it's a valid PDF (starts with %PDF)
                    const pdfHeader = pdfBuffer.slice(0, 4).toString();
                    if (pdfHeader !== '%PDF') {
                        reject(new Error('Invalid PDF format'));
                        return;
                    }

                    resolve({
                        buffer: pdfBuffer,
                        filename: `Stock_In_Hand_${new Date().toISOString().split('T')[0]}.pdf`,
                        contentType: 'application/pdf',
                    });
                } catch (error) {
                    reject(error);
                }
            });

            doc.on('error', (error: any) => {
                reject(error);
            });

            try {
                // ============================
                // Build the PDF Content
                // ============================
                const pageWidth = doc.page.width;
                const pageHeight = doc.page.height;
                const left = 30;
                const right = pageWidth - 30;
                const contentWidth = right - left;

                // Header
                doc.fontSize(20);
                doc.font('Helvetica-Bold');
                doc.fillColor('#0B6E4F');
                doc.text('Stock In Hand Report', left, 30, { width: contentWidth, align: 'center' });

                // Date
                doc.fontSize(10);
                doc.font('Helvetica');
                doc.fillColor('#666666');
                const dateStr = new Date().toLocaleString('en-US', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                });
                doc.text(`Generated: ${dateStr}`, left, doc.y + 4, { width: contentWidth, align: 'center' });

                // Summary
                const totalItems = products.length;
                const totalQuantity = products.reduce((sum, p) => sum + (p.StockQty || 0), 0);
                const totalValue = products.reduce((sum, p) => sum + Number(p.Amount || 0), 0);
                const lowStockItems = products.filter((p) => p.Status === 'LOW_STOCK').length;

                // Table columns. The widths add up to the full page width.
                const columns = {
                    name: 220,
                    barcode: 96,
                    sku: 62,
                    qty: 40,
                    unit: 44,
                    cost: 84,
                    sell: 84,
                    value: 92,
                    status: 60,
                };
                const tableWidth = Object.values(columns).reduce((a, b) => a + b, 0);
                const xStart = left;

                // Summary row: all four values share one baseline
                const summaryY = doc.y + 14;
                doc.fontSize(9);
                doc.font('Helvetica');
                doc.fillColor('#000000');
                doc.text(`Total Items: ${totalItems}`, xStart, summaryY, { width: 176, lineBreak: false });
                doc.text(`Total Quantity: ${totalQuantity}`, xStart + 176, summaryY, { width: 196, lineBreak: false });
                doc.text(`Total Value: LKR ${money(totalValue)}`, xStart + 372, summaryY, { width: 236, lineBreak: false });
                doc.text(`Low Stock: ${lowStockItems}`, xStart + 608, summaryY, { width: tableWidth - 608, lineBreak: false });

                const pad = 4;
                const rowHeight = 16;
                const headerHeight = 18;
                const bottomLimit = pageHeight - 46; // keep room for the footer

                const cols: { key: string; label: string; width: number; align: 'left' | 'center' | 'right' }[] = [
                    { key: 'name', label: 'Item Name', width: columns.name, align: 'left' },
                    { key: 'barcode', label: 'Barcode', width: columns.barcode, align: 'left' },
                    { key: 'sku', label: 'SKU', width: columns.sku, align: 'left' },
                    { key: 'qty', label: 'QTY', width: columns.qty, align: 'right' },
                    { key: 'unit', label: 'Unit', width: columns.unit, align: 'center' },
                    { key: 'cost', label: 'Cost (LKR)', width: columns.cost, align: 'right' },
                    { key: 'sell', label: 'Sell (LKR)', width: columns.sell, align: 'right' },
                    { key: 'value', label: 'Value (LKR)', width: columns.value, align: 'right' },
                    { key: 'status', label: 'Status', width: columns.status, align: 'center' },
                ];

                // Draw one cell so the text always sits inside its own column
                const drawCell = (
                    text: string,
                    x: number,
                    width: number,
                    align: 'left' | 'center' | 'right',
                    y: number,
                ) => {
                    const textWidth = doc.widthOfString(text);
                    let textX = x + pad;
                    if (align === 'right') {
                        textX = x + width - pad - textWidth;
                    } else if (align === 'center') {
                        textX = x + (width - textWidth) / 2;
                    }
                    doc.text(text, textX, y, { lineBreak: false });
                };

                let y = summaryY + 26;
                let pageTop = y;

                const drawHeaderRow = () => {
                    doc.rect(xStart, y, tableWidth, headerHeight).fill('#0B6E4F');
                    doc.fontSize(7.5);
                    doc.font('Helvetica-Bold');
                    doc.fillColor('#FFFFFF');
                    let x = xStart;
                    cols.forEach((col) => {
                        drawCell(col.label, x, col.width, col.align, y + 6);
                        x += col.width;
                    });
                    y += headerHeight;
                };

                // Close the table on the current page with column lines and a border
                const drawTableFrame = (fromY: number, toY: number) => {
                    doc.strokeColor('#C7D2E5');
                    doc.lineWidth(0.5);
                    let x = xStart;
                    cols.forEach((col) => {
                        x += col.width;
                        if (x < xStart + tableWidth - 0.5) {
                            doc.moveTo(x, fromY).lineTo(x, toY).stroke();
                        }
                    });
                    doc.rect(xStart, fromY, tableWidth, Math.max(toY - fromY, 1)).stroke();
                };

                drawHeaderRow();
                doc.font('Helvetica');
                doc.fontSize(7);

                products.forEach((product, index) => {
                    // Page break
                    if (y + rowHeight > bottomLimit) {
                        drawTableFrame(pageTop, y);
                        doc.addPage();
                        pageTop = 30;
                        y = 30;
                        drawHeaderRow();
                        doc.font('Helvetica');
                        doc.fontSize(7);
                    }

                    // Alternating row colors
                    if (index % 2 === 0) {
                        doc.rect(xStart, y, tableWidth, rowHeight).fill('#F3F4F6');
                    }

                    const isLow = product.Status === 'LOW_STOCK';
                    const cells: Record<string, string> = {
                        name: fit(product.Name || '-', columns.name - pad * 2),
                        barcode: fit(product.Barcode || '-', columns.barcode - pad * 2),
                        sku: fit(product.SKU || '-', columns.sku - pad * 2),
                        qty: String(product.StockQty ?? 0),
                        unit: fit(product.Unit || 'pcs', columns.unit - pad * 2),
                        cost: money(product.CostPrice),
                        sell: money(product.Price),
                        value: money(product.Amount),
                        status: isLow ? 'LOW' : 'OK',
                    };

                    let x = xStart;
                    cols.forEach((col) => {
                        doc.fillColor(col.key === 'status' && isLow ? '#B91C1C' : '#000000');
                        drawCell(cells[col.key], x, col.width, col.align, y + 5);
                        x += col.width;
                    });

                    y += rowHeight;
                });

                drawTableFrame(pageTop, y);

                // Footer on every page, with the correct page numbers
                const range = doc.bufferedPageRange();
                const totalPages = range.count;
                for (let i = 0; i < totalPages; i++) {
                    doc.switchToPage(range.start + i);
                    doc.page.margins.bottom = 0;
                    doc.fontSize(8);
                    doc.font('Helvetica');
                    doc.fillColor('#888888');
                    doc.text(
                        `Generated by Karrali POS | Page ${i + 1} of ${totalPages}`,
                        left,
                        pageHeight - 24,
                        { width: contentWidth, align: 'center', lineBreak: false },
                    );
                }

                // Finalize the PDF
                doc.end();
            } catch (error) {
                reject(error);
            }
        });
    }

    // ============================
    // SALES REPORT
    // ============================
    async getSalesReport(filters: DateFilterOptions) {
        const where: Prisma.SalesWhereInput = {};

        // Date range
        const createdAtFilter: Prisma.DateTimeFilter = {};
        if (filters.startDate) {
            createdAtFilter.gte = filters.startDate;
        }
        if (filters.endDate) {
            const end = new Date(filters.endDate);
            end.setUTCDate(end.getUTCDate() + 1);
            createdAtFilter.lt = end;
        }
        if (Object.keys(createdAtFilter).length > 0) {
            where.CreatedAt = createdAtFilter;
        }

        // Payment mode
        if (filters.paymentMode) {
            where.paymentMode = filters.paymentMode;
        }

        // Exclude cancelled unless requested
        if (!filters.includeCancelled) {
            where.Status = { not: 4 };
        }

        // ✅ Exclude test data, but keep walk-in sales with no customer
        const notTest = this.notTestSales();
        if (where.AND) {
            (where.AND as any[]).push(notTest);
        } else {
            where.AND = [notTest];
        }

        const sales = await this.prisma.sales.findMany({
            where,
            include: {
                Customers: true,
                SaleItems: {
                    include: {
                        Products: true,
                    },
                },
                SalePayments: true,
            },
            orderBy: {
                CreatedAt: 'desc',
            },
        });

        return sales.map((sale) => ({
            Id: sale.Id,
            InvoiceNumber: sale.InvoiceNumber,
            TotalAmount: sale.TotalAmount,
            PaidAmount: sale.PaidAmount,
            BalanceAmount: sale.BalanceAmount,
            PaymentMode: sale.paymentMode,
            IsCreditSale: sale.IsCreditSale,
            CreatedAt: sale.CreatedAt,
            CustomerId: sale.CustomerId,
            CustomerName: sale.Customers?.Name || 'Walk-in Customer',
            CustomerPhone: sale.Customers?.Phone || '',
            Status: sale.Status,
            Items: sale.SaleItems.map((item) => ({
                Name: item.Products.Name,
                Quantity: item.Quantity,
                UnitPrice: item.UnitPrice,
                Total: item.Total,
                Discount: item.Discount,
            })),
            TotalItems: sale.SaleItems.length,
        }));
    }

    // ============================
    // EXPORT SALES TO EXCEL
    // ============================
    async exportSalesToExcel(filters: DateFilterOptions) {
        const sales = await this.getSalesReport(filters);

        const excelData = sales.map((sale) => ({
            'Invoice No': sale.InvoiceNumber,
            Date: sale.CreatedAt.toLocaleString(),
            Customer: sale.CustomerName,
            'Phone': sale.CustomerPhone,
            'Total Amount (LKR)': Number(sale.TotalAmount),
            'Paid Amount (LKR)': Number(sale.PaidAmount),
            'Balance (LKR)': Number(sale.BalanceAmount),
            'Payment Mode': sale.PaymentMode.toUpperCase(),
            'Credit Sale': sale.IsCreditSale ? 'Yes' : 'No',
            'Items': sale.TotalItems,
        }));

        const ws = XLSX.utils.json_to_sheet(excelData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Sales Report');

        const colWidths = [
            { wch: 20 },
            { wch: 20 },
            { wch: 25 },
            { wch: 15 },
            { wch: 18 },
            { wch: 18 },
            { wch: 18 },
            { wch: 15 },
            { wch: 12 },
            { wch: 10 },
        ];
        ws['!cols'] = colWidths;

        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        return {
            buffer,
            filename: `Sales_Report_${new Date().toISOString().split('T')[0]}.xlsx`,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        };
    }

    // ============================
    // CUSTOMER REPORT
    // ============================
    async getCustomerReport() {
        const customers = await this.prisma.customers.findMany({
            where: { IsTestCustomer: false },
            include: {
                Sales: true,
            },
            orderBy: {
                CreatedAt: 'desc',
            },
        });

        return customers.map((customer) => ({
            Id: customer.Id,
            Name: customer.Name,
            Phone: customer.Phone,
            Email: customer.Email,
            Address: customer.Address,
            Route: customer.Route || 'Jaffna',
            CustomerType: customer.CustomerType,
            CreditBalance: customer.CreditBalance,
            CreditLimit: customer.CreditLimit,
            TotalSpent: customer.TotalSpent,
            LoyaltyPoints: customer.LoyaltyPoints,
            LoyaltyTier: customer.LoyaltyTier,
            TotalInvoices: customer.Sales.length,
            TotalCredit: customer.Sales
                .filter((s) => s.IsCreditSale)
                .reduce((sum, s) => sum + Number(s.TotalAmount), 0),
            TotalPaid: customer.Sales
                .reduce((sum, s) => sum + Number(s.PaidAmount), 0),
        }));
    }

    // ============================
    // PURCHASE REPORT
    // ============================
    async getPurchaseReport(filters: DateFilterOptions) {
        const where: Prisma.PurchasesWhereInput = {};

        const purchaseDateFilter: Prisma.DateTimeFilter = {};
        if (filters.startDate) purchaseDateFilter.gte = filters.startDate;
        if (filters.endDate) {
            const end = new Date(filters.endDate);
            end.setUTCDate(end.getUTCDate() + 1);
            purchaseDateFilter.lt = end;
        }
        if (Object.keys(purchaseDateFilter).length > 0) {
            where.PurchaseDate = purchaseDateFilter;
        }

        // ✅ Exclude cancelled purchases
        where.Status = { not: 3 };

        // ✅ Exclude test suppliers (from earlier)
        const testSupplierFilter: Prisma.PurchasesWhereInput = {
            Suppliers: { IsTestSupplier: false },
        };
        if (where.AND) {
            (where.AND as any[]).push(testSupplierFilter);
        } else {
            where.AND = [testSupplierFilter];
        }

        const purchases = await this.prisma.purchases.findMany({
            where,
            include: {
                Suppliers: true,
                PurchaseItems: { include: { Products: true } },
            },
            orderBy: { PurchaseDate: 'desc' },
        });

        return purchases.map((purchase) => ({
            Id: purchase.Id,
            InvoiceNumber: purchase.InvoiceNumber,
            PurchaseDate: purchase.PurchaseDate,
            PurchaseNumber: purchase.PurchaseNumber,
            GrandTotal: purchase.GrandTotal,
            PaidAmount: purchase.PaidAmount,
            BalanceAmount: purchase.BalanceAmount,
            SupplierName: purchase.Suppliers?.Name || 'Unknown',
            SupplierPhone: purchase.Suppliers?.Phone || '',
            Items: purchase.PurchaseItems.map((item) => ({
                Name: item.Products.Name,
                Quantity: item.Quantity,
                CostPrice: item.CostPrice,
                Total: Number(item.CostPrice) * item.Quantity,
            })),
            TotalItems: purchase.PurchaseItems.length,
        }));
    }
    // ============================
    // PROFIT & LOSS REPORT
    // ============================
    async getProfitLossReport(filters: DateFilterOptions) {
        const where: Prisma.SalesWhereInput = {};

        // ✅ Build CreatedAt filter properly
        const createdAtFilter: Prisma.DateTimeFilter = {};

        if (filters.startDate) {
            createdAtFilter.gte = filters.startDate;
        }

        if (filters.endDate) {
            createdAtFilter.lte = filters.endDate;
        }

        if (Object.keys(createdAtFilter).length > 0) {
            where.CreatedAt = createdAtFilter;
        }

        // A cancelled invoice (4) is not revenue. A fully returned invoice (2)
        // has zero value and no items, so it adds nothing.
        where.Status = { notIn: [2, 4] };

        // Test data never enters the profit and loss report.
        where.AND = [this.notTestSales()];

        const sales = await this.prisma.sales.findMany({
            where,
            include: {
                SaleItems: {
                    include: {
                        Products: true,
                    },
                },
            },
        });

        let totalRevenue = 0;
        let totalCost = 0;
        let totalProfit = 0;

        sales.forEach((sale) => {
            // Item totals do not include the invoice-level discount. Spread the
            // invoice discount over the item totals, so revenue equals the
            // money the invoice really earns.
            const itemTotalSum = sale.SaleItems.reduce(
                (sum, item) => sum + Number(item.Total),
                0
            );
            const netInvoiceTotal = Number(sale.TotalAmount);
            const revenueFactor =
                itemTotalSum > 0 ? netInvoiceTotal / itemTotalSum : 0;

            sale.SaleItems.forEach((item) => {
                const revenue = Number(item.Total) * revenueFactor;
                // Use the cost saved on the sale line. Old rows have no saved
                // cost, so they fall back to the current product cost.
                const unitCost =
                    item.CostPrice != null
                        ? Number(item.CostPrice)
                        : Number(item.Products.CostPrice);
                const cost = unitCost * item.Quantity;

                totalRevenue += revenue;
                totalCost += cost;
                totalProfit += revenue - cost;
            });
        });

        const totalSales = sales.length;
        const totalCreditSales = sales.filter((s) => s.IsCreditSale).length;
        const totalCashSales = totalSales - totalCreditSales;

        return {
            summary: {
                totalSales,
                totalRevenue,
                totalCost,
                totalProfit,
                profitMargin: totalRevenue > 0 ? (totalProfit / totalRevenue) * 100 : 0,
                totalCreditSales,
                totalCashSales,
            },
            sales: sales.map((sale) => ({
                InvoiceNumber: sale.InvoiceNumber,
                TotalAmount: sale.TotalAmount,
                CreatedAt: sale.CreatedAt,
                IsCreditSale: sale.IsCreditSale,
                Items: sale.SaleItems.length,
            })),
        };
    }


    // ============================
    // CUSTOMER AGING ANALYSIS
    // ============================
    async getCustomerAging() {
        // Get all customers that have at least one unpaid sale
        const customers = await this.prisma.customers.findMany({
            where: {
                IsTestCustomer: false,
                Sales: {
                    some: {
                        BalanceAmount: { gt: 0 },
                        Status: { not: 4 }, // exclude cancelled
                    },
                },
            },
            include: {
                Sales: {
                    where: {
                        BalanceAmount: { gt: 0 },
                        Status: { not: 4 },
                    },
                    select: {
                        Id: true,
                        InvoiceNumber: true,
                        CreatedAt: true,
                        BalanceAmount: true,
                        TotalAmount: true,
                    },
                    orderBy: { CreatedAt: 'asc' },
                },
            },
            orderBy: { Name: 'asc' },
        });

        const now = new Date();

        const result = customers.map((customer) => {
            const buckets = {
                days0to30: 0,
                days31to60: 0,
                days61to90: 0,
                days91to120: 0,
                days121to150: 0,
                days151plus: 0,
            };

            const invoices: Array<{
                InvoiceNumber: string;
                CreatedAt: Date;
                BalanceAmount: number;
                AgeDays: number;
                Bucket: string;
            }> = [];

            for (const sale of customer.Sales) {
                const balance = Number(sale.BalanceAmount || 0);
                const ageMs = now.getTime() - new Date(sale.CreatedAt).getTime();
                const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));

                let bucket: keyof typeof buckets;
                if (ageDays <= 30) bucket = 'days0to30';
                else if (ageDays <= 60) bucket = 'days31to60';
                else if (ageDays <= 90) bucket = 'days61to90';
                else if (ageDays <= 120) bucket = 'days91to120';
                else if (ageDays <= 150) bucket = 'days121to150';
                else bucket = 'days151plus';

                buckets[bucket] += balance;

                invoices.push({
                    InvoiceNumber: sale.InvoiceNumber,
                    CreatedAt: sale.CreatedAt,
                    BalanceAmount: balance,
                    AgeDays: ageDays,
                    Bucket: bucket,
                });
            }

            const totalOutstanding =
                buckets.days0to30 +
                buckets.days31to60 +
                buckets.days61to90 +
                buckets.days91to120 +
                buckets.days121to150 +
                buckets.days151plus;

            return {
                CustomerId: customer.Id,
                CustomerName: customer.Name,
                CustomerPhone: customer.Phone,
                CustomerEmail: customer.Email,
                CustomerAddress: customer.Address || '',
                CustomerRoute: customer.Route || 'Jaffna',
                CustomerType: customer.CustomerType,
                CreditLimit: Number(customer.CreditLimit || 0),
                CreditBalance: Number(customer.CreditBalance || 0),

                days0to30: buckets.days0to30,
                days31to60: buckets.days31to60,
                days61to90: buckets.days61to90,
                days91to120: buckets.days91to120,
                days121to150: buckets.days121to150,
                days151plus: buckets.days151plus,

                TotalOutstanding: totalOutstanding,
                InvoiceCount: invoices.length,

                Invoices: invoices,
            };
        });

        // Compute grand totals
        const totals = result.reduce(
            (acc, c) => {
                acc.days0to30 += c.days0to30;
                acc.days31to60 += c.days31to60;
                acc.days61to90 += c.days61to90;
                acc.days91to120 += c.days91to120;
                acc.days121to150 += c.days121to150;
                acc.days151plus += c.days151plus;
                acc.TotalOutstanding += c.TotalOutstanding;
                return acc;
            },
            {
                days0to30: 0,
                days31to60: 0,
                days61to90: 0,
                days91to120: 0,
                days121to150: 0,
                days151plus: 0,
                TotalOutstanding: 0,
            }
        );

        return {
            generatedAt: now,
            customers: result,
            totals,
        };
    }




    // ============================
    // OUTSTANDING INVOICES (flat list, one row per unpaid invoice)
    // ============================
    async getOutstandingInvoices() {
        const sales = await this.prisma.sales.findMany({
            where: {
                BalanceAmount: { gt: 0 },
                Status: { not: 4 },
                OR: [
                    { CustomerId: null },                        // walk-ins
                    { Customers: { IsTestCustomer: false } },    // real customers
                ],
            },
            include: {
                Customers: {
                    select: {
                        Id: true,
                        Name: true,
                        Phone: true,
                        Address: true,
                        Route: true,
                        CustomerType: true,
                    },
                },
            },
            orderBy: [
                { CreatedAt: 'asc' }, // oldest first
            ],
        });

        const now = new Date();

        const rows = sales.map((sale) => {
            const ageMs = now.getTime() - new Date(sale.CreatedAt).getTime();
            const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));

            let bucket: string;
            if (ageDays <= 30) bucket = '0-30';
            else if (ageDays <= 60) bucket = '31-60';
            else if (ageDays <= 90) bucket = '61-90';
            else if (ageDays <= 120) bucket = '91-120';
            else if (ageDays <= 150) bucket = '121-150';
            else bucket = '>=151';

            return {
                SaleId: sale.Id,
                InvoiceNumber: sale.InvoiceNumber,
                InvoiceDate: sale.CreatedAt,

                CustomerId: sale.CustomerId,
                CustomerName: sale.Customers?.Name || 'Walk-in Customer',
                CustomerPhone: sale.Customers?.Phone || '',
                CustomerAddress: sale.Customers?.Address || '',
                CustomerRoute: sale.Customers?.Route || '',
                CustomerType: sale.Customers?.CustomerType || 'RETAIL',

                PaymentMode: sale.paymentMode || 'cash',
                IsCreditSale: sale.IsCreditSale,

                TotalAmount: Number(sale.TotalAmount || 0),
                PaidAmount: Number(sale.PaidAmount || 0),
                BalanceAmount: Number(sale.BalanceAmount || 0),

                AgeDays: ageDays,
                Bucket: bucket,
            };
        });

        const totals = rows.reduce(
            (acc, r) => {
                acc.TotalAmount += r.TotalAmount;
                acc.PaidAmount += r.PaidAmount;
                acc.BalanceAmount += r.BalanceAmount;
                return acc;
            },
            { TotalAmount: 0, PaidAmount: 0, BalanceAmount: 0 }
        );

        return {
            generatedAt: now,
            count: rows.length,
            rows,
            totals,
        };
    }

    // ============================
    // CHEQUE REPORTS
    // (customer credit cheques / supplier cheques)
    // ============================
    private buildChequeDateRange(filters: ChequeReportFilters) {
        const range: Prisma.DateTimeFilter = {};

        if (filters.month) {
            const [year, month] = filters.month.split('-').map((value) => parseInt(value, 10));
            if (year && month) {
                range.gte = new Date(Date.UTC(year, month - 1, 1));
                range.lt = new Date(Date.UTC(year, month, 1));
                return range;
            }
        }

        if (filters.startDate) {
            range.gte = filters.startDate;
        }

        if (filters.endDate) {
            // endDate is a plain date -> include the whole day
            const end = new Date(filters.endDate);
            end.setUTCDate(end.getUTCDate() + 1);
            range.lt = end;
        }

        return range;
    }

    private normalizeChequeStatus(status: string | null | undefined, fallback = 'cleared') {
        const value = (status || fallback).toString().trim().toLowerCase();
        if (value.startsWith('pend')) return 'pending';
        if (value.startsWith('bounc') || value.startsWith('cancel')) return 'bounced';
        if (value.startsWith('clear') || value.startsWith('paid')) return 'cleared';
        return value || fallback;
    }

    /**
     * One cheque can be split across several payment rows, and some legacy
     * rows lost their party id. Remember any party name seen for the same
     * cheque number + date so those rows can still show the real party.
     */
    private buildChequePartyLookup(
        rows: Array<{
            ChequeNumber: string | null;
            ChequeDate: Date | null;
            PartyName: string | null;
            PartyPhone: string | null;
        }>,
    ) {
        const dayKey = (value: Date | null) =>
            value ? new Date(value).toISOString().slice(0, 10) : '';
        const lookup = new Map<string, { Name: string; Phone: string }>();

        for (const row of rows) {
            const number = (row.ChequeNumber || '').trim().toUpperCase();
            const name = (row.PartyName || '').trim();
            if (!number || !name) continue;

            const key = `${number}|${dayKey(row.ChequeDate)}`;
            if (!lookup.has(key)) {
                lookup.set(key, { Name: name, Phone: row.PartyPhone || '' });
            }
        }

        return (chequeNumber: string | null, chequeDate: Date | null) => {
            const number = (chequeNumber || '').trim().toUpperCase();
            if (!number) return null;
            return lookup.get(`${number}|${dayKey(chequeDate)}`) || null;
        };
    }

    private groupChequePayments(
        payments: Array<{
            Id: string;
            ChequeNumber: string | null;
            ChequeDate: Date | null;
            PaidAt: Date;
            Amount: any;
            Status: string;
            /** Sale/purchase the row was recorded against (re-entry detection) */
            SourceId?: string | null;
            PartyId: string | null;
            PartyName: string;
            PartyPhone: string;
        }>,
        statusFilter?: string,
        /** Cheque keys hidden from the report (removed with a reason) */
        excludedKeys?: Set<string>,
    ) {
        // Fixed timezone so "date" and "month" match what the shop sees
        const dateFormatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Colombo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        });

        // worst status wins: pending > bounced > cleared
        const statusRank = (status: string) => {
            const index = ['pending', 'bounced', 'cleared'].indexOf(status);
            return index === -1 ? 99 : index;
        };

        interface Group {
            Id: string;
            ChequeNumber: string;
            ChequeDate: string;
            Month: string;
            PartyId: string | null;
            PartyName: string;
            PartyPhone: string;
            Amount: number;
            Status: string;
            PaymentCount: number;
        }

        interface Entry {
            RawNumber: string;
            NumberKey: string;
            PartyKey: string;
            ChequeDate: string;
            PartyId: string | null;
            PartyName: string;
            PartyPhone: string;
            Amount: number;
            Status: string;
            SourceId: string | null;
            PaidAt: number;
        }

        // Cheque numbers are typed by hand, so one cheque can be stored as
        // "00403", "000403" or "000403 ". Compare them with spaces, case and
        // leading zeros ignored, otherwise the same cheque shows up twice with
        // different statuses.
        const normalizeNumber = (value: string | null) =>
            (value || '')
                .replace(/\s+/g, '')
                .toUpperCase()
                .replace(/^0+(?=\d)/, '');

        const entries: Entry[] = [];

        for (const payment of payments) {
            const effectiveDate = payment.ChequeDate || payment.PaidAt;
            const dayKey = dateFormatter.format(new Date(effectiveDate));

            entries.push({
                RawNumber: payment.ChequeNumber || '-',
                NumberKey: normalizeNumber(payment.ChequeNumber),
                PartyKey: payment.PartyId || payment.PartyName,
                ChequeDate: dayKey,
                PartyId: payment.PartyId,
                PartyName: payment.PartyName,
                PartyPhone: payment.PartyPhone,
                Amount: Number(payment.Amount || 0),
                Status: payment.Status,
                SourceId: payment.SourceId || null,
                PaidAt: new Date(payment.PaidAt).getTime(),
            });
        }

        // A bounced row is only a duplicate of a live payment when the exact
        // same amount was re-entered against the same invoice/purchase (the
        // cheque was re-recorded after bouncing). Every other bounced row is a
        // separate bounced cheque and must stay in the report.
        const activeSignatures = new Map<string, Set<string>>();
        const signature = (entry: Entry) =>
            `${entry.SourceId || ''}|${entry.Amount.toFixed(2)}`;

        for (const entry of entries) {
            if (entry.Status === 'bounced') continue;
            const key = `${entry.NumberKey}|${entry.PartyKey}`;
            const set = activeSignatures.get(key) || new Set<string>();
            set.add(signature(entry));
            activeSignatures.set(key, set);
        }

        // One cheque can span several payment rows (several invoices), but a
        // bounced attempt and a live attempt are reported separately so the
        // bounced money is never hidden.
        const buckets = new Map<string, Entry[]>();

        for (const entry of entries) {
            if (entry.Status === 'bounced') {
                const reEntered = activeSignatures
                    .get(`${entry.NumberKey}|${entry.PartyKey}`)
                    ?.has(signature(entry));
                if (reEntered) continue;
            }

            const key = `${entry.NumberKey}|${entry.PartyKey}|${entry.ChequeDate}|${
                entry.Status === 'bounced' ? 'bounced' : 'live'
            }`;

            const bucket = buckets.get(key);
            if (bucket) bucket.push(entry);
            else buckets.set(key, [entry]);
        }

        const groups: Group[] = [];

        const addGroup = (id: string, rows: Entry[], dayKey: string) => {
            const latest = rows.reduce((a, b) =>
                a.ChequeDate > b.ChequeDate ||
                    (a.ChequeDate === b.ChequeDate && a.PaidAt >= b.PaidAt)
                    ? a
                    : b,
            );

            const group: Group = {
                Id: id,
                ChequeNumber: latest.RawNumber,
                ChequeDate: dayKey,
                Month: dayKey.slice(0, 7),
                PartyId: latest.PartyId,
                PartyName: latest.PartyName,
                PartyPhone: latest.PartyPhone,
                Amount: 0,
                Status: rows[0].Status,
                PaymentCount: 0,
            };

            for (const entry of rows) {
                group.Amount += entry.Amount;
                group.PaymentCount += 1;
                if (statusRank(entry.Status) < statusRank(group.Status)) {
                    group.Status = entry.Status;
                }
            }

            groups.push(group);
        };

        for (const [bucketKey, bucket] of buckets) {
            addGroup(bucketKey, bucket, bucket[0].ChequeDate);
        }

        const wantedStatus = (statusFilter || '').trim().toLowerCase();

        const allRows = groups
            .map((group) => ({ ...group, Amount: Number(group.Amount.toFixed(2)) }))
            .sort((a, b) => {
                if (a.ChequeDate !== b.ChequeDate) return a.ChequeDate < b.ChequeDate ? 1 : -1;
                return a.ChequeNumber.localeCompare(b.ChequeNumber);
            });

        // Cheques removed from the report are hidden here only — their payment
        // rows, sales and purchases are left untouched.
        const visibleRows =
            excludedKeys && excludedKeys.size > 0
                ? allRows.filter((row) => !excludedKeys.has(row.Id))
                : allRows;

        // Filter on the merged cheque status, never on the raw rows: filtering
        // rows first made a re-entered cheque show under both pending and bounced.
        const rows = wantedStatus
            ? visibleRows.filter((row) => row.Status === wantedStatus)
            : visibleRows;

        const totals = rows.reduce(
            (acc, row) => {
                acc.TotalAmount += row.Amount;
                if (row.Status === 'pending') acc.PendingAmount += row.Amount;
                if (row.Status === 'cleared') acc.ClearedAmount += row.Amount;
                if (row.Status === 'bounced') acc.BouncedAmount += row.Amount;
                acc.CountByStatus[row.Status] = (acc.CountByStatus[row.Status] || 0) + 1;
                return acc;
            },
            {
                TotalCheques: rows.length,
                TotalAmount: 0,
                PendingAmount: 0,
                ClearedAmount: 0,
                BouncedAmount: 0,
                CountByStatus: {} as Record<string, number>,
            },
        );

        return {
            generatedAt: new Date(),
            count: rows.length,
            rows,
            totals: {
                ...totals,
                TotalAmount: Number(totals.TotalAmount.toFixed(2)),
                PendingAmount: Number(totals.PendingAmount.toFixed(2)),
                ClearedAmount: Number(totals.ClearedAmount.toFixed(2)),
                BouncedAmount: Number(totals.BouncedAmount.toFixed(2)),
            },
        };
    }

    // ============================
    // CREDIT CUSTOMER CHEQUE REPORT
    // ============================
    async getCreditChequeReport(filters: ChequeReportFilters) {
        const dateRange = this.buildChequeDateRange(filters);

        const conditions: Prisma.CreditPaymentsWhereInput[] = [
            { PaymentMethod: { in: ['cheque', 'Cheque', 'CHEQUE'] } },
            // Only cheques that belong to a real customer. This drops test
            // customers (including legacy rows whose customer is only on the
            // sale) and walk-in advance rows that have neither a customer nor
            // a sale, so they cannot be reported under any party.
            {
                OR: [
                    { Customers: { IsTestCustomer: false } },
                    {
                        CustomerId: null,
                        Sales: { Customers: { IsTestCustomer: false } },
                    },
                ],
            },
        ];

        if (dateRange.gte || dateRange.lt) {
            conditions.push({
                OR: [{ ChequeDate: dateRange }, { ChequeDate: null, PaidAt: dateRange }],
            });
        }

        if (filters.search) {
            conditions.push({
                OR: [
                    { Reference: { contains: filters.search, mode: 'insensitive' } },
                    { Customers: { Name: { contains: filters.search, mode: 'insensitive' } } },
                    // legacy rows may only be linked through the sale
                    {
                        Sales: {
                            Customers: {
                                Name: { contains: filters.search, mode: 'insensitive' },
                            },
                        },
                    },
                ],
            });
        }

        const payments = await this.prisma.creditPayments.findMany({
            where: { AND: conditions },
            include: {
                Customers: { select: { Id: true, Name: true, Phone: true } },
                Sales: {
                    select: {
                        CustomerId: true,
                        Customers: { select: { Id: true, Name: true, Phone: true } },
                    },
                },
            },
        });

        // Some older cheque rows have no CustomerId but still belong to a sale
        // whose customer is known. Resolve that first, then fall back to a
        // sibling row of the same cheque (one cheque can span several rows).
        const nameByCheque = this.buildChequePartyLookup(
            payments.map((payment) => ({
                ChequeNumber: payment.Reference,
                ChequeDate: payment.ChequeDate,
                PartyName: payment.Customers?.Name || payment.Sales?.Customers?.Name || null,
                PartyPhone:
                    payment.Customers?.Phone || payment.Sales?.Customers?.Phone || null,
            })),
        );

        return this.groupChequePayments(
            payments.map((payment) => {
                const relatedCustomer =
                    payment.Customers || payment.Sales?.Customers || null;
                const fallback = nameByCheque(
                    payment.Reference,
                    payment.ChequeDate,
                );

                return {
                    Id: payment.Id,
                    ChequeNumber: payment.Reference,
                    ChequeDate: payment.ChequeDate,
                    PaidAt: payment.PaidAt,
                    Amount: payment.Amount,
                    Status: this.normalizeChequeStatus(payment.Status),
                    SourceId: payment.SaleId || null,
                    PartyId: payment.CustomerId || payment.Sales?.CustomerId || null,
                    PartyName:
                        relatedCustomer?.Name ||
                        fallback?.Name ||
                        'Unknown Customer',
                    PartyPhone: relatedCustomer?.Phone || fallback?.Phone || '',
                };
            }),
            filters.status,
            await this.getChequeReportExclusions('credit'),
        );
    }

    // ============================
    // SUPPLIER CHEQUE REPORT
    // ============================
    async getSupplierChequeReport(filters: ChequeReportFilters) {
        const dateRange = this.buildChequeDateRange(filters);

        const conditions: Prisma.SupplierPaymentsWhereInput[] = [
            { PaymentMethod: { in: ['Cheque', 'cheque', 'CHEQUE'] } },
            // keep advance cheques (no supplier) but drop test suppliers,
            // including legacy rows whose supplier is only on the purchase
            {
                OR: [
                    { Suppliers: { IsTestSupplier: false } },
                    { SupplierId: null, PurchaseId: null },
                    {
                        SupplierId: null,
                        Purchases: { Suppliers: { IsTestSupplier: false } },
                    },
                ],
            },
        ];

        if (dateRange.gte || dateRange.lt) {
            conditions.push({
                OR: [{ ChequeDate: dateRange }, { ChequeDate: null, PaidAt: dateRange }],
            });
        }

        if (filters.search) {
            conditions.push({
                OR: [
                    { ChequeNumber: { contains: filters.search, mode: 'insensitive' } },
                    { Suppliers: { Name: { contains: filters.search, mode: 'insensitive' } } },
                    // legacy rows may only be linked through the purchase
                    {
                        Purchases: {
                            Suppliers: {
                                Name: { contains: filters.search, mode: 'insensitive' },
                            },
                        },
                    },
                ],
            });
        }

        const payments = await this.prisma.supplierPayments.findMany({
            where: { AND: conditions },
            include: {
                Suppliers: { select: { Id: true, Name: true, Phone: true } },
                Purchases: {
                    select: {
                        SupplierId: true,
                        Suppliers: { select: { Id: true, Name: true, Phone: true } },
                    },
                },
            },
        });

        const nameByCheque = this.buildChequePartyLookup(
            payments.map((payment) => ({
                ChequeNumber: payment.ChequeNumber,
                ChequeDate: payment.ChequeDate,
                PartyName:
                    payment.Suppliers?.Name || payment.Purchases?.Suppliers?.Name || null,
                PartyPhone:
                    payment.Suppliers?.Phone || payment.Purchases?.Suppliers?.Phone || null,
            })),
        );

        return this.groupChequePayments(
            payments.map((payment) => {
                const relatedSupplier =
                    payment.Suppliers || payment.Purchases?.Suppliers || null;
                const fallback = nameByCheque(
                    payment.ChequeNumber,
                    payment.ChequeDate,
                );

                return {
                    Id: payment.Id,
                    ChequeNumber: payment.ChequeNumber,
                    ChequeDate: payment.ChequeDate,
                    PaidAt: payment.PaidAt,
                    Amount: payment.Amount,
                    Status: this.normalizeChequeStatus(payment.Status),
                    SourceId: payment.PurchaseId || null,
                    PartyId: payment.SupplierId || payment.Purchases?.SupplierId || null,
                    PartyName:
                        relatedSupplier?.Name ||
                        fallback?.Name ||
                        'Unknown Supplier',
                    PartyPhone: relatedSupplier?.Phone || fallback?.Phone || '',
                };
            }),
            filters.status,
            await this.getChequeReportExclusions('supplier'),
        );
    }

    // ============================
    // REMOVE A CHEQUE FROM A REPORT
    // ============================
    private async getChequeReportExclusions(reportType: ChequeReportType) {
        const rows = await this.prisma.chequeReportExclusions.findMany({
            where: { ReportType: reportType },
            select: { ChequeKey: true },
        });

        return new Set(rows.map((row) => row.ChequeKey));
    }

    /**
     * Hides one cleared/bounced cheque from the cheque report, recording who
     * removed it and why. Nothing is deleted: the underlying payment, sale and
     * purchase records stay exactly as they are, so balances and totals of
     * other transactions are unaffected.
     */
    async excludeChequeReportRow(
        reportType: ChequeReportType,
        input: ChequeExclusionInput,
        user?: { Name?: string; Email?: string; Id?: string },
    ) {
        const key = (input?.key || '').trim();
        const reason = (input?.reason || '').trim();

        if (!key) {
            throw new BadRequestException('Cheque reference is required.');
        }
        if (reason.length < 3) {
            throw new BadRequestException('Please give a reason for removing this cheque.');
        }

        // Re-read the report so only cheques that are really there, and are
        // cleared or bounced, can be removed.
        const report =
            reportType === 'credit'
                ? await this.getCreditChequeReport({})
                : await this.getSupplierChequeReport({});

        const row = report.rows.find((item) => item.Id === key);

        if (!row) {
            throw new BadRequestException(
                'That cheque is no longer in the report. Refresh the report and try again.',
            );
        }
        if (row.Status !== 'cleared' && row.Status !== 'bounced') {
            throw new BadRequestException(
                'Only cleared or bounced cheques can be removed from the report.',
            );
        }

        const data = {
            ChequeNumber: row.ChequeNumber,
            PartyName: row.PartyName,
            ChequeDate: new Date(`${row.ChequeDate}T00:00:00.000Z`),
            Amount: new Prisma.Decimal(row.Amount),
            Status: row.Status,
            Reason: reason,
            ExcludedBy: user?.Name || user?.Email || null,
        };

        await this.prisma.chequeReportExclusions.upsert({
            where: {
                ReportType_ChequeKey: { ReportType: reportType, ChequeKey: key },
            },
            create: {
                Id: randomUUID(),
                ReportType: reportType,
                ChequeKey: key,
                ...data,
            },
            update: { ...data, ExcludedAt: new Date() },
        });

        return {
            success: true,
            message: 'Cheque removed from the report. Sales and payments are unchanged.',
            removed: {
                ChequeNumber: row.ChequeNumber,
                PartyName: row.PartyName,
                ChequeDate: row.ChequeDate,
                Amount: row.Amount,
                Status: row.Status,
                Reason: reason,
            },
        };
    }

    // ============================
    // PDF EXPORTS
    // Every report PDF uses one layout: full page width, fixed columns,
    // money with 2 decimals, header and footer on every page.
    // ============================
    private pdfMoney(value: unknown) {
        const amount = Number(value || 0);
        // Round first so a tiny negative value cannot print as "-0.00"
        const rounded = Math.round(amount * 100) / 100;
        return (rounded === 0 ? 0 : rounded).toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        });
    }

    private pdfDate(value: unknown) {
        if (!value) return '-';
        const date = new Date(value as string | Date);
        if (Number.isNaN(date.getTime())) return '-';
        return date.toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
        });
    }

    private pdfFile(buffer: Buffer, name: string): PDFResult {
        const stamp = new Date().toISOString().split('T')[0];
        return {
            buffer,
            filename: `${name}_${stamp}.pdf`,
            contentType: 'application/pdf',
        };
    }

    private pdfPeriod(startDate?: Date, endDate?: Date, extra?: string) {
        const parts: string[] = [];
        if (startDate && endDate) {
            parts.push(`Period: ${this.pdfDate(startDate)} to ${this.pdfDate(endDate)}`);
        } else if (startDate) {
            parts.push(`From: ${this.pdfDate(startDate)}`);
        } else if (endDate) {
            parts.push(`Until: ${this.pdfDate(endDate)}`);
        } else {
            parts.push('Period: all dates');
        }
        if (extra) parts.push(extra);
        return parts.join('  |  ');
    }

    // ============================
    // SALES REPORT PDF
    // ============================
    async exportSalesToPDF(filters: DateFilterOptions): Promise<PDFResult> {
        const sales = await this.getSalesReport(filters);

        const rows = sales.map((sale) => [
            sale.InvoiceNumber || '-',
            this.pdfDate(sale.CreatedAt),
            sale.CustomerName || 'Walk-in Customer',
            sale.CustomerPhone || '-',
            this.pdfMoney(sale.TotalAmount),
            this.pdfMoney(sale.PaidAmount),
            this.pdfMoney(sale.BalanceAmount),
            (sale.PaymentMode || '-').toUpperCase(),
        ]);

        const total = sales.reduce((sum, sale) => sum + Number(sale.TotalAmount || 0), 0);
        const paid = sales.reduce((sum, sale) => sum + Number(sale.PaidAmount || 0), 0);
        const balance = sales.reduce((sum, sale) => sum + Number(sale.BalanceAmount || 0), 0);

        const buffer = await renderTablePDF({
            title: 'Sales Report',
            subtitle: this.pdfPeriod(
                filters.startDate,
                filters.endDate,
                filters.paymentMode ? `Payment: ${filters.paymentMode.toUpperCase()}` : undefined,
            ),
            summary: [
                `Sales: ${sales.length}`,
                `Total: LKR ${this.pdfMoney(total)}`,
                `Paid: LKR ${this.pdfMoney(paid)}`,
                `Balance: LKR ${this.pdfMoney(balance)}`,
            ],
            columns: [
                { label: 'Invoice', weight: 1.1 },
                { label: 'Date', weight: 1 },
                { label: 'Customer', weight: 2.1 },
                { label: 'Phone', weight: 1.1 },
                { label: 'Total (LKR)', weight: 1.3, align: 'right' },
                { label: 'Paid (LKR)', weight: 1.3, align: 'right' },
                { label: 'Balance (LKR)', weight: 1.3, align: 'right' },
                { label: 'Payment', weight: 0.9, align: 'center' },
            ],
            rows,
            footerRows: [
                [
                    'TOTAL',
                    '',
                    '',
                    '',
                    this.pdfMoney(total),
                    this.pdfMoney(paid),
                    this.pdfMoney(balance),
                    '',
                ],
            ],
            emptyText: 'No sales found',
        });

        return this.pdfFile(buffer, 'Sales_Report');
    }

    // ============================
    // PURCHASE REPORT PDF
    // ============================
    async exportPurchaseToPDF(filters: DateFilterOptions): Promise<PDFResult> {
        const purchases = await this.getPurchaseReport(filters);

        const rows = purchases.map((purchase) => [
            purchase.PurchaseNumber || '-',
            purchase.InvoiceNumber || '-',
            this.pdfDate(purchase.PurchaseDate),
            purchase.SupplierName || 'Unknown',
            purchase.SupplierPhone || '-',
            this.pdfMoney(purchase.GrandTotal),
            this.pdfMoney(purchase.PaidAmount),
            this.pdfMoney(purchase.BalanceAmount),
        ]);

        const total = purchases.reduce((sum, row) => sum + Number(row.GrandTotal || 0), 0);
        const paid = purchases.reduce((sum, row) => sum + Number(row.PaidAmount || 0), 0);
        const balance = purchases.reduce((sum, row) => sum + Number(row.BalanceAmount || 0), 0);

        const buffer = await renderTablePDF({
            title: 'Purchase Report',
            subtitle: this.pdfPeriod(filters.startDate, filters.endDate),
            summary: [
                `Purchases: ${purchases.length}`,
                `Total: LKR ${this.pdfMoney(total)}`,
                `Paid: LKR ${this.pdfMoney(paid)}`,
                `Balance: LKR ${this.pdfMoney(balance)}`,
            ],
            columns: [
                { label: 'Purchase No', weight: 1.1 },
                { label: 'Invoice No', weight: 1.1 },
                { label: 'Date', weight: 1 },
                { label: 'Supplier', weight: 2.1 },
                { label: 'Phone', weight: 1.1 },
                { label: 'Total (LKR)', weight: 1.3, align: 'right' },
                { label: 'Paid (LKR)', weight: 1.3, align: 'right' },
                { label: 'Balance (LKR)', weight: 1.3, align: 'right' },
            ],
            rows,
            footerRows: [
                [
                    'TOTAL',
                    '',
                    '',
                    '',
                    '',
                    this.pdfMoney(total),
                    this.pdfMoney(paid),
                    this.pdfMoney(balance),
                ],
            ],
            emptyText: 'No purchases found',
        });

        return this.pdfFile(buffer, 'Purchase_Report');
    }

    // ============================
    // CUSTOMER AGING SUMMARY PDF
    // ============================
    async exportCustomerAgingToPDF(options: { search?: string; customerType?: string; route?: string } = {}): Promise<PDFResult> {
        const report = await this.getCustomerAging();
        const search = (options.search || '').trim().toLowerCase();
        const type = (options.customerType || 'ALL').toUpperCase();
        const route = (options.route || 'ALL').trim().toUpperCase();

        const customers = report.customers.filter((customer) => {
            if (type && type !== 'ALL' && customer.CustomerType !== type) return false;
            if (route && route !== 'ALL' && (customer.CustomerRoute || '').toUpperCase() !== route) return false;
            if (!search) return true;
            return (
                (customer.CustomerName || '').toLowerCase().includes(search) ||
                (customer.CustomerPhone || '').includes(search) ||
                (customer.CustomerEmail || '').toLowerCase().includes(search) ||
                (customer.CustomerAddress || '').toLowerCase().includes(search) ||
                (customer.CustomerRoute || '').toLowerCase().includes(search)
            );
        });

        const totals = {
            days0to30: 0,
            days31to60: 0,
            days61to90: 0,
            days91to120: 0,
            days121to150: 0,
            days151plus: 0,
            TotalOutstanding: 0,
        };

        const rows = customers.map((customer) => {
            totals.days0to30 += Number(customer.days0to30 || 0);
            totals.days31to60 += Number(customer.days31to60 || 0);
            totals.days61to90 += Number(customer.days61to90 || 0);
            totals.days91to120 += Number(customer.days91to120 || 0);
            totals.days121to150 += Number(customer.days121to150 || 0);
            totals.days151plus += Number(customer.days151plus || 0);
            totals.TotalOutstanding += Number(customer.TotalOutstanding || 0);

            return [
                customer.CustomerName || '-',
                customer.CustomerPhone || '-',
                customer.CustomerType || '-',
                customer.CustomerRoute || '-',
                this.pdfMoney(customer.days0to30),
                this.pdfMoney(customer.days31to60),
                this.pdfMoney(customer.days61to90),
                this.pdfMoney(customer.days91to120),
                this.pdfMoney(customer.days121to150),
                this.pdfMoney(customer.days151plus),
                this.pdfMoney(customer.TotalOutstanding),
            ];
        });

        const buffer = await renderTablePDF({
            title: 'Customer Aging Summary',
            subtitle: `Customers with outstanding balances${type && type !== 'ALL' ? `  |  Type: ${type}` : ''}${route && route !== 'ALL' ? `  |  Route: ${options.route}` : ''}${search ? `  |  Search: ${options.search}` : ''}`,
            summary: [
                `Customers: ${customers.length}`,
                `Total Outstanding: LKR ${this.pdfMoney(totals.TotalOutstanding)}`,
                `Over 90 Days: LKR ${this.pdfMoney(totals.days91to120 + totals.days121to150 + totals.days151plus)}`,
                `Critical (151+): LKR ${this.pdfMoney(totals.days151plus)}`,
            ],
            columns: [
                { label: 'Customer', weight: 2 },
                { label: 'Phone', weight: 1.05 },
                { label: 'Type', weight: 0.95 },
                { label: 'Route', weight: 0.8 },
                { label: '0-30', weight: 1, align: 'right' },
                { label: '31-60', weight: 1, align: 'right' },
                { label: '61-90', weight: 1, align: 'right' },
                { label: '91-120', weight: 1, align: 'right' },
                { label: '121-150', weight: 1, align: 'right' },
                { label: '151+', weight: 1, align: 'right' },
                { label: 'Total (LKR)', weight: 1.25, align: 'right' },
            ],
            rows,
            footerRows: [
                [
                    'GRAND TOTAL',
                    '',
                    '',
                    '',
                    this.pdfMoney(totals.days0to30),
                    this.pdfMoney(totals.days31to60),
                    this.pdfMoney(totals.days61to90),
                    this.pdfMoney(totals.days91to120),
                    this.pdfMoney(totals.days121to150),
                    this.pdfMoney(totals.days151plus),
                    this.pdfMoney(totals.TotalOutstanding),
                ],
            ],
            emptyText: 'No customers with outstanding balances',
        });

        return this.pdfFile(buffer, 'Customer_Aging_Summary');
    }

    // ============================
    // OUTSTANDING INVOICES PDF
    // ============================
    async exportOutstandingInvoicesToPDF(options: { search?: string; bucket?: string; route?: string } = {}): Promise<PDFResult> {
        const report = await this.getOutstandingInvoices();
        const search = (options.search || '').trim().toLowerCase();
        const bucket = (options.bucket || 'ALL').trim();
        const route = (options.route || 'ALL').trim().toUpperCase();

        const invoices = report.rows.filter((row) => {
            if (bucket && bucket !== 'ALL' && row.Bucket !== bucket) return false;
            if (route && route !== 'ALL' && (row.CustomerRoute || '').toUpperCase() !== route) return false;
            if (!search) return true;
            return (
                (row.InvoiceNumber || '').toLowerCase().includes(search) ||
                (row.CustomerName || '').toLowerCase().includes(search) ||
                (row.CustomerPhone || '').includes(search) ||
                (row.CustomerAddress || '').toLowerCase().includes(search) ||
                (row.CustomerRoute || '').toLowerCase().includes(search)
            );
        });

        const totals = invoices.reduce(
            (acc, row) => {
                acc.TotalAmount += Number(row.TotalAmount || 0);
                acc.PaidAmount += Number(row.PaidAmount || 0);
                acc.BalanceAmount += Number(row.BalanceAmount || 0);
                return acc;
            },
            { TotalAmount: 0, PaidAmount: 0, BalanceAmount: 0 },
        );

        const rows = invoices.map((row) => [
            row.CustomerName || 'Walk-in Customer',
            row.CustomerRoute || '-',
            row.CustomerPhone || '-',
            row.InvoiceNumber || '-',
            this.pdfDate(row.InvoiceDate),
            (row.PaymentMode || '-').toUpperCase(),
            this.pdfMoney(row.TotalAmount),
            this.pdfMoney(row.PaidAmount),
            this.pdfMoney(row.BalanceAmount),
            String(row.AgeDays ?? 0),
        ]);

        const buffer = await renderTablePDF({
            title: 'Outstanding Invoices',
            subtitle: `Unpaid invoices${bucket && bucket !== 'ALL' ? `  |  Aging: ${bucket} days` : ''}${route && route !== 'ALL' ? `  |  Route: ${options.route}` : ''}${search ? `  |  Search: ${options.search}` : ''}`,
            summary: [
                `Invoices: ${invoices.length}`,
                `Total: LKR ${this.pdfMoney(totals.TotalAmount)}`,
                `Paid: LKR ${this.pdfMoney(totals.PaidAmount)}`,
                `Pending: LKR ${this.pdfMoney(totals.BalanceAmount)}`,
            ],
            columns: [
                { label: 'Customer', weight: 2 },
                { label: 'Route', weight: 0.8 },
                { label: 'Phone', weight: 1.1 },
                { label: 'Invoice', weight: 1.2 },
                { label: 'Date', weight: 1 },
                { label: 'Mode', weight: 0.85, align: 'center' },
                { label: 'Amount (LKR)', weight: 1.2, align: 'right' },
                { label: 'Paid (LKR)', weight: 1.2, align: 'right' },
                { label: 'Pending (LKR)', weight: 1.25, align: 'right' },
                { label: 'Days', weight: 0.6, align: 'center' },
            ],
            rows,
            footerRows: [
                [
                    'GRAND TOTAL',
                    '',
                    '',
                    '',
                    '',
                    '',
                    this.pdfMoney(totals.TotalAmount),
                    this.pdfMoney(totals.PaidAmount),
                    this.pdfMoney(totals.BalanceAmount),
                    '',
                ],
            ],
            emptyText: 'No outstanding invoices found',
        });

        return this.pdfFile(buffer, 'Outstanding_Invoices');
    }

    // ============================
    // PROFIT AND LOSS PDF
    // ============================
    async exportProfitLossToPDF(filters: DateFilterOptions): Promise<PDFResult> {
        const report = await this.getProfitLossReport(filters);
        const summary = report.summary;

        const rows = report.sales.map((sale) => [
            sale.InvoiceNumber || '-',
            this.pdfDate(sale.CreatedAt),
            this.pdfMoney(sale.TotalAmount),
            sale.IsCreditSale ? 'Credit' : 'Cash',
            String(sale.Items ?? 0),
        ]);

        const invoiceTotal = report.sales.reduce(
            (sum, sale) => sum + Number(sale.TotalAmount || 0),
            0,
        );

        const buffer = await renderTablePDF({
            title: 'Profit & Loss Report',
            subtitle: this.pdfPeriod(filters.startDate, filters.endDate),
            summary: [
                `Sales: ${summary.totalSales}`,
                `Revenue: LKR ${this.pdfMoney(summary.totalRevenue)}`,
                `Cost: LKR ${this.pdfMoney(summary.totalCost)}`,
                `Profit: LKR ${this.pdfMoney(summary.totalProfit)}`,
                `Margin: ${Number(summary.profitMargin || 0).toFixed(1)}%`,
            ],
            columns: [
                { label: 'Invoice', weight: 1.3 },
                { label: 'Date', weight: 1.1 },
                { label: 'Amount (LKR)', weight: 1.3, align: 'right' },
                { label: 'Type', weight: 0.8, align: 'center' },
                { label: 'Items', weight: 0.6, align: 'center' },
            ],
            rows,
            footerRows: [['TOTAL', '', this.pdfMoney(invoiceTotal), '', '']],
            emptyText: 'No sales found',
        });

        return this.pdfFile(buffer, 'Profit_And_Loss');
    }

    // ============================
    // CHEQUE REPORT PDF (credit or supplier)
    // ============================
    async exportChequeReportToPDF(
        reportType: ChequeReportType,
        filters: ChequeReportFilters,
    ): Promise<PDFResult> {
        const report =
            reportType === 'credit'
                ? await this.getCreditChequeReport(filters)
                : await this.getSupplierChequeReport(filters);

        const rows = report.rows.map((row) => [
            row.ChequeNumber || '-',
            this.pdfDate(`${row.ChequeDate}T00:00:00Z`),
            row.PartyName || '-',
            row.PartyPhone || '-',
            this.pdfMoney(row.Amount),
            (row.Status || '-').toUpperCase(),
        ]);

        const totals = report.totals;
        const filtersText: string[] = [];
        if (filters.startDate || filters.endDate) {
            filtersText.push(this.pdfPeriod(filters.startDate, filters.endDate));
        }
        if (filters.status) filtersText.push(`Status: ${filters.status.toUpperCase()}`);
        if (filters.search) filtersText.push(`Search: ${filters.search}`);

        const buffer = await renderTablePDF({
            title: reportType === 'credit' ? 'Credit Customer Cheques' : 'Supplier Cheques',
            subtitle:
                (reportType === 'credit'
                    ? 'Cheques received from credit customers'
                    : 'Cheques issued to suppliers') +
                (filtersText.length ? `  |  ${filtersText.join('  |  ')}` : ''),
            summary: [
                `Cheques: ${totals.TotalCheques}`,
                `Total: LKR ${this.pdfMoney(totals.TotalAmount)}`,
                `Pending: LKR ${this.pdfMoney(totals.PendingAmount)}`,
                `Cleared: LKR ${this.pdfMoney(totals.ClearedAmount)}`,
                `Bounced: LKR ${this.pdfMoney(totals.BouncedAmount)}`,
            ],
            columns: [
                { label: 'Cheque No', weight: 1.3 },
                { label: 'Date', weight: 1 },
                { label: 'Party', weight: 2.4 },
                { label: 'Phone', weight: 1.2 },
                { label: 'Amount (LKR)', weight: 1.3, align: 'right' },
                { label: 'Status', weight: 0.9, align: 'center' },
            ],
            rows,
            footerRows: [['TOTAL', '', '', '', this.pdfMoney(totals.TotalAmount), '']],
            emptyText: 'No cheques found for the selected filters',
        });

        return this.pdfFile(
            buffer,
            reportType === 'credit' ? 'Credit_Customer_Cheques' : 'Supplier_Cheques',
        );
    }

    // ============================
    // CASH FLOW (CASH IN) PDF
    // ============================
    async exportCashFlowToPDF(filters: {
        startDate?: Date;
        endDate?: Date;
        category?: string;
        search?: string;
    }): Promise<PDFResult> {
        const where: Prisma.ManualCashEntriesWhereInput = { Type: 'IN' };

        if (filters.category) {
            where.Category = filters.category;
        }

        const range: Prisma.DateTimeFilter = {};
        if (filters.startDate) range.gte = filters.startDate;
        if (filters.endDate) {
            const end = new Date(filters.endDate);
            end.setUTCDate(end.getUTCDate() + 1);
            range.lt = end;
        }
        if (Object.keys(range).length > 0) {
            where.Date = range;
        }

        const search = (filters.search || '').trim();
        if (search) {
            where.OR = [
                { Category: { contains: search, mode: 'insensitive' } },
                { Description: { contains: search, mode: 'insensitive' } },
            ];
        }

        const entries = await this.prisma.manualCashEntries.findMany({
            where,
            orderBy: { Date: 'desc' },
        });

        const rows = entries.map((entry) => {
            const date = new Date(entry.Date);
            return [
                date.toLocaleString('en-GB', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                }),
                date.toISOString().slice(0, 7),
                entry.Category || '-',
                entry.Description || '-',
                this.pdfMoney(entry.Amount),
            ];
        });

        const total = entries.reduce((sum, entry) => sum + Number(entry.Amount || 0), 0);
        const average = entries.length ? total / entries.length : 0;
        const largest = entries.reduce(
            (max, entry) => Math.max(max, Number(entry.Amount || 0)),
            0,
        );

        const filtersText: string[] = [
            this.pdfPeriod(filters.startDate, filters.endDate),
        ];
        if (filters.category) filtersText.push(`Category: ${filters.category}`);
        if (search) filtersText.push(`Search: ${search}`);

        const buffer = await renderTablePDF({
            title: 'Cash Flow Report',
            subtitle: `Cash in from manual cash entries  |  ${filtersText.join('  |  ')}`,
            summary: [
                `Entries: ${entries.length}`,
                `Total Cash In: LKR ${this.pdfMoney(total)}`,
                `Average: LKR ${this.pdfMoney(average)}`,
                `Largest: LKR ${this.pdfMoney(largest)}`,
            ],
            columns: [
                { label: 'Date', weight: 1.5 },
                { label: 'Month', weight: 0.8 },
                { label: 'Category', weight: 1.4 },
                { label: 'Description', weight: 3.2 },
                { label: 'Cash In (LKR)', weight: 1.3, align: 'right' },
            ],
            rows,
            footerRows: [['TOTAL', '', '', '', this.pdfMoney(total)]],
            emptyText: 'No cash in entries found for the selected filters',
        });

        return this.pdfFile(buffer, 'Cash_Flow_Report');
    }
}

