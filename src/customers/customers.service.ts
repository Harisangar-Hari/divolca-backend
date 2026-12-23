//src/customers/customers.service.ts
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CashLedgerService } from '../cash-ledger/cash-ledger.service';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { PayCustomerCreditDto } from './dto/pay-customer-credit.dto';
import { CustomerType } from '@prisma/client';
import { UpdateCustomerDto } from './dto/update-customer.dto';


@Injectable()
export class CustomersService {
  constructor(
    private prisma: PrismaService,
    private cashLedger: CashLedgerService
  ) { }

  // =========================
  // GET ALL CUSTOMERS
  // =========================

  async getAllCustomers() {
    return this.prisma.customers.findMany({
      orderBy: {
        CreatedAt: 'desc'
      },
      select: {
        Id: true,
        Name: true,
        Phone: true,
        Email: true,
        Address: true,
        Route: true,
        City: true,
        State: true,
        Country: true,
        CompanyName: true,
        CustomerType: true,
        CreditLimit: true,
        CreditBalance: true,
        AvailableCredit: true,
        IsActive: true,
        IsBlocked: true,
        LoyaltyPoints: true,
        LoyaltyTier: true,
        TotalSpent: true,
        CreatedAt: true,
        UpdatedAt: true
      }
    });
  }

  // =========================
  // CREDIT SUMMARY
  // =========================

  async getCreditSummary() {
    const customers = await this.prisma.customers.findMany({
      select: {
        Id: true,
        Name: true,
        Phone: true,
        Email: true,
        CompanyName: true,
        CustomerType: true,
        CreditLimit: true,
        CreditBalance: true,
        AvailableCredit: true,
        LoyaltyPoints: true,
        LoyaltyTier: true,
        IsBlocked: true,
        IsTestCustomer: true,
        Route: true,
        Sales: {
          where: {
            BalanceAmount: {
              gt: 0
            }
          },
          select: {
            TotalAmount: true,
            PaidAmount: true,
            BalanceAmount: true,
            Id: true,
            InvoiceNumber: true,
            CreatedAt: true
          }
        }
      }
    });

    return customers.map(customer => {
      const sales = customer.Sales;
      const totalPurchases = sales.reduce(
        (sum, s) => sum + Number(s.TotalAmount),
        0
      );
      const totalPaid = sales.reduce(
        (sum, s) => sum + Number(s.PaidAmount),
        0
      );
      const totalBalance = sales
        .filter(s => Number(s.BalanceAmount) > 0)
        .reduce(
          (sum, s) => sum + Number(s.BalanceAmount),
          0
        );

      return {
        Id: customer.Id,
        Name: customer.Name,
        Phone: customer.Phone,
        Email: customer.Email,
        CompanyName: customer.CompanyName,
        CustomerType: customer.CustomerType,
        CreditLimit: customer.CreditLimit,
        CreditBalance: customer.CreditBalance,
        AvailableCredit: customer.AvailableCredit,
        LoyaltyPoints: customer.LoyaltyPoints,
        LoyaltyTier: customer.LoyaltyTier,
        IsBlocked: customer.IsBlocked,
        IsTestCustomer: customer.IsTestCustomer,
        Route: customer.Route,
        TotalPurchases: totalPurchases,
        TotalPaid: totalPaid,
        TotalBalance: totalBalance,
        ActiveCreditSales: sales.filter(
          s => Number(s.BalanceAmount) > 0
        ).length,
        TotalInvoices: sales.length
      };
    });
  }

  // =========================
  // GET CUSTOMER DETAILS
  // =========================

  async getCustomerById(id: string) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: id },
      include: {
        Sales: {
          include: {
            SaleItems: {
              include: {
                Products: true
              }
            },
            CreditPayments: true,
            SalePayments: true
          }
        },
        CustomerLedgerEntries: {
          orderBy: {
            CreatedAt: 'desc'
          },
          take: 10
        }
      }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    return {
      Id: customer.Id,
      Name: customer.Name,
      Phone: customer.Phone,
      Email: customer.Email,
      Address: customer.Address,
      DeliveryAddress: customer.DeliveryAddress,
      BillingAddress: customer.BillingAddress,
      City: customer.City,
      State: customer.State,
      PostalCode: customer.PostalCode,
      Country: customer.Country,
      Route: customer.Route,
      AlternativePhone: customer.AlternativePhone,
      CompanyName: customer.CompanyName,
      TaxNumber: customer.TaxNumber,
      CustomerType: customer.CustomerType,
      CreditLimit: customer.CreditLimit,
      CreditBalance: customer.CreditBalance,
      AvailableCredit: customer.AvailableCredit,
      IsActive: customer.IsActive,
      IsBlocked: customer.IsBlocked,
      BlockReason: customer.BlockReason,
      CreditRiskScore: customer.CreditRiskScore,
      PaymentTerms: customer.PaymentTerms,
      Notes: customer.Notes,
      LoyaltyPoints: customer.LoyaltyPoints,
      LoyaltyTier: customer.LoyaltyTier,
      TotalSpent: customer.TotalSpent,
      CreatedAt: customer.CreatedAt,
      UpdatedAt: customer.UpdatedAt,
      LastPurchaseDate: customer.LastPurchaseDate,
      LastPaymentDate: customer.LastPaymentDate,
      AdvanceBalance: customer.AdvanceBalance || 0,     // ✅ NEW
      PendingAdvance: customer.PendingAdvance || 0,     // ✅ NEW
      Sales: customer.Sales.map(s => ({
        Id: s.Id,
        InvoiceNumber: s.InvoiceNumber,
        TotalAmount: s.TotalAmount,
        PaidAmount: s.PaidAmount,
        BalanceAmount: s.BalanceAmount,
        CreatedAt: s.CreatedAt,
        Status: s.Status,
        IsCreditSale: s.IsCreditSale
      })),
      RecentLedgerEntries: customer.CustomerLedgerEntries
    };
  }

  // =========================
  // CREATE CUSTOMER
  // =========================

  async createCustomer(dto: CreateCustomerDto) {
    // Check if phone already exists
    const existingPhone = await this.prisma.customers.findFirst({
      where: { Phone: dto.Phone }
    });

    if (existingPhone) {
      throw new BadRequestException('Phone number already exists');
    }

    // Check if email already exists (if provided)
    if (dto.Email) {
      const existingEmail = await this.prisma.customers.findFirst({
        where: { Email: dto.Email }
      });

      if (existingEmail) {
        throw new BadRequestException('Email already exists');
      }
    }

    // Default credit limit for a new customer. A caller can still set a
    // different limit.
    const creditLimit = dto.CreditLimit ?? 1000000;

    const customer = await this.prisma.customers.create({
      data: {
        Id: crypto.randomUUID(),
        Name: dto.Name,
        Phone: dto.Phone,
        Email: dto.Email || null,
        Address: dto.Address || null,
        DeliveryAddress: dto.DeliveryAddress || null,
        BillingAddress: dto.BillingAddress || null,
        City: dto.City || null,
        State: dto.State || null,
        PostalCode: dto.PostalCode || null,
        Country: dto.Country || 'Bangladesh',
        Route: dto.Route || 'Jaffna',
        AlternativePhone: dto.AlternativePhone || null,
        CreditLimit: creditLimit,
        CreditBalance: 0,
        AvailableCredit: creditLimit,
        CompanyName: dto.CompanyName || null,
        TaxNumber: dto.TaxNumber || null,
        CustomerType: dto.CustomerType || CustomerType.RETAIL,
        PaymentTerms: dto.PaymentTerms || null,
        Notes: dto.Notes || null,
        IsActive: true,
        IsBlocked: false,
        CreatedAt: new Date(),
        LoyaltyPoints: 0,
        TotalSpent: 0,
        LoyaltyTier: 'Bronze'
      }
    });

    return {
      Id: customer.Id,
      Name: customer.Name,
      Phone: customer.Phone,
      Email: customer.Email,
      CustomerType: customer.CustomerType,
      CreditLimit: customer.CreditLimit,
      LoyaltyPoints: customer.LoyaltyPoints,
      LoyaltyTier: customer.LoyaltyTier
    };
  }

  // =========================
  // UPDATE CUSTOMER
  // =========================

  async updateCustomer(id: string, dto: UpdateCustomerDto) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: id }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    // Check if phone is being updated and already exists
    if (dto.Phone && dto.Phone !== customer.Phone) {
      const existingPhone = await this.prisma.customers.findFirst({
        where: {
          Phone: dto.Phone,
          NOT: { Id: id }
        }
      });

      if (existingPhone) {
        throw new BadRequestException('Phone number already exists');
      }
    }

    // Check if email is being updated and already exists
    if (dto.Email && dto.Email !== customer.Email) {
      const existingEmail = await this.prisma.customers.findFirst({
        where: {
          Email: dto.Email,
          NOT: { Id: id }
        }
      });

      if (existingEmail) {
        throw new BadRequestException('Email already exists');
      }
    }

    const updatedCustomer = await this.prisma.customers.update({
      where: { Id: id },
      data: {
        Name: dto.Name ?? customer.Name,
        Phone: dto.Phone ?? customer.Phone,
        Email: dto.Email ?? customer.Email,
        Address: dto.Address ?? customer.Address,
        DeliveryAddress: dto.DeliveryAddress ?? customer.DeliveryAddress,
        BillingAddress: dto.BillingAddress ?? customer.BillingAddress,
        City: dto.City ?? customer.City,
        State: dto.State ?? customer.State,
        PostalCode: dto.PostalCode ?? customer.PostalCode,
        Country: dto.Country ?? customer.Country,
        Route: dto.Route ?? customer.Route,
        AlternativePhone: dto.AlternativePhone ?? customer.AlternativePhone,
        CreditLimit: dto.CreditLimit !== undefined ? dto.CreditLimit : customer.CreditLimit,
        AvailableCredit:
          dto.CreditLimit !== undefined
            ? dto.CreditLimit - Number(customer.CreditBalance)
            : customer.AvailableCredit,
        CompanyName: dto.CompanyName ?? customer.CompanyName,
        TaxNumber: dto.TaxNumber ?? customer.TaxNumber,
        CustomerType: dto.CustomerType ?? customer.CustomerType,
        PaymentTerms: dto.PaymentTerms ?? customer.PaymentTerms,
        Notes: dto.Notes ?? customer.Notes,
        IsActive: dto.isActive !== undefined ? dto.isActive : customer.IsActive,
        IsBlocked: dto.isBlocked !== undefined ? dto.isBlocked : customer.IsBlocked,
      }
    });

    return {
      Id: updatedCustomer.Id,
      Name: updatedCustomer.Name,
      Phone: updatedCustomer.Phone,
      Email: updatedCustomer.Email,
      CustomerType: updatedCustomer.CustomerType,
      CreditLimit: updatedCustomer.CreditLimit,
      IsActive: updatedCustomer.IsActive,
      IsBlocked: updatedCustomer.IsBlocked,
      UpdatedAt: updatedCustomer.UpdatedAt
    };
  }


  // =========================
  // TOGGLE CUSTOMER STATUS
  // =========================

  async toggleCustomerStatus(id: string) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: id }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const updated = await this.prisma.customers.update({
      where: { Id: id },
      data: {
        IsActive: !customer.IsActive
      }
    });

    return {
      Id: updated.Id,
      Name: updated.Name,
      IsActive: updated.IsActive
    };
  }

  // =========================
  // BLOCK/UNBLOCK CUSTOMER
  // =========================

  async toggleBlockCustomer(id: string, reason?: string) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: id }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    const updated = await this.prisma.customers.update({
      where: { Id: id },
      data: {
        IsBlocked: !customer.IsBlocked,
        BlockReason: !customer.IsBlocked ? reason || 'Blocked by admin' : null
      }
    });

    return {
      Id: updated.Id,
      Name: updated.Name,
      IsBlocked: updated.IsBlocked,
      BlockReason: updated.BlockReason
    };
  }

  // =========================
  // SEARCH CUSTOMER
  // =========================

  async searchCustomers(q: string) {
    if (!q || q.trim() === '') {
      return [];
    }

    return this.prisma.customers.findMany({
      where: {
        OR: [
          { Name: { contains: q, mode: 'insensitive' } },
          { Phone: { contains: q } },
          { Email: { contains: q, mode: 'insensitive' } },
          { CompanyName: { contains: q, mode: 'insensitive' } }
        ]
      },
      take: 20,
      select: {
        Id: true,
        Name: true,
        Phone: true,
        Email: true,
        CompanyName: true,
        CustomerType: true,
        LoyaltyPoints: true,
        LoyaltyTier: true,
        IsBlocked: true
      }
    });
  }

  // =========================
  // PAY CUSTOMER CREDIT
  // =========================

  async payCustomerCredit(dto: PayCustomerCreditDto) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: dto.customerId },
      include: {
        Sales: {
          where: {
            BalanceAmount: { gt: 0 },
            Status: { not: 4 } // Exclude completed/cancelled
          }
        }
      }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    if (customer.IsBlocked) {
      throw new BadRequestException('Customer is blocked');
    }

    let remaining = dto.amount;

    const unpaidSales = customer.Sales
      .filter(s => Number(s.BalanceAmount) > 0)
      .sort((a, b) => a.CreatedAt.getTime() - b.CreatedAt.getTime());

    if (unpaidSales.length === 0) {
      throw new BadRequestException('No outstanding credit found');
    }

    // A payment bigger than the debt must stop here. The loop below can only
    // book what is owed, so the rest would be lost without a record.
    const totalOutstanding = unpaidSales.reduce(
      (sum, s) => sum + Number(s.BalanceAmount),
      0
    );
    if (dto.amount > totalOutstanding + 0.01) {
      throw new BadRequestException(
        `Amount ${dto.amount} is more than the outstanding credit ${totalOutstanding.toFixed(2)}`
      );
    }

    let totalPaid = 0;

    for (const sale of unpaidSales) {
      if (remaining <= 0) break;

      const pay = Math.min(Number(sale.BalanceAmount), remaining);

      await this.prisma.$transaction([
        // Update sale
        this.prisma.sales.update({
          where: { Id: sale.Id },
          data: {
            PaidAmount: { increment: pay },
            BalanceAmount: { decrement: pay },
            ...(sale.BalanceAmount.toNumber() - pay <= 0 ? { IsCreditSale: false } : {})
          }
        }),

        // Create credit payment record
        this.prisma.creditPayments.create({
          data: {
            Id: crypto.randomUUID(),
            SaleId: sale.Id,
            Amount: pay,
            PaidAt: new Date(),
            Note: `Payment received from ${customer.Name}`
          }
        }),

        // Update customer credit balance
        this.prisma.customers.update({
          where: { Id: customer.Id },
          data: {
            CreditBalance: { decrement: pay },
            // AvailableCredit = CreditLimit - CreditBalance, so a payment
            // raises it by the same amount. Keep the two in step.
            AvailableCredit: { increment: pay },
            LastPaymentDate: new Date()
          }
        }),

        this.prisma.customerLedgerEntries.create({
          data: {
            Id: crypto.randomUUID(),
            CustomerId: customer.Id,
            SaleId: sale.Id,
            Debit: pay,
            Credit: 0,
            Type: 'PAYMENT',
            CreatedAt: new Date(),
          }
        }),
      ]);

      // Add cash ledger entry
      this.cashLedger.add(
        'IN',
        pay,
        'CREDIT_PAYMENT',
        sale.InvoiceNumber,
        `Credit payment received for Invoice ${sale.InvoiceNumber} from ${customer.Name}`
      );

      remaining -= pay;
      totalPaid += pay;
    }

    // Check if all credit is paid
    const remainingBalance = await this.prisma.customers.findUnique({
      where: { Id: customer.Id },
      select: { CreditBalance: true }
    });

    return {
      message: 'Payment allocated successfully',
      totalPaid: totalPaid,
      remainingUnallocated: remaining,
      remainingBalance: remainingBalance?.CreditBalance || 0
    };
  }

  // =========================
  // CUSTOMER INVOICES
  // =========================

  async getCustomerInvoices(id: string) {
    const customer = await this.prisma.customers.findUnique({
      where: { Id: id },
      include: {
        Sales: {
          orderBy: {
            CreatedAt: 'desc'
          }
        }
      }
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    return {
      customer: {
        Id: customer.Id,
        Name: customer.Name,
        Phone: customer.Phone,
        Email: customer.Email,
        CreditBalance: customer.CreditBalance,
        CreditLimit: customer.CreditLimit
      },
      invoices: customer.Sales.map(s => ({
        Id: s.Id,
        InvoiceNumber: s.InvoiceNumber,
        TotalAmount: s.TotalAmount,
        PaidAmount: s.PaidAmount,
        BalanceAmount: Number(s.BalanceAmount) > 0 ? s.BalanceAmount : 0,
        CreatedAt: s.CreatedAt,
        Status: s.Status,
        IsCreditSale: s.IsCreditSale
      }))
    };
  }


  async deleteCustomer(id: string) {
    return await this.prisma.$transaction(
      async (tx) => {
        // 1. Verify exists
        const customer = await tx.customers.findUnique({
          where: { Id: id },
        });

        if (!customer) {
          throw new NotFoundException('Customer not found');
        }

        // 2. Gather counts BEFORE deleting, so we can report them
        const [salesCount, ledgerCount, paymentsCount, returnsCount] =
          await Promise.all([
            tx.sales.count({ where: { CustomerId: id } }),
            tx.customerLedgerEntries.count({
              where: { CustomerId: id },
            }),
            tx.salePayments.count({
              where: { Sales: { CustomerId: id } },
            }),
            tx.saleReturns.count({
              where: { Sales: { CustomerId: id } },
            }),
          ]);

        // 3. Delete ledger entries FIRST
        //    (they reference Sales / SaleReturns with NoAction — must clear before parent deletes)
        await tx.customerLedgerEntries.deleteMany({
          where: { CustomerId: id },
        });

        // 4. Delete all sales → cascades to:
        //    SaleItems, SalePayments, CreditPayments, SaleReturns, SaleReturnItems
        await tx.sales.deleteMany({
          where: { CustomerId: id },
        });

        // 5. Finally delete the customer
        await tx.customers.delete({
          where: { Id: id },
        });

        return {
          message: `Customer "${customer.Name}" and all related records deleted`,
          id: customer.Id,
          deleted: {
            sales: salesCount,
            payments: paymentsCount,
            returns: returnsCount,
            ledgerEntries: ledgerCount,
          },
        };
      },
      {
        timeout: 30000,
        maxWait: 15000,
      }
    );
  }


}