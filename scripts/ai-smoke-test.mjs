import { analyzeUserMessage, getSmartModels } from "../lib/diablo-ai.js";

const REF_DATE = new Date("2026-12-02T07:30:00.000Z"); // 14:30 WIB

const BASE_PROFILE = {
  ownerName: "Alfin",
  monthlyIncome: 8000000,
  paydayDate: 25,
  agent: { name: "Diablo", userCall: "Bos", style: "santai", customPrompt: "" },
  wallets: [
    { id: "bni", name: "BNI Wondr", balance: 450000, role: "daily", locked: false },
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
    { id: "fc1", name: "Kos (3 bln)", amount: 750000, cycleMonths: 3, nextDueDate: "2026-12-10" },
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
    { id: "pd1", label: "Transfer Pos Kos", type: "transfer", amount: 750000, fromWalletId: "bni", toWalletId: "saqu" },
  ],
  paydayChecklist: { periodKey: "2026-12", doneIds: [] },
  recentChat: [],
};

const BASE_TXS = [
  {
    id: "tx1",
    type: "expense",
    amount: 137000,
    item: "ikan bakar",
    category: "Makan Pokok",
    intent: "NEED",
    walletId: "bni",
    walletName: "BNI Wondr",
    createdAt: "2026-12-02T05:00:00.000Z",
  },
  {
    id: "tx2",
    type: "expense",
    amount: 25000,
    item: "kopi kenangan",
    category: "Jajan & Kopi",
    intent: "WANT",
    walletId: "shopeepay",
    walletName: "ShopeePay",
    createdAt: "2026-12-02T03:00:00.000Z",
  },
];

const arr = (x) => (Array.isArray(x) ? x : []);

const CASES = [
  // 1. Expenses & Slang
  {
    cat: "Expense",
    prompt: "eh btw barusan jajan es teh 5k sm gorengan 10rb cash deh",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 2 &&
      r.transactions[0].amount === 5000 &&
      r.transactions[1].amount === 10000 &&
      r.transactions[0].walletId === "cash",
  },
  {
    cat: "Expense",
    prompt: "kopi ceban sm parkir goceng",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 2 &&
      arr(r.transactions).some((t) => t.amount === 10000) &&
      arr(r.transactions).some((t) => t.amount === 5000) &&
      arr(r.transactions).every((t) => t.walletId === ""),
  },
  {
    cat: "Expense",
    prompt: "kemaren malem beli nasgor 22rb pake spay",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].amount === 22000 &&
      r.transactions[0].walletId === "shopeepay" &&
      r.transactions[0].timeKnown === true,
  },
  {
    cat: "Expense",
    prompt: "checkout sepatu lari setengah juta pake spl",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].amount === 500000 &&
      r.transactions[0].walletId === "spaylater" &&
      r.transactions[0].intent === "ASSET",
  },
  {
    cat: "Expense",
    prompt: "beliin buket bunga 150k buat ultah cewek pake bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].amount === 150000 &&
      r.transactions[0].intent === "GIFT" &&
      r.transactions[0].walletId === "bni",
  },

  // 2. Income
  {
    cat: "Income",
    prompt: "dapet duit 150rb dr freelance masuk saqu utama",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].type === "income" &&
      r.transactions[0].amount === 150000 &&
      r.transactions[0].walletId === "saqu_utama",
  },
  {
    cat: "Income",
    prompt: "alhamdulillah dapet cashback 25k masuk spay",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].type === "income" &&
      r.transactions[0].amount === 25000 &&
      r.transactions[0].walletId === "shopeepay",
  },
  {
    cat: "Income",
    prompt: "baru dapet bonus sejuta masuk bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).length === 1 &&
      r.transactions[0].type === "income" &&
      r.transactions[0].amount === 1000000 &&
      r.transactions[0].walletId === "bni",
  },

  // 3. Transfers
  {
    cat: "Transfer",
    prompt: "taro 200k dr bni ke saqu wishlist buat nabung jam",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transfers).length === 1 &&
      r.transfers[0].fromWalletId === "bni" &&
      r.transfers[0].toWalletId === "saqu_wishlist" &&
      r.transfers[0].amount === 200000 &&
      arr(r.transactions).length === 0,
  },
  {
    cat: "Transfer",
    prompt: "ngirim 21.500 ke spay buat makan siang, terus 28.5k ke saqu booster dr bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transfers).length === 2 &&
      arr(r.transfers).some((t) => t.toWalletId === "shopeepay" && t.amount === 21500) &&
      arr(r.transfers).some((t) => t.toWalletId === "saqu_booster" && t.amount === 28500) &&
      arr(r.transactions).length === 0,
  },
  {
    cat: "Transfer",
    prompt: "topup spay 50k dong",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transfers).length === 1 &&
      r.transfers[0].fromWalletId === "" &&
      r.transfers[0].toWalletId === "shopeepay" &&
      r.transfers[0].amount === 50000,
  },
  {
    cat: "Transfer",
    prompt: "bayar tagihan spaylater 200k dr bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transfers).length === 1 &&
      r.transfers[0].fromWalletId === "bni" &&
      r.transfers[0].toWalletId === "spaylater" &&
      r.transfers[0].amount === 200000 &&
      arr(r.transactions).length === 0,
  },

  // 4. Tx Edits
  {
    cat: "TxEdit",
    prompt: "woy salah tadi kopi kenangan harusnya 22k bukan 25k",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => e.op === "edit" && (e.txId === "tx2" || /kopi/i.test(e.itemQuery)) && e.newAmount === 22000),
  },
  {
    cat: "TxEdit",
    prompt: "ikan bakar tadi bagi dua dong jd per orang 68.5k",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => e.op === "split" && (e.txId === "tx1" || /ikan/i.test(e.itemQuery)) && e.newAmount === 68500),
  },
  {
    cat: "TxEdit",
    prompt: "pindahin ikan bakar ke cash dong td salah pencet",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => e.op === "change_wallet" && (e.txId === "tx1" || /ikan/i.test(e.itemQuery)) && e.newWalletId === "cash"),
  },
  {
    cat: "TxEdit",
    prompt: "eh yg ikan bakar kemaren itu sebenernya buat traktir ultah pacar",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => (e.op === "update_meta" || e.op === "edit") && (e.txId === "tx1" || /ikan/i.test(e.itemQuery)) && e.newIntent === "GIFT"),
  },
  {
    cat: "TxEdit",
    prompt: "hapus aja yg kopi kenangan td gajadi beli",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => e.op === "delete" && (e.txId === "tx2" || /kopi/i.test(e.itemQuery))),
  },

  // 5. Debts
  {
    cat: "Debt",
    prompt: "minjemin andani 100k lagi buat makan",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).some((d) => d.op === "add" && /andani/i.test(d.person) && d.amount === 100000),
  },
  {
    cat: "Debt",
    prompt: "andani barusan tf 50rb dulu buat cicil utangnya ke bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).some((d) => d.op === "partial_settle" && /andani/i.test(d.person) && d.amount === 50000 && d.walletId === "bni"),
  },
  {
    cat: "Debt",
    prompt: "barusan aku bayar lunas utang ke fahri 50k pake cash",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).some((d) => d.op === "settle" && /fahri/i.test(d.person) && d.walletId === "cash"),
  },
  {
    cat: "Debt",
    prompt: "kurangin utang ke fahri 20rb soalnya td kubeliin kopi",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).some((d) => d.op === "adjust" && /fahri/i.test(d.person) && d.delta === -20000),
  },
  {
    cat: "Debt",
    prompt: "daftar piutang:\n1. andani 86k\n2. ganis 9.7k",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).length >= 2 &&
      arr(r.debtUpdates).some((d) => /andani/i.test(d.person) && d.amount === 86000) &&
      arr(r.debtUpdates).some((d) => /ganis/i.test(d.person) && d.amount === 9700),
  },
  {
    cat: "Debt",
    prompt: "impasin semua utang piutang yg namanya sama dong",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.debtUpdates).some((d) => d.op === "simplify"),
  },

  // 6. Installments
  {
    cat: "Installment",
    prompt: "budi udah bayar cicilan hp bulan ini masuk saqu utama",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.installmentUpdates).some((it) => it.op === "pay" && (it.installmentId === "i1" || /budi/i.test(it.person)) && it.walletId === "saqu_utama"),
  },
  {
    cat: "Installment",
    prompt: "terima cicilan budi 500rb masuk bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.installmentUpdates).some((it) => it.op === "pay" && (it.installmentId === "i1" || /budi/i.test(it.person)) && it.walletId === "bni"),
  },
  {
    cat: "Installment",
    prompt: "cicilan budi tinggal berapa kali lagi ya?",
    check: (r) => r.action === "INSTALLMENT_QUERY" || r.action === "ADVISOR",
  },

  // 7. Wishlist
  {
    cat: "Wishlist",
    prompt: "eh masukin keyboard mechanical 650rb ke wishlist dong",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.wishlistUpdates).some((w) => w.op === "add" && /keyboard/i.test(w.name) && w.price === 650000) &&
      arr(r.transactions).length === 0,
  },
  {
    cat: "Wishlist",
    prompt: "pengen beli mouse logitech 300rb catet di wishlist ya",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.wishlistUpdates).some((w) => w.op === "add" && /mouse/i.test(w.name) && w.price === 300000) &&
      arr(r.transactions).length === 0,
  },
  {
    cat: "Wishlist",
    prompt: "udah kebeli nih huawei watch fit wishlistnya pake bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.wishlistUpdates).some((w) => w.op === "buy" && (w.wishlistId === "w1" || /huawei/i.test(w.name)) && w.walletId === "bni"),
  },
  {
    cat: "Wishlist",
    prompt: "liat daftar wishlistku dong",
    check: (r) => r.action === "WISHLIST_QUERY",
  },

  // 8. Savings Pot
  {
    cat: "Pot",
    prompt: "aku mau nabung 300rb buat liburan",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.potUpdates).some((p) => (p.potId === "p1" || /liburan/i.test(p.potName)) && p.amount === 300000) &&
      arr(r.transactions).length === 0,
  },
  {
    cat: "Pot",
    prompt: "setor 250k ke pos dana liburan dr bni",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.potUpdates).some((p) => (p.potId === "p1" || /liburan/i.test(p.potName)) && p.amount === 250000 && p.fromWalletId === "bni") &&
      arr(r.transactions).length === 0,
  },

  // 9. Payday & Profile
  {
    cat: "PaydayProfile",
    prompt: "udah transfer pos kos di checklist gajian ya",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.paydayUpdates).some((pd) => pd.stepId === "pd1" || /kos/i.test(pd.stepQuery)),
  },
  {
    cat: "PaydayProfile",
    prompt: "gajiku naik jadi 9jt, gajian tgl 1",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      r.profileUpdates?.monthlyIncome === 9000000 &&
      r.profileUpdates?.paydayDate === 1,
  },
  {
    cat: "PaydayProfile",
    prompt: "liat checklist bagi gaji bulan ini dong",
    check: (r) => r.action === "GAJIAN_QUERY",
  },

  // 10. Bills & Audit
  {
    cat: "BillAudit",
    prompt: "udah bayar spotify bulan ini pake bni",
    check: (r) =>
      r.action === "BILL_PAID" &&
      /spotify/i.test(r.billPayment?.billName || "") &&
      r.billPayment?.walletId === "bni",
  },
  {
    cat: "BillAudit",
    prompt: "eh saldo bni ku sekarang tinggal 400k deh keknya, cash 220k",
    check: (r) =>
      r.action === "AUDIT_BALANCE" &&
      arr(r.auditBalances).some((a) => a.walletId === "bni" && a.actualBalance === 400000) &&
      arr(r.auditBalances).some((a) => a.walletId === "cash" && a.actualBalance === 220000),
  },
  {
    cat: "BillAudit",
    prompt: "ada tagihan apa aja yg bentar lagi jatuh tempo?",
    check: (r) => r.action === "BILL_QUERY",
  },

  // 11. Queries / Undo / Web Link
  {
    cat: "Queries",
    prompt: "riwayat pengeluaran dr bni apa aja ya?",
    check: (r) => r.action === "WALLET_QUERY" && r.walletQuery?.walletId === "bni",
  },
  {
    cat: "Queries",
    prompt: "cek utang piutang yg belom lunas dong",
    check: (r) => r.action === "DEBT_QUERY",
  },
  {
    cat: "Queries",
    prompt: "kirim laporan bulan kemarin dong",
    check: (r) => r.action === "LAPORAN_QUERY" && r.reportPeriod === "previous",
  },
  {
    cat: "Queries",
    prompt: "kirimin link buat buka web dashboard dong",
    check: (r) => r.action === "WEB_LINK",
  },
  {
    cat: "Queries",
    prompt: "batalin aja catatan yang barusan",
    check: (r) => r.action === "UNDO",
  },

  // 12. Compound Multi-Op
  {
    cat: "Compound",
    prompt: "eh hapus aja yg kopi kenangan tadi gajadi beli, trs gw utang ke dimas 30k",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => e.op === "delete" && (e.txId === "tx2" || /kopi/i.test(e.itemQuery))) &&
      arr(r.debtUpdates).some((d) => d.op === "add" && /dimas/i.test(d.person) && d.amount === 30000),
  },
  {
    cat: "Compound",
    prompt: "beli bakso 20k cash sm masukin tripod 180rb ke wishlist",
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).some((t) => /bakso/i.test(t.item) && t.amount === 20000 && t.walletId === "cash") &&
      arr(r.wishlistUpdates).some((w) => w.op === "add" && /tripod/i.test(w.name) && w.price === 180000),
  },

  // 13. Conversation Memory Follow-ups
  {
    cat: "Memory",
    prompt: "eh salah, maksudnya 22k aja",
    profilePatch: {
      recentChat: [
        { role: "user", text: "beli kopi kenangan 25k spay" },
        { role: "assistant", text: "Siap Bos, tercatat kopi kenangan Rp 25.000 (ShopeePay)" },
      ],
    },
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.txEdits).some((e) => (e.op === "edit" || e.op === "update_meta") && (e.txId === "tx2" || /kopi/i.test(e.itemQuery)) && e.newAmount === 22000),
  },
  {
    cat: "Memory",
    prompt: "18rb pake cash",
    profilePatch: {
      recentChat: [
        { role: "user", text: "tadi siang makan ayam geprek" },
        { role: "assistant", text: "Berapa nominal dan pakai sumber dana apa Bos?" },
      ],
    },
    check: (r) =>
      r.action === "EXECUTE_OPS" &&
      arr(r.transactions).some((t) => t.amount === 18000 && t.walletId === "cash" && /geprek/i.test(t.item)),
  },

  // 14. Clarify & Advisor
  {
    cat: "Clarify",
    prompt: "50k bni",
    check: (r) => r.action === "CLARIFY" && Boolean(r.clarifyQuestion),
  },
  {
    cat: "Clarify",
    prompt: "andani 50k",
    check: (r) => r.action === "CLARIFY" && Boolean(r.clarifyQuestion),
  },
  {
    cat: "Advisor",
    prompt: "minggu ini gw paling boros apa ya? keknya duit cepet abis",
    check: (r) => r.action === "ADVISOR" || r.action === "ANALISIS_QUERY",
  },
  {
    cat: "Advisor",
    prompt: "beli huawei watch 1.74jt sekarang aman ga?",
    check: (r) => r.action === "ADVISOR",
  },
];

async function runCase(tc) {
  const prof = tc.profilePatch ? { ...BASE_PROFILE, ...tc.profilePatch } : BASE_PROFILE;
  const t0 = Date.now();
  let res = await analyzeUserMessage(tc.prompt, prof, BASE_TXS, REF_DATE);
  if (!res._model) {
    // Free-tier RPM limit hit across all models; wait for rate-limit window reset and retry once
    await new Promise((r) => setTimeout(r, 32000));
    res = await analyzeUserMessage(tc.prompt, prof, BASE_TXS, REF_DATE);
  }
  const ms = Date.now() - t0;
  const ok = Boolean(tc.check(res));
  return { res, ms, ok };
}

async function main() {
  console.log("Smart model cascade:", getSmartModels().join(" -> "));
  console.log(`Running ${CASES.length} live AI smoke cases (paced for free-tier RPM)...\n`);

  let passed = 0;
  const failures = [];
  const modelCounts = {};

  for (let i = 0; i < CASES.length; i++) {
    const tc = CASES[i];
    const num = i + 1;
    const { res, ms, ok } = await runCase(tc);
    const mUsed = res._model || "FALLBACK";
    modelCounts[mUsed] = (modelCounts[mUsed] || 0) + 1;

    if (ok) {
      passed++;
      console.log(`PASS [${num}/${CASES.length}] (${tc.cat}) ${ms}ms [${mUsed}] "${tc.prompt.replace(/\n/g, "\\n")}"`);
    } else {
      failures.push({ num, tc, res, ms, mUsed });
      console.log(`FAIL [${num}/${CASES.length}] (${tc.cat}) ${ms}ms [${mUsed}] "${tc.prompt.replace(/\n/g, "\\n")}"`);
      console.log(`     Got: ${JSON.stringify(res)}`);
    }

    if (i < CASES.length - 1) {
      await new Promise((r) => setTimeout(r, 2400));
    }
  }

  const rate = Math.round((passed / CASES.length) * 100);
  console.log("\n==========================================");
  console.log(`LIVE AI SMOKE SCORE: ${passed}/${CASES.length} (${rate}%)`);
  console.log("Models used:", JSON.stringify(modelCounts));
  if (failures.length) {
    console.log(`Failed cases (${failures.length}):`, failures.map((f) => `#${f.num} ${f.tc.cat}`).join(", "));
  }
  console.log("==========================================");

  if (rate < 90) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
