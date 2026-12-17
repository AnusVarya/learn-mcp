-- One membership per user per company. Better Auth's organization plugin
-- already avoids duplicates in its own code; this makes the database enforce
-- it too, so the per-request role lookup (organizationId + userId) can never
-- find two rows with different roles. It also serves that lookup as an index.
create unique index "member_organizationId_userId_uidx" on "member" ("organizationId", "userId");
