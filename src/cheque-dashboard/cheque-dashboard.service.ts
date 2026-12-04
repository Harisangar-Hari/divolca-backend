//src/cheque-dashboard/cheque-dashboard.service.ts
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';


@Injectable()
export class ChequeDashboardService {


    constructor(
        private prisma: PrismaService
    ) { }


    private getDateRange() {

        const today = new Date();

        const start = new Date(
            Date.UTC(
                today.getUTCFullYear(),
                today.getUTCMonth(),
                today.getUTCDate()
            )
        );


        const end = new Date(start);

        end.setUTCDate(
            end.getUTCDate() + 1
        );


        return {
            start,
            end
        };

    }



    // =========================
    // FULL CHEQUE DASHBOARD
    // =========================

    async getDashboard() {


        const { start, end } = this.getDateRange();



        const baseWhere = {

            PaymentMethod: "Cheque"

        };



        const pending =
            await this.prisma.supplierPayments.findMany({

                where: {
                    ...baseWhere,

                    Status: "Pending"
                },


                include: {

                    Purchases: {
                        include: {
                            Suppliers: true
                        }
                    }

                },


            });



        const overdue =
            await this.prisma.supplierPayments.findMany({

                where: {

                    ...baseWhere,

                    Status: "Pending",

                    ChequeDate: {
                        lt: start
                    }

                },


                include: {

                    Purchases: {
                        include: {
                            Suppliers: true
                        }
                    }

                }

            });





        const dueToday =
            await this.prisma.supplierPayments.findMany({

                where: {

                    ...baseWhere,

                    Status: "Pending",

                    ChequeDate: {
                        gte: start,
                        lt: end
                    }

                },


                include: {

                    Purchases: {
                        include: {
                            Suppliers: true
                        }
                    }

                }

            });





        const cleared =
            await this.prisma.supplierPayments.findMany({

                where: {

                    ...baseWhere,

                    Status: "Cleared"

                },


                include: {

                    Purchases: {
                        include: {
                            Suppliers: true
                        }
                    }

                }

            });

        const bounced =
            await this.prisma.supplierPayments.findMany({
                where: {
                    PaymentMethod: "Cheque",
                    Status: "Bounced"
                },
                include: {
                    Purchases: {
                        include: {
                            Suppliers: true
                        }
                    }
                }
            });


        return {


            summary: {

                total:
                    pending.length +
                    overdue.length +
                    dueToday.length +
                    cleared.length,


                pending: pending.length,

                overdue: overdue.length,

                dueToday: dueToday.length,

                cleared: cleared.length,
                bounced: bounced.length,

            },



            pending:
                this.formatChequeList(pending),


            overdue:
                this.formatChequeList(overdue),


            dueToday:
                this.formatChequeList(dueToday),


            cleared:
                this.formatClearedList(cleared),

            bounced: this.formatBouncedList(bounced),

        };

    }





    // =========================
    // PENDING CHEQUES
    // =========================


    async getPendingCheques() {
        const { start } = this.getDateRange();

        const result = await this.prisma.supplierPayments.findMany({
            where: {
                PaymentMethod: 'Cheque',
                Status: 'Pending',
            },
            orderBy: {
                ChequeDate: 'asc',
            },
            include: {
                Purchases: {
                    include: { Suppliers: true },
                },
                Suppliers: true,        // ✅ add
            },
        });

        return result.map((x) => ({
            Id: x.Id,
            supplierName:
                x.Suppliers?.Name ||
                x.Purchases?.Suppliers?.Name ||
                'Unknown',
            invoice: x.Purchases?.InvoiceNumber || null,
            Amount: x.Amount,
            ChequeNumber: x.ChequeNumber,
            ChequeDate: x.ChequeDate,
            PaidAt: x.PaidAt,
            daysLeft: x.ChequeDate
                ? Math.ceil(
                    (x.ChequeDate.getTime() - start.getTime()) /
                    (1000 * 60 * 60 * 24)
                )
                : null,
        }));
    }





    // =========================
    // OVERDUE CHEQUES
    // =========================


    async getOverdueCheques() {
        const { start } = this.getDateRange();

        const result = await this.prisma.supplierPayments.findMany({
            where: {
                PaymentMethod: 'Cheque',
                Status: 'Pending',
                ChequeDate: {
                    lt: start,
                },
            },
            include: {
                Purchases: {
                    include: { Suppliers: true },
                },
                Suppliers: true,        // ✅ add
            },
        });

        return result.map((x) => ({
            Id: x.Id,
            supplier:
                x.Suppliers?.Name ||
                x.Purchases?.Suppliers?.Name ||
                'Unknown',
            invoice: x.Purchases?.InvoiceNumber || null,   // ✅ add — advance rows have no invoice
            Amount: x.Amount,
            ChequeNumber: x.ChequeNumber,
            ChequeDate: x.ChequeDate,
            PaidAt: x.PaidAt,
        }));
    }





    // =========================
    // CALENDAR
    // =========================


    async getChequeCalendar() {


        return this.prisma.supplierPayments.findMany({

            where: {

                PaymentMethod: "Cheque"

            },


            select: {


                Id: true,

                Amount: true,

                ChequeDate: true,

                Status: true,

                ChequeNumber: true,

                PaidAt: true


            }

        });


    }





    private formatChequeList(data: any[]) {
        return data.map((x) => ({
            Id: x.Id,
            Amount: x.Amount,
            ChequeNumber: x.ChequeNumber,
            ChequeDate: x.ChequeDate,
            PaidAt: x.PaidAt,
            supplier:
                x.Suppliers?.Name ||
                x.Purchases?.Suppliers?.Name ||
                "Unknown",
            invoice: x.Purchases?.InvoiceNumber || null,
        }));
    }

    private formatClearedList(data: any[]) {
        return data.map((x) => ({
            Id: x.Id,
            Amount: x.Amount,
            ClearedAt: x.ClearedAt,
            ChequeNumber: x.ChequeNumber,
            ChequeDate: x.ChequeDate,
            PaidAt: x.PaidAt,
            supplier:
                x.Suppliers?.Name ||
                x.Purchases?.Suppliers?.Name ||
                "Unknown",
            invoice: x.Purchases?.InvoiceNumber || null,
        }));
    }

    private formatBouncedList(data: any[]) {
        return data.map((x) => ({
            Id: x.Id,
            Amount: x.Amount,
            ChequeNumber: x.ChequeNumber,
            ChequeDate: x.ChequeDate,
            ClearedAt: x.ClearedAt,
            PaidAt: x.PaidAt,
            Notes: x.Notes,
            supplier: x.Purchases.Suppliers.Name,
            invoice: x.Purchases.InvoiceNumber,
        }));
    }



}