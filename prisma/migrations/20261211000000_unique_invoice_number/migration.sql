-- Two sales must never share an invoice number.
-- Run this only when the table has no duplicate InvoiceNumber values.
CREATE UNIQUE INDEX "UQ_Sales_InvoiceNumber" ON "Sales"("InvoiceNumber");
