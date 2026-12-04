-- Cheques removed from the credit/supplier cheque reports, with a reason.
-- Payment rows are never deleted here: this only hides them from the reports.
CREATE TABLE "ChequeReportExclusions" (
    "Id" UUID NOT NULL,
    "ReportType" TEXT NOT NULL,
    "ChequeKey" TEXT NOT NULL,
    "ChequeNumber" TEXT NOT NULL,
    "PartyName" TEXT NOT NULL,
    "ChequeDate" TIMESTAMPTZ(6) NOT NULL,
    "Amount" DECIMAL NOT NULL,
    "Status" TEXT NOT NULL,
    "Reason" TEXT NOT NULL,
    "ExcludedBy" TEXT,
    "ExcludedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_ChequeReportExclusions" PRIMARY KEY ("Id")
);

CREATE UNIQUE INDEX "UQ_ChequeReportExclusions_ReportType_ChequeKey"
    ON "ChequeReportExclusions"("ReportType", "ChequeKey");
CREATE INDEX "IX_ChequeReportExclusions_ReportType"
    ON "ChequeReportExclusions"("ReportType");
