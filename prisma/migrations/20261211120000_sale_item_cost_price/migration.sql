-- Save the product cost on each sale line, so a later cost change does not
-- change the profit of an old sale. Old rows stay NULL and fall back to the
-- current product cost.
ALTER TABLE "SaleItems" ADD COLUMN "CostPrice" DECIMAL;
