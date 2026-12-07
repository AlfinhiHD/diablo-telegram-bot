import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;

const connectionString = (process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || "").trim();
if (!connectionString) {
  console.error("[DB Migrate] DATABASE_URL_UNPOOLED or DATABASE_URL is required.");
  process.exit(1);
}

const schemaPath = path.join(process.cwd(), "db", "schema.sql");
const sql = await fs.readFile(schemaPath, "utf-8");

const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query(sql);
  const res = await client.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  console.log("[DB Migrate] Applied schema.sql. Tables:", res.rows.map((r) => r.tablename));
} finally {
  await client.end().catch(() => {});
}
