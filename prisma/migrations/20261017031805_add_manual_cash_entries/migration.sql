-- CreateTable
CREATE TABLE "ManualCashEntries" (
    "Id" UUID NOT NULL,
    "Date" TIMESTAMPTZ(6) NOT NULL,
    "Type" TEXT NOT NULL,
    "Amount" DECIMAL NOT NULL,
    "Category" TEXT NOT NULL,
    "Description" TEXT NOT NULL,
    "CreatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_ManualCashEntries" PRIMARY KEY ("Id")
);

-- CreateIndex
CREATE INDEX "IX_ManualCashEntries_Date" ON "ManualCashEntries"("Date");

-- CreateIndex
CREATE INDEX "IX_ManualCashEntries_Type" ON "ManualCashEntries"("Type");

-- CreateIndex
CREATE INDEX "IX_ManualCashEntries_Category" ON "ManualCashEntries"("Category");
