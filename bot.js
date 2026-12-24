import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { GoogleGenAI } from "@google/genai";
import { downloadDriveFile, extractFolderId } from "./drive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LINKS_FILE = path.join(__dirname, "links.json");
const MATERIALS_FILE = path.join(__dirname, "materials.json");

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN?.trim();
const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const ADMIN_USER_ID = process.env.ADMIN_USER_ID?.trim();

if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN === "YOUR_TELEGRAM_BOT_TOKEN_HERE") {
  console.error("❌ من فضلك حط TELEGRAM_BOT_TOKEN الصحيح في ملف .env");
  process.exit(1);
}

if (!GEMINI_API_KEY || GEMINI_API_KEY === "YOUR_GEMINI_API_KEY_HERE") {
  console.error("❌ من فضلك حط GEMINI_API_KEY الصحيح في ملف .env");
  process.exit(1);
}

export const bot = new Bot(TELEGRAM_BOT_TOKEN);
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

/** Bounded in-memory cache of Drive fileId -> Telegram file_id for instant re-sends. */
const telegramFileIdCache = new Map();
const MAX_FILE_ID_CACHE = 500;
/** Coalesce concurrent downloads of the same Drive fileId to avoid duplicate bandwidth & RAM spikes. */
const inFlightDownloads = new Map();

const FILES_PER_PAGE = 10;
const MAX_BATCH_SEND = 15;
const BATCH_TIME_BUDGET_MS = process.env.VERCEL ? 7500 : 45000;

let cachedMaterials = null;
let cachedCompactCatalogJson = null;

function cacheTelegramFileId(driveFileId, telegramFileId) {
  if (!driveFileId || !telegramFileId) return;
  if (telegramFileIdCache.size >= MAX_FILE_ID_CACHE) {
    const oldestKey = telegramFileIdCache.keys().next().value;
    telegramFileIdCache.delete(oldestKey);
  }
  telegramFileIdCache.set(driveFileId, telegramFileId);
}

/** Read and cache organized materials catalog from materials.json (falling back to links.json). */
function loadMaterials() {
  if (cachedMaterials) return cachedMaterials;
  try {
    if (fs.existsSync(MATERIALS_FILE)) {
      const raw = fs.readFileSync(MATERIALS_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        cachedMaterials = parsed;
        return cachedMaterials;
      }
    }
    if (fs.existsSync(LINKS_FILE)) {
      const raw = fs.readFileSync(LINKS_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        cachedMaterials = parsed.map((item) => ({
          ...item,
          folderId: extractFolderId(item.link),
          categories: [],
        }));
        return cachedMaterials;
      }
    }
    return [];
  } catch (err) {
    console.error("Failed to read materials:", err);
    return [];
  }
}

/** Extract ordered unique academic years. */
function getYears(materials) {
  const seen = new Set();
  for (const item of materials) {
    seen.add(item.year || "مواد أخرى");
  }
  return Array.from(seen);
}

/** Extract ordered unique semesters for a given year. */
function getSemesters(materials, year) {
  const seen = new Set();
  for (const item of materials) {
    if ((item.year || "مواد أخرى") === year) {
      seen.add(item.semester || "عام");
    }
  }
  return Array.from(seen);
}

const YEAR_LABELS = {
  "First year": "🎓 First Year (الفرقة الأولى)",
  "Second year": "🎓 Second Year (الفرقة الثانية)",
  "Third year": "🎓 Third Year (الفرقة الثالثة)",
  "Fourth year": "🎓 Fourth Year (الفرقة الرابعة)",
};

function getFileIcon(name = "") {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "📕";
  if (lower.endsWith(".ppt") || lower.endsWith(".pptx")) return "📊";
  if (lower.endsWith(".doc") || lower.endsWith(".docx")) return "📝";
  if (lower.endsWith(".xls") || lower.endsWith(".xlsx")) return "📈";
  if (lower.endsWith(".zip") || lower.endsWith(".rar") || lower.endsWith(".7z")) return "🗜️";
  if (lower.match(/\.(png|jpg|jpeg|webp|gif)$/)) return "🖼️";
  if (lower.match(/\.(mp4|mkv|avi|mov)$/)) return "🎬";
  return "📄";
}

function truncateLabel(text, maxLen = 42) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function escapeHtml(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildYearsMenu(materials) {
  const years = getYears(materials);
  const keyboard = new InlineKeyboard();
  years.forEach((year, idx) => {
    keyboard.text(YEAR_LABELS[year] || `🎓 ${year}`, `year:${idx}`).row();
  });
  return {
    text: "📚 اختار الفرقة الدراسية:",
    keyboard,
  };
}

function buildSemestersMenu(materials, yearIdx) {
  const years = getYears(materials);
  const year = years[yearIdx];
  if (!year) return null;

  const semesters = getSemesters(materials, year);
  const keyboard = new InlineKeyboard();
  semesters.forEach((sem, semIdx) => {
    keyboard.text(`📂 ${sem}`, `sem:${yearIdx}:${semIdx}`).row();
  });
  keyboard.text("⬅️ رجوع للفرق", "back:years");

  return {
    text: `🎓 ${YEAR_LABELS[year]?.replace("🎓 ", "") || year}\nاختار الترم:`,
    keyboard,
  };
}

function buildSubjectsMenu(materials, yearIdx, semIdx) {
  const years = getYears(materials);
  const year = years[yearIdx];
  if (!year) return null;

  const semesters = getSemesters(materials, year);
  const semester = semesters[semIdx];
  if (!semester) return null;

  const keyboard = new InlineKeyboard();
  const doctorLines = [];
  let count = 0;

  materials.forEach((item, subjIdx) => {
    if (
      (item.year || "مواد أخرى") === year &&
      (item.semester || "عام") === semester
    ) {
      const totalFiles = (item.categories || []).reduce(
        (sum, c) => sum + (c.files?.length || 0),
        0
      );
      const badge = totalFiles > 0 ? ` (${totalFiles} ملف)` : "";
      const label = item.doctor
        ? `${item.subject} — ${item.doctor}`
        : truncateLabel(item.subject, 30);
      keyboard.text(`📘 ${label}${badge}`, `subj:${subjIdx}`).row();
      if (item.doctor) {
        doctorLines.push(`• ${item.subject} — ${item.doctor}`);
      }
      count++;
    }
  });

  if (count === 0) return null;

  keyboard
    .text("⬅️ رجوع للترمات", `year:${yearIdx}`)
    .text("🏠 كل الفرق", "back:years");

  const doctorsBlock =
    doctorLines.length > 0 ? `\n\n👨‍🏫 الدكاترة:\n${doctorLines.join("\n")}` : "";

  return {
    text: `📂 ${year} — ${semester}${doctorsBlock}\n\nاختار المادة عشان تشوف ملفاتها منظمة 👇`,
    keyboard,
  };
}

function buildSubjectCategoriesMenu(materials, subjIdx) {
  const item = materials[subjIdx];
  if (!item) return null;

  const categories = item.categories || [];
  if (categories.length === 1) {
    return buildCategoryFilesMenu(materials, subjIdx, 0, 0, true);
  }

  const keyboard = new InlineKeyboard();
  const years = getYears(materials);
  const yearIdx = years.indexOf(item.year || "مواد أخرى");
  const semesters = yearIdx >= 0 ? getSemesters(materials, years[yearIdx]) : [];
  const semIdx = semesters.indexOf(item.semester || "عام");

  if (categories.length === 0) {
    if (yearIdx >= 0 && semIdx >= 0) {
      keyboard.text("⬅️ رجوع للمواد", `sem:${yearIdx}:${semIdx}`);
    }
    keyboard.text("🏠 كل الفرق", "back:years");
    return {
      text: `📘 <b>${escapeHtml(item.subject)}</b>\n${item.doctor ? `👨‍🏫 ${escapeHtml(item.doctor)}\n` : ""}${item.notes ? `📝 ${escapeHtml(item.notes)}\n` : ""}\n⚠️ مفيش ملفات مفهرسة للمادة دي حالياً.`,
      keyboard,
      parseMode: "HTML",
    };
  }

  categories.forEach((cat, catIdx) => {
    const fileCount = cat.files?.length || 0;
    keyboard
      .text(`📁 ${truncateLabel(cat.name, 32)} (${fileCount})`, `cat:${subjIdx}:${catIdx}:0`)
      .row();
  });

  if (yearIdx >= 0 && semIdx >= 0) {
    keyboard.text("⬅️ رجوع للمواد", `sem:${yearIdx}:${semIdx}`);
  }
  keyboard.text("🏠 كل الفرق", "back:years");

  const totalFiles = categories.reduce((s, c) => s + (c.files?.length || 0), 0);
  return {
    text: `📘 ${item.subject}\n${item.doctor ? `👨‍🏫 ${item.doctor}\n` : ""}${item.notes ? `📝 ${item.notes}\n` : ""}📊 إجمالي الملفات: ${totalFiles} ملف في ${categories.length} قسم\n\nاختار القسم اللي محتاجه 👇`,
    keyboard,
  };
}

function buildCategoryFilesMenu(materials, subjIdx, catIdx, page = 0, singleCategory = false) {
  const item = materials[subjIdx];
  const category = item?.categories?.[catIdx];
  if (!item || !category) return null;

  const files = category.files || [];
  const totalPages = Math.max(1, Math.ceil(files.length / FILES_PER_PAGE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * FILES_PER_PAGE;
  const pageFiles = files.slice(start, start + FILES_PER_PAGE);

  const keyboard = new InlineKeyboard();
  pageFiles.forEach((file, offset) => {
    const fileIdx = start + offset;
    const icon = getFileIcon(file.name);
    keyboard
      .text(`${icon} ${truncateLabel(file.name, 38)}`, `file:${subjIdx}:${catIdx}:${fileIdx}`)
      .row();
  });

  if (totalPages > 1) {
    if (safePage > 0) {
      keyboard.text("◀️ السابق", `cat:${subjIdx}:${catIdx}:${safePage - 1}`);
    }
    keyboard.text(`📄 ${safePage + 1}/${totalPages}`, "noop");
    if (safePage < totalPages - 1) {
      keyboard.text("التالي ▶️", `cat:${subjIdx}:${catIdx}:${safePage + 1}`);
    }
    keyboard.row();
  }

  if (files.length > 1 && files.length <= MAX_BATCH_SEND) {
    keyboard
      .text(`📦 إرسال كل ملفات القسم (${files.length})`, `sendcat:${subjIdx}:${catIdx}`)
      .row();
  }

  if (singleCategory || (item.categories?.length || 0) <= 1) {
    const years = getYears(materials);
    const yearIdx = years.indexOf(item.year || "مواد أخرى");
    const semesters = yearIdx >= 0 ? getSemesters(materials, years[yearIdx]) : [];
    const semIdx = semesters.indexOf(item.semester || "عام");
    if (yearIdx >= 0 && semIdx >= 0) {
      keyboard.text("⬅️ رجوع للمواد", `sem:${yearIdx}:${semIdx}`);
    }
  } else {
    keyboard.text("⬅️ رجوع للأقسام", `subj:${subjIdx}`);
  }
  keyboard.text("🏠 كل الفرق", "back:years");

  return {
    text: `📘 ${item.subject}\n${item.doctor ? `👨‍🏫 ${item.doctor}\n` : ""}📁 ${category.name} (${files.length} ملف)\n\nاضغط على أي ملف لتحميله فوراً 👇`,
    keyboard,
  };
}

/** Download a file from Google Drive (deduplicated) or use cached Telegram file_id, then send it. */
async function sendMaterialFile(ctx, item, category, file) {
  const caption = `📘 ${item.subject} — ${category.name}\n📄 ${file.name}`;
  const cachedTelegramId = telegramFileIdCache.get(file.id);

  if (cachedTelegramId) {
    await ctx.replyWithDocument(cachedTelegramId, { caption });
    return;
  }

  await ctx.replyWithChatAction("upload_document").catch(() => {});

  let downloadPromise = inFlightDownloads.get(file.id);
  if (!downloadPromise) {
    downloadPromise = downloadDriveFile(file.id, file.name, file.type).finally(
      () => inFlightDownloads.delete(file.id)
    );
    inFlightDownloads.set(file.id, downloadPromise);
  }

  const { buffer, fileName, tooLarge, directUrl } = await downloadPromise;

  // Another concurrent request may have finished uploading & cached the file_id while we waited.
  const newlyCachedId = telegramFileIdCache.get(file.id);
  if (newlyCachedId) {
    await ctx.replyWithDocument(newlyCachedId, { caption });
    return;
  }

  if (tooLarge || !buffer) {
    await ctx.reply(
      `⚠️ الملف <b>${escapeHtml(file.name)}</b> حجمه أكبر من حد تليجرام (50 ميجا).\nتقدر تحمله مباشرة من هنا:\n${directUrl}`,
      { parse_mode: "HTML" }
    );
    return;
  }

  const sent = await ctx.replyWithDocument(new InputFile(buffer, fileName), {
    caption,
  });

  if (sent?.document?.file_id) {
    cacheTelegramFileId(file.id, sent.document.file_id);
  }
}

let lastAdminNotifyAt = 0;
const ADMIN_NOTIFY_COOLDOWN_MS = 1000;

/** Send a concise admin notification for key actions (start, list, downloads) with rate-limit protection. */
async function notifyAdmin(ctx, actionSummary) {
  if (!ADMIN_USER_ID || !ctx.from || String(ctx.from.id) === ADMIN_USER_ID) {
    return;
  }

  const now = Date.now();
  if (now - lastAdminNotifyAt < ADMIN_NOTIFY_COOLDOWN_MS) {
    return;
  }
  lastAdminNotifyAt = now;

  const name =
    [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") ||
    "Unknown";
  const username = ctx.from.username ? `@${ctx.from.username}` : "بدون يوزرنيم";

  await bot.api
    .sendMessage(
      ADMIN_USER_ID,
      `🔔 ${actionSummary}\n👤 ${name} (${username})\n🆔 ID: ${ctx.from.id}`
    )
    .catch((err) =>
      console.warn("Failed to notify admin:", err?.message || err)
    );
}

/** Log user interactions to server console without blocking responses. */
bot.use(async (ctx, next) => {
  if (ctx.from) {
    const name =
      [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") ||
      "Unknown";
    const username = ctx.from.username ? `@${ctx.from.username}` : "بدون يوزرنيم";
    const action = ctx.message?.text || ctx.callbackQuery?.data || "تفاعل آخر";

    console.log(
      `[USAGE] ${new Date().toISOString()} | ${name} (${username}) [ID: ${ctx.from.id}] -> ${action}`
    );
  }
  await next();
});

bot.command("start", async (ctx) => {
  const materials = loadMaterials();
  const menu = buildYearsMenu(materials);

  await Promise.all([
    ctx.reply(
      [
        "أهلاً بيك في بوت أكاديمية طيبة! 👋",
        "تقدر تسألني عن أي مادة أو ميدتيرم أو ملخص وهبعتلك الملفات مباشرة، أو تختار فرقتك من القائمة تحت 👇",
      ].join("\n"),
      { reply_markup: menu.keyboard }
    ),
    notifyAdmin(ctx, "🚀 دخل البوت (/start)"),
  ]);
});

bot.command("list", async (ctx) => {
  const materials = loadMaterials();
  if (materials.length === 0) {
    await Promise.all([
      ctx.reply("مفيش مواد مضافة حالياً."),
      notifyAdmin(ctx, "📚 فتح القائمة (/list)"),
    ]);
    return;
  }

  const menu = buildYearsMenu(materials);
  await Promise.all([
    ctx.reply(menu.text, { reply_markup: menu.keyboard }),
    notifyAdmin(ctx, "📚 فتح القائمة (/list)"),
  ]);
});

bot.callbackQuery("noop", async (ctx) => {
  await ctx.answerCallbackQuery();
});

bot.callbackQuery("back:years", async (ctx) => {
  await ctx.answerCallbackQuery();
  const materials = loadMaterials();
  const menu = buildYearsMenu(materials);
  await ctx.editMessageText(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery(/^year:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const yearIdx = Number(ctx.match[1]);
  const materials = loadMaterials();
  const menu = buildSemestersMenu(materials, yearIdx);

  if (!menu) {
    await ctx.editMessageText("حصل خطأ، جرب تكتب /list من جديد.");
    return;
  }
  await ctx.editMessageText(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery(/^sem:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const yearIdx = Number(ctx.match[1]);
  const semIdx = Number(ctx.match[2]);
  const materials = loadMaterials();
  const menu = buildSubjectsMenu(materials, yearIdx, semIdx);

  if (!menu) {
    await ctx.editMessageText("حصل خطأ، جرب تكتب /list من جديد.");
    return;
  }
  await ctx.editMessageText(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery(/^subj:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const subjIdx = Number(ctx.match[1]);
  const materials = loadMaterials();
  const menu = buildSubjectCategoriesMenu(materials, subjIdx);

  if (!menu) {
    await ctx.editMessageText("حصل خطأ، جرب تكتب /list من جديد.");
    return;
  }
  await ctx.editMessageText(menu.text, {
    reply_markup: menu.keyboard,
    ...(menu.parseMode ? { parse_mode: menu.parseMode } : {}),
  });
});

bot.callbackQuery(/^cat:(\d+):(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const subjIdx = Number(ctx.match[1]);
  const catIdx = Number(ctx.match[2]);
  const page = Number(ctx.match[3]);
  const materials = loadMaterials();
  const menu = buildCategoryFilesMenu(materials, subjIdx, catIdx, page);

  if (!menu) {
    await ctx.editMessageText("حصل خطأ، جرب تكتب /list من جديد.");
    return;
  }
  await ctx.editMessageText(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery(/^file:(\d+):(\d+):(\d+)$/, async (ctx) => {
  const subjIdx = Number(ctx.match[1]);
  const catIdx = Number(ctx.match[2]);
  const fileIdx = Number(ctx.match[3]);
  const materials = loadMaterials();

  const item = materials[subjIdx];
  const category = item?.categories?.[catIdx];
  const file = category?.files?.[fileIdx];

  if (!item || !category || !file) {
    await ctx.answerCallbackQuery({ text: "الملف مش موجود!", show_alert: true });
    return;
  }

  await ctx.answerCallbackQuery({ text: `⏳ جاري تحضير ${file.name}...` });

  try {
    await sendMaterialFile(ctx, item, category, file);
    await notifyAdmin(ctx, `📥 حمّل ملف: ${item.subject} — ${file.name}`);
  } catch (err) {
    console.error("Failed to send file:", err);
    const fallbackUrl = `https://drive.google.com/file/d/${file.id}/view`;
    await ctx.reply(
      `⚠️ حصلت مشكلة أثناء إرسال <b>${escapeHtml(file.name)}</b>.\nتقدر تفتحه مباشرة من هنا:\n${fallbackUrl}`,
      { parse_mode: "HTML" }
    );
  }
});

bot.callbackQuery(/^sendcat:(\d+):(\d+)$/, async (ctx) => {
  const subjIdx = Number(ctx.match[1]);
  const catIdx = Number(ctx.match[2]);
  const materials = loadMaterials();

  const item = materials[subjIdx];
  const category = item?.categories?.[catIdx];
  const files = category?.files || [];

  if (!item || !category || files.length === 0) {
    await ctx.answerCallbackQuery({ text: "القسم فاضي!", show_alert: true });
    return;
  }

  if (files.length > MAX_BATCH_SEND) {
    await ctx.answerCallbackQuery({
      text: `القسم فيه ${files.length} ملف، اختار الملفات اللي محتاجها من القائمة.`,
      show_alert: true,
    });
    return;
  }

  await ctx.answerCallbackQuery({
    text: `📦 جاري إرسال ${files.length} ملف...`,
  });

  const [statusMsg] = await Promise.all([
    ctx.reply(
      `📦 جاري إرسال ملفات <b>${escapeHtml(item.subject)} — ${escapeHtml(category.name)}</b> (${files.length} ملف)...`,
      { parse_mode: "HTML" }
    ),
    notifyAdmin(
      ctx,
      `📦 حمّل قسم: ${item.subject} — ${category.name} (${files.length} ملف)`
    ),
  ]);

  const startedAt = Date.now();
  let sentCount = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (i > 0 && Date.now() - startedAt > BATCH_TIME_BUDGET_MS) {
      const remaining = files
        .slice(i)
        .map((f) => `• ${escapeHtml(f.name)}: https://drive.google.com/file/d/${f.id}/view`)
        .join("\n");
      await ctx.reply(
        `⏱️ تم إرسال ${sentCount} ملفات، وباقي الملفات تقدر تحملها مباشرة أو تضغط عليها من القائمة:\n${remaining}`,
        { parse_mode: "HTML", link_preview_options: { is_disabled: true } }
      );
      break;
    }

    try {
      await sendMaterialFile(ctx, item, category, file);
      sentCount++;
    } catch (err) {
      console.error(`Batch send failed for ${file.name}:`, err);
      await ctx.reply(
        `⚠️ تعذر إرسال ${escapeHtml(file.name)}: https://drive.google.com/file/d/${file.id}/view`,
        { parse_mode: "HTML", link_preview_options: { is_disabled: true } }
      );
    }
  }

  await ctx.api
    .editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `✅ تم إرسال ${sentCount} من ${files.length} ملف في <b>${escapeHtml(item.subject)} — ${escapeHtml(category.name)}</b>!`,
      { parse_mode: "HTML" }
    )
    .catch(() => {});
});

const MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
];

/** Call Gemini with automatic model fallback. */
async function askGemini(userMessage, systemPrompt) {
  let lastError;
  for (const model of MODELS) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: userMessage,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.2,
          abortSignal: AbortSignal.timeout(8000),
        },
      });
      if (response.text?.trim()) {
        return response.text.trim();
      }
    } catch (err) {
      lastError = err;
      console.warn(
        `Model ${model} failed:`,
        err?.status || err?.message || err
      );
    }
  }
  throw lastError || new Error("No Gemini model returned a response.");
}

/** Build and cache a compact catalog JSON string for Gemini without exceeding token limits. */
function getCompactCatalogJson(materials) {
  if (cachedCompactCatalogJson) return cachedCompactCatalogJson;
  const compact = materials.map((m, idx) => ({
    idx,
    subject: m.subject,
    year: m.year,
    semester: m.semester,
    ...(m.doctor ? { doctor: m.doctor } : {}),
    keywords: m.keywords,
    notes: m.notes,
    categories: (m.categories || []).map((c, catIdx) => ({
      catIdx,
      name: c.name,
      fileCount: c.files?.length || 0,
      sampleFiles: (c.files || []).slice(0, 5).map((f) => f.name),
    })),
  }));
  cachedCompactCatalogJson = JSON.stringify(compact);
  return cachedCompactCatalogJson;
}

/** Fast local lookup for unambiguous subject or keyword queries to save Gemini quota & latency. */
function findLocalSubjectMatch(userMessage, materials) {
  const normalized = userMessage
    .toLowerCase()
    .replace(/[؟?!.,،]+/g, " ")
    .trim();
  if (!normalized || normalized.length < 2) return null;

  const matches = [];
  materials.forEach((m, idx) => {
    const subjectLower = (m.subject || "").toLowerCase();
    const keywords = (m.keywords || []).map((k) => k.toLowerCase());
    if (
      subjectLower === normalized ||
      keywords.some((k) => k === normalized)
    ) {
      matches.push(idx);
    }
  });

  return matches.length === 1 ? matches[0] : null;
}

const processingUsers = new Set();
const userLastGeminiAt = new Map();
const USER_GEMINI_COOLDOWN_MS = 1500;

bot.on("message:text", async (ctx) => {
  const userId = ctx.from?.id;
  if (userId && processingUsers.has(userId)) {
    await ctx.reply("⏳ لسه برد على رسالتك اللي فاتت، ثواني...");
    return;
  }

  const userMessage = ctx.message.text.trim();
  const materials = loadMaterials();

  const localSubjIdx = findLocalSubjectMatch(userMessage, materials);
  if (localSubjIdx !== null) {
    const menu = buildSubjectCategoriesMenu(materials, localSubjIdx);
    if (menu) {
      await Promise.all([
        ctx.reply(`ملفات المادة جاهزة 👇\n\n${menu.text}`, {
          reply_markup: menu.keyboard,
          ...(menu.parseMode ? { parse_mode: menu.parseMode } : {}),
        }),
        notifyAdmin(
          ctx,
          `💬 سأل عن مادة: ${truncateLabel(userMessage, 80)}\n📘 النتيجة: ${materials[localSubjIdx]?.subject || ""}`
        ),
      ]);
      return;
    }
  }

  if (userId) {
    const lastCall = userLastGeminiAt.get(userId) || 0;
    if (Date.now() - lastCall < USER_GEMINI_COOLDOWN_MS) {
      await ctx.reply("⏳ استنى ثانية واحدة وجرب تبعت سؤالك تاني.");
      return;
    }
    userLastGeminiAt.set(userId, Date.now());
    if (userLastGeminiAt.size > 1000) {
      userLastGeminiAt.clear();
    }
    processingUsers.add(userId);
  }

  const compactCatalogJson = getCompactCatalogJson(materials);

  const systemPrompt = `أنت مساعد طلابي ذكي على تليجرام تتكلم بالمصري بشكل ودود ومختصر.
مهمتك مساعدة المستخدم في الوصول لملفات المواد الدراسية من الفهرس التالي فقط:

${compactCatalogJson}

القواعد:
1. لو المستخدم سأل عن مادة موجودة في الفهرس (حتى لو كتب الاسم باختصار أو بالعامية أو بغلط إملائي بسيط)، رد عليه بجملة لطيفة إن ملفات المادة جاهزة، وفي آخر سطر في ردك اكتب التاج ده بالضبط بدون أي كلام بعده:
   - لو طلب المادة بشكل عام: [[SUBJECT:idx]]
   - لو طلب قسم معين زي ميدتيرم أو محاضرات أو ملخصات وكان موجود في categories: [[SUBJECT:idx|CAT:catIdx]]
2. ممنوع تماماً تبعت لينكات درايف في الرد طالما المادة موجودة في الفهرس؛ التاج هيظهرله أزرار الملفات مباشرة عشان يحملها جوه تليجرام.
3. ممنوع تماماً تخترع idx أو catIdx مش موجود في الفهرس.
4. لو المادة مش موجودة في الفهرس، قوله بكل وضوح إنها لسه مش مضافة، واقترح عليه يكتب /list عشان يشوف المواد المتاحة.
5. لو بيسلم أو بيسأل سؤال عام عن البوت، رد عليه بلطف وعرفه إنه يقدر يسأل عن أي مادة أو يستخدم /list.`;

  try {
    await ctx.replyWithChatAction("typing").catch(() => {});
    const rawReply = await askGemini(userMessage, systemPrompt);
    const tagMatch = rawReply.match(/\[\[SUBJECT:(\d+)(?:\|CAT:(\d+))?\]\]/);
    const cleanText = rawReply
      .replace(/\[\[SUBJECT:\d+(?:\|CAT:\d+)?\]\]/g, "")
      .trim();

    if (tagMatch) {
      const subjIdx = Number(tagMatch[1]);
      const catIdx = tagMatch[2] !== undefined ? Number(tagMatch[2]) : null;

      const menu =
        catIdx !== null
          ? buildCategoryFilesMenu(materials, subjIdx, catIdx, 0)
          : buildSubjectCategoriesMenu(materials, subjIdx);

      if (menu) {
        const safeCleanText =
          menu.parseMode === "HTML" ? escapeHtml(cleanText) : cleanText;
        const combinedText = safeCleanText
          ? `${safeCleanText}\n\n${menu.text}`
          : menu.text;
        await Promise.all([
          ctx.reply(combinedText, {
            reply_markup: menu.keyboard,
            ...(menu.parseMode ? { parse_mode: menu.parseMode } : {}),
          }),
          notifyAdmin(
            ctx,
            `🤖 شات Gemini:\n❓ ${truncateLabel(userMessage, 80)}\n💬 ${truncateLabel(cleanText || materials[subjIdx]?.subject || "قائمة المادة", 120)}`
          ),
        ]);
        return;
      }
    }

    const finalReply = cleanText || "اكتب /list عشان تشوف المواد المتاحة.";
    await Promise.all([
      ctx.reply(finalReply),
      notifyAdmin(
        ctx,
        `🤖 شات Gemini:\n❓ ${truncateLabel(userMessage, 80)}\n💬 ${truncateLabel(finalReply, 120)}`
      ),
    ]);
  } catch (err) {
    console.error("Gemini API error:", err);
    await ctx.reply(
      "⚠️ حصلت مشكلة مؤقتة وأنا بكلم Gemini API. اتأكد من المفتاح في ملف .env أو جرب تاني."
    );
  } finally {
    if (userId) processingUsers.delete(userId);
  }
});

bot.catch((err) => {
  console.error("Telegram bot error:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

if (process.env.PORT) {
  http
    .createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Thebes Academy Telegram Bot is running!");
    })
    .listen(process.env.PORT, () => {
      console.log(`🌐 Healthcheck server listening on port ${process.env.PORT}`);
    });
}

if (!process.env.VERCEL) {
  console.log("🤖 البوت شغال دلوقتي على تليجرام...");
  bot.start();
}
