//src/expense/expense.service.ts
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CashLedgerService } from '../cash-ledger/cash-ledger.service';
import { CreateExpenseDto } from './dto/create-expense.dto';


@Injectable()
export class ExpenseService {


    constructor(

        private prisma: PrismaService,

        private cashLedger: CashLedgerService

    ) { }



    // CREATE EXPENSE

    async create(dto: CreateExpenseDto) {


        // The expense and its cash entry are one record. If the cash entry
        // fails, the expense must not stay in the database alone.
        return await this.prisma.$transaction(

            async (tx) => {

                const expense = await tx.expenses.create({

                    data: {

                        Id: crypto.randomUUID(),

                        Title: dto.title,

                        Amount: dto.amount,

                        Category: dto.category,

                        Notes: dto.notes,

                        ExpenseDate: new Date()

                    }

                });



                // CASH LEDGER OUT

                await this.cashLedger.add(

                    "OUT",

                    dto.amount,

                    "EXPENSE",

                    expense.Id,

                    dto.title,

                    tx

                );



                return expense;

            }

        );

    }




    // GET ALL EXPENSES


    async findAll() {

        return await this.prisma.expenses.findMany({

            orderBy: {

                ExpenseDate: 'desc'

            }

        });

    }


}
