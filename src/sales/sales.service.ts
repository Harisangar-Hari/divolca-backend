//src/sales/sales.service.ts
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CashLedgerService } from '../cash-ledger/cash-ledger.service';
import { AddSaleItemDto, CreateCheckoutDto, EditSaleDto, UpdateSaleItemDto } from './dto/checkout.dto';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { CreateSaleReturnDto } from './dto/return-sale.dto';
import { RecordBulkCreditChequeDto, RecordCreditChequeDto } from './dto/record-credit-cheque.dto';
import { DeliveryCollectionDto } from './dto/delivery-collection.dto';
import { RecordChequeWithAmountDto } from './dto/record-cheque-with-amount.dto';

export enum PaymentMode {
    CASH = 'cash',
    CARD = 'card',
    CREDIT = 'credit',
}

export enum SaleStatus {
    PENDING = 0,
    PARTIALLY_RETURNED = 1,
    FULLY_RETURNED = 2,
    COMPLETED = 3,
    CANCELLED = 4,
}

@Injectable()
export class SalesService {
    constructor(
        private prisma: PrismaService,
        private cashLedger: CashLedgerService
    ) { }

    // Build a unique invoice number. Two sales at the same millisecond must
    // not get the same number. The unique index on Sales.InvoiceNumber is the
    // final guard.
    private async generateInvoiceNumber(
        tx: Prisma.TransactionClient
    ): Promise<string> {
        for (let attempt = 0; attempt < 5; attempt++) {
            const suffix =
                attempt === 0
                    ? ''
                    : '-' + Math.floor(1000 + Math.random() * 9000);
            const candidate = 'INV-' + Date.now() + suffix;
            const exists = await tx.sales.findFirst({
                where: { InvoiceNumber: candidate },
                select: { Id: true },
            });
            if (!exists) return candidate;
        }
        throw new BadRequestException(
            'Could not create a unique invoice number. Try again.'
        );
    }

    // ============================
    // CHECKOUT / CREATE SALE
    // ============================
    async checkout(dto: CreateCheckoutDto) {
        if (!dto.items || dto.items.length === 0) {
            throw new BadRequestException('Cart is empty');
        }

        return await this.prisma.$transaction(
            async (tx) => {
                let subtotal = 0;
                let totalItemDiscount = 0;
                let totalAfterItemDiscounts = 0;
                let customer: any = null;
                let customerName = dto.customerName || null;
                let customerPhone = dto.customerPhone || null;

                // ============================
                // 1. CUSTOMER HANDLING
                // ============================
                if (dto.paymentMode === PaymentMode.CREDIT) {
                    // Credit sales REQUIRE a customer
                    if (dto.customerId) {
                        customer = await tx.customers.findUnique({
                            where: { Id: dto.customerId },
                        });
                        if (!customer) {
                            throw new BadRequestException('Customer not found');
                        }
                        customerName = customer.Name;
                        customerPhone = customer.Phone;
                    } else {
                        throw new BadRequestException('Customer is required for credit sales');
                    }
                } else {
                    // Cash/Card: Customer is optional (for receipt only)
                    if (dto.customerId) {
                        customer = await tx.customers.findUnique({
                            where: { Id: dto.customerId },
                        });
                        if (customer) {
                            customerName = customer.Name;
                            customerPhone = customer.Phone;
                        }
                    } else if (dto.customerPhone) {
                        // Try to find existing customer by phone
                        customer = await tx.customers.findFirst({
                            where: { Phone: dto.customerPhone },
                        });
                        if (customer) {
                            customerName = customer.Name;
                            customerPhone = customer.Phone;
                        } else if (dto.customerName) {
                            // Create new customer only if name is provided (for receipt purpose)
                            customer = await tx.customers.create({
                                data: {
                                    Id: randomUUID(),
                                    Name: dto.customerName,
                                    Phone: dto.customerPhone || 'N/A',
                                    CreatedAt: new Date(),
                                    LoyaltyPoints: 0,
                                    TotalSpent: 0,
                                    LoyaltyTier: 'Bronze',
                                },
                            });
                            customerName = customer.Name;
                            customerPhone = customer.Phone;
                        }
                    }
                }

                // ============================
                // 2. CREATE SALE (Initial)
                // ============================
                const sale = await tx.sales.create({
                    data: {
                        Id: randomUUID(),
                        InvoiceNumber: await this.generateInvoiceNumber(tx),
                        CreatedAt: new Date(),
                        Status: SaleStatus.PENDING,
                        TotalAmount: 0,
                        SubTotal: 0,
                        InvoiceDiscount: 0,
                        PaidAmount: 0,
                        BalanceAmount: 0,
                        CustomerId: customer?.Id ?? null,
                        IsCreditSale: dto.paymentMode === PaymentMode.CREDIT,
                        paymentMode: dto.paymentMode,
                    },
                });

                // ============================
                // 3. PROCESS ITEMS
                // ============================
                for (const item of dto.items) {
                    const product = await tx.products.findUnique({
                        where: { Id: item.productId },
                    });

                    if (!product) {
                        throw new BadRequestException(`Product not found: ${item.productId}`);
                    }

                    const price = Number(product.Price);
                    const qty = item.quantity;
                    const lineSubtotal = price * qty;
                    const perUnitDiscount = item.discount ?? 0;
                    const itemDiscountTotal = perUnitDiscount * qty;
                    let lineTotal = Math.max(0, lineSubtotal - itemDiscountTotal);

                    subtotal += lineSubtotal;
                    totalItemDiscount += itemDiscountTotal;
                    totalAfterItemDiscounts += lineTotal;

                    // Reduce stock in one conditional statement. Two tills
                    // that sell the same product at the same time cannot both
                    // pass a stock check and drive the stock negative.
                    const stockUpdate = await tx.products.updateMany({
                        where: {
                            Id: product.Id,
                            StockQty: { gte: item.quantity },
                        },
                        data: { StockQty: { decrement: item.quantity } },
                    });
                    if (stockUpdate.count === 0) {
                        throw new BadRequestException(
                            `Not enough stock for ${product.Name}. Available: ${product.StockQty}`
                        );
                    }

                    // Create Sale Item
                    await tx.saleItems.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: sale.Id,
                            ProductId: product.Id,
                            Quantity: qty,
                            UnitPrice: price,
                            CostPrice: Number(product.CostPrice ?? 0),
                            Discount: itemDiscountTotal,
                            Total: lineTotal,
                        },
                    });
                }

                // ============================
                // 4. APPLY INVOICE DISCOUNT
                // ============================
                const invoiceDiscount = Math.max(0, dto.invoiceDiscount ?? 0);
                let finalTotal = Math.max(0, totalAfterItemDiscounts - invoiceDiscount);

                // ============================
                // 5. PAYMENT CALCULATION
                // ============================
                const receivedAmount = Math.max(0, dto.paidAmount ?? 0);
                let paid = 0;
                let balance = finalTotal;

                if (dto.paymentMode === PaymentMode.CREDIT) {
                    // Credit sale: paidAmount is initial payment, balance remains
                    paid = Math.min(receivedAmount, finalTotal);
                    balance = finalTotal - paid;

                    // A blocked customer and the credit limit stop here.
                    const creditLimit = Number(customer.CreditLimit ?? 0);
                    const currentBalance = Number(customer.CreditBalance ?? 0);
                    if (customer.IsBlocked) {
                        throw new BadRequestException('Customer is blocked');
                    }
                    if (
                        creditLimit > 0 &&
                        currentBalance + balance > creditLimit + 0.01
                    ) {
                        throw new BadRequestException(
                            `Credit limit exceeded. Limit: ${creditLimit}, ` +
                            `outstanding: ${currentBalance}, ` +
                            `this sale adds: ${balance}`
                        );
                    }
                } else if (
                    dto.paymentMode === PaymentMode.CARD &&
                    receivedAmount <= 0
                ) {
                    // The card terminal charges the full total and no cash is
                    // counted. Do not turn this into a credit sale.
                    paid = finalTotal;
                    balance = 0;
                } else {
                    // Cash/Card: full payment expected
                    paid = Math.min(receivedAmount, finalTotal);
                    balance = finalTotal - paid;

                    // Never turn an underpaid cash/card sale into credit by
                    // accident. A debt here must be recorded as a credit sale.
                    if (receivedAmount + 0.01 < finalTotal) {
                        throw new BadRequestException(
                            `Paid amount ${receivedAmount} is less than total ${finalTotal}. ` +
                            'Use a credit sale for a partial payment.'
                        );
                    }

                    // For cash, if receivedAmount > finalTotal, it's overpayment (change)
                    if (receivedAmount > finalTotal) {
                        // Still mark as fully paid
                        paid = finalTotal;
                        balance = 0;
                    }
                }

                // ============================
                // 6. UPDATE SALE
                // ============================
                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: {
                        SubTotal: subtotal,
                        InvoiceDiscount: invoiceDiscount,
                        TotalAmount: finalTotal,
                        PaidAmount: paid,
                        BalanceAmount: balance,
                        IsCreditSale: balance > 0 || dto.paymentMode === PaymentMode.CREDIT,
                    },
                });

                // ============================
                // 7. RECORD PAYMENTS
                // ============================
                if (paid > 0) {
                    // Create payment record
                    await tx.salePayments.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: sale.Id,
                            PaymentMode: dto.paymentMode,
                            Amount: paid,
                            PaidAt: new Date(),
                            Status: 'completed',
                            Reference: dto.paymentReference || null,
                        },
                    });

                    // Handle different payment modes
                    if (dto.paymentMode === PaymentMode.CASH) {
                        await this.cashLedger.add(
                            'IN',
                            paid,
                            'SALE',
                            sale.InvoiceNumber,
                            `Cash received for ${sale.InvoiceNumber}`,
                            tx
                        );
                    } else if (dto.paymentMode === PaymentMode.CREDIT) {
                        // If there's an initial payment on credit sale
                        if (customer && paid > 0) {
                            await tx.creditPayments.create({
                                data: {
                                    Id: randomUUID(),
                                    SaleId: sale.Id,
                                    Amount: paid,
                                    PaidAt: new Date(),
                                    Note: 'Initial payment on credit sale',
                                },
                            });
                        }
                    }
                    // Card payments: just record, no cash ledger
                }

                // ============================
                // 8. CUSTOMER CREDIT LEDGER
                // ============================
                if (customer && balance > 0) {
                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: customer.Id,
                            SaleId: sale.Id,
                            Credit: balance,
                            Debit: 0,
                            Type: 'SALE',
                            CreatedAt: new Date(),
                        },
                    });
                }

                // ============================
                // 9. UPDATE CUSTOMER CREDIT BALANCE
                // ============================
                if (customer) {
                    // Calculate credit balance update
                    // ✅ Recalculate CreditBalance from ALL of this customer's unpaid sales
                    // (covers cash, card, AND credit — any sale with an outstanding balance)
                    const unpaid = await tx.sales.aggregate({
                        where: {
                            CustomerId: customer.Id,
                            BalanceAmount: { gt: 0 },
                            Status: { not: 4 }, // exclude cancelled
                        },
                        _sum: { BalanceAmount: true },
                    });

                    const newCreditBalance = Number(
                        unpaid._sum.BalanceAmount || 0
                    );
                    const creditLimit = Number(customer.CreditLimit ?? 0);

                    await tx.customers.update({
                        where: { Id: customer.Id },
                        data: {
                            CreditBalance: newCreditBalance,
                            AvailableCredit: creditLimit - newCreditBalance,
                            LastPurchaseDate: new Date(),
                        },
                    });

                    // TotalSpent and loyalty are reset from live invoices.
                    // Never add a running difference here.
                    await this.recalcCustomerTotals(tx, customer.Id);
                }

                // ============================
                // 10. GET UPDATED CUSTOMER FOR RESPONSE
                // ============================
                const updatedCustomer = customer ? await tx.customers.findUnique({
                    where: { Id: customer.Id },
                    select: {
                        Id: true,
                        Name: true,
                        Phone: true,
                        CreditBalance: true,
                        CreditLimit: true,
                        LoyaltyPoints: true,
                        LoyaltyTier: true,
                        TotalSpent: true,
                    },
                }) : null;



                // ✅ If a quotation was attached, mark it converted
                if (dto.quotationId) {
                    const quote = await tx.quotations.findUnique({
                        where: { Id: dto.quotationId },
                    });
                    if (quote && quote.Status === 'draft') {
                        await tx.quotations.update({
                            where: { Id: dto.quotationId },
                            data: {
                                Status: 'converted',
                                ConvertedSaleId: sale.Id,
                                ConvertedAt: new Date(),
                            },
                        });
                    }
                }

                // ============================
                // 11. RETURN RESPONSE
                // ============================
                return {
                    message: 'Sale completed successfully',
                    InvoiceNumber: sale.InvoiceNumber,
                    TotalAmount: finalTotal,
                    PaidAmount: paid,
                    ReceivedAmount: receivedAmount,
                    BalanceAmount: balance,
                    ChangeAmount: Math.max(0, receivedAmount - finalTotal),
                    CustomerId: customer?.Id ?? null,
                    CustomerName: customerName,
                    CustomerPhone: customerPhone,
                    PaymentMode: dto.paymentMode,
                    CreditBalance: updatedCustomer?.CreditBalance ? Number(updatedCustomer.CreditBalance) : 0,
                    Customer: updatedCustomer,
                };
            },
            {
                timeout: 30000,
                maxWait: 15000,
            }
        );
    }

    // ============================
    // GET ALL SALES
    // ============================
    async getAll() {
        const sales = await this.prisma.sales.findMany({
            orderBy: { CreatedAt: 'desc' },
            include: {
                Customers: true,
                SaleItems: {
                    include: { Products: true },
                },
                SalePayments: true,
            },
        });

        return sales.map((sale) => ({
            ...sale,
            itemsCount: sale.SaleItems.length,
        }));
    }

    // ============================
    // GET SALE BY ID
    // ============================
    async getById(id: string) {
        const sale = await this.prisma.sales.findUnique({
            where: { Id: id },
            include: {
                Customers: true,
                SaleItems: {
                    include: { Products: true },
                },
                CreditPayments: true,
                SalePayments: true,
            },
        });

        if (!sale) {
            throw new NotFoundException('Sale not found');
        }

        return {
            ...sale,
            PreviousOutstanding: await this.getPreviousOutstanding(
                sale.Id,
                sale.CustomerId,
                sale.CreatedAt
            ),
        };
    }

    // Sum of the customer's earlier invoices that are still unpaid. Used by the
    // printed invoice for "Previous Outstanding".
    // Rules:
    //  - only invoices created BEFORE this invoice (later invoices are not
    //    "previous" when an old invoice is reprinted)
    //  - skip cancelled (4) and fully returned (2) invoices
    //  - compute the unpaid part from the invoice total minus real payments and
    //    returns, so a stale BalanceAmount cannot add a paid invoice
    private async getPreviousOutstanding(
        saleId: string,
        customerId: string | null,
        saleCreatedAt: Date
    ): Promise<number> {
        if (!customerId) return 0;

        const others = await this.prisma.sales.findMany({
            where: {
                CustomerId: customerId,
                Id: { not: saleId },
                Status: { notIn: [2, 4] },
                CreatedAt: { lt: saleCreatedAt },
            },
            select: {
                TotalAmount: true,
                SalePayments: {
                    where: { Status: { not: 'cancelled' } },
                    select: { Amount: true, Reference: true },
                },
                CreditPayments: {
                    select: { Amount: true, Reference: true, Status: true },
                },
            },
        });

        let total = 0;

        for (const s of others) {
            // Every credit payment is written twice: once in CreditPayments and
            // once in SalePayments. Cheques are copied to SalePayments when they
            // clear, and cash credit payments carry Reference 'Credit payment'.
            // Count each payment once, from CreditPayments.
            const creditRows = s.CreditPayments.filter(
                (p) => p.Status !== 'bounced'
            );

            // Sale payments that still have no matching credit payment row
            // (the money paid at the counter when the invoice was made).
            const unmatched = creditRows.map(
                (p) =>
                    `${Math.round(Number(p.Amount || 0) * 100)}|${
                        p.Reference || ''
                    }`
            );

            let salePayments = 0;
            for (const p of s.SalePayments) {
                const amount = Math.round(Number(p.Amount || 0) * 100);
                const reference = p.Reference || '';
                if (reference === 'Credit payment') continue;
                const key = `${amount}|${reference}`;
                const match = unmatched.indexOf(key);
                if (match >= 0) {
                    unmatched.splice(match, 1);
                    continue;
                }
                salePayments += Number(p.Amount || 0);
            }

            const creditPayments = creditRows.reduce(
                (sum, p) => sum + Number(p.Amount || 0),
                0
            );

            // TotalAmount is already the amount after returns: the return code
            // removes the returned lines and recalculates it. Do not subtract
            // SaleReturns here, or the return is counted twice.
            const unpaid =
                Number(s.TotalAmount || 0) - salePayments - creditPayments;

            if (unpaid > 0) total += unpaid;
        }

        return Math.round(total * 100) / 100;
    }

    // ============================
    // GET INVOICE
    // ============================
    async getInvoice(invoiceNumber: string) {
        const sale = await this.prisma.sales.findFirst({
            where: { InvoiceNumber: invoiceNumber },
            include: {
                Customers: true,
                SaleItems: {
                    include: { Products: true },
                },
                CreditPayments: true,
                SalePayments: true,
            },
        });

        if (!sale) {
            throw new NotFoundException('Invoice not found');
        }

        return {
            ...sale,
            PreviousOutstanding: await this.getPreviousOutstanding(
                sale.Id,
                sale.CustomerId,
                sale.CreatedAt
            ),
        };
    }

    // ============================
    // PAY CREDIT
    // ============================
    async payCredit(saleId: string, amount: number) {
        return await this.prisma.$transaction(async (tx) => {
            const sale = await tx.sales.findUnique({
                where: { Id: saleId },
                include: { Customers: true },
            });

            if (!sale) throw new NotFoundException('Sale not found');
            if (amount <= 0) throw new BadRequestException('Invalid amount');

            const balance = Number(sale.BalanceAmount);
            if (amount > balance) {
                throw new BadRequestException(
                    `Exceeds balance. Balance: ${balance}`
                );
            }

            const newBalance = balance - amount;
            const newPaid = Number(sale.PaidAmount) + amount;

            await tx.creditPayments.create({
                data: {
                    Id: randomUUID(),
                    SaleId: sale.Id,
                    CustomerId: sale.CustomerId,          // ✅ FIX
                    Amount: amount,
                    PaidAt: new Date(),
                    PaymentMethod: 'cash',                // ✅
                    Status: 'cleared',                    // ✅
                    Note: 'Credit payment received',
                },
            });

            await tx.salePayments.create({
                data: {
                    Id: randomUUID(),
                    SaleId: sale.Id,
                    PaymentMode: PaymentMode.CASH,
                    Amount: amount,
                    PaidAt: new Date(),
                    Status: 'completed',
                    Reference: 'Credit payment',
                },
            });

            await tx.sales.update({
                where: { Id: sale.Id },
                data: {
                    PaidAmount: newPaid,
                    BalanceAmount: newBalance,
                    IsCreditSale: newBalance > 0,
                },
            });

            if (sale.CustomerId) {
                await tx.customerLedgerEntries.create({
                    data: {
                        Id: randomUUID(),
                        CustomerId: sale.CustomerId,
                        SaleId: sale.Id,
                        Debit: amount,
                        Credit: 0,
                        Type: 'PAYMENT',
                        CreatedAt: new Date(),
                    },
                });

                // Recalc CreditBalance and AvailableCredit together.
                await this.recalcCustomerCredit(tx, sale.CustomerId, {
                    LastPaymentDate: new Date(),
                });
            }

            await this.cashLedger.add(
                'IN',
                amount,
                'CREDIT_PAYMENT',
                sale.InvoiceNumber,
                `Credit payment received for ${sale.InvoiceNumber}`,
                tx
            );

            return {
                message: 'Credit payment successful',
                PaidAmount: newPaid,
                BalanceAmount: newBalance,
            };
        });
    }


    // ============================
    // RETURN ITEMS
    // ============================
    // src/sales/sales.service.ts - Fixed returnItems

    async returnItems(dto: CreateSaleReturnDto) {
        return await this.prisma.$transaction(
            async (tx) => {
                const sale = await tx.sales.findFirst({
                    where: { InvoiceNumber: dto.invoiceNumber },
                    include: {
                        SaleItems: {
                            include: {
                                Products: true,
                            },
                        },
                        SaleReturns: {
                            include: {
                                SaleReturnItems: true,
                            },
                        },
                        SalePayments: true,
                        Customers: true,
                    },
                });

                if (!sale) {
                    throw new NotFoundException('Invoice not found');
                }

                if (sale.Status === SaleStatus.FULLY_RETURNED) {
                    throw new BadRequestException('Invoice is already fully returned');
                }

                if (sale.Status === SaleStatus.CANCELLED) {
                    throw new BadRequestException(
                        'Cannot return a cancelled invoice'
                    );
                }

                // ============================================================
                // ✅ Correct invoice discount rate
                // Sale.TotalAmount = AfterItemDiscount − InvoiceDiscount
                // So AfterItemDiscount = TotalAmount + InvoiceDiscount
                // rate = InvoiceDiscount / AfterItemDiscount
                // ============================================================
                const originalInvoiceDiscount = Number(sale.InvoiceDiscount);
                const originalTotalAmount = Number(sale.TotalAmount);
                const originalAfterItemDiscount =
                    originalTotalAmount + originalInvoiceDiscount;
                const invoiceDiscountRate =
                    originalAfterItemDiscount > 0
                        ? originalInvoiceDiscount / originalAfterItemDiscount
                        : 0;

                let totalRefund = 0;

                // Create Sale Return
                const saleReturn = await tx.saleReturns.create({
                    data: {
                        Id: randomUUID(),
                        SaleId: sale.Id,
                        Reason: dto.reason,
                        ReturnedAt: new Date(),
                        ReturnAmount: 0,
                    },
                });

                // Process each return item
                for (const item of dto.items) {
                    const saleItem = sale.SaleItems.find(
                        (x) => x.ProductId === item.productId
                    );

                    if (!saleItem) {
                        throw new BadRequestException(
                            `Product ${item.productId} not found in invoice`
                        );
                    }

                    // SaleItems.Quantity already excludes past returns, because
                    // every return reduces it. Do not subtract SaleReturns here
                    // again: that would remove the quantity twice.
                    const originalQuantity = saleItem.Quantity;
                    const availableQty = originalQuantity;

                    if (item.quantity > availableQty) {
                        throw new BadRequestException(
                            `Return quantity (${item.quantity}) exceeds available quantity (${availableQty}) for product ${item.productId}`
                        );
                    }

                    const unitPrice = Number(saleItem.UnitPrice);
                    const totalLineDiscount = Number(saleItem.Discount);

                    // ✅ Per-unit item discount (so partial returns prorate correctly)
                    const perUnitItemDiscount =
                        originalQuantity > 0
                            ? totalLineDiscount / originalQuantity
                            : 0;

                    // ============================================================
                    // ✅ Refund = (unitPrice − perUnitItemDiscount) × qty
                    //            × (1 − invoiceDiscountRate)
                    // Handles BOTH item-level and invoice-level discounts.
                    // ============================================================
                    const grossForThisQty = unitPrice * item.quantity;
                    const itemDiscountForThisQty =
                        perUnitItemDiscount * item.quantity;
                    const afterItemDiscount =
                        grossForThisQty - itemDiscountForThisQty;
                    const refundAmount =
                        afterItemDiscount * (1 - invoiceDiscountRate);

                    totalRefund += refundAmount;

                    // Restore stock
                    await tx.products.update({
                        where: { Id: item.productId },
                        data: { StockQty: { increment: item.quantity } },
                    });

                    // Create return item
                    await tx.saleReturnItems.create({
                        data: {
                            Id: randomUUID(),
                            SaleReturnId: saleReturn.Id,
                            ProductId: item.productId,
                            Quantity: item.quantity,
                            UnitPrice: saleItem.UnitPrice,
                            Reason: dto.reason,
                        },
                    });

                    // ============================================================
                    // ✅ UPDATE THE SALE ITEM
                    // Reduce qty, Discount, AND Total so the discount %
                    // displayed on the frontend stays correct.
                    // ============================================================
                    const remainingQty =
                        originalQuantity - item.quantity;

                    if (remainingQty <= 0) {
                        await tx.saleItems.delete({
                            where: { Id: saleItem.Id },
                        });
                    } else {
                        const newDiscount = perUnitItemDiscount * remainingQty;
                        const newTotal = unitPrice * remainingQty - newDiscount;

                        await tx.saleItems.update({
                            where: { Id: saleItem.Id },
                            data: {
                                Quantity: remainingQty,
                                Discount: newDiscount, // ✅ prorated
                                Total: newTotal,       // ✅ after discount
                            },
                        });
                    }
                }

                // Update return total
                await tx.saleReturns.update({
                    where: { Id: saleReturn.Id },
                    data: { ReturnAmount: totalRefund },
                });

                // ============================================================
                // ✅ RECOMPUTE sale totals from the REMAINING items
                // ============================================================
                const remainingItems = await tx.saleItems.findMany({
                    where: { SaleId: sale.Id },
                });

                let newSubTotal = 0;          // raw price × qty
                let newAfterItemDiscount = 0; // after item discount

                for (const it of remainingItems) {
                    const raw = Number(it.UnitPrice) * it.Quantity;
                    const disc = Number(it.Discount);
                    newSubTotal += raw;
                    newAfterItemDiscount += raw - disc;
                }

                const newInvoiceDiscount =
                    newAfterItemDiscount * invoiceDiscountRate;
                const newTotalAmount =
                    newAfterItemDiscount - newInvoiceDiscount;

                const totalReturned =
                    Number(sale.ReturnedAmount ?? 0) + totalRefund;

                // Status: fully returned if nothing remains
                let status: SaleStatus;
                if (newTotalAmount <= 0.01) {
                    status = SaleStatus.FULLY_RETURNED;
                } else {
                    status = SaleStatus.PARTIALLY_RETURNED;
                }

                // ============================================================
                // ✅ Correct paid / balance / cash-refund logic
                // The customer's payment is not touched by a return.
                // The return reduces the invoice total. Only if the customer
                // overpaid after the return do we give cash back.
                // ============================================================
                const paid = Number(sale.PaidAmount);

                const cashRefund = Math.max(0, paid - newTotalAmount);
                const newPaid = Math.min(paid, newTotalAmount);
                const newBalance = Math.max(0, newTotalAmount - newPaid);

                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: {
                        HasReturns: true,
                        ReturnedAmount: totalReturned,
                        PaidAmount: newPaid,
                        BalanceAmount: newBalance,
                        Status: status,
                        SubTotal: newSubTotal,
                        InvoiceDiscount: newInvoiceDiscount,
                        TotalAmount: newTotalAmount,
                        ...(status === SaleStatus.FULLY_RETURNED && {
                            IsCreditSale: false,
                        }),
                    },
                });

                // ============================================================
                // Customer ledger + credit balance
                // ============================================================
                if (sale.CustomerId) {
                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: sale.CustomerId,
                            SaleId: sale.Id,
                            SaleReturnId: saleReturn.Id,
                            Debit: totalRefund,
                            Credit: 0,
                            Type: 'RETURN',
                            CreatedAt: new Date(),
                        },
                    });

                    // Recalculate CreditBalance and AvailableCredit together.
                    await this.recalcCustomerCredit(tx, sale.CustomerId);

                    // The sale TotalAmount is already reduced above. Reset
                    // TotalSpent from the live invoices, not from the refund
                    // amount. The refund ignores the invoice discount, so a
                    // decrement would take away too much.
                    await this.recalcCustomerTotals(tx, sale.CustomerId);
                }

                // Cash refund
                if (cashRefund > 0) {
                    await this.cashLedger.add(
                        'OUT',
                        cashRefund,
                        'RETURN',
                        dto.invoiceNumber,
                        `Cash refund for ${dto.invoiceNumber}`,
                        tx
                    );
                }

                const updatedCustomer = sale.CustomerId
                    ? await tx.customers.findUnique({
                        where: { Id: sale.CustomerId },
                        select: {
                            Id: true,
                            Name: true,
                            Phone: true,
                            CreditBalance: true,
                            CreditLimit: true,
                            LoyaltyPoints: true,
                            LoyaltyTier: true,
                            TotalSpent: true,
                        },
                    })
                    : null;

                const updatedSale = await tx.sales.findUnique({
                    where: { Id: sale.Id },
                    include: {
                        SaleItems: {
                            include: {
                                Products: true,
                            },
                        },
                        Customers: true,
                        CreditPayments: true,
                        SalePayments: true,
                    },
                });

                return {
                    message: 'Return processed successfully',
                    refund: totalRefund,
                    cashRefund: cashRefund,
                    invoiceNumber: dto.invoiceNumber,
                    totalReturned: totalReturned,
                    newBalance: newBalance,
                    sale: updatedSale,
                    CustomerCreditBalance: updatedCustomer?.CreditBalance
                        ? Number(updatedCustomer.CreditBalance)
                        : 0,
                    Customer: updatedCustomer,
                };
            },
            {
                timeout: 30000,
                maxWait: 5000,
            }
        );
    }
    // ============================
    // SIMPLE RETURN (Full Invoice Return)
    // ============================
    async returnInvoice(invoiceNumber: string) {
        return await this.prisma.$transaction(async (tx) => {
            const sale = await tx.sales.findFirst({
                where: { InvoiceNumber: invoiceNumber },
                include: {
                    SaleItems: true,
                    Customers: true,
                },
            });

            if (!sale) {
                throw new NotFoundException('Invoice not found');
            }

            if (sale.Status === SaleStatus.FULLY_RETURNED) {
                throw new BadRequestException('Already fully returned');
            }

            if (sale.Status === SaleStatus.CANCELLED) {
                throw new BadRequestException('Cannot return a cancelled invoice');
            }

            const totalAmount = Number(sale.TotalAmount);

            // Restore stock
            for (const item of sale.SaleItems) {
                await tx.products.update({
                    where: { Id: item.ProductId },
                    data: {
                        StockQty: { increment: item.Quantity },
                    },
                });
            }

            // Create return record
            const saleReturn = await tx.saleReturns.create({
                data: {
                    Id: randomUUID(),
                    SaleId: sale.Id,
                    Reason: 'Full return',
                    ReturnedAt: new Date(),
                    ReturnAmount: totalAmount,
                },
            });

            // Create return items
            for (const item of sale.SaleItems) {
                await tx.saleReturnItems.create({
                    data: {
                        Id: randomUUID(),
                        SaleReturnId: saleReturn.Id,
                        ProductId: item.ProductId,
                        Quantity: item.Quantity,
                        UnitPrice: item.UnitPrice,
                        Reason: 'Full return',
                    },
                });
            }

            // Update sale — zeroed out
            await tx.sales.update({
                where: { Id: sale.Id },
                data: {
                    Status: SaleStatus.FULLY_RETURNED,
                    PaidAmount: 0,
                    BalanceAmount: 0,
                    IsCreditSale: false,
                    HasReturns: true,
                    ReturnedAmount:
                        Number(sale.ReturnedAmount ?? 0) + totalAmount,
                    SubTotal: 0,
                    InvoiceDiscount: 0,
                    TotalAmount: 0,
                },
            });

            if (sale.CustomerId) {
                await tx.customerLedgerEntries.create({
                    data: {
                        Id: randomUUID(),
                        CustomerId: sale.CustomerId,
                        SaleId: sale.Id,
                        SaleReturnId: saleReturn.Id,
                        Debit: totalAmount,
                        Credit: 0,
                        Type: 'RETURN',
                        CreatedAt: new Date(),
                    },
                });

                // Recalculate CreditBalance and AvailableCredit together.
                await this.recalcCustomerCredit(tx, sale.CustomerId);

                // The sale is now Status 2 with TotalAmount 0, so the
                // aggregate leaves it out. Reset instead of decrement.
                await this.recalcCustomerTotals(tx, sale.CustomerId);
            }

            // Cash refund — refund what the customer actually paid
            const refundAmount = Number(sale.PaidAmount);
            if (refundAmount > 0) {
                await this.cashLedger.add(
                    'OUT',
                    refundAmount,
                    'RETURN',
                    invoiceNumber,
                    `Full refund for ${invoiceNumber}`,
                    tx
                );
            }

            const updatedCustomer = sale.CustomerId
                ? await tx.customers.findUnique({
                    where: { Id: sale.CustomerId },
                    select: {
                        Id: true,
                        Name: true,
                        Phone: true,
                        CreditBalance: true,
                        CreditLimit: true,
                        LoyaltyPoints: true,
                        LoyaltyTier: true,
                        TotalSpent: true,
                    },
                })
                : null;

            return {
                message: 'Return processed',
                invoiceNumber,
                CustomerCreditBalance: updatedCustomer?.CreditBalance
                    ? Number(updatedCustomer.CreditBalance)
                    : 0,
                Customer: updatedCustomer,
            };
        });
    }
    // ============================
    // REPLACEMENT
    // ============================
    async replacement(dto: any) {
        return await this.prisma.$transaction(async (tx) => {
            let total = 0;
            const saleId = randomUUID();
            const items: any[] = [];

            // Validate all products first
            for (const item of dto.Items) {
                const product = await tx.products.findUnique({
                    where: { Id: item.ProductId },
                });

                if (!product) {
                    throw new BadRequestException(
                        `Product not found: ${item.ProductId}`
                    );
                }

                if (product.StockQty < item.Quantity) {
                    throw new BadRequestException(
                        `Not enough stock for ${product.Name}. Available: ${product.StockQty}`
                    );
                }

                const line = Number(product.Price) * item.Quantity;
                total += line;

                items.push({
                    Id: randomUUID(),
                    SaleId: saleId,
                    ProductId: item.ProductId,
                    Quantity: item.Quantity,
                    UnitPrice: product.Price,
                    Total: line,
                });
            }

            // Reduce stock
            for (const item of dto.Items) {
                await tx.products.update({
                    where: { Id: item.ProductId },
                    data: {
                        StockQty: { decrement: item.Quantity },
                    },
                });
            }

            // Create replacement sale
            const sale = await tx.sales.create({
                data: {
                    Id: saleId,
                    InvoiceNumber: 'REP-' + Date.now(),
                    CreatedAt: new Date(),
                    Status: SaleStatus.COMPLETED,
                    TotalAmount: total,
                    PaidAmount: total,
                    BalanceAmount: 0,
                    SubTotal: total,
                    InvoiceDiscount: 0,
                    IsCreditSale: false,
                    paymentMode: PaymentMode.CASH,
                    SaleItems: {
                        create: items,
                    },
                },
            });

            return {
                message: 'Replacement created successfully',
                InvoiceNumber: sale.InvoiceNumber,
                Id: sale.Id,
                TotalAmount: sale.TotalAmount,
            };
        });
    }



    async cancelSale(saleId: string, reason?: string) {
        return await this.prisma.$transaction(
            async (tx) => {
                // 1. Find the sale
                const sale = await tx.sales.findUnique({
                    where: { Id: saleId },
                    include: {
                        SaleItems: {
                            include: {
                                Products: true,
                            },
                        },
                        Customers: true,
                        SalePayments: true,
                        CreditPayments: true,
                    },
                });

                if (!sale) {
                    throw new NotFoundException('Sale not found');
                }

                // 2. Check if already cancelled
                if (sale.Status === 4) {
                    throw new BadRequestException('Sale is already cancelled');
                }

                // 3. Check if already returned
                if (sale.Status === 2) {
                    throw new BadRequestException('Cannot cancel a returned sale');
                }

                // 3b. Claim the sale atomically. Two clicks at the same time
                // must not both reverse the same sale. The row lock makes the
                // second request wait, then see Status 4 and fail.
                const claim = await tx.sales.updateMany({
                    where: { Id: sale.Id, Status: { notIn: [2, 4] } },
                    data: { Status: 4 },
                });
                if (claim.count === 0) {
                    throw new BadRequestException('Sale is already cancelled');
                }

                // 4. Restore stock quantities
                for (const item of sale.SaleItems) {
                    await tx.products.update({
                        where: { Id: item.ProductId },
                        data: {
                            StockQty: { increment: item.Quantity },
                        },
                    });
                }

                // 5. TotalSpent and loyalty: leave them alone here.
                // Step 11 resets them from live invoices after the sale is
                // marked cancelled (Status 4). A decrement would drift.

                // 6. Reverse customer ledger entries
                if (sale.CustomerId) {

                    // Reverse the original ledger entries for this sale only.
                    // Never reverse a CANCELLATION_REVERSAL row: that would
                    // swap the balance back and forth on every run.
                    const existingLedgerEntries =
                        await tx.customerLedgerEntries.findMany({
                            where: {
                                SaleId: sale.Id,
                                Type: { not: 'CANCELLATION_REVERSAL' },
                            },
                        });

                    for (const entry of existingLedgerEntries) {
                        await tx.customerLedgerEntries.create({
                            data: {
                                Id: randomUUID(),
                                CustomerId: sale.CustomerId,
                                SaleId: sale.Id,
                                Debit: entry.Credit || 0,
                                Credit: entry.Debit || 0,
                                Type: 'CANCELLATION_REVERSAL',
                                CreatedAt: new Date(),
                            },
                        });
                    }
                }

                // 7. Reverse cash ledger (if cash or card payment)
                const paidAmount = Number(sale.PaidAmount || 0);
                if (
                    paidAmount > 0 &&
                    (sale.paymentMode === 'cash' || sale.paymentMode === 'card')
                ) {
                    await this.cashLedger.add(
                        'OUT',
                        paidAmount,
                        'CANCELLATION',
                        sale.InvoiceNumber,
                        `Cancellation refund for ${sale.InvoiceNumber}${reason ? ` (${reason})` : ''
                        }`,
                        tx
                    );
                }

                // 8. Reverse credit payments (if any) — no CreditBalance change here
                // Skip bounced rows: a bounced cheque was already pulled out
                // of PaidAmount by the bounce code. Skip non-positive rows and
                // old cancellation rows, so a second run cannot reverse twice.
                if (sale.CreditPayments && sale.CreditPayments.length > 0) {
                    for (const payment of sale.CreditPayments) {
                        const amount = Number(payment.Amount || 0);
                        if (amount <= 0) continue;
                        if (payment.Status === 'bounced') continue;
                        if (payment.PaymentMethod === 'cancellation') continue;
                        if (
                            (payment.Reference || '').startsWith(
                                'Cancellation of'
                            )
                        )
                            continue;

                        await tx.creditPayments.create({
                            data: {
                                Id: randomUUID(),
                                SaleId: sale.Id,
                                CustomerId:
                                    payment.CustomerId || sale.CustomerId,
                                Amount: -amount,
                                PaidAt: new Date(),
                                // Mark the row as a reversal, not as cash.
                                // Reports read cash/cheque rows, so this row
                                // must not look like money received.
                                PaymentMethod: 'cancellation',
                                Status: 'cancelled',
                                Reference: `Cancellation of ${payment.Reference || payment.Id
                                    }`,
                                Note: `Cancellation reversal${reason ? `: ${reason}` : ''
                                    }`,
                            },
                        });
                    }
                }

                // 9. Reverse sale payments
                if (sale.SalePayments && sale.SalePayments.length > 0) {
                    for (const payment of sale.SalePayments) {
                        await tx.salePayments.create({
                            data: {
                                Id: randomUUID(),
                                SaleId: sale.Id,
                                PaymentMode: payment.PaymentMode,
                                Amount: -Number(payment.Amount || 0),
                                PaidAt: new Date(),
                                Status: 'cancelled',
                                Reference: `Cancellation of ${payment.Reference || payment.Id
                                    }`,
                            },
                        });
                    }
                }

                // 10. Update sale status to CANCELLED
                const updatedSale = await tx.sales.update({
                    where: { Id: sale.Id },
                    data: {
                        Status: 4,
                        BalanceAmount: 0,
                        PaidAmount: 0,
                        IsCreditSale: false,
                    },
                });

                // ============================================================
                // 11. ✅ FIX B: Recalculate CreditBalance from remaining
                // unpaid sales — never increment/decrement, always reset to truth.
                // Runs AFTER the sale is marked cancelled so it's excluded from the sum.
                // ============================================================
                if (sale.CustomerId) {
                    await this.recalcCustomerCredit(tx, sale.CustomerId);

                    // The cancelled sale is Status 4, so the aggregate
                    // leaves it out. Reset TotalSpent and loyalty.
                    await this.recalcCustomerTotals(tx, sale.CustomerId);
                }

                return {
                    message: `Sale ${sale.InvoiceNumber} cancelled successfully${reason ? ` (${reason})` : ''
                        }`,
                    sale: updatedSale,
                };
            },
            {
                timeout: 30000,
                maxWait: 15000,
            }
        );
    }

    // ============================
    // ✅ CANCEL SALE BY INVOICE NUMBER (NEW)
    // ============================
    async cancelSaleByInvoice(invoiceNumber: string, reason?: string) {
        const sale = await this.prisma.sales.findFirst({
            where: { InvoiceNumber: invoiceNumber },
        });

        if (!sale) {
            throw new NotFoundException(`Sale with invoice ${invoiceNumber} not found`);
        }

        return this.cancelSale(sale.Id, reason);
    }

    // src/sales/sales.service.ts - Add edit sale functionality

    async editSaleAfterCheckout(saleId: string, dto: EditSaleDto) {
        return await this.prisma.$transaction(async (tx) => {
            const sale = await tx.sales.findUnique({
                where: { Id: saleId },
                include: {
                    SaleItems: {
                        include: { Products: true },
                    },
                    Customers: true,
                    SalePayments: true,
                    CreditPayments: true,
                },
            });

            if (!sale) {
                throw new NotFoundException('Sale not found');
            }

            if (sale.Status === 2 || sale.Status === 4) {
                throw new BadRequestException('Cannot edit returned or cancelled invoice');
            }

            const changes: any[] = [];

            // ✅ PROCESS ITEM UPDATES (if any)
            if (dto.items && dto.items.length > 0) {
                const existingItems = sale.SaleItems;
                const dtoProductIds = dto.items
                    .map(item => item.productId)
                    .filter((id): id is string => !!id);

                // Find items to remove
                const itemsToRemove = existingItems.filter(
                    item => !dtoProductIds.includes(item.ProductId)
                );

                for (const item of itemsToRemove) {
                    await tx.products.update({
                        where: { Id: item.ProductId },
                        data: { StockQty: { increment: item.Quantity } },
                    });
                    await tx.saleItems.delete({ where: { Id: item.Id } });
                    changes.push({
                        action: 'REMOVE_ITEM',
                        productId: item.ProductId,
                        productName: item.Products?.Name || 'Unknown',
                        quantity: item.Quantity,
                    });
                }

                // Process new or updated items
                for (const dtoItem of dto.items) {
                    if (!dtoItem.productId) continue;

                    const existingItem = existingItems.find(
                        item => item.ProductId === dtoItem.productId
                    );

                    if (existingItem) {
                        // UPDATE EXISTING ITEM
                        const oldQty = existingItem.Quantity;
                        const newQty = dtoItem.quantity || existingItem.Quantity;
                        const qtyDiff = oldQty - newQty;

                        // Update stock
                        if (qtyDiff > 0) {
                            await tx.products.update({
                                where: { Id: existingItem.ProductId },
                                data: { StockQty: { increment: qtyDiff } },
                            });
                        } else if (qtyDiff < 0) {
                            const product = await tx.products.findUnique({
                                where: { Id: existingItem.ProductId },
                            });
                            if (product && product.StockQty < Math.abs(qtyDiff)) {
                                throw new BadRequestException('Not enough stock available');
                            }
                            await tx.products.update({
                                where: { Id: existingItem.ProductId },
                                data: { StockQty: { decrement: Math.abs(qtyDiff) } },
                            });
                        }

                        // ✅ Calculate new item total with PER-UNIT discount
                        const perUnitDiscount = Number(dtoItem.discount ?? 0);
                        const unitPrice = Number(existingItem.UnitPrice);
                        const totalDiscount = perUnitDiscount * newQty;
                        const newTotal = (unitPrice * newQty) - totalDiscount;

                        await tx.saleItems.update({
                            where: { Id: existingItem.Id },
                            data: {
                                Quantity: newQty,
                                Discount: totalDiscount, // ✅ Store total discount
                                Total: newTotal,
                            },
                        });

                        changes.push({
                            action: 'UPDATE_ITEM',
                            productId: existingItem.ProductId,
                            productName: existingItem.Products?.Name || 'Unknown',
                            oldQuantity: oldQty,
                            newQuantity: newQty,
                            perUnitDiscount: perUnitDiscount,
                        });
                    } else {
                        // ADD NEW ITEM
                        const product = await tx.products.findUnique({
                            where: { Id: dtoItem.productId },
                        });

                        if (!product) {
                            throw new BadRequestException('Product not found');
                        }

                        const qty = dtoItem.quantity || 1;
                        if (product.StockQty < qty) {
                            throw new BadRequestException('Not enough stock available');
                        }

                        await tx.products.update({
                            where: { Id: dtoItem.productId },
                            data: { StockQty: { decrement: qty } },
                        });

                        const perUnitDiscount = Number(dtoItem.discount ?? 0);
                        const unitPrice = Number(product.Price);
                        const totalDiscount = perUnitDiscount * qty;
                        const newTotal = (unitPrice * qty) - totalDiscount;

                        await tx.saleItems.create({
                            data: {
                                Id: randomUUID(),
                                SaleId: sale.Id,
                                ProductId: dtoItem.productId,
                                Quantity: qty,
                                UnitPrice: unitPrice,
                                CostPrice: Number(product.CostPrice ?? 0),
                                Discount: totalDiscount,
                                Total: newTotal,
                            },
                        });

                        changes.push({
                            action: 'ADD_ITEM',
                            productId: dtoItem.productId,
                            productName: product.Name,
                            quantity: qty,
                            perUnitDiscount: perUnitDiscount,
                        });
                    }
                }
            }

            // ✅ UPDATE INVOICE DISCOUNT (Separate from item discounts)
            let invoiceDiscount = Number(sale.InvoiceDiscount);
            if (dto.invoiceDiscount !== undefined) {
                invoiceDiscount = dto.invoiceDiscount;

                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: { InvoiceDiscount: invoiceDiscount },
                });

                changes.push({
                    action: 'UPDATE_INVOICE_DISCOUNT',
                    oldDiscount: sale.InvoiceDiscount,
                    newDiscount: invoiceDiscount,
                });
            }

            // ✅ UPDATE PAYMENT MODE
            if (dto.paymentMode) {
                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: { paymentMode: dto.paymentMode },
                });

                changes.push({
                    action: 'UPDATE_PAYMENT_MODE',
                    oldPaymentMode: sale.paymentMode,
                    newPaymentMode: dto.paymentMode,
                });
            }

            // ✅ RECALCULATE TOTALS
            const updatedItems = await tx.saleItems.findMany({
                where: { SaleId: sale.Id },
            });

            // Subtotal = sum of all item totals (after item discounts)
            const subtotal = updatedItems.reduce(
                (sum, item) => sum + Number(item.Total),
                0
            );

            // ✅ Total = subtotal - invoice discount
            const totalAmount = Math.max(0, subtotal - invoiceDiscount);
            const paidAmount = Number(sale.PaidAmount);
            const balance = Math.max(0, totalAmount - paidAmount);

            // ✅ UPDATE SALE
            const updatedSale = await tx.sales.update({
                where: { Id: sale.Id },
                data: {
                    SubTotal: subtotal,
                    CreatedAt: dto.createdAt ? new Date(dto.createdAt) : sale.CreatedAt,
                    TotalAmount: totalAmount,
                    BalanceAmount: balance,
                    IsCreditSale: balance > 0,
                },
                include: {
                    Customers: true,
                    SaleItems: {
                        include: {
                            Products: true,
                        },
                    },
                    SalePayments: true,
                    CreditPayments: true,
                },
            });

            // ✅ UPDATE CUSTOMER CREDIT BALANCE, LEDGER AND LIFETIME SPEND
            if (updatedSale.CustomerId) {
                await this.recalculateCustomerBalance(tx, updatedSale.CustomerId);
                await this.syncCustomerAfterSaleEdit(
                    tx,
                    sale,
                    totalAmount,
                    balance
                );
            }

            console.log('📝 Invoice Edit Summary:', {
                invoiceNumber: sale.InvoiceNumber,
                changes,
                totals: {
                    oldTotal: sale.TotalAmount,
                    newTotal: totalAmount,
                    oldBalance: sale.BalanceAmount,
                    newBalance: balance,
                    oldSubtotal: sale.SubTotal,
                    newSubtotal: subtotal,
                    invoiceDiscount: invoiceDiscount,
                },
            });

            return {
                message: 'Sale updated successfully',
                sale: updatedSale,
                changes,
                summary: {
                    oldTotal: sale.TotalAmount,
                    newTotal: totalAmount,
                    oldBalance: sale.BalanceAmount,
                    newBalance: balance,
                    oldSubtotal: sale.SubTotal,
                    newSubtotal: subtotal,
                    invoiceDiscount: invoiceDiscount,
                    itemsAdded: changes.filter(c => c.action === 'ADD_ITEM').length,
                    itemsRemoved: changes.filter(c => c.action === 'REMOVE_ITEM').length,
                    itemsUpdated: changes.filter(c => c.action === 'UPDATE_ITEM').length,
                },
            };
        }, {
            timeout: 30000,
            maxWait: 15000,
        });
    }





    async updateSaleItem(saleId: string, itemId: string, dto: UpdateSaleItemDto) {
        console.log('🔍 updateSaleItem called with:', { saleId, itemId, dto });

        return await this.prisma.$transaction(async (tx) => {
            // 1. Check if sale exists and is editable
            const sale = await tx.sales.findUnique({
                where: { Id: saleId },
                include: { SaleItems: true },
            });

            if (!sale) {
                throw new NotFoundException('Sale not found');
            }

            if (sale.Status === 2 || sale.Status === 4) {
                throw new BadRequestException('Cannot edit returned or cancelled invoice');
            }

            // 2. Find the sale item
            let saleItem = await tx.saleItems.findUnique({
                where: { Id: itemId },
                include: { Products: true },
            });

            if (!saleItem) {
                // Try finding by ProductId as fallback
                saleItem = await tx.saleItems.findFirst({
                    where: {
                        SaleId: saleId,
                        ProductId: itemId,
                    },
                    include: { Products: true },
                });

                if (!saleItem) {
                    throw new NotFoundException(`Sale item not found with Id: ${itemId}`);
                }
            }

            console.log('✅ Found sale item:', {
                Id: saleItem.Id,
                Quantity: saleItem.Quantity,
                UnitPrice: saleItem.UnitPrice,
                CurrentDiscount: saleItem.Discount,
            });

            // 3. Calculate stock adjustment
            const oldQuantity = Number(saleItem.Quantity);
            const newQuantity = Number(dto.quantity);
            const quantityDiff = oldQuantity - newQuantity;

            // 4. Update stock
            if (quantityDiff > 0) {
                await tx.products.update({
                    where: { Id: saleItem.ProductId },
                    data: { StockQty: { increment: quantityDiff } },
                });
            } else if (quantityDiff < 0) {
                const product = await tx.products.findUnique({
                    where: { Id: saleItem.ProductId },
                });
                if (product && product.StockQty < Math.abs(quantityDiff)) {
                    throw new BadRequestException(
                        `Not enough stock available for ${product.Name}. Available: ${product.StockQty}`
                    );
                }
                await tx.products.update({
                    where: { Id: saleItem.ProductId },
                    data: { StockQty: { decrement: Math.abs(quantityDiff) } },
                });
            }

            // 5. ✅ FIX: Calculate discount correctly
            // The discount from frontend is the PER-UNIT discount amount
            // So total discount = perUnitDiscount * quantity
            const unitPrice = Number(saleItem.UnitPrice);
            const perUnitDiscount = Number(dto.discount ?? 0);
            const totalDiscount = perUnitDiscount * newQuantity;

            // Calculate new total
            const newTotal = (unitPrice * newQuantity) - totalDiscount;

            console.log('📊 Discount calculation:', {
                unitPrice,
                perUnitDiscount,
                newQuantity,
                totalDiscount,
                newTotal,
            });

            // 6. Update sale item
            const updatedItem = await tx.saleItems.update({
                where: { Id: itemId },
                data: {
                    Quantity: newQuantity,
                    Discount: totalDiscount, // ✅ Store TOTAL discount, not per-unit
                    Total: newTotal,
                },
                include: {
                    Products: true,
                },
            });

            console.log('✅ Updated item:', {
                Id: updatedItem.Id,
                Quantity: updatedItem.Quantity,
                Discount: updatedItem.Discount,
                Total: updatedItem.Total,
            });

            // 7. Recalculate sale totals
            await this.recalculateSaleTotals(tx, saleId);

            // 8. Calculate discount percentage correctly for response
            const perUnitDiscountValue = Number(updatedItem.Discount) / Number(updatedItem.Quantity);
            const unitPriceValue = Number(updatedItem.UnitPrice);
            const discountPercent = unitPriceValue > 0
                ? Math.round((perUnitDiscountValue / unitPriceValue) * 100)
                : 0;

            return {
                message: 'Sale item updated successfully',
                item: {
                    Id: updatedItem.Id,
                    SaleId: updatedItem.SaleId,
                    ProductId: updatedItem.ProductId,
                    Quantity: updatedItem.Quantity,
                    UnitPrice: updatedItem.UnitPrice,
                    Total: updatedItem.Total,
                    Discount: updatedItem.Discount,
                    DiscountPercent: discountPercent,
                    PerUnitDiscount: perUnitDiscountValue,
                    ProductName: updatedItem.Products?.Name || 'Unknown Product',
                    Products: updatedItem.Products,
                },
            };
        }, {
            timeout: 30000,
            maxWait: 15000,
        });
    }

    // =========================
    // INTERNAL HELPER: Update Sale Item (for fallback)
    // =========================
    private async updateSaleItemInternal(
        tx: any,
        saleId: string,
        itemId: string,
        dto: UpdateSaleItemDto
    ) {
        // Find the sale item
        const saleItem = await tx.saleItems.findUnique({
            where: { Id: itemId },
            include: { Products: true },
        });

        if (!saleItem) {
            throw new NotFoundException(`Sale item not found with Id: ${itemId}`);
        }

        // Calculate stock adjustment
        const oldQuantity = Number(saleItem.Quantity);
        const newQuantity = Number(dto.quantity);
        const quantityDiff = oldQuantity - newQuantity;

        // Update stock
        if (quantityDiff > 0) {
            await tx.products.update({
                where: { Id: saleItem.ProductId },
                data: { StockQty: { increment: quantityDiff } },
            });
        } else if (quantityDiff < 0) {
            const product = await tx.products.findUnique({
                where: { Id: saleItem.ProductId },
            });
            if (product && product.StockQty < Math.abs(quantityDiff)) {
                throw new BadRequestException('Not enough stock available');
            }
            await tx.products.update({
                where: { Id: saleItem.ProductId },
                data: { StockQty: { decrement: Math.abs(quantityDiff) } },
            });
        }

        // Calculate new total
        const newDiscount = Number(dto.discount ?? saleItem.Discount);
        const unitPrice = Number(saleItem.UnitPrice);
        const newTotal = (unitPrice * newQuantity) - newDiscount;

        // Update sale item
        const updatedItem = await tx.saleItems.update({
            where: { Id: itemId },
            data: {
                Quantity: newQuantity,
                Discount: newDiscount,
                Total: newTotal,
            },
            include: {
                Products: true,
            },
        });

        // Recalculate sale totals
        await this.recalculateSaleTotals(tx, saleId);

        // Calculate discount percentage correctly
        const perUnitDiscount = Number(updatedItem.Discount);
        const unitPriceValue = Number(updatedItem.UnitPrice);
        const discountPercent = unitPriceValue > 0
            ? Math.round((perUnitDiscount / unitPriceValue) * 100)
            : 0;

        return {
            message: 'Sale item updated successfully',
            item: {
                Id: updatedItem.Id,
                SaleId: updatedItem.SaleId,
                ProductId: updatedItem.ProductId,
                Quantity: updatedItem.Quantity,
                UnitPrice: updatedItem.UnitPrice,
                Total: updatedItem.Total,
                Discount: updatedItem.Discount,
                DiscountPercent: discountPercent,
                ProductName: updatedItem.Products?.Name || 'Unknown Product',
                Products: updatedItem.Products,
            },
        };
    }

    // =========================
    // HELPER: Recalculate Sale Totals
    // =========================
    private async recalculateSaleTotals(tx: any, saleId: string) {
        // Get all sale items
        const items = await tx.saleItems.findMany({
            where: { SaleId: saleId },
        });

        // Calculate subtotal
        const subtotal = items.reduce((sum, item) => sum + Number(item.Total), 0);

        // Get sale
        const sale = await tx.sales.findUnique({
            where: { Id: saleId },
        });

        // Calculate total with discount
        const invoiceDiscount = Number(sale?.InvoiceDiscount || 0);
        const totalAmount = Math.max(0, subtotal - invoiceDiscount);

        // Calculate balance
        const paidAmount = Number(sale?.PaidAmount || 0);
        const balance = Math.max(0, totalAmount - paidAmount);

        // Update sale
        await tx.sales.update({
            where: { Id: saleId },
            data: {
                SubTotal: subtotal,
                TotalAmount: totalAmount,
                BalanceAmount: balance,
                IsCreditSale: balance > 0,
            },
        });

        // Keep the credit ledger, lifetime spend and credit balance in sync
        if (sale) {
            await this.syncCustomerAfterSaleEdit(
                tx,
                sale,
                totalAmount,
                balance
            );

            if (sale.CustomerId) {
                await this.recalculateCustomerBalance(tx, sale.CustomerId);
            }
        }
    }

    // CreditBalance and AvailableCredit must always move together.
    // AvailableCredit = CreditLimit - CreditBalance. Never write one alone.
    private async recalcCustomerCredit(
        tx: any,
        customerId: string | null,
        extra: Record<string, any> = {}
    ): Promise<number> {
        if (!customerId) return 0;

        const unpaid = await tx.sales.aggregate({
            where: {
                CustomerId: customerId,
                BalanceAmount: { gt: 0 },
                Status: { not: 4 },
            },
            _sum: { BalanceAmount: true },
        });
        const creditBalance = Number(unpaid._sum.BalanceAmount || 0);

        const customer = await tx.customers.findUnique({
            where: { Id: customerId },
            select: { CreditLimit: true },
        });
        const creditLimit = Number(customer?.CreditLimit ?? 0);

        await tx.customers.update({
            where: { Id: customerId },
            data: {
                CreditBalance: creditBalance,
                AvailableCredit: creditLimit - creditBalance,
                ...extra,
            },
        });

        return creditBalance;
    }

    // TotalSpent and loyalty points are reset, never adjusted by a difference.
    // A running counter drifts: a failed step, a double action, an old invoice
    // or an invoice discount leaves a permanent error. The sum is the truth.
    // Cancelled (4) and fully returned (2) sales do not count as spend.
    private async recalcCustomerTotals(tx: any, customerId: string | null) {
        if (!customerId) return;

        const live = await tx.sales.aggregate({
            where: {
                CustomerId: customerId,
                Status: { notIn: [2, 4] },
            },
            _sum: { TotalAmount: true },
        });

        const totalSpent =
            Math.round(Number(live._sum.TotalAmount || 0) * 100) / 100;
        const loyaltyPoints = Math.floor(totalSpent / 2000);

        await tx.customers.update({
            where: { Id: customerId },
            data: {
                TotalSpent: totalSpent,
                LoyaltyPoints: loyaltyPoints,
            },
        });
    }

    // After an invoice is edited, the SALE ledger row and Customers.TotalSpent
    // still hold the values from checkout. Bring them in line with the new
    // totals so the credit customer screens and the printed invoice agree.
    private async syncCustomerAfterSaleEdit(
        tx: any,
        sale: {
            Id: string;
            CustomerId: string | null;
            TotalAmount: any;
            Status: number;
        },
        newTotal: number,
        newBalance: number
    ) {
        if (!sale.CustomerId) return;
        if (sale.Status === 4) return; // cancelled invoices keep their reversal entry

        // The caller has already written the new TotalAmount to the sale row.
        // Reset TotalSpent from live invoices instead of adding a difference.
        await this.recalcCustomerTotals(tx, sale.CustomerId);

        // The SALE row carries the outstanding credit of this invoice. Payments,
        // returns and cheque memos post their own debit/credit rows against the
        // same sale, so the row has to absorb only the difference and keep the
        // ledger net equal to the invoice's new balance.
        const entries = await tx.customerLedgerEntries.findMany({
            where: { SaleId: sale.Id },
        });

        const currentNet = entries.reduce(
            (sum, entry) =>
                sum + Number(entry.Credit || 0) - Number(entry.Debit || 0),
            0
        );
        const delta = newBalance - currentNet;

        if (Math.abs(delta) < 0.005) return;

        const saleEntry = entries.find((entry) => entry.Type === 'SALE');

        if (saleEntry) {
            const newSaleCredit = Number(saleEntry.Credit || 0) + delta;

            if (newSaleCredit >= 0) {
                await tx.customerLedgerEntries.update({
                    where: { Id: saleEntry.Id },
                    data: { Credit: newSaleCredit },
                });
            } else {
                // Invoice reduced below what has already been settled
                await tx.customerLedgerEntries.update({
                    where: { Id: saleEntry.Id },
                    data: { Credit: 0 },
                });
                await tx.customerLedgerEntries.create({
                    data: {
                        Id: randomUUID(),
                        CustomerId: sale.CustomerId,
                        SaleId: sale.Id,
                        Credit: 0,
                        Debit: Math.abs(newSaleCredit),
                        Type: 'EDIT_ADJUSTMENT',
                        CreatedAt: new Date(),
                    },
                });
            }
        } else {
            await tx.customerLedgerEntries.create({
                data: {
                    Id: randomUUID(),
                    CustomerId: sale.CustomerId,
                    SaleId: sale.Id,
                    Credit: delta > 0 ? delta : 0,
                    Debit: delta > 0 ? 0 : Math.abs(delta),
                    Type: delta > 0 ? 'SALE' : 'EDIT_ADJUSTMENT',
                    CreatedAt: new Date(),
                },
            });
        }
    }

    // =========================
    // ADD ITEM TO SALE
    // =========================
    async addSaleItem(saleId: string, dto: AddSaleItemDto) {
        return await this.prisma.$transaction(async (tx) => {
            // 1. Check if sale exists and is editable
            const sale = await tx.sales.findUnique({
                where: { Id: saleId },
                include: { SaleItems: true },
            });

            if (!sale) {
                throw new NotFoundException('Sale not found');
            }

            if (sale.Status === 2 || sale.Status === 4) {
                throw new BadRequestException('Cannot add items to returned or cancelled invoice');
            }

            // ✅ FIX: Ensure productId exists
            if (!dto.productId) {
                throw new BadRequestException('Product ID is required');
            }

            // 2. Get product
            const product = await tx.products.findUnique({
                where: { Id: dto.productId },
            });

            if (!product) {
                throw new BadRequestException('Product not found');
            }

            // ✅ FIX: Ensure quantity is a number
            const quantity = Number(dto.quantity || 0);
            if (quantity <= 0) {
                throw new BadRequestException('Quantity must be greater than 0');
            }

            if (product.StockQty < quantity) {
                throw new BadRequestException('Not enough stock available');
            }

            // 3. Reduce stock
            await tx.products.update({
                where: { Id: dto.productId },
                data: { StockQty: { decrement: quantity } },
            });

            // 4. Create sale item - ✅ FIX: All values are now guaranteed to be defined
            const discount = Number(dto.discount ?? 0);
            const unitPrice = Number(product.Price);
            const total = (unitPrice * quantity) - discount;

            const newItem = await tx.saleItems.create({
                data: {
                    Id: randomUUID(),
                    SaleId: saleId,
                    ProductId: dto.productId, // ✅ Now guaranteed to be a string
                    Quantity: quantity,
                    UnitPrice: unitPrice,
                    CostPrice: Number(product.CostPrice ?? 0),
                    Discount: discount,
                    Total: total,
                },
                include: {
                    Products: true,
                },
            });

            // 5. Recalculate sale totals
            await this.recalculateSaleTotals(tx, saleId);

            return {
                message: 'Item added to sale successfully',
                item: newItem,
            };
        }, {
            timeout: 30000,
            maxWait: 15000,
        });
    }

    // =========================
    // REMOVE ITEM FROM SALE
    // =========================
    async removeSaleItem(saleId: string, itemId: string) {
        return await this.prisma.$transaction(async (tx) => {
            // 1. Check if sale exists and is editable
            const sale = await tx.sales.findUnique({
                where: { Id: saleId },
                include: { SaleItems: true },
            });

            if (!sale) {
                throw new NotFoundException('Sale not found');
            }

            if (sale.Status === 2 || sale.Status === 4) {
                throw new BadRequestException('Cannot remove items from returned or cancelled invoice');
            }

            // 2. Find sale item
            const saleItem = await tx.saleItems.findUnique({
                where: { Id: itemId },
            });

            if (!saleItem) {
                throw new NotFoundException('Sale item not found');
            }

            // 3. Restore stock
            await tx.products.update({
                where: { Id: saleItem.ProductId },
                data: { StockQty: { increment: saleItem.Quantity } },
            });

            // 4. Delete sale item
            await tx.saleItems.delete({
                where: { Id: itemId },
            });

            // 5. Recalculate sale totals
            await this.recalculateSaleTotals(tx, saleId);

            return {
                message: 'Item removed from sale successfully',
            };
        }, {
            timeout: 30000,
            maxWait: 15000,
        });
    }

    private async recalculateCustomerBalance(tx: any, customerId: string): Promise<number> {
        const totalBalance = await this.recalcCustomerCredit(tx, customerId);

        console.log(`🔄 Recalculated balance for customer ${customerId}: ${totalBalance}`);

        return totalBalance;
    }

    async recordCreditCheque(dto: RecordCreditChequeDto) {
        return await this.prisma.$transaction(
            async (tx) => {
                const sale = await tx.sales.findUnique({
                    where: { Id: dto.saleId },
                    include: { Customers: true },
                });

                if (!sale) {
                    throw new NotFoundException('Sale not found');
                }

                if (dto.amount <= 0) {
                    throw new BadRequestException('Invalid amount');
                }

                const balance = Number(sale.BalanceAmount);
                if (dto.amount > balance) {
                    throw new BadRequestException(
                        `Exceeds balance. Balance: ${balance}`
                    );
                }

                if (!dto.chequeNumber || !dto.chequeDate) {
                    throw new BadRequestException(
                        'Cheque number and date are required'
                    );
                }

                const payment = await tx.creditPayments.create({
                    data: {
                        Id: randomUUID(),
                        SaleId: sale.Id,
                        CustomerId: sale.CustomerId,          // ✅ FIX
                        Amount: dto.amount,
                        PaidAt: new Date(),
                        Note: dto.note || 'Cheque payment received',
                        PaymentMethod: 'cheque',
                        Reference: dto.chequeNumber,
                        ChequeDate: new Date(dto.chequeDate),
                        Status: 'pending',
                        ClearedAt: null,
                    },
                });

                const newPaid = Number(sale.PaidAmount) + dto.amount;
                const newBalance = Math.max(0, balance - dto.amount);

                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: {
                        PaidAmount: newPaid,
                        BalanceAmount: newBalance,
                        IsCreditSale: newBalance > 0,
                    },
                });

                if (sale.CustomerId) {
                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: sale.CustomerId,
                            SaleId: sale.Id,
                            Debit: dto.amount,
                            Credit: 0,
                            Type: `CHEQUE_PENDING (Cheque #${payment.Reference || payment.Id})`,
                            CreatedAt: new Date(),
                        },
                    });

                    // The invoice balance just dropped, so the customer
                    // balance and the available credit must drop with it.
                    await this.recalcCustomerCredit(tx, sale.CustomerId);
                }

                return {
                    message: 'Cheque recorded — awaiting clearance',
                    PaymentId: payment.Id,
                    SaleId: sale.Id,
                    InvoiceNumber: sale.InvoiceNumber,
                    Amount: dto.amount,
                    ChequeNumber: dto.chequeNumber,
                    ChequeDate: dto.chequeDate,
                    Status: 'pending',
                    NewPaidAmount: newPaid,
                    NewBalanceAmount: newBalance,
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }

    // ============================================================
    // ✅ GET INCOMING CHEQUES (with optional status filter)
    // ============================================================
    async getIncomingCheques(status?: string) {
        const where: any = { PaymentMethod: 'cheque' };
        if (status) where.Status = status;

        const cheques = await this.prisma.creditPayments.findMany({
            where,
            include: {
                Sales: {
                    include: { Customers: true },
                },
                Customers: true,   // ✅ include customer directly
            },
            orderBy: { PaidAt: 'desc' },
        });

        return cheques.map((c) => {
            // Prefer the direct customer relation (works for both sale + advance rows)
            const customer = c.Customers || c.Sales?.Customers;

            return {
                Id: c.Id,
                SaleId: c.SaleId,
                InvoiceNumber: c.Sales?.InvoiceNumber || null,

                CustomerId: customer?.Id || null,          // ✅ from relation
                CustomerName: customer?.Name || 'Walk-in Customer',
                CustomerPhone: customer?.Phone || null,

                Amount: Number(c.Amount),
                PaymentMethod: c.PaymentMethod,
                Reference: c.Reference,
                ChequeDate: c.ChequeDate,
                Status: c.Status,
                ClearedAt: c.ClearedAt,
                PaidAt: c.PaidAt,
                Note: c.Note,
            };
        });
    }

    // ============================================================
    // ✅ CLEAR A PENDING CHEQUE (single row)
    // ============================================================
    async clearCreditCheque(id: string) {
        return await this.prisma.$transaction(
            async (tx) => {
                const payment = await tx.creditPayments.findUnique({
                    where: { Id: id },
                    include: { Sales: true },
                });

                if (!payment) {
                    throw new NotFoundException('Cheque payment not found');
                }

                if (payment.PaymentMethod !== 'cheque') {
                    throw new BadRequestException('This payment is not a cheque');
                }

                if (payment.Status === 'cleared') {
                    throw new BadRequestException('Cheque already cleared');
                }

                if (payment.Status === 'bounced') {
                    throw new BadRequestException(
                        'Cheque was bounced — cannot clear'
                    );
                }

                const amount = Number(payment.Amount);
                const isAdvance = payment.SaleId === null;

                // ✅ Fallback customer id
                const customerId =
                    payment.CustomerId ||
                    payment.Sales?.CustomerId ||
                    null;

                // 1. Mark cleared
                const updated = await tx.creditPayments.update({
                    where: { Id: id },
                    data: {
                        Status: 'cleared',
                        ClearedAt: new Date(),
                    },
                });

                if (isAdvance) {
                    // ============ ADVANCE ROW ============
                    if (customerId) {
                        await tx.customers.update({
                            where: { Id: customerId },
                            data: {
                                PendingAdvance: { decrement: amount },
                                AdvanceBalance: { increment: amount },
                            },
                        });

                        // ✅ Memo entry for customer ledger
                        await tx.customerLedgerEntries.create({
                            data: {
                                Id: randomUUID(),
                                CustomerId: customerId,
                                SaleId: null,
                                Debit: 0,
                                Credit: 0,
                                Type: 'CHEQUE_ADVANCE_CLEARED',
                                CreatedAt: new Date(),
                            },
                        });
                    }

                    await this.cashLedger.add(
                        'IN',
                        amount,
                        `CREDIT_CHEQUE_ADVANCE_CLEARED (Cheque #${payment.Reference || payment.Id})`,
                        payment.Reference || 'ADVANCE',
                        `Advance portion of cheque #${payment.Reference || payment.Id
                        } cleared`,
                        tx
                    );
                } else {
                    // ============ SALE ROW ============
                    const sale = payment.Sales!;

                    await this.cashLedger.add(
                        'IN',
                        amount,
                        `CREDIT_CHEQUE_CLEARED (Cheque #${payment.Reference || payment.Id})`,
                        sale.InvoiceNumber,
                        `Cheque cleared for ${sale.InvoiceNumber}${payment.Reference
                            ? ` (Cheque #${payment.Reference})`
                            : ''
                        }`,
                        tx
                    );

                    await tx.salePayments.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: payment.SaleId!,
                            PaymentMode: 'cheque',
                            Amount: amount,
                            PaidAt: new Date(),
                            Status: 'completed',
                            Reference: payment.Reference || null,
                        },
                    });
                }

                return {
                    Id: updated.Id,
                    Status: updated.Status,
                    ClearedAt: updated.ClearedAt,
                    IsAdvance: isAdvance,
                    message: isAdvance
                        ? `Advance cleared — Rs ${amount} now available`
                        : `Cheque cleared — Rs ${amount} posted to cash ledger`,
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }

    // ============================================================
    // ✅ BOUNCE A PENDING CHEQUE (single row)
    // ============================================================
    async bounceCreditCheque(paymentId: string, reason?: string) {
        return await this.prisma.$transaction(
            async (tx) => {
                const payment = await tx.creditPayments.findUnique({
                    where: { Id: paymentId },
                    include: { Sales: true },
                });

                if (!payment) {
                    throw new NotFoundException('Cheque payment not found');
                }

                if (payment.PaymentMethod !== 'cheque') {
                    throw new BadRequestException('This payment is not a cheque');
                }

                if (payment.Status === 'bounced') {
                    throw new BadRequestException(
                        'Cheque already marked as bounced'
                    );
                }

                const amount = Number(payment.Amount);
                const isAdvance = payment.SaleId === null;
                // A cleared cheque can still be returned by the bank.
                // The bounce reverses the clear (cash IN and payment row).
                const wasCleared = payment.Status === 'cleared';

                // ✓ Fallback customer id
                const customerId =
                    payment.CustomerId ||
                    payment.Sales?.CustomerId ||
                    null;

                const combinedNote = reason
                    ? `${payment.Note || ''} | BOUNCED: ${reason}`.trim()
                    : `${payment.Note || ''} | BOUNCED`.trim();

                await tx.creditPayments.update({
                    where: { Id: paymentId },
                    data: {
                        Status: 'bounced',
                        ClearedAt: null,
                        Note: combinedNote,
                    },
                });

                if (wasCleared) {
                    // Money never reached the bank — post the cash OUT back.
                    await this.cashLedger.add(
                        'OUT',
                        amount,
                        `CREDIT_CHEQUE_BOUNCE_REVERSAL (Cheque #${payment.Reference || payment.Id})`,
                        isAdvance
                            ? payment.Reference || 'ADVANCE'
                            : payment.Sales!.InvoiceNumber,
                        `Cleared cheque returned${isAdvance
                            ? ' (advance portion)'
                            : ` for ${payment.Sales!.InvoiceNumber}`
                        }`,
                        tx
                    );

                    if (!isAdvance) {
                        // Remove the received-payment row the clear created.
                        const clearedAt = payment.ClearedAt
                            ? new Date(payment.ClearedAt).getTime()
                            : Date.now();
                        await tx.salePayments.deleteMany({
                            where: {
                                SaleId: payment.SaleId!,
                                PaymentMode: 'cheque',
                                Amount: amount,
                                Reference: payment.Reference || null,
                                Status: 'completed',
                                PaidAt: {
                                    gte: new Date(clearedAt - 60000),
                                    lte: new Date(clearedAt + 60000),
                                },
                            },
                        });
                    }
                }

                if (isAdvance) {
                    // ============ ADVANCE ROW ============
                    if (customerId) {
                        await tx.customers.update({
                            where: { Id: customerId },
                            data: wasCleared
                                ? { AdvanceBalance: { decrement: amount } }
                                : { PendingAdvance: { decrement: amount } },
                        });

                        await tx.customerLedgerEntries.create({
                            data: {
                                Id: randomUUID(),
                                CustomerId: customerId,
                                SaleId: null,
                                Debit: 0,
                                Credit: amount,
                                Type: `CHEQUE_ADVANCE_BOUNCED (Cheque #${payment.Reference || payment.Id})`,
                                CreatedAt: new Date(),
                            },
                        });
                    }

                    return {
                        Id: paymentId,
                        Status: 'bounced',
                        IsAdvance: true,
                        message: `Advance bounced — Rs ${amount} removed from pending`,
                    };
                }

                // ============ SALE ROW ============
                const sale = payment.Sales!;

                const newPaid = Math.max(0, Number(sale.PaidAmount) - amount);
                const newBalance = Number(sale.BalanceAmount) + amount;

                await tx.sales.update({
                    where: { Id: sale.Id },
                    data: {
                        PaidAmount: newPaid,
                        BalanceAmount: newBalance,
                        IsCreditSale: true,
                    },
                });

                if (sale.CustomerId) {
                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: sale.CustomerId,
                            SaleId: sale.Id,
                            Debit: 0,
                            Credit: amount,
                            Type: `CHEQUE_BOUNCED (Cheque #${payment.Reference || payment.Id})`,
                            CreatedAt: new Date(),
                        },
                    });

                    await this.recalcCustomerCredit(tx, sale.CustomerId);
                }

                return {
                    Id: paymentId,
                    Status: 'bounced',
                    IsAdvance: false,
                    NewPaidAmount: newPaid,
                    NewBalanceAmount: newBalance,
                    message: `Cheque bounced — Rs ${amount} re-added to outstanding`,
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }


    // ============================================================
    // ✅ BOUNCE ALL ROWS FOR A CHEQUE REFERENCE (bulk)
    // ============================================================
    async bounceCreditChequesByReference(
        reference: string,
        reason?: string,
        paymentIds?: string[]
    ) {
        // ✅ When the caller sends row ids, act on those rows only.
        // The same cheque number can have more than one group
        // (for example bounced rows and pending rows).
        const idFilter =
            paymentIds && paymentIds.length > 0
                ? { Id: { in: paymentIds } }
                : {};
        return await this.prisma.$transaction(
            async (tx) => {
                const rows = await tx.creditPayments.findMany({
                    where: {
                        PaymentMethod: 'cheque',
                        Reference: reference,
                        ...idFilter,
                    },
                    include: { Sales: true },
                });

                if (rows.length === 0) {
                    throw new NotFoundException(
                        `No cheque payments found with reference ${reference}`
                    );
                }

                const alreadyBounced = rows.filter(
                    (r) => r.Status === 'bounced'
                );
                if (alreadyBounced.length === rows.length) {
                    throw new BadRequestException(
                        'Cheque already marked as bounced'
                    );
                }

                // A cleared cheque can still be returned by the bank, so
                // cleared rows are reversed too.
                const pending = rows.filter(
                    (r) => r.Status === 'pending' || r.Status === 'cleared'
                );

                // ✅ Fallback customer id
                const fallbackCustomerId =
                    rows.find((r) => r.CustomerId)?.CustomerId ||
                    rows.find((r) => r.Sales?.CustomerId)?.Sales?.CustomerId ||
                    null;

                let totalReversed = 0;
                let bouncedCount = 0;
                let totalAdvanceReversed = 0;
                let totalClearedAdvanceReversed = 0;
                let advanceCustomerId: string | null = null;
                const affectedCustomerIds = new Set<string>();

                for (const row of pending) {
                    const amount = Number(row.Amount);
                    const wasCleared = row.Status === 'cleared';
                    totalReversed += amount;
                    bouncedCount++;

                    const isAdvance = row.SaleId === null;

                    if (wasCleared) {
                        // Money never reached the bank — post the cash OUT.
                        await this.cashLedger.add(
                            'OUT',
                            amount,
                            `CREDIT_CHEQUE_BOUNCE_REVERSAL (Cheque #${row.Reference || reference})`,
                            isAdvance
                                ? row.Reference || 'ADVANCE'
                                : row.Sales!.InvoiceNumber,
                            `Cleared cheque returned${isAdvance
                                ? ' (advance portion)'
                                : ` for ${row.Sales!.InvoiceNumber}`
                            }`,
                            tx
                        );

                        if (!isAdvance) {
                            // Remove the received-payment row the clear made.
                            const clearedAt = row.ClearedAt
                                ? new Date(row.ClearedAt).getTime()
                                : Date.now();
                            await tx.salePayments.deleteMany({
                                where: {
                                    SaleId: row.SaleId!,
                                    PaymentMode: 'cheque',
                                    Amount: amount,
                                    Reference: row.Reference || null,
                                    Status: 'completed',
                                    PaidAt: {
                                        gte: new Date(clearedAt - 60000),
                                        lte: new Date(clearedAt + 60000),
                                    },
                                },
                            });
                        }
                    }

                    const combinedNote = reason
                        ? `${row.Note || ''} | BOUNCED: ${reason}`.trim()
                        : `${row.Note || ''} | BOUNCED`.trim();

                    await tx.creditPayments.update({
                        where: { Id: row.Id },
                        data: {
                            Status: 'bounced',
                            ClearedAt: null,
                            Note: combinedNote,
                        },
                    });

                    if (isAdvance) {
                        // ============ ADVANCE ROW ============
                        if (wasCleared) {
                            totalClearedAdvanceReversed += amount;
                        } else {
                            totalAdvanceReversed += amount;
                        }

                        const custId = row.CustomerId || fallbackCustomerId;
                        if (custId && !advanceCustomerId) {
                            advanceCustomerId = custId;
                        }

                        if (custId) {
                            await tx.customerLedgerEntries.create({
                                data: {
                                    Id: randomUUID(),
                                    CustomerId: custId,
                                    SaleId: null,
                                    Debit: 0,
                                    Credit: amount,
                                    Type: 'CHEQUE_ADVANCE_BOUNCED',
                                    CreatedAt: new Date(),
                                },
                            });
                        }
                    } else {
                        // ============ SALE ROW ============
                        const sale = row.Sales!;

                        const newPaid = Math.max(
                            0,
                            Number(sale.PaidAmount) - amount
                        );
                        const newBalance =
                            Number(sale.BalanceAmount) + amount;

                        await tx.sales.update({
                            where: { Id: sale.Id },
                            data: {
                                PaidAmount: newPaid,
                                BalanceAmount: newBalance,
                                IsCreditSale: true,
                            },
                        });

                        if (sale.CustomerId) {
                            affectedCustomerIds.add(sale.CustomerId);

                            await tx.customerLedgerEntries.create({
                                data: {
                                    Id: randomUUID(),
                                    CustomerId: sale.CustomerId,
                                    SaleId: sale.Id,
                                    Debit: 0,
                                    Credit: amount,
                                    Type: `CHEQUE_BOUNCED (Cheque #${reference})`,
                                    CreatedAt: new Date(),
                                },
                            });
                        }
                    }
                }

                // Bulk update PendingAdvance, and cleared advance from the
                // customer's available advance.
                if (
                    advanceCustomerId &&
                    (totalAdvanceReversed > 0 || totalClearedAdvanceReversed > 0)
                ) {
                    await tx.customers.update({
                        where: { Id: advanceCustomerId },
                        data: {
                            ...(totalAdvanceReversed > 0
                                ? {
                                    PendingAdvance: {
                                        decrement: totalAdvanceReversed,
                                    },
                                }
                                : {}),
                            ...(totalClearedAdvanceReversed > 0
                                ? {
                                    AdvanceBalance: {
                                        decrement: totalClearedAdvanceReversed,
                                    },
                                }
                                : {}),
                        },
                    });
                }

                // Recalc CreditBalance and AvailableCredit per affected customer
                for (const customerId of affectedCustomerIds) {
                    await this.recalcCustomerCredit(tx, customerId);
                }

                return {
                    ChequeNumber: reference,
                    InvoicesReversed: bouncedCount,
                    TotalReversed: totalReversed,
                    AdvanceReversed:
                        totalAdvanceReversed + totalClearedAdvanceReversed,
                    message:
                        totalAdvanceReversed + totalClearedAdvanceReversed > 0
                            ? `Cheque bounced — Rs ${(
                                totalReversed -
                                totalAdvanceReversed -
                                totalClearedAdvanceReversed
                            ).toFixed(
                                2
                            )} re-added to outstanding, Rs ${(
                                totalAdvanceReversed +
                                totalClearedAdvanceReversed
                            ).toFixed(
                                2
                            )} pending advance removed`
                            : `Cheque bounced — Rs ${totalReversed} re-added to outstanding across ${bouncedCount} invoice(s)`,
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }





    async recordBulkCreditCheque(dto: RecordBulkCreditChequeDto) {
        return await this.prisma.$transaction(
            async (tx) => {
                const sales = await tx.sales.findMany({
                    where: { Id: { in: dto.saleIds } },
                    include: { Customers: true },
                });

                if (sales.length !== dto.saleIds.length) {
                    throw new NotFoundException('One or more sales not found');
                }

                const customerIds = new Set(
                    sales.map((s) => s.CustomerId).filter((id) => !!id)
                );

                if (customerIds.size === 0) {
                    throw new BadRequestException(
                        'Selected invoices must belong to a customer'
                    );
                }

                if (customerIds.size > 1) {
                    throw new BadRequestException(
                        'All selected invoices must belong to the same customer'
                    );
                }

                const emptyBalances = sales.filter(
                    (s) => Number(s.BalanceAmount) <= 0
                );
                if (emptyBalances.length > 0) {
                    throw new BadRequestException(
                        `Some invoices have no outstanding balance: ${emptyBalances
                            .map((s) => s.InvoiceNumber)
                            .join(', ')}`
                    );
                }

                const totalAmount = sales.reduce(
                    (sum, s) => sum + Number(s.BalanceAmount),
                    0
                );

                if (!dto.chequeNumber || !dto.chequeDate) {
                    throw new BadRequestException(
                        'Cheque number and date are required'
                    );
                }

                const chequeDate = new Date(dto.chequeDate);
                const customerId = sales[0].CustomerId!;

                const createdPayments: any[] = [];

                for (const sale of sales) {
                    const amount = Number(sale.BalanceAmount);
                    const newPaid = Number(sale.PaidAmount) + amount;

                    const payment = await tx.creditPayments.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: sale.Id,
                            CustomerId: customerId,          // ✅ FIX
                            Amount: amount,
                            PaidAt: new Date(),
                            Note:
                                dto.note ||
                                `Cheque payment — ${sales.length} invoice(s)`,
                            PaymentMethod: 'cheque',
                            Reference: dto.chequeNumber,
                            ChequeDate: chequeDate,
                            Status: 'pending',
                            ClearedAt: null,
                        },
                    });

                    await tx.sales.update({
                        where: { Id: sale.Id },
                        data: {
                            PaidAmount: newPaid,
                            BalanceAmount: 0,
                            IsCreditSale: false,
                        },
                    });

                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: customerId,
                            SaleId: sale.Id,
                            Debit: amount,
                            Credit: 0,
                            Type: `CHEQUE_PENDING (Cheque #${payment.Reference || payment.Id})`,
                            CreatedAt: new Date(),
                        },
                    });

                    createdPayments.push({
                        PaymentId: payment.Id,
                        SaleId: sale.Id,
                        InvoiceNumber: sale.InvoiceNumber,
                        Amount: amount,
                    });
                }

                // Every selected invoice lost its balance above. Keep the
                // customer balance and available credit in step.
                await this.recalcCustomerCredit(tx, customerId);

                return {
                    message: `Cheque recorded against ${sales.length} invoice(s) — awaiting clearance`,
                    ChequeNumber: dto.chequeNumber,
                    ChequeDate: dto.chequeDate,
                    TotalAmount: totalAmount,
                    InvoiceCount: sales.length,
                    Payments: createdPayments,
                    Status: 'pending',
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }

    // ============================================================
    // ✅ CLEAR ALL ROWS FOR A CHEQUE REFERENCE (bulk)
    // ============================================================
    async clearCreditChequesByReference(
        reference: string,
        paymentIds?: string[]
    ) {
        // ✅ When the caller sends row ids, act on those rows only.
        // The same cheque number can have more than one group
        // (for example bounced rows and pending rows).
        const idFilter =
            paymentIds && paymentIds.length > 0
                ? { Id: { in: paymentIds } }
                : {};
        return await this.prisma.$transaction(
            async (tx) => {
                const rows = await tx.creditPayments.findMany({
                    where: {
                        PaymentMethod: 'cheque',
                        Reference: reference,
                        ...idFilter,
                    },
                    include: { Sales: true },
                });

                if (rows.length === 0) {
                    throw new NotFoundException(
                        `No cheque payments found with reference ${reference}`
                    );
                }

                const alreadyCleared = rows.filter(
                    (r) => r.Status === 'cleared'
                );
                if (alreadyCleared.length === rows.length) {
                    throw new BadRequestException('Cheque already cleared');
                }

                const bounced = rows.filter((r) => r.Status === 'bounced');
                if (bounced.length > 0) {
                    throw new BadRequestException(
                        'Cheque was bounced — cannot clear'
                    );
                }

                const pending = rows.filter((r) => r.Status === 'pending');

                // ✅ Fallback customer id — advance rows may have null CustomerId
                const fallbackCustomerId =
                    rows.find((r) => r.CustomerId)?.CustomerId ||
                    rows.find((r) => r.Sales?.CustomerId)?.Sales?.CustomerId ||
                    null;

                let totalCleared = 0;
                let clearedCount = 0;
                let totalAdvance = 0;
                let advanceCustomerId: string | null = null;

                for (const row of pending) {
                    const amount = Number(row.Amount);
                    totalCleared += amount;
                    clearedCount++;

                    const isAdvance = row.SaleId === null;

                    // 1. Mark cleared
                    await tx.creditPayments.update({
                        where: { Id: row.Id },
                        data: {
                            Status: 'cleared',
                            ClearedAt: new Date(),
                        },
                    });

                    if (isAdvance) {
                        // ============ ADVANCE ROW ============
                        totalAdvance += amount;

                        const custId =
                            row.CustomerId || fallbackCustomerId;
                        if (custId && !advanceCustomerId) {
                            advanceCustomerId = custId;
                        }

                        // ✅ Customer ledger memo entry (visibility)
                        if (custId) {
                            await tx.customerLedgerEntries.create({
                                data: {
                                    Id: randomUUID(),
                                    CustomerId: custId,
                                    SaleId: null,
                                    Debit: 0,     // ✅ memo — no balance change
                                    Credit: 0,    // ✅
                                    Type: 'CHEQUE_ADVANCE_CLEARED',
                                    CreatedAt: new Date(),
                                },
                            });
                        }

                        // Cash ledger IN
                        await this.cashLedger.add(
                            'IN',
                            amount,
                            `CREDIT_CHEQUE_ADVANCE_CLEARED (Cheque #${reference})`,
                            reference,
                            `Advance portion of cheque #${reference} cleared`,
                            tx
                        );
                    } else {
                        // ============ SALE ROW ============
                        const sale = row.Sales!;

                        await this.cashLedger.add(
                            'IN',
                            amount,
                            `CREDIT_CHEQUE_CLEARED (Cheque #${reference})`,
                            sale.InvoiceNumber,
                            `Cheque cleared for ${sale.InvoiceNumber} (Cheque #${reference})`,
                            tx
                        );

                        await tx.salePayments.create({
                            data: {
                                Id: randomUUID(),
                                SaleId: row.SaleId!,
                                PaymentMode: 'cheque',
                                Amount: amount,
                                PaidAt: new Date(),
                                Status: 'completed',
                                Reference: reference,
                            },
                        });

                        // ✅ Memo entry for customer ledger (audit visibility)
                        const custId = row.CustomerId || sale.CustomerId;
                        if (custId) {
                            await tx.customerLedgerEntries.create({
                                data: {
                                    Id: randomUUID(),
                                    CustomerId: custId,
                                    SaleId: row.SaleId!,
                                    Debit: 0,
                                    Credit: 0,
                                    Type: `CHEQUE_CLEARED (Cheque #${reference})`,
                                    CreatedAt: new Date(),
                                },
                            });
                        }
                    }
                }

                // ✅ Move PendingAdvance → AdvanceBalance
                if (totalAdvance > 0 && advanceCustomerId) {
                    await tx.customers.update({
                        where: { Id: advanceCustomerId },
                        data: {
                            PendingAdvance: { decrement: totalAdvance },
                            AdvanceBalance: { increment: totalAdvance },
                        },
                    });
                }

                return {
                    ChequeNumber: reference,
                    InvoicesCleared: clearedCount,
                    TotalCleared: totalCleared,
                    AdvanceCleared: totalAdvance,
                    message:
                        totalAdvance > 0
                            ? `Cheque cleared — Rs ${(
                                totalCleared - totalAdvance
                            ).toFixed(
                                2
                            )} across ${clearedCount - 1
                            } invoice(s), Rs ${totalAdvance.toFixed(
                                2
                            )} moved to available advance`
                            : `Cheque cleared — Rs ${totalCleared} posted across ${clearedCount} invoice(s)`,
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }



    async getAllReturns(filters?: {
        startDate?: Date;
        endDate?: Date;
        customerId?: string;
        productId?: string;
    }) {
        const where: any = {};

        if (filters?.startDate || filters?.endDate) {
            where.ReturnedAt = {};
            if (filters.startDate) where.ReturnedAt.gte = filters.startDate;
            if (filters.endDate) {
                const end = new Date(filters.endDate);
                end.setUTCDate(end.getUTCDate() + 1);
                where.ReturnedAt.lt = end;
            }
        }

        if (filters?.customerId) {
            where.Sales = { CustomerId: filters.customerId };
        }

        const returns = await this.prisma.saleReturns.findMany({
            where,
            include: {
                Sales: {
                    include: {
                        Customers: true,
                    },
                },
                SaleReturnItems: {
                    include: {
                        Products: true,
                    },
                },
            },
            orderBy: {
                ReturnedAt: 'desc',
            },
        });

        return returns.map((r) => ({
            Id: r.Id,
            ReturnedAt: r.ReturnedAt,
            Reason: r.Reason,
            ReturnAmount: Number(r.ReturnAmount),
            RefundAmount: Number(r.RefundAmount || 0),
            RefundMethod: r.RefundMethod,

            SaleId: r.SaleId,
            InvoiceNumber: r.Sales?.InvoiceNumber || null,
            SaleDate: r.Sales?.CreatedAt || null,

            CustomerId: r.Sales?.CustomerId || null,
            CustomerName: r.Sales?.Customers?.Name || 'Walk-in Customer',
            CustomerPhone: r.Sales?.Customers?.Phone || null,

            Items: r.SaleReturnItems.map((ri) => ({
                ProductId: ri.ProductId,
                ProductName: ri.Products?.Name || 'Unknown',
                ProductBarcode: ri.Products?.Barcode || null,
                Quantity: ri.Quantity,
                UnitPrice: Number(ri.UnitPrice),
                Reason: ri.Reason,
                LineTotal: Number(ri.UnitPrice) * ri.Quantity,
            })),
        }));
    }

    // ============================================================
    // ✅ RECORD DELIVERY COLLECTION
    // Applies a % discount to the CURRENT total, folds it into InvoiceDiscount,
    // stores the amount in DeliveryDiscount for reporting, and records the cash.
    // ============================================================
    async recordDeliveryCollection(
        saleId: string,
        dto: DeliveryCollectionDto
    ) {
        return await this.prisma.$transaction(
            async (tx) => {
                const sale = await tx.sales.findUnique({
                    where: { Id: saleId },
                    include: { Customers: true },
                });

                if (!sale) {
                    throw new NotFoundException('Sale not found');
                }

                if (sale.Status === 4) {
                    throw new BadRequestException(
                        'Cannot collect payment for a cancelled sale'
                    );
                }

                if (sale.Status === 2) {
                    throw new BadRequestException(
                        'Cannot collect payment for a fully returned sale'
                    );
                }

                const currentTotal = Number(sale.TotalAmount || 0);
                const currentBalance = Number(sale.BalanceAmount || 0);

                if (currentTotal <= 0) {
                    throw new BadRequestException(
                        'Sale has no amount to collect'
                    );
                }

                if (currentBalance <= 0) {
                    throw new BadRequestException(
                        'Sale is already fully paid'
                    );
                }

                // 1. Compute delivery discount on CURRENT net total
                const deliveryDiscountAmount =
                    Math.round(currentTotal * (dto.deliveryDiscountPercent / 100) * 100) / 100;

                const newTotal = Math.max(
                    0,
                    currentTotal - deliveryDiscountAmount
                );

                // 2. Fold into InvoiceDiscount (for internal consistency)
                const oldInvoiceDiscount = Number(sale.InvoiceDiscount || 0);
                const newInvoiceDiscount =
                    oldInvoiceDiscount + deliveryDiscountAmount;

                // 3. Validate cash collected
                if (dto.cashCollected > newTotal) {
                    throw new BadRequestException(
                        `Cash collected (Rs ${dto.cashCollected}) exceeds the discounted total (Rs ${newTotal})`
                    );
                }

                // 4. Compute paid / balance
                const oldPaid = Number(sale.PaidAmount || 0);
                const newPaid = oldPaid + dto.cashCollected;
                const newBalance = Math.max(0, newTotal - newPaid);

                // 5. Update sale
                await tx.sales.update({
                    where: { Id: saleId },
                    data: {
                        TotalAmount: newTotal,
                        InvoiceDiscount: newInvoiceDiscount,
                        DeliveryDiscount: deliveryDiscountAmount,
                        PaidAmount: newPaid,
                        BalanceAmount: newBalance,
                        IsCreditSale: newBalance > 0,
                    },
                });

                // 6. Record SalePayment
                await tx.salePayments.create({
                    data: {
                        Id: randomUUID(),
                        SaleId: saleId,
                        PaymentMode: 'cash',
                        Amount: dto.cashCollected,
                        PaidAt: new Date(),
                        Status: 'completed',
                        Reference: dto.collectedBy
                            ? `Delivery — ${dto.collectedBy}`
                            : 'Delivery collection',
                    },
                });

                // 7. Customer ledger + credit balance recalc
                if (sale.CustomerId) {
                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: sale.CustomerId,
                            SaleId: saleId,
                            Debit: dto.cashCollected,
                            Credit: 0,
                            Type: 'PAYMENT',
                            CreatedAt: new Date(),
                        },
                    });

                    await this.recalcCustomerCredit(tx, sale.CustomerId, {
                        LastPaymentDate: new Date(),
                    });
                }

                // 8. Cash ledger IN (only the real cash that arrived)
                await this.cashLedger.add(
                    'IN',
                    dto.cashCollected,
                    'DELIVERY_COLLECTION',
                    sale.InvoiceNumber,
                    `Delivery cash for ${sale.InvoiceNumber}${dto.collectedBy ? ` (${dto.collectedBy})` : ''
                    }`,
                    tx
                );

                return {
                    message: 'Delivery collection recorded',
                    invoiceNumber: sale.InvoiceNumber,
                    deliveryDiscountPercent: dto.deliveryDiscountPercent,
                    deliveryDiscountAmount,
                    oldTotal: currentTotal,
                    newTotal,
                    cashCollected: dto.cashCollected,
                    newPaid,
                    newBalance,
                    collectedBy: dto.collectedBy || null,
                };
            },
            {
                timeout: 30000,
                maxWait: 15000,
            }
        );
    }

    // ============================================================
    // ✅ RECORD CHEQUE WITH AMOUNT
    // Allocates FIFO across unpaid sales (or selected sales if provided).
    // Overpayment becomes PendingAdvance (unusable until cheque clears).
    // ============================================================
    async recordCreditChequeWithAmount(dto: RecordChequeWithAmountDto) {
        return await this.prisma.$transaction(
            async (tx) => {
                // 1. Load customer
                const customer = await tx.customers.findUnique({
                    where: { Id: dto.customerId },
                });
                if (!customer) {
                    throw new NotFoundException('Customer not found');
                }

                if (dto.amount <= 0) {
                    throw new BadRequestException('Invalid amount');
                }
                if (!dto.chequeNumber || !dto.chequeDate) {
                    throw new BadRequestException(
                        'Cheque number and date are required'
                    );
                }

                // 2. Load eligible sales
                let eligibleSales: any[] = [];

                if (dto.saleIds && dto.saleIds.length > 0) {
                    eligibleSales = await tx.sales.findMany({
                        where: {
                            Id: { in: dto.saleIds },
                            CustomerId: dto.customerId,
                            BalanceAmount: { gt: 0 },
                            Status: { not: 4 },
                        },
                        orderBy: { CreatedAt: 'asc' },
                    });

                    if (eligibleSales.length !== dto.saleIds.length) {
                        throw new BadRequestException(
                            'One or more selected invoices are not eligible'
                        );
                    }
                } else {
                    eligibleSales = await tx.sales.findMany({
                        where: {
                            CustomerId: dto.customerId,
                            BalanceAmount: { gt: 0 },
                            Status: { not: 4 },
                        },
                        orderBy: { CreatedAt: 'asc' },
                    });
                }

                // 3. FIFO allocation
                let remaining = dto.amount;
                const allocations: Array<{ sale: any; amount: number }> = [];

                for (const sale of eligibleSales) {
                    if (remaining <= 0) break;

                    const balance = Number(sale.BalanceAmount);
                    const alloc = Math.min(balance, remaining);

                    allocations.push({ sale, amount: alloc });
                    remaining -= alloc;
                }

                const advancePortion = remaining;

                // 4. Create rows + reduce balances
                const chequeDate = new Date(dto.chequeDate);
                const createdPayments: any[] = [];

                for (const { sale, amount } of allocations) {
                    const payment = await tx.creditPayments.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: sale.Id,
                            CustomerId: dto.customerId,        // ✅ FIX
                            Amount: amount,
                            PaidAt: new Date(),
                            PaymentMethod: 'cheque',
                            Reference: dto.chequeNumber,
                            ChequeDate: chequeDate,
                            Status: 'pending',
                            ClearedAt: null,
                            Note:
                                dto.notes ||
                                `Cheque payment for ${sale.InvoiceNumber}`,
                        },
                    });

                    await tx.sales.update({
                        where: { Id: sale.Id },
                        data: {
                            PaidAmount: { increment: amount },
                            BalanceAmount: { decrement: amount },
                        },
                    });

                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: dto.customerId,
                            SaleId: sale.Id,
                            Debit: amount,
                            Credit: 0,
                            Type: `CHEQUE_PENDING (Cheque #${payment.Reference || payment.Id})`,
                            CreatedAt: new Date(),
                        },
                    });

                    createdPayments.push({
                        PaymentId: payment.Id,
                        SaleId: sale.Id,
                        InvoiceNumber: sale.InvoiceNumber,
                        Amount: amount,
                        IsAdvance: false,
                    });
                }

                // 5. Advance portion
                if (advancePortion > 0) {
                    const advancePayment = await tx.creditPayments.create({
                        data: {
                            Id: randomUUID(),
                            SaleId: null,
                            CustomerId: dto.customerId,        // ✅ FIX
                            Amount: advancePortion,
                            PaidAt: new Date(),
                            PaymentMethod: 'cheque',
                            Reference: dto.chequeNumber,
                            ChequeDate: chequeDate,
                            Status: 'pending',
                            ClearedAt: null,
                            Note:
                                dto.notes ||
                                'Cheque overpayment — held as pending advance',
                        },
                    });

                    await tx.customers.update({
                        where: { Id: dto.customerId },
                        data: {
                            PendingAdvance: { increment: advancePortion },
                        },
                    });

                    await tx.customerLedgerEntries.create({
                        data: {
                            Id: randomUUID(),
                            CustomerId: dto.customerId,
                            SaleId: null,
                            Debit: advancePortion,
                            Credit: 0,
                            Type: 'CHEQUE_ADVANCE_PENDING',
                            CreatedAt: new Date(),
                        },
                    });

                    createdPayments.push({
                        PaymentId: advancePayment.Id,
                        SaleId: null,
                        InvoiceNumber: null,
                        Amount: advancePortion,
                        IsAdvance: true,
                    });
                }

                // 6. Recalculate CreditBalance and AvailableCredit
                await this.recalcCustomerCredit(tx, dto.customerId);

                const allocatedToInvoices = dto.amount - advancePortion;

                return {
                    message:
                        advancePortion > 0
                            ? `Cheque recorded — Rs ${allocatedToInvoices.toFixed(
                                2
                            )} settled across ${allocations.length
                            } invoice(s), Rs ${advancePortion.toFixed(
                                2
                            )} held as pending advance`
                            : `Cheque recorded — Rs ${allocatedToInvoices.toFixed(
                                2
                            )} settled across ${allocations.length} invoice(s)`,
                    chequeNumber: dto.chequeNumber,
                    totalAmount: dto.amount,
                    allocatedToInvoices,
                    advancePortion,
                    invoiceCount: allocations.length,
                    payments: createdPayments,
                    status: 'pending',
                };
            },
            { timeout: 30000, maxWait: 15000 }
        );
    }


}