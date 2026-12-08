import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diablo-webhook-smoke-"));
process.env.DIABLO_USE_LOCAL_STORE = "1";
process.env.DIABLO_LOCAL_DATA_DIR = TEMP_DIR;
process.env.DIABLO_DISABLE_LIVE_AI = "1";

import { POST } from "../../app/api/telegram/webhook/route.js";
import { saveUserProfile, getUserProfile, getTransactions, addTransaction } from "../../lib/store.js";
import { setAiGenerateOverride } from "../../lib/diablo-ai.js";

const TEST_UID = "999000111";
const originalFetch = globalThis.fetch;
let sentMessages = [];
let callbackAnswers = [];
let aiHandler = null;
let capturedPrompts = [];

function createSeedProfile() {
  return {
    ownerName: "Alfin",
    monthlyIncome: 8000000,
    paydayDate: 25,
    wallets: [
      { id: "bni", name: "BNI Wondr", balance: 500000, role: "daily", locked: false },
      { id: "cash", name: "Cash", balance: 250000, role: "daily", locked: false },
      { id: "shopeepay", name: "ShopeePay", balance: 100000, role: "daily", locked: false },
      { id: "spaylater", name: "SPayLater", balance: -200000, role: "credit", locked: false },
      { id: "saqu_utama", name: "Bank Saqu Utama", balance: 2000000, role: "saving", locked: false },
      { id: "saqu_wishlist", name: "Saqu Wishlist", balance: 300000, role: "saving", locked: false },
      { id: "saqu_booster", name: "Saqu Booster", balance: 500000, role: "saving", locked: false },
      { id: "saqu", name: "Saqu Pos Kos", balance: 1200000, role: "saving", locked: false },
      { id: "gotrade", name: "Gotrade", balance: 5000000, role: "emergency", locked: true },
    ],
    fixedCosts: [
      { id: "fc1", name: "Kos (3 bln)", amount: 750000, cycleMonths: 3, isSinkingFund: true, nextDueDate: "2026-12-10" },
      { id: "fc2", name: "Spotify", amount: 30000, cycleMonths: 1, nextDueDate: "2026-12-05" },
    ],
    debts: [
      { id: "d1", type: "piutang", person: "Andani", amount: 86000, note: "makan", status: "open" },
      { id: "d2", type: "utang", person: "Fahri", amount: 50000, note: "kopi", status: "open" },
    ],
    installments: [
      {
        id: "i1",
        person: "Budi",
        label: "Cicilan HP Budi",
        totalAmount: 3000000,
        monthlyAmount: 500000,
        paidAmount: 1000000,
        paidCount: 2,
        totalMonths: 6,
        dueDay: 27,
        targetWalletId: "saqu_utama",
        status: "active",
      },
    ],
    wishlists: [{ id: "w1", name: "Huawei Watch Fit 5", price: 1740000, saved: 300000, priority: "high", status: "planned" }],
    savingsPots: [{ id: "p1", name: "Dana Liburan", target: 5000000, saved: 1000000, monthly: 500000 }],
    paydayPlan: [
      { id: "pd1", label: "Transfer Pos Kos", type: "transfer", amount: 750000, fromWalletId: "bni", toWalletId: "saqu", note: "" },
    ],
    paydayChecklist: { periodKey: "", doneIds: [] },
    recentChat: [],
  };
}

async function sendText(text, dateUnix = Math.floor(new Date("2026-12-02T07:30:00Z").getTime() / 1000)) {
  const req = new Request("http://localhost/api/telegram/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        message_id: Math.floor(Math.random() * 100000),
        date: dateUnix,
        chat: { id: Number(TEST_UID) },
        from: { id: Number(TEST_UID), first_name: "Alfin", username: "alfin_test" },
        text,
      },
    }),
  });
  const res = await POST(req);
  return res.json();
}

async function sendCallback(data) {
  const req = new Request("http://localhost/api/telegram/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callback_query: {
        id: "cb_" + Math.random().toString(36).slice(2),
        from: { id: Number(TEST_UID), first_name: "Alfin" },
        message: { message_id: 123, chat: { id: Number(TEST_UID) } },
        data,
      },
    }),
  });
  const res = await POST(req);
  return res.json();
}

before(() => {
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.includes("/sendMessage")) {
      sentMessages.push({ text: body.text || "", replyMarkup: body.reply_markup || null });
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), { status: 200 });
    }
    if (u.includes("/answerCallbackQuery")) {
      callbackAnswers.push(body.text || "");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  setAiGenerateOverride(async (args) => {
    capturedPrompts.push(args);
    if (!aiHandler) throw new Error("NO_MOCK_AI");
    const out = await aiHandler(args);
    return { text: typeof out === "string" ? out : JSON.stringify(out) };
  });
});

after(() => {
  globalThis.fetch = originalFetch;
  setAiGenerateOverride(null);
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
});

beforeEach(async () => {
  sentMessages = [];
  callbackAnswers = [];
  capturedPrompts = [];
  aiHandler = null;
  fs.rmSync(path.join(TEMP_DIR, `user-${TEST_UID}.json`), { force: true });
  await saveUserProfile(TEST_UID, createSeedProfile());
});

test("Flow 1: Casual multi-item slang expense with wallet updates balances & records history", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transactions: [
      { type: "expense", amount: 5000, item: "es teh", category: "Jajan & Kopi", intent: "WANT", walletId: "cash" },
      { type: "expense", amount: 10000, item: "gorengan", category: "Jajan & Kopi", intent: "WANT", walletId: "cash" },
    ],
    assistantNote: "Jajan sore hemat ya Bos.",
  });
  const res = await sendText("eh btw jajan es teh goceng sm gorengan ceban cash deh");
  assert.equal(res.mode, "logger_saved");
  assert.equal(res.count, 2);

  const p = await getUserProfile(TEST_UID);
  const cash = p.wallets.find((w) => w.id === "cash");
  assert.equal(cash.balance, 235000);
  assert.equal(p.recentChat.length, 2);
  assert.match(sentMessages.at(-1).text, /Jajan sore hemat ya Bos/);
});

test("Flow 2: Expense without wallet prompts picker -> casual text reply 'pake bni aja bos' completes", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transactions: [{ type: "expense", amount: 30000, item: "nasi padang", category: "Makan Pokok", intent: "NEED", walletId: "" }],
  });
  const r1 = await sendText("makan nasi padang 30k");
  assert.equal(r1.mode, "logger_pending_wallet");
  assert.ok(sentMessages.at(-1).replyMarkup?.inline_keyboard?.length > 0);

  const r2 = await sendText("pake bni aja bos");
  assert.equal(r2.mode, "wallet_text_reply_saved");
  assert.equal(r2.walletId, "bni");

  const p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 470000);
  assert.equal(p.pendingWalletSelection, null);
});

test("Flow 3: Pending wallet picker cancelled cleanly via casual 'gajadi deh'", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transactions: [{ type: "expense", amount: 40000, item: "bakso", category: "Makan Pokok", intent: "NEED", walletId: "" }],
  });
  await sendText("makan bakso 40k");
  const r2 = await sendText("gajadi deh");
  assert.equal(r2.mode, "pending_cancelled");

  const p = await getUserProfile(TEST_UID);
  assert.equal(p.pendingWalletSelection, null);
  assert.equal((await getTransactions(TEST_UID)).length, 0);
});

test("Flow 4: Past-date untimed expense -> time reply -> wallet callback -> saves exact WIB hour", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transactions: [{ type: "expense", amount: 35000, item: "sate ayam", category: "Makan Pokok", intent: "NEED", walletId: "" }],
  });
  const r1 = await sendText("kemarin makan sate ayam 35k");
  assert.equal(r1.mode, "logger_pending_time");

  const r2 = await sendText("jam 8 malem");
  assert.equal(r2.mode, "logger_pending_wallet");

  const r3 = await sendCallback("pick_wallet:cash");
  assert.equal(r3.mode, "wallet_picked_saved");

  const txs = await getTransactions(TEST_UID);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].walletId, "cash");
  assert.equal(txs[0].timeKnown, true);
  assert.equal((await getUserProfile(TEST_UID)).wallets.find((w) => w.id === "cash").balance, 215000);
});

test("Flow 5: Transfer to saqu_wishlist works & missing source triggers picker callback", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transfers: [{ fromWalletId: "bni", toWalletId: "saqu_wishlist", amount: 200000, note: "buat nabung jam" }],
  });
  const r1 = await sendText("taro 200k dr bni ke saqu wishlist buat nabung jam");
  assert.equal(r1.mode, "transfer_done");

  let p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 300000);
  assert.equal(p.wallets.find((w) => w.id === "saqu_wishlist").balance, 500000);

  // Missing source wallet -> picker -> pick saqu_utama
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transfers: [{ fromWalletId: "", toWalletId: "shopeepay", amount: 50000, note: "jajan" }],
  });
  const r2 = await sendText("topup spay 50k");
  assert.equal(r2.mode, "transfer_pending_wallet");
  const r3 = await sendCallback("pick_wallet:saqu_utama");
  assert.equal(r3.mode, "transfer_wallet_picked");

  p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 1950000);
  assert.equal(p.wallets.find((w) => w.id === "shopeepay").balance, 150000);
});

test("Flow 6: Tx edits cover amount revision, update_meta (intent GIFT), change_wallet, split, delete", async () => {
  const tx1 = await addTransaction(TEST_UID, {
    type: "expense",
    amount: 137000,
    item: "ikan bakar",
    category: "Makan Pokok",
    intent: "NEED",
    walletId: "bni",
    walletName: "BNI Wondr",
  });
  const tx2 = await addTransaction(TEST_UID, {
    type: "expense",
    amount: 25000,
    item: "kopi kenangan",
    category: "Jajan & Kopi",
    intent: "WANT",
    walletId: "shopeepay",
    walletName: "ShopeePay",
  });

  // 6a. Edit typo nominal (25k -> 22k refunds +3k to ShopeePay)
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "edit", txId: tx2.id, itemQuery: "kopi kenangan", newAmount: 22000 }],
  });
  await sendText("woy salah kopi kenangan harusnya 22k bukan 25k");
  let p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "shopeepay").balance, 78000); // 100k - 25k + 3k

  // 6b. update_meta (intent GIFT, note) WITHOUT altering amount or wallet balance
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "update_meta", txId: tx1.id, itemQuery: "ikan bakar", newIntent: "GIFT", note: "traktir ultah pacar" }],
  });
  await sendText("eh yg ikan bakar kemaren itu buat traktir ultah pacar");
  const txsAfterMeta = await getTransactions(TEST_UID);
  const editedTx1 = txsAfterMeta.find((t) => t.id === tx1.id);
  assert.equal(editedTx1.intent, "GIFT");
  assert.equal(editedTx1.amount, 137000);
  assert.equal((await getUserProfile(TEST_UID)).wallets.find((w) => w.id === "bni").balance, 363000); // 500k - 137k unchanged

  // 6c. change_wallet (ikan bakar: BNI -> Cash)
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "change_wallet", txId: tx1.id, newWalletId: "cash" }],
  });
  await sendText("pindahin ikan bakar ke cash dong");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 500000);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 113000); // 250k - 137k

  // 6d. split + split_debt callback
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "split", txId: tx1.id, newAmount: 68500, note: "bagi dua" }],
  });
  await sendText("ikan bakar bagi dua jadi 68.5k");
  assert.ok(sentMessages.at(-1).replyMarkup?.inline_keyboard?.some((r) => r[0].callback_data.startsWith("split_debt:")));
  await sendCallback(`split_debt:${tx1.id}:68500`);
  p = await getUserProfile(TEST_UID);
  assert.ok(p.debts.some((d) => d.person.includes("ikan bakar") && d.amount === 68500));

  // 6e. delete tx restores wallet
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "delete", txId: tx2.id }],
  });
  await sendText("hapus kopi kenangan");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "shopeepay").balance, 100000);
});

test("Flow 7: Debt add (additive), partial_settle (with & without wallet), full settle, adjust, simplify", async () => {
  // 7a. Additive debt: Andani 86k + 100k = 186k
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "add", type: "piutang", person: "Andani", amount: 100000, note: "nambah" }],
  });
  await sendText("minjemin andani 100k lagi");
  let p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").amount, 186000);

  // 7b. Partial settle WITH wallet -> reduces 186k by 50k -> 136k open, BNI +50k, income tx logged
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "partial_settle", type: "piutang", person: "Andani", amount: 50000, walletId: "bni" }],
  });
  await sendText("andani barusan tf 50rb dulu buat cicil utangnya ke bni");
  p = await getUserProfile(TEST_UID);
  const andaniAfter = p.debts.find((d) => d.person === "Andani");
  assert.equal(andaniAfter.status, "open");
  assert.equal(andaniAfter.amount, 136000);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 550000);

  // 7c. Partial settle WITHOUT wallet -> wallet picker -> pick cash -> reduces 136k by 36k -> 100k open, Cash +36k
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "partial_settle", type: "piutang", person: "Andani", amount: 36000, walletId: "" }],
  });
  const pickRes = await sendText("andani baru bayar 36rb lagi nih");
  assert.equal(pickRes.mode, "logger_pending_wallet");
  await sendCallback("pick_wallet:cash");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").amount, 100000);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "open");
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 286000);

  // 7d. Adjust utang Fahri -20k (50k -> 30k)
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "adjust", type: "utang", person: "Fahri", delta: -20000, note: "kubeliin kopi" }],
  });
  await sendText("kurangin utang fahri 20k soalnya tadi kubeliin kopi");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Fahri").amount, 30000);

  // 7e. Add opposing piutang Fahri 80k then simplify -> Net Piutang Fahri 50k!
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [
      { op: "add", type: "piutang", person: "Fahri", amount: 80000, note: "talangin" },
      { op: "simplify" },
    ],
  });
  await sendText("talangin fahri 80k terus impasin semua utang piutang");
  p = await getUserProfile(TEST_UID);
  const openFahri = p.debts.filter((d) => d.person === "Fahri" && d.status !== "paid");
  assert.equal(openFahri.length, 1);
  assert.equal(openFahri[0].type, "piutang");
  assert.equal(openFahri[0].amount, 50000);
});

test("Flow 8: Installments (Piutang Cicilan) pay, add, and query", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    installmentUpdates: [{ op: "pay", installmentId: "i1", person: "Budi", amount: 500000, walletId: "saqu_utama" }],
  });
  await sendText("budi udah bayar cicilan hp bulan ini masuk saqu utama");
  let p = await getUserProfile(TEST_UID);
  const inst = p.installments.find((x) => x.id === "i1");
  assert.equal(inst.paidCount, 3);
  assert.equal(inst.paidAmount, 1500000);
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2500000);

  const txs = await getTransactions(TEST_UID);
  assert.equal(txs[0].type, "income");
  assert.equal(txs[0].amount, 500000);

  // Query installment
  aiHandler = () => ({ action: "INSTALLMENT_QUERY" });
  const qRes = await sendText("cicilan budi tinggal berapa?");
  assert.equal(qRes.mode, "installment_query");
  assert.match(sentMessages.at(-1).text, /Cicilan HP Budi/);
});

test("Flow 9: Casual wishlist add, update, buy (with picker), delete — zero false expense", async () => {
  // Casual add -> must NOT create any expense
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    wishlistUpdates: [{ op: "add", name: "Keyboard Mechanical", price: 650000, priority: "high" }],
  });
  await sendText("eh masukin keyboard mechanical 650rb ke wishlist dong");
  let p = await getUserProfile(TEST_UID);
  const kb = p.wishlists.find((w) => /keyboard mechanical/i.test(w.name));
  assert.ok(kb);
  assert.equal(kb.price, 650000);
  assert.equal((await getTransactions(TEST_UID)).length, 0);

  // Update price
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    wishlistUpdates: [{ op: "update", wishlistId: kb.id, name: kb.name, price: 600000 }],
  });
  await sendText("harga keyboard mechanical wishlist turun jadi 600k");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wishlists.find((w) => w.id === kb.id).price, 600000);

  // Buy without wallet -> triggers inline picker -> buy_wish callback
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    wishlistUpdates: [{ op: "buy", wishlistId: kb.id, name: kb.name }],
  });
  const buyRes = await sendText("udah kebeli nih keyboard mechanical wishlistnya");
  assert.equal(buyRes.mode, "wishlist_buy_pick_wallet");
  await sendCallback(`buy_wish:${kb.id}:bni`);
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wishlists.find((w) => w.id === kb.id).status, "bought");
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, -100000); // 500k - 600k
});

test("Flow 10: Casual savings pot deposit (nabung) updates pot & optional source wallet without expense", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    potUpdates: [{ op: "add", potId: "p1", potName: "Dana Liburan", amount: 300000, fromWalletId: "bni" }],
  });
  await sendText("aku mau nabung 300rb buat liburan dr bni");
  const p = await getUserProfile(TEST_UID);
  assert.equal(p.savingsPots.find((x) => x.id === "p1").saved, 1300000);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 200000);
  assert.equal((await getTransactions(TEST_UID)).length, 0);
});

test("Flow 11: Payday checklist step, profile update, and audit balance apply", async () => {
  // Payday step via NLU
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    paydayUpdates: [{ op: "done", stepId: "pd1", stepQuery: "Transfer Pos Kos" }],
  });
  await sendText("udah transfer pos kos di checklist gajian");
  let p = await getUserProfile(TEST_UID);
  assert.ok(p.paydayChecklist.doneIds.includes("pd1"));
  assert.equal(p.wallets.find((w) => w.id === "saqu").balance, 1950000); // 1.2M + 750k

  // Profile update via NLU ("gajiku naik jadi 9jt")
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    profileUpdates: { monthlyIncome: 9000000, paydayDate: 1 },
  });
  await sendText("gajiku naik jadi 9jt, gajian tgl 1");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.monthlyIncome, 9000000);
  assert.equal(p.paydayDate, 1);

  // Audit balance + apply callback
  aiHandler = () => ({
    action: "AUDIT_BALANCE",
    auditBalances: [{ walletId: "cash", actualBalance: 220000 }],
  });
  const aud = await sendText("saldo cash ku tinggal 220k deh keknya");
  assert.equal(aud.mode, "audit_result");
  await sendCallback("audit_apply");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 220000);
});

test("Flow 12: Compound multi-op + conversation memory + CLARIFY + persona + analytical past query", async () => {
  await saveUserProfile(TEST_UID, {
    agent: { name: "Rina", userCall: "Bro", style: "santai", customPrompt: "" },
  });
  const kopiTx = await addTransaction(TEST_UID, {
    type: "expense",
    amount: 25000,
    item: "kopi",
    category: "Jajan & Kopi",
    intent: "WANT",
    walletId: "cash",
    walletName: "Cash",
  });

  // Turn 1: compound op (delete tx + add debt + add wishlist)
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    txEdits: [{ op: "delete", txId: kopiTx.id }],
    debtUpdates: [{ op: "add", type: "utang", person: "Dimas", amount: 30000 }],
    wishlistUpdates: [{ op: "add", name: "Mousepad", price: 120000 }],
    assistantNote: "Beres Bro!",
  });
  await sendText("hapus kopi td, gw utang dimas 30k, sm masukin mousepad 120rb ke wishlist");

  const p1 = await getUserProfile(TEST_UID);
  assert.equal(p1.wallets.find((w) => w.id === "cash").balance, 250000);
  assert.ok(p1.debts.some((d) => d.person === "Dimas" && d.amount === 30000));
  assert.ok(p1.wishlists.some((w) => w.name === "Mousepad"));
  assert.match(sentMessages.at(-1).text, /Siap Bro/);
  assert.equal(p1.recentChat.length, 2);

  // Turn 2: CLARIFY with custom persona; prompt MUST contain Turn 1 recentChat!
  capturedPrompts = [];
  aiHandler = () => ({
    action: "CLARIFY",
    clarifyQuestion: "Bro, 50k di BNI itu buat pengeluaran apa, pemasukan, atau pindah saldo?",
  });
  const clarifyRes = await sendText("50k bni");
  assert.equal(clarifyRes.mode, "clarify");
  assert.match(capturedPrompts[0].contents, /Riwayat Chat Terakhir:/);
  assert.match(capturedPrompts[0].contents, /Mousepad/);
  assert.match(sentMessages.at(-1).text, /Bro, 50k di BNI/);

  // Turn 3: Analytical past query must NOT be hijacked by rigid isPastQuery
  aiHandler = () => ({ action: "ADVISOR" });
  const advRes = await sendText("kemarin belanja paling boros apa ya?");
  assert.equal(advRes.mode, "advisor");

  // Turn 4: Natural query routing (REKAP_QUERY, LAPORAN_QUERY previous, WEB_LINK, UNDO)
  aiHandler = () => ({ action: "LAPORAN_QUERY", reportPeriod: "previous" });
  const lapRes = await sendText("kirim laporan bulan kemarin dong");
  assert.equal(lapRes.mode, "period_report");

  aiHandler = () => ({ action: "WEB_LINK" });
  const webRes = await sendText("kirimin link buat liat grafik di web dong");
  assert.equal(webRes.mode, "web_dashboard_link");
});

test("Flow 13: Compound debt settle + expenses without wallets prompts picker -> partial multi-wallet reply -> callback completes all", async () => {
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "settle", type: "piutang", person: "Andani" }],
    transactions: [
      { type: "expense", amount: 50000, item: "hokben makan", category: "Makan Pokok", intent: "NEED", walletId: "" },
      { type: "expense", amount: 36500, item: "laundry", category: "Tagihan", intent: "NEED", walletId: "" },
    ],
  });

  // Turn 1: combined message -> debt must NOT settle yet, all 3 wait for wallet selection
  const r1 = await sendText("utang andani lunas\nmakan hokben makan malam 50k\nlaundry 36.5k");
  assert.equal(r1.mode, "logger_pending_wallet");
  assert.equal(r1.count, 3);

  let p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "open");
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2000000);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 250000);
  assert.equal((await getTransactions(TEST_UID)).length, 0);

  // Turn 2: partial per-item reply ("laundry itu cash, hokben bank saqu") leaves Andani income pending
  const r2 = await sendText("laundry itu cash, hokben bank saqu");
  assert.equal(r2.mode, "wallet_text_reply_partial");

  const promptMsg = sentMessages.at(-1);
  assert.match(promptMsg.text, /Masuk ke dana yang mana/i);
  const btnTexts = (promptMsg.replyMarkup?.inline_keyboard || []).flat().map((b) => b.text);
  assert.equal(btnTexts.some((t) => /SPayLater/i.test(t)), false);

  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "open");
  assert.equal((await getTransactions(TEST_UID)).length, 0);

  // Turn 3: user taps Bank Saqu Utama for remaining Andani income -> saves all 3 & settles debt
  const r3 = await sendCallback("pick_wallet:saqu_utama");
  assert.equal(r3.mode, "wallet_picked_saved");

  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "paid");
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2036000); // 2,000,000 + 86,000 - 50,000
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 213500); // 250,000 - 36,500
  assert.equal(p.pendingWalletSelection, null);

  const txs = await getTransactions(TEST_UID);
  assert.equal(txs.length, 3);
  assert.equal(txs.find((t) => /Andani/i.test(t.item)).walletId, "saqu_utama");
  assert.equal(txs.find((t) => /Andani/i.test(t.item)).type, "income");
  assert.equal(txs.find((t) => /hokben/i.test(t.item)).walletId, "saqu_utama");
  assert.equal(txs.find((t) => /laundry/i.test(t.item)).walletId, "cash");
});

test("Flow 14: Compound debt settle + expenses 1-turn reply, cancellation safety, and dual debt settle", async () => {
  // 14a. Full 3-item reply completes in 1 turn
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "settle", type: "piutang", person: "Andani" }],
    transactions: [
      { type: "expense", amount: 50000, item: "hokben makan", category: "Makan Pokok", intent: "NEED", walletId: "" },
      { type: "expense", amount: 36500, item: "laundry", category: "Tagihan", intent: "NEED", walletId: "" },
    ],
  });
  await sendText("utang andani lunas, hokben 50k, laundry 36.5k");
  const rReply = await sendText("andani bank saqu, laundry itu cash, hokben bank saqu");
  assert.equal(rReply.mode, "wallet_text_reply_saved");

  let p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "paid");
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2036000);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 213500);

  // Reset seed state for 14b (cancellation safety)
  await saveUserProfile(TEST_UID, createSeedProfile());
  const txCountBeforeCancel = (await getTransactions(TEST_UID)).length;
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "settle", type: "piutang", person: "Andani" }],
    transactions: [{ type: "expense", amount: 25000, item: "bakmi", category: "Makan Pokok", intent: "NEED", walletId: "" }],
  });
  await sendText("utang andani lunas sm makan bakmi 25k");
  const cancelRes = await sendText("gajadi");
  assert.equal(cancelRes.mode, "pending_cancelled");

  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "open");
  assert.equal((await getTransactions(TEST_UID)).length, txCountBeforeCancel);

  // 14c. Two debt settles at once (piutang Andani + utang Fahri) without wallets -> mapped per person
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [
      { op: "settle", type: "piutang", person: "Andani" },
      { op: "settle", type: "utang", person: "Fahri" },
    ],
  });
  const rDual = await sendText("piutang andani lunas sm utang fahri jg lunas");
  assert.equal(rDual.mode, "logger_pending_wallet");
  assert.equal(rDual.count, 2);

  const rDualReply = await sendText("andani saqu, fahri cash");
  assert.equal(rDualReply.mode, "wallet_text_reply_saved");

  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.person === "Andani").status, "paid");
  assert.equal(p.debts.find((d) => d.person === "Fahri").status, "paid");
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2086000); // 2,000,000 + 86,000
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 200000); // 250,000 - 50,000
});

test("Flow 15: Debt repayment ALWAYS prompts wallet picker (ignoring targetWalletId) + /utang renders settle & simplify buttons", async () => {
  await saveUserProfile(TEST_UID, {
    ...createSeedProfile(),
    debts: [
      { id: "d_ilham", type: "piutang", person: "Ilham", amount: 15000, note: "renang", status: "open", targetWalletId: "cash" },
      { id: "d_andani_p", type: "piutang", person: "Andani", amount: 90500, note: "makan", status: "open", targetWalletId: "bni" },
      { id: "d_andani_u", type: "utang", person: "Andani", amount: 231800, note: "mirota", status: "open", targetWalletId: "" },
    ],
  });

  // 1. Repaying without specifying destination wallet MUST trigger picker even though targetWalletId="cash"
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "settle", type: "piutang", person: "Ilham", amount: 15000, walletId: "" }],
  });
  const r1 = await sendText("ilham udah bayar utangnya");
  assert.equal(r1.mode, "logger_pending_wallet");
  assert.match(sentMessages.at(-1).text, /masuk ke dana mana/i);

  const rPick = await sendCallback("pick_wallet:bni");
  assert.equal(rPick.mode, "wallet_picked_saved");
  let p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.find((d) => d.id === "d_ilham").status, "paid");
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 515000); // 500,000 + 15,000

  // 2. /utang shows inline settle + simplify buttons
  const rUtang = await sendText("/utang");
  assert.equal(rUtang.mode, "fast_debts_query");
  const btns = (sentMessages.at(-1).replyMarkup?.inline_keyboard || []).flat();
  assert.ok(btns.some((b) => b.callback_data === "debt_lunas:d_andani_u"));
  assert.ok(btns.some((b) => b.callback_data === "debt_simplify"));

  // 3. Tapping debt_simplify nets Andani (231,800 utang - 90,500 piutang = 141,300 utang)
  const rSimp = await sendCallback("debt_simplify");
  assert.equal(rSimp.mode, "debt_simplified");
  p = await getUserProfile(TEST_UID);
  const openAndani = p.debts.filter((d) => d.person === "Andani" && d.status !== "paid");
  assert.equal(openAndani.length, 1);
  assert.equal(openAndani[0].type, "utang");
  assert.equal(openAndani[0].amount, 141300);

  // 4. Tapping debt_lunas:<id> prompts wallet picker -> pick saqu_utama pays debt from Saqu Utama
  const rLunasBtn = await sendCallback(`debt_lunas:${openAndani[0].id}`);
  assert.equal(rLunasBtn.mode, "debt_lunas_pick_wallet");
  await sendCallback("pick_wallet:saqu_utama");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.debts.filter((d) => d.status !== "paid").length, 0);
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 2000000 - 141300);
});

test("Flow 16: End-to-end multi-day recap with split-bills, tarik tunai, debts, missing Monday wallets, and combined audit", async () => {
  await saveUserProfile(TEST_UID, {
    ...createSeedProfile(),
    wallets: [
      { id: "bni", name: "BNI", balance: 1657723, role: "daily", locked: false },
      { id: "cash", name: "Cash", balance: 84100, role: "daily", locked: false },
      { id: "shopeepay", name: "ShopeePay", balance: -189720, role: "daily", locked: false },
      { id: "saqu_utama", name: "Bank Saqu (Utama)", balance: 913500, role: "saving", locked: false },
      { id: "saqu_wishlist", name: "Saqu Wishlist", balance: 1776155, role: "saving", locked: false },
      { id: "saqu_booster", name: "Saqu Booster", balance: 132986, role: "saving", locked: false },
      { id: "gotrade", name: "Gotrade", balance: 5000000, role: "emergency", locked: true },
    ],
    debts: [],
  });

  // Use offline fallback parser directly (aiHandler = null) to test full real-world multi-day message!
  aiHandler = null;
  const mondayUnix = Math.floor(new Date("2026-12-07T07:15:00.000Z").getTime() / 1000);
  const fullMessage = [
    "aku mau update pengeluaran :",
    "sabtu =",
    "- belanja (mirota 231.8k) itu utang ke andani",
    "- ayam bakar makan malem (90k = aku 50k dan andani utang ke aku 40k), aku keluarin pake bni",
    "- terus tarik tunai 250k pake bni",
    "- terus beli rokok 39k malem pake cash",
    "",
    "minggu =",
    "- pagi beli soto 46k (22.5k aku 22.5k andani utang ke aku) pake cash",
    "- malemnya ayam rahardja 56k (bagi dua juga aku sama andani, dan andani utang aku) pake bni",
    "",
    "senin =",
    "- kopi pagi 14.710",
    "- makan siang 17.1k",
    "",
    "uangku sekarang ada :",
    "bni = sesuai screenshot",
    "cash = 166k",
    "bank saqu =",
    "- saqu utama : 3.678.769",
    "- saku wishlist 1.776.738",
    "- saku booster 143k",
  ].join("\n");

  const r1 = await sendText(fullMessage, mondayUnix);
  assert.equal(r1.mode, "logger_pending_wallet");
  assert.equal(r1.count, 6);

  // Picker prompt should already show resolved wallets for Sat/Sun and leave Monday's 2 items unassigned
  const pickMsg = sentMessages.at(-1).text;
  assert.match(pickMsg, /kopi/i);
  assert.match(pickMsg, /makan siang/i);

  // User picks ShopeePay for Monday's 2 items -> saves all 6 txs AND automatically triggers audit comparison!
  const r2 = await sendCallback("pick_wallet:shopeepay");
  assert.equal(r2.mode, "wallet_picked_saved");

  let p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 1261723);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 249100);
  assert.equal(p.wallets.find((w) => w.id === "shopeepay").balance, -221530);

  // Audit message should have been sent immediately after saving transactions
  const auditMsg = sentMessages.at(-1);
  assert.match(auditMsg.text, /Hasil Audit Saldo/i);
  assert.ok(auditMsg.replyMarkup?.inline_keyboard?.flat().some((b) => b.callback_data === "audit_apply"));

  // Apply real audit balances
  await sendCallback("audit_apply");
  p = await getUserProfile(TEST_UID);
  assert.equal(p.wallets.find((w) => w.id === "bni").balance, 1261723);
  assert.equal(p.wallets.find((w) => w.id === "cash").balance, 166000);
  assert.equal(p.wallets.find((w) => w.id === "shopeepay").balance, -221530);
  assert.equal(p.wallets.find((w) => w.id === "saqu_utama").balance, 3678769);
  assert.equal(p.wallets.find((w) => w.id === "saqu_wishlist").balance, 1776738);
  assert.equal(p.wallets.find((w) => w.id === "saqu_booster").balance, 143000);

  // Verify transaction dates & net Andani debt after /utang -> debt_simplify
  const txs = await getTransactions(TEST_UID, 20);
  assert.equal(txs.length, 6);
  const kopi = txs.find((t) => t.item === "kopi");
  const soto = txs.find((t) => t.item === "soto");
  const ayamBakar = txs.find((t) => t.item === "ayam bakar");
  assert.equal(kopi.walletId, "shopeepay");
  assert.equal(new Date(kopi.createdAt).toISOString().slice(0, 10), "2026-12-07");
  assert.equal(soto.amount, 23500);
  assert.equal(ayamBakar.amount, 50000);

  await sendText("/utang", mondayUnix);
  await sendCallback("debt_simplify");
  p = await getUserProfile(TEST_UID);
  const openAndani = p.debts.filter((d) => d.person === "Andani" && d.status !== "paid");
  assert.equal(openAndani.length, 1);
  assert.equal(openAndani[0].type, "utang");
  assert.equal(openAndani[0].amount, 141300);
});

test("Flow 17: Telegram reply formatting is clean, mobile-friendly, and free of nested Markdown bugs", async () => {
  const assertNoNestedMarkdown = (text, label) => {
    assert.equal(/_[^_\n]*`[^_\n]*_/.test(text), false, `${label}: nested backtick inside italic found in:\n${text}`);
    assert.equal(/_[^_\n]*\*[^_\n]*_/.test(text), false, `${label}: nested asterisk inside italic found in:\n${text}`);
  };

  // 1. Expense without wallet -> wallet picker -> confirm (past date)
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    transactions: [
      { type: "expense", amount: 33200, item: "makan malam", category: "Makan Pokok", intent: "NEED", walletId: "" },
    ],
  });
  const nowUnix = Math.floor(Date.now() / 1000);
  const rPick = await sendText("kemarin jam 20.30 makan malam 33.2k", nowUnix);
  assert.equal(rPick.mode, "logger_pending_wallet");

  const pickerMsg = sentMessages.at(-1).text;
  assertNoNestedMarkdown(pickerMsg, "wallet picker");
  assert.equal(pickerMsg.includes("• 🔻"), false);
  assert.equal(pickerMsg.includes("Kurangi / pakai"), false);

  const rConfirm = await sendCallback("pick_wallet:shopeepay");
  assert.equal(rConfirm.mode, "wallet_picked_saved");

  const confirmExpenseMsg = sentMessages.at(-1).text;
  assertNoNestedMarkdown(confirmExpenseMsg, "expense confirm");
  assert.equal(confirmExpenseMsg.includes("/ NEED"), false);
  assert.match(confirmExpenseMsg, /Makan Pokok • Need • ShopeePay/);
  const expLines = confirmExpenseMsg.split("\n");
  const danaLineIdx = expLines.findIndex((l) => l.includes("Dana harian bersih:"));
  const jatahLineIdx = expLines.findIndex((l) => l.includes("Jatah aman:"));
  assert.ok(danaLineIdx >= 0 && jatahLineIdx >= 0 && danaLineIdx !== jatahLineIdx);

  // 2. Debt repayment (piutang Ilham) with wallet + assistantNote -> confirm
  await saveUserProfile(TEST_UID, {
    ...createSeedProfile(),
    debts: [{ id: "d_ilham", type: "piutang", person: "Ilham", amount: 16000, note: "parkir", status: "open" }],
  });
  aiHandler = () => ({
    action: "EXECUTE_OPS",
    debtUpdates: [{ op: "settle", type: "piutang", person: "Ilham", amount: 16000, walletId: "shopeepay" }],
    assistantNote: "Piutang Tuan kepada Ilham telah lunas dan masuk ke *ShopeePay*.",
  });
  const rDebt = await sendText("utang ilham udah lunas, dia tf ke shopeepay", nowUnix);
  assert.equal(rDebt.mode, "logger_saved");

  const confirmDebtMsg = sentMessages.at(-1).text;
  assertNoNestedMarkdown(confirmDebtMsg, "debt confirm");
  assert.equal(confirmDebtMsg.includes("Pemasukan / INCOME"), false);
  assert.equal(confirmDebtMsg.includes("+Pelunasan"), false);
  assert.match(confirmDebtMsg, /\*\+Rp 16\.000\*/);
  assert.match(confirmDebtMsg, /Status piutang \*Ilham\* ditandai \*LUNAS\*/);
  assert.match(confirmDebtMsg, /💬 Piutang Tuan kepada Ilham telah lunas dan masuk ke \*ShopeePay\*\./);

  // 3. /saldo, /utang, /wishlist clean Markdown check
  await sendText("/saldo", nowUnix);
  assertNoNestedMarkdown(sentMessages.at(-1).text, "/saldo");

  await sendText("/utang", nowUnix);
  assertNoNestedMarkdown(sentMessages.at(-1).text, "/utang");

  await sendText("/wishlist", nowUnix);
  assertNoNestedMarkdown(sentMessages.at(-1).text, "/wishlist");
});
