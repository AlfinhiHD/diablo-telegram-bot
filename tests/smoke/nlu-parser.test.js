import test from "node:test";
import assert from "node:assert/strict";

process.env.DIABLO_USE_LOCAL_STORE = "1";
process.env.DIABLO_DISABLE_LIVE_AI = "1";

import { parseAmount, toWibParts } from "../../lib/format.js";
import {
  cleanItemName,
  hasTimeHint,
  resolveTimeWib,
  parseNaturalDate,
  applyTimeReplyToPendingItems,
  applyWalletReplyToPendingItems,
  detectAllExplicitWalletIds,
  detectExplicitWalletId,
  normalizeParsedTransactions,
  normalizeParsedTransfers,
  parseLocalTransfersAndRemaining,
  parseLocalAuditBalances,
  parseLocalDebtPhrase,
  fallbackAnalyzeMessage,
  getSmartModels,
} from "../../lib/diablo-ai.js";
import { classifyExpense } from "../../lib/skills.js";

const WALLETS = [
  { id: "bni", name: "BNI Wondr", balance: 450000, role: "daily", locked: false },
  { id: "cash", name: "Cash", balance: 250000, role: "daily", locked: false },
  { id: "shopeepay", name: "ShopeePay", balance: 100000, role: "daily", locked: false },
  { id: "spaylater", name: "SPayLater", balance: -200000, role: "credit", locked: false },
  { id: "saqu_utama", name: "Bank Saqu Utama", balance: 2000000, role: "saving", locked: false },
  { id: "saqu_wishlist", name: "Saqu Wishlist", balance: 300000, role: "saving", locked: false },
  { id: "saqu_booster", name: "Saqu Booster", balance: 500000, role: "saving", locked: false },
  { id: "saqu", name: "Saqu Pos Kos", balance: 1200000, role: "saving", locked: false },
  { id: "gotrade", name: "Gotrade", balance: 5000000, role: "emergency", locked: true },
];

const MOCK_PROFILE = {
  ownerName: "Alfin",
  monthlyIncome: 8000000,
  paydayDate: 25,
  wallets: WALLETS,
  fixedCosts: [
    { id: "fc1", name: "Kos (3 bln)", amount: 750000, cycleMonths: 3 },
    { id: "fc2", name: "Spotify", amount: 30000, cycleMonths: 1 },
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
  wishlists: [{ id: "w1", name: "Huawei Watch Fit 5", price: 1740000, saved: 300000, status: "planned" }],
  savingsPots: [{ id: "p1", name: "Dana Liburan", target: 5000000, saved: 1000000, monthly: 500000 }],
};

const REF_DATE = new Date("2026-12-02T07:30:00.000Z"); // 14:30 WIB

test("1. parseAmount handles standard, decimal, dot-separated, and Indonesian slang", () => {
  assert.equal(parseAmount("kopi 25k"), 25000);
  assert.equal(parseAmount("makan 17.5rb"), 17500);
  assert.equal(parseAmount("sepatu 1,74jt"), 1740000);
  assert.equal(parseAmount("36.600"), 36600);
  assert.equal(parseAmount("1. andani 86k"), 86000);
  assert.equal(parseAmount("parkir gopek"), 500);
  assert.equal(parseAmount("es teh seceng"), 1000);
  assert.equal(parseAmount("gorengan goceng"), 5000);
  assert.equal(parseAmount("kopi ceban"), 10000);
  assert.equal(parseAmount("rokok noban"), 20000);
  assert.equal(parseAmount("bensin gocap"), 50000);
  assert.equal(parseAmount("beli jaket setengah juta"), 500000);
  assert.equal(parseAmount("bonus sejuta"), 1000000);
});

test("2. cleanItemName strips fillers, verbs, dates, and wallets while keeping meals intact", () => {
  assert.equal(cleanItemName("oiya tadi aku beli rokok malem"), "rokok");
  assert.equal(cleanItemName("makan siang"), "makan siang");
  assert.equal(cleanItemName("makan malem"), "makan malam");
  assert.equal(cleanItemName("kopi susu pake cash"), "kopi susu");
  assert.equal(cleanItemName("buat ultah pacar ada kue tart"), "kue tart");
});

test("3. Wallet alias detection distinguishes all Saqu pockets & custom wallets accurately", () => {
  assert.equal(detectExplicitWalletId("taro ke saqu wishlist", WALLETS), "saqu_wishlist");
  assert.equal(detectExplicitWalletId("masuk ke saqu utama", WALLETS), "saqu_utama");
  assert.equal(detectExplicitWalletId("pake saqu kos", WALLETS), "saqu");
  assert.equal(detectExplicitWalletId("topup ke saqu booster", WALLETS), "saqu_booster");
  assert.equal(detectExplicitWalletId("bayar pake wondr bni", WALLETS), "bni");
  assert.equal(detectExplicitWalletId("pake spl aja", WALLETS), "spaylater");
  assert.equal(detectExplicitWalletId("masuk spay", WALLETS), "shopeepay");
  assert.equal(detectExplicitWalletId("tarik dr bni ke cash", WALLETS, { role: "source" }), "bni");
  assert.deepEqual(detectAllExplicitWalletIds("taro 200k dr bni ke saqu wishlist", WALLETS), ["saqu_wishlist", "bni"]);

  // Bare "wishlist" must NOT be mistaken for saqu_wishlist wallet in free-form text
  assert.equal(detectExplicitWalletId("masukin keyboard ke wishlist dong", WALLETS), "");

  // Custom user wallet names
  const customWallets = [...WALLETS, { id: "jago", name: "Bank Jago", balance: 100000, role: "daily" }];
  assert.equal(detectExplicitWalletId("bayar pake bank jago", customWallets), "jago");
});

test("4. normalizeParsedTransfers preserves saqu_wishlist and prevents AI source hallucination", () => {
  const res = normalizeParsedTransfers(
    [{ fromWalletId: "bni", toWalletId: "saqu_wishlist", amount: 200000, note: "nabung jam" }],
    "taro 200k dr bni ke saqu wishlist buat nabung jam",
    WALLETS
  );
  assert.equal(res.length, 1);
  assert.equal(res[0].fromWalletId, "bni");
  assert.equal(res[0].toWalletId, "saqu_wishlist");
  assert.equal(res[0].amount, 200000);

  // If user didn't mention fromWalletId, AI guess must be cleared so picker appears
  const missingSrc = normalizeParsedTransfers(
    [{ fromWalletId: "bni", toWalletId: "shopeepay", amount: 50000, note: "" }],
    "topup spay 50k",
    WALLETS
  );
  assert.equal(missingSrc.length, 1);
  assert.equal(missingSrc[0].fromWalletId, "");
  assert.equal(missingSrc[0].toWalletId, "shopeepay");
});

test("5. parseLocalTransfersAndRemaining handles multi-clause transfers + trailing expense", () => {
  const { transfers, remainingText } = parseLocalTransfersAndRemaining(
    "tf 200k dr bni ke saqu wishlist, terus 50k ke spay, sm beli kopi 20k cash",
    WALLETS
  );
  assert.equal(transfers.length, 2);
  assert.equal(transfers[0].fromWalletId, "bni");
  assert.equal(transfers[0].toWalletId, "saqu_wishlist");
  assert.equal(transfers[1].fromWalletId, "bni");
  assert.equal(transfers[1].toWalletId, "shopeepay");
  assert.match(remainingText, /kopi 20k/i);
});

test("6. Natural date & time resolution handles past dates, time hints & partial replies", () => {
  const noTimePast = parseNaturalDate("kemarin beli sate 30k", REF_DATE);
  assert.equal(noTimePast.timeKnown, false);

  const timedPast = parseNaturalDate("kemaren malem makan ramen 45k", REF_DATE);
  assert.equal(timedPast.timeKnown, true);
  assert.equal(toWibParts(timedPast.date).date, 1);
  assert.equal(toWibParts(timedPast.date).hour, 20);

  const twoDaysAgo = parseNaturalDate("2 hari lalu isi bensin 35k pagi", REF_DATE);
  assert.equal(twoDaysAgo.timeKnown, true);
  assert.equal(toWibParts(twoDaysAgo.date).date, 30);
  assert.equal(toWibParts(twoDaysAgo.date).hour, 8);

  assert.equal(hasTimeHint("jam 8 malem"), true);
  assert.deepEqual(resolveTimeWib("jam 8 malem", 12, 0), { hour: 20, minute: 0 });
  assert.deepEqual(resolveTimeWib("pukul 07.15", 12, 0), { hour: 7, minute: 15 });

  const pending = [
    { item: "sate", amount: 30000, createdAt: noTimePast.date.toISOString(), timeKnown: false },
    { item: "kopi", amount: 15000, createdAt: noTimePast.date.toISOString(), timeKnown: false },
  ];
  const updated = applyTimeReplyToPendingItems(pending, "sate jam 7 malem, sisanya siang");
  assert.equal(updated[0].timeKnown, true);
  assert.equal(toWibParts(updated[0].createdAt).hour, 19);
  assert.equal(updated[1].timeKnown, true);
  assert.equal(toWibParts(updated[1].createdAt).hour, 12);
});

test("7. normalizeParsedTransactions enforces skills & avoids wallet hallucination", () => {
  const normalized = normalizeParsedTransactions(
    [
      { type: "expense", amount: 25000, item: "kue tart buat ultah cewek", category: "Jajan & Kopi", intent: "WANT", walletId: "bni" },
      { type: "income", amount: 150000, item: "fee freelance", category: "Pemasukan", intent: "INCOME", walletId: "saqu_utama" },
    ],
    "beli kue tart 25k buat ultah cewek, sm dapet fee freelance 150k masuk saqu utama",
    REF_DATE,
    true,
    WALLETS,
    REF_DATE
  );
  assert.equal(normalized[0].intent, "GIFT");
  assert.equal(normalized[0].walletId, ""); // "bni" wasn't in user text!
  assert.equal(normalized[1].type, "income");
  assert.equal(normalized[1].walletId, "saqu_utama");
});

test("8. classifyExpense resolves gifts, assets, needs, and wants", () => {
  assert.equal(classifyExpense("kado ultah pacar").intent, "GIFT");
  assert.equal(classifyExpense("keyboard mechanical").intent, "ASSET");
  assert.equal(classifyExpense("nasi padang").intent, "NEED");
  assert.equal(classifyExpense("kopi kenangan").intent, "WANT");
  assert.equal(classifyExpense("nasi padang", { isGift: true }).intent, "NEED");
  assert.equal(classifyExpense("kopi kenangan", { isGift: true }).intent, "GIFT");
});

test("9. Offline fallbackAnalyzeMessage routes diverse messy prompts accurately", () => {
  // Multi-item slang expense
  const exp = fallbackAnalyzeMessage("eh barusan jajan kopi goceng sm gorengan ceban pake cash", MOCK_PROFILE, [], REF_DATE);
  assert.equal(exp.action, "LOG_TRANSACTIONS");
  assert.equal(exp.transactions.length, 2);
  assert.equal(exp.transactions[0].amount, 5000);
  assert.equal(exp.transactions[1].amount, 10000);
  assert.equal(exp.transactions[0].walletId, "cash");

  // Casual wishlist add (must NOT log expense)
  const wish = fallbackAnalyzeMessage("eh masukin keyboard mechanical 650rb ke wishlist dong", MOCK_PROFILE, [], REF_DATE);
  assert.equal(wish.action, "EXECUTE_OPS");
  assert.equal(wish.wishlistUpdates?.length, 1);
  assert.equal(wish.wishlistUpdates[0].op, "add");
  assert.equal(wish.wishlistUpdates[0].price, 650000);
  assert.match(wish.wishlistUpdates[0].name, /keyboard mechanical/i);
  assert.equal(wish.transactions.length, 0);

  // Casual pot deposit (must NOT log expense)
  const pot = fallbackAnalyzeMessage("aku mau nabung 300rb buat liburan dr bni", MOCK_PROFILE, [], REF_DATE);
  assert.equal(pot.action, "EXECUTE_OPS");
  assert.equal(pot.potUpdates?.length, 1);
  assert.equal(pot.potUpdates[0].potId, "p1");
  assert.equal(pot.potUpdates[0].amount, 300000);
  assert.equal(pot.potUpdates[0].fromWalletId, "bni");
  assert.equal(pot.transactions.length, 0);

  // Casual installment pay
  const inst = fallbackAnalyzeMessage("budi udah bayar cicilan hp bulan ini masuk saqu utama", MOCK_PROFILE, [], REF_DATE);
  assert.equal(inst.action, "EXECUTE_OPS");
  assert.equal(inst.installmentUpdates?.length, 1);
  assert.equal(inst.installmentUpdates[0].op, "pay");
  assert.equal(inst.installmentUpdates[0].installmentId, "i1");
  assert.equal(inst.installmentUpdates[0].walletId, "saqu_utama");

  // Casual partial debt settle
  const debtPartial = fallbackAnalyzeMessage("andani barusan tf 50rb dulu buat cicil utangnya ke bni", MOCK_PROFILE, [], REF_DATE);
  assert.equal(debtPartial.action, "EXECUTE_OPS");
  assert.equal(debtPartial.debtUpdates[0].op, "partial_settle");
  assert.equal(debtPartial.debtUpdates[0].person, "Andani");
  assert.equal(debtPartial.debtUpdates[0].amount, 50000);
  assert.equal(debtPartial.debtUpdates[0].walletId, "bni");

  // Multi-line debt list + split tx
  const multi = fallbackAnalyzeMessage(
    "daftar piutang:\n1. andani 86k\n2. ganis 9.7k\nterus ikan bakar bagi dua jadi 68.5k",
    MOCK_PROFILE,
    [{ id: "tx1", item: "ikan bakar", amount: 137000 }],
    REF_DATE
  );
  assert.equal(multi.action, "EXECUTE_OPS");
  assert.equal(multi.debtUpdates.length, 2);
  assert.equal(multi.txEdits[0].op, "split");
  assert.equal(multi.txEdits[0].newAmount, 68500);

  // Queries & undo & web link
  assert.equal(fallbackAnalyzeMessage("cek wishlist dong", MOCK_PROFILE, [], REF_DATE).action, "WISHLIST_QUERY");
  assert.equal(fallbackAnalyzeMessage("cek cicilan budi", MOCK_PROFILE, [], REF_DATE).action, "INSTALLMENT_QUERY");
  assert.equal(fallbackAnalyzeMessage("udah bayar spotify 30k pake bni", MOCK_PROFILE, [], REF_DATE).action, "BILL_PAID");
  assert.equal(fallbackAnalyzeMessage("utang piutang siapa aja?", MOCK_PROFILE, [], REF_DATE).action, "DEBT_QUERY");
  assert.equal(fallbackAnalyzeMessage("riwayat bni dong", MOCK_PROFILE, [], REF_DATE).action, "WALLET_QUERY");
  assert.equal(fallbackAnalyzeMessage("batalin transaksi terakhir dong", MOCK_PROFILE, [], REF_DATE).action, "UNDO");
  assert.equal(fallbackAnalyzeMessage("minta link web dong", MOCK_PROFILE, [], REF_DATE).action, "WEB_LINK");
  assert.equal(fallbackAnalyzeMessage("beli jam 1.7jt aman ga?", MOCK_PROFILE, [], REF_DATE).action, "ADVISOR");
});

test("10. getSmartModels prioritizes valid GEMINI_MODEL override and skips retired 2.5 models", () => {
  const prev = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_MODEL = "gemini-2.5-flash";
    const mDefault = getSmartModels();
    assert.equal(mDefault.includes("gemini-2.5-flash"), false);
    assert.equal(mDefault[0], "gemini-3.8-flash");
    for (const expectedModel of [
      "gemini-3.6-flash",
      "gemini-3-flash-preview",
      "gemini-4-hydrogen",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]) {
      assert.ok(mDefault.includes(expectedModel), `Missing model ${expectedModel}`);
    }

    process.env.GEMINI_MODEL = "gemini-4-neon";
    const mOverride = getSmartModels();
    assert.equal(mOverride[0], "gemini-4-neon");
    assert.ok(mOverride.includes("gemini-4-hydrogen"));
  } finally {
    if (prev === undefined) delete process.env.GEMINI_MODEL;
    else process.env.GEMINI_MODEL = prev;
  }
});

test("11. detectAllExplicitWalletIds matches bank saqu sub-pockets & parenthesized wallet names accurately", () => {
  const parenWallets = [
    ...WALLETS.filter((w) => !w.id.startsWith("saqu")),
    { id: "saqu", name: "Bank Saqu (Pos Kos)", balance: 663000, role: "saving", locked: false },
    { id: "saqu_utama", name: "Bank Saqu (Utama)", balance: 1000000, role: "daily", locked: false },
    { id: "saqu_booster", name: "Saqu Booster", balance: 133000, role: "saving", locked: false },
    { id: "saqu_wishlist", name: "Saqu Wishlist", balance: 1780000, role: "saving", locked: false },
    { id: "dana", name: "DANA (Tagihan)", balance: 85000, role: "daily", locked: false },
  ];

  assert.deepEqual(detectAllExplicitWalletIds("masuk bank saqu pos kos", parenWallets), ["saqu"]);
  assert.deepEqual(detectAllExplicitWalletIds("taro ke bank saqu booster", parenWallets), ["saqu_booster"]);
  assert.deepEqual(detectAllExplicitWalletIds("pakai Bank Saqu (Utama) aja", parenWallets), ["saqu_utama"]);
  assert.deepEqual(detectAllExplicitWalletIds("bayar via DANA (Tagihan)", parenWallets), ["dana"]);
});

test("12. applyWalletReplyToPendingItems maps per-item, grouped, partial, fallback, ordinal, custom, and unpunctuated replies", () => {
  const parenWallets = [
    ...WALLETS.filter((w) => !w.id.startsWith("saqu")),
    { id: "saqu", name: "Bank Saqu (Pos Kos)", balance: 663000, role: "saving", locked: false },
    { id: "saqu_utama", name: "Bank Saqu (Utama)", balance: 1000000, role: "daily", locked: false },
    { id: "saqu_booster", name: "Saqu Booster", balance: 133000, role: "saving", locked: false },
    { id: "dana", name: "DANA (Tagihan)", balance: 85000, role: "daily", locked: false },
  ];

  const twoExpenses = [
    { type: "expense", amount: 50000, item: "hokben makan", category: "Makan Pokok", intent: "NEED", walletId: "" },
    { type: "expense", amount: 36500, item: "laundry", category: "Tagihan", intent: "NEED", walletId: "" },
  ];
  const screenshotRes = applyWalletReplyToPendingItems(twoExpenses, "laundry itu cash, hokben bank saqu", parenWallets);
  assert.equal(screenshotRes.matchedAny, true);
  assert.equal(screenshotRes.allResolved, true);
  assert.equal(screenshotRes.items[0].walletId, "saqu_utama");
  assert.equal(screenshotRes.items[1].walletId, "cash");

  const threeItems = [
    { type: "income", amount: 216340, item: "Pelunasan piutang Andani", category: "Pemasukan", intent: "INCOME", walletId: "" },
    ...twoExpenses,
  ];
  const full3 = applyWalletReplyToPendingItems(
    threeItems,
    "andani bank saqu, laundry cash, hokben bank saqu",
    parenWallets
  );
  assert.equal(full3.allResolved, true);
  assert.deepEqual(full3.items.map((x) => x.walletId), ["saqu_utama", "saqu_utama", "cash"]);

  const grouped = applyWalletReplyToPendingItems(threeItems, "hokben dan laundry cash, andani bank saqu", parenWallets);
  assert.equal(grouped.allResolved, true);
  assert.deepEqual(grouped.items.map((x) => x.walletId), ["saqu_utama", "cash", "cash"]);

  const fallbackRes = applyWalletReplyToPendingItems(threeItems, "laundry cash, sisanya bni", parenWallets);
  assert.equal(fallbackRes.allResolved, true);
  assert.deepEqual(fallbackRes.items.map((x) => x.walletId), ["bni", "bni", "cash"]);

  const partialRes = applyWalletReplyToPendingItems(threeItems, "laundry cash", parenWallets);
  assert.equal(partialRes.matchedAny, true);
  assert.equal(partialRes.allResolved, false);
  assert.deepEqual(partialRes.items.map((x) => x.walletId), ["", "", "cash"]);

  const singleRes = applyWalletReplyToPendingItems(twoExpenses, "pake bni aja bos", parenWallets);
  assert.equal(singleRes.allResolved, true);
  assert.deepEqual(singleRes.items.map((x) => x.walletId), ["bni", "bni"]);

  const ordRes = applyWalletReplyToPendingItems(twoExpenses, "1 cash, 2 saqu", parenWallets);
  assert.equal(ordRes.allResolved, true);
  assert.deepEqual(ordRes.items.map((x) => x.walletId), ["cash", "saqu_utama"]);

  const customRes = applyWalletReplyToPendingItems(twoExpenses, "laundry dana, hokben cash", parenWallets);
  assert.equal(customRes.allResolved, true);
  assert.deepEqual(customRes.items.map((x) => x.walletId), ["cash", "dana"]);

  const noCommaRes = applyWalletReplyToPendingItems(twoExpenses, "laundry cash hokben bank saqu", parenWallets);
  assert.equal(noCommaRes.allResolved, true);
  assert.deepEqual(noCommaRes.items.map((x) => x.walletId), ["saqu_utama", "cash"]);
});

test("13. Multi-day section weekday resolution & normalizeParsedTransactions prevent cross-wallet leakage", () => {
  const MON_REF = new Date("2026-12-07T07:15:00.000Z"); // Senin 7 Des 2026 14:15 WIB

  assert.equal(toWibParts(parseNaturalDate("sabtu =", MON_REF).date).date, 5);
  assert.equal(toWibParts(parseNaturalDate("minggu =", MON_REF).date).date, 6);
  const seninToday = parseNaturalDate("senin =", MON_REF);
  assert.equal(toWibParts(seninToday.date).date, 7);
  assert.equal(seninToday.timeKnown, true);
  assert.equal(toWibParts(parseNaturalDate("senin kemarin", MON_REF).date).date, 30);

  const multiMsg = [
    "sabtu =",
    "- ayam bakar makan malem (90k = aku 50k dan andani utang ke aku 40k), aku keluarin pake bni",
    "- terus beli rokok 39k malem pake cash",
    "minggu =",
    "- pagi beli soto 46k pake cash",
    "- malemnya ayam rahardja 56k pake bni",
    "senin =",
    "- kopi pagi 14.710",
    "- makan siang 17.1k",
    "uangku sekarang ada :",
    "saqu utama : 3.678.769",
  ].join("\n");

  const norm = normalizeParsedTransactions(
    [
      { type: "expense", amount: 50000, item: "ayam bakar", category: "Makan Pokok", intent: "NEED", walletId: "bni", dateHint: "sabtu" },
      { type: "expense", amount: 39000, item: "rokok", category: "Jajan & Kopi", intent: "WANT", walletId: "cash", dateHint: "sabtu" },
      { type: "expense", amount: 23500, item: "soto", category: "Makan Pokok", intent: "NEED", walletId: "cash", dateHint: "minggu" },
      { type: "expense", amount: 28000, item: "ayam rahardja", category: "Makan Pokok", intent: "NEED", walletId: "bni", dateHint: "minggu" },
      { type: "expense", amount: 14710, item: "kopi", category: "Jajan & Kopi", intent: "WANT", walletId: "bni", dateHint: "senin" },
      { type: "expense", amount: 17100, item: "makan siang", category: "Makan Pokok", intent: "NEED", walletId: "", dateHint: "senin" },
    ],
    multiMsg,
    parseNaturalDate(multiMsg, MON_REF).date,
    false,
    WALLETS,
    MON_REF
  );

  assert.equal(norm.length, 6);
  assert.equal(toWibParts(norm[0].createdAt).date, 5);
  assert.equal(toWibParts(norm[0].createdAt).hour, 20);
  assert.equal(norm[0].walletId, "bni");
  assert.equal(toWibParts(norm[2].createdAt).date, 6);
  assert.equal(toWibParts(norm[2].createdAt).hour, 8);
  assert.equal(norm[2].walletId, "cash");
  assert.equal(toWibParts(norm[3].createdAt).date, 6);
  assert.equal(toWibParts(norm[3].createdAt).hour, 20);
  assert.equal(norm[3].walletId, "bni");
  // Monday items have today's date (7 Dec), timeKnown=true, and NO wallet hallucinated from earlier days or balance footer!
  assert.equal(toWibParts(norm[4].createdAt).date, 7);
  assert.equal(norm[4].timeKnown, true);
  assert.equal(norm[4].walletId, "");
  assert.equal(toWibParts(norm[5].createdAt).date, 7);
  assert.equal(norm[5].timeKnown, true);
  assert.equal(norm[5].walletId, "");
});

test("14. Cash withdrawal (tarik tunai / tarik atm) parses to transfer fromWallet -> cash", () => {
  const local1 = parseLocalTransfersAndRemaining("terus tarik tunai 250k pake bni", WALLETS);
  assert.equal(local1.transfers.length, 1);
  assert.deepEqual(local1.transfers[0], {
    fromWalletId: "bni",
    toWalletId: "cash",
    amount: 250000,
    note: "tarik tunai",
  });

  const local2 = parseLocalTransfersAndRemaining("tarik atm 250k bni", WALLETS);
  assert.equal(local2.transfers.length, 1);
  assert.equal(local2.transfers[0].fromWalletId, "bni");
  assert.equal(local2.transfers[0].toWalletId, "cash");
  assert.equal(local2.transfers[0].amount, 250000);

  const aiNorm = normalizeParsedTransfers(
    [{ fromWalletId: "bni", toWalletId: "cash", amount: 250000, note: "tarik tunai" }],
    "terus tarik tunai 250k pake bni",
    WALLETS
  );
  assert.equal(aiNorm.length, 1);
  assert.equal(aiNorm[0].fromWalletId, "bni");
  assert.equal(aiNorm[0].toWalletId, "cash");
});

test("15. Casual debt directions, split-bills, and multi-pocket audit balances parse accurately offline", () => {
  const d1 = parseLocalDebtPhrase("aku utang andani 231.8k", WALLETS);
  assert.equal(d1.userTx, null);
  assert.equal(d1.debt.type, "utang");
  assert.equal(d1.debt.person, "Andani");
  assert.equal(d1.debt.amount, 231800);
  assert.equal(d1.debt.walletId, "");

  const d2 = parseLocalDebtPhrase("- belanja (mirota 231.8k) itu utang ke andani", WALLETS);
  assert.equal(d2.userTx, null);
  assert.equal(d2.debt.type, "utang");
  assert.equal(d2.debt.person, "Andani");
  assert.equal(d2.debt.amount, 231800);

  const d3 = parseLocalDebtPhrase(
    "- ayam bakar makan malem (90k = aku 50k dan andani utang ke aku 40k), aku keluarin pake bni",
    WALLETS,
    new Date("2026-12-05T05:00:00.000Z"),
    false
  );
  assert.equal(d3.userTx.amount, 50000);
  assert.equal(d3.userTx.item, "ayam bakar");
  assert.equal(d3.userTx.walletId, "bni");
  assert.equal(d3.userTx.timeKnown, true);
  assert.equal(d3.debt.type, "piutang");
  assert.equal(d3.debt.person, "Andani");
  assert.equal(d3.debt.amount, 40000);
  assert.equal(d3.debt.walletId, "bni");

  const d4 = parseLocalDebtPhrase(
    "- malemnya ayam rahardja 56k (bagi dua juga aku sama andani, dan andani utang aku) pake bni",
    WALLETS,
    new Date("2026-12-06T05:00:00.000Z"),
    false
  );
  assert.equal(d4.userTx.amount, 28000);
  assert.equal(d4.userTx.item, "ayam rahardja");
  assert.equal(d4.userTx.walletId, "bni");
  assert.equal(d4.debt.type, "piutang");
  assert.equal(d4.debt.person, "Andani");
  assert.equal(d4.debt.amount, 28000);
  assert.equal(d4.debt.walletId, "bni");

  const auditText = [
    "uangku sekarang ada :",
    "bni = sesuai screenshot",
    "cash = 166k",
    "bank saqu =",
    "- saqu utama : 3.678.769",
    "- saku wishlist 1.776.738",
    "- saku booster 143k",
  ].join("\n");
  const audits = parseLocalAuditBalances(auditText, WALLETS);
  assert.deepEqual(audits, [
    { walletId: "cash", actualBalance: 166000 },
    { walletId: "saqu_utama", actualBalance: 3678769 },
    { walletId: "saqu_wishlist", actualBalance: 1776738 },
    { walletId: "saqu_booster", actualBalance: 143000 },
  ]);
});
