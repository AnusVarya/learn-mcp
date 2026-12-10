import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { describeTarget } from "./migrations.ts";
import { DEMO_COMPANY } from "./seed-demo.ts";

// npm run db:sql -- <file.sql>
//
// Runs a SQL file one statement at a time against MIGRATE_DATABASE_URL (your
// dev branch, from .env) and prints each result, so you can predict a result,
// run it and compare. An error is printed and the run carries on, because
// some demos fail on purpose.
//
// It runs whatever the file says, so the demo files in db/demos/ wrap every
// change in BEGIN ... ROLLBACK: they show what would happen, then undo it.
// Don't point it at anything but a branch you experiment on.
//
// Statements are split at a semicolon that ends a line, which is enough for
// the demo files; a semicolon at the end of a line inside a string would break it.
//
// Row-level security (migration 0008) applies to the owner too, so the file
// runs as one company: the demo company, or the one you name after the file
// (npm run db:sql -- <file.sql> <orgId>). This is a script on a direct
// connection that ends when it does, so setting the company for the whole
// session is fine here; the Worker sets it per transaction (forTenant).

const file = process.argv[2];
const company = process.argv[3] ?? DEMO_COMPANY;
const connectionString = process.env.MIGRATE_DATABASE_URL;
if (!file || !connectionString) {
  console.error("Usage: npm run db:sql -- <file.sql>, with MIGRATE_DATABASE_URL set in .env.");
  process.exit(1);
}

const text = (await readFile(file, "utf8")).replaceAll("\r\n", "\n");
const chunks = text.split(/;[ \t]*\n/).map((chunk) => chunk.trim()).filter(Boolean);

const client = new Client({ connectionString });
client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
console.log(`Running ${file} on ${describeTarget(connectionString)} as company '${company}'\n`);
try {
  await client.connect();
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [company]);
} catch (error) {
  console.error(`Couldn't connect: ${(error as Error).message}`);
  process.exit(1);
}
try {
  for (const chunk of chunks) {
    // Comment lines before a statement are its explanation: print them as they are.
    const lines = chunk.split("\n");
    const comments = lines.filter((line) => line.trimStart().startsWith("--"));
    const sql = lines.filter((line) => !line.trimStart().startsWith("--")).join("\n").trim();
    if (comments.length > 0) console.log(comments.join("\n"));
    if (!sql) continue;
    console.log(`> ${sql.replace(/\s+/g, " ")}`);
    try {
      const result = await client.query(sql);
      if (result.rows.length > 0) console.table(result.rows);
      else console.log(`${result.command} ${result.rowCount ?? ""}`.trim());
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      console.log(`ERROR ${code ?? ""}: ${message}`);
    }
    console.log();
  }
} finally {
  // If the file stopped inside a transaction, nothing in it is kept.
  await client.query("ROLLBACK").catch(() => {});
  await client.end();
}
