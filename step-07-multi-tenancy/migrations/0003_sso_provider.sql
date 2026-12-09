-- Step 7: the SSO plugin's table (src/auth/plugins.ts, TENANCY.md section 9).
-- One row per company identity provider. organizationId links it to the
-- company its staff are added to. Generated with `npm run auth:schema` and
-- copied from the difference with scripts/auth-schema.sql.
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);
