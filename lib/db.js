import pg from "pg";
import { attachDatabasePool } from "@vercel/functions";

const { Pool } = pg;

const GLOBAL_POOL_KEY = "__diabloPgPool";

export function isNeonConfigured() {
  if (process.env.DIABLO_USE_LOCAL_STORE === "1") return false;
  return Boolean((process.env.DATABASE_URL || "").trim());
}

/**
 * Lazily return a cached node-postgres Pool bound to Vercel Fluid compute lifecycle.
 * Returns null when DIABLO_USE_LOCAL_STORE === "1" or DATABASE_URL is unset.
 */
export function getPgPool() {
  if (!isNeonConfigured()) return null;

  const url = process.env.DATABASE_URL.trim();
  const cached = globalThis[GLOBAL_POOL_KEY];
  if (cached && cached.url === url && cached.pool) {
    return cached.pool;
  }

  if (cached?.pool) {
    cached.pool.end().catch(() => {});
  }

  const pool = new Pool({
    connectionString: url,
    max: 5,
    idleTimeoutMillis: 10000,
  });

  pool.on("error", (err) => {
    console.error("[Neon Postgres] Idle pool client error:", err.message);
  });

  attachDatabasePool(pool);
  globalThis[GLOBAL_POOL_KEY] = { url, pool };
  return pool;
}

export async function closePgPool() {
  const cached = globalThis[GLOBAL_POOL_KEY];
  if (cached?.pool) {
    globalThis[GLOBAL_POOL_KEY] = null;
    await cached.pool.end().catch(() => {});
  }
}
