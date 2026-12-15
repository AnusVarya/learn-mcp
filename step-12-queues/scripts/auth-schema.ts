import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { authPlugins } from "../src/auth/plugins";

// Used only by `npm run auth:schema`, never by the Worker.
//
// The Better Auth CLI writes SQL by comparing the config with a live database.
// It can't reach a D1 binding from Node.js, so we give it an empty in-memory
// SQLite database (D1 is SQLite too): the result is the full schema as
// CREATE TABLE statements, written to scripts/auth-schema.sql. It goes there,
// not into migrations/, so rerunning it never overwrites a migration that D1
// has already applied. migrations/0001_better_auth.sql is its first output.
export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  // The OAuth provider checks at startup that its issuer, this URL, is valid.
  // Like `resource` below, its value changes rows, not the schema.
  baseURL: "http://localhost:8787",
  emailAndPassword: { enabled: true },
  plugins: authPlugins({
    // Any valid URL works here: it changes rows, not the schema.
    resource: "http://localhost:8787/mcp",
    // Generating the schema never fetches client metadata or runs sign-in
    // callbacks, so neither needs the real thing.
    fetchClientMetadataResource: () => {
      throw new Error("Not used when generating the schema");
    },
    db: undefined,
    ssoOperatorEmails: [],
  }),
});
