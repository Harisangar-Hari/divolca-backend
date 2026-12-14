//src/dashboard/dashboard.service.ts
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';


@Injectable()
export class DashboardService {


    constructor(
        private prisma: PrismaService
    ) { }



    // A sale is test data when its customer is a test customer, or when any
    // line holds a test product. The dashboard must not count test data.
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

    // =====================
    // STATS
    // =====================

    // The start of today in the shop's time zone, as a real UTC instant.
    // The server can run in UTC while the shop is in Asia/Colombo.
    private startOfToday(): Date {
        const timeZone = process.env.APP_TIME_ZONE || 'Asia/Colombo';
        const now = new Date();
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(now);
        const part = (type: string) =>
            parts.find((p) => p.type === type)?.value || '0';
        const year = Number(part('year'));
        const month = Number(part('month'));
        const day = Number(part('day'));

        const zoneName = new Intl.DateTimeFormat('en-US', {
            timeZone,
            timeZoneName: 'longOffset',
        })
            .formatToParts(now)
            .find((p) => p.type === 'timeZoneName')?.value;
        const offset = (zoneName || '').match(/GMT([+-])(\d{2}):(\d{2})/);
        const offsetMinutes = offset
            ? (offset[1] === '-' ? -1 : 1) *
              (Number(offset[2]) * 60 + Number(offset[3]))
            : 0;

        return new Date(
            Date.UTC(year, month - 1, day) - offsetMinutes * 60 * 1000
        );
    }

    async getStats() {


        const today = this.startOfToday();



        const totalProducts =
            await this.prisma.products.count({
                where: { IsTestProduct: false }
            });



        const totalCategories =
            await this.prisma.categories.count();



        // 0 is a normal sale and 3 is a completed sale. 1 and 2 are
        // returned sales and 4 is cancelled, so they are not revenue here.
        const completedSales =
            await this.prisma.sales.findMany({

                where: {
                    Status: { in: [0, 3] },
                    ...this.notTestSales()
                }

            });



        const todayCompletedSales =
            completedSales.filter(
                sale =>
                    sale.CreatedAt >= today
            );



        const todaySales =
            todayCompletedSales.reduce(
                (sum, sale) =>
                    sum + Number(sale.TotalAmount),
                0
            );



        const totalRevenue =
            completedSales.reduce(
                (sum, sale) =>
                    sum + Number(sale.TotalAmount),
                0
            );



        const todayOrders =
            todayCompletedSales.length;



        const avgOrderValue =
            todayOrders > 0
                ?
                todaySales / todayOrders
                :
                0;



        // StockQty <= ReorderLevel
        const products =
            await this.prisma.products.findMany({

                where: { IsTestProduct: false },

                select: {
                    StockQty: true,
                    ReorderLevel: true
                }

            });



        const lowStockItems =
            products.filter(
                p =>
                    p.StockQty <= p.ReorderLevel
            ).length;



        const outOfStockItems =
            await this.prisma.products.count({

                where: {
                    StockQty: 0,
                    IsTestProduct: false
                }

            });



        return {

            totalProducts,

            totalCategories,

            todaySales,

            lowStockItems,

            totalRevenue,

            todayOrders,

            avgOrderValue,

            outOfStockItems

        };

    }



    // =====================
    // SALES TREND
    // =====================


    async getSalesTrend() {


        const sales =
            await this.prisma.sales.findMany({

                                where: {

                    Status: { notIn: [2, 4] },

                    ...this.notTestSales(),

                    CreatedAt: {
                        gte:
                            new Date(
                                this.startOfToday().getTime() -
                                6 *
                                24 *
                                60 *
                                60 *
                                1000
                            )
                    }
                }

            });



        const result: {
            day: string;
            sales: number;
        }[] = [];



        for (let i = 6; i >= 0; i--) {


            const date = new Date(
                this.startOfToday().getTime() -
                i * 24 * 60 * 60 * 1000
            );



            const total =
                sales
                    .filter(
                        sale =>
                            sale.CreatedAt >= date &&
                            sale.CreatedAt <
                                new Date(
                                    date.getTime() + 24 * 60 * 60 * 1000
                                )
                    )
                    .reduce(
                        (sum, sale) =>
                            sum + Number(sale.TotalAmount),
                        0
                    );



            result.push({

                day:
                    date.toLocaleDateString(
                        'en-US',
                        {
                            weekday: 'short',
                            timeZone:
                                process.env.APP_TIME_ZONE ||
                                'Asia/Colombo'
                        }
                    ),

                sales: total

            });


        }



        return result;

    }



    // =====================
    // TOP PRODUCTS
    // =====================


    async getTopProducts() {


        const items =
            await this.prisma.saleItems.findMany({

                where: {
                    Products: { IsTestProduct: false },
                    Sales: {
                        Status: { notIn: [2, 4] },
                        ...this.notTestSales()
                    }
                },

                include: {
                    Products: true
                }

            });



        const map =
            new Map<
                string,
                {
                    name: string;
                    quantity: number;
                    revenue: number;
                }
            >();



        for (const item of items) {


            const name =
                item.Products.Name;



            if (!map.has(name)) {


                map.set(
                    name,
                    {
                        name,
                        quantity: 0,
                        revenue: 0
                    }
                );

            }



            const product =
                map.get(name)!;



            product.quantity += item.Quantity;

            product.revenue += Number(item.Total);

        }



        return Array.from(
            map.values()
        )
            .sort(
                (a, b) =>
                    b.quantity - a.quantity
            )
            .slice(0, 5);


    }



    // =====================
    // LOW STOCK PRODUCTS
    // =====================


    async getLowStockProducts() {


        const products =
            await this.prisma.products.findMany({

                where: { IsTestProduct: false },

                select: {

                    Id: true,

                    Name: true,

                    StockQty: true,

                    ReorderLevel: true

                },

                orderBy: {
                    StockQty: 'asc'
                }

            });



        return products.filter(
            p =>
                p.StockQty <= p.ReorderLevel
        );


    }


}