import { GoogleGenAI, Type } from "@google/genai";
import { getConfig } from "./bundled-config.js";
import { classifyExpense, hasGiftContext, buildSkillsPrompt } from "./skills.js";
import { toWibParts, fromWib, parseAmount } from "./format.js";
import { normalizeAgent, resolveUserCall, buildAdvisorPersonaInstruction } from "./agent-persona.js";

const DEFAULT_SMART_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3-flash-preview",
  "gemini-4-hydrogen",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
];
const PARSER_MODELS = DEFAULT_SMART_MODELS;

let aiGenerateOverride = null;
const modelCooldownUntil = new Map();

export function setAiGenerateOverride(fn) {
  aiGenerateOverride = typeof fn === "function" ? fn : null;
}

export function getSmartModels() {
  const configured = String(getConfig("GEMINI_MODEL") || "").trim();
  const list = [];
  if (configured && !/^gemini-2\.5-/i.test(configured)) {
    list.push(configured);
  }
  for (const m of DEFAULT_SMART_MODELS) {
    if (!list.includes(m)) list.push(m);
  }
  return list;
}

function isModelCoolingDown(model) {
  if (aiGenerateOverride) return false;
  const until = modelCooldownUntil.get(model) || 0;
  if (until > Date.now()) return true;
  if (until > 0) modelCooldownUntil.delete(model);
  return false;
}

function markModelCooldown(model, err) {
  if (aiGenerateOverride) return;
  const msg = String(err?.message || "");
  if (err?.status === 503 || /"code":503|UNAVAILABLE/i.test(msg)) {
    modelCooldownUntil.set(model, Date.now() + 25_000);
    return;
  }
  if (err?.status !== 429 && !/429|RESOURCE_EXHAUSTED|exceeded your current quota/i.test(msg)) return;
  const retryMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"|retry in (\d+(?:\.\d+)?)s/i);
  const waitSec = retryMatch ? Math.ceil(Number(retryMatch[1] || retryMatch[2])) : 0;
  const cooldownMs = waitSec > 0 ? (waitSec + 1) * 1000 : /PerMinute/i.test(msg) ? 45_000 : 180_000;
  const until = Date.now() + cooldownMs;
  modelCooldownUntil.set(model, until);
  if (model === "gemini-3.5-flash-lite") modelCooldownUntil.set("gemini-flash-lite-latest", until);
}

function buildModelConfig(model, baseConfig = {}) {
  const cfg = { ...baseConfig };
  if (/(?:^gemini-3-flash|^gemini-4-hydrogen|^gemini-3\.[5-8]-flash(?!-lite))/i.test(String(model || ""))) {
    cfg.thinkingConfig = { thinkingBudget: 0 };
  }
  return cfg;
}

function getGeminiClient() {
  if (process.env.DIABLO_DISABLE_LIVE_AI === "1") return null;
  const apiKey = getConfig("GEMINI_API_KEY");
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

async function generateWithModel(ai, model, contents, config, timeoutMs = 9000) {
  const finalCfg = buildModelConfig(model, config);
  if (aiGenerateOverride) {
    return withTimeout(
      Promise.resolve(aiGenerateOverride({ model, contents, config: finalCfg })),
      timeoutMs
    );
  }
  return withTimeout(
    ai.models.generateContent({ model, contents, config: finalCfg }),
    timeoutMs
  );
}

const EXPENSE_SCHEMA = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    required: ["amount", "item", "category", "intent", "paymentMethod"],
    properties: {
      type: { type: Type.STRING, enum: ["expense", "income", "transfer"] },
      amount: { type: Type.INTEGER },
      item: { type: Type.STRING },
      category: {
        type: Type.STRING,
        enum: [
          "Makan Pokok",
          "Jajan & Kopi",
          "Transport",
          "Belanja & Barang",
          "Hiburan & Game",
          "Tagihan",
          "Investasi",
          "Pemasukan",
          "Lainnya",
        ],
      },
      intent: { type: Type.STRING, enum: ["NEED", "WANT", "GIFT", "ASSET", "INCOME"] },
      walletId: { type: Type.STRING },
      toWalletId: { type: Type.STRING },
      paymentMethod: { type: Type.STRING },
      timeHint: { type: Type.STRING },
      notes: { type: Type.STRING },
    },
  },
};

export function cleanPunctuation(str) {
  return String(str || "")
    .replace(/^[\s,.:;•\-_/+&]+|[\s,.:;•\-_/+&]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanDateFromItem(itemText) {
  return String(itemText || "")
    .replace(/(?:pada\s+)?(?:tanggal|tgl)\s*\d{1,2}(?:\s*(?:bulan\s+)?(?:kemarin|kemaren|lalu))?/gi, " ")
    .replace(/(?:kemarin\s+lusa|kemaren\s+lusa|\d+\s*hari\s*(?:yang\s*)?lalu)/gi, " ")
    .replace(/(?:(?:kemarin|kemaren|pada)\s+)?(?:hari\s+)?(?:senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|ahad)(?:\s+(?:kemarin|kemaren|lalu|malem|malam|siang|pagi|sore))?/gi, " ")
    .replace(/(?:pada\s+)?(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?(?:\s*(?:pagi|siang|sore|malem|malam|subuh|wib))?/gi, " ")
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:pagi|siang|sore|malem|malam|subuh|wib|wita|wit))?\b/gi, " ")
    .replace(/\b(?:[01]?\d|2[0-3])\.(?:[0-5]\d)\s*(?:wib|wita|wit)\b/gi, " ")
    .replace(/\b(?:kemarin\s+malem|kemaren\s+malem|tadi\s+malem|tadi\s+malam|kemarin\s+siang|kemaren\s+siang|kemarin\s+pagi|kemaren\s+pagi|kemarin\s+sore|kemaren\s+sore|semalam|semalem|kemarin|kemaren|hari\s+ini|tadi\s+pagi|tadi\s+siang|tadi\s+sore)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanItemName(str) {
  const rawClean = cleanPunctuation(str);
  if (/^(?:tadi\s+)?(?:makan\s+)?(?:siang|maksi)$/i.test(rawClean)) return "makan siang";
  if (/^(?:tadi\s+)?(?:makan\s+)?(?:malem|malam)$/i.test(rawClean)) return "makan malam";
  if (/^(?:tadi\s+)?(?:makan\s+)?(?:pagi|sarapan)$/i.test(rawClean)) return "makan pagi";
  if (/^(?:tadi\s+)?(?:makan\s+)?(?:sore)$/i.test(rawClean)) return "makan sore";

  let s = cleanDateFromItem(str)
    .replace(/^[\s,.:;•\-_/+&]+|[\s,.:;•\-_/+&]+$/g, "")
    .trim();

  s = s.replace(/\b(?:buat\s+makan|buat\s+ngemil|buat\s+jajan|buat\s+sarapan)\b/gi, " ");
  s = s.replace(/\b(?:pake|pakai|via|dari\s+rekening|dari\s+saldo|masuk(?:\s+ke)?|ke)\s+(?:bank\s+saqu|saqu\s*booster|saku\s*booster|saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist|saqu\s*utama|saku\s*utama|saqu\s*kos|pos\s*kos|saku\s*kos|saqu|saku|booster|bni|wondr|wonder|cash|tunai|gotrade|shopeepay|shoppepay|spaylater|paylater|spl)\b/gi, " ");

  s = s.replace(/^(?:(?:hadiah|kado)\s+)?(?:buat|untuk)\s+(?:(?:ultah|ulang\s+tahun|anniv|anniversary)\s+)?(?:cewe|cewek|pacar|doi|istri|suami|ortu|ibu|mama|ayah|bapak)(?:\s+(?:aku|ku|gua|gue))?(?:\s+ada)?\s+(?=\S)/i, "");
  s = s.replace(/^.*?\bada\s+(?=\S)/i, "");

  if (/^(?:makan\s+)?(?:siang|maksi)$/i.test(s)) return "makan siang";
  if (/^(?:makan\s+)?(?:malem|malam)$/i.test(s)) return "makan malam";
  if (/^(?:makan\s+)?(?:pagi|sarapan)$/i.test(s)) return "makan pagi";
  if (/^(?:makan\s+)?(?:sore)$/i.test(s)) return "makan sore";

  const stripRegex = /^(?:oiya|o\s*iya|oya|eh|tuh|nih|trs|terus|juga|dan|sama|ama|plus|tambah|lalu|tadi|barusan|baru\s+aja|aku|gue|gua|saya|kita|kami|beliin|beli|belanja|bayar|pesen|pesan|order|ngopi|jajan|dapet|dapat|terima|dikasih|dapatin|duit|uang|pemasukan|dari|kurangin|potong|jam|pukul)\s+/i;
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.trim().replace(stripRegex, "").trim();
  }

  const mealPrefixMatch = s.match(/^makan(?:\s+(?:siang|malem|malam|pagi|sore))?\s+(\S+.*)$/i);
  if (mealPrefixMatch) {
    s = mealPrefixMatch[1].trim();
  } else if (/^makan\s*$/i.test(s)) {
    return "makan";
  }

  s = s.replace(/\s+(?:pagi|siang|sore|malem|malam|subuh|tadi|barusan(?:\s+beli)?|baru\s+aja(?:\s+beli)?)$/gi, "");
  s = s.replace(/\s+(?:aja|itu|dong|nih|deh|ya|tuh|pake|pakai|dari|via|masuk|ke)$/gi, "");
  s = cleanPunctuation(s);

  if (/^(?:siang|maksi)$/i.test(s)) return "makan siang";
  if (/^(?:malem|malam)$/i.test(s)) return "makan malam";
  if (/^(?:pagi|sarapan)$/i.test(s)) return "makan pagi";
  if (/^(?:sore)$/i.test(s)) return "makan sore";

  return s || "Transaksi";
}

export function hasTimeHint(text) {
  const lower = String(text || "").toLowerCase();
  return (
    /(?:jam|pukul)\s*\d{1,2}/i.test(lower) ||
    /\b(?:[01]?\d|2[0-3]):[0-5]\d\b/.test(lower) ||
    /\b(?:[01]?\d|2[0-3])\.(?:[0-5]\d)\s*(?:wib|wita|wit)?\b/i.test(lower) ||
    /\b(?:malem|malam|semalam|semalem|sore|siang|pagi|sarapan|subuh)\b/i.test(lower)
  );
}

export function resolveTimeWib(text, defaultHour, defaultMinute) {
  const lower = String(text || "").toLowerCase();
  const timeMatch =
    lower.match(/(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?(?:\s*(pagi|siang|sore|malem|malam|subuh))?/i) ||
    lower.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*(pagi|siang|sore|malem|malam|subuh|wib|wita|wit))?\b/i) ||
    lower.match(/\b([01]?\d|2[0-3])\.([0-5]\d)\s*(?:wib|wita|wit)?\b/i);
  if (timeMatch) {
    let hour = parseInt(timeMatch[1], 10);
    const minute = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;
    const period = (timeMatch[3] || "").toLowerCase();
    if ((period === "malem" || period === "malam") && hour < 12) hour += 12;
    else if (period === "sore" && hour < 12) hour += 12;
    else if (period === "siang" && hour < 11) hour += 12;
    else if (period === "pagi" && hour === 12) hour = 0;
    else if (!period && hour < 12) {
      if (/\b(?:malem|malam|semalam|semalem)\b/i.test(lower) && hour >= 1) hour += 12;
      else if (/\bsore\b/i.test(lower) && hour <= 7) hour += 12;
      else if (/\bsiang\b/i.test(lower) && hour <= 5) hour += 12;
    }
    return { hour: hour % 24, minute };
  }

  if (/\b(?:barusan|baru\s+(?:aja|saja)|sekarang)\b/i.test(lower)) {
    return { hour: defaultHour, minute: defaultMinute };
  }

  if (/\b(?:malem|malam|semalam|semalem)\b/i.test(lower)) return { hour: 20, minute: 30 };
  if (/\b(?:sore)\b/i.test(lower)) return { hour: 16, minute: 30 };
  if (/\b(?:siang)\b/i.test(lower)) return { hour: 12, minute: 30 };
  if (/\b(?:pagi|sarapan)\b/i.test(lower)) return { hour: 8, minute: 30 };
  if (/\b(?:subuh)\b/i.test(lower)) return { hour: 4, minute: 30 };

  return { hour: defaultHour, minute: defaultMinute };
}

function resolveGlobalTimeHint(text) {
  const raw = String(text || "");
  if (/\b(?:semalam|semalem|tadi\s+malem|tadi\s+malam)\b/i.test(raw)) {
    return resolveTimeWib(raw, 20, 30);
  }

  const cleanMealWords = raw.replace(/\b(?:makan|mam)\s+(?:pagi|siang|sore|malem|malam)\b/gi, "makan");

  const directDatePair = cleanMealWords.match(
    /(?:(?:kemarin|kemaren|lusa|hari\s+\w+|senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|ahad|(?:tanggal|tgl)\s*\d{1,2})\s+(?:tadi\s+)?(?:pagi|siang|sore|malem|malam|subuh|(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?(?:\s*(?:pagi|siang|sore|malem|malam|subuh))?)|(?:pagi|siang|sore|malem|malam|subuh)\s+(?:kemarin|kemaren|lalu))/i
  );
  if (directDatePair) {
    return resolveTimeWib(directDatePair[0], 12, 0);
  }

  const hasNumericClock = /(?:jam|pukul)\s*\d{1,2}|\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:[01]?\d|2[0-3])\.[0-5]\d\s*(?:wib|wita|wit)?\b/i.test(raw);
  if (!hasNumericClock && /\b(?:barusan|baru\s+(?:aja|saja)|sekarang)\b/i.test(raw)) {
    return null;
  }

  const masked = cleanMealWords
    .replace(/(?:tanggal|tgl)\s*\d{1,2}/gi, (m) => " ".repeat(m.length))
    .replace(/(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?/gi, (m) => " ".repeat(m.length))
    .replace(/\b\d+\s*hari\s*(?:yang\s*)?lalu/gi, (m) => " ".repeat(m.length))
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, (m) => " ".repeat(m.length))
    .replace(/\b(?:[01]?\d|2[0-3])\.(?:[0-5]\d)\s*(?:wib|wita|wit)?\b/gi, (m) => " ".repeat(m.length));

  const amountRegex = /(?:rp\.?\s*)?\d+(?:[.,]\d+)?\s*(?:k|rb|ribu|jt|juta)\b|(?:rp\.?\s*)\d+|\b\d{1,3}(?:[.,]\d{3})+\b|\b\d{4,9}\b/gi;
  const matches = [...masked.matchAll(amountRegex)];
  if (matches.length <= 1) {
    return hasTimeHint(raw) ? resolveTimeWib(raw, 12, 0) : null;
  }

  const firstIdx = matches[0].index;
  const lastMatch = matches[matches.length - 1];
  const lastEnd = lastMatch.index + lastMatch[0].length;

  const beforeFirstAmount = cleanMealWords.slice(0, firstIdx);
  const afterLastAmount = cleanMealWords.slice(lastEnd);
  const firstSplit = beforeFirstAmount.split(/[\n,;•*-]/);
  const headerPart = firstSplit.length > 1 ? firstSplit[0] : beforeFirstAmount;

  if (hasTimeHint(headerPart)) return resolveTimeWib(headerPart, 12, 0);
  if (hasTimeHint(afterLastAmount)) return resolveTimeWib(afterLastAmount, 12, 0);
  return null;
}

export function applyTimeReplyToPendingItems(items = [], replyText = "") {
  const raw = String(replyText || "").trim();
  const clauses = raw.split(/[\n,;]+|\b(?:terus|trs|lalu|kemudian)\b/i).map((c) => c.trim()).filter(Boolean);

  const matchesItem = (clause, itemName) => {
    const cLow = clause.toLowerCase();
    const full = String(itemName || "").toLowerCase().trim();
    if (!full) return false;
    if (cLow.includes(full)) return true;
    const words = full.split(/\s+/).filter((w) => w.length >= 3);
    return words.some((w) => cLow.includes(w));
  };

  let defaultTime = null;
  const fallbackClause = clauses.find(
    (c) =>
      hasTimeHint(c) &&
      (/\b(?:sisanya|lainnya|semua|semuanya)\b/i.test(c) || !items.some((it) => matchesItem(c, it.item)))
  );
  if (fallbackClause) {
    defaultTime = resolveTimeWib(fallbackClause, 12, 0);
  } else if (clauses.length === 1 && hasTimeHint(raw)) {
    defaultTime = resolveTimeWib(raw, 12, 0);
  }

  return items.map((it) => {
    const specificClause = clauses.find((c) => matchesItem(c, it.item) && hasTimeHint(c));
    const resolved = specificClause
      ? resolveTimeWib(specificClause, 12, 0)
      : it.timeKnown !== false
        ? null
        : defaultTime;

    if (!resolved) return it;
    const wib = toWibParts(it.createdAt);
    return {
      ...it,
      createdAt: fromWib(wib.year, wib.month, wib.date, resolved.hour, resolved.minute).toISOString(),
      timeKnown: true,
    };
  });
}

export function parseNaturalDate(text, ref = new Date()) {
  const lower = text.toLowerCase();
  const refWib = toWibParts(ref);
  let { year, month, date } = refWib;
  let matchedText = null;

  const dateMatch = lower.match(/(?:tanggal|tgl)\s*(\d{1,2})(?:\s*(?:bulan\s+)?(?:kemarin|kemaren|lalu))?/i);
  if (dateMatch) {
    const targetDateNum = parseInt(dateMatch[1], 10);
    if (targetDateNum >= 1 && targetDateNum <= 31) {
      if (targetDateNum > date || /bulan\s+(?:kemarin|kemaren|lalu)/i.test(dateMatch[0])) {
        month -= 1;
      }
      date = targetDateNum;
      matchedText = dateMatch[0].trim();
    }
  } else if (
    lower.includes("kemarin lusa") ||
    lower.includes("kemaren lusa") ||
    lower.includes("2 hari lalu") ||
    lower.includes("2 hari yang lalu")
  ) {
    date -= 2;
    matchedText = "kemarin lusa";
  } else if (/(\d+)\s*hari\s*(?:yang\s*)?lalu/i.test(lower)) {
    const nDaysMatch = lower.match(/(\d+)\s*hari\s*(?:yang\s*)?lalu/i);
    date -= parseInt(nDaysMatch[1], 10);
    matchedText = nDaysMatch[0];
  } else if (/(?:(?:kemarin|kemaren|pada)\s+)?(?:hari\s+)?(senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|ahad)(?:\s+(?:kemarin|kemaren|lalu))?/i.test(lower)) {
    const dayMap = { minggu: 0, ahad: 0, senin: 1, selasa: 2, rabu: 3, kamis: 4, jumat: 5, "jum'at": 5, sabtu: 6 };
    const dayMatch = lower.match(/(?:(?:kemarin|kemaren|pada)\s+)?(?:hari\s+)?(senin|selasa|rabu|kamis|jumat|jum'at|sabtu|minggu|ahad)(?:\s+(?:kemarin|kemaren|lalu))?/i);
    const targetDay = dayMap[dayMatch[1].toLowerCase()];
    let diff = refWib.day - targetDay;
    if (diff <= 0) diff += 7;
    date -= diff;
    matchedText = dayMatch[0].trim();
  } else if (/\b(?:kemarin|kemaren|semalam|semalem|tadi\s+malem|tadi\s+malam)\b/i.test(lower)) {
    const isTadiMalam = /\btadi\s+(?:malem|malam)\b/i.test(lower) && !/\b(?:kemarin|kemaren)\b/i.test(lower);
    if (!isTadiMalam || refWib.hour < 18) {
      date -= 1;
    }
    matchedText = "kemarin";
  }

  const targetWib = toWibParts(fromWib(year, month, date, 12, 0));
  const isDifferentDay = Boolean(matchedText) && (
    targetWib.year !== refWib.year || targetWib.month !== refWib.month || targetWib.date !== refWib.date
  );
  const globalTime = resolveGlobalTimeHint(text);
  const timeKnown = !isDifferentDay || Boolean(globalTime);
  const { hour, minute } = isDifferentDay
    ? (globalTime || { hour: 12, minute: 0 })
    : (globalTime || { hour: refWib.hour, minute: refWib.minute });

  return { date: fromWib(year, month, date, hour, minute), matchedText, timeKnown };
}

function findClauseHint(text, item) {
  const name = String(item || "").toLowerCase().trim();
  if (!name) return "";
  const clauses = String(text || "").split(/[\n,;]+|\b(?:terus|trs|lalu|kemudian)\b/i);
  return clauses.find((c) => c.toLowerCase().includes(name)) || "";
}

const WALLET_ALIAS_RULES = [
  {
    match: (w) => w.id === "spaylater" || w.role === "credit" || w.name.toLowerCase().includes("paylater"),
    re: /\b(?:spaylater|shopee\s*paylater|shoppepay\s*later|paylater|spl|bnpl)\b/gi,
  },
  {
    match: (w) => w.id === "shopeepay" || (w.name.toLowerCase().includes("shopeepay") && w.role !== "credit"),
    re: /\b(?:shopeepay|shoppepay|shopee\s*pay|spay)\b/gi,
  },
  {
    match: (w) => w.id.includes("booster") || w.name.toLowerCase().includes("booster"),
    re: /\b(?:saqu\s*booster|saku\s*booster|booster)\b/gi,
  },
  {
    match: (w) => w.id === "saqu_wishlist" || w.name.toLowerCase().includes("wishlist"),
    re: /\b(?:saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist)\b/gi,
  },
  {
    match: (w) => w.id === "saqu" || w.name.toLowerCase().includes("pos kos"),
    re: /\b(?:saqu\s*kos|pos\s*kos|saku\s*kos)\b/gi,
  },
  {
    match: (w) => w.id === "saqu_utama" || w.name.toLowerCase().includes("utama"),
    fallbackMatch: (w) =>
      w.id === "saqu" ||
      (w.name.toLowerCase().includes("saqu") &&
        !w.name.toLowerCase().includes("booster") &&
        !w.name.toLowerCase().includes("wishlist")),
    re: /\b(?:saqu\s*utama|saku\s*utama|saqu\s*biasa|bank\s*saqu|saqu|saku)\b/gi,
  },
  {
    match: (w) => w.id === "bni" || w.name.toLowerCase().includes("bni") || w.name.toLowerCase().includes("wondr"),
    re: /\b(?:bni|wondr|wonder)\b/gi,
  },
  {
    match: (w) => w.id === "cash" || w.name.toLowerCase().includes("cash") || w.name.toLowerCase().includes("tunai"),
    re: /\b(?:cash|tunai|uang\s*fisik)\b/gi,
  },
  {
    match: (w) => w.id.includes("gotrade") || w.name.toLowerCase().includes("gotrade") || w.role === "emergency",
    re: /\b(?:gotrade|dana\s*darurat|darurat)\b/gi,
  },
];

const DEST_WALLET_PHRASE_RE =
  /\b(?:masuk(?:\s+ke)?|ke)\s+(?:rekening\s+|dompet\s+|saldo\s+)?(?:spaylater|shopee\s*paylater|shoppepay\s*later|paylater|spl|bnpl|shopeepay|shoppepay|shopee\s*pay|spay|saqu\s*booster|saku\s*booster|booster|saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist|saqu\s*kos|pos\s*kos|saku\s*kos|saqu\s*utama|saku\s*utama|saqu\s*biasa|bank\s*saqu|saqu|saku|bni|wondr|wonder|cash|tunai|gotrade)\b/gi;

const SOURCE_PREP_WALLET_PHRASE_RE =
  /\b(?:dari|dr|pake|pakai|via)\s+(?:rekening\s+|dompet\s+|saldo\s+)?(?:spaylater|shopee\s*paylater|shoppepay\s*later|paylater|spl|bnpl|shopeepay|shoppepay|shopee\s*pay|spay|saqu\s*booster|saku\s*booster|booster|saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist|saqu\s*kos|pos\s*kos|saku\s*kos|saqu\s*utama|saku\s*utama|saqu\s*biasa|bank\s*saqu|saqu|saku|bni|wondr|wonder|cash|tunai|gotrade)\b/gi;

function stripWalletMentionsByPrefix(text, wallets = [], baseRe, prefixPattern) {
  let out = String(text || "").replace(baseRe, (m) => " ".repeat(m.length));
  const customNames = (wallets || [])
    .map((w) => String(w.name || "").trim())
    .filter((n) => n.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const name of customNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${prefixPattern}${escaped}\\b`, "gi"), (m) => " ".repeat(m.length));
  }
  return out;
}

export function stripDestinationWalletMentions(text, wallets = []) {
  return stripWalletMentionsByPrefix(
    text,
    wallets,
    DEST_WALLET_PHRASE_RE,
    "\\b(?:masuk(?:\\s+ke)?|ke)\\s+(?:rekening\\s+|dompet\\s+|saldo\\s+)?"
  );
}

function stripSourcePrepWalletMentions(text, wallets = []) {
  return stripWalletMentionsByPrefix(
    text,
    wallets,
    SOURCE_PREP_WALLET_PHRASE_RE,
    "\\b(?:dari|dr|pake|pakai|via)\\s+(?:rekening\\s+|dompet\\s+|saldo\\s+)?"
  );
}

/** Deteksi seluruh walletId yang disebut eksplisit (role: "any" | "source"). Cek nama dompet lengkap dulu sebelum alias umum. */
export function detectAllExplicitWalletIds(text, wallets = [], { role = "any" } = {}) {
  if (!text || !Array.isArray(wallets) || wallets.length === 0) return [];
  let work = (role === "source" ? stripDestinationWalletMentions(text, wallets) : String(text)).toLowerCase();
  const found = [];

  const customWallets = [...wallets]
    .filter((w) => String(w.name || "").trim().length >= 3)
    .sort((a, b) => b.name.length - a.name.length);
  for (const w of customWallets) {
    const cleanName = w.name.trim().toLowerCase();
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re =
      cleanName === "dana"
        ? /\b(?:pake|pakai|via|dari|dr|ke|masuk(?:\s+ke)?|saldo)\s+dana\b/gi
        : new RegExp(`\\b${escaped}\\b`, "gi");
    let matched = false;
    work = work.replace(re, (m) => {
      matched = true;
      return " ".repeat(m.length);
    });
    if (matched && !found.includes(w.id)) found.push(w.id);
  }

  for (const rule of WALLET_ALIAS_RULES) {
    let matched = false;
    work = work.replace(rule.re, (m) => {
      matched = true;
      return " ".repeat(m.length);
    });
    if (matched) {
      const w = wallets.find(rule.match) || (rule.fallbackMatch ? wallets.find(rule.fallbackMatch) : null);
      if (w && !found.includes(w.id)) found.push(w.id);
    }
  }

  return found;
}

/** Verifikasi bahwa walletId yang dikembalikan AI benar-benar disebut di pesan user (anti-halusinasi dompet). */
function verifyAiWalletId(aiWalletId, text, wallets = [], role = "any", extraContextText = "") {
  const validIds = new Set((wallets || []).map((w) => w.id));
  const candidate = String(aiWalletId || "").trim();
  const resolved = validIds.has(candidate) ? candidate : detectExplicitWalletId(candidate, wallets);
  if (!resolved) return "";
  const explicitInText = new Set(detectAllExplicitWalletIds(text, wallets, { role }));
  if (explicitInText.has(resolved)) return resolved;
  if (extraContextText) {
    const explicitInCtx = new Set(detectAllExplicitWalletIds(extraContextText, wallets, { role }));
    if (explicitInCtx.has(resolved)) return resolved;
  }
  return "";
}

/** Deteksi wallet HANYA jika disebut eksplisit oleh user di pesan. Mengembalikan walletId atau "". */
export function detectExplicitWalletId(text, wallets = [], options = {}) {
  return detectAllExplicitWalletIds(text, wallets, options)[0] || "";
}

function detectPaymentMethod(text) {
  const lower = String(text || "").toLowerCase();
  if (/\b(?:spaylater|shopee\s*paylater|shoppepay\s*later|paylater|spl|kartu kredit|cc)\b/.test(lower)) return "SPayLater";
  if (/\b(?:shopeepay|shoppepay|shopee\s*pay|spay)\b/.test(lower)) return "ShopeePay";
  if (/\b(?:saqu\s*booster|booster)\b/.test(lower)) return "Saqu Booster";
  if (/\b(?:bank\s*saqu|saqu)\b/.test(lower)) return "Bank Saqu";
  if (/\b(?:bni|wondr)\b/.test(lower)) return "BNI";
  if (/\b(?:cash|tunai)\b/.test(lower)) return "Cash";
  if (/\b(?:transfer|tf|bca|mandiri|bri)\b/.test(lower)) return "Transfer";
  return "QRIS";
}

function isLikelyIncomeText(text) {
  const lower = String(text || "").toLowerCase();
  return /\b(?:dapet|dapat|dapatin|pemasukan|income|gajian|cuan|bonus|dikasih|dpt|terima\s+(?:uang|duit|transfer)|transferan\s+masuk|duit\s+masuk|uang\s+masuk|cashback|refund|dividen|ngamen|freelance|honor|fee\s+project|nemui?\s+duit|jual(?:an)?\s+laku|rejeki|rezeki)\b/i.test(lower);
}

const SLANG_REPLACEMENTS = [
  [/\b(?:setengah\s+juta|stengah\s+juta|stgh\s+jt|stgh\s+juta)\b/gi, "500000"],
  [/\b(?:sejuta|satu\s+juta)\b/gi, "1000000"],
  [/\bgocap\b/gi, "50000"],
  [/\bnoban\b/gi, "20000"],
  [/\bceban\b/gi, "10000"],
  [/\bgoceng\b/gi, "5000"],
  [/\b(?:seceng|seribu)\b/gi, "1000"],
  [/\bgopek\b/gi, "500"],
];

function normalizeSlangNominals(text) {
  let out = String(text || "");
  for (const [re, rep] of SLANG_REPLACEMENTS) {
    out = out.replace(re, rep);
  }
  return out;
}

function parseSingleTransaction(chunk, amount, baseDate = new Date(), contextHint = {}) {
  let itemDate = baseDate;
  let timeKnown = contextHint.timeKnown !== false;
  if (hasTimeHint(chunk)) {
    const baseWib = toWibParts(baseDate);
    const { hour, minute } = resolveTimeWib(chunk, baseWib.hour, baseWib.minute);
    itemDate = fromWib(baseWib.year, baseWib.month, baseWib.date, hour, minute);
    timeKnown = true;
  }

  const isIncome = contextHint.forceIncome || isLikelyIncomeText(chunk);
  const chunkNoAmount = chunk
    .replace(/(?:rp\.?\s*)?\b\d{1,3}(?:[.,]\d{3})+\b/gi, "")
    .replace(/(?:rp\.?\s*)?\d+(?:[.,]\d+)?\s*(k|rb|ribu|jt|juta)?/gi, "")
    .replace(/\b(?:setengah\s+juta|stengah\s+juta|stgh\s+jt|stgh\s+juta|sejuta|satu\s+juta|gocap|noban|ceban|goceng|seceng|seribu|gopek)\b/gi, "")
    .replace(/[-*•]/g, " ")
    .replace(/\b(aku|hari|ini|udah|itu|aja|lagi|dan|lalu|terus|sama|juga)\b/gi, "")
    .replace(/\b(qris|gopay|ovo|shopeepay|shoppepay|dana|bca|mandiri|bni|wondr|wonder|bank\s*saqu|saqu\s*booster|saku\s*booster|saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist|saqu\s*utama|saku\s*utama|saqu\s*kos|pos\s*kos|saku\s*kos|saqu|saku|booster|gotrade|transfer|cash|tunai|spaylater|paylater|spl)\b/gi, "");

  let item = cleanItemName(chunkNoAmount);
  if (!item || item === "Transaksi") item = isIncome ? "Pemasukan" : "Pengeluaran";

  const walletRole = isIncome ? "any" : "source";
  const walletId = detectExplicitWalletId(chunk, contextHint.wallets, { role: walletRole }) || contextHint.walletId || "";
  const ownPayment = detectPaymentMethod(chunk);
  const paymentMethod = ownPayment !== "QRIS" ? ownPayment : contextHint.payment || "QRIS";

  if (isIncome) {
    return {
      type: "income",
      amount,
      item,
      category: "Pemasukan",
      intent: "INCOME",
      walletId,
      paymentMethod,
      createdAt: itemDate.toISOString(),
      timeKnown,
      notes: chunk.trim(),
    };
  }

  const { category, intent } = classifyExpense(item, { isGift: contextHint.isGift });
  return {
    type: "expense",
    amount,
    item,
    category,
    intent,
    walletId,
    paymentMethod,
    createdAt: itemDate.toISOString(),
    timeKnown,
    notes: chunk.trim(),
  };
}

function fallbackExpenseParser(text, referenceDate = new Date(), wallets = []) {
  const normalizedText = normalizeSlangNominals(text);
  const { date: targetDate, timeKnown: baseTimeKnown } = parseNaturalDate(normalizedText, referenceDate);
  const maskedText = normalizedText
    .replace(/(?:^|\n)\s*\d{1,2}[.)]\s+/g, (m) => " ".repeat(m.length))
    .replace(/(?:tanggal|tgl)\s*\d{1,2}/gi, (m) => " ".repeat(m.length))
    .replace(/(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?/gi, (m) => " ".repeat(m.length))
    .replace(/\b\d+\s*hari\s*(?:yang\s*)?lalu/gi, (m) => " ".repeat(m.length))
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, (m) => " ".repeat(m.length))
    .replace(/\b(?:[01]?\d|2[0-3])\.(?:[0-5]\d)\s*(?:wib|wita|wit)?\b/gi, (m) => " ".repeat(m.length));

  const isGift = hasGiftContext(normalizedText);
  const payment = detectPaymentMethod(normalizedText);
  const forceIncome = isLikelyIncomeText(normalizedText);
  const globalWalletId = detectExplicitWalletId(normalizedText, wallets, { role: forceIncome ? "any" : "source" });

  const regex = /(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(k|rb|ribu|jt|juta)\b|(?:rp\.?\s*)(\d{1,3}(?:[.,]\d{3})+|\d{3,})|\b(\d{1,3}(?:\.\d{3})+)\b|\b(\d{4,9})\b/gi;
  const matches = [];
  let m;
  while ((m = regex.exec(maskedText)) !== null) {
    const rawVal = m[1] || m[3] || m[4] || m[5];
    if (rawVal) {
      let amount = 0;
      const unit = (m[2] || "").toLowerCase();
      if (m[4]) {
        amount = Math.round(parseFloat(m[4].replace(/\./g, "").replace(",", ".")));
      } else if (unit === "k" || unit === "rb" || unit === "ribu") {
        amount = Math.round(parseFloat(rawVal.replace(",", ".")) * 1000);
      } else if (unit === "jt" || unit === "juta") {
        amount = Math.round(parseFloat(rawVal.replace(",", ".")) * 1000000);
      } else {
        amount = Math.round(parseFloat(rawVal.replace(/\./g, "").replace(",", ".")));
      }
      if (amount > 0) matches.push({ start: m.index, end: regex.lastIndex, amount });
    }
  }

  if (matches.length === 0) return [];

  if (matches.length === 1) {
    return [
      parseSingleTransaction(normalizedText, matches[0].amount, targetDate, {
        isGift,
        payment,
        walletId: globalWalletId,
        wallets,
        timeKnown: baseTimeKnown,
        forceIncome,
      }),
    ];
  }

  const results = [];
  let prevEnd = 0;
  for (let i = 0; i < matches.length; i++) {
    const nextStart = matches[i + 1] ? matches[i + 1].start : normalizedText.length;
    const afterSlice = normalizedText.slice(matches[i].end, nextStart);
    const trailingMod = afterSlice.match(
      /^\s*(?:(?:qris|gopay|ovo|dana|shopeepay|shoppepay|cash|tunai|transfer|tf|bca|mandiri|bni|wondr|wonder|bank\s*saqu|saqu\s*booster|saku\s*booster|saqu\s*wishlist|saku\s*wishlist|pos\s*wishlist|saqu\s*utama|saku\s*utama|saqu\s*kos|pos\s*kos|saku\s*kos|saqu|saku|booster|bri|spaylater|paylater|spl|pagi|siang|sore|malem|malam|subuh|(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?(?:\s*(?:pagi|siang|sore|malem|malam|subuh))?|\b(?:[01]?\d|2[0-3])[.:][0-5]\d(?:\s*(?:wib|wita|wit))?)\b[\s,;.•*-]*)+/i
    );
    const chunkEnd = matches[i].end + (trailingMod ? trailingMod[0].length : 0);
    const chunk = normalizedText.slice(prevEnd, chunkEnd);
    prevEnd = chunkEnd;
    results.push(
      parseSingleTransaction(chunk, matches[i].amount, targetDate, {
        isGift,
        payment,
        walletId: globalWalletId,
        wallets,
        timeKnown: baseTimeKnown,
        forceIncome,
      })
    );
  }

  return results;
}

function withTimeout(promise, ms = 5500) {
  let timeoutId;
  const timer = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("AI_TIMEOUT")), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(timeoutId));
}

function extractJsonObject(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {}
    }
    const first = s.indexOf("{");
    const last = s.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(s.slice(first, last + 1));
      } catch {}
    }
    return null;
  }
}

export function normalizeParsedTransactions(items, text, targetDate, baseTimeKnown, wallets = [], referenceDate = new Date()) {
  const isGift = hasGiftContext(text);
  const globalSourceWalletId = detectExplicitWalletId(text, wallets, { role: "source" });
  const globalAnyWalletId = detectExplicitWalletId(text, wallets);
  const validWalletIds = new Set((wallets || []).map((w) => w.id));

  return (items || [])
    .filter((it) => Number(it.amount) > 0)
    .map((it) => {
      const txType = String(it.type || "expense").toLowerCase() === "income" ? "income" : "expense";
      const item = cleanItemName(it.item) || (txType === "income" ? "Pemasukan" : "Pengeluaran");
      const clause = findClauseHint(text, item);

      const clauseDateInfo = clause ? parseNaturalDate(clause, referenceDate) : null;
      let itemDate = clauseDateInfo?.matchedText ? clauseDateInfo.date : targetDate;
      let timeKnown = clauseDateInfo?.matchedText ? clauseDateInfo.timeKnown : baseTimeKnown;
      const rawHint = [it.timeHint, it.item, it.notes, clause].filter(Boolean).join(" ");
      const hasExplicitClockInHint = /(?:jam|pukul)\s*\d{1,2}|\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:[01]?\d|2[0-3])\.[0-5]\d\s*(?:wib|wita|wit)?\b/i.test(rawHint);
      const isJustNow = /\b(?:barusan|baru\s+(?:aja|saja)|sekarang)\b/i.test(clause || text);
      if (hasTimeHint(rawHint) && (hasExplicitClockInHint || !isJustNow)) {
        const baseWib = toWibParts(itemDate);
        const { hour, minute } = resolveTimeWib(rawHint, baseWib.hour, baseWib.minute);
        itemDate = fromWib(baseWib.year, baseWib.month, baseWib.date, hour, minute);
        timeKnown = true;
      }

      const walletRole = txType === "expense" ? "source" : "any";
      const explicitClauseWallet = detectExplicitWalletId(clause, wallets, { role: walletRole });
      const globalForType = txType === "expense" ? globalSourceWalletId : globalAnyWalletId;
      const verifiedAiWallet = it.walletId ? verifyAiWalletId(it.walletId, text, wallets, walletRole) : "";
      const walletId = explicitClauseWallet || verifiedAiWallet || globalForType || "";

      const walletObj = wallets.find((w) => w.id === walletId);
      const paymentMethod = walletObj?.name || detectPaymentMethod(clause || text);

      if (txType === "income") {
        return {
          type: "income",
          amount: Math.round(Number(it.amount) || 0),
          item,
          category: "Pemasukan",
          intent: "INCOME",
          walletId,
          walletName: walletObj?.name || "",
          paymentMethod,
          createdAt: itemDate.toISOString(),
          timeKnown,
          notes: it.notes || "",
        };
      }

      const known = classifyExpense(item, { isGift });
      const giftFallback = !known.matched && isGift && it.intent === "WANT";
      return {
        type: "expense",
        amount: Math.round(Number(it.amount) || 0),
        item,
        category: known.matched ? known.category : giftFallback ? "Belanja & Barang" : (it.category || "Lainnya"),
        intent: known.matched ? known.intent : giftFallback ? "GIFT" : (it.intent || "WANT"),
        walletId,
        walletName: walletObj?.name || "",
        paymentMethod,
        createdAt: itemDate.toISOString(),
        timeKnown,
        notes: it.notes || "",
      };
    });
}

/** Deterministic multi-line fallback for debt lists (utang/piutang) + split-bill/tx edits if AI ever fails */
function parseLocalDebtListAndEdits(text, transactions = []) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const debtUpdates = [];
  const txEdits = [];
  let currentDebtType = null;

  for (const line of lines) {
    const low = line.toLowerCase();
    if (/^(?:daftar\s+)?piutang\s*:?$/i.test(low)) {
      currentDebtType = "piutang";
      continue;
    }
    if (/^(?:daftar\s+)?(?:utang|hutang)\s*:?$/i.test(low)) {
      currentDebtType = "utang";
      continue;
    }

    // Split / edit existing tx: "terus yang ikan bakar aku bagi dua jadi per orang 68.5k"
    if (/\b(?:bagi\s+dua|dibagi\s+2|bagi\s+2|patungan|ubah|ganti|revisi|koreksi)\b/i.test(low)) {
      const amt = parseAmount(line);
      const matchedTx = (transactions || []).find((t) => {
        const itemWords = String(t.item || "").toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
        return itemWords.length > 0 && itemWords.some((w) => low.includes(w));
      });
      if (matchedTx && amt > 0) {
        txEdits.push({
          op: /\b(?:bagi\s+dua|dibagi\s+2|bagi\s+2|patungan)\b/i.test(low) ? "split" : "edit",
          txId: matchedTx.id,
          itemQuery: matchedTx.item,
          newAmount: amt,
          note: line.slice(0, 120),
        });
        continue;
      }
    }

    // Bullet item under utang/piutang: "1. andani 86k" or "- ganis 9.7k"
    if (currentDebtType) {
      const m = line.match(/^(?:\d+[.)]\s*|[-*•]\s*)?([a-zA-Z][a-zA-Z\s]{1,35}?)\s+([\d.,]+)\s*(jt|juta|rb|ribu|k)?\b/i);
      if (m) {
        const amt = parseAmount(`${m[2]}${m[3] || ""}`);
        if (amt > 0) {
          debtUpdates.push({
            op: "upsert",
            type: currentDebtType,
            person: m[1].trim(),
            amount: amt,
            amountUnknown: false,
            note: "",
            walletId: "",
          });
        }
      }
    }
  }

  return { debtUpdates, txEdits };
}

export function normalizeParsedTransfers(transfers, text, wallets = []) {
  const validWalletIds = new Set((wallets || []).map((w) => w.id));
  const explicitSourceIds = new Set(detectAllExplicitWalletIds(text, wallets, { role: "source" }));
  const explicitAllIds = new Set(detectAllExplicitWalletIds(text, wallets));
  const resolveId = (val) => {
    const s = String(val || "").trim();
    if (!s) return "";
    if (validWalletIds.has(s)) return s;
    return detectExplicitWalletId(s, wallets);
  };

  return (transfers || [])
    .filter((tr) => Math.round(Number(tr?.amount) || 0) > 0)
    .map((tr) => {
      const resolvedTo = resolveId(tr.toWalletId);
      const toWalletId = resolvedTo && explicitAllIds.has(resolvedTo) ? resolvedTo : "";
      const rawFrom = resolveId(tr.fromWalletId);
      const fromWalletId =
        rawFrom && rawFrom !== toWalletId && explicitSourceIds.has(rawFrom) ? rawFrom : "";
      return {
        fromWalletId,
        toWalletId,
        amount: Math.round(Number(tr.amount)),
        note: String(tr.note || "").trim().slice(0, 120),
      };
    })
    .filter((tr) => tr.fromWalletId || tr.toWalletId);
}

export function parseLocalTransfersAndRemaining(text, wallets = []) {
  const clauses = String(text || "")
    .split(/[\n,;]+|\b(?:terus|trs|lalu|kemudian)\b/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const transfers = [];
  const remainingClauses = [];
  let inTransferContext = false;
  let inheritedFromWalletId = "";

  for (const clause of clauses) {
    const explicitFromClause = clause.match(/\b(?:dari|dr)\s+(?:rekening\s+|dompet\s+|saldo\s+)?(.+?)(?=\s+\b(?:ke|buat|untuk)\b|$)/i);
    if (explicitFromClause) {
      const detectedFrom = detectExplicitWalletId(explicitFromClause[1], wallets);
      if (detectedFrom) inheritedFromWalletId = detectedFrom;
    }

    const destMatch = clause.match(/\b(?:masuk(?:\s+ke)?|ke)\s+(?:rekening\s+|dompet\s+|saldo\s+)?(.+?)(?=\s+\b(?:buat|untuk)\b|$)/i);
    const toWalletId = destMatch ? detectExplicitWalletId(destMatch[1], wallets) : "";

    const hasTransferVerb = /\b(?:ngirim|kirim|transfer|tf|pindah(?:in)?|top\s*up|topup|isi(?:\s+saldo)?|setor|tarik)\b/i.test(clause);
    const isTopupOrSetor = /\b(?:top\s*up|topup|isi(?:\s+saldo)?|setor)\b/i.test(clause);
    const isPaylaterPayoff = /\b(?:bayar|lunas(?:in)?|cicil)(?:\s+tagihan)?\s+(?:spaylater|shopee\s*paylater|shoppepay\s*later|paylater|spl|bnpl)\b/i.test(clause);
    const anyWalletInClause = detectExplicitWalletId(clause, wallets);

    const hasTransferIntent =
      (hasTransferVerb && Boolean(toWalletId || explicitFromClause || anyWalletInClause)) ||
      isPaylaterPayoff ||
      (inTransferContext && Boolean(toWalletId));

    const amount = hasTransferIntent ? parseAmount(clause) : 0;
    if (hasTransferIntent && amount > 0) {
      inTransferContext = true;
      const nonSourceTarget = detectExplicitWalletId(stripSourcePrepWalletMentions(clause, wallets), wallets);
      const toW =
        toWalletId ||
        (isPaylaterPayoff || isTopupOrSetor ? nonSourceTarget || anyWalletInClause : "");

      const sourceOnlyClause = stripDestinationWalletMentions(clause, wallets);
      const sourceCandidates = detectAllExplicitWalletIds(sourceOnlyClause, wallets);
      const fromW =
        sourceCandidates.find((id) => id !== toW) ||
        (inheritedFromWalletId && inheritedFromWalletId !== toW ? inheritedFromWalletId : "");

      const noteMatch = clause.match(/\b((?:buat|untuk)\s+[^,;]+)$/i);
      const note = noteMatch
        ? noteMatch[1]
            .replace(/\s+(?:rp\.?\s*)?\d+(?:[.,]\d+)?\s*(?:k|rb|ribu|jt|juta)?\s*$/i, "")
            .trim()
            .slice(0, 120)
        : "";

      if (fromW || toW) {
        transfers.push({ fromWalletId: fromW, toWalletId: toW, amount, note });
        continue;
      }
    }

    inTransferContext = false;
    remainingClauses.push(clause);
  }

  return { transfers, remainingText: remainingClauses.join(", ") };
}

function findMatchingListEntry(list = [], textLower = "", nameExtractor = (x) => x.name || "") {
  return (list || []).find((entry) => {
    const raw = String(nameExtractor(entry) || "").toLowerCase().trim();
    if (!raw) return false;
    if (textLower.includes(raw)) return true;
    const words = raw.split(/\s+/).filter((w) => w.length >= 3 && !["dana", "pos", "tabungan", "cicilan"].includes(w));
    return words.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(textLower));
  }) || null;
}

export function fallbackAnalyzeMessage(text, profile = {}, transactions = [], referenceDate = new Date()) {
  const rawText = String(text || "").trim();
  const lower = rawText.toLowerCase();
  const wallets = profile?.wallets || [];
  const openDebts = (profile?.debts || []).filter((d) => d.status !== "paid");
  const openInstallments = (profile?.installments || []).filter((it) => it.status !== "paid");
  const openWishlists = (profile?.wishlists || []).filter((w) => w.status !== "bought");
  const pots = profile?.savingsPots || [];

  // 0. Casual Undo / Web Link
  if (/^(?:tolong\s+)?(?:undo|batal(?:in|kan)?(?:\s+(?:transaksi|catatan|catetan)(?:\s+terakhir)?)?|gajadi|ga\s+jadi|hapus\s+(?:transaksi|catatan|catetan)?\s*terakhir)(?:\s+(?:dong|ya|aja|barusan))?$/i.test(lower)) {
    return { action: "UNDO" };
  }
  if (/\b(?:buka\s+web|buka\s+dashboard|link\s+(?:web|login|dashboard)|minta\s+link)\b/i.test(lower)) {
    return { action: "WEB_LINK" };
  }

  // 1. Cek list utang/piutang atau edit/split transaksi lokal
  const { debtUpdates, txEdits } = parseLocalDebtListAndEdits(rawText, transactions);
  if (debtUpdates.length > 0 || txEdits.length > 0) {
    return { action: "EXECUTE_OPS", debtUpdates, txEdits, transactions: [] };
  }

  // 1a. Casual Debt Settle / Partial Settle (dicek sebelum self-transfer agar "andani tf 50rb ke bni" tidak dianggap pindah dompet!)
  if (openDebts.length > 0 && /\b(?:bayar|lunas(?:in)?|tf|transfer|cicil|balikin|ganti|udah\s+bayar|baru\s+bayar)\b/i.test(lower)) {
    const matchedDebt = findMatchingListEntry(openDebts, lower, (d) => d.person);
    if (matchedDebt) {
      const amt = parseAmount(rawText);
      const isExplicitFull = /\b(?:lunas|lunasin|full|semua|beres|impas)\b/i.test(lower);
      const isPartial = amt > 0 && Number(matchedDebt.amount) > 0 && amt < Number(matchedDebt.amount) && !isExplicitFull;
      return {
        action: "EXECUTE_OPS",
        debtUpdates: [
          {
            op: isPartial ? "partial_settle" : "settle",
            type: matchedDebt.type,
            person: matchedDebt.person,
            amount: amt || matchedDebt.amount || 0,
            amountUnknown: false,
            note: "",
            walletId: detectExplicitWalletId(rawText, wallets),
          },
        ],
        transactions: [],
      };
    }
  }

  // 1b. Cek transfer / kirim / topup antar dompet sendiri
  const { transfers, remainingText } = parseLocalTransfersAndRemaining(rawText, wallets);
  if (transfers.length > 0) {
    const remTxs = remainingText && /\d/.test(remainingText)
      ? fallbackExpenseParser(remainingText, referenceDate, wallets)
      : [];
    return { action: "EXECUTE_OPS", transfers, transactions: remTxs, debtUpdates: [], txEdits: [] };
  }

  // 1c. Casual Wishlist (add / buy / query)
  if (/\bwishlist\b/i.test(lower)) {
    const isBuyWish = /\b(?:beli|checkout|udah\s+beli|dibeli)\b/i.test(lower) && openWishlists.length > 0;
    if (isBuyWish && !/\b(?:masukin|tambah|simpan|catat|catet|add)\b/i.test(lower)) {
      const matched = findMatchingListEntry(openWishlists, lower, (w) => w.name);
      if (matched) {
        return {
          action: "EXECUTE_OPS",
          wishlistUpdates: [
            {
              op: "buy",
              wishlistId: matched.id,
              name: matched.name,
              price: parseAmount(rawText) || matched.price || 0,
              walletId: detectExplicitWalletId(rawText, wallets, { role: "source" }),
              note: "",
            },
          ],
          transactions: [],
        };
      }
    }
    const isAddWish = /\b(?:masukin|masuk|tambah(?:in|kan)?|catat|catet|simpan|add|pengen\s+beli|mau\s+beli)\b/i.test(lower);
    if (isAddWish) {
      const urlMatch = rawText.match(/https?:\/\/[^\s)]+/i);
      const url = urlMatch ? urlMatch[0] : "";
      const withoutUrl = rawText.replace(/https?:\/\/[^\s)]+/gi, " ").trim();
      const price = parseAmount(withoutUrl);
      const name = cleanPunctuation(
        withoutUrl
          .replace(/(?:rp\.?\s*)?\d+(?:[.,]\d+)?\s*(?:jt|juta|rb|ribu|k)\b/gi, " ")
          .replace(/(?:rp\.?\s*)?\b\d{1,3}(?:[.,]\d{3})+\b/gi, " ")
          .replace(/(?:rp\.?\s*)?\b\d{4,12}\b/gi, " ")
          .replace(/\b(?:eh|oiya|tolong|dong|deh|ya|aku|gue|gw|mau|pengen|beli|masukin|masuk|tambah(?:in|kan)?|catat|catet|simpan|add|ke|di|wishlist(?:ku)?|harga(?:nya)?|seharga)\b/gi, " ")
      );
      if (name) {
        return {
          action: "EXECUTE_OPS",
          wishlistUpdates: [{ op: "add", wishlistId: "", name, price, saved: 0, url, priority: "", walletId: "", note: "" }],
          transactions: [],
        };
      }
    }
    if (!hasTimeHint(lower) && parseAmount(rawText) === 0) {
      return { action: "WISHLIST_QUERY" };
    }
  }

  // 1d. Casual Installment (Piutang Cicilan)
  if (/\b(?:cicilan|angsuran)\b/i.test(lower)) {
    const matchedInst = findMatchingListEntry(openInstallments, lower, (it) => `${it.person} ${it.label}`);
    if (/\b(?:cek|lihat|liat|list|daftar|sisa|berapa|tinggal)\b/i.test(lower) && parseAmount(rawText) === 0) {
      return { action: "INSTALLMENT_QUERY" };
    }
    if (matchedInst && /\b(?:bayar|udah|sudah|masuk|tf|transfer|terima|setor|lunas)\b/i.test(lower)) {
      return {
        action: "EXECUTE_OPS",
        installmentUpdates: [
          {
            op: "pay",
            installmentId: matchedInst.id,
            person: matchedInst.person,
            label: matchedInst.label,
            amount: parseAmount(rawText) || matchedInst.monthlyAmount || 0,
            walletId: detectExplicitWalletId(rawText, wallets),
            note: "",
          },
        ],
        transactions: [],
      };
    }
  }

  // 1e. Casual Savings Pot (Nabung)
  if (/\b(?:nabung|tabung|setor|sisih(?:in|kan)?)\b/i.test(lower) && pots.length > 0) {
    const amt = parseAmount(rawText);
    const matchedPot = findMatchingListEntry(pots, lower, (p) => p.name);
    if (matchedPot && amt > 0) {
      return {
        action: "EXECUTE_OPS",
        potUpdates: [
          {
            op: "add",
            potId: matchedPot.id,
            potName: matchedPot.name,
            amount: amt,
            fromWalletId: detectExplicitWalletId(rawText, wallets, { role: "source" }),
          },
        ],
        transactions: [],
      };
    }
  }

  // 2. Cek query reminder / tagihan / surplus
  if (/\b(?:reminder|pengingat|tagihan\s+bulan|tagihan\s+tetap|cek\s+tagihan|cek\s+surplus)\b/.test(lower) && !/\d/.test(lower)) {
    return { action: "BILL_QUERY" };
  }

  // 3. Cek bayar tagihan rutin yang cocok dengan fixedCosts
  if (/\b(?:bayar|lunas(?:in)?|dibayar)\b/.test(lower) && Array.isArray(profile?.fixedCosts)) {
    const matchedBill = profile.fixedCosts.find((fc) => {
      const key = String(fc.name || "").split("(")[0].trim().toLowerCase();
      return key.length >= 3 && lower.includes(key);
    });
    if (matchedBill) {
      return {
        action: "BILL_PAID",
        billPayment: {
          billName: matchedBill.name,
          amount: parseAmount(rawText) || matchedBill.amount,
          walletId: detectExplicitWalletId(rawText, wallets),
        },
      };
    }
  }

  // 4. Cek query utang/piutang
  if (/\b(?:utang|hutang|piutang)\b/.test(lower) && (/\b(?:cek|daftar|list|siapa|apa\s+aja|berapa|lihat|liat)\b/.test(lower) || lower.includes("?"))) {
    return { action: "DEBT_QUERY" };
  }

  // 5. Cek query saldo / history dompet
  const explicitW = detectExplicitWalletId(rawText, wallets);
  if (explicitW && /\b(?:riwayat|history|histori|mutasi|transaksi|keluar(?:an)?|pengeluaran|pemasukan|saldo|sisa)\b/.test(lower) && !/\d/.test(lower)) {
    return {
      action: "WALLET_QUERY",
      walletQuery: {
        walletId: explicitW,
        wantHistory: /\b(?:riwayat|history|histori|mutasi|transaksi|keluar(?:an)?|pengeluaran|pemasukan)\b/.test(lower),
      },
    };
  }

  // 6. Cek pertanyaan / saran
  if (
    lower.includes("?") ||
    /\b(?:aman\s+ga|oke\s+ga|boleh\s+beli|boros|gimana|layak|mending|saran|rekomendasi|kenapa|apakah|bisa\s+ga)\b/.test(lower)
  ) {
    return { action: "ADVISOR" };
  }

  const items = fallbackExpenseParser(rawText, referenceDate, wallets);
  if (items.length > 0) {
    return { action: "LOG_TRANSACTIONS", transactions: items };
  }
  return { action: "ADVISOR" };
}

/**
 * SMART MULTI-OP NLU ENGINE:
 * Melihat dompet, utang/piutang, cicilan, tagihan, wishlist, tabungan, checklist gajian, 15 transaksi terakhir & riwayat chat terakhir!
 */
export async function analyzeUserMessage(text, profile = {}, transactions = [], referenceDate = new Date()) {
  const ai = getGeminiClient();
  const wallets = Array.isArray(profile?.wallets) ? profile.wallets : [];
  const openDebts = (profile?.debts || []).filter((d) => d.status !== "paid");
  const openInstallments = (profile?.installments || []).filter((it) => it.status !== "paid");
  const openWishlists = (profile?.wishlists || []).filter((w) => w.status !== "bought");
  const savingsPots = Array.isArray(profile?.savingsPots) ? profile.savingsPots : [];
  const paydayPlan = Array.isArray(profile?.paydayPlan) ? profile.paydayPlan : [];
  const paydayDoneSet = new Set(profile?.paydayChecklist?.doneIds || []);
  const recentTxs = Array.isArray(transactions) ? transactions.slice(0, 15) : [];
  const recentChat = Array.isArray(profile?.recentChat) ? profile.recentChat.slice(-6) : [];
  const { date: targetDate, timeKnown: baseTimeKnown } = parseNaturalDate(text, referenceDate);

  if (!ai && !aiGenerateOverride) {
    return fallbackAnalyzeMessage(text, profile, recentTxs, referenceDate);
  }

  const agent = normalizeAgent(profile?.agent);
  const call = resolveUserCall(agent, profile?.ownerName);

  const walletListStr = wallets.length
    ? wallets.map((w) => `- id="${w.id}" | nama="${w.name}" | saldo=Rp${w.balance} | role=${w.role}${w.locked ? " | LOCKED" : ""}`).join("\n")
    : "(kosong)";

  const debtsListStr = openDebts.length
    ? openDebts.map((d) => `- id="${d.id}" | ${d.type} | orang="${d.person}" | Rp${d.amount ?? "?"} | note="${d.note || ""}"`).join("\n")
    : "(kosong)";

  const instListStr = openInstallments.length
    ? openInstallments
        .map((it) => {
          const rem = Math.max(0, (Number(it.totalAmount) || 0) - (Number(it.paidAmount) || 0));
          return `- id="${it.id}" | orang="${it.person}" | label="${it.label}" | bulanan=Rp${it.monthlyAmount} | progress=${it.paidCount}/${it.totalMonths} | sisa=Rp${rem} | tgl=${it.dueDay} | dompet=${it.targetWalletId || "-"}`;
        })
        .join("\n")
    : "(kosong)";

  const fixedBillsStr = (profile?.fixedCosts || []).length
    ? profile.fixedCosts.map((f) => `- id="${f.id}" | "${f.name}" Rp${f.amount} (next=${f.nextDueDate || "-"})`).join("\n")
    : "(kosong)";

  const wishListStr = openWishlists.length
    ? openWishlists.map((w) => `- id="${w.id}" | "${w.name}" | harga=Rp${w.price} | terkumpul=Rp${w.saved} | prio=${w.priority}`).join("\n")
    : "(kosong)";

  const potsStr = savingsPots.length
    ? savingsPots.map((p) => `- id="${p.id}" | nama="${p.name}" | terkumpul=Rp${p.saved} | target=Rp${p.target} | dompet=${p.walletId || "-"}`).join("\n")
    : "(kosong)";

  const paydayStr = paydayPlan.length
    ? paydayPlan.map((p) => `- id="${p.id}" | "${p.label}" Rp${p.amount} | status=${paydayDoneSet.has(p.id) ? "DONE" : "TODO"}`).join("\n")
    : "(kosong)";

  const recentTxStr = recentTxs.length
    ? recentTxs
        .map((t) => {
          const p = toWibParts(t.createdAt);
          return `- id="${t.id}" | ${p.date}/${p.month + 1} | ${t.type === "income" ? "+" : "-"}Rp${t.amount} | "${t.item}" | ${t.category || "-"} | ${t.intent || "-"} | dompet=${t.walletId || "-"}`;
        })
        .join("\n")
    : "(kosong)";

  const recentChatStr = recentChat.length
    ? recentChat.map((m) => `- ${m.role === "assistant" ? agent.name : call}: ${m.text}`).join("\n")
    : "(belum ada)";

  const recentContextText = recentChat.map((m) => m.text).join(" ");

  const systemInstruction = `Kamu adalah ${agent.name} NLU, asisten finansial pribadi ${call} yang SANGAT cerdas memahami bahasa chat Indonesia santai, typo, singkatan, bahasa gaul, dan instruksi campur-aduk.
Tugasmu membaca pesan user bersama konteks lengkap pundi-pundi & riwayat chat terakhir, lalu mengembalikan 1 JSON valid (TANPA markdown fence).

FORMAT JSON OUTPUT:
{
  "action": "EXECUTE_OPS" | "AUDIT_BALANCE" | "BILL_PAID" | "BILL_QUERY" | "DEBT_QUERY" | "WALLET_QUERY" | "WISHLIST_QUERY" | "INSTALLMENT_QUERY" | "REKAP_QUERY" | "ANALISIS_QUERY" | "LAPORAN_QUERY" | "GAJIAN_QUERY" | "WEB_LINK" | "UNDO" | "CLARIFY" | "ADVISOR",
  "transactions": [ { "type": "expense"|"income", "amount": 50000, "item": "kopi", "category": "Makan Pokok"|"Jajan & Kopi"|"Transport"|"Belanja & Barang"|"Hiburan & Game"|"Tagihan"|"Investasi"|"Pemasukan"|"Lainnya", "intent": "NEED"|"WANT"|"GIFT"|"ASSET"|"INCOME", "walletId": "", "timeHint": "", "notes": "" } ],
  "transfers": [ { "fromWalletId": "", "toWalletId": "shopeepay", "amount": 21500, "note": "buat makan siang" } ],
  "debtUpdates": [ { "op": "add"|"set"|"settle"|"partial_settle"|"adjust"|"simplify"|"delete", "type": "utang"|"piutang", "person": "Andani", "amount": 100000, "delta": 0, "amountUnknown": false, "note": "", "walletId": "" } ],
  "txEdits": [ { "op": "edit"|"split"|"delete"|"change_wallet"|"update_meta", "txId": "ID_TRANSAKSI", "itemQuery": "ikan bakar", "newAmount": 68500, "newWalletId": "", "newItem": "", "newIntent": "", "newCategory": "", "newDateHint": "", "note": "" } ],
  "wishlistUpdates": [ { "op": "add"|"buy"|"update"|"delete", "wishlistId": "", "name": "", "price": 0, "saved": 0, "url": "", "priority": "", "walletId": "", "note": "" } ],
  "installmentUpdates": [ { "op": "pay"|"add"|"update"|"delete", "installmentId": "", "person": "", "label": "", "amount": 0, "totalAmount": 0, "monthlyAmount": 0, "totalMonths": 0, "dueDay": 27, "walletId": "", "note": "" } ],
  "potUpdates": [ { "op": "add", "potId": "", "potName": "", "amount": 0, "fromWalletId": "" } ],
  "paydayUpdates": [ { "op": "done", "stepId": "", "stepQuery": "" } ],
  "profileUpdates": { "monthlyIncome": 0, "paydayDate": 0 },
  "auditBalances": [ { "walletId": "bni", "actualBalance": 35000 } ],
  "billPayment": { "billName": "", "amount": 0, "walletId": "" },
  "walletQuery": { "walletId": "", "wantHistory": false },
  "reportPeriod": "current" | "previous",
  "clarifyQuestion": "",
  "assistantNote": ""
}

ATURAN WAJIB:
1. EXECUTE_OPS dipakai untuk SEMUA aksi mencatat/mengubah data (boleh gabung beberapa op dalam 1 pesan!):
   - "transactions": pengeluaran/pemasukan baru.
   - "transfers": kirim/transfer/topup/pindah/setor/tarik antar dompet sendiri atau bayar tagihan SPayLater (fromWalletId -> toWalletId). Tujuan pemakaian seperti "buat makan siang" atau "buat nabung jam" taruh di "note", JANGAN buat expense!
   - "wishlistUpdates": jika user mau masukin/simpan/catat barang ke wishlist ("masukin keyboard 650rb ke wishlist", "pengen beli jam catet wishlist") -> op="add", JANGAN dicatat ke transactions! Jika user beli wishlist -> op="buy" (isi walletId hanya jika disebut). Jika ubah harga/prio -> op="update". Jika hapus -> op="delete".
   - "potUpdates": jika user nabung/setor ke Pos Tabungan ("aku mau nabung 300rb buat liburan", "setor 200rb ke pos liburan") -> op="add" + potId/potName yang cocok dari daftar Pos Tabungan, JANGAN dicatat sebagai expense! Isi fromWalletId hanya jika dompet sumber disebut.
   - "installmentUpdates": jika user menyebut pembayaran/update/tambah Piutang Cicilan Berjangka ("budi udah bayar cicilan hp bulan ini masuk saqu utama", "terima cicilan budi") -> op="pay" dengan installmentId yang cocok!
   - "debtUpdates":
     * op="add": pinjaman baru/tambahan ("minjemin andani 100k", "talangin ganis 20k") -> otomatis menjumlahkan jika nama+tipe sudah ada.
     * op="set": ralat total atau rekap daftar ("daftar piutang:\n1. andani 86k").
     * op="partial_settle": bayar/cicil SEBAGIAN utang/piutang harian ("andani tf 50rb dulu buat cicil utang 86k", "baru bayar setengah").
     * op="settle": lunas penuh ("andani udah lunasin utangnya").
     * op="adjust": potong/tambah saldo utang tanpa transfer uang ("kurangin utang fahri 20k soalnya kubeliin kopi" -> delta=-20000).
     * op="simplify": impas/netting utang vs piutang ("impasin utang piutang").
     * op="delete": hapus catatan utang.
   - "txEdits": edit transaksi dari 15 Transaksi Terakhir!
     * op="edit": revisi nominal/nama ("kopi kenangan harusnya 22k").
     * op="split": patungan/bagi dua ("ikan bakar bagi dua jadi 68.5k").
     * op="change_wallet": pindah dompet transaksi ("pindahin ikan bakar ke cash").
     * op="update_meta": ubah intent/kategori/catatan/tanggal transaksi tanpa ubah nominal ("yg ikan bakar kemaren buat traktir ultah pacar" -> newIntent="GIFT", note="traktir ultah pacar"; "ubah kopi jadi NEED").
     * op="delete": hapus transaksi.
   - "paydayUpdates": centang step checklist gajian ("udah transfer pos kos di checklist gajian").
   - "profileUpdates": ubah gaji/tanggal gajian ("gajiku naik jadi 9jt tgl 1").
2. WALLET & CONTEXT ANTI-HALUSINASI:
   - Untuk walletId di transactions/wishlistUpdates/installmentUpdates/debtUpdates/potUpdates dan fromWalletId/toWalletId di transfers serta billPayment.walletId: isi HANYA jika disebut eksplisit di pesan user (pakai ID dompet persis seperti "bni", "cash", "shopeepay", "spaylater", "saqu_utama", "saqu_wishlist", "saqu_booster", "saqu", "gotrade"). Jika tidak disebut, WAJIB isi ""!
   - Gunakan Riwayat Chat Terakhir + 15 Transaksi Terakhir untuk memahami kata tunjuk ("tadi", "itu", "dia", "nya", "yang kemaren").
   - Jika user hanya melengkapi nominal/dompet dari pesan sebelumnya di Riwayat Chat Terakhir (mis. user tadi menyebut "tadi siang makan ayam geprek" lalu ditanya nominal, lalu user jawab "18rb pake cash"), WAJIB pertahankan NAMA ITEM SPESIFIK dari riwayat chat (mis. "ayam geprek"), JANGAN disederhanakan jadi "makan siang"!
3. QUERY & TAGIHAN ACTIONS:
   - BILL_PAID: Jika user membayar tagihan yang cocok dengan daftar Tagihan Tetap (mis. "udah bayar spotify bulan ini pake bni", "lunasin wifi"), WAJIB pilih action="BILL_PAID", isi billPayment={billName persis nama di Tagihan Tetap, amount, walletId jika disebut}, dan KOSONGKAN transactions ([]).
   - AUDIT_BALANCE ("saldo bni skrg tinggal 400k, cash 220k"), BILL_QUERY, DEBT_QUERY, WALLET_QUERY, WISHLIST_QUERY ("cek wishlist"), INSTALLMENT_QUERY ("cicilan budi sisa brp"), REKAP_QUERY, ANALISIS_QUERY, LAPORAN_QUERY (reportPeriod="previous" jika minta bulan lalu), GAJIAN_QUERY, WEB_LINK ("minta link web"), UNDO ("batalin yg barusan").
   - ADVISOR: pertanyaan konsultasi/saran/evaluasi ("minggu ini paling boros apa ya?", "beli jam 1.7jt aman ga?").
4. CLARIFY (WAJIB untuk input tanpa kata kerja/konteks!):
   - Jika pesan terlalu pendek atau tidak ada kata kerja sehingga maksud aksinya ambigu (mis. cuma "50k bni" tanpa keterangan barang/tujuan, ATAU hanya "<nama orang> <nominal>" seperti "andani 50k" tanpa kejelasan apakah meminjamkan lagi vs menerima bayaran/cicilan utang), JANGAN menebak execute ops! WAJIB set action="CLARIFY" dan tulis 1 pertanyaan singkat yang sopan di "clarifyQuestion" sesuai gaya bicara ${agent.name} memanggil ${call}.
5. "assistantNote": untuk EXECUTE_OPS, boleh isi 1 kalimat komentar singkat ramah sesuai persona ${agent.name} (${agent.style}) memanggil ${call} (kosongkan jika tidak perlu).
Angka: k/rb=x1000, jt=x1000000, goceng=5000, ceban=10000, noban=20000, gocap=50000, setengah juta=500000, sejuta=1000000. Nomor list ("1.", "2.") BUKAN uang!`;

  const prompt =
    `Persona: ${agent.name} (panggil user "${call}", gaya ${agent.style}${agent.customPrompt ? `, rule="${agent.customPrompt}"` : ""})\n\n` +
    `Dompet:\n${walletListStr}\n\n` +
    `Utang/Piutang Terbuka:\n${debtsListStr}\n\n` +
    `Piutang Cicilan Berjangka:\n${instListStr}\n\n` +
    `Tagihan Tetap:\n${fixedBillsStr}\n\n` +
    `Wishlist Aktif:\n${wishListStr}\n\n` +
    `Pos Tabungan:\n${potsStr}\n\n` +
    `Checklist Bagi Gaji:\n${paydayStr}\n\n` +
    `15 Transaksi Terakhir:\n${recentTxStr}\n\n` +
    `Riwayat Chat Terakhir:\n${recentChatStr}\n\n` +
    `${buildSkillsPrompt(text)}\n\n` +
    `Pesan User:\n"""\n${text}\n"""`;

  for (const model of getSmartModels()) {
    if (isModelCoolingDown(model)) continue;
    try {
      const response = await generateWithModel(
        ai,
        model,
        prompt,
        {
          systemInstruction,
          responseMimeType: "application/json",
          maxOutputTokens: 2000,
          temperature: 0.1,
        },
        9000
      );

      const parsed = extractJsonObject(response.text);
      if (!parsed || !parsed.action) continue;

      if (parsed.action === "TRANSFER" && parsed.transfer?.amount > 0) {
        parsed.transfers = [parsed.transfer];
        parsed.action = "EXECUTE_OPS";
      }

      if (Array.isArray(parsed.transfers) && parsed.transfers.length > 0) {
        parsed.transfers = normalizeParsedTransfers(parsed.transfers, text, wallets);
      } else {
        parsed.transfers = [];
      }

      if (Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
        parsed.transactions = normalizeParsedTransactions(
          parsed.transactions,
          text,
          targetDate,
          baseTimeKnown,
          wallets,
          referenceDate
        );
      } else {
        parsed.transactions = [];
      }

      if (Array.isArray(parsed.debtUpdates) && parsed.debtUpdates.length > 0) {
        const hasIncrementalDebtCue =
          /\b(?:minjemin|pinjemin|pinjamin|minjamin|talangin|nalangin|nambah|tambah(?:in)?|utang\s+lagi|pinjem\s+lagi)\b/i.test(text);
        const isListOrCorrection =
          /\b(?:total(?:nya)?|harusnya|seharusnya|revisi|ralat|koreksi|daftar\s+(?:utang|piutang))\b/i.test(text) ||
          /^\s*(?:daftar\s+)?(?:utang|hutang|piutang)\s*:?\s*$/im.test(text);
        const VALID_DEBT_OPS = new Set(["add", "set", "upsert", "settle", "partial_settle", "adjust", "simplify", "delete"]);
        parsed.debtUpdates = parsed.debtUpdates
          .filter((d) => d && VALID_DEBT_OPS.has(String(d.op || "upsert").toLowerCase()))
          .map((d) => {
            let op = String(d.op || "upsert").toLowerCase();
            if ((op === "upsert" || op === "set") && hasIncrementalDebtCue && !isListOrCorrection) {
              op = "add";
            }
            const verifiedW = d.walletId ? verifyAiWalletId(d.walletId, text, wallets) : "";
            return {
              ...d,
              op,
              amount: d.amount === null || d.amount === undefined ? d.amount : Math.max(0, Math.round(Number(d.amount) || 0)),
              delta: d.delta !== undefined ? Math.round(Number(d.delta) || 0) : 0,
              walletId: verifiedW,
            };
          })
          .filter((d) => d.op === "simplify" || Boolean(String(d.person || "").trim()));
      } else {
        parsed.debtUpdates = [];
      }

      if (parsed.debt && parsed.debtUpdates.length === 0) {
        const op = parsed.action === "DEBT_SETTLE" ? "settle" : "upsert";
        parsed.debtUpdates = [{ op, ...parsed.debt }];
        parsed.action = "EXECUTE_OPS";
      }

      const VALID_EDIT_OPS = new Set(["edit", "split", "delete", "change_wallet", "update_meta"]);
      const VALID_INTENTS = new Set(["NEED", "WANT", "GIFT", "ASSET"]);
      if (Array.isArray(parsed.txEdits) && parsed.txEdits.length > 0) {
        parsed.txEdits = parsed.txEdits
          .filter((e) => e && VALID_EDIT_OPS.has(String(e.op || "edit").toLowerCase()))
          .map((e) => {
            const newWalletId = e.newWalletId
              ? verifyAiWalletId(e.newWalletId, text, wallets, "any", recentContextText)
              : "";
            const intentUp = String(e.newIntent || "").toUpperCase().trim();
            return {
              op: String(e.op || "edit").toLowerCase(),
              txId: String(e.txId || "").trim(),
              itemQuery: String(e.itemQuery || "").trim(),
              newAmount: Math.max(0, Math.round(Number(e.newAmount) || 0)),
              newWalletId,
              newItem: cleanPunctuation(e.newItem || ""),
              newIntent: VALID_INTENTS.has(intentUp) ? intentUp : "",
              newCategory: String(e.newCategory || "").trim().slice(0, 40),
              newDateHint: String(e.newDateHint || "").trim().slice(0, 80),
              note: String(e.note || "").trim().slice(0, 200),
            };
          })
          .filter((e) => e.txId || e.itemQuery);
      } else {
        parsed.txEdits = [];
      }

      const VALID_WISH_OPS = new Set(["add", "buy", "update", "delete"]);
      const VALID_PRIOS = new Set(["high", "medium", "low"]);
      if (Array.isArray(parsed.wishlistUpdates) && parsed.wishlistUpdates.length > 0) {
        parsed.wishlistUpdates = parsed.wishlistUpdates
          .filter((w) => w && VALID_WISH_OPS.has(String(w.op || "add").toLowerCase()))
          .map((w) => ({
            op: String(w.op || "add").toLowerCase(),
            wishlistId: String(w.wishlistId || "").trim(),
            name: cleanPunctuation(w.name || ""),
            price: Math.max(0, Math.round(Number(w.price) || 0)),
            saved: Math.max(0, Math.round(Number(w.saved) || 0)),
            url: String(w.url || "").trim().slice(0, 300),
            priority: VALID_PRIOS.has(String(w.priority || "").toLowerCase()) ? String(w.priority).toLowerCase() : "",
            walletId: w.walletId ? verifyAiWalletId(w.walletId, text, wallets, "source") : "",
            note: String(w.note || "").trim().slice(0, 200),
          }))
          .filter((w) => w.wishlistId || w.name);
      } else {
        parsed.wishlistUpdates = [];
      }

      const VALID_INST_OPS = new Set(["pay", "add", "update", "delete"]);
      if (Array.isArray(parsed.installmentUpdates) && parsed.installmentUpdates.length > 0) {
        parsed.installmentUpdates = parsed.installmentUpdates
          .filter((it) => it && VALID_INST_OPS.has(String(it.op || "pay").toLowerCase()))
          .map((it) => ({
            op: String(it.op || "pay").toLowerCase(),
            installmentId: String(it.installmentId || "").trim(),
            person: cleanPunctuation(it.person || ""),
            label: cleanPunctuation(it.label || ""),
            amount: Math.max(0, Math.round(Number(it.amount) || 0)),
            totalAmount: Math.max(0, Math.round(Number(it.totalAmount) || 0)),
            monthlyAmount: Math.max(0, Math.round(Number(it.monthlyAmount) || 0)),
            totalMonths: Math.max(0, Math.round(Number(it.totalMonths) || 0)),
            dueDay: Math.max(0, Math.min(28, Math.round(Number(it.dueDay) || 0))),
            walletId: it.walletId ? verifyAiWalletId(it.walletId, text, wallets) : "",
            note: String(it.note || "").trim().slice(0, 200),
          }))
          .filter((it) => it.installmentId || it.person || it.label);
      } else {
        parsed.installmentUpdates = [];
      }

      if (Array.isArray(parsed.potUpdates) && parsed.potUpdates.length > 0) {
        parsed.potUpdates = parsed.potUpdates
          .filter((p) => p && Math.round(Number(p.amount) || 0) > 0 && (p.potId || p.potName))
          .map((p) => ({
            op: "add",
            potId: String(p.potId || "").trim(),
            potName: cleanPunctuation(p.potName || ""),
            amount: Math.round(Number(p.amount)),
            fromWalletId: p.fromWalletId ? verifyAiWalletId(p.fromWalletId, text, wallets, "source") : "",
          }));
      } else {
        parsed.potUpdates = [];
      }

      if (Array.isArray(parsed.paydayUpdates) && parsed.paydayUpdates.length > 0) {
        parsed.paydayUpdates = parsed.paydayUpdates
          .filter((p) => p && (p.stepId || p.stepQuery))
          .map((p) => ({
            op: "done",
            stepId: String(p.stepId || "").trim(),
            stepQuery: cleanPunctuation(p.stepQuery || ""),
          }));
      } else {
        parsed.paydayUpdates = [];
      }

      const pu = parsed.profileUpdates && typeof parsed.profileUpdates === "object" ? parsed.profileUpdates : null;
      const cleanIncome = Math.max(0, Math.round(Number(pu?.monthlyIncome) || 0));
      const cleanPayday = Math.round(Number(pu?.paydayDate) || 0);
      parsed.profileUpdates =
        cleanIncome > 0 || (cleanPayday >= 1 && cleanPayday <= 28)
          ? {
              ...(cleanIncome > 0 ? { monthlyIncome: cleanIncome } : {}),
              ...(cleanPayday >= 1 && cleanPayday <= 28 ? { paydayDate: cleanPayday } : {}),
            }
          : null;

      if (parsed.action === "BILL_PAID" && parsed.billPayment) {
        parsed.billPayment = {
          billName: String(parsed.billPayment.billName || "").trim(),
          amount: Math.max(0, Math.round(Number(parsed.billPayment.amount) || 0)),
          walletId: parsed.billPayment.walletId
            ? verifyAiWalletId(parsed.billPayment.walletId, text, wallets, "source")
            : "",
        };
        parsed.transactions = [];
      }

      if (parsed.action === "LOG_TRANSACTIONS" && parsed.transactions.length > 0) {
        parsed.action = "EXECUTE_OPS";
      }

      const hasAnyExecuteOp = Boolean(
        parsed.transactions.length ||
          parsed.transfers.length ||
          parsed.debtUpdates.length ||
          parsed.txEdits.length ||
          parsed.wishlistUpdates.length ||
          parsed.installmentUpdates.length ||
          parsed.potUpdates.length ||
          parsed.paydayUpdates.length ||
          parsed.profileUpdates
      );

      if (parsed.action === "EXECUTE_OPS" && !hasAnyExecuteOp) {
        return fallbackAnalyzeMessage(text, profile, recentTxs, referenceDate);
      }

      parsed.reportPeriod = parsed.reportPeriod === "previous" ? "previous" : "current";
      parsed.clarifyQuestion = String(parsed.clarifyQuestion || "").trim().slice(0, 280);
      parsed.assistantNote = String(parsed.assistantNote || "").trim().slice(0, 160);
      parsed._model = model;
      return parsed;
    } catch (err) {
      markModelCooldown(model, err);
      console.warn(`[Diablo AI] Unified analyzer ${model} gagal (${err.message})`);
    }
  }

  return fallbackAnalyzeMessage(text, profile, recentTxs, referenceDate);
}

const PARSER_SYSTEM_PROMPT =
  "Kamu adalah Diablo Transaction Parser. Ekstrak seluruh pengeluaran, pemasukan, atau transfer antar kantong (seperti 'Transfer ke Saku Booster' / 'Tabungmatik') ke JSON. k/rb = ribuan, jt = jutaan. " +
  "Jika transfer internal antar rekening sendiri (misal 'Transfer ke Saku Booster' / 'Tabungmatik'): type='transfer', walletId='saqu', toWalletId='saqu_booster'. " +
  "Jika pemasukan: type='income', category='Pemasukan', intent='INCOME'. " +
  "Jika pengeluaran: type='expense', intent=NEED/WANT/GIFT/ASSET.";

export async function parseExpenseMessage(text, referenceDate = new Date(), wallets = []) {
  const { date: targetDate, timeKnown: baseTimeKnown } = parseNaturalDate(text, referenceDate);
  const ai = getGeminiClient();
  if (!ai && !aiGenerateOverride) return fallbackExpenseParser(text, referenceDate, wallets);

  const contents =
    `${buildSkillsPrompt(text)}\n\nEkstrak seluruh item pengeluaran atau pemasukan dari pesan berikut menjadi array JSON:\n"""\n${text}\n"""`;

  for (const model of getSmartModels()) {
    if (isModelCoolingDown(model)) continue;
    try {
      const response = await generateWithModel(
        ai,
        model,
        contents,
        {
          systemInstruction: PARSER_SYSTEM_PROMPT,
          responseMimeType: "application/json",
          responseSchema: EXPENSE_SCHEMA,
          maxOutputTokens: 1500,
          temperature: 0.1,
        },
        8000
      );

      const parsed = JSON.parse(response.text.trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      return normalizeParsedTransactions(items, text, targetDate, baseTimeKnown, wallets, referenceDate);
    } catch (err) {
      markModelCooldown(model, err);
      console.warn(`[Diablo AI] Parser ${model} gagal (${err.message})`);
    }
  }
  return fallbackExpenseParser(text, referenceDate, wallets);
}

/**
 * Multimodal Vision: Ekstrak Foto Struk / Bukti Transfer / Screenshot Mutasi Bank Saqu / QRIS
 * Pintar membedakan "Transfer ke Saku Booster" / Tabungmatik sebagai transfer internal (bukan pengeluaran!).
 */
export async function parseReceiptImage(base64Data, mimeType = "image/jpeg", caption = "", wallets = []) {
  const ai = getGeminiClient();
  const { date: targetDate, timeKnown } = parseNaturalDate(caption || "");
  const isGift = hasGiftContext(caption || "");
  const explicitWallet = detectExplicitWalletId(caption || "", wallets);

  if (!ai && !aiGenerateOverride) {
    if (caption) return fallbackExpenseParser(caption, new Date(), wallets);
    throw new Error("GEMINI_API_KEY wajib diisi untuk membaca foto struk/QRIS.");
  }

  const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");
  for (const model of getSmartModels()) {
    if (isModelCoolingDown(model)) continue;
    try {
      const response = await generateWithModel(
        ai,
        model,
        [
          { inlineData: { data: cleanBase64, mimeType } },
          {
            text:
              `${buildSkillsPrompt(caption || "")}\nBaca gambar struk/bukti QRIS/mutasi bank ini. ${caption ? `Catatan Tuan: "${caption}".` : ""} ` +
              `Ekstrak item transaksi ke array JSON. PENTING: jika ada mutasi 'Transfer ke Saku Booster' atau 'Tabungmatik' di Bank Saqu, set type='transfer', walletId='saqu', toWalletId='saqu_booster' agar tidak salah dihitung sebagai pengeluaran!`,
          },
        ],
        {
          systemInstruction: PARSER_SYSTEM_PROMPT,
          responseMimeType: "application/json",
          responseSchema: EXPENSE_SCHEMA,
          maxOutputTokens: 1500,
          temperature: 0.1,
        },
        10000
      );

      const parsed = JSON.parse(response.text.trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      return items.map((it) => {
        const rawType = String(it.type || "expense").toLowerCase();
        const item = cleanItemName(it.item) || (rawType === "income" ? "Pemasukan" : "Pengeluaran");
        const isBoosterTransfer =
          rawType === "transfer" || /\b(?:saku\s*booster|saqu\s*booster|tabungmatik)\b/i.test(`${it.item || ""} ${it.notes || ""}`);

        if (isBoosterTransfer) {
          return {
            type: "transfer",
            amount: Math.round(Number(it.amount) || 0),
            item,
            fromWalletId: it.walletId || explicitWallet || "saqu",
            toWalletId: it.toWalletId || "saqu_booster",
            createdAt: targetDate.toISOString(),
            timeKnown,
          };
        }

        const txType = rawType === "income" ? "income" : "expense";
        const known = classifyExpense(item, { isGift });
        const giftFallback = !known.matched && isGift && it.intent === "WANT";
        const walletObj = wallets.find((w) => w.id === explicitWallet);
        return {
          ...it,
          type: txType,
          item,
          category: txType === "income" ? "Pemasukan" : (known.matched ? known.category : giftFallback ? "Belanja & Barang" : it.category),
          intent: txType === "income" ? "INCOME" : (known.matched ? known.intent : giftFallback ? "GIFT" : it.intent),
          walletId: explicitWallet,
          walletName: walletObj?.name || "",
          createdAt: targetDate.toISOString(),
          timeKnown,
        };
      });
    } catch (err) {
      markModelCooldown(model, err);
      console.warn(`[Diablo Receipt] Model ${model} gagal (${err.message})`);
    }
  }
  if (caption) return fallbackExpenseParser(caption, new Date(), wallets);
  throw new Error("Gagal membaca struk saat ini, silakan ketik manual nominalnya Tuan.");
}

/**
 * Chat #2: Diablo Financial Advisor (Sopan, Cerdas, Kontekstual — tidak pernah bilang "Setelah beli Rp 1"!)
 */
export async function askFinancialAdvisor(question, profile, analytics, recentTransactions = []) {
  const ai = getGeminiClient();
  const candidateModels = getSmartModels();

  const isPurchaseQuestion = /\b(?:beli|harga|aman\s+ga|boleh\s+beli|oke\s+ga|worth|mending|cukup\s+ga|checkout|wishlist|wise)\b/i.test(question);
  let extractedPrice = isPurchaseQuestion ? parseAmount(question) : 0;

  const openWishlists = (profile?.wishlists || []).filter((w) => w.status !== "bought");
  if (extractedPrice < 1000 && openWishlists.length > 0) {
    const qLow = String(question || "").toLowerCase();
    const matchedWish = openWishlists.find((w) => {
      const wLow = String(w.name || "").toLowerCase();
      if (wLow && qLow.includes(wLow)) return true;
      const words = wLow.split(/\s+/).filter((x) => x.length >= 3);
      return words.some((wd) => qLow.includes(wd));
    });
    if (matchedWish && Number(matchedWish.price) >= 1000) {
      extractedPrice = Number(matchedWish.price);
    }
  }

  const remaining = analytics?.budget?.remainingBudget ?? 0;
  const days = Math.max(1, analytics?.cycle?.daysRemaining ?? 1);
  const currentDaily = analytics?.budget?.safeDailySpend ?? 0;
  const todaySpent = analytics?.budget?.todaySpent ?? 0;
  const todayRemaining = analytics?.budget?.todayRemaining ?? 0;
  const newDaily = Math.max(0, Math.round((remaining - extractedPrice) / days));

  const topCats = (analytics?.categories || []).slice(0, 3).map((c) => `${c.category}: Rp ${(c.spent || 0).toLocaleString("id-ID")} (${c.percent || 0}%)`);
  const agent = normalizeAgent(profile?.agent);
  const call = resolveUserCall(agent, profile?.ownerName);

  const buildSmartFallback = () => {
    if (extractedPrice >= 1000) {
      if (extractedPrice > remaining) {
        return {
          verdict: "BAHAYA",
          itemPrice: extractedPrice,
          impactOnDailySpend: newDaily,
          reply: `Tidak aman dari dana harian ${call}. Harga Rp ${extractedPrice.toLocaleString("id-ID")} melebihi sisa dana harian Rp ${remaining.toLocaleString("id-ID")}.`,
        };
      }
      return {
        verdict: extractedPrice > remaining * 0.35 || newDaily < 35000 ? "WASPADA" : "AMAN",
        itemPrice: extractedPrice,
        impactOnDailySpend: newDaily,
        reply: `Aman ${call}. Setelah Rp ${extractedPrice.toLocaleString("id-ID")}, jatah harian ${call} tersisa Rp ${newDaily.toLocaleString("id-ID")}/hari (${days} hari ke gajian).`,
      };
    }
    return {
      verdict: analytics?.status === "BAHAYA" ? "BAHAYA" : analytics?.status === "HATI_HATI" ? "WASPADA" : "AMAN",
      itemPrice: 0,
      impactOnDailySpend: currentDaily,
      reply: `Siap ${call}. Sisa dana harian bersih Rp ${remaining.toLocaleString("id-ID")} (jatah Rp ${currentDaily.toLocaleString("id-ID")}/hari, ${days} hari ke gajian). Jika ingin mengubah catatan transaksi atau utang/piutang, sebutkan saja ya ${call}.`,
    };
  };

  if (!ai && !aiGenerateOverride) return buildSmartFallback();

  const walletsInfo = (profile?.wallets || []).map(
    (w) => `${w.name}: Rp ${(w.balance || 0).toLocaleString("id-ID")} (${w.locked ? "Dana Darurat/Terkunci" : w.role})`
  );
  const openDebts = (profile?.debts || [])
    .filter((d) => d.status !== "paid")
    .map((d) => `${d.type.toUpperCase()} ${d.person}: ${d.amount === null ? "nominal belum jelas" : `Rp ${d.amount.toLocaleString("id-ID")}`}${d.note ? ` (${d.note})` : ""}`);

  const totalWishlist = openWishlists.reduce((a, w) => a + (Number(w.price) || 0), 0);
  const wishlistSummary = openWishlists.map(
    (w) => `${w.name}: Rp ${(w.price || 0).toLocaleString("id-ID")}${w.saved > 0 ? ` (terkumpul Rp ${w.saved.toLocaleString("id-ID")})` : ""}`
  );

  const recentChat = Array.isArray(profile?.recentChat) ? profile.recentChat.slice(-6) : [];
  const contextData = {
    dompetDanSaldo: walletsInfo.length ? walletsInfo : "Belum diatur",
    sisaDanaHarianBersih: `Rp ${remaining.toLocaleString("id-ID")}`,
    tanggalGajian: profile?.paydayDate || 25,
    sisaHariKeGajian: days,
    jatahHarianSaatIni: `Rp ${currentDaily.toLocaleString("id-ID")}/hari`,
    pengeluaranHariIni: `Rp ${todaySpent.toLocaleString("id-ID")}`,
    pemasukanSiklusIni: `Rp ${(analytics?.budget?.totalIncomeCycle || 0).toLocaleString("id-ID")}`,
    sisaJatahHariIni: `Rp ${todayRemaining.toLocaleString("id-ID")}`,
    tagihanTetapBulanan: `Rp ${(analytics?.reminders?.monthlyFixedNeeded || 0).toLocaleString("id-ID")}`,
    estimasiHargaBarangDitanyakan: extractedPrice >= 1000 ? `Rp ${extractedPrice.toLocaleString("id-ID")}` : "Tidak menanyakan harga barang",
    jatahHarianJikaJadiBeli: extractedPrice >= 1000 ? `Rp ${newDaily.toLocaleString("id-ID")}/hari` : "-",
    rasioNeedsVsWants: `${analytics?.leakDetector?.needsPercent ?? 100}% Needs vs ${analytics?.leakDetector?.wantsPercent ?? 0}% Wants`,
    topKategoriPengeluaran: topCats.length > 0 ? topCats : "Belum ada",
    utangDanPiutangTerbuka: openDebts.length ? openDebts : "Tidak ada",
    daftarWishlist: wishlistSummary.length ? wishlistSummary : "Belum ada",
    totalWishlist: `Rp ${totalWishlist.toLocaleString("id-ID")}`,
  };

  try {
    const { systemInstruction, personaRules } = buildAdvisorPersonaInstruction(agent, profile?.ownerName);
    const prompt = `Pertanyaan ${call}: "${question}"
Data Keuangan ${call}: ${JSON.stringify(contextData)}
10 Transaksi Terakhir: ${JSON.stringify(recentTransactions.slice(0, 10).map((t) => `${t.type === "income" ? "[MASUK]" : "[KELUAR]"} ${t.item} Rp${t.amount} (${t.walletName || t.walletId || "-"})`))}
Riwayat Chat Terakhir: ${JSON.stringify(recentChat.map((m) => `${m.role === "assistant" ? agent.name : call}: ${m.text}`))}

ATURAN WAJIB PERSONA ${agent.name.toUpperCase()}:
${personaRules}
Balas JSON: {"verdict":"AMAN"|"WASPADA"|"BAHAYA","reply":"..."}`;

    for (const model of candidateModels) {
      if (isModelCoolingDown(model)) continue;
      try {
        const response = await generateWithModel(
          ai,
          model,
          prompt,
          {
            systemInstruction,
            responseMimeType: "application/json",
            maxOutputTokens: 800,
            temperature: 0.25,
          },
          9000
        );

        const resObj = extractJsonObject(response.text);
        if (resObj?.reply) {
          return {
            verdict: resObj.verdict || "AMAN",
            itemPrice: extractedPrice,
            impactOnDailySpend: newDaily,
            reply: resObj.reply,
          };
        }
      } catch (err) {
        markModelCooldown(model, err);
        console.warn(`[Diablo Advisor] Model ${model} skipped (${err.message})`);
      }
    }

    return buildSmartFallback();
  } catch (err) {
    console.error("[Diablo Advisor] AI error:", err.message);
    return buildSmartFallback();
  }
}
