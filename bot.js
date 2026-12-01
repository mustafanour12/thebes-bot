import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bot, InlineKeyboard } from "grammy";
import { GoogleGenAI } from "@google/genai";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LINKS_FILE = path.join(__dirname, "links.json");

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

/** Read all saved subject links from links.json. */
function loadLinks() {
  try {
    if (!fs.existsSync(LINKS_FILE)) {
      fs.writeFileSync(LINKS_FILE, "[]", "utf8");
      return [];
    }
    const raw = fs.readFileSync(LINKS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("Failed to read links.json:", err);
    return [];
  }
}

/** Save updated subject links array to links.json. */
function saveLinks(links) {
  fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2), "utf8");
}

/** Check if the sender is allowed to run admin commands. */
function isAdmin(ctx) {
  if (!ADMIN_USER_ID) return true;
  return String(ctx.from?.id) === ADMIN_USER_ID;
}

/** Extract ordered unique academic years from links. */
function getYears(links) {
  const seen = new Set();
  for (const item of links) {
    seen.add(item.year || "مواد أخرى");
  }
  return Array.from(seen);
}

/** Extract ordered unique semesters for a given year. */
function getSemesters(links, year) {
  const seen = new Set();
  for (const item of links) {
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

function buildYearsMenu(links) {
  const years = getYears(links);
  const keyboard = new InlineKeyboard();
  years.forEach((year, idx) => {
    keyboard.text(YEAR_LABELS[year] || `🎓 ${year}`, `year:${idx}`).row();
  });
  return {
    text: "📚 اختار الفرقة الدراسية:",
    keyboard,
  };
}

function buildSemestersMenu(links, yearIdx) {
  const years = getYears(links);
  const year = years[yearIdx];
  if (!year) return null;

  const semesters = getSemesters(links, year);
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

function buildSubjectsView(links, yearIdx, semIdx) {
  const years = getYears(links);
  const year = years[yearIdx];
  if (!year) return null;

  const semesters = getSemesters(links, year);
  const semester = semesters[semIdx];
  if (!semester) return null;

  const items = links.filter(
    (item) =>
      (item.year || "مواد أخرى") === year &&
      (item.semester || "عام") === semester
  );

  const lines = items.map(
    (item, idx) => `${idx + 1}. ${item.subject}\n   🔗 ${item.link}`
  );

  const keyboard = new InlineKeyboard()
    .text("⬅️ رجوع للترمات", `year:${yearIdx}`)
    .text("🏠 كل الفرق", "back:years");

  return {
    text: `📂 ${year} — ${semester}\n\n${lines.join("\n\n")}`,
    keyboard,
  };
}

/** Notify admin when a non-admin user interacts with the bot. */
bot.use(async (ctx, next) => {
  if (ADMIN_USER_ID && ctx.from && String(ctx.from.id) !== ADMIN_USER_ID) {
    const name = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "Unknown";
    const username = ctx.from.username ? `@${ctx.from.username}` : "بدون يوزرنيم";
    const action = ctx.message?.text || ctx.callbackQuery?.data || "تفاعل آخر";

    bot.api
      .sendMessage(
        ADMIN_USER_ID,
        `🔔 مستخدم جديد استخدم البوت:\n👤 الاسم: ${name} (${username})\n🆔 ID: ${ctx.from.id}\n💬 الرسالة/الأمر: ${action}`
      )
      .catch((err) => console.warn("Failed to notify admin:", err?.message || err));
  }
  await next();
});

bot.command("start", async (ctx) => {
  const links = loadLinks();
  const menu = buildYearsMenu(links);

  const commands = [
    "📌 الأوامر:",
    "/list - عرض قائمة الفرق والمواد",
  ];
  if (isAdmin(ctx)) {
    commands.push(
      "/add اسم المادة | اللينك | ملاحظات - إضافة مادة",
      "/del اسم المادة - حذف مادة"
    );
  }

  await ctx.reply(
    [
      "أهلاً بيك في بوت أكاديمية طيبة! 👋",
      "تقدر تسألني عن أي مادة باسمها أو بالعامية، أو تختار فرقتك من القائمة تحت 👇",
      "",
      ...commands,
    ].join("\n"),
    { reply_markup: menu.keyboard }
  );
});

bot.command("list", async (ctx) => {
  const links = loadLinks();
  if (links.length === 0) {
    await ctx.reply("مفيش مواد مضافة لسه. استخدم /add لإضافة مادة.");
    return;
  }

  const menu = buildYearsMenu(links);
  await ctx.reply(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery("back:years", async (ctx) => {
  await ctx.answerCallbackQuery();
  const links = loadLinks();
  const menu = buildYearsMenu(links);
  await ctx.editMessageText(menu.text, { reply_markup: menu.keyboard });
});

bot.callbackQuery(/^year:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const yearIdx = Number(ctx.match[1]);
  const links = loadLinks();
  const menu = buildSemestersMenu(links, yearIdx);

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
  const links = loadLinks();
  const view = buildSubjectsView(links, yearIdx, semIdx);

  if (!view) {
    await ctx.editMessageText("حصل خطأ، جرب تكتب /list من جديد.");
    return;
  }
  await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
});

bot.command("add", async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.reply("⛔ الأمر ده متاح للأدمن بس.");
    return;
  }

  const rawArgs = ctx.match?.trim();
  if (!rawArgs || !rawArgs.includes("|")) {
    await ctx.reply(
      "استخدم الصيغة دي:\n`/add اسم المادة | https://... | ملاحظات اختيارية`",
      { parse_mode: "Markdown" }
    );
    return;
  }

  const parts = rawArgs.split("|").map((p) => p.trim());
  const [subject, link, notes = ""] = parts;

  if (!subject || !link) {
    await ctx.reply("لازم تكتب اسم المادة واللينك وبينهم علامة `|`", {
      parse_mode: "Markdown",
    });
    return;
  }

  const links = loadLinks();
  links.push({
    subject,
    keywords: subject.toLowerCase().split(/\s+/),
    link,
    notes,
  });
  saveLinks(links);

  await ctx.reply(`✅ تمام! تم إضافة مادة: *${subject}*`, {
    parse_mode: "Markdown",
  });
});

bot.command("del", async (ctx) => {
  if (!isAdmin(ctx)) {
    await ctx.reply("⛔ الأمر ده متاح للأدمن بس.");
    return;
  }

  const query = ctx.match?.trim().toLowerCase();
  if (!query) {
    await ctx.reply("اكتب اسم المادة بعد الأمر، مثال:\n`/del برمجة`", {
      parse_mode: "Markdown",
    });
    return;
  }

  const links = loadLinks();
  const filtered = links.filter(
    (item) => !item.subject.toLowerCase().includes(query)
  );

  if (filtered.length === links.length) {
    await ctx.reply("مالقيتش مادة بالاسم ده.");
    return;
  }

  saveLinks(filtered);
  await ctx.reply("🗑️ تم حذف المادة بنجاح.");
});

const MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash"];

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
      console.warn(`Model ${model} failed:`, err?.status || err?.message || err);
    }
  }
  throw lastError || new Error("No Gemini model returned a response.");
}

const processingUsers = new Set();

bot.on("message:text", async (ctx) => {
  const userId = ctx.from?.id;
  if (userId && processingUsers.has(userId)) {
    return;
  }

  const userMessage = ctx.message.text.trim();
  const links = loadLinks();

  if (userId) processingUsers.add(userId);
  await ctx.replyWithChatAction("typing");

  const systemPrompt = `أنت مساعد طلابي ذكي على تليجرام تتكلم بالمصري بشكل ودود ومختصر.
مهمتك مساعدة المستخدم في إيجاد لينكات المواد الدراسية من القائمة التالية فقط:

${JSON.stringify(links, null, 2)}

القواعد:
1. لو المستخدم سأل عن مادة موجودة في القائمة (حتى لو كتب الاسم باختصار أو بالعامية أو بغلط إملائي بسيط)، ابعتله اسم المادة واللينك والملاحظات إن وجدت.
2. ممنوع تماماً تخترع أو تألف أي لينك مش موجود في القائمة.
3. لو المادة مش موجودة في القائمة، قوله بكل وضوح إنها لسه مش مضافة، واقترح عليه يكتب /list عشان يشوف المواد المتاحة.
4. لو بيسلم أو بيسأل سؤال عام عن البوت، رد عليه بلطف وعرفه إنه يقدر يسأل عن أي مادة أو يستخدم /list.`;

  try {
    const replyText = await askGemini(userMessage, systemPrompt);
    await ctx.reply(replyText);
  } catch (err) {
    console.error("Gemini API error:", err);
    await ctx.reply("⚠️ حصلت مشكلة مؤقتة وأنا بكلم Gemini API. اتأكد من المفتاح في ملف .env أو جرب تاني.");
  } finally {
    if (userId) processingUsers.delete(userId);
  }
});

bot.catch((err) => {
  console.error("Telegram bot error:", err);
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
