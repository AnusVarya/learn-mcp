-- 0002: put the company in staging.flat_sales's primary key.
--
-- 0001 gave the sheet the key (row_no): the spreadsheet's row number. But
-- every company's sheet has a row 1, so once a second company's rows are
-- loaded (the seed script copies the demo company's sheet into yours), row_no
-- alone no longer identifies a row. Book lesson 19.7: the company goes in
-- every key. 0001 has already been applied, so the change goes in this new
-- file rather than an edit to 0001.

ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);
