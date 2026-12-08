import { AsyncLocalStorage } from "node:async_hooks";
import { NextResponse } from "next/server.js";
import {
  getUserProfile,
  saveUserProfile,
  getTransactions,
  getTransactionById,
  addTransaction,
  updateTransaction,
  deleteTransaction,
  findTransaction,
  editTransactionAmount,
  changeTransactionWallet,
  undoLastTransaction,
  clearUserData,
  computeAnalytics,
  addAdvisorHistory,
  addToPot,
  findSavingsPot,
  createLoginToken,
  resolveWallet,
  adjustWalletBalance,
  transferBetweenWallets,
  computeAuditDiff,
  applyAuditBalances,
  findFixedCost,
  markFixedCostPaid,
  addDebt,
  upsertDebt,
  deleteDebt,
  findOpenDebt,
  updateDebt,
  adjustDebtAmount,
  simplifyDebts,
  snoozeDebt,
  addInstallment,
  updateInstallment,
  deleteInstallment,
  findOpenInstallment,
  recordInstallmentPayment,
  addWishlist,
  findOpenWishlist,
  updateWishlist,
  buyWishlist,
  deleteWishlist,
  executePaydayStep,
  computePeriodReport,
  getPreviousPeriodKey,
  buildPeriodTelegramReport,
  appendChatHistory,
} from "../../../../lib/store.js";
import {
  analyzeUserMessage,
  parseReceiptImage,
  askFinancialAdvisor,
  parseNaturalDate,
  hasTimeHint,
  applyTimeReplyToPendingItems,
  applyWalletReplyToPendingItems,
  detectExplicitWalletId,
  cleanItemName,
} from "../../../../lib/diablo-ai.js";
import { buildReminderTelegramMessage, buildPaydayChecklistTelegramMessage } from "../../../../lib/reminders-tg.js";
import { isAllowedUser, appUrl } from "../../../../lib/auth.js";
import { formatRupiah, toWibParts, fromWib, startOfWibDay, parseAmount } from "../../../../lib/format.js";
import { getConfig } from "../../../../lib/bundled-config.js";
import { getAgentMeta } from "../../../../lib/agent-persona.js";

const replyLogStorage = new AsyncLocalStorage();
const PENDING_TTL_MS = 30 * 60_000;

function isPendingFresh(pending) {
  if (!pending?.createdAt) return true;
  const ts = new Date(pending.createdAt).getTime();
  return !isNaN(ts) && Date.now() - ts <= PENDING_TTL_MS;
}

export const maxDuration = 30;

const BOT_TOKEN = getConfig("TELEGRAM_BOT_TOKEN") || process.env.TELEGRAM_BOT_TOKEN || "";

let commandsSynced = false;
async function ensureBotCommands(token) {
  if (commandsSynced || !token) return;
  commandsSynced = true;
  try {
    await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commands: [
          { command: "start", description: "Panduan & ringkasan pundi-pundi" },
          { command: "saldo", description: "💳 Cek saldo semua sumber dana & surplus" },
          { command: "rekap", description: "📜 Status sisa budget & hari ini" },
          { command: "reminder", description: "🔔 Tagihan jatuh tempo & utang macet" },
          { command: "utang", description: "🧾 Cek catatan utang & piutang" },
          { command: "analisis", description: "📊 Laporan boros & kesehatan pundi" },
          { command: "laporan", description: "📑 Laporan periode bulanan & sheet" },
          { command: "gajian", description: "💸 Checklist bagi gaji (transfer & tagihan)" },
          { command: "wishlist", description: "🛍️ Daftar, tambah & beli wishlist" },
          { command: "dashboard", description: "🔑 Buka Web Dashboard Diablo" },
          { command: "nabung", description: "💰 Setor tabungan: /nabung <pos> <nominal>" },
          { command: "undo", description: "↩️ Batalkan transaksi terakhir" },
          { command: "id", description: "🆔 Cek Telegram User ID" },
        ],
      }),
    });
  } catch (err) {
    console.warn("[Telegram] Failed to sync commands:", err.message);
  }
}

async function sendTelegramMessage(chatId, text, threadId = null, replyMarkup = null) {
  const logBucket = replyLogStorage.getStore();
  if (Array.isArray(logBucket) && text) {
    logBucket.push(String(text));
  }
  const token = BOT_TOKEN;
  if (!token) return false;

  if (replyMarkup?.inline_keyboard) {
    for (const row of replyMarkup.inline_keyboard) {
      for (const btn of row) {
        if (btn.url && !btn.url.startsWith("https://")) {
          const pathOnly = btn.url.startsWith("http://localhost:3000") ? btn.url.replace("http://localhost:3000", "") : btn.url;
          btn.url = "https://diablo-telegram-bot.vercel.app" + (pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`);
        }
      }
    }
  }

  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "Markdown",
  };
  if (threadId) payload.message_thread_id = threadId;
  if (replyMarkup) payload.reply_markup = replyMarkup;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      console.error("[Telegram] Send error with markup/markdown:", errJson);
      const fallbackPayload = {
        chat_id: chatId,
        text: text.replace(/[*_`]/g, ""),
      };
      if (threadId) fallbackPayload.message_thread_id = threadId;
      if (replyMarkup) fallbackPayload.reply_markup = replyMarkup;
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fallbackPayload),
      });
    }
    return true;
  } catch (err) {
    console.error("[Telegram] Network send error:", err.message);
    return false;
  }
}

async function fetchTelegramPhotoBase64(fileId) {
  const token = BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN belum diset.");

  const infoRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
  const info = await infoRes.json();
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error("Gagal mengambil lokasi file dari Telegram.");

  const fileRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  const buffer = Buffer.from(await fileRes.arrayBuffer());
  return buffer.toString("base64");
}

function parseNominalString(str, unitStr = "") {
  const rawStr = String(str).trim();
  const unit = (unitStr || "").toLowerCase().trim();
  let num = 0;

  if (unit === "jt" || unit === "juta") {
    const decStr = rawStr.replace(",", ".");
    num = parseFloat(decStr) * 1_000_000;
  } else if (unit === "rb" || unit === "ribu" || unit === "k") {
    const decStr = rawStr.replace(",", ".");
    num = parseFloat(decStr) * 1_000;
  } else {
    num = parseFloat(rawStr.replace(/\./g, "").replace(",", "."));
  }

  if (isNaN(num)) return 0;
  return Math.round(num);
}

function parseMultiPockets(text) {
  const lines = text.split(/\r?\n/);
  const pockets = [];
  let currentGroup = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const headerMatch = trimmed.match(/^(?:uang\s+di\s+|di\s+)?([a-zA-Z0-9\s]+)\s*:\s*$/i);
    if (headerMatch) {
      currentGroup = headerMatch[1].replace(/^(?:uang\s+di\s+|di\s+)/i, "").trim();
      continue;
    }

    const m = trimmed.match(/^[-*•]?\s*(?:([^:\d]+?)\s*:\s*)?([\d.,]+)\s*(jt|juta|rb|ribu|k)\b/i);
    if (m && m[2]) {
      let name = (m[1] || "").trim();
      if (!name && currentGroup) {
        name = currentGroup;
      } else if (name && currentGroup && !name.toLowerCase().includes(currentGroup.toLowerCase())) {
        name = currentGroup + " - " + name;
      }
      if (!name) name = "Kantong";

      const amt = parseNominalString(m[2], m[3]);
      if (amt > 0) {
        pockets.push({ name, amount: amt });
      }
    }
  }
  return pockets;
}

function hasExpenseNominal(str) {
  const cleaned = String(str || "")
    .replace(/(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?/gi, " ")
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, " ")
    .replace(/\b(?:[01]?\d|2[0-3])\.[0-5]\d\s*(?:wib|wita|wit)?\b/gi, " ");
  return (
    /(?:rp\.?\s*)?\b\d+(?:[.,]\d+)?\s*(?:k|rb|ribu|jt|juta)\b/i.test(cleaned) ||
    /(?:rp\.?\s*)\d+/i.test(cleaned) ||
    /\b\d{1,3}(?:[.,]\d{3})+\b/.test(cleaned) ||
    /\b\d{4,9}\b/.test(cleaned) ||
    /\b(?:setengah\s+juta|stengah\s+juta|stgh\s+jt|stgh\s+juta|sejuta|satu\s+juta|gocap|noban|ceban|goceng|seceng|seribu|gopek)\b/i.test(cleaned)
  );
}

function formatWibClock(d) {
  const p = toWibParts(d);
  return `${String(p.hour).padStart(2, "0")}.${String(p.minute).padStart(2, "0")}`;
}

function formatCompactRp(n) {
  const abs = Math.abs(Math.round(Number(n) || 0));
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(abs % 1_000_000 === 0 ? 0 : 2).replace(/\.?0+$/, "").replace(".", ",")}jt`;
  if (abs >= 1_000) return `${sign}${Math.round(abs / 1_000)}rb`;
  return `${sign}${abs}`;
}

function walletEmoji(w) {
  if (!w) return "💳";
  if (w.locked || w.role === "emergency") return "🔒";
  if (w.role === "credit") return w.balance < 0 ? "🧾" : "✨";
  const id = String(w.id || "").toLowerCase();
  if (id.includes("cash")) return "💵";
  if (id.includes("shopeepay")) return "🟠";
  if (id.includes("booster")) return "⚡";
  if (id.includes("saqu")) return "🏦";
  return "💳";
}

const MSG_DIVIDER = "──────────────";

function capitalizeFirst(str) {
  const s = String(str || "").trim();
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatIntentLabel(intent) {
  const key = String(intent || "").toUpperCase();
  const map = { NEED: "Need", WANT: "Want", GIFT: "Gift", ASSET: "Asset" };
  return map[key] || "";
}

function normalizeAssistantNote(note) {
  return String(note || "")
    .trim()
    .replace(/\*\*(.+?)\*\*/g, "*$1*");
}

async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!BOT_TOKEN || !callbackQueryId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
    });
  } catch {}
}

async function clearInlineKeyboard(chatId, messageId) {
  if (!BOT_TOKEN || !chatId || !messageId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageReplyMarkup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
    });
  } catch {}
}

async function sendPendingPastExpensePrompt(chatId, threadId, items, userCall = "Tuan") {
  const dayKeys = [
    ...new Set(
      items.map((it) =>
        new Date(it?.createdAt || Date.now()).toLocaleDateString("id-ID", {
          weekday: "long",
          day: "numeric",
          month: "short",
          timeZone: "Asia/Jakarta",
        })
      )
    ),
  ];
  const dateSubtitle = dayKeys.length === 1 ? dayKeys[0] : "Tanggal lampau";

  const itemLines = items.map((s) => {
    const isInc = s.type === "income";
    const icon = isInc ? "💚" : "🔻";
    const amtStr = isInc ? `*+${formatRupiah(s.amount)}*` : `*${formatRupiah(s.amount)}*`;
    const dStr = new Date(s?.createdAt || Date.now()).toLocaleDateString("id-ID", {
      weekday: "short",
      day: "numeric",
      month: "short",
      timeZone: "Asia/Jakarta",
    });
    const dateBit = dayKeys.length > 1 ? dStr : "";
    const timeBit = s.timeKnown !== false ? `${formatWibClock(s.createdAt)} WIB` : "_belum ada jam_";
    const intentLabel = isInc ? "" : formatIntentLabel(s.intent);
    const meta = [s.category, intentLabel, dateBit, timeBit].filter(Boolean).join(" • ");
    return `${icon} ${capitalizeFirst(s.item)} — ${amtStr}\n↳ ${meta}`;
  });

  const promptMsg =
    `⏳ *Jam transaksinya kapan, ${userCall}?*\n` +
    `🗓 ${dateSubtitle}\n\n` +
    `${itemLines.join("\n")}\n\n` +
    `Pilih waktu di bawah atau balas jamnya (misal: \`malem\`, \`jam 20.00\`).`;

  const markup = {
    inline_keyboard: [
      [
        { text: "🌅 Pagi (08.30)", callback_data: "past_time:08:30" },
        { text: "☀️ Siang (12.30)", callback_data: "past_time:12:30" },
      ],
      [
        { text: "🌇 Sore (16.30)", callback_data: "past_time:16:30" },
        { text: "🌙 Malam (20.30)", callback_data: "past_time:20:30" },
      ],
      [{ text: "❌ Batal Catat", callback_data: "past_time:cancel" }],
    ],
  };

  await sendTelegramMessage(chatId, promptMsg, threadId, markup);
}

/** Tampilkan tombol pilihan sumber/tujuan dana di bawah pesan laporan! */
async function sendWalletSelectionPrompt(chatId, threadId, items, profile, extraLabel = "") {
  const { call: userCall } = getAgentMeta(profile);
  const missingItems = items.filter((it) => !it.walletId);
  const targetItems = missingItems.length > 0 ? missingItems : items;
  const allIncome = targetItems.every((it) => it.type === "income");
  const allExpense = targetItems.every((it) => (it.type || "expense") !== "income");
  // Untuk pemasukan jangan tawarkan SPayLater; untuk pengeluaran tampilkan semua dompet tidak terkunci termasuk SPayLater
  const activeWallets = (profile?.wallets || []).filter(
    (w) => !w.locked && (!allIncome || w.role !== "credit")
  );

  const header = extraLabel
    ? extraLabel
    : allIncome
      ? `💰 *Masuk ke dana yang mana, ${userCall}?*`
      : allExpense
        ? `💳 *Pakai sumber dana yang mana, ${userCall}?*`
        : `💳 *Pilih sumber/tujuan dana, ${userCall}:*`;

  const hasAnyAssigned = items.some((x) => Boolean(x.walletId || x.walletName));
  const itemLines = items.map((s) => {
    const isInc = s.type === "income";
    const icon = isInc ? "💚" : "🔻";
    const amtStr = isInc ? `*+${formatRupiah(s.amount)}*` : `*${formatRupiah(s.amount)}*`;
    const wName = s.walletName || (s.walletId ? resolveWallet(profile, s.walletId)?.name || s.walletId : "");
    const metaParts = [s.category];
    if (wName) {
      metaParts.push(`${wName} ✅`);
    } else if (hasAnyAssigned) {
      metaParts.push("⏳ pilih dana");
    }
    return `${icon} ${capitalizeFirst(s.item)} — ${amtStr}\n↳ ${metaParts.join(" • ")}`;
  });

  const rows = [];
  for (let i = 0; i < activeWallets.length; i += 2) {
    const chunk = activeWallets.slice(i, i + 2);
    rows.push(
      chunk.map((w) => ({
        text: `${walletEmoji(w)} ${w.name} (${formatCompactRp(w.balance)})`,
        callback_data: `pick_wallet:${w.id}`,
      }))
    );
  }
  rows.push([{ text: "❌ Batal", callback_data: "pick_wallet:cancel" }]);

  const hintText =
    targetItems.length > 1
      ? `Pilih tombol di bawah (untuk semua), atau balas per item (misal: \`laundry cash, hokben saqu\`).`
      : allIncome
        ? `Pilih tombol di bawah, atau balas nama dananya (misal: \`bni\`, \`cash\`, \`saqu\`, \`shopeepay\`).`
        : `Pilih tombol di bawah, atau balas nama dananya (misal: \`bni\`, \`cash\`, \`saqu\`, \`spaylater\`).`;

  const msg =
    `${header}\n\n` +
    `${itemLines.join("\n")}\n\n` +
    hintText;

  await sendTelegramMessage(chatId, msg, threadId, { inline_keyboard: rows });
}

/** Tampilkan tombol pilih dompet asal/tujuan untuk satu atau beberapa transfer. */
async function sendTransferWalletPrompt(chatId, threadId, pendingTransfers, profile, pendingItems = []) {
  const { call: userCall } = getAgentMeta(profile);
  const missingSide = pendingTransfers.every((t) => !t.fromWalletId) ? "from" : "to";
  const excludedIds = new Set(
    pendingTransfers.map((t) => (missingSide === "from" ? t.toWalletId : t.fromWalletId)).filter(Boolean)
  );
  const unlocked = (profile?.wallets || []).filter((w) => !w.locked);
  let activeWallets =
    missingSide === "from"
      ? unlocked.filter((w) => w.role !== "credit" && !excludedIds.has(w.id))
      : unlocked.filter((w) => !excludedIds.has(w.id));
  if (activeWallets.length === 0) {
    activeWallets = missingSide === "from" ? unlocked.filter((w) => w.role !== "credit") : unlocked;
  }

  const walletName = (id) => {
    const w = (profile?.wallets || []).find((x) => x.id === id);
    return w ? `${walletEmoji(w)} *${w.name}*` : `_${id}_`;
  };

  const transferLines = pendingTransfers.map((tr) => {
    const fromLabel = tr.fromWalletId ? walletName(tr.fromWalletId) : "_(pilih asal)_";
    const toLabel = tr.toWalletId ? walletName(tr.toWalletId) : "_(pilih tujuan)_";
    return `🔁 ${fromLabel} → ${toLabel}\n↳ *${formatRupiah(tr.amount)}*${tr.note ? ` • ${tr.note}` : ""}`;
  });

  const itemLines = (pendingItems || []).map((s) => {
    const isInc = s.type === "income";
    const icon = isInc ? "💚" : "🔻";
    const amtStr = isInc ? `*+${formatRupiah(s.amount)}*` : `*${formatRupiah(s.amount)}*`;
    const meta = [s.category, s.walletName].filter(Boolean).join(" • ");
    return `${icon} ${capitalizeFirst(s.item)} — ${amtStr}\n↳ ${meta}`;
  });

  const header =
    missingSide === "from"
      ? `🏦 *Transfer dari sumber dana mana, ${userCall}?*`
      : `🏦 *Masuk ke dompet tujuan mana, ${userCall}?*`;

  const rows = [];
  for (let i = 0; i < activeWallets.length; i += 2) {
    const chunk = activeWallets.slice(i, i + 2);
    rows.push(
      chunk.map((w) => ({
        text: `${walletEmoji(w)} ${w.name} (${formatCompactRp(w.balance)})`,
        callback_data: `pick_wallet:${w.id}`,
      }))
    );
  }
  rows.push([{ text: "❌ Batal", callback_data: "pick_wallet:cancel" }]);

  const msg =
    `${header}\n\n` +
    `${[...transferLines, ...itemLines].join("\n")}\n\n` +
    `Pilih tombol di bawah, atau balas nama dananya (misal: \`saqu\`, \`bni\`, \`cash\`).`;

  await sendTelegramMessage(chatId, msg, threadId, { inline_keyboard: rows });
}

async function executeAndConfirmTransfers(userId, chatId, threadId, transfers, { clearPending = false } = {}) {
  const succeeded = [];
  const errors = [];
  const affectedIds = [];
  let latestProfile = null;

  for (const tr of transfers) {
    const result = await transferBetweenWallets(userId, tr.fromWalletId, tr.toWalletId, tr.amount);
    if (result.error) {
      errors.push(result.error);
      continue;
    }
    latestProfile = result.profile;
    succeeded.push({ ...result, note: tr.note || "" });
    if (!affectedIds.includes(result.fromWallet.id)) affectedIds.push(result.fromWallet.id);
    if (!affectedIds.includes(result.toWallet.id)) affectedIds.push(result.toWallet.id);
  }

  if (clearPending) {
    latestProfile = await saveUserProfile(userId, { pendingWalletSelection: null });
  }

  if (succeeded.length === 0) {
    await sendTelegramMessage(chatId, `Maaf Tuan, pindah dana gagal: ${errors[0] || "data transfer tidak valid."}`, threadId);
    return { succeeded, errors, profile: latestProfile };
  }

  let reply;
  if (succeeded.length === 1 && errors.length === 0) {
    const r = succeeded[0];
    const isPaylaterPayoff = r.toWallet.role === "credit";
    reply =
      `${isPaylaterPayoff ? "✅ *Tagihan PayLater Dibayar*" : "🔁 *Pindah Dana Berhasil*"}\n\n` +
      `${walletEmoji(r.fromWallet)} ${r.fromWallet.name} → ${walletEmoji(r.toWallet)} ${r.toWallet.name}\n` +
      `Nominal: *${formatRupiah(r.amount)}*` +
      (r.note ? `\nCatatan: ${r.note}` : "") +
      `\n\n${MSG_DIVIDER}\n` +
      `${walletEmoji(r.fromWallet)} Saldo ${r.fromWallet.name}: *${formatRupiah(r.fromWallet.balance)}*\n` +
      `${walletEmoji(r.toWallet)} Saldo ${r.toWallet.name}: *${formatRupiah(r.toWallet.balance)}*`;
  } else {
    const transferLines = succeeded.map(
      (r) =>
        `🔁 ${walletEmoji(r.fromWallet)} ${r.fromWallet.name} → ${walletEmoji(r.toWallet)} ${r.toWallet.name} — *${formatRupiah(r.amount)}*` +
        (r.note ? `\n↳ ${r.note}` : "")
    );
    const balanceLines = affectedIds
      .map((id) => (latestProfile?.wallets || []).find((w) => w.id === id))
      .filter(Boolean)
      .map((w) => `${walletEmoji(w)} ${w.name}: *${formatRupiah(w.balance)}*`);

    reply =
      `🔁 *Pindah Dana Berhasil*\n\n` +
      `${transferLines.join("\n")}\n\n` +
      `${MSG_DIVIDER}\n` +
      `*Saldo Terbaru*\n${balanceLines.join("\n")}` +
      (errors.length > 0 ? `\n\n⚠️ ${errors.join("; ")}` : "");
  }

  await sendTelegramMessage(chatId, reply, threadId);
  return { succeeded, errors, profile: latestProfile };
}

async function completePendingTransferSelection(userId, chatId, threadId, pending, wallet, profile, transactions) {
  const hasCollision = (pending.transfers || []).some(
    (tr) => (!tr.fromWalletId && tr.toWalletId === wallet.id) || (!tr.toWalletId && tr.fromWalletId === wallet.id)
  );
  if (hasCollision) {
    await sendTelegramMessage(
      chatId,
      `Maaf Tuan, dompet asal dan tujuan tidak boleh sama (*${wallet.name}*). Pilih dompet lain ya Tuan.`,
      threadId
    );
    return { ok: false, sameWallet: true };
  }

  const filledTransfers = (pending.transfers || []).map((tr) => ({
    ...tr,
    fromWalletId: tr.fromWalletId || wallet.id,
    toWalletId: tr.toWalletId || wallet.id,
  }));

  const hasItems = Boolean(pending.items?.length);
  const trRes = await executeAndConfirmTransfers(userId, chatId, threadId, filledTransfers, {
    clearPending: !hasItems,
  });

  if (hasItems) {
    const freshProfile = trRes.profile || (await getUserProfile(userId));
    const resolvedItems = pending.items.map((it) =>
      it.walletId ? it : { ...it, walletId: wallet.id, walletName: wallet.name, paymentMethod: wallet.name }
    );
    await saveAndConfirmTransactions(userId, chatId, threadId, resolvedItems, freshProfile, transactions, {
      settleDebtId: pending.settleDebtId || null,
      partialDebtSettlement: pending.partialDebtSettlement || null,
      debtSettlements: pending.debtSettlements || [],
      payBillId: pending.payBillId || null,
      pendingAuditBalances: pending.pendingAuditBalances || [],
    });
  } else if (Array.isArray(pending.pendingAuditBalances) && pending.pendingAuditBalances.length > 0) {
    const freshProfile = trRes.profile || (await getUserProfile(userId));
    const { call: userCall } = getAgentMeta(freshProfile);
    await sendAuditBalancePrompt(userId, chatId, threadId, freshProfile, pending.pendingAuditBalances, userCall);
  }

  return { ok: true };
}

function buildInstallmentsText(profile, call = "Tuan") {
  const all = profile?.installments || [];
  const active = all.filter((it) => it.status !== "paid");
  const paidCount = all.filter((it) => it.status === "paid").length;

  if (active.length === 0) {
    return (
      `📆 *Catatan Piutang Cicilan ${call}*\n\n` +
      `Tidak ada piutang cicilan aktif saat ini.${paidCount > 0 ? ` _(${paidCount} cicilan sudah lunas)_` : ""}`
    );
  }

  const totalRemaining = active.reduce(
    (a, it) => a + Math.max(0, (Number(it.totalAmount) || 0) - (Number(it.paidAmount) || 0)),
    0
  );
  const lines = active.map((it, idx) => {
    const rem = Math.max(0, (Number(it.totalAmount) || 0) - (Number(it.paidAmount) || 0));
    const targetW = (profile?.wallets || []).find((w) => w.id === it.targetWalletId);
    const wTxt = targetW ? ` → ${targetW.name}` : "";
    return (
      `${idx + 1}. *${it.label || it.person}* (${it.person})\n` +
      `   ↳ *${formatRupiah(it.monthlyAmount)}*/bln • ${it.paidCount}/${it.totalMonths} bln\n` +
      `   ↳ Sisa *${formatRupiah(rem)}* • Tgl ${it.dueDay}${wTxt}`
    );
  });

  return (
    `📆 *Piutang Cicilan Aktif (${active.length})*\n\n` +
    `${lines.join("\n")}\n\n` +
    `${MSG_DIVIDER}\n` +
    `Total Sisa Cicilan: *${formatRupiah(totalRemaining)}*` +
    (paidCount > 0 ? `\nCicilan Lunas: *${paidCount}*` : "")
  );
}

async function sendWishlistBuyPrompt(chatId, threadId, matched, profile) {
  const unlocked = (profile.wallets || []).filter((w) => !w.locked);
  const rows = [];
  for (let i = 0; i < unlocked.length; i += 2) {
    rows.push(
      unlocked.slice(i, i + 2).map((w) => ({
        text: `${walletEmoji(w)} ${w.name}`,
        callback_data: `buy_wish:${matched.id}:${w.id}`,
      }))
    );
  }
  rows.push([{ text: "✅ Tandai Dibeli (Tanpa Potong Saldo)", callback_data: `buy_wish:${matched.id}:none` }]);
  rows.push([{ text: "❌ Batal", callback_data: "buy_wish:cancel" }]);

  await sendTelegramMessage(
    chatId,
    `🛍️ *Beli Wishlist: ${matched.name}* (${formatRupiah(matched.price)})\nPilih sumber dana untuk mencatat pengeluarannya:`,
    threadId,
    { inline_keyboard: rows }
  );
}

function buildWalletSummaryText(profile, analytics) {
  const wallets = profile?.wallets || [];
  const ws = analytics?.walletSummary;
  const sur = analytics?.surplusSummary;
  if (!wallets.length) {
    return `Maaf Tuan, daftar sumber dana/dompet belum diatur.`;
  }

  const dailyList = wallets.filter((w) => w.role === "daily");
  const creditList = wallets.filter((w) => w.role === "credit");
  const savingList = wallets.filter((w) => w.role === "saving");
  const emergencyList = wallets.filter((w) => w.role === "emergency" || w.locked);

  const fmtLine = (w) => `${walletEmoji(w)} ${w.name}: *${formatRupiah(w.balance)}*`;

  const sections = [];
  if (dailyList.length) {
    sections.push(
      `*Dana Harian (Jatah Siklus)*\n${dailyList.map(fmtLine).join("\n")}\n` +
      `↳ Bersih: *${formatRupiah(ws?.dailyTotal || 0)}*${(ws?.creditDebtTotal || 0) > 0 ? ` (potong PayLater ${formatRupiah(ws.creditDebtTotal)})` : ""}`
    );
  }
  if (creditList.length) {
    sections.push(
      `*PayLater / Kredit*\n${creditList
        .map((w) => `${walletEmoji(w)} ${w.name}: ${w.balance < 0 ? `*Tagihan ${formatRupiah(Math.abs(w.balance))}*` : "*Rp 0 (LUNAS)*"}`)
        .join("\n")}`
    );
  }
  if (savingList.length) {
    sections.push(`*Simpanan / Dana Cadangan*\n${savingList.map(fmtLine).join("\n")}`);
  }
  if (emergencyList.length) {
    sections.push(`*Dana Darurat (Tidak Disentuh)*\n${emergencyList.map(fmtLine).join("\n")}`);
  }

  const ds = analytics?.debtsSummary;
  let debtFooter = "";
  if (ds && (ds.openUtangCount > 0 || ds.openPiutangCount > 0)) {
    const netSign = ds.netDebtPosition >= 0 ? "+" : "";
    debtFooter =
      `\n\n🧾 *Utang & Piutang Terbuka*\n` +
      `🔴 Utang: *${formatRupiah(ds.openUtangTotal)}* (${ds.openUtangCount})\n` +
      `🟢 Piutang: *${formatRupiah(ds.openPiutangTotal)}* (${ds.openPiutangCount})\n` +
      `⚖️ Net: *${netSign}${formatRupiah(ds.netDebtPosition)}*`;
  }

  let surplusLine = "";
  if (sur) {
    const pSur = sur.projectedEndCycleSurplus;
    surplusLine = `\n📈 Proyeksi Surplus Siklus: *${pSur >= 0 ? "+" : ""}${formatRupiah(pSur)}*`;
  }

  return (
    `💼 *Ringkasan Sumber Dana & Surplus Tuan*\n\n` +
    `${sections.join("\n\n")}\n\n` +
    `${MSG_DIVIDER}\n` +
    `💧 Total Likuid Bersih: *${formatRupiah(ws?.liquidTotal || 0)}*\n` +
    `🏦 Total Kekayaan Bersih: *${formatRupiah(ws?.netWorthTotal || 0)}*` +
    surplusLine +
    debtFooter
  );
}

function buildDebtsListText(profile) {
  const debts = (profile?.debts || []).filter((d) => d.status !== "paid");
  const utang = debts.filter((d) => d.type === "utang");
  const piutang = debts.filter((d) => d.type === "piutang");

  if (debts.length === 0) {
    return `🧾 *Catatan Utang & Piutang*\n\nTidak ada utang maupun piutang terbuka, Tuan. Bersih!`;
  }

  const fmtDebt = (d, idx) => {
    const amtStr = d.amount === null ? `_nominal belum jelas (?)_` : `*${formatRupiah(d.amount)}*`;
    const noteStr = d.note ? ` — ${d.note}` : "";
    return `${idx + 1}. *${d.person}*: ${amtStr}${noteStr}`;
  };

  const utangTotal = utang.reduce((a, d) => a + (Number(d.amount) || 0), 0);
  const utangUnknown = utang.filter((d) => d.amount === null).length;
  const piutangTotal = piutang.reduce((a, d) => a + (Number(d.amount) || 0), 0);
  const net = piutangTotal - utangTotal;

  let text = `🧾 *Catatan Utang & Piutang Terbuka*\n\n`;
  text += `🔴 *Utang Tuan (${utang.length})*\n`;
  text += utang.length ? utang.map(fmtDebt).join("\n") : "• _Tidak ada_";
  if (utang.length) {
    text += `\n↳ Total Utang: *${formatRupiah(utangTotal)}*${utangUnknown > 0 ? ` (+ ${utangUnknown} belum pasti)` : ""}`;
  }

  text += `\n\n🟢 *Piutang / Uang di Orang (${piutang.length})*\n`;
  text += piutang.length ? piutang.map(fmtDebt).join("\n") : "• _Tidak ada_";
  if (piutang.length) {
    text += `\n↳ Total Piutang: *${formatRupiah(piutangTotal)}*`;
  }

  text += `\n\n${MSG_DIVIDER}\n⚖️ Net (Piutang − Utang): *${net >= 0 ? "+" : ""}${formatRupiah(net)}*`;
  text += `\n\n💡 Tips: Ketik santai untuk lunas, misal \`andani udah bayar 74.33k masuk bni\` atau \`bayar utang fahri 50k pake cash\`.`;
  return text;
}

function buildDebtsReplyMarkup(profile) {
  const debts = (profile?.debts || []).filter((d) => d.status !== "paid");
  if (debts.length === 0) return null;

  const rows = [];
  const actionDebts = debts.slice(0, 6);
  for (let i = 0; i < actionDebts.length; i += 2) {
    rows.push(
      actionDebts.slice(i, i + 2).map((d) => {
        const amtLabel = d.amount > 0 ? ` (${formatCompactRp(d.amount)})` : "";
        const prefix = d.type === "piutang" ? "💚 Terima:" : "🔻 Bayar:";
        return {
          text: `${prefix} ${String(d.person || "").slice(0, 12)}${amtLabel}`,
          callback_data: `debt_lunas:${d.id}`,
        };
      })
    );
  }

  const byPerson = new Map();
  for (const d of debts) {
    if (d.amount === null || Number(d.amount) <= 0) continue;
    const key = String(d.person || "").toLowerCase().trim();
    if (!key) continue;
    const list = byPerson.get(key) || [];
    list.push(d);
    byPerson.set(key, list);
  }
  const canSimplify = Array.from(byPerson.values()).some((list) => {
    const hasUtang = list.some((x) => x.type === "utang");
    const hasPiutang = list.some((x) => x.type === "piutang");
    return (hasUtang && hasPiutang) || list.length > 1;
  });
  if (canSimplify) {
    rows.push([{ text: "⚖️ Impaskan Utang & Piutang", callback_data: "debt_simplify" }]);
  }

  return rows.length > 0 ? { inline_keyboard: rows } : null;
}

async function sendAuditBalancePrompt(userId, chatId, threadId, profile, auditBalances = [], userCall = "Tuan") {
  const audit = computeAuditDiff(profile, auditBalances);
  if (audit.items.length === 0) {
    await sendTelegramMessage(chatId, `Maaf ${userCall}, nama dompet tidak dikenali untuk diaudit.`, threadId);
    return { ok: true, mode: "audit_empty" };
  }

  const lines = audit.items.map((it) => {
    const icon = it.diff === 0 ? "✅" : it.diff > 0 ? "🟢" : "🔴";
    const diffStr = it.diff === 0 ? "Klop" : `${it.diff > 0 ? "Surplus +" : "Gap "}${formatRupiah(it.diff)}`;
    return (
      `${icon} *${it.walletName}* — ${diffStr}\n` +
      `↳ Catatan ${formatRupiah(it.recorded)} → Real *${formatRupiah(it.actual)}*`
    );
  });

  const hasAnyDiff = audit.items.some((it) => it.diff !== 0);
  const totalLabel =
    audit.totalDiff === 0
      ? "✅ Total 100% klop *(Gap Rp 0)*"
      : audit.totalDiff > 0
        ? `🟢 Total Surplus: *+${formatRupiah(audit.totalDiff)}*`
        : `🔴 Total Gap / Minus: *${formatRupiah(audit.totalDiff)}*`;

  let markup = null;
  if (hasAnyDiff) {
    await saveUserProfile(userId, {
      pendingAuditAdjustment: { items: audit.items, createdAt: new Date().toISOString() },
    });
    markup = {
      inline_keyboard: [
        [
          { text: "✅ Sesuaikan Saldo Sekarang", callback_data: "audit_apply" },
          { text: "❌ Biarkan Dulu", callback_data: "audit_cancel" },
        ],
      ],
    };
  }

  await sendTelegramMessage(
    chatId,
    `🔍 *Hasil Audit Saldo ${userCall}*\n\n${lines.join("\n")}\n\n${MSG_DIVIDER}\n${totalLabel}`,
    threadId,
    markup
  );
  return { ok: true, mode: "audit_result" };
}

function buildWishlistText(profile) {
  const all = profile?.wishlists || [];
  const planned = all.filter((w) => w.status !== "bought");
  const boughtCount = all.filter((w) => w.status === "bought").length;

  if (planned.length === 0) {
    return (
      `🛍️ *Wishlist Belanja Tuan*\n\n` +
      `Belum ada wishlist aktif saat ini.${boughtCount > 0 ? ` _(${boughtCount} item sudah dibeli)_` : ""}\n\n` +
      `💡 Tambah via chat: \`tambah wishlist Huawei Watch Fit 5 1.74jt https://...\``
    );
  }

  const total = planned.reduce((a, w) => a + (Number(w.price) || 0), 0);
  const prioIcon = (p) => (p === "high" ? "🔥 " : p === "low" ? "🌱 " : "");
  const lines = planned.map((w, idx) => {
    const priceStr = w.price > 0 ? `*${formatRupiah(w.price)}*` : "_harga belum diisi_";
    const savedStr = w.saved > 0 ? ` • terkumpul ${formatRupiah(w.saved)}` : "";
    const linkStr = w.url && /^https?:\/\//i.test(w.url) ? ` — [Link](${w.url})` : "";
    return `${idx + 1}. ${prioIcon(w.priority)}*${w.name}*: ${priceStr}${savedStr}${linkStr}`;
  });

  return (
    `🛍️ *Wishlist Belanja Tuan (${planned.length})*\n\n` +
    `${lines.join("\n")}\n\n` +
    `${MSG_DIVIDER}\n` +
    `Total Estimasi: *${formatRupiah(total)}*` +
    (boughtCount > 0 ? `\nSudah Dibeli: *${boughtCount} item*` : "") +
    `\n\n💡 Tips: Ketik \`tambah wishlist <nama> <harga> <link>\` atau \`beli wishlist <nama>\`.`
  );
}

function buildWalletHistoryText(wallet, transactions = []) {
  const wTxs = transactions.filter((t) => t.walletId === wallet.id);
  const expTotal = wTxs.filter((t) => (t.type || "expense") !== "income").reduce((a, t) => a + (Number(t.amount) || 0), 0);
  const incTotal = wTxs.filter((t) => t.type === "income").reduce((a, t) => a + (Number(t.amount) || 0), 0);

  if (wTxs.length === 0) {
    return (
      `${walletEmoji(wallet)} *Riwayat Dana: ${wallet.name}*\n` +
      `Saldo saat ini: *${formatRupiah(wallet.balance)}*\n\n` +
      `_Belum ada transaksi tercatat di dana ini._`
    );
  }

  const recent = wTxs.slice(0, 12).map((t) => {
    const isInc = t.type === "income";
    const dStr = new Date(t.createdAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", timeZone: "Asia/Jakarta" });
    const amtStr = isInc ? `*+${formatRupiah(t.amount)}*` : `*${formatRupiah(t.amount)}*`;
    return `${isInc ? "💚" : "🔻"} ${capitalizeFirst(t.item)} — ${amtStr} _(${dStr})_`;
  });

  return (
    `${walletEmoji(wallet)} *Riwayat Dana: ${wallet.name}*\n\n` +
    `Saldo saat ini: *${formatRupiah(wallet.balance)}*\n` +
    `Total Keluar: *${formatRupiah(expTotal)}*` +
    (incTotal > 0 ? `\nTotal Masuk: *+${formatRupiah(incTotal)}*` : "") +
    `\nJumlah Transaksi: *${wTxs.length}*\n\n` +
    `${MSG_DIVIDER}\n` +
    `*Transaksi Terakhir*\n${recent.join("\n")}` +
    (wTxs.length > 12 ? `\n_...dan ${wTxs.length - 12} transaksi lainnya di Web Dashboard._` : "")
  );
}

async function saveAndConfirmTransactions(
  userId,
  chatId,
  threadId,
  items,
  profile,
  existingTransactions = [],
  { settleDebtId = null, partialDebtSettlement = null, debtSettlements = [], payBillId = null, extraNote = "", pendingAuditBalances = [] } = {}
) {
  const savedItems = [];
  const updatedIds = new Set();
  const { call: userCall } = getAgentMeta(profile);

  for (const item of items) {
    if (item.id) {
      const updated = await updateTransaction(userId, item.id, {
        createdAt: item.createdAt,
        timeKnown: true,
        ...(item.walletId ? { walletId: item.walletId, walletName: item.walletName || "" } : {}),
      });
      savedItems.push(updated || { ...item, timeKnown: true });
      updatedIds.add(item.id);
    } else {
      const resolvedW = item.walletId ? resolveWallet(profile, item.walletId) : null;
      savedItems.push(
        await addTransaction(userId, {
          ...item,
          walletId: resolvedW?.id || item.walletId || "",
          walletName: resolvedW?.name || item.walletName || "",
          paymentMethod: resolvedW?.name || item.paymentMethod || "QRIS",
          timeKnown: true,
          source: item.source || "telegram",
        })
      );
    }
  }

  const settlementList =
    Array.isArray(debtSettlements) && debtSettlements.length > 0
      ? debtSettlements
      : partialDebtSettlement?.debtId && partialDebtSettlement?.payAmount > 0
        ? [{ ...partialDebtSettlement, isPartial: true }]
        : settleDebtId
          ? [{ debtId: settleDebtId, isPartial: false }]
          : [];

  const debtNotes = [];
  for (const ds of settlementList) {
    if (!ds?.debtId) continue;
    if (ds.isPartial && ds.payAmount > 0) {
      const adj = await adjustDebtAmount(userId, ds.debtId, {
        delta: -ds.payAmount,
        reason: ds.reason || "cicil/bayar sebagian",
      });
      if (adj?.mode === "settled") {
        debtNotes.push(
          adj?.debt?.person
            ? `🏷 ${adj.debt.type === "piutang" ? "Piutang" : "Utang"} *${adj.debt.person}* kini *LUNAS* (sisa Rp 0).`
            : "🏷 Utang/piutang kini *LUNAS* (sisa Rp 0)."
        );
      } else if (adj?.debt) {
        debtNotes.push(`🏷 Cicilan dicatat — sisa ${adj.debt.type} *${adj.debt.person}*: *${formatRupiah(adj.debt.amount)}*`);
      }
    } else {
      const settled = await updateDebt(userId, ds.debtId, { status: "paid" });
      if (settled?.debt) {
        debtNotes.push(`🏷 Status ${settled.debt.type} *${settled.debt.person}* ditandai *LUNAS*.`);
      } else {
        debtNotes.push("🏷 Status utang/piutang ditandai *LUNAS*.");
      }
    }
  }
  const debtStatusNote = debtNotes.join("\n");
  if (payBillId) {
    await markFixedCostPaid(userId, payBillId, { logTx: false });
  }

  if (profile?.pendingPastExpense || profile?.pendingWalletSelection) {
    await saveUserProfile(userId, { pendingPastExpense: null, pendingWalletSelection: null });
  }

  const freshProfile = await getUserProfile(userId);
  const mergedTransactions = [
    ...savedItems.filter((s) => !updatedIds.has(s.id)),
    ...existingTransactions.map((t) => (updatedIds.has(t.id) ? savedItems.find((s) => s.id === t.id) || t : t)),
  ];
  const updatedAnalytics = computeAnalytics(freshProfile, mergedTransactions);

  const uniqueDayKeys = [
    ...new Set(
      savedItems.map((s) => {
        const p = toWibParts(s.createdAt);
        return `${p.year}-${p.month}-${p.date}`;
      })
    ),
  ];
  const isMultiDay = uniqueDayKeys.length > 1;

  const now = new Date();
  const nowWib = toWibParts(now);
  const txDate = new Date(savedItems[0]?.createdAt || Date.now());
  const txWib = toWibParts(txDate);
  const isSameDay =
    !isMultiDay &&
    txWib.year === nowWib.year &&
    txWib.month === nowWib.month &&
    txWib.date === nowWib.date;

  const uniqueClocks = [...new Set(savedItems.map((s) => formatWibClock(s.createdAt)))];
  const dayStr = txDate.toLocaleDateString("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "short",
    timeZone: "Asia/Jakarta",
  });

  const showItemTime = isMultiDay || uniqueClocks.length > 1;
  const lines = savedItems.map((s) => {
    const isInc = s.type === "income";
    const icon = isInc ? "💚" : "🔻";
    const amtStr = isInc ? `*+${formatRupiah(s.amount)}*` : `*${formatRupiah(s.amount)}*`;
    const itemDateStr = isMultiDay
      ? `${new Date(s.createdAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", timeZone: "Asia/Jakarta" })} `
      : "";
    const itemTimeStr = showItemTime ? `${itemDateStr}${formatWibClock(s.createdAt)} WIB` : "";
    const intentLabel = isInc ? "" : formatIntentLabel(s.intent);
    const metaParts = [s.category, intentLabel, s.walletName, itemTimeStr].filter(Boolean);
    return `${icon} ${capitalizeFirst(s.item)} — ${amtStr}\n↳ ${metaParts.join(" • ")}`;
  });

  const countTag = savedItems.length > 1 ? ` (${savedItems.length} transaksi)` : "";
  let dateSubtitle = "";
  if (isMultiDay) {
    dateSubtitle = "Rekap Multi-Hari";
  } else if (isSameDay) {
    dateSubtitle = uniqueClocks.length === 1 ? `Hari ini • ${uniqueClocks[0]} WIB` : "Hari ini";
  } else if (uniqueClocks.length === 1) {
    dateSubtitle = `${dayStr} • ${uniqueClocks[0]} WIB`;
  } else {
    dateSubtitle = dayStr;
  }

  const touchedWalletIds = [...new Set(savedItems.map((s) => s.walletId).filter(Boolean))];
  const walletBalanceLines = touchedWalletIds
    .map((wid) => freshProfile.wallets.find((w) => w.id === wid))
    .filter(Boolean)
    .map((w) => `${walletEmoji(w)} Saldo ${w.name}: *${formatRupiah(w.balance)}*`);

  const todayRem = updatedAnalytics.budget.todayRemaining;
  const todaySpentStr = formatRupiah(updatedAnalytics.budget.todaySpent);
  const safeDailyStr = formatRupiah(updatedAnalytics.budget.safeDailySpend);

  const hasIncome = savedItems.some((s) => s.type === "income");
  const hasDailyOrCreditExpense = savedItems.some((s) => {
    if (s.type === "income") return false;
    const w = freshProfile.wallets.find((x) => x.id === s.walletId);
    return !w || w.role === "daily" || w.role === "credit";
  });

  let footerNote = "";
  if (walletBalanceLines.length) {
    footerNote += `${walletBalanceLines.join("\n")}\n`;
  }
  if (hasIncome) {
    footerNote +=
      `✨ Dana harian bersih: *${formatRupiah(updatedAnalytics.budget.remainingBudget)}*\n` +
      `🎯 Jatah aman: *${safeDailyStr}/hari*`;
  } else if (isSameDay && hasDailyOrCreditExpense) {
    footerNote +=
      `🧾 Belanja hari ini: *${todaySpentStr}*\n` +
      (todayRem < 0
        ? `⚠️ Jatah hari ini minus *${formatRupiah(Math.abs(todayRem))}*\n_Mohon kendalikan diri, ${userCall}._`
        : `📉 Sisa hari ini: *${formatRupiah(todayRem)}*\n🎯 Jatah aman: *${safeDailyStr}/hari*`);
  } else {
    footerNote +=
      `📉 Dana harian bersih: *${formatRupiah(updatedAnalytics.budget.remainingBudget)}*\n` +
      `🎯 Jatah aman: *${safeDailyStr}/hari*`;
  }

  let replyMarkup = null;
  let switchHint = "";
  const unlockedWallets = (freshProfile.wallets || []).filter((w) => !w.locked);
  if (savedItems.length === 1 && unlockedWallets.length > 1) {
    const tx = savedItems[0];
    const otherWallets = unlockedWallets.filter(
      (w) => w.id !== tx.walletId && (tx.type !== "income" || w.role !== "credit")
    );
    if (otherWallets.length > 0) {
      const switchRows = [];
      for (let i = 0; i < otherWallets.length; i += 2) {
        switchRows.push(
          otherWallets.slice(i, i + 2).map((w) => ({
            text: `🔄 ${w.name}`,
            callback_data: `switch_wallet:${tx.id}:${w.id}`,
          }))
        );
      }
      replyMarkup = { inline_keyboard: switchRows };
      switchHint = `\n\n_Salah dana? Pindahkan di bawah:_`;
    }
  }

  const cleanExtraNote = extraNote ? normalizeAssistantNote(extraNote) : "";
  const extraNotes = [
    debtStatusNote,
    payBillId ? "🏷 Tagihan rutin ditandai *LUNAS* & jadwal maju ke siklus berikutnya." : "",
    cleanExtraNote ? `💬 ${cleanExtraNote}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const ack =
    `✅ *Siap ${userCall}, tercatat*${countTag}\n` +
    `🗓 ${dateSubtitle}\n\n` +
    `${lines.join("\n")}` +
    `${extraNotes ? `\n\n${extraNotes}` : ""}` +
    `\n\n${MSG_DIVIDER}\n${footerNote}${switchHint}`;
  await sendTelegramMessage(chatId, ack, threadId, replyMarkup);

  if (Array.isArray(pendingAuditBalances) && pendingAuditBalances.length > 0) {
    await sendAuditBalancePrompt(userId, chatId, threadId, freshProfile, pendingAuditBalances, userCall);
  }

  return savedItems;
}

async function processParsedTransactions(userId, chatId, threadId, items, profile, transactions, options = {}) {
  const {
    settleDebtId = null,
    partialDebtSettlement = null,
    debtSettlements = [],
    payBillId = null,
    customPrompt = "",
    extraNote = "",
    pendingAuditBalances = [],
  } = options;

  if (items.some((s) => s.timeKnown === false)) {
    await saveUserProfile(userId, {
      pendingPastExpense: {
        items,
        settleDebtId,
        partialDebtSettlement,
        debtSettlements,
        payBillId,
        pendingAuditBalances,
        createdAt: new Date().toISOString(),
      },
    });
    await sendPendingPastExpensePrompt(chatId, threadId, items, getAgentMeta(profile).call);
    return { mode: "logger_pending_time", count: items.length };
  }

  const hasActiveWallets = (profile?.wallets || []).some((w) => !w.locked);
  const missingWallet = items.some((s) => !s.walletId);
  if (hasActiveWallets && missingWallet) {
    await saveUserProfile(userId, {
      pendingWalletSelection: {
        items,
        settleDebtId,
        partialDebtSettlement,
        debtSettlements,
        payBillId,
        pendingAuditBalances,
        createdAt: new Date().toISOString(),
      },
    });
    await sendWalletSelectionPrompt(chatId, threadId, items, profile, customPrompt);
    return { mode: "logger_pending_wallet", count: items.length };
  }

  const saved = await saveAndConfirmTransactions(userId, chatId, threadId, items, profile, transactions, {
    settleDebtId,
    partialDebtSettlement,
    debtSettlements,
    payBillId,
    extraNote,
    pendingAuditBalances,
  });
  return { mode: "logger_saved", count: saved.length };
}

async function sendWebLinkReply(userId, chatId, threadId, call = "Tuan") {
  const token = await createLoginToken(userId);
  const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
  const reply =
    `Siap ${call}, ini tautan langsung menuju Web Dashboard ${call} (berlaku 10 menit):\n\n` +
    `👉 [Buka Web Dashboard Diablo](${loginUrl})\n\n` +
    `_Silakan klik tombol di bawah untuk langsung membukanya._`;
  await sendTelegramMessage(chatId, reply, threadId, {
    inline_keyboard: [[{ text: "🔑 Buka Web Dashboard", url: loginUrl }]],
  });
  return { ok: true, mode: "web_dashboard_link" };
}

async function sendUndoReply(userId, chatId, threadId, profile, agentMeta = { call: "Tuan", selfRef: "hamba" }) {
  const call = agentMeta.call || "Tuan";
  const selfRef = agentMeta.selfRef || "hamba";
  if (
    profile?.pendingWalletSelection?.items?.length ||
    profile?.pendingWalletSelection?.transfers?.length ||
    profile?.pendingPastExpense?.items?.length ||
    profile?.pendingAuditAdjustment
  ) {
    await saveUserProfile(userId, { pendingPastExpense: null, pendingWalletSelection: null, pendingAuditAdjustment: null });
    await sendTelegramMessage(chatId, `Siap ${call}, aksi tertunda telah ${selfRef} batalkan.`, threadId);
    return { ok: true, mode: "pending_cancelled" };
  }
  const removed = await undoLastTransaction(userId);
  const reply = removed
    ? `Siap ${call}. Catatan terakhir (*${removed.item}* - ${formatRupiah(removed.amount)}${removed.walletName ? ` • ${removed.walletName}` : ""}) telah dibatalkan & saldo dikembalikan.`
    : `Maaf ${call}, tidak ada transaksi yang bisa dibatalkan.`;
  await sendTelegramMessage(chatId, reply, threadId);
  return { ok: true, mode: "undo_done" };
}

async function sendLaporanReply(userId, chatId, threadId, profile, transactions, periodChoice = "current") {
  let report = computePeriodReport(profile, transactions);
  if (periodChoice === "previous" || report.summary.txCount === 0) {
    const prevKey = getPreviousPeriodKey(report.period.key);
    const prevReport = computePeriodReport(profile, transactions, prevKey);
    if (periodChoice === "previous" || prevReport.summary.txCount > 0) {
      report = prevReport;
    }
  }
  const token = await createLoginToken(userId);
  const reportUrl = `${appUrl()}/auth/verify?token=${token}&next=${encodeURIComponent(`/laporan?period=${report.period.key}`)}`;
  const { text: reportText, replyMarkup } = buildPeriodTelegramReport(profile, report, reportUrl);
  await sendTelegramMessage(chatId, reportText, threadId, replyMarkup);
  return { ok: true, mode: "period_report", period: report.period.key };
}

async function sendRekapReply(userId, chatId, threadId, profile, analytics) {
  const rem = formatRupiah(analytics.budget.remainingBudget);
  const safeDaily = formatRupiah(analytics.budget.safeDailySpend);
  const todaySpent = formatRupiah(analytics.budget.todaySpent);
  const totalIncome = analytics.budget.totalIncomeCycle || 0;
  const days = analytics.cycle.daysRemaining;
  const walletLines = (profile.wallets || []).map((w) => `${walletEmoji(w)} ${w.name}: *${formatRupiah(w.balance)}*`).join("\n");
  const incomeLine = totalIncome > 0 ? `• Pemasukan Siklus Ini: *+${formatRupiah(totalIncome)}*\n` : "";
  const token = await createLoginToken(userId);
  const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
  const rekap =
    `📜 *Status Pundi-pundi (${days} Hari ke Gajian)*\n\n` +
    `• Sisa Dana Harian Bersih: *${rem}*\n` +
    `• Jatah Aman Harian: *${safeDaily}/hari*\n` +
    `• Pengeluaran Hari Ini: *${todaySpent}*\n` +
    incomeLine +
    `• Needs vs Wants: *${analytics.leakDetector.needsPercent}% vs ${analytics.leakDetector.wantsPercent}%*\n\n` +
    (walletLines ? `${MSG_DIVIDER}\n*Rincian Sumber Dana*\n${walletLines}\n\n` : "") +
    `_${analytics.message}_`;
  await sendTelegramMessage(chatId, rekap, threadId, {
    inline_keyboard: [[{ text: "🔑 Buka Web Dashboard", url: loginUrl }]],
  });
  return { ok: true, mode: "rekap_query" };
}

async function sendAnalisisReply(userId, chatId, threadId, profile, analytics, call = "Tuan") {
  const rem = formatRupiah(analytics.budget.remainingBudget);
  const safeDaily = formatRupiah(analytics.budget.safeDailySpend);
  const days = analytics.cycle.daysRemaining;
  const spent = formatRupiah(analytics.budget.spent);
  const statusIcon = analytics.status === "AMAN" ? "🟢" : analytics.status === "HATI_HATI" ? "🟡" : "🔴";
  const statusLabel = analytics.status === "AMAN" ? "Aman" : analytics.status === "HATI_HATI" ? "Hati-hati" : "Bahaya";
  const topCatLines = (analytics.categories || [])
    .slice(0, 4)
    .map((c) => `• ${c.category}: *${formatRupiah(c.spent)}* (${c.percent}%)`)
    .join("\n");
  const varLines = (analytics.variableAverages || [])
    .filter((v) => v.total > 0)
    .map((v) => `• ${v.label}: rata-rata *${formatRupiah(v.avgMonthly)}/bln*`)
    .join("\n");
  const token = await createLoginToken(userId);
  const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
  const reply =
    `📊 *Laporan Analisis Finansial ${call}*\n\n` +
    `${statusIcon} Status: *${statusLabel}*\n` +
    `_${analytics.message}_\n\n` +
    `${MSG_DIVIDER}\n` +
    `💰 *Siklus (${days} Hari ke Gajian)*\n` +
    `• Sisa Dana Harian Bersih: *${rem}*\n` +
    `• Terpakai Harian: *${spent}*\n` +
    `• Jatah Aman: *${safeDaily}/hari*\n\n` +
    `🛍️ *Kategori Terbesar*\n${topCatLines || "• _Belum ada pengeluaran._"}` +
    (varLines ? `\n\n⚡ *Rata-rata Rutin Variabel*\n${varLines}` : "") +
    `\n\n👉 [Buka Visual Web Dashboard ${call}](${loginUrl})`;
  await sendTelegramMessage(chatId, reply, threadId, {
    inline_keyboard: [[{ text: "🔑 Buka Web Dashboard Lengkap", url: loginUrl }]],
  });
  return { ok: true, mode: "fast_analysis_query" };
}

async function sendGajianReply(userId, chatId, threadId, profile, analytics) {
  const token = await createLoginToken(userId);
  const webUrl = `${appUrl()}/auth/verify?token=${token}&next=${encodeURIComponent("/tabungan#gajian")}`;
  const { text: pcText, replyMarkup } = buildPaydayChecklistTelegramMessage(profile, analytics, webUrl);
  await sendTelegramMessage(chatId, pcText, threadId, replyMarkup);
  return { ok: true, mode: "payday_checklist" };
}

async function sendWishlistViewReply(userId, chatId, threadId, profile) {
  const token = await createLoginToken(userId);
  const wishUrl = `${appUrl()}/auth/verify?token=${token}&next=${encodeURIComponent("/tabungan#wishlist")}`;
  await sendTelegramMessage(chatId, buildWishlistText(profile), threadId, {
    inline_keyboard: [[{ text: "🛍️ Kelola Wishlist di Web", url: wishUrl }]],
  });
  return { ok: true, mode: "wishlist_view" };
}

export async function POST(req) {
  try {
    ensureBotCommands(BOT_TOKEN).catch(() => {});

    const body = await req.json();

    // ==========================================
    // HANDLE INLINE BUTTON CALLBACKS
    // ==========================================
    if (body.callback_query) {
      const cb = body.callback_query;
      const cbId = cb.id;
      const data = String(cb.data || "");
      const cbChatId = cb.message?.chat?.id;
      const cbThreadId = cb.message?.message_thread_id || null;
      const cbUserId = String(cb.from?.id || cbChatId);

      if (!isAllowedUser(cbUserId)) {
        await answerCallbackQuery(cbId, "Akses ditolak");
        return NextResponse.json({ ok: true });
      }

      // 1. Batal / Pilih Waktu Lampau
      if (data === "past_time:cancel") {
        await saveUserProfile(cbUserId, { pendingPastExpense: null });
        await answerCallbackQuery(cbId, "Catatan dibatalkan");
        await sendTelegramMessage(cbChatId, "Siap Tuan, catatan transaksi tertunda telah hamba batalkan.", cbThreadId);
        return NextResponse.json({ ok: true, mode: "pending_cancelled" });
      }

      if (data.startsWith("past_time:")) {
        const [hStr, mStr] = data.replace("past_time:", "").split(":");
        const hour = parseInt(hStr, 10);
        const minute = parseInt(mStr, 10) || 0;
        const [profile, transactions] = await Promise.all([
          getUserProfile(cbUserId),
          getTransactions(cbUserId, 200),
        ]);

        const settleDebtId = profile?.pendingPastExpense?.settleDebtId || null;
        const partialDebtSettlement = profile?.pendingPastExpense?.partialDebtSettlement || null;
        const debtSettlements = profile?.pendingPastExpense?.debtSettlements || [];
        const payBillId = profile?.pendingPastExpense?.payBillId || null;
        const pendingAuditBalances = profile?.pendingPastExpense?.pendingAuditBalances || [];
        let pendingItems = profile?.pendingPastExpense?.items || [];
        if (pendingItems.length === 0) {
          const untimed = transactions.filter((t) => t.timeKnown === false && t.source !== "bank-saqu");
          if (untimed.length > 0) {
            const latestDay = toWibParts(untimed[0].createdAt);
            pendingItems = untimed.filter((t) => {
              const p = toWibParts(t.createdAt);
              return p.year === latestDay.year && p.month === latestDay.month && p.date === latestDay.date;
            });
          }
        }

        if (pendingItems.length === 0) {
          await answerCallbackQuery(cbId, "Tidak ada catatan tertunda");
          await sendTelegramMessage(cbChatId, "Maaf Tuan, tidak ada catatan tertunda.", cbThreadId);
          return NextResponse.json({ ok: true });
        }

        const resolved = pendingItems.map((it) => {
          if (it.timeKnown !== false) return it;
          const w = toWibParts(it.createdAt);
          return {
            ...it,
            createdAt: fromWib(w.year, w.month, w.date, hour, minute).toISOString(),
            timeKnown: true,
          };
        });

        await saveUserProfile(cbUserId, { pendingPastExpense: null });
        await answerCallbackQuery(cbId, "Waktu dicatat!");
        const res = await processParsedTransactions(cbUserId, cbChatId, cbThreadId, resolved, profile, transactions, {
          settleDebtId,
          partialDebtSettlement,
          debtSettlements,
          payBillId,
          pendingAuditBalances,
        });
        return NextResponse.json({ ok: true, ...res });
      }

      // 2. Batal / Pilih Sumber Dana (Wallet Picker)
      if (data === "pick_wallet:cancel") {
        await saveUserProfile(cbUserId, { pendingWalletSelection: null });
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        await answerCallbackQuery(cbId, "Dibatalkan");
        await sendTelegramMessage(cbChatId, "Siap Tuan, catatan transaksi telah hamba batalkan.", cbThreadId);
        return NextResponse.json({ ok: true, mode: "wallet_pick_cancelled" });
      }

      if (data.startsWith("pick_wallet:")) {
        const chosenId = data.replace("pick_wallet:", "");
        const [profile, transactions] = await Promise.all([
          getUserProfile(cbUserId),
          getTransactions(cbUserId, 200),
        ]);

        const pending = profile?.pendingWalletSelection;
        if (!pending?.items?.length && !pending?.transfers?.length) {
          await answerCallbackQuery(cbId, "Catatan sudah tersimpan / kedaluwarsa");
          return NextResponse.json({ ok: true });
        }

        const wallet = resolveWallet(profile, chosenId);
        if (!wallet) {
          await answerCallbackQuery(cbId, "Dompet tidak ditemukan");
          return NextResponse.json({ ok: true });
        }

        if (pending.mode === "transfer" && pending.transfers?.length) {
          const res = await completePendingTransferSelection(cbUserId, cbChatId, cbThreadId, pending, wallet, profile, transactions);
          if (res.sameWallet) {
            await answerCallbackQuery(cbId, "Dompet asal & tujuan sama");
            return NextResponse.json({ ok: true, mode: "transfer_wallet_collision" });
          }
          await clearInlineKeyboard(cbChatId, cb.message?.message_id);
          await answerCallbackQuery(cbId, "Transfer dicatat!");
          return NextResponse.json({ ok: true, mode: "transfer_wallet_picked", walletId: wallet.id });
        }

        const resolvedItems = pending.items.map((it) =>
          it.walletId ? it : { ...it, walletId: wallet.id, walletName: wallet.name, paymentMethod: wallet.name }
        );

        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        await answerCallbackQuery(cbId, `Masuk ke ${wallet.name}!`);
        await saveAndConfirmTransactions(cbUserId, cbChatId, cbThreadId, resolvedItems, profile, transactions, {
          settleDebtId: pending.settleDebtId || null,
          partialDebtSettlement: pending.partialDebtSettlement || null,
          debtSettlements: pending.debtSettlements || [],
          payBillId: pending.payBillId || null,
          pendingAuditBalances: pending.pendingAuditBalances || [],
        });
        return NextResponse.json({ ok: true, mode: "wallet_picked_saved", walletId: wallet.id });
      }

      // 3. Pindah Sumber Dana 1-Tap
      if (data.startsWith("switch_wallet:")) {
        const [, txId, targetWalletId] = data.split(":");
        const result = await changeTransactionWallet(cbUserId, txId, targetWalletId);
        if (!result) {
          await answerCallbackQuery(cbId, "Transaksi/dompet tidak ditemukan");
          return NextResponse.json({ ok: true });
        }

        await answerCallbackQuery(cbId, `Dipindahkan ke ${result.wallet.name}!`);
        const summary = result.profile.wallets
          .filter((w) => !w.locked)
          .map((w) => `${walletEmoji(w)} ${w.name}: *${formatRupiah(w.balance)}*`)
          .join("\n");

        await sendTelegramMessage(
          cbChatId,
          `🔄 Siap Tuan, *${result.transaction.item}* (${formatRupiah(result.transaction.amount)}) dipindahkan ke *${result.wallet.name}*.\n\n${MSG_DIVIDER}\n*Saldo Terbaru*\n${summary}`,
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "wallet_switched" });
      }

      // 4. Audit Saldo: Terapkan / Batal
      if (data === "audit_cancel") {
        await saveUserProfile(cbUserId, { pendingAuditAdjustment: null });
        await answerCallbackQuery(cbId, "Saldo tidak diubah");
        await sendTelegramMessage(cbChatId, "Siap Tuan, saldo catatan dibiarkan apa adanya.", cbThreadId);
        return NextResponse.json({ ok: true, mode: "audit_cancelled" });
      }

      if (data === "audit_apply") {
        const profile = await getUserProfile(cbUserId);
        const pendingItems = profile?.pendingAuditAdjustment?.items || [];
        if (pendingItems.length === 0) {
          await answerCallbackQuery(cbId, "Tidak ada penyesuaian audit tertunda");
          return NextResponse.json({ ok: true });
        }
        const saved = await applyAuditBalances(cbUserId, pendingItems);
        await answerCallbackQuery(cbId, "Saldo disesuaikan!");
        const lines = pendingItems.map((it) => `• *${it.walletName}*: ${formatRupiah(it.actual)}`).join("\n");
        await sendTelegramMessage(
          cbChatId,
          `✅ Siap Tuan, saldo telah disesuaikan ke angka real:\n${lines}\n\n_Semua gap kini sudah 0._`,
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "audit_applied", wallets: saved.wallets.length });
      }

      // 5. Reminder Action: Sudah Bayar Tagihan Tetap
      if (data.startsWith("pay_bill:")) {
        const fcId = data.replace("pay_bill:", "");
        const [profile, transactions] = await Promise.all([
          getUserProfile(cbUserId),
          getTransactions(cbUserId, 200),
        ]);
        const fc = findFixedCost(profile, fcId);
        if (!fc) {
          await answerCallbackQuery(cbId, "Tagihan tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        const payAmt = fc.isSinkingFund && (fc.cycleMonths || 1) > 1 ? fc.amount * fc.cycleMonths : fc.amount;
        const txItem = {
          type: "expense",
          amount: payAmt,
          item: `Bayar ${fc.name.split("(")[0].trim()}`,
          category: "Tagihan",
          intent: "NEED",
          walletId: "",
          walletName: "",
          createdAt: new Date().toISOString(),
          timeKnown: true,
          source: "telegram-bill",
        };
        await answerCallbackQuery(cbId, "Pilih dana pembayaran");
        await processParsedTransactions(cbUserId, cbChatId, cbThreadId, [txItem], profile, transactions, {
          payBillId: fc.id,
          customPrompt: `📌 *Bayar tagihan ${fc.name.split("(")[0].trim()} pakai dana mana, ${getAgentMeta(profile).call}?*`,
        });
        return NextResponse.json({ ok: true, mode: "bill_pay_pick_wallet" });
      }

      // 6. Reminder Action: Lunasi Utang/Piutang 1-Tap
      if (data.startsWith("debt_lunas:")) {
        const debtId = data.replace("debt_lunas:", "");
        const [profile, transactions] = await Promise.all([
          getUserProfile(cbUserId),
          getTransactions(cbUserId, 200),
        ]);
        const debt = (profile.debts || []).find((d) => d.id === debtId && d.status !== "paid");
        if (!debt) {
          await answerCallbackQuery(cbId, "Utang/piutang sudah lunas atau tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        if (!debt.amount || debt.amount <= 0) {
          await answerCallbackQuery(cbId, "Sebutkan nominalnya dulu");
          await sendTelegramMessage(cbChatId, `Nominal *${debt.person}* belum diisi Tuan. Ketik misal: \`udah bayar ${debt.person} 50k pake cash\`.`, cbThreadId);
          return NextResponse.json({ ok: true });
        }

        const isPiutang = debt.type === "piutang";
        const txItem = {
          type: isPiutang ? "income" : "expense",
          amount: debt.amount,
          item: isPiutang ? `Pelunasan piutang ${debt.person}` : `Bayar utang ${debt.person}`,
          category: isPiutang ? "Pemasukan" : "Tagihan",
          intent: isPiutang ? "INCOME" : "NEED",
          walletId: "",
          walletName: "",
          createdAt: new Date().toISOString(),
          timeKnown: true,
          notes: debt.note || "",
          source: "telegram-debt",
        };
        await answerCallbackQuery(cbId, "Pilih sumber/tujuan dana");
        await processParsedTransactions(cbUserId, cbChatId, cbThreadId, [txItem], profile, transactions, {
          settleDebtId: debt.id,
          customPrompt: isPiutang
            ? `💚 *Pelunasan piutang ${debt.person} masuk ke dana mana, ${getAgentMeta(profile).call}?*`
            : `🔻 *Bayar utang ${debt.person} pakai dana mana, ${getAgentMeta(profile).call}?*`,
        });
        return NextResponse.json({ ok: true, mode: "debt_lunas_pick_wallet" });
      }

      // 6b. Reminder Action: Terima Cicilan Berjangka 1-Tap
      if (data.startsWith("inst_pay:")) {
        const instId = data.replace("inst_pay:", "");
        const profile = await getUserProfile(cbUserId);
        const inst = (profile.installments || []).find((x) => x.id === instId && x.status !== "paid");
        if (!inst) {
          await answerCallbackQuery(cbId, "Cicilan tidak ditemukan atau sudah lunas");
          return NextResponse.json({ ok: true });
        }
        const wallet = resolveWallet(profile, inst.targetWalletId || "saqu_utama");
        const res = await recordInstallmentPayment(cbUserId, instId, {
          walletId: wallet?.id || "",
          logTx: true,
        });
        if (!res?.installment) {
          await answerCallbackQuery(cbId, "Gagal mencatat cicilan");
          return NextResponse.json({ ok: true });
        }
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        const updated = res.installment;
        const remaining = Math.max(0, (updated.totalAmount || 0) - (updated.paidAmount || 0));
        const targetW = (res.profile?.wallets || []).find((w) => w.id === (wallet?.id || inst.targetWalletId));
        await answerCallbackQuery(cbId, `Cicilan ${updated.paidCount}/${updated.totalMonths} tercatat`);
        await sendTelegramMessage(
          cbChatId,
          `✅ *Cicilan Masuk Tercatat!*\n` +
            `• *${updated.label || updated.person}*: *+${formatRupiah(res.payAmount)}*\n` +
            `• Progress: *${updated.paidCount}/${updated.totalMonths} bln*` +
            (res.isDone ? " *(LUNAS!)*" : ` • Sisa pokok: *${formatRupiah(remaining)}*`) +
            (targetW ? `\n• Saldo ${targetW.name}: *${formatRupiah(targetW.balance)}*` : ""),
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "inst_paid", instId });
      }

      // 7. Reminder Action: Snooze Utang/Piutang
      if (data.startsWith("debt_snooze:")) {
        const [, debtId, daysStr] = data.split(":");
        const days = Math.max(1, parseInt(daysStr, 10) || 3);
        const res = await snoozeDebt(cbUserId, debtId, days);
        if (!res) {
          await answerCallbackQuery(cbId, "Tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        await answerCallbackQuery(cbId, `Di-snooze ${days} hari`);
        await sendTelegramMessage(
          cbChatId,
          `⏰ Siap Tuan, pengingat *${res.debt.person}* ditunda *${days} hari* lagi.`,
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "debt_snoozed" });
      }

      // 7b. Impaskan Utang & Piutang 1-Tap dari /utang
      if (data === "debt_simplify") {
        const res = await simplifyDebts(cbUserId);
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        const latestProfile = res?.profile || (await getUserProfile(cbUserId));
        if (!res?.simplified?.length) {
          await answerCallbackQuery(cbId, "Belum ada yang bisa diimpaskan");
          await sendTelegramMessage(
            cbChatId,
            `ℹ️ Belum ada pasangan utang & piutang dengan nama yang sama untuk diimpaskan.\n\n${buildDebtsListText(latestProfile)}`,
            cbThreadId,
            buildDebtsReplyMarkup(latestProfile)
          );
          return NextResponse.json({ ok: true, mode: "debt_simplify_empty" });
        }
        const lines = res.simplified.map((s) =>
          s.resultType === "impas"
            ? `⚖️ Impas *${s.person}*: Piutang ${formatRupiah(s.prevPiutang)} − Utang ${formatRupiah(s.prevUtang)} → *LUNAS (Rp 0)*`
            : `⚖️ Impas *${s.person}*: Sisa ${s.resultType} *${formatRupiah(s.resultAmount)}*`
        );
        await answerCallbackQuery(cbId, "Utang & piutang diimpaskan!");
        await sendTelegramMessage(
          cbChatId,
          `✅ *Utang & Piutang Diimpaskan!*\n\n${lines.join("\n")}\n\n${buildDebtsListText(latestProfile)}`,
          cbThreadId,
          buildDebtsReplyMarkup(latestProfile)
        );
        return NextResponse.json({ ok: true, mode: "debt_simplified", count: res.simplified.length });
      }

      // 8. Split Bill Follow-up: Teman sudah bayar -> refund saldo dompet
      if (data.startsWith("split_refund:")) {
        const [, walletId, amtStr] = data.split(":");
        const amt = Math.round(Number(amtStr) || 0);
        if (!walletId || amt <= 0) {
          await answerCallbackQuery(cbId, "Data split tidak valid");
          return NextResponse.json({ ok: true });
        }
        const res = await adjustWalletBalance(cbUserId, walletId, amt);
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        if (!res?.wallet) {
          await answerCallbackQuery(cbId, "Dompet tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        await answerCallbackQuery(cbId, `+${formatCompactRp(amt)} ke ${res.wallet.name}`);
        await sendTelegramMessage(
          cbChatId,
          `✅ Siap Tuan, patungan *+${formatRupiah(amt)}* dikembalikan ke ${walletEmoji(res.wallet)} *${res.wallet.name}*.\n• Saldo kini: *${formatRupiah(res.wallet.balance)}*`,
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "split_refunded" });
      }

      // 9. Split Bill Follow-up: Teman belum bayar -> catat piutang otomatis
      if (data.startsWith("split_debt:")) {
        const [, txId, amtStr] = data.split(":");
        const amt = Math.round(Number(amtStr) || 0);
        if (amt <= 0) {
          await answerCallbackQuery(cbId, "Nominal tidak valid");
          return NextResponse.json({ ok: true });
        }
        const tx = txId ? await getTransactionById(cbUserId, txId) : null;
        const label = tx?.item ? `Patungan ${tx.item}` : "Patungan";
        const { debt } = await addDebt(cbUserId, {
          type: "piutang",
          person: label,
          amount: amt,
          note: tx ? `Split bill dari ${tx.item}` : "Split bill",
          targetWalletId: tx?.walletId || "",
        });
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        await answerCallbackQuery(cbId, "Piutang patungan dicatat!");
        await sendTelegramMessage(
          cbChatId,
          `🧾 Siap Tuan, dicatat ke *Piutang*:\n• Nama: *${debt.person}*\n• Nominal: *${formatRupiah(debt.amount)}*`,
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "split_debt_added" });
      }

      // 10. Split Bill Follow-up: Biarkan saldo tetap
      if (data === "split_ignore") {
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        await answerCallbackQuery(cbId, "Saldo dibiarkan tetap");
        return NextResponse.json({ ok: true, mode: "split_ignored" });
      }

      // 11. Wishlist Purchase Callback (buy_wish:<wishId>:<walletIdOrNone> / buy_wish:cancel)
      if (data.startsWith("buy_wish:")) {
        const parts = data.split(":");
        const wishId = parts[1] || "";
        const walletIdOrNone = parts[2] || "";
        if (wishId === "cancel") {
          await clearInlineKeyboard(cbChatId, cb.message?.message_id);
          await answerCallbackQuery(cbId, "Pembelian wishlist dibatalkan");
          return NextResponse.json({ ok: true, mode: "buy_wish_cancelled" });
        }
        const isNoLog = walletIdOrNone === "none" || !walletIdOrNone;
        const res = await buyWishlist(cbUserId, wishId, {
          walletId: isNoLog ? "" : walletIdOrNone,
          logTx: !isNoLog,
        });
        await clearInlineKeyboard(cbChatId, cb.message?.message_id);
        if (!res) {
          await answerCallbackQuery(cbId, "Item wishlist tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        await answerCallbackQuery(cbId, `Wishlist ${res.item.name} ditandai dibeli!`);
        const w = !isNoLog ? res.profile?.wallets?.find((x) => x.id === walletIdOrNone) : null;
        await sendTelegramMessage(
          cbChatId,
          `🛍️ *Wishlist Terbeli!*\n• Item: *${res.item.name}*\n• Nominal: *${formatRupiah(res.payAmount)}*` +
            (w ? `\n• Sumber Dana: ${walletEmoji(w)} *${w.name}* → Sisa *${formatRupiah(w.balance)}*` : `\n• _(Ditandai dibeli tanpa potong saldo dompet)_`),
          cbThreadId
        );
        return NextResponse.json({ ok: true, mode: "wishlist_bought", wishId });
      }

      // 12. Payday Split Checklist Callback (payday_done:<stepId>)
      if (data.startsWith("payday_done:")) {
        const stepId = data.slice("payday_done:".length).trim();
        const res = await executePaydayStep(cbUserId, stepId, { applyWallet: true });
        if (!res) {
          await answerCallbackQuery(cbId, "Item checklist tidak ditemukan");
          return NextResponse.json({ ok: true });
        }
        if (res.error) {
          await answerCallbackQuery(cbId, res.error);
          return NextResponse.json({ ok: true });
        }
        if (res.alreadyDone) {
          await answerCallbackQuery(cbId, "Item ini sudah selesai sebelumnya");
          return NextResponse.json({ ok: true });
        }

        const freshProfile = res.profile || (await getUserProfile(cbUserId));
        const freshTxs = await getTransactions(cbUserId, 200);
        const freshAnalytics = computeAnalytics(freshProfile, freshTxs);
        const pc = freshAnalytics.paydayChecklist;

        await answerCallbackQuery(cbId, `✅ ${res.step.label} selesai!`);
        const token = await createLoginToken(cbUserId);
        const webUrl = `${appUrl()}/auth/verify?token=${token}&next=${encodeURIComponent("/tabungan#gajian")}`;
        const updatedMsg = buildPaydayChecklistTelegramMessage(freshProfile, freshAnalytics, webUrl);

        let balanceInfo = "";
        if (res.step.fromWalletId) {
          const fw = freshProfile.wallets?.find((w) => w.id === res.step.fromWalletId);
          if (fw) balanceInfo += `\n• ${walletEmoji(fw)} *${fw.name}*: *${formatRupiah(fw.balance)}*`;
        }
        if (res.step.toWalletId) {
          const tw = freshProfile.wallets?.find((w) => w.id === res.step.toWalletId);
          if (tw) balanceInfo += `\n• ${walletEmoji(tw)} *${tw.name}*: *${formatRupiah(tw.balance)}*`;
        }

        await sendTelegramMessage(
          cbChatId,
          `✅ *${res.step.label}* (${formatRupiah(res.step.amount)}) selesai!` +
            balanceInfo +
            `\n\n📊 Progres Bagi Gaji: *${pc.doneCount}/${pc.totalCount} selesai*` +
            (pc.allDone ? `\n🎉 *Semua alokasi gaji bulan ini sudah beres, Tuan!*` : ""),
          cbThreadId,
          updatedMsg.replyMarkup
        );
        return NextResponse.json({ ok: true, mode: "payday_step_done", stepId });
      }

      await answerCallbackQuery(cbId);
      return NextResponse.json({ ok: true });
    }

    // ==========================================
    // HANDLE INCOMING MESSAGE
    // ==========================================
    const message = body.message || body.channel_post;
    if (!message) return NextResponse.json({ ok: true });

    const chatId = message.chat.id;
    const fromId = String(message.from?.id || chatId);
    const threadId = message.message_thread_id || null;
    const text = (message.text || message.caption || "").trim();
    const lower = text.toLowerCase();
    const hasNominal = hasExpenseNominal(text);
    const photos = message.photo || null;
    const messageTime = message.date ? new Date(message.date * 1000) : new Date();

    if (!text && !photos) {
      return NextResponse.json({ ok: true, note: "Ignored" });
    }

    if (!isAllowedUser(fromId)) {
      await sendTelegramMessage(
        chatId,
        `Maaf Tuan, akun Telegram dengan ID \`${fromId}\` belum didaftarkan di konfigurasi Diablo.`,
        threadId
      );
      return NextResponse.json({ ok: true });
    }

    const userId = fromId;
    const sentLog = [];

    const handleIncomingMessage = async () => {
      // Command: /id
      if (text === "/id" || text.startsWith("/id@")) {
        const reply =
          `Siap Tuan, ini identitas kanal Tuan:\n` +
          `• *User ID:* \`${userId}\`\n` +
          `• *Chat ID:* \`${chatId}\`\n` +
          `• *Topic ID:* \`${threadId || "None"}\``;
        await sendTelegramMessage(chatId, reply, threadId);
        return { ok: true, _skipHistory: true };
      }

      const fromUser = message.from;
      const tgName = [fromUser?.first_name, fromUser?.last_name].filter(Boolean).join(" ");
      const tgUsername = fromUser?.username || "";

      const profile = await getUserProfile(userId);
      if (profile && (!profile.telegramUsername || !profile.telegramName || !profile.ownerName)) {
        await saveUserProfile(userId, {
          ownerName: profile.ownerName || tgName || (userId === "1128526190" ? "Alfin" : ""),
          telegramName: profile.telegramName || tgName,
          telegramUsername: profile.telegramUsername || tgUsername || (userId === "1128526190" ? "nocelestial14" : ""),
        }).catch(() => {});
      }
      const agentMeta = getAgentMeta(profile);
      const userCall = agentMeta.call;

      // Web Dashboard request (slash command atau frasa tepat; frasa bebas ditangani NLU WEB_LINK)
      const isWebLoginRequest =
        text === "/web" ||
        text.startsWith("/web@") ||
        text.startsWith("/web ") ||
        text === "/dashboard" ||
        text.startsWith("/dashboard@") ||
        text.startsWith("/dashboard ") ||
        text === "/login" ||
        text.startsWith("/login@") ||
        text.startsWith("/login ") ||
        text === "/app" ||
        text.startsWith("/app@") ||
        text === "/link" ||
        text.startsWith("/link@") ||
        /^(?:web|website|dashboard|login|buka\s+web|buka\s+dashboard|link\s+(?:web|login|dashboard)|minta\s+link)$/i.test(lower);

      if (isWebLoginRequest) {
        return sendWebLinkReply(userId, chatId, threadId, userCall);
      }

      // Command: /start atau /help
      if (text === "/start" || text.startsWith("/start@") || text === "/help" || text.startsWith("/help@")) {
        const isConfigured = profile && (profile.monthlyIncome > 0 || (profile.wallets || []).length > 0);
        const token = await createLoginToken(userId);
        const loginUrl = `${appUrl()}/auth/verify?token=${token}`;

        if (!isConfigured) {
          const welcome =
            `*Kukuku... Selamat datang, ${userCall}. ${agentMeta.selfRef === "hamba" ? "Hamba" : "Saya"} ${agentMeta.name}, pelayan finansial pribadi ${userCall}.*\n\n` +
            `Pundi-pundi ${userCall} belum dikonfigurasi. Klik tombol di bawah untuk mulai mengatur.`;
          await sendTelegramMessage(chatId, welcome, threadId, {
            inline_keyboard: [[{ text: "⚙️ Atur Pundi-pundi Sekarang", url: loginUrl }]],
          });
          return { ok: true, _skipHistory: true };
        }

        const welcome =
          `*Siap ${userCall}. ${agentMeta.name} siap menjaga pundi-pundi ${userCall}.*\n\n` +
          `${userCall} cukup chat santai dengan bahasa sehari-hari:\n` +
          `• *Catat Keluar/Masuk:* \`makan siang 15k\`, \`kopi goceng cash\`, atau \`dapet duit 50k dari freelance\`.\n` +
          `• *Pindah Dana / Bayar PayLater:* \`taro 200k dr bni ke saqu wishlist\` atau \`bayar spaylater 500k dari bni\`.\n` +
          `• *Wishlist & Nabung:* \`masukin keyboard 650rb ke wishlist\` atau \`nabung 300rb buat liburan\`.\n` +
          `• *Utang & Cicilan:* \`andani tf 50rb dulu buat cicil utangnya\` atau \`budi udah bayar cicilan hp\`.\n` +
          `• *Edit & Split Transaksi:* \`kopi harusnya 22k\`, \`ikan bakar bagi dua jadi 68.5k\`, \`pindahin ke cash\`.\n` +
          `• *Laporan & Tanya:* \`/saldo\`, \`/rekap\`, \`/analisis\`, \`/laporan\`, \`/gajian\`, \`/wishlist\`, \`/undo\`.`;

        await sendTelegramMessage(chatId, welcome, threadId, {
          inline_keyboard: [[{ text: "🔑 Buka Web Dashboard", url: loginUrl }]],
        });
        return { ok: true, _skipHistory: true };
      }

      // Command: /undo atau batal aksi tertunda
      const hasActivePending =
        (isPendingFresh(profile?.pendingWalletSelection) &&
          (profile?.pendingWalletSelection?.items?.length || profile?.pendingWalletSelection?.transfers?.length)) ||
        (isPendingFresh(profile?.pendingPastExpense) && profile?.pendingPastExpense?.items?.length) ||
        Boolean(profile?.pendingAuditAdjustment);

      const isUndoRequest =
        text === "/undo" ||
        text.startsWith("/undo@") ||
        /^(?:tolong\s+)?(?:undo|batal(?:in|kan)?(?:\s+(?:transaksi|catatan|catetan)(?:\s+terakhir)?)?|hapus\s+(?:transaksi|catatan|catetan)\s+terakhir|salah\s+catat)(?:\s+(?:dong|ya|aja|deh|lah|barusan|bos|tuan))?$/i.test(lower) ||
        (hasActivePending && /^(?:tolong\s+)?(?:gajadi|ga\s*jadi|gak\s*jadi|nggak\s*jadi|cancel|skip)(?:\s+(?:aja|deh|ya|dong|lah|bos|tuan))?$/i.test(lower));

      if (isUndoRequest) {
        return sendUndoReply(userId, chatId, threadId, profile, agentMeta);
      }

      // Command: /nabung (slash command langsung; bahasa santai ditangani AI NLU potUpdates!)
      if (lower.startsWith("/nabung")) {
        const raw = text.replace(/^\/nabung(?:@\S+)?\s*/i, "").trim();
        const match = raw.match(/^(.+?)\s+([\d.,]+)\s*(jt|juta|rb|ribu|k)?$/i);

        if (!match) {
          const potsList = (profile.savingsPots || []).map((p) => `• *${p.name}*`).join("\n");
          await sendTelegramMessage(
            chatId,
            `Siap ${userCall}. Format menabung:\n\`/nabung <nama pos> <nominal>\` atau ketik santai \`nabung 300rb buat liburan\`.\n\nPos tabungan ${userCall} saat ini:\n${potsList || "- Belum ada pos"}`,
            threadId
          );
          return { ok: true };
        }

        const potName = match[1].trim();
        const amount = parseNominalString(match[2], match[3]);
        if (amount <= 0) {
          await sendTelegramMessage(chatId, `Maaf ${userCall}, nominal menabung harus lebih dari 0.`, threadId);
          return { ok: true };
        }

        const result = await addToPot(userId, { name: potName }, amount);
        if (!result.pot) {
          const available = (profile.savingsPots || []).map((p) => `*${p.name}*`).join(", ");
          await sendTelegramMessage(
            chatId,
            `Maaf ${userCall}, pos tabungan "${potName}" tidak ditemukan.\nPos tersedia: ${available || "Belum ada"}.`,
            threadId
          );
          return { ok: true };
        }

        const pot = result.pot;
        const pct = pot.target > 0 ? Math.min(100, Math.round((pot.saved / pot.target) * 100)) : 0;
        await sendTelegramMessage(
          chatId,
          `💰 *Setoran Tabungan Berhasil!*\n• Pos: *${pot.name}*\n• Setoran: *+${formatRupiah(amount)}*\n• Terkumpul: *${formatRupiah(pot.saved)}* / ${formatRupiah(pot.target)} (${pct}%)`,
          threadId
        );
        return { ok: true, mode: "nabung_cmd_done" };
      }

      // Command: /reset
      const isResetRequest =
        text === "/reset" ||
        text.startsWith("/reset@") ||
        lower.includes("hapus semua data") ||
        lower.includes("hapus semua riwayat");

      if (isResetRequest) {
        await clearUserData(userId);
        const token = await createLoginToken(userId);
        const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
        await sendTelegramMessage(
          chatId,
          `Siap ${userCall}. Seluruh data telah dibersihkan. Atur ulang lewat \`/setgaji 8jt 25\` atau [Web Dashboard](${loginUrl}).`,
          threadId,
          { inline_keyboard: [[{ text: "⚙️ Atur Pundi-pundi", url: loginUrl }]] }
        );
        return { ok: true, mode: "reset_done", _skipHistory: true };
      }

      // Command: /setgaji
      const isSetGajiCmd = lower.startsWith("/setgaji");
      const naturalGajiMatch = text.match(/^(?:atur\s+|set\s+)?(?:gaji|budget|pendapatan|penghasilan)(?:ku)?\s+([\d.,]+)\s*(jt|juta|rb|ribu|k)?(?:\s+(?:tanggal|tgl)?\s*(\d{1,2}))?$/i);

      if (isSetGajiCmd || naturalGajiMatch) {
        const match = isSetGajiCmd
          ? text.replace(/^\/setgaji(?:@\S+)?\s*/i, "").trim().match(/^([\d.,]+)\s*(jt|juta|rb|ribu|k)?(?:\s+(\d{1,2}))?/i)
          : naturalGajiMatch;

        if (!match) {
          await sendTelegramMessage(chatId, `Format: \`/setgaji <nominal> <tgl_gajian>\``, threadId);
          return { ok: true };
        }
        const num = parseNominalString(match[1], match[2]);
        const nextPayday = match[3] ? Math.min(28, Math.max(1, Number(match[3]))) : (profile?.paydayDate || 25);
        const updated = await saveUserProfile(userId, {
          ...(profile || {}),
          monthlyIncome: num,
          paydayDate: nextPayday,
        });
        await sendTelegramMessage(
          chatId,
          `Siap ${userCall}. Pendapatan diperbarui menjadi *${formatRupiah(updated.monthlyIncome)}* (Gajian tanggal *${updated.paydayDate}*).`,
          threadId
        );
        return { ok: true, mode: "setgaji_done" };
      }

      // WAJIB KONFIGURASI
      const isConfigured = profile && (Number(profile.monthlyIncome) > 0 || (profile.wallets || []).length > 0);
      if (!isConfigured) {
        const token = await createLoginToken(userId);
        const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
        await sendTelegramMessage(
          chatId,
          `⚠️ *Pundi-pundi ${userCall} Belum Dikonfigurasi!*\nAtur di [Web Dashboard](${loginUrl}) atau ketik \`/setgaji 8jt 25\`.`,
          threadId,
          { inline_keyboard: [[{ text: "⚙️ Atur Pundi-pundi Sekarang", url: loginUrl }]] }
        );
        return { ok: true, note: "Unconfigured user blocked", _skipHistory: true };
      }

      const transactions = await getTransactions(userId, 250);
      const analytics = computeAnalytics(profile, transactions);

      // Bersihkan state tertunda yang sudah kedaluwarsa (>30 menit)
      if (profile?.pendingWalletSelection && !isPendingFresh(profile.pendingWalletSelection)) {
        profile.pendingWalletSelection = null;
        await saveUserProfile(userId, { pendingWalletSelection: null });
      }
      if (profile?.pendingPastExpense && !isPendingFresh(profile.pendingPastExpense)) {
        profile.pendingPastExpense = null;
        await saveUserProfile(userId, { pendingPastExpense: null });
      }

      // Tangkap balasan teks NAMA DANA jika ada pendingWalletSelection yang sedang menunggu
      if ((profile?.pendingWalletSelection?.items?.length || profile?.pendingWalletSelection?.transfers?.length) && !hasNominal && !photos) {
        const looksLikeQuery =
          text.includes("?") ||
          /^(?:cek|lihat|liat|tanya|berapa|hapus|pindahin|rekap|laporan|analisis)\b/i.test(lower) ||
          /\bberapa\b/i.test(lower);

        if (!looksLikeQuery) {
          const pending = profile.pendingWalletSelection;
          if (pending.mode === "transfer" && pending.transfers?.length) {
            const cleanedWalletText = text
              .replace(/^(?:pake|pakai|dari|dr|masuk(?:\s+ke)?|ke|via|pindah(?:\s+ke)?)\s+/i, "")
              .replace(/\s+(?:aja|deh|ya|dong|lah|nih|bos|tuan|kak|bro)$/i, "")
              .trim();
            const matchedWallet = resolveWallet(profile, cleanedWalletText);
            if (matchedWallet) {
              await completePendingTransferSelection(userId, chatId, threadId, pending, matchedWallet, profile, transactions);
              return { ok: true, mode: "transfer_wallet_text_saved", walletId: matchedWallet.id };
            }
          } else if (pending.items?.length) {
            const wRes = applyWalletReplyToPendingItems(pending.items, text, profile.wallets || []);
            if (wRes.matchedAny) {
              if (!wRes.allResolved) {
                await saveUserProfile(userId, {
                  pendingWalletSelection: {
                    ...pending,
                    items: wRes.items,
                    createdAt: new Date().toISOString(),
                  },
                });
                await sendWalletSelectionPrompt(chatId, threadId, wRes.items, profile);
                return { ok: true, mode: "wallet_text_reply_partial", walletIds: wRes.assignedWalletIds };
              }
              await saveAndConfirmTransactions(userId, chatId, threadId, wRes.items, profile, transactions, {
                settleDebtId: pending.settleDebtId || null,
                partialDebtSettlement: pending.partialDebtSettlement || null,
                debtSettlements: pending.debtSettlements || [],
                payBillId: pending.payBillId || null,
                pendingAuditBalances: pending.pendingAuditBalances || [],
              });
              return {
                ok: true,
                mode: "wallet_text_reply_saved",
                walletId: wRes.assignedWalletIds.length === 1 ? wRes.assignedWalletIds[0] : "multiple",
                walletIds: wRes.assignedWalletIds,
              };
            }
          }
        }
      }

      // Tangkap balasan jam/waktu untuk catatan tanggal lampau yang tertunda
      const isTimeReplyCandidate =
        !hasNominal &&
        !photos &&
        hasTimeHint(text) &&
        !lower.includes("?") &&
        !lower.includes("berapa") &&
        !lower.includes("boros") &&
        !lower.includes("keluar") &&
        !lower.includes("habis") &&
        !lower.includes("rekap") &&
        !lower.includes("analisis");

      if (isTimeReplyCandidate) {
        const settleDebtId = profile?.pendingPastExpense?.settleDebtId || null;
        const partialDebtSettlement = profile?.pendingPastExpense?.partialDebtSettlement || null;
        const debtSettlements = profile?.pendingPastExpense?.debtSettlements || [];
        const payBillId = profile?.pendingPastExpense?.payBillId || null;
        const pendingAuditBalances = profile?.pendingPastExpense?.pendingAuditBalances || [];
        let pendingItems = profile?.pendingPastExpense?.items || [];
        if (pendingItems.length > 0) {
          const updatedItems = applyTimeReplyToPendingItems(pendingItems, text);
          if (updatedItems.some((it) => it.timeKnown === false)) {
            await saveUserProfile(userId, {
              pendingPastExpense: {
                items: updatedItems,
                settleDebtId,
                partialDebtSettlement,
                debtSettlements,
                payBillId,
                pendingAuditBalances,
                createdAt: new Date().toISOString(),
              },
            });
            await sendPendingPastExpensePrompt(chatId, threadId, updatedItems, userCall);
            return { ok: true, mode: "pending_time_partial" };
          }
          await saveUserProfile(userId, { pendingPastExpense: null });
          const res = await processParsedTransactions(userId, chatId, threadId, updatedItems, profile, transactions, {
            settleDebtId,
            partialDebtSettlement,
            debtSettlements,
            payBillId,
            pendingAuditBalances,
          });
          return { ok: true, ...res };
        }
      }

      // Command: /saldo atau /surplus
      if (
        text === "/saldo" ||
        text.startsWith("/saldo@") ||
        text === "/surplus" ||
        text.startsWith("/surplus@") ||
        lower === "saldo" ||
        lower === "cek saldo" ||
        lower === "cek surplus" ||
        lower === "surplus" ||
        lower === "cek dana" ||
        lower === "dompet"
      ) {
        const token = await createLoginToken(userId);
        const loginUrl = `${appUrl()}/auth/verify?token=${token}`;
        await sendTelegramMessage(chatId, buildWalletSummaryText(profile, analytics), threadId, {
          inline_keyboard: [[{ text: "🔑 Buka Web Dashboard", url: loginUrl }]],
        });
        return { ok: true, mode: "fast_saldo_query" };
      }

      // Command: /reminder atau /tagihan
      if (
        text === "/reminder" ||
        text.startsWith("/reminder@") ||
        text === "/tagihan" ||
        text.startsWith("/tagihan@") ||
        lower === "reminder" ||
        lower === "cek reminder" ||
        lower === "cek tagihan" ||
        lower === "tagihan" ||
        lower === "tagihan bulanan"
      ) {
        const { text: remText, replyMarkup } = buildReminderTelegramMessage(profile, analytics, { onlyUrgent: false });
        await sendTelegramMessage(chatId, remText, threadId, replyMarkup);
        return { ok: true, mode: "fast_reminder_query" };
      }

      // Command: /utang
      if (
        text === "/utang" ||
        text.startsWith("/utang@") ||
        text === "/piutang" ||
        text.startsWith("/piutang@") ||
        lower === "utang" ||
        lower === "piutang" ||
        lower === "utang piutang" ||
        lower === "cek utang" ||
        lower === "cek piutang" ||
        lower === "cek utang piutang"
      ) {
        await sendTelegramMessage(chatId, buildDebtsListText(profile), threadId, buildDebtsReplyMarkup(profile));
        return { ok: true, mode: "fast_debts_query" };
      }

      // Command: /audit (petunjuk jika tanpa angka)
      if (text === "/audit" || text.startsWith("/audit@")) {
        const guide =
          `🔍 *Audit Saldo (Cek Surplus / Gap)*\n\n` +
          `Cukup ketik saldo asli di HP ${userCall} sekarang, contoh:\n` +
          `\`audit bni 35k cash 273k saqu 1.313jt spaylater 0\`\n\n` +
          `${agentMeta.name} akan langsung membandingkan saldo catatan vs saldo real dan menampilkan surplus/minus tiap dana.`;
        await sendTelegramMessage(chatId, guide, threadId);
        return { ok: true, mode: "audit_guide" };
      }

      // Command: /laporan
      if (
        text === "/laporan" ||
        text.startsWith("/laporan@") ||
        text === "/report" ||
        text.startsWith("/report@") ||
        lower === "laporan" ||
        lower === "laporan bulanan" ||
        lower === "report bulanan" ||
        lower === "laporan periode" ||
        lower === "report sheet" ||
        lower === "rekap bulanan"
      ) {
        return sendLaporanReply(userId, chatId, threadId, profile, transactions, "current");
      }

      // Command: /rekap
      if (
        text === "/rekap" ||
        text.startsWith("/rekap@") ||
        lower === "rekap" ||
        lower === "rekap dong" ||
        lower === "cek rekap" ||
        lower === "status keuangan"
      ) {
        return sendRekapReply(userId, chatId, threadId, profile, analytics);
      }

      // Command: /analisis
      if (
        text === "/analisis" ||
        text.startsWith("/analisis@") ||
        text === "/analysis" ||
        lower === "analisis" ||
        lower.includes("analisis ku") ||
        lower.includes("analisis dong") ||
        lower.includes("paling boros di mana") ||
        lower.includes("paling boros dimana") ||
        lower.includes("evaluasi keuangan")
      ) {
        return sendAnalisisReply(userId, chatId, threadId, profile, analytics, userCall);
      }

      // Command & Natural Trigger: /gajian (Checklist Bagi Gaji)
      if (
        text === "/gajian" ||
        text.startsWith("/gajian@") ||
        lower === "gajian" ||
        lower === "bagi gaji" ||
        lower === "checklist gajian" ||
        lower === "todo gajian" ||
        lower === "alokasi gaji"
      ) {
        return sendGajianReply(userId, chatId, threadId, profile, analytics);
      }

      // Command: Wishlist (/wishlist view & slash subcommands; bahasa santai ditangani AI NLU)
      if (
        text === "/wishlist" ||
        /^\/wishlist@\S+$/i.test(text) ||
        lower === "wishlist" ||
        lower === "cek wishlist" ||
        lower === "daftar wishlist" ||
        lower === "list wishlist" ||
        lower === "lihat wishlist"
      ) {
        return sendWishlistViewReply(userId, chatId, threadId, profile);
      }

      const slashAddWish = text.match(/^\/wishlist(?:@\S+)?\s+(?:tambah|add)\s+(.+)$/is);
      if (slashAddWish) {
        const rawBody = slashAddWish[1].trim();
        const urlMatch = rawBody.match(/https?:\/\/[^\s)]+/i);
        const url = urlMatch ? urlMatch[0] : "";
        const withoutUrl = rawBody.replace(/https?:\/\/[^\s)]+/gi, " ").trim();
        const price = parseAmount(withoutUrl);
        const cleanName = withoutUrl
          .replace(/(?:rp\.?\s*)?\d+(?:[.,]\d+)?\s*(?:jt|juta|rb|ribu|k)\b/gi, " ")
          .replace(/(?:rp\.?\s*)?\b\d{1,3}(?:[.,]\d{3})+\b/gi, " ")
          .replace(/(?:rp\.?\s*)?\b\d{4,12}\b/gi, " ")
          .replace(/[=()]/g, " ")
          .replace(/\b(?:harga|harganya|seharga|senilai|rp)\b/gi, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (!cleanName) {
          await sendTelegramMessage(chatId, `Format: \`/wishlist tambah Huawei Watch Fit 5 1.74jt https://...\``, threadId);
          return { ok: true, mode: "wishlist_add_invalid" };
        }
        const { item } = await addWishlist(userId, { name: cleanName, price, url });
        await sendTelegramMessage(
          chatId,
          `🛍️ *Wishlist Ditambahkan!*\n• Item: *${item.name}*\n• Estimasi Harga: *${item.price > 0 ? formatRupiah(item.price) : "Belum diisi"}*` +
            (item.url ? `\n• Link: ${item.url}` : ""),
          threadId
        );
        return { ok: true, mode: "wishlist_added", wishId: item.id };
      }

      const slashBuyWish = text.match(/^\/wishlist(?:@\S+)?\s+beli\s+(.+)$/i);
      if (slashBuyWish) {
        const queryPart = slashBuyWish[1].trim();
        const explicitWalletId = detectExplicitWalletId(queryPart, profile.wallets || [], { role: "source" });
        const cleanQuery = queryPart
          .replace(/\b(?:pake|pakai|via|dari|dengan)\s+(?:bank\s+saqu|saqu\s*utama|saqu|bni|wondr|cash|tunai|shopeepay|spaylater|paylater)\b/gi, " ")
          .replace(/\s+/g, " ")
          .trim();
        const matched = findOpenWishlist(profile, cleanQuery);
        if (!matched) {
          await sendTelegramMessage(chatId, `Item wishlist "${cleanQuery || queryPart}" tidak ditemukan.\n\n${buildWishlistText(profile)}`, threadId);
          return { ok: true, mode: "wishlist_not_found" };
        }
        if (explicitWalletId) {
          const res = await buyWishlist(userId, matched.id, { walletId: explicitWalletId, logTx: true });
          const w = res?.profile?.wallets?.find((x) => x.id === explicitWalletId);
          await sendTelegramMessage(
            chatId,
            `🛍️ *Wishlist Terbeli!*\n• Item: *${res.item.name}*\n• Nominal: *${formatRupiah(res.payAmount)}*` +
              (w ? `\n• Sumber Dana: ${walletEmoji(w)} *${w.name}* → Sisa *${formatRupiah(w.balance)}*` : ""),
            threadId
          );
          return { ok: true, mode: "wishlist_bought_direct", wishId: matched.id };
        }
        await sendWishlistBuyPrompt(chatId, threadId, matched, profile);
        return { ok: true, mode: "wishlist_buy_pick_wallet", wishId: matched.id };
      }

      // Foto Struk / QRIS / Mutasi
      if (photos && photos.length > 0) {
        try {
          const largestPhoto = photos[photos.length - 1];
          const base64 = await fetchTelegramPhotoBase64(largestPhoto.file_id);
          const items = (await parseReceiptImage(base64, "image/jpeg", text, profile.wallets || [])).map((it) => ({
            ...it,
            source: "telegram-photo",
          }));

          const transferItems = items.filter((it) => it.type === "transfer" && Number(it.amount) > 0);
          const regularItems = items.filter((it) => it.type !== "transfer");

          let latestProfile = profile;
          if (transferItems.length > 0) {
            const trLines = [];
            for (const tr of transferItems) {
              const trRes = await transferBetweenWallets(
                userId,
                tr.fromWalletId || "saqu",
                tr.toWalletId || "saqu_booster",
                tr.amount
              );
              if (!trRes.error) {
                latestProfile = trRes.profile;
                trLines.push(
                  `• ${walletEmoji(trRes.fromWallet)} *${trRes.fromWallet.name}* → ${walletEmoji(trRes.toWallet)} *${trRes.toWallet.name}*: *${formatRupiah(trRes.amount)}*`
                );
              }
            }
            if (trLines.length > 0) {
              await sendTelegramMessage(
                chatId,
                `🔁 *Transfer Internal Terdeteksi dari Mutasi* _(bukan pengeluaran)_:\n${trLines.join("\n")}`,
                threadId
              );
            }
          }

          if (regularItems.length > 0) {
            const res = await processParsedTransactions(userId, chatId, threadId, regularItems, latestProfile, transactions);
            return { ok: true, ...res, transfers: transferItems.length };
          }
          return { ok: true, mode: "photo_transfer_done", count: transferItems.length };
        } catch (err) {
          await sendTelegramMessage(chatId, `Maaf ${userCall}, struk gagal dibaca: ${err.message}`, threadId);
          return { ok: true };
        }
      }

      // Fast Queries: Kemarin / Hari ini (hanya jika bukan pertanyaan analitis seperti "paling boros apa ya?")
      const isAnalyticalQuestion =
        /\b(?:boros|paling|kenapa|mengapa|aman|mending|saran|rekomendasi|worth|cukup\s+ga|gimana|evaluasi|banding|bandingin|ngaruh)\b/i.test(lower);

      const isPastQuery =
        !hasNominal &&
        !isAnalyticalQuestion &&
        (lower.includes("kemarin") || lower.includes("kemaren") || lower.includes("tgl ") || lower.includes("tanggal ")) &&
        (lower.includes("keluar") || lower.includes("habis") || lower.includes("berapa") || lower.includes("belanja") || lower.includes("rekap"));

      if (isPastQuery) {
        const { date: targetDate } = parseNaturalDate(text);
        const startOfDay = startOfWibDay(targetDate);
        const endOfDay = new Date(startOfDay.getTime() + 86_400_000);
        const dayTxs = transactions.filter((t) => {
          const d = new Date(t.createdAt);
          return d >= startOfDay && d < endOfDay;
        });
        const daySpent = dayTxs.filter((t) => (t.type || "expense") !== "income").reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
        const dateName = targetDate.toLocaleDateString("id-ID", { weekday: "long", day: "numeric", month: "short", timeZone: "Asia/Jakarta" });
        const lines = dayTxs
          .map((t) => {
            const isInc = t.type === "income";
            const amtStr = isInc ? `*+${formatRupiah(t.amount)}*` : `*${formatRupiah(t.amount)}*`;
            return `${isInc ? "💚" : "🔻"} ${capitalizeFirst(t.item)} — ${amtStr} (${t.walletName || t.category})`;
          })
          .join("\n");
        const reply = dayTxs.length === 0
          ? `Pada *${dateName}*, ${userCall} tidak mencatat transaksi.`
          : `📊 *Transaksi ${dateName}*\n\n${lines}\n\n${MSG_DIVIDER}\nTotal Keluar: *${formatRupiah(daySpent)}*`;
        await sendTelegramMessage(chatId, reply, threadId);
        return { ok: true, mode: "fast_past_query" };
      }

      const isTodayQuery =
        !hasNominal &&
        !isAnalyticalQuestion &&
        ((lower.includes("hari ini") && (lower.includes("keluar") || lower.includes("habis") || lower.includes("berapa") || lower.includes("belanja"))) ||
          lower.includes("udah keluar berapa") ||
          lower.includes("pengeluaran hari ini"));

      if (isTodayQuery) {
        const startOfToday = startOfWibDay(new Date());
        const todayTxs = transactions.filter((t) => new Date(t.createdAt) >= startOfToday);
        const lines = todayTxs
          .map((t) => {
            const isInc = t.type === "income";
            const amtStr = isInc ? `*+${formatRupiah(t.amount)}*` : `*${formatRupiah(t.amount)}*`;
            return `${isInc ? "💚" : "🔻"} ${capitalizeFirst(t.item)} — ${amtStr} (${t.walletName || t.category})`;
          })
          .join("\n");
        const reply = todayTxs.length === 0
          ? `Hari ini ${userCall} belum mencatat transaksi. Jatah aman: *${formatRupiah(analytics.budget.safeDailySpend)}*.`
          : `📊 *Transaksi Hari Ini*\n\n${lines}\n\n${MSG_DIVIDER}\nTotal Keluar: *${formatRupiah(analytics.budget.todaySpent)}*\nSisa Jatah Hari Ini: *${formatRupiah(analytics.budget.todayRemaining)}*`;
        await sendTelegramMessage(chatId, reply, threadId);
        return { ok: true, mode: "fast_today_query" };
      }

      // ==========================================
      // SMART LLM UNIFIED ROUTER
      // ==========================================
      const analysis = await analyzeUserMessage(text, profile, transactions, messageTime);

      // 1. EXECUTE_OPS (Multi-op lengkap)
      if (analysis.action === "EXECUTE_OPS") {
        const debtUpdates = Array.isArray(analysis.debtUpdates) ? analysis.debtUpdates : [];
        const txEdits = Array.isArray(analysis.txEdits) ? analysis.txEdits : [];
        const newTxs = Array.isArray(analysis.transactions) ? analysis.transactions : [];
        const rawTransfers = Array.isArray(analysis.transfers)
          ? analysis.transfers.filter((t) => Number(t?.amount) > 0)
          : [];
        const wishlistUpdates = Array.isArray(analysis.wishlistUpdates) ? analysis.wishlistUpdates : [];
        const installmentUpdates = Array.isArray(analysis.installmentUpdates) ? analysis.installmentUpdates : [];
        const potUpdates = Array.isArray(analysis.potUpdates) ? analysis.potUpdates : [];
        const paydayUpdates = Array.isArray(analysis.paydayUpdates) ? analysis.paydayUpdates : [];
        const profileUpdates = analysis.profileUpdates && typeof analysis.profileUpdates === "object" ? analysis.profileUpdates : null;

        const hasOtherNonTransferOps =
          txEdits.length > 0 ||
          newTxs.length > 0 ||
          wishlistUpdates.length > 0 ||
          installmentUpdates.length > 0 ||
          potUpdates.length > 0 ||
          paydayUpdates.length > 0 ||
          Boolean(profileUpdates);

        // Kasus khusus: 1 pelunasan/cicil utang-piutang saja -> pakai alur wallet picker interaktif
        if (
          debtUpdates.length === 1 &&
          (debtUpdates[0]?.op === "settle" || debtUpdates[0]?.op === "partial_settle") &&
          rawTransfers.length === 0 &&
          !hasOtherNonTransferOps
        ) {
          const d = debtUpdates[0];
          const matched = findOpenDebt(profile, d.person, d.type);
          if (!matched) {
            await sendTelegramMessage(chatId, `Tidak ditemukan utang/piutang terbuka atas nama *${d.person}*.\n\n${buildDebtsListText(profile)}`, threadId);
            return { ok: true, mode: "debt_settle_not_found" };
          }
          const finalAmount = d.amount > 0 ? d.amount : matched.amount;
          if (!finalAmount || finalAmount <= 0) {
            await sendTelegramMessage(chatId, `Nominal *${matched.person}* belum diisi ${userCall}. Sebutkan nominalnya juga ya.`, threadId);
            return { ok: true, mode: "debt_settle_need_amount" };
          }
          const isExplicitFull = /\b(?:lunas|lunasin|full|semua|beres|impas|ikhlas)\b/i.test(text);
          const isPartial =
            (d.op === "partial_settle" || (Number(matched.amount) > 0 && finalAmount < Number(matched.amount) && !isExplicitFull)) &&
            Number(matched.amount) > 0 &&
            finalAmount < Number(matched.amount);

          const isPiutang = matched.type === "piutang";
          const explicitW = d.walletId ? resolveWallet(profile, d.walletId) : null;
          const txItem = {
            type: isPiutang ? "income" : "expense",
            amount: finalAmount,
            item: isPartial
              ? isPiutang
                ? `Cicil piutang ${matched.person}`
                : `Cicil utang ${matched.person}`
              : isPiutang
              ? `Pelunasan piutang ${matched.person}`
              : `Bayar utang ${matched.person}`,
            category: isPiutang ? "Pemasukan" : "Tagihan",
            intent: isPiutang ? "INCOME" : "NEED",
            walletId: explicitW?.id || "",
            walletName: explicitW?.name || "",
            paymentMethod: explicitW?.name || "QRIS",
            createdAt: messageTime.toISOString(),
            timeKnown: true,
            notes: matched.note || "",
            source: "telegram-debt",
          };
          const res = await processParsedTransactions(userId, chatId, threadId, [txItem], profile, transactions, {
            settleDebtId: isPartial ? null : matched.id,
            partialDebtSettlement: isPartial ? { debtId: matched.id, payAmount: finalAmount } : null,
            extraNote: analysis.assistantNote || "",
            customPrompt: isPiutang
              ? `💚 *${isPartial ? "Cicilan" : "Pelunasan"} piutang ${matched.person} masuk ke dana mana, ${userCall}?*`
              : `🔻 *${isPartial ? "Cicil" : "Bayar"} utang ${matched.person} pakai dana mana, ${userCall}?*`,
          });
          return { ok: true, ...res, partialDebt: isPartial };
        }

        let curProfile = profile;
        const summaryLines = [];
        const splitButtons = [];
        const pendingWishBuys = [];
        const pendingDebtTxs = [];
        const pendingDebtSettlements = [];

        // 1a-pre. Pisahkan transfers yang sudah lengkap vs menunggu pilihan dompet
        const readyTransfers = [];
        const pendingTransfers = [];
        for (const tr of rawTransfers) {
          const fromW = tr.fromWalletId ? resolveWallet(curProfile, tr.fromWalletId) : null;
          const toW = tr.toWalletId ? resolveWallet(curProfile, tr.toWalletId) : null;
          const fromId = fromW?.id || "";
          const toId = toW?.id || "";
          if (fromId && toId) {
            if (fromId === toId) {
              summaryLines.push(`⚠️ Dompet asal dan tujuan sama (*${fromW.name}*).`);
            } else {
              readyTransfers.push({ fromWalletId: fromId, toWalletId: toId, amount: tr.amount, note: tr.note || "" });
            }
          } else if (fromId || toId) {
            pendingTransfers.push({ fromWalletId: fromId, toWalletId: toId, amount: tr.amount, note: tr.note || "" });
          }
        }

        const auditBalances = Array.isArray(analysis.auditBalances) ? analysis.auditBalances : [];
        const hasOnlyReadyTransfers =
          readyTransfers.length > 0 &&
          pendingTransfers.length === 0 &&
          debtUpdates.length === 0 &&
          !hasOtherNonTransferOps;

        if (hasOnlyReadyTransfers) {
          const trRes = await executeAndConfirmTransfers(userId, chatId, threadId, readyTransfers);
          if (auditBalances.length > 0) {
            const postProfile = trRes?.profile || (await getUserProfile(userId));
            await sendAuditBalancePrompt(userId, chatId, threadId, postProfile, auditBalances, userCall);
          }
          return { ok: true, mode: "transfer_done", count: readyTransfers.length };
        }

        if (readyTransfers.length > 0) {
          for (const tr of readyTransfers) {
            const res = await transferBetweenWallets(userId, tr.fromWalletId, tr.toWalletId, tr.amount);
            if (res.error) {
              summaryLines.push(`⚠️ Pindah dana gagal: ${res.error}`);
            } else {
              curProfile = res.profile;
              summaryLines.push(
                `🔁 *${res.fromWallet.name}* → *${res.toWallet.name}*: *${formatRupiah(res.amount)}*${tr.note ? ` _(${tr.note})_` : ""}`
              );
            }
          }
        }

        // 1a. Proses batch debtUpdates (add / set / settle / partial_settle / adjust / simplify / delete)
        for (const d of debtUpdates) {
          if (!d) continue;
          const op = String(d.op || "upsert").toLowerCase();
          if (op === "simplify") {
            const sRes = await simplifyDebts(userId);
            if (sRes?.profile) curProfile = sRes.profile;
            if (sRes?.simplified?.length > 0) {
              for (const s of sRes.simplified) {
                summaryLines.push(
                  s.resultType === "impas"
                    ? `⚖️ Impas *${s.person}*: Piutang ${formatRupiah(s.prevPiutang)} − Utang ${formatRupiah(s.prevUtang)} → *LUNAS (Rp 0)*`
                    : `⚖️ Impas *${s.person}*: Sisa ${s.resultType} *${formatRupiah(s.resultAmount)}*`
                );
              }
            } else {
              summaryLines.push(`ℹ️ Belum ada pasangan utang & piutang dengan nama yang sama untuk diimpaskan.`);
            }
            continue;
          }

          if (!d.person) continue;

          if (op === "delete") {
            const matched = findOpenDebt(curProfile, d.person, d.type);
            if (matched) {
              curProfile = await deleteDebt(userId, matched.id);
              summaryLines.push(`🗑️ Hapus ${matched.type} *${matched.person}* (${matched.amount ? formatRupiah(matched.amount) : "?"})`);
            } else {
              summaryLines.push(`⚠️ ${d.type || "Utang/piutang"} *${d.person}* tidak ditemukan.`);
            }
          } else if (op === "adjust") {
            const matched = findOpenDebt(curProfile, d.person, d.type);
            if (matched && Number(d.delta) !== 0) {
              const adj = await adjustDebtAmount(userId, matched.id, { delta: d.delta, reason: d.note || "" });
              if (adj?.profile) curProfile = adj.profile;
              if (adj?.mode === "settled") {
                summaryLines.push(`✅ Sesuaikan ${matched.type} *${matched.person}*: *LUNAS (Rp 0)*`);
              } else if (adj?.debt) {
                summaryLines.push(
                  `✏️ Sesuaikan ${adj.debt.type} *${adj.debt.person}*: ${formatRupiah(adj.prevAmount)} → *${formatRupiah(adj.debt.amount)}*`
                );
              }
            } else {
              summaryLines.push(`⚠️ ${d.type || "Utang/piutang"} *${d.person}* tidak ditemukan atau selisih 0.`);
            }
          } else if (op === "partial_settle" || op === "settle") {
            const matched = findOpenDebt(curProfile, d.person, d.type);
            if (!matched) {
              summaryLines.push(`⚠️ ${d.type || "Utang/piutang"} *${d.person}* tidak ditemukan.`);
              continue;
            }
            const payAmt = d.amount > 0 ? d.amount : matched.amount;
            const isExplicitFull = /\b(?:lunas|lunasin|full|semua|beres|impas|ikhlas)\b/i.test(text);
            const isPartial =
              (op === "partial_settle" ||
                (payAmt > 0 && Number(matched.amount) > 0 && payAmt < Number(matched.amount) && !isExplicitFull)) &&
              payAmt > 0 &&
              Number(matched.amount) > 0 &&
              payAmt < Number(matched.amount);

            const explicitW = d.walletId ? resolveWallet(curProfile, d.walletId) : null;
            const hasActiveWallets = (curProfile?.wallets || []).some((w) => !w.locked);
            const isPiutang = matched.type === "piutang";
            const debtTxItem =
              payAmt > 0
                ? {
                    type: isPiutang ? "income" : "expense",
                    amount: payAmt,
                    item: isPartial
                      ? isPiutang
                        ? `Cicil piutang ${matched.person}`
                        : `Cicil utang ${matched.person}`
                      : isPiutang
                        ? `Pelunasan piutang ${matched.person}`
                        : `Bayar utang ${matched.person}`,
                    category: isPiutang ? "Pemasukan" : "Tagihan",
                    intent: isPiutang ? "INCOME" : "NEED",
                    walletId: explicitW?.id || "",
                    walletName: explicitW?.name || "",
                    paymentMethod: explicitW?.name || "QRIS",
                    createdAt: messageTime.toISOString(),
                    timeKnown: true,
                    notes: matched.note || "",
                    source: "telegram-debt",
                  }
                : null;

            if (!explicitW && debtTxItem && hasActiveWallets) {
              pendingDebtTxs.push(debtTxItem);
              pendingDebtSettlements.push({
                debtId: matched.id,
                isPartial,
                payAmount: payAmt,
                reason: d.note || "cicil",
              });
            } else if (isPartial) {
              const adj = await adjustDebtAmount(userId, matched.id, { delta: -payAmt, reason: d.note || "cicil" });
              if (adj?.profile) curProfile = adj.profile;
              if (explicitW && debtTxItem) {
                await addTransaction(userId, debtTxItem);
                curProfile = await getUserProfile(userId);
                summaryLines.push(
                  `✅ Cicil ${matched.type} *${matched.person}* (${formatRupiah(payAmt)} • ${explicitW.name}) → Sisa *${formatRupiah(adj?.debt?.amount ?? 0)}*`
                );
              } else {
                summaryLines.push(
                  `✅ Cicil ${matched.type} *${matched.person}* (${formatRupiah(payAmt)}) → Sisa *${formatRupiah(adj?.debt?.amount ?? 0)}*`
                );
              }
            } else {
              const settled = await updateDebt(userId, matched.id, { status: "paid" });
              if (settled?.profile) curProfile = settled.profile;
              if (explicitW && debtTxItem) {
                await addTransaction(userId, debtTxItem);
                curProfile = await getUserProfile(userId);
                summaryLines.push(`✅ Lunas ${matched.type} *${matched.person}* (${formatRupiah(payAmt)} • ${explicitW.name})`);
              } else {
                summaryLines.push(`✅ Lunas ${matched.type} *${matched.person}* (${payAmt ? formatRupiah(payAmt) : "?"})`);
              }
            }
          } else {
            const amt = d.amountUnknown || !d.amount || d.amount <= 0 ? null : d.amount;
            const res = await upsertDebt(userId, {
              type: d.type || "utang",
              person: d.person,
              amount: amt,
              note: d.note || "",
              targetWalletId: "",
              additive: op === "add",
            });
            curProfile = res.profile;
            let walletNote = "";
            if (op === "add" && res.debt.type === "piutang" && amt > 0 && d.walletId) {
              const srcW = resolveWallet(curProfile, d.walletId);
              if (srcW && !srcW.locked) {
                const adj = await adjustWalletBalance(userId, srcW.id, -amt);
                if (adj?.profile) curProfile = adj.profile;
                if (adj?.wallet) {
                  walletNote = ` _(potong ${srcW.name} → sisa ${formatRupiah(adj.wallet.balance)})_`;
                }
              }
            }
            const tag = res.debt.type === "piutang" ? "🟢 Piutang" : "🔴 Utang";
            const nextStr = res.debt.amount === null ? "_nominal ?_" : `*${formatRupiah(res.debt.amount)}*`;
            if (res.mode === "added_amount") {
              const prevStr = res.prevAmount === null ? "Rp 0" : formatRupiah(res.prevAmount);
              summaryLines.push(`${tag} *${res.debt.person}*: ${prevStr} + ${formatRupiah(res.addedAmount)} → ${nextStr}${walletNote}`);
            } else if (res.mode === "updated") {
              const prevStr = res.prevAmount === null ? "?" : formatRupiah(res.prevAmount);
              summaryLines.push(`${tag} *${res.debt.person}*: ${prevStr} → ${nextStr}${walletNote}`);
            } else if (res.mode === "unchanged") {
              summaryLines.push(`${tag} *${res.debt.person}*: tetap ${nextStr}${walletNote}`);
            } else {
              summaryLines.push(`${tag} *${res.debt.person}*: ${nextStr} _(baru)_${walletNote}`);
            }
          }
        }

        // 1b. Proses txEdits (edit nominal / split / pindah dompet / update metadata / hapus transaksi lama)
        for (const e of txEdits) {
          const targetTx = findTransaction(transactions, e.txId) || findTransaction(transactions, e.itemQuery);
          if (!targetTx) {
            summaryLines.push(`⚠️ Transaksi "${e.itemQuery || e.txId || "?"}" tidak ditemukan di riwayat terbaru.`);
            continue;
          }
          const op = String(e.op || "edit").toLowerCase();
          if (op === "delete") {
            await deleteTransaction(userId, targetTx.id, { revertWallet: true });
            curProfile = await getUserProfile(userId);
            summaryLines.push(
              `🗑️ Hapus *${targetTx.item}* (${formatRupiah(targetTx.amount)}${targetTx.walletName ? ` • saldo ${targetTx.walletName} dikembalikan` : ""})`
            );
          } else if (op === "change_wallet" && e.newWalletId) {
            const res = await changeTransactionWallet(userId, targetTx.id, e.newWalletId);
            if (res) {
              curProfile = res.profile;
              summaryLines.push(
                `🔄 Pindah dana *${res.transaction.item}* (${formatRupiah(res.transaction.amount)}): ${targetTx.walletName || "-"} → *${res.wallet.name}*`
              );
            } else {
              summaryLines.push(`⚠️ Dompet "${e.newWalletId}" tidak ditemukan untuk *${targetTx.item}*.`);
            }
          } else if (op === "split" && Number(e.newAmount) > 0) {
            const res = await editTransactionAmount(userId, targetTx.id, e.newAmount, {
              item: e.newItem || null,
              notes: e.note || `Bagi dua dari ${formatRupiah(targetTx.amount)}`,
              adjustWallet: false,
            });
            summaryLines.push(`✂️ Split *${targetTx.item}*: ${formatRupiah(res.oldAmount)} → *${formatRupiah(res.newAmount)}* _(porsi ${userCall})_`);
            if (res.diff > 0) {
              summaryLines.push(
                `   ↳ Selisih *${formatRupiah(res.diff)}* belum mengubah saldo ${targetTx.walletName || "dompet"} — pilih status patungannya:`
              );
              if (targetTx.walletId) {
                splitButtons.push([
                  {
                    text: `✅ Udah dibayar (+${formatRupiah(res.diff)} → ${targetTx.walletName || targetTx.walletId})`,
                    callback_data: `split_refund:${targetTx.walletId}:${res.diff}`,
                  },
                ]);
              }
              splitButtons.push([
                {
                  text: `🧾 Belum bayar (Catat Piutang ${formatRupiah(res.diff)})`,
                  callback_data: `split_debt:${targetTx.id}:${res.diff}`,
                },
              ]);
              splitButtons.push([{ text: "👌 Biarkan Saldo Tetap", callback_data: "split_ignore" }]);
            }
          } else {
            const hasAmountChange = Number(e.newAmount) > 0 && Number(e.newAmount) !== Number(targetTx.amount);
            let latestTx = targetTx;
            if (hasAmountChange) {
              const res = await editTransactionAmount(userId, targetTx.id, e.newAmount, {
                item: e.newItem ? cleanItemName(e.newItem) : null,
                notes: e.note || null,
                adjustWallet: true,
              });
              if (res?.transaction) latestTx = res.transaction;
              curProfile = await getUserProfile(userId);
              summaryLines.push(
                `✏️ Revisi *${latestTx.item}*: ${formatRupiah(res.oldAmount)} → *${formatRupiah(res.newAmount)}*${targetTx.walletName ? ` _(saldo ${targetTx.walletName} disesuaikan)_` : ""}`
              );
            }

            const metaPatch = {};
            if (!hasAmountChange && e.newItem) metaPatch.item = cleanItemName(e.newItem).slice(0, 80);
            if (e.newIntent) metaPatch.intent = e.newIntent;
            if (e.newCategory) metaPatch.category = e.newCategory;
            if (!hasAmountChange && e.note) metaPatch.notes = e.note;
            if (e.newDateHint) {
              metaPatch.createdAt = parseNaturalDate(e.newDateHint, messageTime).date.toISOString();
              metaPatch.timeKnown = true;
            }
            if (Object.keys(metaPatch).length > 0) {
              latestTx = (await updateTransaction(userId, targetTx.id, metaPatch)) || latestTx;
            }
            if (e.newWalletId && e.newWalletId !== targetTx.walletId) {
              const wRes = await changeTransactionWallet(userId, targetTx.id, e.newWalletId);
              if (wRes) {
                curProfile = wRes.profile;
                latestTx = wRes.transaction;
              }
            }
            if (!hasAmountChange) {
              const metaBits = [
                e.newIntent ? `intent ${e.newIntent}` : "",
                e.newCategory ? `kategori ${e.newCategory}` : "",
                e.newItem ? `item "${latestTx.item}"` : "",
                e.newWalletId ? `dompet ${latestTx.walletName || e.newWalletId}` : "",
                e.newDateHint ? `waktu ${e.newDateHint}` : "",
                e.note ? `catatan "${e.note}"` : "",
              ].filter(Boolean);
              summaryLines.push(
                `✏️ Update *${latestTx.item}* (${formatRupiah(latestTx.amount)})${metaBits.length ? `: ${metaBits.join(", ")}` : ""}`
              );
            }
          }
        }

        // 1b-2. Proses wishlistUpdates (add / buy / update / delete)
        for (const w of wishlistUpdates) {
          if (w.op === "add") {
            const added = await addWishlist(userId, {
              name: w.name,
              price: w.price,
              saved: w.saved,
              url: w.url,
              priority: w.priority || "medium",
              note: w.note,
            });
            curProfile = added.profile;
            summaryLines.push(
              `🛍️ Tambah Wishlist *${added.item.name}*: *${added.item.price > 0 ? formatRupiah(added.item.price) : "harga belum diisi"}*`
            );
          } else {
            const matched = findOpenWishlist(curProfile, w.wishlistId || w.name);
            if (!matched) {
              summaryLines.push(`⚠️ Wishlist "${w.name || w.wishlistId}" tidak ditemukan.`);
              continue;
            }
            if (w.op === "delete") {
              curProfile = await deleteWishlist(userId, matched.id);
              summaryLines.push(`🗑️ Hapus Wishlist *${matched.name}*`);
            } else if (w.op === "update") {
              const patch = {};
              if (w.price > 0) patch.price = w.price;
              if (w.saved > 0) patch.saved = w.saved;
              if (w.priority) patch.priority = w.priority;
              if (w.url) patch.url = w.url;
              if (w.note) patch.note = w.note;
              const upd = await updateWishlist(userId, matched.id, patch);
              if (upd?.profile) curProfile = upd.profile;
              summaryLines.push(`✏️ Update Wishlist *${upd?.item?.name || matched.name}*: *${formatRupiah(upd?.item?.price ?? matched.price)}*`);
            } else if (w.op === "buy") {
              const explicitW = w.walletId ? resolveWallet(curProfile, w.walletId) : null;
              if (explicitW) {
                const res = await buyWishlist(userId, matched.id, {
                  walletId: explicitW.id,
                  amount: w.price > 0 ? w.price : null,
                  logTx: true,
                });
                if (res?.profile) curProfile = res.profile;
                const wAfter = curProfile.wallets.find((x) => x.id === explicitW.id);
                summaryLines.push(
                  `🛍️ Beli Wishlist *${res.item.name}* (${formatRupiah(res.payAmount)} • ${explicitW.name}${wAfter ? ` → sisa ${formatRupiah(wAfter.balance)}` : ""})`
                );
              } else {
                pendingWishBuys.push(matched);
              }
            }
          }
        }

        // 1b-3. Proses installmentUpdates (Piutang Cicilan Berjangka: pay / add / update / delete)
        for (const it of installmentUpdates) {
          if (it.op === "add") {
            const added = await addInstallment(userId, {
              person: it.person || "Anonim",
              label: it.label || `Cicilan ${it.person || "Anonim"}`,
              totalAmount: it.totalAmount || it.monthlyAmount * Math.max(1, it.totalMonths || 1),
              monthlyAmount: it.monthlyAmount || it.amount,
              totalMonths: it.totalMonths || 1,
              dueDay: it.dueDay || 27,
              targetWalletId: it.walletId || "",
              note: it.note || "",
            });
            curProfile = added.profile;
            summaryLines.push(
              `📆 Tambah Cicilan *${added.installment.label}*: *${formatRupiah(added.installment.monthlyAmount)}*/bln (${added.installment.totalMonths} bln)`
            );
          } else {
            const matched = findOpenInstallment(curProfile, it.installmentId || it.person || it.label);
            if (!matched) {
              summaryLines.push(`⚠️ Cicilan "${it.label || it.person || it.installmentId}" tidak ditemukan.`);
              continue;
            }
            if (it.op === "delete") {
              curProfile = await deleteInstallment(userId, matched.id);
              summaryLines.push(`🗑️ Hapus Cicilan *${matched.label || matched.person}*`);
            } else if (it.op === "update") {
              const patch = {};
              if (it.monthlyAmount > 0) patch.monthlyAmount = it.monthlyAmount;
              if (it.totalAmount > 0) patch.totalAmount = it.totalAmount;
              if (it.dueDay > 0) patch.dueDay = it.dueDay;
              if (it.note) patch.note = it.note;
              const upd = await updateInstallment(userId, matched.id, patch);
              if (upd?.profile) curProfile = upd.profile;
              summaryLines.push(`✏️ Update Cicilan *${matched.label || matched.person}*`);
            } else {
              const payW = (it.walletId || matched.targetWalletId)
                ? resolveWallet(curProfile, it.walletId || matched.targetWalletId)
                : null;
              const res = await recordInstallmentPayment(userId, matched.id, {
                amount: it.amount > 0 ? it.amount : null,
                walletId: payW?.id || "",
                logTx: true,
                note: it.note || "",
              });
              if (res?.profile) curProfile = res.profile;
              if (res?.alreadyPaid) {
                summaryLines.push(`ℹ️ Cicilan *${matched.label || matched.person}* sudah lunas.`);
              } else if (res?.installment) {
                const upd = res.installment;
                const rem = Math.max(0, (upd.totalAmount || 0) - (upd.paidAmount || 0));
                const wAfter = payW ? curProfile.wallets.find((w) => w.id === payW.id) : null;
                summaryLines.push(
                  `✅ Cicilan *${upd.label || upd.person}*: *+${formatRupiah(res.payAmount)}* (${upd.paidCount}/${upd.totalMonths} bln${res.isDone ? " — LUNAS!" : `, sisa ${formatRupiah(rem)}`})` +
                    (wAfter ? ` • *${wAfter.name}* kini *${formatRupiah(wAfter.balance)}*` : "")
                );
              }
            }
          }
        }

        // 1b-4. Proses potUpdates (Nabung ke Pos Tabungan)
        for (const p of potUpdates) {
          const targetPot = findSavingsPot(curProfile, p.potId || p.potName);
          if (!targetPot) {
            summaryLines.push(`⚠️ Pos tabungan "${p.potName || p.potId}" tidak ditemukan.`);
            continue;
          }
          const res = await addToPot(userId, { id: targetPot.id }, p.amount);
          if (!res?.pot) {
            summaryLines.push(`⚠️ Gagal menyetor ke pos *${targetPot.name}*.`);
            continue;
          }
          let fromWalletNote = "";
          if (p.fromWalletId) {
            const fromW = resolveWallet(curProfile, p.fromWalletId);
            if (fromW && fromW.id !== targetPot.walletId) {
              const adj = await adjustWalletBalance(userId, fromW.id, -p.amount);
              if (adj?.profile) curProfile = adj.profile;
              fromWalletNote = ` dari *${fromW.name}*`;
            } else {
              curProfile = await getUserProfile(userId);
            }
          } else {
            curProfile = await getUserProfile(userId);
          }
          const pct = res.pot.target > 0 ? Math.min(100, Math.round((res.pot.saved / res.pot.target) * 100)) : 0;
          summaryLines.push(
            `💰 Nabung *${res.pot.name}*${fromWalletNote}: *+${formatRupiah(p.amount)}* → Terkumpul *${formatRupiah(res.pot.saved)}*${res.pot.target > 0 ? ` / ${formatRupiah(res.pot.target)} (${pct}%)` : ""}`
          );
        }

        // 1b-5. Proses paydayUpdates (Centang Checklist Bagi Gaji)
        if (paydayUpdates.length > 0) {
          const curAnalytics = computeAnalytics(curProfile, transactions);
          const pcItems = curAnalytics?.paydayChecklist?.items || [];
          for (const pd of paydayUpdates) {
            const q = String(pd.stepQuery || pd.stepId || "").toLowerCase().trim();
            const step =
              pcItems.find((x) => x.id === pd.stepId) ||
              pcItems.find((x) => q && x.label.toLowerCase().includes(q)) ||
              pcItems.find((x) => {
                const words = q.split(/\s+/).filter((w) => w.length >= 3);
                return words.some((w) => x.label.toLowerCase().includes(w));
              });
            if (!step) {
              summaryLines.push(`⚠️ Item checklist gajian "${pd.stepQuery || pd.stepId}" tidak ditemukan.`);
              continue;
            }
            const res = await executePaydayStep(userId, step.id, { applyWallet: true });
            if (res?.profile) curProfile = res.profile;
            if (res?.alreadyDone) {
              summaryLines.push(`ℹ️ Checklist *${step.label}* sudah selesai sebelumnya.`);
            } else if (res?.error) {
              summaryLines.push(`⚠️ Checklist *${step.label}*: ${res.error}`);
            } else if (res?.step) {
              summaryLines.push(`✅ Checklist Gajian *${res.step.label}* (${formatRupiah(res.step.amount)}) selesai!`);
            }
          }
        }

        // 1b-6. Proses profileUpdates (gaji / tanggal gajian)
        if (profileUpdates) {
          const patch = {};
          if (profileUpdates.monthlyIncome > 0) patch.monthlyIncome = profileUpdates.monthlyIncome;
          if (profileUpdates.paydayDate >= 1 && profileUpdates.paydayDate <= 28) patch.paydayDate = profileUpdates.paydayDate;
          if (Object.keys(patch).length > 0) {
            curProfile = await saveUserProfile(userId, patch);
            summaryLines.push(
              `⚙️ Profil diperbarui: Gaji *${formatRupiah(curProfile.monthlyIncome)}* (Gajian tgl *${curProfile.paydayDate}*)`
            );
          }
        }

        if (summaryLines.length > 0) {
          const cleanNote = analysis.assistantNote ? normalizeAssistantNote(analysis.assistantNote) : "";
          const assistantFooter = cleanNote ? `\n\n💬 ${cleanNote}` : "";
          await sendTelegramMessage(
            chatId,
            `✅ *Siap ${userCall}, perubahan sudah ${agentMeta.selfRef} catat:*\n\n${summaryLines.join("\n")}${assistantFooter}`,
            threadId,
            splitButtons.length ? { inline_keyboard: splitButtons } : null
          );
        }

        for (const matchedWish of pendingWishBuys) {
          await sendWishlistBuyPrompt(chatId, threadId, matchedWish, curProfile);
        }

        const allNewTxs = [...pendingDebtTxs, ...newTxs];

        if (pendingTransfers.length > 0) {
          const latestProfile = summaryLines.length > 0 ? await getUserProfile(userId) : curProfile;
          const latestTxs = summaryLines.length > 0 ? await getTransactions(userId, 250) : transactions;
          let pendingItems = [];
          let activeProfile = latestProfile;

          if (allNewTxs.length > 0) {
            const allReady = allNewTxs.every((s) => s.walletId && s.timeKnown !== false);
            if (allReady) {
              await saveAndConfirmTransactions(userId, chatId, threadId, allNewTxs, latestProfile, latestTxs, {
                debtSettlements: pendingDebtSettlements,
              });
              activeProfile = await getUserProfile(userId);
            } else {
              pendingItems = allNewTxs;
            }
          }

          await saveUserProfile(userId, {
            pendingWalletSelection: {
              mode: "transfer",
              transfers: pendingTransfers,
              items: pendingItems,
              debtSettlements: pendingItems.length > 0 ? pendingDebtSettlements : [],
              pendingAuditBalances: auditBalances,
              createdAt: new Date().toISOString(),
            },
          });
          await sendTransferWalletPrompt(chatId, threadId, pendingTransfers, activeProfile, pendingItems);
          return { ok: true, mode: "transfer_pending_wallet", count: pendingTransfers.length };
        }

        // 1c. Jika ada transaksi baru di pesan yang sama, catat sekalian
        if (allNewTxs.length > 0) {
          const latestProfile = summaryLines.length > 0 ? await getUserProfile(userId) : curProfile;
          const latestTxs = summaryLines.length > 0 ? await getTransactions(userId, 250) : transactions;
          const res = await processParsedTransactions(userId, chatId, threadId, allNewTxs, latestProfile, latestTxs, {
            debtSettlements: pendingDebtSettlements,
            extraNote: summaryLines.length === 0 ? analysis.assistantNote || "" : "",
            pendingAuditBalances: auditBalances,
          });
          return {
            ok: true,
            mode: "execute_ops",
            ...res,
            transfers: readyTransfers.length,
            debts: debtUpdates.length,
            edits: txEdits.length,
            wishlists: wishlistUpdates.length,
            installments: installmentUpdates.length,
            pots: potUpdates.length,
          };
        }

        if (auditBalances.length > 0) {
          const latestProfile = summaryLines.length > 0 ? await getUserProfile(userId) : curProfile;
          await sendAuditBalancePrompt(userId, chatId, threadId, latestProfile, auditBalances, userCall);
        }

        if (pendingWishBuys.length > 0 && summaryLines.length === 0) {
          return { ok: true, mode: "wishlist_buy_pick_wallet", wishId: pendingWishBuys[0].id };
        }

        return {
          ok: true,
          mode: "execute_ops",
          transfers: readyTransfers.length,
          debts: debtUpdates.length,
          edits: txEdits.length,
          wishlists: wishlistUpdates.length,
          installments: installmentUpdates.length,
          pots: potUpdates.length,
        };
      }

      // 1d. Legacy fallback LOG_TRANSACTIONS
      if (analysis.action === "LOG_TRANSACTIONS" && Array.isArray(analysis.transactions) && analysis.transactions.length > 0) {
        const res = await processParsedTransactions(userId, chatId, threadId, analysis.transactions, profile, transactions);
        return { ok: true, ...res };
      }

      // 2. TRANSFER / BAYAR SPAYLATER (legacy single)
      if (analysis.action === "TRANSFER" && analysis.transfer?.amount > 0) {
        const tr = analysis.transfer;
        const fromW = tr.fromWalletId ? resolveWallet(profile, tr.fromWalletId) : null;
        const toW = tr.toWalletId ? resolveWallet(profile, tr.toWalletId) : null;
        if (!fromW || !toW) {
          if (fromW || toW) {
            const pendingTransfers = [
              {
                fromWalletId: fromW?.id || "",
                toWalletId: toW?.id || "",
                amount: tr.amount,
                note: tr.note || "",
              },
            ];
            await saveUserProfile(userId, {
              pendingWalletSelection: { mode: "transfer", transfers: pendingTransfers, items: [], createdAt: new Date().toISOString() },
            });
            await sendTransferWalletPrompt(chatId, threadId, pendingTransfers, profile);
            return { ok: true, mode: "transfer_pending_wallet", count: 1 };
          }
          await sendTelegramMessage(chatId, `Maaf ${userCall}, dompet asal/tujuan tidak ditemukan.`, threadId);
          return { ok: true, mode: "transfer_error" };
        }
        await executeAndConfirmTransfers(userId, chatId, threadId, [
          { fromWalletId: fromW.id, toWalletId: toW.id, amount: tr.amount, note: tr.note || "" },
        ]);
        return { ok: true, mode: "transfer_done" };
      }

      // 3. AUDIT_BALANCE
      if (analysis.action === "AUDIT_BALANCE" && Array.isArray(analysis.auditBalances) && analysis.auditBalances.length > 0) {
        return sendAuditBalancePrompt(userId, chatId, threadId, profile, analysis.auditBalances, userCall);
      }

      // 4. BILL_PAID
      if (analysis.action === "BILL_PAID" && analysis.billPayment?.billName) {
        const bp = analysis.billPayment;
        const fc = findFixedCost(profile, bp.billName);
        if (!fc) {
          await sendTelegramMessage(chatId, `Maaf ${userCall}, tagihan rutin "${bp.billName}" tidak ditemukan di daftar fixed costs.`, threadId);
          return { ok: true, mode: "bill_not_found" };
        }
        const payAmt = bp.amount > 0 ? bp.amount : (fc.isSinkingFund && (fc.cycleMonths || 1) > 1 ? fc.amount * fc.cycleMonths : fc.amount);
        const explicitW = bp.walletId ? resolveWallet(profile, bp.walletId) : null;
        const txItem = {
          type: "expense",
          amount: payAmt,
          item: `Bayar ${fc.name.split("(")[0].trim()}`,
          category: "Tagihan",
          intent: "NEED",
          walletId: explicitW?.id || "",
          walletName: explicitW?.name || "",
          paymentMethod: explicitW?.name || "QRIS",
          createdAt: messageTime.toISOString(),
          timeKnown: true,
          source: "telegram-bill",
        };
        const res = await processParsedTransactions(userId, chatId, threadId, [txItem], profile, transactions, {
          payBillId: fc.id,
          customPrompt: `📌 *Bayar tagihan ${fc.name.split("(")[0].trim()} pakai dana mana, ${userCall}?*`,
        });
        return { ok: true, ...res };
      }

      // 5. BILL_QUERY
      if (analysis.action === "BILL_QUERY") {
        const { text: remText, replyMarkup } = buildReminderTelegramMessage(profile, analytics, { onlyUrgent: false });
        await sendTelegramMessage(chatId, remText, threadId, replyMarkup);
        return { ok: true, mode: "bill_query" };
      }

      // 6. DEBT_QUERY
      if (analysis.action === "DEBT_QUERY") {
        await sendTelegramMessage(chatId, buildDebtsListText(profile), threadId, buildDebtsReplyMarkup(profile));
        return { ok: true, mode: "debt_query" };
      }

      // 7. WALLET_QUERY
      if (analysis.action === "WALLET_QUERY") {
        const wq = analysis.walletQuery || {};
        const targetW = wq.walletId ? resolveWallet(profile, wq.walletId) : null;
        if (targetW) {
          await sendTelegramMessage(chatId, buildWalletHistoryText(targetW, transactions), threadId);
          return { ok: true, mode: "wallet_history_query" };
        }
        await sendTelegramMessage(chatId, buildWalletSummaryText(profile, analytics), threadId);
        return { ok: true, mode: "wallet_all_query" };
      }

      // 8. WISHLIST_QUERY / INSTALLMENT_QUERY / REKAP_QUERY / ANALISIS_QUERY / LAPORAN_QUERY / GAJIAN_QUERY / WEB_LINK / UNDO
      if (analysis.action === "WISHLIST_QUERY") {
        return sendWishlistViewReply(userId, chatId, threadId, profile);
      }
      if (analysis.action === "INSTALLMENT_QUERY") {
        await sendTelegramMessage(chatId, buildInstallmentsText(profile, userCall), threadId);
        return { ok: true, mode: "installment_query" };
      }
      if (analysis.action === "REKAP_QUERY") {
        return sendRekapReply(userId, chatId, threadId, profile, analytics);
      }
      if (analysis.action === "ANALISIS_QUERY") {
        return sendAnalisisReply(userId, chatId, threadId, profile, analytics, userCall);
      }
      if (analysis.action === "LAPORAN_QUERY") {
        return sendLaporanReply(userId, chatId, threadId, profile, transactions, analysis.reportPeriod || "current");
      }
      if (analysis.action === "GAJIAN_QUERY") {
        return sendGajianReply(userId, chatId, threadId, profile, analytics);
      }
      if (analysis.action === "WEB_LINK") {
        return sendWebLinkReply(userId, chatId, threadId, userCall);
      }
      if (analysis.action === "UNDO") {
        return sendUndoReply(userId, chatId, threadId, profile, agentMeta);
      }

      // 9. CLARIFY
      if (analysis.action === "CLARIFY") {
        const q =
          analysis.clarifyQuestion ||
          `Boleh perjelas sedikit maksudnya ${userCall}? Mau dicatat sebagai pengeluaran, pemasukan, transfer, atau utang/piutang?`;
        await sendTelegramMessage(chatId, q, threadId);
        return { ok: true, mode: "clarify" };
      }

      // 10. ADVISOR
      const cleanQuestion = text.replace(/^\/(?:tanya|ask|advisor)\s*/i, "").trim();
      const advResult = await askFinancialAdvisor(cleanQuestion, profile, analytics, transactions);
      await addAdvisorHistory(userId, { question: cleanQuestion, reply: advResult.reply, verdict: advResult.verdict });
      await sendTelegramMessage(chatId, advResult.reply, threadId);
      return { ok: true, mode: "advisor" };
    };

    const result = await replyLogStorage.run(sentLog, handleIncomingMessage);
    if (result && result._skipHistory !== true && text && sentLog.length > 0) {
      await appendChatHistory(userId, text, sentLog[sentLog.length - 1]).catch(() => {});
    }
    const { _skipHistory, ...publicResult } = result || { ok: true };
    return NextResponse.json(publicResult);
  } catch (err) {
    console.error("[Telegram Webhook] Error:", err);
    try {
      const body = await req.clone().json().catch(() => ({}));
      const msg = body?.message || body?.channel_post;
      if (msg?.chat?.id) {
        await sendTelegramMessage(msg.chat.id, `Maaf Tuan, terjadi kendala teknis: ${err.message}`, msg.message_thread_id);
      }
    } catch {}
    return NextResponse.json({ ok: true, error: err.message });
  }
}
