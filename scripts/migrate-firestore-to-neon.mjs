import fs from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { getDb } from "../lib/firebase-admin.js";

const { Client } = pg;

function toIso(val) {
  if (!val) return new Date().toISOString();
  if (typeof val?.toDate === "function") return val.toDate().toISOString();
  const d = new Date(val);
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function normalizeJsonValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof val?.toDate === "function") return val.toDate().toISOString();
  if (Array.isArray(val)) return val.map(normalizeJsonValue);
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = normalizeJsonValue(v);
    }
    return out;
  }
  return val;
}

const connectionString = (process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || "").trim();
if (!connectionString) {
  console.error("[Migrate] DATABASE_URL_UNPOOLED or DATABASE_URL is required.");
  process.exit(1);
}

const db = getDb();
if (!db) {
  console.error("[Migrate] Firestore is not configured; cannot read source data.");
  process.exit(1);
}

const schemaSql = await fs.readFile(path.join(process.cwd(), "db", "schema.sql"), "utf-8");
const client = new Client({ connectionString });

try {
  await client.connect();
  await client.query(schemaSql);

  const userRefs = await db.collection("diablo_users").listDocuments();
  const numericUids = userRefs.map((d) => String(d.id)).filter((id) => /^\d+$/.test(id));
  console.log("[Migrate] Source numeric Telegram UIDs:", numericUids);

  const summary = [];

  for (const uid of numericUids) {
    const userRef = db.collection("diablo_users").doc(uid);
    const [profileSnap, txSnap, advSnap] = await Promise.all([
      userRef.collection("config").doc("profile").get(),
      userRef.collection("transactions").get(),
      userRef.collection("advisor_history").get(),
    ]);

    const rawProfile = profileSnap.exists ? normalizeJsonValue(profileSnap.data()) : {};

    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO user_profiles (user_id, profile, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET profile = EXCLUDED.profile, updated_at = NOW()`,
        [uid, JSON.stringify(rawProfile)]
      );

      for (const doc of txSnap.docs) {
        const d = normalizeJsonValue(doc.data()) || {};
        const type = String(d.type || "expense").toLowerCase() === "income" ? "income" : "expense";
        const amount = Math.max(0, Math.min(1e12, Math.round(Number(d.amount) || 0)));
        const category = String(d.category || (type === "income" ? "Pemasukan" : "Lainnya")).trim().slice(0, 40);
        const intent = String(d.intent || (type === "income" ? "INCOME" : "WANT")).toUpperCase();
        await client.query(
          `INSERT INTO transactions (
             id, user_id, type, amount, item, category, intent,
             wallet_id, wallet_name, payment_method, notes, source, time_known, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz)
           ON CONFLICT (user_id, id) DO UPDATE SET
             type = EXCLUDED.type,
             amount = EXCLUDED.amount,
             item = EXCLUDED.item,
             category = EXCLUDED.category,
             intent = EXCLUDED.intent,
             wallet_id = EXCLUDED.wallet_id,
             wallet_name = EXCLUDED.wallet_name,
             payment_method = EXCLUDED.payment_method,
             notes = EXCLUDED.notes,
             source = EXCLUDED.source,
             time_known = EXCLUDED.time_known,
             created_at = EXCLUDED.created_at`,
          [
            String(doc.id),
            uid,
            type,
            amount,
            String(d.item || "").slice(0, 80),
            category,
            intent,
            String(d.walletId || "").trim().slice(0, 40),
            String(d.walletName || "").trim().slice(0, 60),
            String(d.paymentMethod || d.walletName || "QRIS").trim().slice(0, 30),
            String(d.notes || "").trim().slice(0, 200),
            String(d.source || "telegram"),
            d.timeKnown !== false,
            toIso(d.createdAt),
          ]
        );
      }

      for (const doc of advSnap.docs) {
        const d = normalizeJsonValue(doc.data()) || {};
        await client.query(
          `INSERT INTO advisor_history (id, user_id, question, reply, verdict, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
           ON CONFLICT (user_id, id) DO UPDATE SET
             question = EXCLUDED.question,
             reply = EXCLUDED.reply,
             verdict = EXCLUDED.verdict,
             created_at = EXCLUDED.created_at`,
          [
            String(doc.id),
            uid,
            String(d.question || ""),
            String(d.reply || ""),
            String(d.verdict || ""),
            toIso(d.createdAt),
          ]
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }

    summary.push({
      uid,
      sourceProfiles: profileSnap.exists ? 1 : 0,
      sourceTransactions: txSnap.size,
      sourceAdvisorHistory: advSnap.size,
    });
  }

  const verify = await client.query(`
    SELECT
      p.user_id,
      COALESCE(p.profile->>'ownerName', '') AS owner_name,
      (SELECT COUNT(*)::int FROM transactions t WHERE t.user_id = p.user_id) AS neon_transactions,
      (SELECT COUNT(*)::int FROM advisor_history a WHERE a.user_id = p.user_id) AS neon_advisor_history
    FROM user_profiles p
    ORDER BY p.user_id
  `);

  console.log("[Migrate] Source summary:", summary);
  console.log("[Migrate] Neon Postgres verified counts:", verify.rows);
} finally {
  await client.end().catch(() => {});
}
