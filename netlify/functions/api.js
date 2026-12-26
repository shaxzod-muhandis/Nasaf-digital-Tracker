// ═══════════════════════════════════════════════════════════════════════
// Nasaf Digital Tracker — API (Faza 1: Postgres/Supabase asosida)
// ═══════════════════════════════════════════════════════════════════════
// Bu fayl eski JSONBin-asosli api.js o'rnini bosadi. Endpoint nomlari va
// javob formatlari, imkon qadar, eski frontend bilan moslashtirilgan,
// lekin "oy" (calendar month) tushunchasi endi "loyiha davri" (project
// cycle) bilan almashtirilgani sababli ba'zi endpointlar (masalan
// /api/months) o'rniga yangi, davr-modeliga mos endpointlar keldi
// (/api/projects). Batafsil: docs/ROADMAP.md va docs/SETUP.md
// ═══════════════════════════════════════════════════════════════════════

const serverless = require("serverless-http");
const express = require("express");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");

const db = require("./lib/db");
const {
  createAuthMiddleware,
  isAdminRole,
  verifyTelegramInitData,
  getUsernameFromInitData,
  sessiyaYarat,
  sessiyaTekshir,
  bearerToken,
  SESSIYA_KUNLARI,
} = require("./lib/auth");
const {
  getActiveCycle,
  getCycleById,
  closeCycle,
  countDoneChecks,
  recomputeDebtIfClosed,
  ensureCurrentCycle,
  getProjectCycleSummary,
} = require("./lib/cycles");
const { todayTashkent, dayDiff, addDays, addMonthsClamped, cycleBounds } = require("./lib/dates");
const {
  APP_URL,
  appOpenButton,
  sendMsg,
  resolveRecipients,
  notifyCheckChange,
  notifyTaskAssigned,
  notifyTaskEvent,
  notifyProjectAssigned,
  notifyNcoinChange,
  projectPct,
  buildPacingMessage,
  htmldanMatn,
  htmlXatosimi,
} = require("./lib/notify");
const { yozBildirishnoma } = require("./lib/inbox");
const { getBalance, awardNcoin, reverseNcoin } = require("./lib/ncoin");
const {
  expandOccurrences,
  shapeOccurrence,
  isSupportedRrule,
  userBrief,
} = require("./lib/events");
const { buildCalendar, buildInvite, WINDOW_BACK_DAYS, WINDOW_FORWARD_DAYS } = require("./lib/ics");
const { sendMail, mailReady, MAIL_FROM } = require("./lib/mail");
const { put: blobPut } = require("@vercel/blob");

// Faqat Telegram bildirishnoma matnlarini tuzish uchun (Vazifalar
// ekranidagi TASK_STATUS_LABEL bilan bir xil) — front-end'ga ulanmagan
// alohida oqim, chunki bu xabarlar to'g'ridan-to'g'ri serverdan
// yuboriladi (frontend formatlab bera olmaydi).
const TASK_STATUS_LABEL_UZ = {
  backlog: "Backlog",
  todo: "Boshlanmagan",
  in_progress: "Jarayonda",
  review: "Tekshiruvda",
  done: "Bajarilgan",
  failed: "Bajarilmadi",
  cancelled: "Bekor qilingan",
};

// Vazifa "Bajarildi" deb tasdiqlanganda beriladigan standart Ncoin
// miqdori — ba'zi lavozimlar uchun boshqacha (masalan Grafik Dizayner
// alohida loyiha-tsikliga bog'liq emas, faqat vazifalar orqali ishlaydi,
// shu sabab standart 0.2 o'rniga 0.5 belgilangan).
// Dizaynerni lavozim matnidan taniymiz. Lavozim profilda erkin matn,
// shuning uchun aniq nom bilan solishtirish ("Grafik Dizyayner") imlo
// farqida jimgina 0.2 berib yuborardi: "Grafik Dizayner", "dizayner",
// "Designer" ham shu yerga tushadi.
function isDesignerJob(jobTitle) {
  return /diz(a|ya)yn|design/i.test(String(jobTitle || ""));
}
const TASK_NCOIN_DESIGNER_AMOUNT = 0.5;
const TASK_NCOIN_DEFAULT_AMOUNT = 0.2;
// Vazifani biriktirgan (yaratgan) odamga — bajaruvchiga coin berilganda
// — qo'shimcha beriladigan qat'iy miqdor. Lavozimga bog'liq emas
// (faqat bajaruvchi tomoni lavozimga qarab farqlanadi).
const TASK_CREATOR_NCOIN_AMOUNT = 0.2;

const app = express();
app.use(cors());
// Standart 100kb limit ko'pchilik so'rov uchun yetarli, lekin NShop
// mahsulot rasmlari base64 holida JSON body ichida yuboriladi (alohida
// multipart middleware qo'shmaslik uchun) — shu sabab limit oshirildi.
app.use(express.json({ limit: "6mb" }));

const auth = createAuthMiddleware(db);
const CRON_SECRET = process.env.CRON_SECRET || "";

function requireAdmin(req, res) {
  if (!isAdminRole(req.user.role)) {
    res.status(403).json({ error: "Faqat adminlar" });
    return false;
  }
  return true;
}
function requireSuperAdmin(req, res) {
  if (req.user.role !== "super_admin") {
    res.status(403).json({ error: "Faqat super adminlar" });
    return false;
  }
  return true;
}
function slugify(label) {
  return String(label)
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

// Ism/familiya qanday kiritilmasin (KATTA, kichik, aRAlash) — saqlashda
// "Har bir So'z" formatiga keltiriladi. Frontend'da ham xuddi shu
// mantiq bor (darhol ko'rsatish uchun) — bu yerdagi nusxa yakuniy,
// haqiqiy manba bo'lib xizmat qiladi (to'g'ridan-to'g'ri API chaqirilsa
// ham natija bir xil bo'lishi uchun).
function titleCaseName(str) {
  if (str == null) return str;
  return String(str)
    .trim()
    .split(/\s+/)
    .map((w) => (w.length ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(" ");
}
// Telefon raqamni "+998 99 999 99 99" standart formatiga keltiradi.
// Bo'sh yoki 9 ta O'zbekiston raqamiga to'liq mos kelmasa, faqat
// raqamlarni tozalab qaytaradi (majburlab format qo'yilmaydi).
function formatUzPhone(str) {
  if (str == null) return str;
  let digits = String(str).replace(/\D/g, "");
  if (digits.startsWith("998")) digits = digits.slice(3);
  digits = digits.slice(0, 9);
  if (!digits) return "";
  let out = "+998";
  if (digits.length) out += " " + digits.slice(0, 2);
  if (digits.length > 2) out += " " + digits.slice(2, 5);
  if (digits.length > 5) out += " " + digits.slice(5, 7);
  if (digits.length > 7) out += " " + digits.slice(7, 9);
  return out;
}

// Fayl bir marta o'qiladi va modul darajasida saqlanadi: deploy ichida
// u o'zgarmaydi, har so'rovda 556 KB ni diskdan qayta o'qishning
// ma'nosi yo'q.
// Ilovaning joriy versiyasi — `app.html` mazmunidan hisoblangan qisqa
// xesh. Telegram WebView yuklangan sahifani xotirada ushlab turadi va
// deploydan keyin ham eski ko'rinishni ko'rsataverardi — foydalanuvchiga
// har safar "ilovani yopib qayta oching" deyishga to'g'ri kelardi.
// Endi sahifa o'z versiyasini biladi va yangisi chiqqanini o'zi sezadi.
let _appHtmlCache = null;
let _appVersion = null;
function appVersion() {
  if (_appVersion === null) loadAppHtml();
  return _appVersion;
}
function loadAppHtml() {
  const appPath = path.join(process.cwd(), "private", "app.html");
  const raw = fs.readFileSync(appPath, "utf8");
  _appVersion = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
  _appHtmlCache = raw.replace(/__APP_VERSION__/g, _appVersion);
}
let _fikrHtmlCache = null;
function sendFikrHtml(res) {
  try {
    if (_fikrHtmlCache === null) {
      _fikrHtmlCache = fs.readFileSync(path.join(process.cwd(), "private", "fikr.html"), "utf8");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // Sahifaning o'zi hamma token uchun bir xil (ma'lumot /api/fikr dan
    // keladi), shuning uchun chekka keshda yotaversin. Qidiruvga tushmasin.
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.send(_fikrHtmlCache);
  } catch (e) {
    serverError(res, e, "GET /fikr/:token");
  }
}
function sendAppHtml(res) {
  try {
    if (_appHtmlCache === null) loadAppHtml();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // Ikki qatlam:
    //   max-age=0  — brauzer har safar "o'zgardimi?" deb so'raydi va
    //     o'zgarmagan bo'lsa ETag orqali 304 oladi (1 MB qayta
    //     yuklanmaydi).
    //   s-maxage   — javob Vercel'ning CHEKKA (edge) keshida yotadi.
    //     Shusiz har ochilish, hatto 304 ham, funksiyagacha borib
    //     kelardi: o'lchanganda bu ~1 soniya edi, chunki funksiya
    //     foydalanuvchidan juda uzoqda ishlardi. Endi javob eng yaqin
    //     chekka nuqtadan keladi.
    // Yangi deploy chekka keshni avtomatik tozalaydi; "Yangi versiya"
    // tugmasi esa manzilga ?v=... qo'shib keshni chetlab o'tadi, ya'ni
    // eski nusxada tiqilib qolish mumkin emas.
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");
    res.send(_appHtmlCache);
  } catch (e) {
    res.status(500).json({ error: "App topilmadi", detail: e.message });
  }
}

// Cron (X-Cron-Secret) yoki admin/super-admin initData orqali chaqirish
// mumkin bo'lgan endpointlar uchun umumiy tekshiruv.
async function resolveCronOrAdminCaller(req, { requireSuper = false } = {}) {
  const secret = req.headers["x-cron-secret"] || req.body?.secret || "";
  if (CRON_SECRET && secret === CRON_SECRET) return { ok: true, caller: "cron" };

  const initData = req.headers["x-telegram-init-data"] || "";
  let ur;
  let uname;
  if (initData) {
    if (!verifyTelegramInitData(initData, process.env.BOT_TOKEN || "")) return { ok: false, status: 401, error: "Ruxsatsiz kirish" };
    uname = getUsernameFromInitData(initData);
    ur = await db.query(`select role, username from users where username = $1 and is_active`, [uname]);
  } else {
    // Brauzerdagi sayt — telefon + bot kodi bilan olingan sessiya
    const uid = sessiyaTekshir(bearerToken(req));
    if (!uid) return { ok: false, status: 401, error: "Ruxsatsiz kirish" };
    ur = await db.query(`select role, username from users where id::text = $1 and is_active and access_status = 'active'`, [uid]);
    uname = ur.rows[0]?.username;
  }
  const role = ur.rows[0]?.role;
  if (!role) return { ok: false, status: 403, error: "Ruxsat yo'q" };
  if (requireSuper && role !== "super_admin") return { ok: false, status: 403, error: "Faqat super adminlar" };
  if (!requireSuper && !isAdminRole(role)) return { ok: false, status: 403, error: "Faqat adminlar" };
  return { ok: true, caller: uname };
}

// ── /api/get-app — Mini App HTML'ni yuboradi ────────────────────────
app.get("/", (req, res) => sendAppHtml(res));
// Telefonga ilova bo'lib o'rnatish (Chrome "Ilovani o'rnatish", iPhone
// "Bosh ekranga qo'shish"): manifest va ikonkalar. Bosh ekrandan manzil
// satrisiz ochiladi, kirish telefon + kod bilan (brauzer sessiyasi).
const ILOVA_MANIFEST = JSON.stringify({
  name: "Nasaf Digital",
  short_name: "Nasaf",
  description: "Nasaf Digital jamoasining vazifalar tizimi",
  id: "/",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#ffffff",
  theme_color: "#ffffff",
  lang: "uz",
  icons: [
    { src: "/ilova-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/ilova-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/ilova-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});
app.get("/manifest.webmanifest", (req, res) => {
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(ILOVA_MANIFEST);
});
// Service worker: faqat sahifa ochilmay qolganda (internet yo'q)
// "Internet yo'q" sahifasini ko'rsatadi. Hech narsani keshlamaydi —
// ilova har doim serverdan yangi keladi (versiya tekshiruvi buzilmaydi).
const ILOVA_SW = `const OFFLINE = ${JSON.stringify(`<!doctype html><html lang="uz"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Internet yo'q</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f7f8fa;font:15px/1.5 system-ui,-apple-system,sans-serif;color:#0f172a;padding:24px;box-sizing:border-box}@media(prefers-color-scheme:dark){body{background:#0e1116;color:#e5e7eb}.k{background:#171b22!important;border-color:#262c36!important}}.k{background:#fff;border:1px solid #e5e7eb;border-radius:20px;padding:32px 28px;max-width:360px;text-align:center}h1{font-size:19px;margin:14px 0 6px}p{margin:0 0 20px;color:#64748b;font-size:14px}button{width:100%;height:48px;border:0;border-radius:12px;background:#2f7ab9;color:#fff;font:600 15px system-ui,sans-serif;cursor:pointer}</style></head><body><div class="k"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#2f7ab9" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8.8a15 15 0 0 1 4.2-2.5M10.7 5.1A15 15 0 0 1 22 8.8M5 12.5a10 10 0 0 1 5.2-2.7M16.9 10.9A10 10 0 0 1 19 12.5M8.5 16.1a5 5 0 0 1 7 0M12 20h.01M3 3l18 18"/></svg><h1>Internet yo'q</h1><p>Aloqa tiklanganda Tracker o'zi ochiladi.</p><button onclick="location.reload()">Qayta urinish</button></div><script>addEventListener("online",()=>location.reload())</script></body></html>`)};
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});
`;
app.get("/sw.js", (req, res) => {
  res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Service-Worker-Allowed", "/");
  res.send(ILOVA_SW);
});
app.get(/^\/(ilova-192|ilova-512|apple-touch-icon)\.png$/, (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(path.join(process.cwd(), "private", "ilova", req.path.slice(1)));
});
// Vazifa yaratish/tahrirlash sahifasi o'z manzilida turadi
// (/vazifalar/yangi, /vazifalar/:id/tahrir) — brauzerning orqaga
// tugmasi ishlashi uchun. Ilova bitta sahifa bo'lgani sabab shu
// manzillarda ham o'sha HTML uzatiladi, qolganini front hal qiladi.
app.get(/^\/vazifalar(\/|$)/, (req, res) => sendAppHtml(res));
// Kalendar ham o'z manzilida (/kalendar?view=hafta&d=2026-10-17) —
// havolani nusxalab boshqa brauzerda ochsa, xuddi shu ko'rinish va
// sana ochilishi kerak (TZ 3-bo'lim).
app.get(/^\/kalendar(\/|$)/, (req, res) => sendAppHtml(res));
// Mijoz fikri sahifasi — ILOVA EMAS, alohida kichik sahifa. Mijoz uni
// oddiy brauzerda ochadi, shuning uchun unga 1 MB'lik app.html ham,
// Telegram ham kerak emas. Token sahifaning o'zida emas, manzilda:
// front uni `location.pathname` dan oladi.
app.get(/^\/fikr\/[a-z0-9]{10,32}$/, (req, res) => sendFikrHtml(res));
app.post("/api/get-app", auth, (req, res) => sendAppHtml(res));

// ── /api/auth ─────────────────────────────────────────────────────────
// ── BRAUZERDA KIRISH: telefon raqam → bot kodi → sessiya ──────────────
// Telegram'dan tashqarida (tizim.nasafdigital.uz) ochilganda. Kod xodimning
// shu botdagi chatiga keladi — TV ekranidagi kirish bilan bir xil yo'l.
// Kodlar `wall_otp_codes` jadvalida, TV kodlari bilan aralashmasligi uchun
// telefon oldiga "trk:" qo'yiladi (yangi jadval/migratsiya kerak emas;
// eskilari kunlik cron'da tozalanadi).
const KIRISH_KOD_DAQIQA = 5;
const KIRISH_URINISH = 5;
const kirishTel = (x) => String(x || "").replace(/\D/g, "").slice(-9);
const kirishHash = (kalit, kod) => crypto.createHash("sha256").update(`trk-kod:${kalit}:${kod}`).digest("hex");

app.post("/api/kirish/kod", async (req, res) => {
  try {
    const tel = kirishTel(req.body?.telefon);
    if (tel.length !== 9) return res.status(400).json({ error: "Telefon raqam noto'g'ri" });
    const kalit = `trk:${tel}`;
    const oxirgi = await db.query(
      `select created_at from wall_otp_codes where phone = $1 and created_at > now() - interval '1 hour' order by created_at desc`,
      [kalit],
    );
    if (oxirgi.rows[0]) {
      const kutish = Math.ceil(60 - (Date.now() - new Date(oxirgi.rows[0].created_at).getTime()) / 1000);
      if (kutish > 0) return res.status(429).json({ error: "Kod hozirgina yuborildi", kutish });
    }
    if (oxirgi.rows.length >= 5) return res.status(429).json({ error: "Ko'p urinish. Bir soatdan keyin qayta urining" });

    const ur = await db.query(
      `select id, telegram_chat_id from users
        where is_active and access_status = 'active' and phone is not null
          and right(regexp_replace(phone, '\\D', '', 'g'), 9) = $1`,
      [tel],
    );
    const u = ur.rows[0];
    if (!u) return res.status(404).json({ error: "Bu raqam xodimlar ro'yxatida yo'q" });
    if (!u.telegram_chat_id) return res.status(409).json({ error: "Telegram'ingiz botga ulanmagan: @nasafdigital_bot ni oching va /start bosing" });

    const kod = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const yozuv = await db.query(
      `insert into wall_otp_codes (phone, code_hash, expires_at) values ($1, $2, now() + ($3 * interval '1 minute')) returning id`,
      [kalit, "", KIRISH_KOD_DAQIQA],
    );
    const id = yozuv.rows[0].id;
    await db.query(`update wall_otp_codes set code_hash = $1 where id = $2`, [kirishHash(id, kod), id]);
    // Kod <code> ichida (Telegram'da bosilsa nusxalanadi) va ostida
    // "Kodni nusxalash" tugmasi (Bot API copy_text) — bir bosishda buferga.
    const yetdi = await tgReply(
      u.telegram_chat_id,
      `🔐 Nasaf Digital saytiga kirish kodi: <code>${kod}</code>\n${KIRISH_KOD_DAQIQA} daqiqa amal qiladi. Kodni hech kimga bermang.`,
      { replyMarkup: { inline_keyboard: [[{ text: "📋 Kodni nusxalash", copy_text: { text: kod } }]] } },
    );
    if (!yetdi) {
      await db.query(`delete from wall_otp_codes where id = $1`, [id]);
      return res.status(502).json({ error: "Kodni Telegram'ga yuborib bo'lmadi. Botni ochib /start bosing va qayta urining" });
    }
    res.json({ ok: true, kutish: 60, muddat: KIRISH_KOD_DAQIQA * 60 });
  } catch (e) {
    serverError(res, e, "POST /api/kirish/kod");
  }
});

app.post("/api/kirish/tasdiq", async (req, res) => {
  try {
    const tel = kirishTel(req.body?.telefon);
    const kod = String(req.body?.kod || "").replace(/\D/g, "");
    if (tel.length !== 9 || kod.length !== 6) return res.status(400).json({ error: "Kod 6 ta raqam bo'lishi kerak" });
    const r = await db.query(
      `select id, code_hash, attempts from wall_otp_codes
        where phone = $1 and consumed_at is null and expires_at > now()
        order by created_at desc limit 1`,
      [`trk:${tel}`],
    );
    const k = r.rows[0];
    if (!k) return res.status(410).json({ error: "Kod eskirgan. Qaytadan kod oling", qayta: true });
    if ((k.attempts || 0) >= KIRISH_URINISH) return res.status(429).json({ error: "Ko'p xato urinish. Qaytadan kod oling", qayta: true });
    const a = Buffer.from(kirishHash(k.id, kod), "hex");
    const b = Buffer.from(String(k.code_hash || ""), "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      const u = await db.query(`update wall_otp_codes set attempts = coalesce(attempts, 0) + 1 where id = $1 returning attempts`, [k.id]);
      const qolgan = KIRISH_URINISH - u.rows[0].attempts;
      return res.status(qolgan > 0 ? 401 : 429).json({
        error: qolgan > 0 ? `Kod noto'g'ri. Yana ${qolgan} ta urinish` : "Ko'p xato urinish. Qaytadan kod oling",
        qayta: qolgan <= 0,
      });
    }
    // Kod bir marta ishlaydi: shartli yangilash — bir vaqtda ikki so'rov kelsa ham bittasi o'tadi
    const ol = await db.query(`update wall_otp_codes set consumed_at = now() where id = $1 and consumed_at is null returning id`, [k.id]);
    if (!ol.rows[0]) return res.status(410).json({ error: "Kod eskirgan. Qaytadan kod oling", qayta: true });
    const ur = await db.query(
      `select id from users where is_active and access_status = 'active' and phone is not null
          and right(regexp_replace(phone, '\\D', '', 'g'), 9) = $1`,
      [tel],
    );
    if (!ur.rows[0]) return res.status(403).json({ error: "Bu raqam xodimlar ro'yxatida yo'q" });
    res.json({ ok: true, token: sessiyaYarat(ur.rows[0].id), kun: SESSIYA_KUNLARI });
  } catch (e) {
    serverError(res, e, "POST /api/kirish/tasdiq");
  }
});

app.post("/api/auth", auth, (req, res) => {
  res.json({
    ok: true,
    username: req.user.username,
    isAdmin: isAdminRole(req.user.role),
    isSuperAdmin: req.user.role === "super_admin",
    role: req.user.role,
  });
});

// ── /api/register-chat ──────────────────────────────────────────────
// Ilova versiyasi — mijoz o'zinikini shu bilan solishtiradi. Ataylab
// auth'siz: bu maxfiy ma'lumot emas va sessiya eskirgan bo'lsa ham
// "yangilash kerak" degan xabar ko'rsatilishi kerak.
app.get("/api/version", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ version: appVersion() });
});

app.post("/api/register-chat", auth, async (req, res) => {
  try {
    const { chatId } = req.body;
    if (!chatId) return res.status(400).json({ error: "chatId kerak" });
    if (!/^\d{6,}$/.test(String(chatId))) {
      return res.status(400).json({ error: "chatId noto'g'ri formatda" });
    }
    // Lokal test qilishda ishlatiladigan, taniqli soxta ID — hech qachon
    // haqiqiy Telegram foydalanuvchisiga tegishli bo'lishi mumkin emas.
    // 2026-09-22'da shu ID bilan bir nechta xodimning HAQIQIY
    // telegram_chat_id'i tasodifan ustidan yozilib, ularga bot
    // xabarlari bormay qolgani aniqlangan — shu sabab endi bu yerda
    // to'xtatiladi (avval faqat frontend testida "katta ID" tavsiya
    // qilingandi, lekin bu haqiqiy ustidan-yozishning oldini olmasdi).
    if (String(chatId) === "9999999999") {
      return res.status(400).json({ error: "Test uchun ajratilgan chatId — saqlanmaydi" });
    }
    await db.query(
      `update users set telegram_chat_id = $1, telegram_user_id = coalesce(telegram_user_id, $2::bigint)
       where id = $3`,
      [String(chatId), String(chatId), req.user.id],
    );
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/register-chat");
  }
});

// ── PROFIL (o'zi haqida ko'rish/tahrirlash) ──────────────────────────
const PROFILE_REQUIRED_FIELDS = ["first_name", "last_name", "phone", "job_title"];

// ── TABRIK OVOZI ────────────────────────────────────────────────────
// Har bir xodim devor ekranidagi (TV) tabrigi uchun o'z qisqa ovozini
// qo'ya oladi; qo'ymasa — standart qarsaklar ijro etiladi.
//
// `users.celebration_sound_url` ustuni 0016 migratsiyasida qo'shiladi.
// Migratsiya hali qo'llanmagan bo'lsa ham ilova ISHLASHDA DAVOM ETISHI
// kerak (deploy va migratsiya bir vaqtda bo'lmasligi mumkin), shuning
// uchun ustun yo'qligi (PostgreSQL xato kodi 42703) alohida ushlanadi
// va funksiya shunchaki "ovoz yo'q" deb javob beradi.
// Ustun topilmasa so'rov VAQTINCHA o'chiriladi (har so'rovda xatoga
// urilib turmaslik uchun), lekin butunlay emas: migratsiya qo'llangach
// ilova o'zi tiklanishi kerak — issiq serverless instansiya qayta ishga
// tushishini kutib o'tirmasdan.
const CELEBRATION_SOUND_RETRY_MS = 5 * 60 * 1000;
let celebrationSoundOffUntil = 0;

async function getCelebrationSound(userId) {
  if (Date.now() < celebrationSoundOffUntil) return { url: null, start: 0 };
  try {
    const r = await db.query(
      `select celebration_sound_url, celebration_sound_start from users where id = $1`,
      [userId],
    );
    celebrationSoundOffUntil = 0;
    return {
      url: r.rows[0]?.celebration_sound_url || null,
      start: Number(r.rows[0]?.celebration_sound_start) || 0,
    };
  } catch (e) {
    if (e.code === "42703") {
      celebrationSoundOffUntil = Date.now() + CELEBRATION_SOUND_RETRY_MS;
      console.warn("celebration_sound ustunlari yo'q — 0016/0017 migratsiyasi qo'llanmagan");
      return { url: null, start: 0 };
    }
    throw e;
  }
}

// Ovoz fayli — TO'LIQ qo'shiq bo'lishi mumkin. Xodim uning ichidan
// 10 soniyalik parchani o'zi tanlaydi (boshlanish nuqtasi alohida
// saqlanadi), fayl kesilmaydi: serverda audio qayta ishlash
// kutubxonasi yo'q va uni qo'shish bu loyihaning "minimal
// bog'liqlik" yondashuviga zid. Bu yerda faqat TUR va HAJM
// cheklanadi.
const CELEBRATION_AUDIO_TYPES = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/webm": "webm",
};

app.post("/api/me/celebration-sound", auth, async (req, res) => {
  try {
    const dataUrl = req.body.audioBase64;
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ error: "Audio fayl kerak" });
    const match = dataUrl.match(/^data:([a-z0-9/\-+.]+);base64,(.+)$/i);
    if (!match) return res.status(400).json({ error: "Fayl formati noto'g'ri" });
    const [, mimeType, base64Data] = match;
    const ext = CELEBRATION_AUDIO_TYPES[mimeType.toLowerCase()];
    if (!ext) return res.status(400).json({ error: "Faqat MP3, WAV, OGG, M4A yoki AAC qabul qilinadi" });
    const buffer = Buffer.from(base64Data, "base64");
    const MAX_BYTES = 10 * 1024 * 1024;
    if (buffer.length > MAX_BYTES) return res.status(400).json({ error: "Fayl hajmi 10MB dan oshmasligi kerak" });

    const filename = `celebration/${req.user.username}-${Date.now()}.${ext}`;
    const blob = await blobPut(filename, buffer, { access: "public", contentType: mimeType });
    // Yangi fayl — parcha boshidan boshlanadi, keyin xodim siljitadi.
    try {
      await db.query(
        `update users set celebration_sound_url = $1, celebration_sound_start = 0 where id = $2`,
        [blob.url, req.user.id],
      );
    } catch (e) {
      if (e.code === "42703") {
        celebrationSoundOffUntil = Date.now() + CELEBRATION_SOUND_RETRY_MS;
        return res.status(503).json({ error: "Bu imkoniyat hali yoqilmagan (baza yangilanishi kerak)" });
      }
      throw e;
    }
    celebrationSoundOffUntil = 0;
    res.json({ ok: true, url: blob.url });
  } catch (e) {
    serverError(res, e, "POST /api/me/celebration-sound");
  }
});

// ── Profil rasmi (D16, 2026-11-12) ───────────────────────────────────
// Avval «Rasm yuklash» tugmasi faqat «tez orada» deyardi. Rasm
// frontendda 256×256 ga kichraytirib yuboriladi; bu yerda tur va hajm
// tekshiriladi. Telegram rasmi buni ustidan yozmaydi (lib/auth.js).
const AVATAR_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
app.post("/api/me/avatar", auth, async (req, res) => {
  try {
    const m = String(req.body.imageBase64 || "").match(/^data:([a-z/]+);base64,(.+)$/i);
    if (!m) return res.status(400).json({ error: "Rasm fayli kerak" });
    const ext = AVATAR_TYPES[m[1].toLowerCase()];
    if (!ext) return res.status(400).json({ error: "Faqat JPG, PNG yoki WEBP" });
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ error: "Rasm 2MB dan oshmasin" });
    const blob = await blobPut(`avatar/${req.user.username}-${Date.now()}.${ext}`, buf, { access: "public", contentType: m[1] });
    await db.query(`update users set avatar_url = $1 where id = $2`, [blob.url, req.user.id]);
    res.json({ ok: true, url: blob.url });
  } catch (e) {
    serverError(res, e, "POST /api/me/avatar", req);
  }
});
app.delete("/api/me/avatar", auth, async (req, res) => {
  try {
    await db.query(`update users set avatar_url = null where id = $1`, [req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/me/avatar", req);
  }
});

// Xodim tanlagan 10 soniyalik parchaning boshlanish nuqtasi.
app.patch("/api/me/celebration-sound", auth, async (req, res) => {
  try {
    const startSec = Number(req.body.startSec);
    if (!Number.isFinite(startSec) || startSec < 0) {
      return res.status(400).json({ error: "Boshlanish nuqtasi noto'g'ri" });
    }
    await db.query(`update users set celebration_sound_start = $1 where id = $2`, [
      Math.round(startSec * 10) / 10,
      req.user.id,
    ]);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "42703") {
      return res.status(503).json({ error: "Bu imkoniyat hali yoqilmagan (baza yangilanishi kerak)" });
    }
    serverError(res, e, "PATCH /api/me/celebration-sound");
  }
});

app.delete("/api/me/celebration-sound", auth, async (req, res) => {
  try {
    await db.query(
      `update users set celebration_sound_url = null, celebration_sound_start = 0 where id = $1`,
      [req.user.id],
    );
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "42703") return res.json({ ok: true });
    serverError(res, e, "DELETE /api/me/celebration-sound");
  }
});

// ── BILDIRISHNOMALAR (ilova ichida, D29; 2026-11-12) ─────────────────
// Faqat o'ziga tegishlilar. `cursor` — oxirgi ko'rilgan created_at
// (ISO), sahifa 30 tadan. Javobda o'qilmaganlar soni ham bor —
// qo'ng'iroq belgisi shu bitta so'rov bilan yangilanadi.
app.get("/api/notifications", auth, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const faqatOqilmagan = req.query.unread === "1";
    const cursor = req.query.cursor && !isNaN(Date.parse(req.query.cursor)) ? req.query.cursor : null;
    const [listR, nR] = await Promise.all([
      db.query(
        `select id, type, title, body, entity_type, entity_id, created_at, read_at
           from notifications
          where user_id = $1
            and ($2::boolean is false or read_at is null)
            and ($3::timestamptz is null or created_at < $3::timestamptz)
          order by created_at desc
          limit $4`,
        [req.user.id, faqatOqilmagan, cursor, limit + 1],
      ),
      db.query(`select count(*)::int as n from notifications where user_id = $1 and read_at is null`, [req.user.id]),
    ]);
    const rows = listR.rows.slice(0, limit);
    res.json({
      items: rows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        body: r.body,
        entityType: r.entity_type,
        entityId: r.entity_id,
        createdAt: r.created_at,
        read: !!r.read_at,
      })),
      unread: nR.rows[0].n,
      nextCursor: listR.rows.length > limit ? rows[rows.length - 1].created_at : null,
    });
  } catch (e) {
    serverError(res, e, "GET /api/notifications", req);
  }
});
app.post("/api/notifications/read-all", auth, async (req, res) => {
  try {
    await db.query(`update notifications set read_at = now() where user_id = $1 and read_at is null`, [req.user.id]);
    res.json({ ok: true, unread: 0 });
  } catch (e) {
    serverError(res, e, "POST /api/notifications/read-all", req);
  }
});
app.post("/api/notifications/:id/read", auth, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: "Noto'g'ri id" });
    await db.query(
      `update notifications set read_at = coalesce(read_at, now()) where id = $1 and user_id = $2`,
      [req.params.id, req.user.id],
    );
    const nR = await db.query(`select count(*)::int as n from notifications where user_id = $1 and read_at is null`, [req.user.id]);
    res.json({ ok: true, unread: nR.rows[0].n });
  } catch (e) {
    serverError(res, e, "POST /api/notifications/:id/read", req);
  }
});

app.get("/api/me", auth, async (req, res) => {
  const u = req.user;
  // Balans shu yerda qaytariladi — menyudagi Ncoin belgisi uchun.
  // Alohida so'rov qo'shilsa, ilova ochilishi yana bitta ketma-ket
  // so'rovga cho'zilardi; bu esa faqat bitta yengil sum() qo'shadi.
  let ncoinBalance = 0;
  try {
    ncoinBalance = await getBalance(db, u.id);
  } catch (e) {
    console.error("Balans o'qilmadi:", e.message);
  }
  const profileIncomplete = PROFILE_REQUIRED_FIELDS.some((f) => !u[f]);
  // Tabrik ovozi — Profil sahifasida ko'rsatish uchun (alohida yengil
  // so'rov; auth'dagi asosiy select'ga tegilmadi, chunki u migratsiya
  // qo'llanmaguncha xato berardi).
  let celebrationSound = { url: null, start: 0 };
  try {
    celebrationSound = await getCelebrationSound(u.id);
  } catch (e) {
    console.error("Tabrik ovozi o'qilmadi:", e.message);
  }
  // birth_date/birthday_ack_date "YYYY-MM-DD" satr sifatida qaytadi
  // (lib/pg-types.js — pg'ning Date obyektiga aylantirishi vaqt zonasi
  // bo'yicha noto'g'ri natija berishi mumkinligi uchun ataylab o'chirilgan).
  const todayStr = todayTashkent();
  const isBirthdayToday = u.birth_date && u.birth_date.slice(5) === todayStr.slice(5);
  const alreadyAcked = u.birthday_ack_date && u.birthday_ack_date === todayStr;
  res.json({
    ok: true,
    user: {
      username: u.username,
      fullName: u.full_name,
      firstName: u.first_name,
      lastName: u.last_name,
      birthDate: u.birth_date,
      phone: u.phone,
      jobTitle: u.job_title,
      // Qat'iy lavozim (yon menyuda ism ostida, D16/0.4).
      position: u.position || null,
      email: u.email || null,
      avatarUrl: u.avatar_url,
      role: u.role,
      isAdmin: isAdminRole(u.role),
      isSuperAdmin: u.role === "super_admin",
      celebrationSoundUrl: celebrationSound.url,
      celebrationSoundStart: celebrationSound.start,
    },
    ncoinBalance,
    profileIncomplete,
    // Xodim o'z tug'ilgan kunida ilovani birinchi ochganda tabrik oynasi
    // chiqadi (frontend), shu bayroq shuni boshqaradi. Ko'rsatilgach
    // /api/me/birthday-ack chaqirilib, shu kun uchun "ko'rsatildi" deb
    // belgilanadi — qayta-qayta chiqib turmasligi uchun.
    showBirthdayGreeting: !!(isBirthdayToday && !alreadyAcked),
  });
});

app.patch("/api/me", auth, async (req, res) => {
  try {
    const fieldMap = {
      firstName: "first_name",
      lastName: "last_name",
      birthDate: "birth_date",
      phone: "phone",
      jobTitle: "job_title",
      // Shaxsiy kalendarga ulanish uchun so'raladi. Majburiy emas —
      // PROFILE_REQUIRED_FIELDS ga ataylab qo'shilmagan, aks holda
      // pochtasini kiritmagan xodim ilovaga kira olmay qolardi.
      email: "email",
    };
    const sets = [];
    const values = [];
    for (const [bodyKey, column] of Object.entries(fieldMap)) {
      if (typeof req.body[bodyKey] === "undefined") continue;
      let v = req.body[bodyKey] || null;
      if (bodyKey === "firstName" || bodyKey === "lastName") v = titleCaseName(v) || null;
      if (bodyKey === "phone") v = formatUzPhone(v) || null;
      if (bodyKey === "email") {
        v = v ? String(v).trim().toLowerCase() : null;
        if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) {
          return res.status(400).json({ error: "Email manzili noto'g'ri" });
        }
      }
      values.push(v);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0) return res.status(400).json({ error: "O'zgartiriladigan maydon yo'q" });
    values.push(req.user.id);
    await db.query(`update users set ${sets.join(", ")} where id = $${values.length}`, values);
    res.json({ ok: true });
  } catch (e) {
    // idx_users_email — bir pochta ikki xodimda bo'lmaydi. Aks holda
    // kalendar taklifnomalari kimga tegishli ekani chalkashardi.
    if (e.code === "23505") {
      return res.status(409).json({ error: "Bu email boshqa xodimga biriktirilgan" });
    }
    serverError(res, e, "PATCH /api/me");
  }
});

// Tug'ilgan kun tabrigi ko'rsatilgach chaqiriladi — shu kun uchun qayta
// chiqmasligi uchun belgilanadi (ertaga /api/me yana showBirthdayGreeting
// hisoblaganda bugungi sana bilan solishtiradi, demak avtomatik "yangilanadi").
app.post("/api/me/birthday-ack", auth, async (req, res) => {
  try {
    await db.query(`update users set birthday_ack_date = $1 where id = $2`, [todayTashkent(), req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/me/birthday-ack");
  }
});

// ── FAOLLIK STATISTIKASI ("faollik" grafigi — Profil va Boshqaruv) ──
// O'zining faolligini har kim ko'radi; boshqa xodimning faolligini
// faqat admin/super_admin ko'ra oladi. Kunlarga bo'lish, streak,
// eng faol soat va h.k. — hammasi frontendda hisoblanadi (xom
// vaqt-belgilar shu yerdan qaytariladi), chunki frontendda allaqachon
// "Tashkent kuni"ga mos sana yordamchilari bor (isoOf/todayDate) —
// backendda alohida vaqt zonasi mantiqini takrorlamaslik uchun.
app.get("/api/activity-stats", auth, async (req, res) => {
  try {
    const targetUsername = String(req.query.username || req.user.username).toLowerCase();
    if (targetUsername !== req.user.username && !isAdminRole(req.user.role)) {
      return res.status(403).json({ error: "Faqat admin boshqa xodimning faolligini ko'rishi mumkin" });
    }
    const ur = await db.query(
      // `hire_date` (0038) to_jsonb orqali: ustun hali yo'q bo'lsa null.
      `select id, username, first_name, last_name, full_name, job_title, created_at,
              to_jsonb(users)->>'hire_date' as hire_date
         from users where username = $1`,
      [targetUsername],
    );
    const user = ur.rows[0];
    if (!user) return res.status(404).json({ error: "Foydalanuvchi topilmadi" });

    const checksR = await db.query(
      `select c.done_at, c.type, p.label as project_label
       from checks c
       join project_cycles pc on pc.id = c.cycle_id
       join projects p on p.id = pc.project_id
       where c.done_by = $1
       order by c.done_at`,
      [user.id],
    );
    const taskR = await db.query(
      `select created_at, kind from task_activity where actor_user_id = $1 order by created_at`,
      [user.id],
    );

    // Yangi xodim (kam tarixi bor) uchun shaxsiy o'rtacha ma'noga ega
    // emas — shuning uchun butun jamoaning "faol kundagi o'rtacha
    // harakat soni" hisoblab qo'yiladi, frontend faqat faol kunlar
    // 14 tadan kam bo'lgandagina shundan foydalanadi (dizayner TZ'i,
    // 3.2-band).
    const teamAvgR = await db.query(`
      select avg(day_count)::float as avg from (
        select count(*) as day_count from (
          select done_by as user_id, (done_at + interval '5 hours')::date as day
            from checks where done_by is not null
          union all
          select actor_user_id as user_id, (created_at + interval '5 hours')::date as day
            from task_activity where actor_user_id is not null
        ) x
        group by user_id, day
      ) y
    `);

    res.json({
      user: {
        username: user.username,
        name: user.first_name ? `${user.first_name} ${user.last_name || ""}`.trim() : user.full_name || user.username,
        jobTitle: user.job_title,
        // Ishga kirgan sana (D16) — admin kiritgan bo'lsa o'sha.
        joinedAt: user.hire_date || user.created_at,
      },
      checks: checksR.rows.map((r) => ({ doneAt: r.done_at, type: r.type, projectLabel: r.project_label })),
      taskEvents: taskR.rows.map((r) => ({ createdAt: r.created_at, kind: r.kind })),
      teamAvgDailyActivity: teamAvgR.rows[0]?.avg || 1,
    });
  } catch (e) {
    serverError(res, e, "GET /api/activity-stats");
  }
});

// ── FOYDALANUVCHILAR (admin) ─────────────────────────────────────────
// Eski tizimda MANAGED_USERS frontend kodida qattiq yozilgan edi — endi
// bu yerdan dinamik olinadi, yangi xodim qo'shish uchun deploy shart emas.
app.get("/api/users", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(
      // Ncoin balansi va loyihalar soni — Xodimlar jadvali uchun (D21,
      // 2026-11-11). Balans tranzaksiyalar yig'indisi (lib/ncoin bilan
      // bir xil ta'rif); loyiha — Ruxsatlar'dagi biriktirishlar soni.
      `select u.username, u.full_name, u.role, u.is_active, u.access_status, u.access_granted_at, u.blocked_at,
              u.telegram_user_id, (u.telegram_chat_id is not null) as has_chat,
              u.first_name, u.last_name, u.birth_date, u.phone, u.job_title, u.avatar_url, u.email, u.position,
              (select coalesce(sum(t.amount), 0)::float from ncoin_transactions t where t.user_id = u.id) as ncoin,
              (select count(distinct pm.project_id)::int from permissions pm where pm.user_id = u.id) as project_count,
              to_jsonb(u)->>'hire_date' as hire_date
       from users u order by (u.role = 'employee'), u.username`,
    );
    res.json({ users: r.rows });
  } catch (e) {
    serverError(res, e, "GET /api/users");
  }
});

// ── GET /api/users/export.xlsx — xodimlar ro'yxati Excelda ──────────
// Ikki varaq, Xodimlar ekranidagi ikki bo'lim bilan bir xil:
// Telegram orqali kirganlar va qo'lda kiritilgan ishlab chiqarish
// jamoasi. Uchinchi ustun sifatida har kimning loyihalari ham
// qo'shiladi — ro'yxatni ochgan odam odatda aynan shuni qidiradi.
//
// Ro'yxatda telefon raqami va tug'ilgan sana bor, shuning uchun
// faqat admin. Tabel eksporti bilan bir xil yo'l: fayl to'g'ridan-
// to'g'ri javobda qaytadi, frontend uni saqlaydi.
// `dlAuth` — sarlavha o'rniga manzildagi token bilan ham kiritadi
// (tashqi brauzer sarlavha yubora olmaydi, yuqoridagi izohga qarang).
function dlAuth(kind) {
  return async (req, res, next) => {
    if (!req.query.t) return auth(req, res, next);
    const p = dlVerify(req.query.t, kind);
    if (!p) return res.status(403).send("Havola eskirgan — ilovadan qayta yuklab oling.");
    // Rolni tokendan EMAS, bazadan olamiz: token 5 daqiqa yashaydi,
    // shu orada xodim roldan chiqarilgan bo'lishi mumkin.
    try {
      const r = await db.query(
        `select id, username, role, is_active, access_status from users where id = $1`,
        [p.u],
      );
      const u = r.rows[0];
      if (!u || !u.is_active || u.access_status !== "active") {
        return res.status(403).send("Ruxsat yo'q.");
      }
      req.user = u;
      next();
    } catch (e) {
      serverError(res, e, "dlAuth");
    }
  };
}

app.get("/api/users/export.xlsx", dlAuth("users"), async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const S = XLSX_STYLE;
    const [usersR, staffR, permR] = await Promise.all([
      db.query(
        `select username, full_name, first_name, last_name, role, is_active, access_status,
                phone, job_title, position, email, birth_date
           from users order by (role = 'employee'), coalesce(first_name, full_name, username)`,
      ),
      db.query(`select full_name, position, is_active from staff order by position, lower(full_name)`),
      db.query(
        `select u.username, p.role, pr.label
           from permissions p join users u on u.id = p.user_id join projects pr on pr.id = p.project_id
          where pr.is_active order by pr.label`,
      ),
    ]);

    const loyihalar = {};
    permR.rows.forEach((x) => {
      (loyihalar[x.username] ||= []).push(`${x.label} (${POSITION_LABEL_UZ[x.role] || x.role})`);
    });

    const ROL = { super_admin: "Super admin", admin: "Admin", employee: "Xodim" };
    const HOLAT = { active: "Faol", blocked: "Bloklangan", removed: "Chiqarilgan" };
    const hdr = (t) => ({ v: t, s: S.HEADER });
    const sana = (d) => isoDate(d) || "";

    const varaq1 = {
      name: "Telegram xodimlar",
      widths: [24, 18, 20, 18, 28, 20, 13, 13, 14, 44],
      rows: [
        ["Ism familiya", "Username", "Lavozim (matn)", "Lavozim (rol)", "Email", "Telefon",
         "Tizimdagi roli", "Holat", "Tug'ilgan sana", "Loyihalari"].map(hdr),
        ...usersR.rows.map((u) => {
          const holat = HOLAT[u.access_status] || (u.is_active ? "Faol" : "Bloklangan");
          return [
            u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : u.full_name || u.username,
            "@" + u.username,
            u.job_title || "",
            POSITION_LABEL_UZ[u.position] || "",
            u.email || "",
            u.phone || "",
            ROL[u.role] || u.role,
            // Faol bo'lmagan xodim ro'yxatda ko'zga tashlanib tursin.
            holat === "Faol" ? holat : { v: holat, s: S.MISSING },
            sana(u.birth_date),
            (loyihalar[u.username] || []).join(", "),
          ];
        }),
      ],
    };

    const varaq2 = {
      name: "Boshqa xodimlar",
      widths: [26, 18, 12],
      rows: [
        ["Ism familiya", "Lavozim", "Holat"].map(hdr),
        ...staffR.rows.map((x) => [
          x.full_name,
          POSITION_LABEL_UZ[x.position] || x.position,
          x.is_active ? "Faol" : { v: "Nofaol", s: S.MISSING },
        ]),
      ],
    };

    const buf = buildXlsx([varaq1, varaq2]);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="xodimlar-${todayTashkent()}.xlsx"`);
    res.send(buf);
  } catch (e) {
    serverError(res, e, "GET /api/users/export.xlsx");
  }
});

// Qisqa xodimlar ro'yxati — istalgan autentifikatsiyadan o'tgan
// foydalanuvchi ko'ra oladi (masalan vazifa yaratishda "Kim bajaradi"
// tanlovi uchun). Yuqoridagi to'liq /api/users'dan farqli, shaxsiy
// maydonlar (telefon, tug'ilgan kun va h.k.) qaytarilmaydi.
app.get("/api/users/directory", auth, async (req, res) => {
  try {
    // `can_smm` — post/stories ishini kim bajara olishi. Bu ishni
    // montajchi yoki dizayner emas, SMM qiladi; rahbariyat (CEO/COO,
    // ya'ni admin va super admin) ham qiladi. Lavozim nomi erkin
    // yoziladi ("SMM", "SMM manager"), shuning uchun nom bo'yicha
    // ham, loyihadagi `smm` roli bo'yicha ham tekshiriladi.
    const r = await db.query(
      `select u.id, u.username, u.first_name, u.last_name, u.job_title, u.avatar_url, u.color,
              (u.job_title ilike '%smm%'
               or u.role in ('admin', 'super_admin')
               or exists (select 1 from permissions pm where pm.user_id = u.id and pm.role = 'smm')) as can_smm
         from users u
        where u.is_active and u.access_status is distinct from 'removed'
        order by u.username`,
    );
    res.json({ users: r.rows });
  } catch (e) {
    serverError(res, e, "GET /api/users/directory");
  }
});

// Botga kirish huquqini berish (yangi user qo'shish yoki avval "removed"/
// "blocked" bo'lgan userni qayta faollashtirish) — TZ 3, 13-band: faqat
// Super Admin.
app.post("/api/users", auth, async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const username = (req.body.username || "").toLowerCase().replace("@", "").trim();
    const fullName = (req.body.fullName || "").trim() || null;
    const firstName = (req.body.firstName || "").trim() || null;
    const lastName = (req.body.lastName || "").trim() || null;
    const birthDate = req.body.birthDate || null;
    const phone = (req.body.phone || "").trim() || null;
    const jobTitle = (req.body.jobTitle || "").trim() || null;
    if (!username) return res.status(400).json({ error: "username kerak" });
    const r = await db.query(
      `insert into users (username, full_name, role, first_name, last_name, birth_date, phone, job_title)
       values ($1, $2, 'employee', $3, $4, $5, $6, $7)
       on conflict (username) do update set
         is_active         = true,
         access_status      = 'active',
         access_granted_at = now(),
         blocked_at        = null,
         full_name  = coalesce(excluded.full_name, users.full_name),
         first_name = coalesce(excluded.first_name, users.first_name),
         last_name  = coalesce(excluded.last_name, users.last_name),
         birth_date = coalesce(excluded.birth_date, users.birth_date),
         phone      = coalesce(excluded.phone, users.phone),
         job_title  = coalesce(excluded.job_title, users.job_title)
       returning id, username, full_name, role, is_active, access_status, access_granted_at, first_name, last_name, birth_date, phone, job_title, (xmax = 0) as was_inserted`,
      [username, fullName, firstName, lastName, birthDate, phone, jobTitle],
    );
    const newUser = r.rows[0];
    // Haqiqatan YANGI xodim (avval "removed"/"blocked" bo'lib qayta
    // faollashtirilgan emas — `xmax = 0` Postgres'da "bu qator hozir
    // INSERT qilindi, ON CONFLICT UPDATE emas" degani) — boshlang'ich
    // Ncoin bonusi shu holatda beriladi, qayta faollashtirishda emas
    // (aks holda chiqarib-qayta qo'shib coin "fermasi" qilish mumkin
    // bo'lardi).
    if (newUser.was_inserted) {
      const WELCOME_BONUS = 5;
      await awardNcoin(db, { userId: newUser.id, amount: WELCOME_BONUS, reason: "welcome_bonus" });
      await notifyNcoinChange(
        db,
        newUser.id,
        WELCOME_BONUS,
        "Nasaf Digital Trackerga xush kelibsiz! Boshlang'ich sifatida sizga 5 Ncoin berildi.",
      ).catch((e) => console.error("Xush kelibsiz bildirishnomasi xatosi:", e.message));
    }
    delete newUser.was_inserted;
    res.json({ ok: true, user: newUser });
  } catch (e) {
    serverError(res, e, "POST /api/users");
  }
});

// Botga kirish holatini o'zgartirish (active/blocked/removed) — TZ
// 5,6,7,13-band: FAQAT Super Admin. Profil maydonlarini tahrirlashdan
// (pastdagi umumiy PATCH) ataylab ALOHIDA endpoint — chunki ruxsat
// darajasi boshqacha (u yerda oddiy admin ham yetarli).
app.patch("/api/users/:username/access", auth, async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const uname = req.params.username.toLowerCase().replace("@", "");
    const status = req.body.status;
    if (!["active", "blocked", "removed"].includes(status)) {
      return res.status(400).json({ error: "status: active | blocked | removed bo'lishi kerak" });
    }
    const sets = ["access_status = $1", "is_active = $2"];
    const values = [status, status === "active"];
    if (status === "blocked") sets.push("blocked_at = now()");
    if (status === "active") {
      sets.push("blocked_at = null");
      sets.push("access_granted_at = now()");
    }
    values.push(uname);
    const r = await db.query(
      `update users set ${sets.join(", ")} where username = $${values.length}
       returning id, username, full_name, role, is_active, access_status, access_granted_at, blocked_at`,
      values,
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Foydalanuvchi topilmadi" });
    // "Chiqarish" (removed) — botdan chiqarilgan xodim endi hech qaysi
    // loyihaga ruxsatli bo'lib qolmasin (aks holda "faol xodimlar"
    // ro'yxatida ishlamaydigan tag sifatida osilib qolardi).
    if (status === "removed") {
      await db.query(`delete from permissions where user_id = $1`, [r.rows[0].id]);
    }
    // Bloklangan yoki chiqarilgan odam admin bo'lib qolmasin (D26,
    // 2026-11-11). Avval faqat kirish yopilardi, `role = 'admin'`
    // qolardi — qayta faollashtirilganda u avtomatik admin bo'lib
    // qaytardi va buni hech kim sezmasdi. Super admin ENV'dan
    // boshqariladi, unga tegilmaydi.
    if (status !== "active" && r.rows[0].role === "admin") {
      await db.query(`update users set role = 'employee' where id = $1 and role = 'admin'`, [r.rows[0].id]);
      r.rows[0].role = "employee";
    }
    res.json({ ok: true, user: r.rows[0] });
  } catch (e) {
    serverError(res, e, "PATCH /api/users/:username/access");
  }
});

app.patch("/api/users/:username", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const uname = req.params.username.toLowerCase().replace("@", "");
    const sets = [];
    const values = [];
    if (typeof req.body.fullName === "string") {
      values.push(req.body.fullName);
      sets.push(`full_name = $${values.length}`);
    }
    const profileFieldMap = {
      firstName: "first_name",
      lastName: "last_name",
      birthDate: "birth_date",
      phone: "phone",
      jobTitle: "job_title",
      // Kalendar taklifnomasi shu pochtaga ketadi — admin ham
      // to'g'rilay olishi kerak.
      email: "email",
      // Lavozim — Ruxsatlarda xodim loyihaga qo'shilganda roli shu
      // qiymatdan olinadi. `job_title` erkin matn bo'lgani uchun uning
      // o'rnini bosa olmaydi.
      position: "position",
      // Ishga kirgan sana (0038, D16) — faqat admin (bu endpoint admin).
      hireDate: "hire_date",
    };
    for (const [bodyKey, column] of Object.entries(profileFieldMap)) {
      if (typeof req.body[bodyKey] === "undefined") continue;
      let v = req.body[bodyKey] || null;
      if (bodyKey === "firstName" || bodyKey === "lastName") v = titleCaseName(v) || null;
      if (bodyKey === "phone") v = formatUzPhone(v) || null;
      if (bodyKey === "email") {
        v = v ? String(v).trim().toLowerCase() : null;
        if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) {
          return res.status(400).json({ error: "Email manzili noto'g'ri" });
        }
      }
      if (bodyKey === "hireDate" && v && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
        return res.status(400).json({ error: "Sana formati: YYYY-MM-DD" });
      }
      if (bodyKey === "position" && v && !STAFF_POSITIONS.includes(v)) {
        return res.status(400).json({ error: "Noto'g'ri lavozim" });
      }
      values.push(v);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0) return res.status(400).json({ error: "O'zgartiriladigan maydon yo'q" });
    values.push(uname);
    const r = await db.query(
      `update users set ${sets.join(", ")} where username = $${values.length}
       returning username, full_name, role, is_active, first_name, last_name, birth_date, phone, job_title, email, position`,
      values,
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Foydalanuvchi topilmadi" });
    res.json({ ok: true, user: r.rows[0] });
  } catch (e) {
    if (e.code === "23505") {
      return res.status(409).json({ error: "Bu email boshqa xodimga biriktirilgan" });
    }
    serverError(res, e, "PATCH /api/users/:username");
  }
});

// ── ADMINLAR (eski frontend bilan mos javob formati) ────────────────
app.get("/api/admins", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(
      `select username, role from users where role in ('super_admin','admin') order by role, username`,
    );
    res.json({
      superAdmins: r.rows.filter((u) => u.role === "super_admin").map((u) => u.username),
      dynamicAdmins: r.rows.filter((u) => u.role === "admin").map((u) => u.username),
    });
  } catch (e) {
    serverError(res, e, "GET /api/admins");
  }
});

app.post("/api/admins", auth, async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const uname = (req.body.username || "").toLowerCase().replace("@", "").trim();
    if (!uname) return res.status(400).json({ error: "username kiritilmadi" });
    const existing = await db.query(`select role, is_active, access_status from users where username = $1`, [uname]);
    if (!existing.rows[0]) {
      return res.status(404).json({
        error: "Bunday foydalanuvchi topilmadi. Avval uni /api/users orqali (yoki botga /start bosgach) ro'yxatga oling.",
      });
    }
    // Faqat Xodimlar ro'yxatidagi FAOL odam admin bo'ladi (D26,
    // 2026-11-11). Avval bloklangan yoki chiqarilgan odamni ham admin
    // qilish mumkin edi — qayta faollashganda u to'g'ridan-to'g'ri
    // Boshqaruvga kirib qolardi.
    if (!existing.rows[0].is_active || existing.rows[0].access_status !== "active") {
      return res.status(409).json({ error: `@${uname} bloklangan yoki chiqarilgan — avval Xodimlar bo'limida faollashtiring` });
    }
    if (existing.rows[0].role !== "employee") {
      return res.status(409).json({ error: "Allaqachon admin yoki super admin" });
    }
    await db.query(`update users set role = 'admin' where username = $1`, [uname]);
    const r = await db.query(`select username from users where role = 'admin' order by username`);
    res.json({ ok: true, admins: r.rows.map((x) => x.username) });
  } catch (e) {
    serverError(res, e, "POST /api/admins");
  }
});

app.delete("/api/admins/:username", auth, async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  try {
    const uname = req.params.username.toLowerCase().replace("@", "");
    await db.query(`update users set role = 'employee' where username = $1 and role = 'admin'`, [uname]);
    const r = await db.query(`select username from users where role = 'admin' order by username`);
    res.json({ ok: true, admins: r.rows.map((x) => x.username) });
  } catch (e) {
    serverError(res, e, "DELETE /api/admins/:username");
  }
});

// ── XODIMLAR (staff: montajchi / mobilograf / ...) ───────────────────
// users jadvalidan mustaqil — video oluvchi odam Telegram'ga kirmasa ham
// bu ro'yxatda bo'ladi. Post belgilanganda modal shu ro'yxatdan tanlaydi.
const STAFF_POSITIONS = [
  "montajchi",
  "mobilograf",
  "smm",
  "dizayner",
  "kopirayter",
  "boshqa",
];

// Telegram xabarlarida ko'rsatiladigan nom. Frontenddagi
// POSITION_LABELS bilan bir xil bo'lishi kerak.
// Loyiha ranglari — 0026 migratsiyasidagi palitra bilan AYNAN bir xil
// bo'lishi kerak, aks holda migratsiyadan keyin yaratilgan loyihalar
// boshqa to'plamdan rang olib, ekran ola-chalpoq bo'lib qolardi.
// `pg` `date` ustunini Date OBYEKTI qilib qaytaradi, shuning uchun
// `String(d).slice(0,10)` "Sun Oct 01" beradi. Mahalliy qismlardan
// yig'iladi: `toISOString()` vaqt mintaqasiga qarab kunni bir kunga
// surib yuborishi mumkin.
function isoDate(d) {
  if (!d) return null;
  if (!(d instanceof Date)) return String(d).slice(0, 10);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 24 rang (D13, 2026-11-12): avvalgi 12 tasi o'zgarmaydi (mavjud
// loyihalar ko'rinishi saqlanadi) + ularning to'qroq 12 jufti. Hammasida
// oq harf o'qiladi. Frontenddagi `PROJECT_PALETTE` bilan BIR XIL.
const PROJECT_COLORS = [
  "#0284c7", "#0d9488", "#d97706", "#db2777", "#7c3aed", "#65a30d",
  "#4f46e5", "#c2410c", "#0891b2", "#9333ea", "#15803d", "#475569",
  "#1d4ed8", "#0f766e", "#b45309", "#be185d", "#6d28d9", "#4d7c0f",
  "#3730a3", "#9a3412", "#0e7490", "#7e22ce", "#166534", "#334155",
];
function rangHsl(hex) {
  const n = parseInt(String(hex).replace("#", ""), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, l, s: d ? d / (1 - Math.abs(2 * l - 1)) : 0 };
}
// Ikki rang orasidagi masofa: ton farqi (0–180°), yorqinlik farqi va
// kulrang (to'yinmagan) rang uchun jarima. Soddalashtirilgan OKLCH
// o'rnida — natija bir xil tartibni beradi va har safar bir xil.
function rangMasofa(a, b) {
  const x = rangHsl(a), y = rangHsl(b);
  let dh = Math.abs(x.h - y.h);
  if (dh > 180) dh = 360 - dh;
  if (x.s < 0.2 || y.s < 0.2) dh = Math.max(dh, 90 * Math.abs(x.s - y.s));
  return dh + Math.abs(x.l - y.l) * 150;
}
// «Eng uzoq bo'sh rang» (D13): har bo'sh rang uchun band ranglargacha
// eng kichik masofa olinadi, shu masofasi eng katta bo'lgani tanlanadi.
// Hammasi band bo'lsa — eng kam ishlatilganlar orasidan xuddi shunday.
function rangTanla(bandRanglar) {
  const sanoq = {};
  bandRanglar.forEach((c) => (sanoq[String(c).toLowerCase()] = (sanoq[String(c).toLowerCase()] || 0) + 1));
  const eng = Math.min(...PROJECT_COLORS.map((c) => sanoq[c] || 0));
  const nomzod = PROJECT_COLORS.filter((c) => (sanoq[c] || 0) === eng);
  const band = Object.keys(sanoq);
  if (!band.length) return nomzod[0];
  let eng_yaxshi = nomzod[0], engMasofa = -1;
  nomzod.forEach((c) => {
    const m = Math.min(...band.map((b) => rangMasofa(c, b)));
    if (m > engMasofa) { engMasofa = m; eng_yaxshi = c; }
  });
  return eng_yaxshi;
}
// Yangi loyihaga rang. Arxivdagi loyiha band hisoblanmaydi (D13, 6-band).
// `soralgan` — formada qo'lda tanlangan rang (palitradan bo'lsa qabul).
async function pickProjectColor(soralgan) {
  const s = String(soralgan || "").toLowerCase();
  if (PROJECT_COLORS.includes(s)) return s;
  const r = await db.query(`select color from projects where is_active and color is not null`);
  return rangTanla(r.rows.map((x) => x.color));
}

const POSITION_LABEL_UZ = {
  montajchi: "Montajchi",
  mobilograf: "Mobilograf",
  smm: "SMM manager",
  dizayner: "Dizayner",
  kopirayter: "Kopirayter",
  boshqa: "Boshqa",
};

// Ro'yxatni HAR QANDAY tasdiqlangan foydalanuvchi o'qiy oladi — chunki
// oddiy xodim ham post belgilaganda modaldan tanlashi kerak.
app.get("/api/staff", auth, async (req, res) => {
  try {
    const r = await db.query(
      `select id, full_name, position, is_active from staff
       where is_active = true order by position, lower(full_name)`,
    );
    res.json({
      staff: r.rows.map((s) => ({
        id: s.id,
        fullName: s.full_name,
        position: s.position,
      })),
      positions: STAFF_POSITIONS,
    });
  } catch (e) {
    serverError(res, e, "GET /api/staff");
  }
});

app.post("/api/staff", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const fullName = titleCaseName(req.body.fullName || "");
    const position = String(req.body.position || "boshqa").trim().toLowerCase();
    if (!fullName) return res.status(400).json({ error: "Ism kiritilmadi" });
    if (fullName.length > 120) return res.status(400).json({ error: "Ism juda uzun" });
    if (!STAFF_POSITIONS.includes(position)) {
      return res.status(400).json({ error: "Noto'g'ri lavozim" });
    }
    const dup = await db.query(
      `select id from staff where lower(full_name) = lower($1) and position = $2 and is_active`,
      [fullName, position],
    );
    if (dup.rows[0]) return res.status(409).json({ error: "Bu xodim allaqachon bor" });
    const r = await db.query(
      `insert into staff (full_name, position) values ($1,$2) returning id, full_name, position`,
      [fullName, position],
    );
    res.json({
      ok: true,
      staff: { id: r.rows[0].id, fullName: r.rows[0].full_name, position: r.rows[0].position },
    });
  } catch (e) {
    serverError(res, e, "POST /api/staff");
  }
});

app.patch("/api/staff/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const cur = await db.query(`select * from staff where id = $1`, [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: "Xodim topilmadi" });
    const fullName =
      req.body.fullName !== undefined
        ? titleCaseName(req.body.fullName)
        : cur.rows[0].full_name;
    const position =
      req.body.position !== undefined
        ? String(req.body.position).trim().toLowerCase()
        : cur.rows[0].position;
    if (!fullName) return res.status(400).json({ error: "Ism bo'sh bo'lmasin" });
    if (!STAFF_POSITIONS.includes(position)) {
      return res.status(400).json({ error: "Noto'g'ri lavozim" });
    }
    await db.query(`update staff set full_name = $1, position = $2 where id = $3`, [
      fullName,
      position,
      req.params.id,
    ]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PATCH /api/staff/:id");
  }
});

// Yumshoq o'chirish — eski checklardagi bog'lanish saqlanib qoladi
app.delete("/api/staff/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    await db.query(`update staff set is_active = false where id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/staff/:id");
  }
});

// ── TABEL: oy davomida kim qaysi loyihada nima qilgan ────────────────
// Hisob-kitob (pul) YO'Q — faqat belgilanganlar ro'yxati va soni.
// ── TABEL ───────────────────────────────────────────────────────────
// Har bir post/stories bo'yicha "kim mas'ul edi" va "kim bajardi".
// Shu asosda xodimning oylik holati hisoblanadi.
//
// Model haqida: `checks` jadvalidagi qator faqat ish BAJARILGANDA
// mavjud (0018 migratsiyasidagi izohga qarang). Shuning uchun:
//   reja        = xodim mas'ul bo'lgan davrlarning post+stories maqsadi
//   o'zi        = assignee = performer bo'lgan yozuvlar
//   o'rniga     = assignee = xodim, performer boshqa
//   qo'shimcha  = performer = xodim, assignee boshqa
//   qolgan      = reja − (o'zi + o'rniga), manfiy bo'lsa 0
const { buildXlsx, STYLE: XLSX_STYLE } = require("./lib/xlsx");

// Server xatosi — mijozga umumiy xabar, batafsili faqat log'ga.
// Avval `e.message` to'g'ridan-to'g'ri javobga tushardi: Postgres
// xatolari jadval va ustun nomlarini oshkor qilardi.
function serverError(res, e, where, req) {
  console.error(`[${where}]`, e && e.stack ? e.stack : e);
  // Adminlarga xatoning haqiqiy sababini ham aytamiz. Umumiy "server
  // xatosi" xabari muammoni aynan tuzata oladigan odamdan ham
  // yashirib qo'yardi — sababni bilish uchun Vercel loglarini titish
  // kerak bo'lardi. Oddiy xodim baribir faqat qisqa xabarni ko'radi.
  const adminDetail =
    req && req.user && isAdminRole(req.user.role) && e
      ? [e.code, e.message].filter(Boolean).join(" · ")
      : null;
  // Jadval yo'qligi (42P01) deyarli har doim bitta narsani bildiradi:
  // migratsiya ishlatilmagan. Umumiy "server xatosi" o'rniga shuni
  // aytib qo'ygan ma'qul — aks holda sababini topish uchun loglarni
  // titish kerak bo'ladi.
  if (e && e.code === "42P01") {
    return res.status(503).json({
      error: "Baza yangilanmagan — `npm run db:migrate` ishlatilishi kerak.",
    });
  }
  res.status(500).json({
    error: "Server xatosi. Birozdan keyin qayta urinib ko'ring.",
    ...(adminDetail ? { detail: adminDetail } : {}),
  });
}

const TABEL_REASONS = { sick: "Kasallik", vacation: "Ta'til", urgent: "Shoshilinch", other: "Boshqa" };

function tabelMonthGuard(req, res) {
  const month = String(req.query.month || todayTashkent().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) {
    res.status(400).json({ error: "month formati: YYYY-MM" });
    return null;
  }
  return month;
}

// Berilgan oyga tegishli davrlar + har bir davrning mas'uli.
// Davr oyga `period_start` bo'yicha biriktiriladi (davr oy o'rtasidan
// boshlansa ham bitta oyga tegishli bo'ladi, ikki marta sanalmaydi).
const TABEL_CYCLES_SQL = `
  select pc.id as cycle_id, pc.project_id, pc.period_start, pc.period_end,
         pc.posts_target, pc.stories_target, pc.status,
         p.label as project_label, p.slug as project_slug,
         (select perm.user_id from permissions perm
           where perm.project_id = pc.project_id and perm.role = 'smm' limit 1) as assignee_id
    from project_cycles pc
    join projects p on p.id = pc.project_id
   where to_char(pc.period_start, 'YYYY-MM') = $1
`;

// ═══════════════════════════════════════════════════════════════════════
// TABEL — ROLLAR
//
// Reja har rol uchun boshqacha hisoblanadi, chunki baza ularni
// boshqacha yozadi:
//   • SMM      — barcha post va stories; bajaruvchi
//                `checks.performer_id`, mas'ul `checks.assignee_id`.
//   • Mobilograf/Montajor — syomka ham, montaj ham faqat POST va
//                "atmosferali" stories'da bo'ladi (gapirib beriladigan
//                stories'da bu ishlar yo'q). Shuning uchun reja —
//                shunday ishlar soni, bajarilgan — maydoni to'ldirilgani.
// Dizayner ataylab yo'q: u post/stories'ga umuman bog'lanmagan,
// vazifalar orqali ishlaydi.
//
// Ro'yxat bitta: `rule` ekranda rol tanlanganda ko'rsatiladi, shuning
// uchun qoida ta'rif bilan bir joyda turadi.
// ═══════════════════════════════════════════════════════════════════════
const TABEL_ROLES = [
  { key: "smm", label: "SMM manager", rule: "Reja: post + barcha stories" },
  { key: "mobilograf", label: "Mobilograf", rule: "Reja: post + atmosferali stories" },
  { key: "montajchi", label: "Montajor", rule: "Reja: post + atmosferali stories" },
  // 2026-11-28: dizayner tayyorlagan karusel/dizayn post (checks.post_kind
  // = 'design'). Bunday post mobilograf va montajorning rejasiga kirmaydi.
  { key: "dizayner", label: "Dizayner", rule: "Reja: dizayn postlar (karusel)" },
];
const TABEL_ROLE_KEYS = TABEL_ROLES.map((r) => r.key);

// ── Tabel eksporti ──────────────────────────────────────────────────
// Raqamlar ekrandagi bilan AYNAN bir xil bo'lishi shart, shuning
// uchun ikkalasi ham `buildTabelRaw` dan va bir xil formulalardan
// (TZ 2.4) foydalanadi. Hisobni ikki joyda yozish — ular sekin-asta
// bir-biridan uzoqlashishining eng ishonchli yo'li.
function tabelCalc(items, closed, elapsed, daysInMonth) {
  const n = (st) => items.filter((x) => x.status === st).length;
  const plan = items.length;
  const self = n("self"), subs = n("sub"), unk = n("unknown"), open = n("open");
  const done = self + subs + unk;
  const expected = Math.floor((plan * elapsed) / daysInMonth);
  const over = closed ? open : Math.max(0, Math.min(open, expected - done));
  return { plan, self, subs, unk, open, done, expected, over, up: open - over };
}

app.get("/api/tabel/export.xlsx", dlAuth("tabel"), async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const month = tabelMonthGuard(req, res);
  if (!month) return;
  try {
    if (month > todayTashkent().slice(0, 7)) {
      return res.status(400).json({ error: "Kelajakdagi oy tanlab bo'lmaydi" });
    }
    const raw = await buildTabelRaw(month);
    const S = XLSX_STYLE;
    const hdr = (t) => ({ v: t, s: S.HEADER });

    const [yy, mm] = month.split("-").map(Number);
    const daysInMonth = new Date(yy, mm, 0).getDate();
    const elapsed = raw.closed ? daysInMonth : Number(String(raw.today).slice(8, 10)) || 1;

    const projName = (id) => raw.projects.find((p) => p.id === id)?.name || id;
    const roleName = (k) => raw.roles.find((r) => r.key === k)?.label || k;
    const empName = (u) => raw.employees.find((e) => e.username === u)?.name || (u ? "@" + u : "");
    const REASONS = { sick: "Kasallik", vacation: "Ta'til", urgent: "Shoshilinch", other: "Boshqa" };
    const kechikLbl = raw.closed ? "Qilinmadi" : "Kechikkan";

    // ── 1-varaq: Jadval ──────────────────────────────────────────
    const jadval = [
      ["Loyiha", "Rol", "Rejadagi xodim", "Reja", "O'zi", "Zamena", "Kim yozilmagan",
       "Bajarildi", kechikLbl, "Qoldi", "Zamena qilganlar"].map(hdr),
    ];
    raw.cells.forEach((c) => {
      const m = tabelCalc(c.items, raw.closed, elapsed, daysInMonth);
      const kim = {};
      c.items.forEach((it) => {
        if (it.status !== "sub") return;
        kim[it.performer] = (kim[it.performer] || 0) + 1;
      });
      jadval.push([
        projName(c.project),
        roleName(c.role),
        c.assigned ? empName(c.assigned) : "Biriktirilmagan",
        m.plan, m.self, m.subs, m.unk, m.done,
        m.over > 0 ? { v: m.over, s: S.MISSING } : 0,
        m.up,
        Object.entries(kim).map(([u, n]) => `${empName(u)} x${n}`).join(", "),
      ]);
    });

    // ── 2-varaq: Zamenalar ───────────────────────────────────────
    const zamena = [
      ["Sana", "Loyiha", "Ish", "Rol", "Rejadagi xodim", "Bajargan xodim", "Sabab", "Izoh"].map(hdr),
    ];
    const tartib = raw.projects.map((p) => p.id);
    const subs = [];
    raw.cells.forEach((c) =>
      c.items.forEach((it) => {
        if (it.status === "sub") subs.push({ ...it, project: c.project, role: c.role });
      }),
    );
    subs
      .sort(
        (a, b) =>
          String(b.date || "").localeCompare(String(a.date || "")) ||
          tartib.indexOf(a.project) - tartib.indexOf(b.project),
      )
      .forEach((s) =>
        zamena.push([
          s.date || "",
          projName(s.project),
          s.label,
          roleName(s.role),
          empName(s.assigned),
          { v: empName(s.performer), s: S.OWN },
          REASONS[s.reason] || "Boshqa",
          s.note || "",
        ]),
      );

    // ── 3-varaq: Xodimlar ────────────────────────────────────────
    // To'lanadi = O'zi + O'rniga qildi. `unknown` hech kimga
    // yozilmaydi — ijrochisi noma'lum.
    const emp = new Map();
    const touch = (u, role) => {
      if (!u) return null;
      if (!emp.has(u)) emp.set(u, { u, role, plan: 0, self: 0, handed: 0, extra: 0 });
      const e = emp.get(u);
      if (role && !e.role) e.role = role;
      return e;
    };
    raw.cells.forEach((c) => {
      const m = tabelCalc(c.items, raw.closed, elapsed, daysInMonth);
      const e = touch(c.assigned, c.role);
      if (e) { e.plan += m.plan; e.self += m.self; e.handed += m.subs; }
      c.items.forEach((it) => {
        if (it.status !== "sub") return;
        const se = touch(it.performer, null);
        if (se) se.extra++;
      });
    });
    // Alohida ishlar — loyiha rejasidan tashqari, alohida ustun
    // (To'lanadi'ga qo'shilmaydi: ular loyiha oyligidan alohida).
    const alSoni = {};
    (raw.alohida || []).forEach((a) => {
      alSoni[a.username] = (alSoni[a.username] || 0) + 1;
      touch(a.username, a.rol);
    });
    const xodim = [
      ["Xodim", "Rol", "Reja", "O'zi", "Boshqa qildi", "O'rniga qildi", "To'lanadi", "Alohida ishlar"].map(hdr),
      ...[...emp.values()]
        .map((e) => ({ ...e, pay: e.self + e.extra, al: alSoni[e.u] || 0 }))
        .sort((a, b) => b.pay - a.pay || b.plan - a.plan || b.al - a.al)
        .map((e) => [
          empName(e.u), roleName(e.role), e.plan, e.self, e.handed,
          e.extra > 0 ? { v: e.extra, s: S.SUB } : 0,
          { v: e.pay, s: S.BOLD },
          e.al,
        ]),
    ];
    const FORMAT_NOMI = { reels: "Reels", karusel: "Karusel", dizayn: "Dizayn post" };
    const alohida = [
      ["Sana", "Buyurtmachi", "Mavzu", "Format", "Xodim", "Rol"].map(hdr),
      ...(raw.alohida || []).map((a) => [a.sana || "", a.buyurtmachi, a.mavzu, FORMAT_NOMI[a.format] || a.format, empName(a.username), roleName(a.rol)]),
    ];

    const buf = buildXlsx([
      { name: `Jadval ${month}`, widths: [24, 15, 20, 8, 8, 9, 15, 11, 12, 8, 34], rows: jadval },
      { name: "Zamenalar", widths: [12, 24, 14, 15, 20, 20, 13, 26], rows: zamena },
      { name: "Xodimlar", widths: [22, 15, 8, 8, 13, 14, 11, 14], rows: xodim },
      { name: "Alohida ishlar", widths: [12, 26, 34, 12, 22, 15], rows: alohida },
    ]);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="Tabel_${month}.xlsx"`);
    res.send(buf);
  } catch (e) {
    serverError(res, e, "GET /api/tabel/export.xlsx");
  }
});

// ═════════════════════════════════════════════════════════════════════
// TABEL (yangi) — XOM MA'LUMOT
// ═════════════════════════════════════════════════════════════════════
// Ekranda bir xil sonlar to'rt joyda ko'rsatiladi (xulosa kartalari,
// katak, filtr chiplari, o'ng panel) va ularning hammasi bitta
// formulalar to'plamidan chiqishi kerak. Shuning uchun server hisob
// qilmaydi — faqat XOM birliklarni beradi, hisob esa frontendda
// (`tb2Calc`) va eksportda (`tabelCalc`) bir xil formula bo'yicha
// yuritiladi.
//
// Identifikatorlar: loyiha `slug`, xodim `username` — butun ilovada
// shunday.

async function buildTabelRaw(month) {
  const today = todayTashkent();

  const cyclesR = await db.query(TABEL_CYCLES_SQL, [month]);
  const cycles = cyclesR.rows;
  const cycleIds = cycles.map((c) => c.cycle_id);
  const projectIds = [...new Set(cycles.map((c) => String(c.project_id)))];

  const [usersR, permsR, checksR, projR] = await Promise.all([
    db.query(
      `select id, username, first_name, last_name, full_name, position
         from users where access_status is distinct from 'removed'`,
    ),
    projectIds.length
      ? db.query(
          `select project_id, user_id, role from permissions
            where project_id = any($1::uuid[]) and role = any($2::text[])`,
          [projectIds, TABEL_ROLE_KEYS],
        )
      : { rows: [] },
    cycleIds.length
      ? db.query(
          `select cycle_id, type, seq_number, work_date, story_kind,
                  performer_id, assignee_id, substitution_reason, substitution_note,
                  videographer_user_id, mobilograf_assigned_id, mobilograf_reason, mobilograf_reason_note,
                  editor_user_id, montajchi_assigned_id, montajchi_reason, montajchi_reason_note,
                  post_kind, designer_user_id
             from checks where cycle_id = any($1::uuid[])`,
          [cycleIds],
        )
      : { rows: [] },
    projectIds.length
      ? db.query(`select id, slug, label, color from projects where id = any($1::uuid[])`, [projectIds])
      : { rows: [] },
  ]);

  const userById = new Map(usersR.rows.map((u) => [String(u.id), u]));
  const uname = (id) => userById.get(String(id))?.username || null;
  const projById = new Map(projR.rows.map((p) => [String(p.id), p]));

  // Katakdagi "rejadagi xodim" — BUGUNGI holat (TZ 2.2). Birlikning
  // o'z muhri esa alohida: pastda `assignedOf` bilan solishtiriladi.
  const permBy = new Map();
  permsR.rows.forEach((r) => {
    const k = `${r.project_id}:${r.role}`;
    if (!permBy.has(k)) permBy.set(k, String(r.user_id));
  });

  const byCycle = new Map();
  checksR.rows.forEach((ch) => {
    if (!byCycle.has(String(ch.cycle_id))) byCycle.set(String(ch.cycle_id), []);
    byCycle.get(String(ch.cycle_id)).push(ch);
  });

  // Rolga qarab: kim bajargan, kim rejada edi (MUHR), nega almashgan.
  const rolMaydoni = {
    smm: (ch) => ({ doer: ch.performer_id, assigned: ch.assignee_id,
                    reason: ch.substitution_reason, note: ch.substitution_note }),
    mobilograf: (ch) => ({ doer: ch.videographer_user_id, assigned: ch.mobilograf_assigned_id,
                           reason: ch.mobilograf_reason, note: ch.mobilograf_reason_note }),
    montajchi: (ch) => ({ doer: ch.editor_user_id, assigned: ch.montajchi_assigned_id,
                          reason: ch.montajchi_reason, note: ch.montajchi_reason_note }),
    // Dizaynerning belgilash paytidagi muhri saqlanmaydi — rejadagi
    // dizayner bugungi ruxsatlardan olinadi (`assignedNow`).
    dizayner: (ch, assignedNow) => ({ doer: ch.designer_user_id, assigned: assignedNow,
                                      reason: null, note: null }),
  };

  const cells = [];
  cycles.forEach((cyc) => {
    const pid = String(cyc.project_id);
    const proj = projById.get(pid);
    if (!proj) return;
    const marked = byCycle.get(String(cyc.cycle_id)) || [];
    const markedBy = new Map(marked.map((ch) => [`${ch.type}-${ch.seq_number}`, ch]));

    TABEL_ROLE_KEYS.forEach((role) => {
      const items = [];
      const push = (type, seq) => {
        const ch = markedBy.get(`${type}-${seq}`);
        const label = `${type === "k" ? "Post" : "Stories"} ${seq}`;
        if (!ch) {
          // Belgilanmagan post qaysi turda bo'lishi noma'lum — dizayner
          // rejasiga faqat belgilangan dizayn post kiradi.
          if (role === "dizayner") return;
          items.push({ label, type, seq, status: "open" });
          return;
        }
        // Mobilograf va montajchi gapirib beriladigan storiesda
        // umuman ishtirok etmaydi — bunday birlik ularning
        // rejasiga kirmaydi.
        if (role !== "smm" && type === "s" && ch.story_kind !== "atmospheric") return;
        // Dizayn post — faqat dizayner (va SMM) rejasida; video post va
        // stories dizayner rejasiga kirmaydi.
        const dizaynPost = type === "k" && ch.post_kind === "design";
        if ((role === "mobilograf" || role === "montajchi") && dizaynPost) return;
        if (role === "dizayner" && !dizaynPost) return;
        const f = rolMaydoni[role](ch, permBy.get(`${pid}:${role}`) || null);
        const doer = f.doer ? String(f.doer) : null;
        const asg = f.assigned ? String(f.assigned) : null;
        const status = !doer ? (role === "smm" ? "open" : "unknown") : asg && doer !== asg ? "sub" : "self";
        items.push({
          label, type, seq, status,
          performer: doer ? uname(doer) : null,
          assigned: asg ? uname(asg) : null,
          date: ch.work_date ? isoDate(ch.work_date) : null,
          reason: status === "sub" ? f.reason || null : null,
          note: status === "sub" ? f.note || null : null,
        });
      };

      // Qo'shimcha ish (rejadan ortiq seq) ham tabelga tushadi.
      const engKatta = (t) => marked.reduce((m, ch) => (ch.type === t ? Math.max(m, ch.seq_number) : m), 0);
      for (let i = 1; i <= Math.max(cyc.posts_target || 0, engKatta("k")); i++) push("k", i);
      for (let i = 1; i <= Math.max(cyc.stories_target || 0, engKatta("s")); i++) {
        // Belgilanmagan stories qaysi turda bo'lishi noma'lum,
        // shuning uchun u faqat SMM rejasiga kiradi.
        if (role !== "smm" && !markedBy.has(`s-${i}`)) continue;
        push("s", i);
      }

      // Dizayn posti yo'q loyihada dizayner qatori bo'sh — ko'rsatilmaydi.
      if (role === "dizayner" && !items.length) return;
      cells.push({
        project: proj.slug,
        role,
        assigned: uname(permBy.get(`${pid}:${role}`)) || null,
        items,
      });
    });
  });

  const person = (u) => {
    const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.full_name || u.username;
    const parts = name.split(/\s+/);
    return {
      username: u.username,
      name: parts.length > 1 ? `${parts[0]} ${parts[1][0].toUpperCase()}.` : name,
      fullName: name,
      initials: ((parts[0] || "?")[0] + (parts[1] ? parts[1][0] : "")).toUpperCase(),
      position: u.position || "boshqa",
    };
  };

  // Alohida buyurtmalar (egasi, 2026-12-17): loyiha reja/qolgan
  // hisobiga kirmaydi — xodim bo'yicha alohida ro'yxat. Oy — topshirilgan
  // (joylandi) kun, Toshkent vaqti. Kim qilgani — bosqich mas'ullaridan
  // (Ncoin bilan bir xil): syomka → mobilograf, montaj → montajchi,
  // dizayn → dizayner, topshirish → SMM (mas'uli bo'lmasa bosgan odam).
  const alR = await db.query(
    `select p.id, p.mavzu, p.format, p.buyurtmachi, p.masullar,
            to_char(p.joylandi_at at time zone 'Asia/Tashkent', 'YYYY-MM-DD') as sana,
            (select t.user_id from kontent_tarix t where t.post_id = p.id and t.tur = 'otdi' and t.bosqichga = 'joylandi'
              order by t.created_at desc limit 1) as topshirgan
       from kontent_posts p join projects pr on pr.id = p.project_id
      where pr.alohida and not p.bekor and p.bosqich = 'joylandi'
        and to_char(p.joylandi_at at time zone 'Asia/Tashkent', 'YYYY-MM') = $1
      order by p.joylandi_at`,
    [month],
  );
  const alohida = [];
  alR.rows.forEach((p) => {
    const video = p.format === "reels";
    const masul = (b) => (KP.yol(p.format).includes(b) ? KP.bosqichMasuli(p, b, {})?.userId || null : null);
    const qism = video ? [["mobilograf", masul("syomka")], ["montajchi", masul("montaj")]] : [["dizayner", masul("dizayn")]];
    qism.push(["smm", masul("joylandi") || p.topshirgan]);
    qism.forEach(([rol, id]) => {
      if (!id || !uname(id)) return;
      alohida.push({ username: uname(id), rol, sana: p.sana, buyurtmachi: p.buyurtmachi || "", mavzu: p.mavzu || "", format: p.format, postId: p.id });
    });
  });

  return {
    month,
    today,
    closed: month < today.slice(0, 7),
    projects: projR.rows.map((p) => ({ id: p.slug, name: p.label, color: p.color || null })),
    employees: usersR.rows.map(person),
    roles: TABEL_ROLES,
    cells,
    alohida,
  };
}

app.get("/api/tabel", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const month = tabelMonthGuard(req, res);
  if (!month) return;
  try {
    if (month > todayTashkent().slice(0, 7)) {
      return res.status(400).json({ error: "Kelajakdagi oy tanlab bo'lmaydi" });
    }
    res.json(await buildTabelRaw(month));
  } catch (e) {
    serverError(res, e, "GET /api/tabel", req);
  }
});

app.get("/api/worklog", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const month = String(req.query.month || todayTashkent().slice(0, 7));
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: "month formati: YYYY-MM" });
    }
    const from = `${month}-01`;
    const [y, m] = month.split("-").map(Number);
    const to = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`;

    const r = await db.query(
      `select c.type, c.seq_number, c.work_date,
              c.editor_id, c.videographer_id,
              e.full_name as editor_name,
              v.full_name as videographer_name,
              c.editor_user_id, c.videographer_user_id,
              coalesce(eu.full_name, eu.username) as editor_user_name,
              coalesce(vu.full_name, vu.username) as videographer_user_name,
              pr.label as project_label, pr.slug as project_slug
         from checks c
         join project_cycles pc on pc.id = c.cycle_id
         join projects pr       on pr.id = pc.project_id
         left join staff e      on e.id = c.editor_id
         left join staff v      on v.id = c.videographer_id
         left join users eu     on eu.id = c.editor_user_id
         left join users vu     on vu.id = c.videographer_user_id
        where c.work_date >= $1 and c.work_date < $2
        order by c.work_date desc, pr.label`,
      [from, to],
    );

    // Xodim bo'yicha guruhlash: montaj qilganlar va video olganlar
    // alohida. Eski (staff-based) va yangi (user-based) tanlovlar
    // parallel ustunlarda saqlanadi — bitta qatorda ikkalasidan biri
    // bo'ladi (staff — eski tarix, user — yangi checklar), shu sabab
    // staff ustuni bo'lsa o'sha, bo'lmasa user ustuni ishlatiladi.
    const group = (staffIdField, staffNameField, userIdField, userNameField) => {
      const map = new Map();
      r.rows.forEach((row) => {
        const staffId = row[staffIdField];
        const userId = row[userIdField];
        const key = staffId ? `s:${staffId}` : userId ? `u:${userId}` : null;
        if (!key) return;
        if (!map.has(key)) {
          map.set(key, {
            staffId: staffId || null,
            userId: userId || null,
            name: staffId ? row[staffNameField] : row[userNameField],
            count: 0,
            items: [],
          });
        }
        const g = map.get(key);
        g.count++;
        g.items.push({
          project: row.project_label,
          projectSlug: row.project_slug,
          type: row.type,
          seqNumber: row.seq_number,
          workDate: row.work_date,
        });
      });
      return [...map.values()].sort((a, b) => b.count - a.count);
    };

    res.json({
      month,
      editors: group("editor_id", "editor_name", "editor_user_id", "editor_user_name"),
      videographers: group("videographer_id", "videographer_name", "videographer_user_id", "videographer_user_name"),
      totalMarked: r.rows.length,
    });
  } catch (e) {
    serverError(res, e, "GET /api/worklog");
  }
});

// ── RUXSATLAR ────────────────────────────────────────────────────────
app.get("/api/permissions", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(
      `select u.username, pr.slug
       from permissions p
       join users u on u.id = p.user_id
       join projects pr on pr.id = p.project_id
       order by u.username`,
    );
    const out = {};
    r.rows.forEach((row) => {
      if (!out[row.username]) out[row.username] = [];
      out[row.username].push(row.slug);
    });
    res.json(out);
  } catch (e) {
    serverError(res, e, "GET /api/permissions");
  }
});

// Faqat payload'da kelgan username'lar uchun to'liq sinxronlash — boshqa
// userlarning ruxsatlariga tegilmaydi (eski "butun obyektni almashtirish"
// xulq-atvoridan ataylab xavfsizroq variant, chunki endi userlar ro'yxati
// dinamik).
app.put("/api/permissions", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const payload = req.body || {};
    // Har bir user uchun eski ruxsatlar bilan yangi ro'yxat SOLISHTIRILADI
    // — faqat farq (olib tashlanganlar o'chiriladi, yangi qo'shilganlar
    // insert qilinadi). O'ZGARMAGAN juftliklarga TEGILMAYDI — muhim,
    // chunki permissions.role (loyiha-ichidagi rol) shu qatorda saqlanadi;
    // avvalgi "har safar hammasini o'chirib qayta yozish" xulq-atvori
    // bo'lganida, bitta loyihani yoqib/o'chirish o'sha userning BOSHQA
    // barcha loyihalaridagi rolini ham 0'lab qo'yardi.
    const toNotify = [];
    await db.withTransaction(async (client) => {
      for (const uname of Object.keys(payload)) {
        const ur = await client.query(`select id from users where username = $1`, [uname]);
        if (!ur.rows[0]) continue;
        const userId = ur.rows[0].id;
        const slugs = Array.isArray(payload[uname]) ? payload[uname] : [];

        const oldR = await client.query(`select project_id from permissions where user_id = $1`, [userId]);
        const oldSet = new Set(oldR.rows.map((r) => r.project_id));

        const pr =
          slugs.length > 0
            ? await client.query(`select id, label from projects where slug = any($1::text[])`, [slugs])
            : { rows: [] };
        const newIds = new Set(pr.rows.map((p) => p.id));

        const toRemove = [...oldSet].filter((id) => !newIds.has(id));
        if (toRemove.length) {
          await client.query(`delete from permissions where user_id = $1 and project_id = any($2::uuid[])`, [
            userId,
            toRemove,
          ]);
        }
        for (const proj of pr.rows) {
          if (oldSet.has(proj.id)) continue; // allaqachon biriktirilgan — roli (bo'lsa) saqlanib qoladi
          await client.query(
            `insert into permissions (user_id, project_id, role)
               values ($1, $2, coalesce((select position from users where id = $1), 'boshqa'))
             on conflict do nothing`,
            [userId, proj.id],
          );
          if (uname !== req.user.username) {
            toNotify.push({ assigneeUserId: userId, projectLabel: proj.label });
          }
        }
      }
    });
    // Bildirishnomalar tranzaksiya yopilgandan KEYIN, lekin javob
    // qaytarishdan OLDIN kutiladi — notify.js'dagi "serverless cold-cut"
    // falsafasi bilan bir xil (javob ketgach funksiya to'xtatilishi
    // mumkin, shuning uchun orqada qoldirilmaydi).
    await Promise.allSettled(
      toNotify.map((n) => notifyProjectAssigned(db, { ...n, actorUsername: req.user.username })),
    );
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PUT /api/permissions");
  }
});

// ── LOYIHA-ICHIDAGI ROL (permissions.role) ───────────────────────────
// Xodim loyihaga ruxsat berilgandan KEYIN, o'sha loyihadagi rolini
// (SMM menejer, montajchi, mobilograf, ...) belgilash uchun — post/
// stories mukofoti (Ncoin) shu rolga qarab kimga necha coin berishni
// aniqlaydi (masalan loyihaning SMM menejeri har post uchun +1 oladi).
app.get("/api/permissions/roles", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(
      `select u.username, pr.slug, p.role
       from permissions p
       join users u on u.id = p.user_id
       join projects pr on pr.id = p.project_id
       where p.role is not null`,
    );
    const out = {};
    r.rows.forEach((row) => {
      (out[row.username] ||= {})[row.slug] = row.role;
    });
    res.json({ roles: out });
  } catch (e) {
    serverError(res, e, "GET /api/permissions/roles");
  }
});

app.patch("/api/permissions/role", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { username, projectSlug, role } = req.body;
    if (role !== null && role !== undefined && !STAFF_POSITIONS.includes(role)) {
      return res.status(400).json({ error: "Noto'g'ri rol" });
    }
    const ur = await db.query(`select id from users where username = $1`, [
      String(username || "").toLowerCase(),
    ]);
    if (!ur.rows[0]) return res.status(404).json({ error: "Foydalanuvchi topilmadi" });
    const pr = await db.query(`select id from projects where slug = $1`, [projectSlug]);
    if (!pr.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
    const r = await db.query(
      `update permissions set role = $1 where user_id = $2 and project_id = $3 returning user_id`,
      [role || null, ur.rows[0].id, pr.rows[0].id],
    );
    if (!r.rows[0]) return res.status(400).json({ error: "Avval loyihaga ruxsat bering" });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PATCH /api/permissions/role");
  }
});

// ═════════════════════════════════════════════════════════════════════
// RUXSATLAR TAXTASI (yangi ekran)
// ═════════════════════════════════════════════════════════════════════
// Eski `PUT /api/permissions` xodimning BUTUN ro'yxatini yuborardi va
// server farqni hisoblardi. Yangi ekranda har amal bitta qatorga
// tegadi, shuning uchun nuqtali endpointlar: qo'shish, rolni
// o'zgartirish, chiqarish, SMM almashtirish, qaytarish.
//
// Eski endpoint o'chirilmadi — boshqa joyda ishlatilsa buzilmasin.
//
// Identifikatorlar: loyiha `slug`, xodim `username`. Butun ilovada
// shunday, uuid frontendga umuman chiqmaydi.

const PERM_ROLES = STAFF_POSITIONS; // montajchi, mobilograf, smm, ...

async function permProjectId(slug) {
  const r = await db.query(`select id from projects where slug = $1`, [slug]);
  return r.rows[0]?.id || null;
}
// Admin ham loyihaga biriktirilishi mumkin — `role = 'employee'`
// sharti ataylab yo'q. Sabab `board` izohida.
async function permUserId(username) {
  const r = await db.query(
    `select id from users where username = $1 and is_active and access_status <> 'removed'`,
    [String(username || "").toLowerCase()],
  );
  return r.rows[0]?.id || null;
}

// ── GET /api/permissions/board — ekranning butun ma'lumoti ──────────
// Bitta so'rov: loyihalar + jamoasi + xodimlar ro'yxati. Ekran ikki
// ko'rinishda (Loyihalar / Xodimlar) bir xil ma'lumotni ishlatadi,
// shuning uchun ularni ajratishdan foyda yo'q.
app.get("/api/permissions/board", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const [projR, userR, permR] = await Promise.all([
      db.query(
        // Faqat vazifa uchun yorliqlarga ruxsat berilmaydi (0043).
        `select id, slug, label, color from projects
          where is_active = true and not task_only order by created_at, id`,
      ),
      // Adminlar ham kiradi. Ularga ruxsat kerak emas (baribir hamma
      // loyihani ko'radi), lekin ROL kerak: loyihaning SMM'i — o'sha
      // loyihaning mas'uli, ya'ni Tabelda "rejani kim bajarishi kerak
      // edi" degan savolning javobi, va Ncoin ham shu bo'yicha
      // taqsimlanadi. Admin ham qaysidir loyihada SMM bo'lishi mumkin,
      // avval buni interfeysdan ifodalab bo'lmasdi.
      db.query(
        `select id, username, first_name, last_name, full_name, job_title, position, avatar_url,
                (role <> 'employee') as is_admin
           from users
          where is_active and access_status <> 'removed'
          order by (role <> 'employee'), coalesce(first_name, full_name, username)`,
      ),
      db.query(`select user_id, project_id, role from permissions`),
    ]);

    const userByPk = new Map(userR.rows.map((u) => [String(u.id), u]));
    const projByPk = new Map(projR.rows.map((p) => [String(p.id), p]));

    const members = {};
    const countByUser = {};
    permR.rows.forEach((row) => {
      const u = userByPk.get(String(row.user_id));
      const p = projByPk.get(String(row.project_id));
      // Admin yoki o'chirilgan xodimning qatori taxtada ko'rsatilmaydi
      // (ular bu ekranda boshqarilmaydi), lekin bazada qolaveradi.
      if (!u || !p) return;
      (members[p.slug] ||= []).push({ username: u.username, role: row.role });
      countByUser[u.username] = (countByUser[u.username] || 0) + 1;
    });

    res.json({
      projects: projR.rows.map((p) => ({
        id: p.slug,
        label: p.label,
        color: p.color || "#0284c7",
        members: members[p.slug] || [],
      })),
      users: userR.rows.map((u) => ({
        username: u.username,
        name: u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : u.full_name || u.username,
        jobTitle: u.job_title || "",
        position: u.position || "boshqa",
        avatarUrl: u.avatar_url || null,
        isAdmin: !!u.is_admin,
        projectCount: countByUser[u.username] || 0,
      })),
      roles: PERM_ROLES,
    });
  } catch (e) {
    serverError(res, e, "GET /api/permissions/board", req);
  }
});

// Loyihadagi hozirgi SMM (bo'lsa) — konfliktni oldindan aniqlash uchun.
async function permCurrentSmm(projectId) {
  const r = await db.query(
    `select u.username, u.first_name, u.last_name, u.full_name
       from permissions p join users u on u.id = p.user_id
      where p.project_id = $1 and p.role = 'smm' limit 1`,
    [projectId],
  );
  const u = r.rows[0];
  if (!u) return null;
  return {
    username: u.username,
    name: u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : u.full_name || u.username,
  };
}

// ── POST /api/permissions — bir yoki bir nechta xodim qo'shish ──────
// `items`: [{ username, role }]. Rol berilmasa xodimning lavozimi
// olinadi.
//
// SMM konflikti bo'lsa HECH NARSA saqlanmaydi (409) — yarmi qo'shilib,
// yarmi qolib ketgan holat eng chalkash variant bo'lardi. Frontend
// konfliktli odamni ajratib, qolganlarini qayta yuboradi.
app.post("/api/permissions", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const slug = req.body.project_id;
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!slug || !items.length) return res.status(400).json({ error: "project_id va items kerak" });

    const projectId = await permProjectId(slug);
    if (!projectId) return res.status(404).json({ error: "Loyiha topilmadi" });

    const hozirgiSmm = await permCurrentSmm(projectId);
    const tayyor = [];
    for (const it of items) {
      const userId = await permUserId(it.username);
      if (!userId) return res.status(404).json({ error: `@${it.username} topilmadi` });
      const ur = await db.query(`select position from users where id = $1`, [userId]);
      const role = it.role || ur.rows[0]?.position || "boshqa";
      if (!PERM_ROLES.includes(role)) return res.status(400).json({ error: "Noto'g'ri rol" });
      if (role === "smm" && hozirgiSmm && hozirgiSmm.username !== it.username) {
        return res.status(409).json({
          code: "SMM_EXISTS",
          error: "Loyihada allaqachon SMM bor",
          current: hozirgiSmm,
          username: it.username,
        });
      }
      tayyor.push({ userId, username: it.username, role });
    }

    const qoshilgan = [];
    await db.withTransaction(async (client) => {
      for (const t of tayyor) {
        const r = await client.query(
          `insert into permissions (user_id, project_id, role) values ($1,$2,$3)
             on conflict (user_id, project_id) do update set role = excluded.role
           returning (xmax = 0) as yangi`,
          [t.userId, projectId, t.role],
        );
        if (r.rows[0]?.yangi) qoshilgan.push(t);
      }
    });

    res.status(201).json({
      ok: true,
      added: qoshilgan.map((t) => ({ username: t.username, role: t.role })),
    });
  } catch (e) {
    // Ikki admin bir vaqtda SMM qo'ysa — indeks ushlaydi.
    if (e.code === "23505") {
      return res.status(409).json({ code: "SMM_EXISTS", error: "Loyihada allaqachon SMM bor" });
    }
    serverError(res, e, "POST /api/permissions", req);
  }
});

// ── PATCH /api/permissions — rolni o'zgartirish ─────────────────────
app.patch("/api/permissions", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { project_id: slug, username, role } = req.body;
    if (!PERM_ROLES.includes(role)) return res.status(400).json({ error: "Noto'g'ri rol" });
    const projectId = await permProjectId(slug);
    if (!projectId) return res.status(404).json({ error: "Loyiha topilmadi" });
    const userId = await permUserId(username);
    if (!userId) return res.status(404).json({ error: "Xodim topilmadi" });

    if (role === "smm") {
      const hozirgi = await permCurrentSmm(projectId);
      if (hozirgi && hozirgi.username !== String(username).toLowerCase()) {
        return res.status(409).json({
          code: "SMM_EXISTS", error: "Loyihada allaqachon SMM bor", current: hozirgi, username,
        });
      }
    }

    const r = await db.query(
      `update permissions set role = $1 where user_id = $2 and project_id = $3 returning role`,
      [role, userId, projectId],
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Biriktirma topilmadi" });
    res.json({ ok: true, role });
  } catch (e) {
    if (e.code === "23505") {
      return res.status(409).json({ code: "SMM_EXISTS", error: "Loyihada allaqachon SMM bor" });
    }
    serverError(res, e, "PATCH /api/permissions", req);
  }
});

// ── DELETE /api/permissions — loyihadan chiqarish ───────────────────
// O'chgan qator ROLI bilan qaytariladi: "Qaytarish" aynan shu rolni
// tiklaydi, aks holda xodim boshqa rol bilan qaytib qolardi.
app.delete("/api/permissions", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const slug = req.query.project_id;
    const username = req.query.username;
    const projectId = await permProjectId(slug);
    if (!projectId) return res.status(404).json({ error: "Loyiha topilmadi" });
    const userId = await permUserId(username);
    if (!userId) return res.status(404).json({ error: "Xodim topilmadi" });
    const r = await db.query(
      `delete from permissions where user_id = $1 and project_id = $2 returning role`,
      [userId, projectId],
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Biriktirma topilmadi" });
    res.json({ ok: true, removed: { project_id: slug, username, role: r.rows[0].role } });
  } catch (e) {
    serverError(res, e, "DELETE /api/permissions", req);
  }
});

// ── POST /api/permissions/swap-smm — SMM almashtirish ───────────────
// Bitta tranzaksiyada: eski SMM loyihadan chiqadi, yangisi SMM bo'lib
// qo'shiladi (yoki roli SMM ga o'zgaradi). Ikki alohida so'rov bilan
// qilinsa, oraliqda loyiha SMM'siz qolardi va unique indeks tartibga
// qarab xato berishi mumkin edi.
app.post("/api/permissions/swap-smm", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const slug = req.body.project_id;
    const yangiUsername = String(req.body.new_username || "").toLowerCase();
    const projectId = await permProjectId(slug);
    if (!projectId) return res.status(404).json({ error: "Loyiha topilmadi" });
    const yangiId = await permUserId(yangiUsername);
    if (!yangiId) return res.status(404).json({ error: "Xodim topilmadi" });

    let natija;
    await db.withTransaction(async (client) => {
      const eskiR = await client.query(
        `select p.user_id, u.username from permissions p join users u on u.id = p.user_id
          where p.project_id = $1 and p.role = 'smm' limit 1`,
        [projectId],
      );
      const eski = eskiR.rows[0];
      // Eski SMM avval O'CHIRILADI — unique indeks ikkinchi SMM'ni
      // bir lahzaga ham ko'tarmaydi.
      if (eski) {
        await client.query(`delete from permissions where user_id = $1 and project_id = $2`,
          [eski.user_id, projectId]);
      }
      const oldingiR = await client.query(
        `select role from permissions where user_id = $1 and project_id = $2`, [yangiId, projectId]);
      await client.query(
        `insert into permissions (user_id, project_id, role) values ($1,$2,'smm')
           on conflict (user_id, project_id) do update set role = 'smm'`,
        [yangiId, projectId],
      );
      natija = {
        removed: eski ? { project_id: slug, username: eski.username, role: "smm" } : null,
        set: { project_id: slug, username: yangiUsername, role: "smm" },
        // Qaytarish uchun: yangi xodim avval loyihada bo'lganmi va
        // qaysi rolda.
        previous: oldingiR.rows[0] ? { username: yangiUsername, role: oldingiR.rows[0].role } : null,
      };
    });
    res.json({ ok: true, ...natija });
  } catch (e) {
    serverError(res, e, "POST /api/permissions/swap-smm", req);
  }
});

// ── POST /api/permissions/restore — "Qaytarish" ─────────────────────
// Frontend oxirgi amalning TESKARISINI yuboradi. Idempotent: qayta
// yuborilsa ham xato bermaydi, chunki tugma ikki marta bosilishi yoki
// so'rov takrorlanishi mumkin.
//
// O'chirish AVVAL bajariladi: SMM qaytarilayotganda uning o'rnini
// egallagan xodim avval chiqib ketishi kerak, aks holda unique indeks
// to'sib qo'yardi.
app.post("/api/permissions/restore", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const ochir = Array.isArray(req.body.delete) ? req.body.delete : [];
    const qoy = Array.isArray(req.body.upsert) ? req.body.upsert : [];
    await db.withTransaction(async (client) => {
      for (const d of ochir) {
        const pid = await permProjectId(d.project_id);
        const uid = await permUserId(d.username);
        if (!pid || !uid) continue;
        await client.query(`delete from permissions where user_id = $1 and project_id = $2`, [uid, pid]);
      }
      for (const u of qoy) {
        const pid = await permProjectId(u.project_id);
        const uid = await permUserId(u.username);
        if (!pid || !uid) continue;
        const role = PERM_ROLES.includes(u.role) ? u.role : "boshqa";
        await client.query(
          `insert into permissions (user_id, project_id, role) values ($1,$2,$3)
             on conflict (user_id, project_id) do update set role = excluded.role`,
          [uid, pid, role],
        );
      }
    });
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "23505") {
      return res.status(409).json({ code: "SMM_EXISTS", error: "Loyihada allaqachon SMM bor" });
    }
    serverError(res, e, "POST /api/permissions/restore", req);
  }
});

// ── POST /api/permissions/notify — kechiktirilgan Telegram xabari ───
// TZ "xabar 7 soniya kechiktirib yuborilsin, shu vaqtda Qaytarish
// bosilsa bekor bo'lsin" deydi. Serverda kutish mumkin emas: Vercel
// funksiyasi javob bergach to'xtatiladi, ya'ni kutilgan xabar
// umuman ketmay qolishi mumkin.
//
// Shuning uchun kutish FRONTENDDA: "Qaytarish" oynasi yopilgach
// (hech kim bosmasa) shu endpoint chaqiriladi. Natija bir xil,
// ishonchliligi esa yuqori.
app.post("/api/permissions/notify", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const slug = req.body.project_id;
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const pr = await db.query(`select id, label from projects where slug = $1`, [slug]);
    const project = pr.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });

    const yuborildi = [];
    for (const it of items) {
      const uname = String(it.username || "").toLowerCase();
      if (uname === req.user.username) continue; // o'ziga xabar yubormaydi
      // Xabar faqat biriktirma HAQIQATAN turgan bo'lsa ketadi — shu
      // oraliqda admin fikridan qaytgan bo'lishi mumkin.
      const chk = await db.query(
        `select p.role, u.id, u.telegram_chat_id from permissions p
           join users u on u.id = p.user_id
          where u.username = $1 and p.project_id = $2`,
        [uname, project.id],
      );
      const row = chk.rows[0];
      if (!row || !row.telegram_chat_id) continue;
      await sendMsg(
        db, row.telegram_chat_id,
        `📁 <b>Sizga @${req.user.username} tomonidan «${escHtmlTg(project.label)}» loyihasiga ruxsat berildi.</b>\nRolingiz: ${POSITION_LABEL_UZ[row.role] || row.role}`,
        { replyMarkup: appOpenButton() },
      );
      yuborildi.push(uname);
    }
    res.json({ ok: true, sent: yuborildi });
  } catch (e) {
    serverError(res, e, "POST /api/permissions/notify", req);
  }
});


app.post("/api/announcements", auth, async (req, res) => {
  if (!requireSuperAdmin(req, res)) return;
  const message = String(req.body.message || "").trim();
  if (!message) return res.status(400).json({ error: "Xabar matni kerak" });
  if (message.length > 4000) return res.status(400).json({ error: "Xabar 4000 belgidan oshmasin" });
  if (!process.env.BOT_TOKEN) return res.status(500).json({ error: "BOT_TOKEN yo'q" });

  // `usernames` berilsa — faqat o'sha xodimlarga (ENV admin ro'yxati
  // bu holatda qo'shilmaydi, chunki tanlov ANIQ shu odamlar deb
  // bildirilgan). Berilmasa — eski xatti-harakat: barcha faol
  // foydalanuvchi + ENV admin ro'yxati.
  const usernames = Array.isArray(req.body.usernames)
    ? req.body.usernames.map((u) => String(u).toLowerCase().replace("@", "")).filter(Boolean)
    : null;

  const escapeHtml = (value) => value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
  const text = `📣 <b>@${escapeHtml(req.user.username)} e’loni</b>\n\n${escapeHtml(message)}`;
  const replyMarkup = appOpenButton();

  // Ilova ichida ham (D29) — Telegram'i bo'lmagan faol xodimga ham.
  {
    const ichR = await db.query(
      usernames && usernames.length
        ? `select id from users where is_active and id <> $1 and username = any($2::text[])`
        : `select id from users where is_active and id <> $1`,
      usernames && usernames.length ? [req.user.id, usernames] : [req.user.id],
    );
    await yozBildirishnoma(db, ichR.rows.map((u) => u.id), {
      type: "elon",
      title: `@${req.user.username} e'loni`,
      body: message.slice(0, 1000),
    });
  }

  let recipients; // Map<chatId, username|null>
  if (usernames && usernames.length) {
    const usersR = await db.query(
      `select username, telegram_chat_id from users
       where is_active and telegram_chat_id is not null and id <> $1 and username = any($2::text[])`,
      [req.user.id, usernames],
    );
    recipients = new Map(usersR.rows.map((u) => [String(u.telegram_chat_id), u.username]));
  } else {
    const envIds = (process.env.ADMIN_CHAT_IDS || process.env.ALL_CHAT_IDS || "")
      .replace(/[\'\"]/g, "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id) && id !== String(req.user.telegram_chat_id || ""));
    const usersR = await db.query(
      `select username, telegram_chat_id from users
       where is_active and telegram_chat_id is not null and id <> $1`,
      [req.user.id],
    );
    recipients = new Map(envIds.map((chatId) => [chatId, null]));
    usersR.rows.forEach((user) => recipients.set(String(user.telegram_chat_id), user.username));
  }

  const results = await Promise.all(
    [...recipients].map(async ([chatId, username]) => ({
      chatId,
      username,
      result: await sendMsg(db, chatId, text, { replyMarkup }),
    })),
  );
  res.json({ ok: true, total: results.length, sent: results.filter(({ result }) => result.ok).length });
});

// ── LOYIHALAR + JORIY DAVR (eski /api/months + /api/state o'rnini bosadi) ─
// Bitta chaqiriqda: ko'rish huquqi bor barcha loyihalar, har birining
// joriy davri (avtomatik rollover bilan), belgilangan checklar va
// qarz(lar) haqida ma'lumot.
// Jamoa faolligi — oxirgi 28 kun bo'yicha KUNLIK yig'ma (butun jamoa).
// Mavjud /api/activity-stats faqat bitta xodimniki (done_by bo'yicha
// filtrlaydi), shu sabab alohida endpoint. Hisobga post/stories
// belgilashlari va bajarilgan vazifalar kiradi.
// Ro'yxatni cheklangan parallellik bilan qayta ishlaydi. Chegara
// ulanishlar havzasi hajmiga teng (lib/db.js: max 3) — undan ko'p
// qilishning ma'nosi yo'q, ortiqchasi baribir navbatda turadi.
// Natija tartibi kirish tartibi bilan bir xil qoladi.
async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

// ── FAOLLIK (jamoa va xodim) ──────────────────────────────────────────
// Bitta so'rov bilan butun oyning xom ma'lumoti beriladi: har bir ish —
// chiqqan post, chiqqan stories yoki "Bajarildi" bo'lgan vazifa.
// Hafta/kun/xodim bo'yicha hisob-kitobni front o'zi qiladi — shunda
// filtr almashtirilganda qayta so'rov kerak bo'lmaydi.
//
// Taqqoslash uchun O'TGAN OY ham shu ro'yxatga kiradi (oy boshidagi
// haftaning oldingi haftasi ham o'sha yerda bo'ladi), front esa
// sanaga qarab ajratadi.
//
// Muhim: ish uni HAQIQATDA bajargan xodimga yoziladi. Bundan tashqari
// postga hissa qo'shganlar — montaj qilgan va videoni olgan xodim ham
// o'sha ishning ishtirokchisi hisoblanadi (ularning faolligi ham
// o'sib boradi). Shuning uchun `users` — ishtirokchilar ro'yxati,
// `performer` esa ishni kimning rejasiga yozilishini bildiradi.
function monthBounds(year, mon) {
  const pad = (n) => String(n).padStart(2, "0");
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return { start: `${year}-${pad(mon)}-01`, end: `${year}-${pad(mon)}-${pad(last)}` };
}
app.get("/api/activity", auth, async (req, res) => {
  try {
    // Kim ko'radi (Faollik grafigi TZ, 2-bo'lim; 2026-11-11): xodim
    // faqat o'zini, admin — hammani. Avval server har kimga butun
    // jamoaning ishini qaytarardi, cheklov faqat ekranda edi.
    // Xodim `?user=<o'z username>` bilan so'raydi, javob unga toraytiriladi.
    const isAdm = isAdminRole(req.user.role);
    const menUser = String(req.user.username || "").toLowerCase();
    const soralgan = String(req.query.user || "").toLowerCase().replace("@", "");
    if (!isAdm && soralgan !== menUser) {
      return res.status(403).json({ error: "Faqat o'z faolligingizni ko'ra olasiz", code: "ACTIVITY_SELF_ONLY" });
    }
    const today = todayTashkent();
    const m = /^(\d{4})-(\d{1,2})$/.exec(String(req.query.month || ""));
    const year = m ? Number(m[1]) : Number(today.slice(0, 4));
    const mon = m ? Number(m[2]) : Number(today.slice(5, 7));
    if (!(year >= 2020 && year <= 2100 && mon >= 1 && mon <= 12)) {
      return res.status(400).json({ error: "Noto'g'ri oy" });
    }
    const cur = monthBounds(year, mon);
    const prev = monthBounds(mon === 1 ? year - 1 : year, mon === 1 ? 12 : mon - 1);
    // Oy boshidagi hafta o'tgan oyda boshlanishi mumkin, shuning uchun
    // o'tgan oy to'liq olinadi — qo'shimcha so'rov kerak bo'lmaydi.
    const from = prev.start;
    // Oyning oxirgi haftasi keyingi oyga chiqib ketishi mumkin —
    // kalendarning o'sha kataklari ham to'ldirilishi kerak.
    const toD = new Date(`${cur.end}T00:00:00Z`);
    toD.setUTCDate(toD.getUTCDate() + 7);
    const to = toD.toISOString().slice(0, 10);
    const KUN = `coalesce(c.work_date, (c.done_at at time zone 'utc' at time zone 'Asia/Tashkent')::date)`;

    const [checksR, tasksR, plansR, usersR] = await Promise.all([
      db.query(
        `select to_char(${KUN}, 'YYYY-MM-DD') as day,
                c.type,
                c.done_at,
                p.slug as project_slug,
                p.label as project_label,
                pu.username as performer,
                eu.username as editor,
                vu.username as videographer,
                c.story_kind,
                asu.username as assignee,
                mau.username as mob_assigned,
                mou.username as mon_assigned
           from checks c
           join project_cycles pc on pc.id = c.cycle_id
           join projects p on p.id = pc.project_id
           left join users pu on pu.id = coalesce(c.performer_id, c.done_by)
           left join users eu on eu.id = c.editor_user_id
           left join users vu on vu.id = c.videographer_user_id
           left join users asu on asu.id = c.assignee_id
           left join users mau on mau.id = c.mobilograf_assigned_id
           left join users mou on mou.id = c.montajchi_assigned_id
          where ${KUN} between $1::date and $2::date`,
        [from, to],
      ),
      db.query(
        `select to_char((t.completed_at at time zone 'utc' at time zone 'Asia/Tashkent')::date, 'YYYY-MM-DD') as day,
                t.completed_at as done_at,
                p.slug as project_slug,
                p.label as project_label,
                coalesce(array_agg(u.username order by ta.position)
                         filter (where u.username is not null), '{}') as users
           from tasks t
           left join projects p on p.id = t.project_id
           left join task_assignees ta on ta.task_id = t.id
           left join users u on u.id = ta.user_id
          where t.status = 'done' and t.completed_at is not null
            and (t.completed_at at time zone 'utc' at time zone 'Asia/Tashkent')::date
                between $1::date and $2::date
          group by t.id, p.slug, p.label`,
        [from, to],
      ),
      // Oylik reja — shu oyga tegishli davrlardagi post + stories
      // maqsadi. Bir oyga bir nechta davr tushsa, ular qo'shiladi.
      db.query(
        `select p.slug, p.label,
                sum(pc.posts_target + pc.stories_target)::int as plan,
                sum(pc.posts_target)::int as posts_plan,
                (select coalesce(json_agg(json_build_object('role', pm.role, 'username', u.username)), '[]'::json)
                   from permissions pm
                   join users u on u.id = pm.user_id
                  where pm.project_id = p.id and pm.role in ('smm','mobilograf','montajchi')) as team,
                (select u.username
                   from permissions pm
                   join users u on u.id = pm.user_id
                  where pm.project_id = p.id and pm.role = 'smm'
                  limit 1) as smm
           from project_cycles pc
           join projects p on p.id = pc.project_id
          where pc.period_start <= $2::date and pc.period_end >= $1::date
          group by p.id, p.slug, p.label`,
        [cur.start, cur.end],
      ),
      db.query(
        `select username, first_name, last_name, full_name, job_title, avatar_url
           from users
          where is_active and access_status is distinct from 'removed'
          order by username`,
      ),
    ]);

    const items = [];
    for (const r of checksR.rows) {
      // Ishtirokchilar: chiqargan xodim + montaj qilgan + video olgan.
      // Takrorlanmasin — bitta odam ikki rolda bo'lishi mumkin.
      const users = [...new Set([r.performer, r.editor, r.videographer].filter(Boolean))];
      // Zamena — belgilash paytida muhrlangan rejadagi xodim bilan
      // haqiqiy bajaruvchi farq qilsa (F10, 2026-11-11). Avval
      // Faollik «X o'rniga»ni taxmin qilardi: xodim SMM bo'lmagan har
      // loyihada «SMM o'rniga» deb chiqardi.
      const zamena = [];
      if (r.assignee && r.performer && r.assignee !== r.performer) zamena.push({ user: r.performer, for: r.assignee });
      if (r.mob_assigned && r.videographer && r.mob_assigned !== r.videographer) zamena.push({ user: r.videographer, for: r.mob_assigned });
      if (r.mon_assigned && r.editor && r.mon_assigned !== r.editor) zamena.push({ user: r.editor, for: r.mon_assigned });
      items.push({
        day: r.day,
        kind: r.type === "k" ? "post" : "story",
        project: r.project_slug ? { slug: r.project_slug, label: r.project_label } : null,
        performer: r.performer || null,
        editor: r.editor || null,
        videographer: r.videographer || null,
        storyKind: r.story_kind || null,
        zamena,
        users,
        at: r.done_at,
      });
    }
    for (const r of tasksR.rows) {
      const users = r.users || [];
      items.push({
        day: r.day,
        kind: "task",
        project: r.project_slug ? { slug: r.project_slug, label: r.project_label } : null,
        performer: users[0] || null,
        users,
        at: r.done_at,
      });
    }
    items.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));

    if (!isAdm) {
      const meniki = (x) => (x.users || []).some((u) => String(u).toLowerCase() === menUser);
      const qoldi = items.filter(meniki);
      items.length = 0;
      items.push(...qoldi);
      const mening = new Set(qoldi.map((x) => x.project && x.project.slug).filter(Boolean));
      plansR.rows = plansR.rows.filter(
        (r) => mening.has(r.slug) || (r.team || []).some((t) => String(t.username).toLowerCase() === menUser),
      );
      usersR.rows = usersR.rows.filter((u) => String(u.username).toLowerCase() === menUser);
    }

    res.json({
      month: `${year}-${String(mon).padStart(2, "0")}`,
      today,
      range: { from, to },
      items,
      projects: plansR.rows.map((r) => ({
        slug: r.slug,
        label: r.label,
        plan: r.plan || 0,
        postsPlan: r.posts_plan || 0,
        smm: r.smm || null,
        team: r.team || [],
      })),
      users: usersR.rows.map((u) => ({
        username: u.username,
        name: u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : u.full_name || u.username,
        jobTitle: u.job_title || null,
        avatarUrl: u.avatar_url || null,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/activity");
  }
});

app.get("/api/team-activity", auth, async (req, res) => {
  // Jamoa faolligi kartasi — faqat admin (Faollik grafigi TZ; 2026-11-11).
  if (!requireAdmin(req, res)) return;
  try {
    const end = todayTashkent();
    const r = await db.query(
      `with days as (
         select generate_series($1::date - 27, $1::date, interval '1 day')::date as day
       ),
       checks_by_day as (
         select coalesce(work_date, (done_at at time zone 'utc' at time zone 'Asia/Tashkent')::date) as day,
                count(*)::int as n
         from checks
         where coalesce(work_date, (done_at at time zone 'utc' at time zone 'Asia/Tashkent')::date)
               between $1::date - 27 and $1::date
         group by 1
       ),
       tasks_by_day as (
         select (completed_at at time zone 'utc' at time zone 'Asia/Tashkent')::date as day,
                count(*)::int as n
         from tasks
         where status = 'done' and completed_at is not null
           and (completed_at at time zone 'utc' at time zone 'Asia/Tashkent')::date
               between $1::date - 27 and $1::date
         group by 1
       )
       select to_char(d.day, 'YYYY-MM-DD') as date,
              (coalesce(c.n, 0) + coalesce(t.n, 0))::int as count
       from days d
       left join checks_by_day c on c.day = d.day
       left join tasks_by_day t on t.day = d.day
       order by d.day`,
      [end],
    );
    const days = r.rows;
    res.json({ days, todayCount: days.length ? days[days.length - 1].count : 0 });
  } catch (e) {
    serverError(res, e, "GET /api/team-activity");
  }
});

// ═══════════════════════════════════════════════════════════════════════
// KALENDAR («Nasaf Tracker · Umumiy kalendar» TZ v1.0)
// ═══════════════════════════════════════════════════════════════════════
// Ko'rishni hamma ko'radi (TZ 2-bo'lim), o'zgartirishni esa faqat
// rejani YARATGAN odam yoki admin. Tekshiruv shu yerda, backendda —
// frontend tugmani yashirgani yetarli emas.

const EV_SELECT = `
  select e.*,
         ou.username as o_username, ou.first_name as o_first, ou.last_name as o_last,
         ou.full_name as o_full, ou.color as o_color,
         p.slug as p_slug, p.label as p_label
    from events e
    join users ou on ou.id = e.owner_id
    left join projects p on p.id = e.project_id`;

function evCanEdit(req, row) {
  return String(row.created_by) === String(req.user.id) || isAdminRole(req.user.role);
}
function evOwner(row) {
  return userBrief({
    id: row.owner_id, username: row.o_username, first_name: row.o_first,
    last_name: row.o_last, full_name: row.o_full, color: row.o_color,
  });
}
function evProject(row) {
  // Ilovaning qolgan qismi loyihani SLUG bilan tanaydi (/api/projects
  // ham `id` sifatida slug qaytaradi), shuning uchun bu yerda ham
  // slug beriladi — aks holda tahrirlashda loyiha tanlanmay qolardi.
  return row.project_id
    ? { id: row.p_slug, slug: row.p_slug, label: row.p_label, uuid: row.project_id }
    : null;
}

// Frontend loyihani slug bilan yuboradi, `events.project_id` esa uuid.
// Shu yerda almashtiriladi; tanimagan slug — loyihasiz reja (rejani
// butunlay rad etishdan ko'ra shunisi afzal).
const EV_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function evProjectId(raw) {
  if (!raw) return null;
  const val = String(raw).trim();
  if (!val) return null;
  if (EV_UUID.test(val)) return val;
  const r = await db.query(`select id from projects where slug = $1`, [val]);
  return r.rows[0] ? r.rows[0].id : null;
}

// Rejadagi ishtirokchilar — bir nechta reja uchun bitta so'rovda.
async function evParticipants(eventIds) {
  if (!eventIds.length) return {};
  const r = await db.query(
    `select ep.event_id, ep.status, u.id, u.username, u.first_name, u.last_name, u.full_name, u.color
       from event_participants ep
       join users u on u.id = ep.user_id
      where ep.event_id = any($1::uuid[])
      order by u.first_name nulls last, u.username`,
    [eventIds],
  );
  const out = {};
  r.rows.forEach((row) => {
    (out[row.event_id] = out[row.event_id] || []).push({ ...userBrief(row), status: row.status });
  });
  return out;
}

// Bitta nusxaning istisnolari (alohida o'zgartirilgan/bekor qilingan)
async function evExceptions(eventIds) {
  if (!eventIds.length) return {};
  const r = await db.query(
    `select event_id, original_start, is_cancelled, override_json
       from event_exceptions where event_id = any($1::uuid[])`,
    [eventIds],
  );
  const out = {};
  r.rows.forEach((row) => {
    const key = `${row.event_id}|${new Date(row.original_start).toISOString()}`;
    out[key] = row;
  });
  return out;
}

// Eslatmalar navbatini qayta quradi. Yuborilganlariga tegilmaydi —
// aks holda vaqt o'zgarganda bir eslatma ikki marta ketardi.
// Faqat yaqin 60 kun uchun quriladi; cron undan keyingisini davom
// ettiradi (cheksiz seriya uchun navbatni to'ldirib yubormaslik kerak).
const EV_REMINDER_HORIZON_DAYS = 60;
async function evRescheduleReminders(eventId) {
  const r = await db.query(`select * from events where id = $1 and deleted_at is null`, [eventId]);
  const ev = r.rows[0];
  await db.query(`delete from event_reminders where event_id = $1 and sent_at is null`, [eventId]);
  if (!ev || ev.remind_before == null) return;

  const pr = await db.query(
    `select user_id from event_participants where event_id = $1 and status = 'going'`,
    [eventId],
  );
  const userIds = pr.rows.map((x) => x.user_id);
  if (!userIds.length) return;

  const hozir = new Date();
  const oxiri = new Date(hozir.getTime() + EV_REMINDER_HORIZON_DAYS * 86400000);
  const nusxalar = expandOccurrences(ev, hozir, oxiri, 200);
  const qatorlar = [];
  nusxalar.forEach((occ) => {
    const sendAt = new Date(occ.getTime() - ev.remind_before * 60000);
    if (sendAt.getTime() <= hozir.getTime()) return; // vaqti o'tib ketgan
    userIds.forEach((uid) => qatorlar.push([eventId, uid, occ.toISOString(), sendAt.toISOString()]));
  });
  if (!qatorlar.length) return;

  const values = qatorlar
    .map((_, i) => `($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`)
    .join(",");
  await db.query(
    `insert into event_reminders (event_id, user_id, occurrence_start, send_at)
     values ${values}
     on conflict (event_id, user_id, occurrence_start) do update set send_at = excluded.send_at`,
    qatorlar.flat(),
  );
}

// ── Telegram xabarlari ───────────────────────────────────────────────
const EV_WD = ["Ya", "Du", "Se", "Ch", "Pa", "Ju", "Sh"];
const EV_MON = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul",
  "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
function evFmtRange(startIso, endIso, allDay) {
  const s = new Date(new Date(startIso).getTime() + 5 * 3600000);
  const e = new Date(new Date(endIso).getTime() + 5 * 3600000);
  const kun = `${EV_WD[s.getUTCDay()]}, ${s.getUTCDate()}-${EV_MON[s.getUTCMonth()]}`;
  if (allDay) return `${kun} · butun kun`;
  const t = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${kun} · ${t(s)}–${t(e)}`;
}
async function evNotify(eventId, userIds, text) {
  if (!userIds.length) return;
  // Ilova ichida (D29): taklif, o'zgarish, bekor qilish, chiqarish.
  await yozBildirishnoma(db, userIds, { type: "kalendar", html: text, entityType: "event", entityId: eventId });
  if (!process.env.BOT_TOKEN) return;
  const r = await db.query(
    `select telegram_chat_id from users where id = any($1::uuid[]) and telegram_chat_id is not null`,
    [userIds],
  );
  const markup = appOpenButton(`?openEvent=${eventId}`);
  await Promise.allSettled(r.rows.map((u) => sendMsg(db, u.telegram_chat_id, text, { replyMarkup: markup })));
}

// ── Kiruvchi ma'lumotni tekshirish ───────────────────────────────────
const EV_LIMITS = { title: 120, place: 200, note: 400 };
function evValidate(b) {
  const title = String(b.title || "").trim();
  if (title.length < 2) return { error: "Nom kamida 2 belgi bo'lishi kerak" };
  if (title.length > EV_LIMITS.title) {
    return { error: `Nom ${EV_LIMITS.title} belgidan oshmasligi kerak (hozir ${title.length})` };
  }
  const place = b.place == null ? "" : String(b.place);
  if (place.length > EV_LIMITS.place) {
    return { error: `Joy ${EV_LIMITS.place} belgidan oshmasligi kerak (hozir ${place.length})` };
  }
  const note = b.note == null ? "" : String(b.note);
  if (note.length > EV_LIMITS.note) {
    return { error: `Izoh ${EV_LIMITS.note} belgidan oshmasligi kerak (hozir ${note.length})` };
  }
  const start = new Date(b.start_at);
  const end = new Date(b.end_at);
  if (isNaN(start) || isNaN(end)) return { error: "Sana noto'g'ri" };
  if (end.getTime() <= start.getTime()) return { error: "Tugash vaqti boshlanishdan keyin bo'lishi kerak" };
  const ids = Array.isArray(b.participants) ? b.participants.filter(Boolean) : [];
  if (!ids.length) return { error: "Kamida bitta xodim tanlanishi kerak" };
  const rrule = b.rrule ? String(b.rrule) : null;
  if (rrule && !isSupportedRrule(rrule)) return { error: "Takrorlanish qoidasi noto'g'ri" };
  const remind = b.remind_before == null || b.remind_before === "" ? null : Number(b.remind_before);
  if (remind != null && (!Number.isFinite(remind) || remind < 0 || remind > 10080)) {
    return { error: "Eslatma vaqti noto'g'ri" };
  }
  return {
    title,
    start_at: start.toISOString(),
    end_at: end.toISOString(),
    all_day: !!b.all_day,
    rrule,
    rrule_until: b.rrule_until ? new Date(b.rrule_until).toISOString() : null,
    is_team: !!b.is_team,
    project_id: b.project_id || null,
    place: place.trim() ? place : null,
    note: note.trim() ? note : null,
    remind_before: remind,
    participants: ids,
  };
}


// ── Email taklifnomasi ───────────────────────────────────────────────
// Xodim pochtasini kiritgan bo'lsa, reja uning shaxsiy kalendariga
// (Gmail, Apple Mail) taklifnoma sifatida tushadi — hech narsa
// sozlamaydi. Pochtasi yo'q xodim avvalgidek faqat Telegram xabarini
// oladi; taklifnoma qo'shimcha imkoniyat, majburiy emas.
const MAIL_FROM_EMAIL = (MAIL_FROM.match(/<([^>]+)>/) || [null, MAIL_FROM])[1].trim();

function evFmtWhen(ev) {
  return evFmtRange(ev.start_at, ev.end_at, ev.all_day);
}

async function evSendInvites(eventId, method) {
  if (!mailReady()) return;
  const r = await db.query(`${EV_SELECT} where e.id = $1`, [eventId]);
  const ev = r.rows[0];
  if (!ev) return;

  // Faqat qatnashadiganlar va faqat pochtasi borlar.
  const pr = await db.query(
    `select u.email, u.username, u.first_name, u.last_name, u.full_name
       from event_participants ep join users u on u.id = ep.user_id
      where ep.event_id = $1 and ep.status = 'going'
        and u.email is not null and u.is_active`,
    [eventId],
  );
  const attendees = pr.rows.map((u) => ({
    email: u.email,
    name: u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : u.full_name || u.username,
  }));
  if (!attendees.length) return;

  const link = await eventDeepLink(ev.id);
  const ics = buildInvite({
    ev,
    organizer: { name: "Nasaf Tracker", email: MAIL_FROM_EMAIL },
    attendees,
    method,
    sequence: ev.sequence || 0,
    link,
    domain: "nasafdigital.uz",
  });

  const bekor = method === "CANCEL";
  const sarlavha = bekor ? `Bekor qilindi: ${ev.title}` : ev.title;
  const joy = ev.place ? `\n📍 ${ev.place}` : "";
  const matn = bekor
    ? `«${ev.title}» rejasi bekor qilindi.\n${evFmtWhen(ev)}`
    : `${ev.title}\n${evFmtWhen(ev)}${joy}\n\nTrackerda ochish: ${link}`;
  const html = bekor
    ? `<p><b>${escHtmlMail(ev.title)}</b> rejasi bekor qilindi.</p><p>${escHtmlMail(evFmtWhen(ev))}</p>`
    : `<p><b>${escHtmlMail(ev.title)}</b></p>
       <p>${escHtmlMail(evFmtWhen(ev))}${ev.place ? `<br>📍 ${escHtmlMail(ev.place)}` : ""}</p>
       ${ev.note ? `<p>${escHtmlMail(ev.note).replace(/\n/g, "<br>")}</p>` : ""}
       <p><a href="${link}">Trackerda ochish</a></p>`;

  await sendMail(db, {
    to: attendees.map((a) => a.email),
    subject: sarlavha,
    text: matn,
    html,
    ics,
    filename: bekor ? "bekor.ics" : "reja.ics",
  });
}

// Pochta matnidagi HTML uchun — api.js da `escHtml` yo'q.
function escHtmlMail(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ── GET /api/events — davrdagi rejalar, nusxalarga yoyilgan ──────────
app.get("/api/events", auth, async (req, res) => {
  try {
    const from = new Date(req.query.from || Date.now() - 7 * 86400000);
    const to = new Date(req.query.to || Date.now() + 30 * 86400000);
    if (isNaN(from) || isNaN(to) || to <= from) return res.status(400).json({ error: "Davr noto'g'ri" });
    // Juda keng so'rovni cheklaymiz — bir martada eng ko'pi 1 yil.
    if (to.getTime() - from.getTime() > 400 * 86400000) {
      return res.status(400).json({ error: "Davr juda uzun" });
    }

    // Takrorlanmaydiganlar davr bilan kesishgani bo'yicha, takrorlanuvchilar
    // esa butunicha olinadi (seriya oldinroq boshlangan bo'lishi mumkin) —
    // keyin yoyilib, davrga tushgani qoladi.
    const r = await db.query(
      `${EV_SELECT}
        where e.deleted_at is null
          and (
            (e.rrule is null and e.start_at < $2 and e.end_at > $1)
            or (e.rrule is not null and e.start_at < $2
                and (e.rrule_until is null or e.rrule_until > $1))
          )
        order by e.start_at`,
      [from.toISOString(), to.toISOString()],
    );
    const ids = r.rows.map((x) => x.id);
    const [parts, excs] = await Promise.all([evParticipants(ids), evExceptions(ids)]);

    // Xodim filtri: egasi yoki ishtirokchisi tanlanganlar ichida bo'lsa.
    const filter = String(req.query.users || "").trim();
    const wanted = filter ? new Set(filter.split(",").map((s) => s.trim()).filter(Boolean)) : null;

    const items = [];
    r.rows.forEach((row) => {
      const ps = parts[row.id] || [];
      if (wanted) {
        const mos = String(row.owner_id) === String(req.query.__never)
          || wanted.has(String(row.owner_id))
          || ps.some((p) => wanted.has(String(p.id)));
        if (!mos) return;
      }
      const canEdit = evCanEdit(req, row);
      const owner = evOwner(row);
      const project = evProject(row);
      expandOccurrences(row, from, to).forEach((occ) => {
        const exc = excs[`${row.id}|${occ.toISOString()}`];
        if (exc && exc.is_cancelled) return;
        items.push(shapeOccurrence(row, occ, { participants: ps, owner, project, canEdit, exception: exc }));
      });
    });
    items.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    // Asosiy yo'l — har daqiqalik soat (pastdagi /reminders/tick). Bu
    // yerdagisi zaxira: soat to'xtab qolsa, kalendar ochilganda navbat
    // baribir suriladi.
    //
    // Javobdan OLDIN bajariladi. Avval keyin edi — Vercel javob
    // ketgach funksiyani muzlatadi va ish yarmida qolardi: eslatma
    // "yuborildi" deb belgilanar, lekin Telegram'ga umuman ketmasdi.
    // Odatda hech narsa yuborilmaydi va bu bitta tez so'rov, xolos.
    await evSendDueReminders().catch((err) => console.error("[eslatma navbati]", err.message));
    res.json({ items });
  } catch (e) {
    serverError(res, e, "GET /api/events", req);
  }
});

// ── GET /api/events/conflicts — bandlik tekshiruvi ───────────────────
// TZ 8-bo'lim: ogohlantiradi, lekin saqlashni to'smaydi.
app.get("/api/events/conflicts", auth, async (req, res) => {
  try {
    const users = String(req.query.users || "").split(",").map((s) => s.trim()).filter(Boolean);
    const start = new Date(req.query.start);
    const end = new Date(req.query.end);
    if (!users.length || isNaN(start) || isNaN(end) || end <= start) return res.json({ items: [] });
    const exclude = req.query.exclude || null;

    // Takrorlanuvchilar ham tekshiriladi, shuning uchun oraliq atrofidagi
    // hammasi olinadi va yoyiladi.
    const r = await db.query(
      `${EV_SELECT}
        where e.deleted_at is null
          and ($3::uuid is null or e.id <> $3)
          and (
            (e.rrule is null and e.start_at < $2 and e.end_at > $1)
            or (e.rrule is not null and e.start_at < $2
                and (e.rrule_until is null or e.rrule_until > $1))
          )`,
      [start.toISOString(), end.toISOString(), exclude],
    );
    const ids = r.rows.map((x) => x.id);
    const [parts, excs] = await Promise.all([evParticipants(ids), evExceptions(ids)]);
    const want = new Set(users);

    const items = [];
    r.rows.forEach((row) => {
      const ps = parts[row.id] || [];
      const band = ps.filter((p) => p.status === "going" && want.has(String(p.id)));
      if (!band.length) return;
      expandOccurrences(row, start, end).forEach((occ) => {
        const exc = excs[`${row.id}|${occ.toISOString()}`];
        if (exc && exc.is_cancelled) return;
        const sh = shapeOccurrence(row, occ, {
          participants: ps, owner: evOwner(row), project: evProject(row),
          canEdit: false, exception: exc,
        });
        if (new Date(sh.start) >= end || new Date(sh.end) <= start) return;
        band.forEach((u) => items.push({
          user: { id: u.id, name: u.name },
          event: { id: sh.id, title: sh.title, start: sh.start, end: sh.end, project: sh.project },
        }));
      });
    });
    res.json({ items: items.slice(0, 20) });
  } catch (e) {
    serverError(res, e, "GET /api/events/conflicts", req);
  }
});

// ── GET /api/events/search — nom, joy, loyiha, xodim bo'yicha ────────
app.get("/api/events/search", auth, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json({ items: [] });
    // TZ 9-bo'lim: ±6 oy oralig'ida qidiriladi.
    const from = new Date(Date.now() - 183 * 86400000);
    const to = new Date(Date.now() + 183 * 86400000);
    const like = `%${q}%`;
    const r = await db.query(
      `${EV_SELECT}
        where e.deleted_at is null
          and (e.title ilike $1 or e.place ilike $1 or p.label ilike $1
               or exists (
                 select 1 from event_participants ep join users u on u.id = ep.user_id
                  where ep.event_id = e.id
                    and (u.first_name ilike $1 or u.last_name ilike $1
                         or u.full_name ilike $1 or u.username ilike $1)
               ))
        order by e.start_at
        limit 60`,
      [like],
    );
    const ids = r.rows.map((x) => x.id);
    const [parts, excs] = await Promise.all([evParticipants(ids), evExceptions(ids)]);
    const items = [];
    r.rows.forEach((row) => {
      const ps = parts[row.id] || [];
      expandOccurrences(row, from, to, 20).forEach((occ) => {
        const exc = excs[`${row.id}|${occ.toISOString()}`];
        if (exc && exc.is_cancelled) return;
        items.push(shapeOccurrence(row, occ, {
          participants: ps, owner: evOwner(row), project: evProject(row),
          canEdit: evCanEdit(req, row), exception: exc,
        }));
      });
    });
    // Yaqin kelajak birinchi: bugundan keyingilar oldinga, keyin o'tmish.
    const hozir = Date.now();
    items.sort((a, b) => {
      const ak = new Date(a.start).getTime() >= hozir ? 0 : 1;
      const bk = new Date(b.start).getTime() >= hozir ? 0 : 1;
      if (ak !== bk) return ak - bk;
      return ak === 0 ? new Date(a.start) - new Date(b.start) : new Date(b.start) - new Date(a.start);
    });
    res.json({ items: items.slice(0, 40) });
  } catch (e) {
    serverError(res, e, "GET /api/events/search", req);
  }
});

// ── GET /api/events/:id ──────────────────────────────────────────────
app.get("/api/events/:id", auth, async (req, res) => {
  try {
    const r = await db.query(`${EV_SELECT} where e.id = $1`, [req.params.id]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: "Reja topilmadi" });
    if (row.deleted_at) return res.status(410).json({ error: "Bu reja o'chirilgan" });
    const parts = await evParticipants([row.id]);
    res.json(shapeOccurrence(row, new Date(row.start_at), {
      participants: parts[row.id] || [], owner: evOwner(row), project: evProject(row),
      canEdit: evCanEdit(req, row), exception: null,
    }));
  } catch (e) {
    serverError(res, e, "GET /api/events/:id", req);
  }
});

// ── POST /api/events ─────────────────────────────────────────────────
app.post("/api/events", auth, async (req, res) => {
  try {
    const v = evValidate(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error });
    // «Hammasi» uchun reja — faqat admin (TZ 2-bo'lim).
    if (v.is_team && !isAdminRole(req.user.role)) {
      return res.status(403).json({ error: "«Hammasi» uchun rejani faqat admin yarata oladi" });
    }
    // Birinchi tanlangan xodim — reja egasi, blok rangi shundan.
    const ownerId = v.participants[0];
    const projectId = await evProjectId(v.project_id);
    const ins = await db.query(
      `insert into events (title, start_at, end_at, all_day, rrule, rrule_until, is_team,
                           owner_id, project_id, place, note, remind_before, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [v.title, v.start_at, v.end_at, v.all_day, v.rrule, v.rrule_until, v.is_team,
        ownerId, projectId, v.place, v.note, v.remind_before, req.user.id],
    );
    const id = ins.rows[0].id;
    const vals = v.participants.map((_, i) => `($1, $${i + 2}, 'going')`).join(",");
    await db.query(
      `insert into event_participants (event_id, user_id, status) values ${vals}
       on conflict do nothing`,
      [id, ...v.participants],
    );
    // Reja allaqachon saqlandi. Eslatma navbati yoki Telegram xabari
    // ishlamasa — buni jurnalga yozamiz, lekin so'rovni yiqitmaymiz:
    // aks holda foydalanuvchi "saqlanmadi" deb o'ylab, bir xil rejani
    // qayta-qayta yuborardi.
    const boshqalar = v.participants.filter((u) => String(u) !== String(req.user.id));
    const joyLine = v.place ? `\n📍 ${v.place}` : "";
    await Promise.allSettled([
      evRescheduleReminders(id),
      evSendInvites(id, "REQUEST"),
      evNotify(id, boshqalar,
        `📅 <b>Yangi reja:</b> ${escHtmlTg(v.title)}\n${evFmtRange(v.start_at, v.end_at, v.all_day)}${joyLine}\nQo'shdi: @${req.user.username}`),
    ]).then((r) => r.forEach((x) => x.status === "rejected" && console.error("[reja yaratildi, yon ish xato]", x.reason)));

    const r = await db.query(`${EV_SELECT} where e.id = $1`, [id]);
    const parts = await evParticipants([id]);
    res.status(201).json(shapeOccurrence(r.rows[0], new Date(r.rows[0].start_at), {
      participants: parts[id] || [], owner: evOwner(r.rows[0]), project: evProject(r.rows[0]),
      canEdit: true, exception: null,
    }));
  } catch (e) {
    serverError(res, e, "POST /api/events", req);
  }
});

// ── PATCH /api/events/:id ────────────────────────────────────────────
// scope: all (default) | one | following. Takrorlanuvchi rejada
// «faqat shu nusxa» istisno sifatida saqlanadi, «shu va keyingilari»
// esa eski seriyani shu sanada tugatib, yangisini ochadi.
app.patch("/api/events/:id", auth, async (req, res) => {
  try {
    const cur = await db.query(`select * from events where id = $1 and deleted_at is null`, [req.params.id]);
    const ev = cur.rows[0];
    if (!ev) return res.status(404).json({ error: "Reja topilmadi" });
    if (!evCanEdit(req, ev)) return res.status(403).json({ error: "Bu rejani faqat egasi yoki admin o'zgartiradi" });

    const v = evValidate({ ...req.body, participants: req.body.participants || [req.user.id] });
    if (v.error) return res.status(400).json({ error: v.error });
    if (v.is_team && !isAdminRole(req.user.role)) {
      return res.status(403).json({ error: "«Hammasi» uchun rejani faqat admin belgilaydi" });
    }

    const scope = ev.rrule ? String(req.query.scope || "all") : "all";
    const occ = req.query.occurrence ? new Date(req.query.occurrence) : null;

    if (scope === "one" && occ && !isNaN(occ)) {
      await db.query(
        `insert into event_exceptions (event_id, original_start, is_cancelled, override_json)
         values ($1,$2,false,$3)
         on conflict (event_id, original_start)
         do update set is_cancelled = false, override_json = excluded.override_json`,
        [ev.id, occ.toISOString(), JSON.stringify({
          title: v.title, start_at: v.start_at, end_at: v.end_at, place: v.place, note: v.note,
        })],
      );
      return res.json({ ok: true, scope: "one" });
    }

    if (scope === "following" && occ && !isNaN(occ)) {
      // Eski seriya shu nusxadan oldin tugaydi.
      await db.query(`update events set rrule_until = $2, updated_at = now() where id = $1`,
        [ev.id, new Date(occ.getTime() - 60000).toISOString()]);
      const ownerId = v.participants[0];
      const projectId = await evProjectId(v.project_id);
      const ins = await db.query(
        `insert into events (title, start_at, end_at, all_day, rrule, rrule_until, is_team,
                             owner_id, project_id, place, note, remind_before, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
        [v.title, v.start_at, v.end_at, v.all_day, v.rrule, v.rrule_until, v.is_team,
          ownerId, projectId, v.place, v.note, v.remind_before, req.user.id],
      );
      const yangiId = ins.rows[0].id;
      const vals = v.participants.map((_, i) => `($1, $${i + 2}, 'going')`).join(",");
      await db.query(`insert into event_participants (event_id, user_id, status) values ${vals} on conflict do nothing`,
        [yangiId, ...v.participants]);
      await Promise.all([evRescheduleReminders(ev.id), evRescheduleReminders(yangiId)]);
      return res.json({ ok: true, scope: "following", id: yangiId });
    }

    const ownerId = v.participants[0];
    const projectId = await evProjectId(v.project_id);
    await db.query(
      `update events set title=$2, start_at=$3, end_at=$4, all_day=$5, rrule=$6, rrule_until=$7,
              is_team=$8, owner_id=$9, project_id=$10, place=$11, note=$12, remind_before=$13,
              updated_at = now()
        where id = $1`,
      [ev.id, v.title, v.start_at, v.end_at, v.all_day, v.rrule, v.rrule_until, v.is_team,
        ownerId, projectId, v.place, v.note, v.remind_before],
    );
    // Ishtirokchilar ro'yxatini almashtiramiz, lekin kim qo'shilgani va
    // kim chiqarilganini bilish uchun avvalgisini saqlab qolamiz.
    const oldR = await db.query(`select user_id from event_participants where event_id = $1`, [ev.id]);
    const eski = new Set(oldR.rows.map((x) => String(x.user_id)));
    const yangi = new Set(v.participants.map(String));
    await db.query(`delete from event_participants where event_id = $1 and user_id <> all($2::uuid[])`,
      [ev.id, v.participants]);
    const vals = v.participants.map((_, i) => `($1, $${i + 2}, 'going')`).join(",");
    await db.query(`insert into event_participants (event_id, user_id, status) values ${vals} on conflict do nothing`,
      [ev.id, ...v.participants]);
    // Taklifnoma versiyasi oshiriladi — aks holda pochta dasturlari
    // xatni eski nusxa deb hisoblab, kalendarni yangilamaydi.
    await db.query(`update events set sequence = sequence + 1 where id = $1`, [ev.id]);
    await evRescheduleReminders(ev.id);
    // Bu syomka rejasi bo'lsa — kontent postidagi vaqt/joy matni ham.
    await kpSyomkaSinx(ev.id, false);
    evSendInvites(ev.id, "REQUEST").catch((e) => console.error("[taklifnoma]", e.message));

    // Vaqt yoki joy o'zgardi — ishtirokchilarga aytiladi (TZ 10-bo'lim).
    const vaqtOzgardi = new Date(ev.start_at).getTime() !== new Date(v.start_at).getTime()
      || new Date(ev.end_at).getTime() !== new Date(v.end_at).getTime();
    const joyOzgardi = (ev.place || "") !== (v.place || "");
    if (vaqtOzgardi || joyOzgardi) {
      const qatorlar = [`✏️ <b>Reja o'zgardi:</b> ${escHtmlTg(v.title)}`];
      if (vaqtOzgardi) {
        qatorlar.push(`Avval: ${evFmtRange(ev.start_at, ev.end_at, ev.all_day)}`);
        qatorlar.push(`Endi: ${evFmtRange(v.start_at, v.end_at, v.all_day)}`);
      }
      if (joyOzgardi) qatorlar.push(`📍 ${v.place || "joy ko'rsatilmagan"}`);
      await evNotify(ev.id, v.participants.filter((u) => String(u) !== String(req.user.id) && eski.has(String(u))),
        qatorlar.join("\n"));
    }
    const qoshilgan = v.participants.filter((u) => !eski.has(String(u)) && String(u) !== String(req.user.id));
    if (qoshilgan.length) {
      await evNotify(ev.id, qoshilgan,
        `📅 <b>Siz rejaga qo'shildingiz:</b> ${escHtmlTg(v.title)}\n${evFmtRange(v.start_at, v.end_at, v.all_day)}`);
    }
    const chiqarilgan = [...eski].filter((u) => !yangi.has(u) && String(u) !== String(req.user.id));
    if (chiqarilgan.length) {
      await evNotify(ev.id, chiqarilgan, `➖ Siz «${escHtmlTg(v.title)}» rejasidan chiqarildingiz`);
    }
    res.json({ ok: true, scope: "all" });
  } catch (e) {
    serverError(res, e, "PATCH /api/events/:id", req);
  }
});

// ── DELETE /api/events/:id ───────────────────────────────────────────
app.delete("/api/events/:id", auth, async (req, res) => {
  try {
    const cur = await db.query(`select * from events where id = $1 and deleted_at is null`, [req.params.id]);
    const ev = cur.rows[0];
    if (!ev) return res.status(404).json({ error: "Reja topilmadi" });
    if (!evCanEdit(req, ev)) return res.status(403).json({ error: "Bu rejani faqat egasi yoki admin o'chiradi" });

    const scope = ev.rrule ? String(req.query.scope || "all") : "all";
    const occ = req.query.occurrence ? new Date(req.query.occurrence) : null;

    if (scope === "one" && occ && !isNaN(occ)) {
      await db.query(
        `insert into event_exceptions (event_id, original_start, is_cancelled)
         values ($1,$2,true)
         on conflict (event_id, original_start) do update set is_cancelled = true`,
        [ev.id, occ.toISOString()],
      );
      await db.query(`delete from event_reminders where event_id = $1 and occurrence_start = $2 and sent_at is null`,
        [ev.id, occ.toISOString()]);
      return res.json({ ok: true, scope: "one" });
    }
    if (scope === "following" && occ && !isNaN(occ)) {
      await db.query(`update events set rrule_until = $2, updated_at = now() where id = $1`,
        [ev.id, new Date(occ.getTime() - 60000).toISOString()]);
      await db.query(`delete from event_reminders where event_id = $1 and occurrence_start >= $2 and sent_at is null`,
        [ev.id, occ.toISOString()]);
      return res.json({ ok: true, scope: "following" });
    }

    // Bekor qilish xati yozuv o'chirilishidan OLDIN yuboriladi:
    // `evSendInvites` ishtirokchilarni bazadan o'qiydi.
    await db.query(`update events set sequence = sequence + 1 where id = $1`, [ev.id]);
    await evSendInvites(ev.id, "CANCEL").catch((e) => console.error("[bekor xati]", e.message));
    await db.query(`update events set deleted_at = now() where id = $1`, [ev.id]);
    await db.query(`delete from event_reminders where event_id = $1 and sent_at is null`, [ev.id]);
    await kpSyomkaSinx(ev.id, true); // syomka rejasi bo'lsa — postdan uziladi
    const pr = await db.query(`select user_id from event_participants where event_id = $1`, [ev.id]);
    await evNotify(ev.id, pr.rows.map((x) => x.user_id).filter((u) => String(u) !== String(req.user.id)),
      `❌ <b>Reja bekor qilindi:</b> ${escHtmlTg(ev.title)}\n${evFmtRange(ev.start_at, ev.end_at, ev.all_day)}`);
    res.json({ ok: true, scope: "all" });
  } catch (e) {
    serverError(res, e, "DELETE /api/events/:id", req);
  }
});

// ── POST /api/events/:id/decline — «Men qatnasha olmayman» ───────────
app.post("/api/events/:id/decline", auth, async (req, res) => {
  try {
    const r = await db.query(
      `update event_participants set status = 'declined'
        where event_id = $1 and user_id = $2 returning event_id`,
      [req.params.id, req.user.id],
    );
    if (!r.rows.length) return res.status(404).json({ error: "Siz bu rejada yo'qsiz" });
    await db.query(`delete from event_reminders where event_id = $1 and user_id = $2 and sent_at is null`,
      [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/events/:id/decline", req);
  }
});

// «Men qatnasha olmayman»ni qaytarish (D33, 2026-11-12). Faqat o'zi
// rad etgan bo'lsa — begona odamni rejaga qo'shish yo'li emas.
// Rad etishda o'chirilgan eslatmalar qayta tuziladi.
app.post("/api/events/:id/rejoin", auth, async (req, res) => {
  try {
    const r = await db.query(
      `update event_participants set status = 'going'
        where event_id = $1 and user_id = $2 and status = 'declined' returning event_id`,
      [req.params.id, req.user.id],
    );
    if (!r.rows.length) return res.status(404).json({ error: "Qaytarib bo'lmadi — siz bu rejadan chiqmagansiz" });
    await evRescheduleReminders(req.params.id).catch((e) => console.error("Eslatma qayta tuzilmadi:", e.message));
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/events/:id/rejoin", req);
  }
});

// ── POST /api/events/reminders/run — navbatni yuborish ───────────────
// Cron chaqiradi. Vaqti kelgan va hali yuborilmagan eslatmalar
// yuboriladi; `sent_at` bitta so'rovda belgilanadi, shuning uchun ikki
// marta ishga tushsa ham bir eslatma ikki marta ketmaydi.
// Navbatni suradigan umumiy funksiya — cron ham, kalendar ochilgani
// ham shuni chaqiradi.
let _evReminderBusy = false;
async function evSendDueReminders() {
  // Bir vaqtda bitta yurish yetarli; `sent_at` baribir qo'riqlaydi,
  // lekin keraksiz so'rovlar qilmaymiz.
  if (_evReminderBusy) return 0;
  _evReminderBusy = true;
  try {
    const due = await db.query(
      `update event_reminders set sent_at = now()
        where id in (
          select id from event_reminders
           where sent_at is null and send_at <= now()
             -- Avval 2 soatdan eski eslatma jimgina tashlab yuborilardi:
             -- bazadagi 147 tadan 45 tasi shunday yo'qolgan. Endi qoida
             -- mantiqiy: tadbir hali boshlanmagan bo'lsa (5 daqiqa
             -- ruxsat bilan) — yuboriladi. 1 kunlik eslatma 3 soat
             -- kechiksa ham foydali; o'tib ketgan tadbirga esa yo'q.
             and occurrence_start > now() - interval '5 minutes'
           order by send_at limit 200
        )
        returning event_id, user_id, occurrence_start`,
    );
    if (!due.rows.length) return 0;

    const evIds = [...new Set(due.rows.map((x) => x.event_id))];
    const evR = await db.query(`${EV_SELECT} where e.id = any($1::uuid[]) and e.deleted_at is null`, [evIds]);
    const byId = {};
    evR.rows.forEach((x) => (byId[x.id] = x));
    let sent = 0;
    for (const row of due.rows) {
      const ev = byId[row.event_id];
      if (!ev) continue;
      const occ = new Date(row.occurrence_start);
      const davomiylik = new Date(ev.end_at).getTime() - new Date(ev.start_at).getTime();
      // Qolgan vaqt HOZIRDAN hisoblanadi, sozlamadan emas. Avval doim
      // "30 daqiqadan keyin" deyilardi — eslatma 20 daqiqa kechiksa ham.
      // Odam 30 daqiqa bor deb o'ylab, tadbirga kechikardi.
      const daqiqa = Math.round((occ.getTime() - Date.now()) / 60000);
      const qachon = daqiqa < 1 ? null
        : daqiqa >= 1440 ? `${Math.round(daqiqa / 1440)} kundan`
        : daqiqa >= 60 ? `${Math.round(daqiqa / 60)} soatdan`
        : `${daqiqa} daqiqadan`;
      await evNotify(ev.id, [row.user_id],
        `⏰ <b>${qachon ? qachon + " keyin" : "Hozir boshlanadi"}:</b> ${escHtmlTg(ev.title)}\n${evFmtRange(occ.toISOString(), new Date(occ.getTime() + davomiylik).toISOString(), ev.all_day)}${ev.place ? `\n📍 ${escHtmlTg(ev.place)}` : ""}`);
      sent++;
    }
    return sent;
  } finally {
    _evReminderBusy = false;
  }
}

// ── POST /api/events/reminders/tick — har daqiqalik soat ─────────────
// Eslatma o'z vaqtida ketishi uchun navbatni kimdir har daqiqa surishi
// kerak. Vercel'ning bepul tarifi cron'ni kuniga bir martagina beradi,
// shuning uchun soat BAZANING ICHIDA: Supabase'dagi pg_cron har daqiqa
// pg_net orqali shu manzilni chaqiradi (0034-migratsiya).
//
// Token ham bazada yaratiladi va ikkala tomon uni o'sha yerdan o'qiydi —
// maxfiy kalitni hech kim qo'lda ko'chirmaydi. Himoya shart emas edi:
// funksiya faqat vaqti KELGAN eslatmani yuboradi, erta ham, ikki marta
// ham yubora olmaydi. Token esa begona chaqiruvlar bazaga ortiqcha yuk
// bermasligi uchun.
app.post("/api/events/reminders/tick", async (req, res) => {
  try {
    const r = await db.query(
      `select value #>> '{}' as token from app_settings where key = 'reminder_tick_token'`,
    );
    const kutilgan = (r.rows[0] && r.rows[0].token) || "";
    const kelgan = String(req.headers["x-tick-token"] || "");
    if (!kutilgan || kelgan.length !== kutilgan.length ||
        !crypto.timingSafeEqual(Buffer.from(kelgan), Buffer.from(kutilgan))) {
      return res.sendStatus(403);
    }
    // Javobdan OLDIN — keyin qilsak Vercel funksiyani muzlatib qo'yardi.
    const sent = await evSendDueReminders();
    res.json({ ok: true, sent });
  } catch (e) {
    serverError(res, e, "POST /api/events/reminders/tick", req);
  }
});

app.post("/api/events/reminders/run", async (req, res) => {
  try {
    const caller = await resolveCronOrAdminCaller(req);
    if (!caller.ok) return res.status(caller.status).json({ error: caller.error });
    const sent = await evSendDueReminders();
    res.json({ ok: true, sent });
  } catch (e) {
    serverError(res, e, "POST /api/events/reminders/run", req);
  }
});


// ── KALENDAR OBUNASI (ICS) ───────────────────────────────────────────
// Xodim trackerdagi rejalarini o'z telefonidagi kalendarda ko'rishi
// uchun. Havoladagi token PAROL o'rnida: `auth` middleware YO'Q,
// chunki Google va Apple serverlari Telegram initData yubora olmaydi.
// Shuning uchun token tasodifiy uuid va faqat egasiga ko'rsatiladi.

// Mini App havolasi — kalendardagi rejadan trackerga qaytish uchun.
// BotFather'dagi "Direct Link" shaklida bo'ladi, masalan:
//   https://t.me/nasafdigital_bot/tracker
// Sozlanmagan bo'lsa oddiy veb manzil ishlatiladi (brauzerda ochiladi).
const MINIAPP_URL = (process.env.MINIAPP_URL || "").replace(/\/$/, "");

// Bot nomi (`nasafdigital_bot`) BOT_TOKEN dan o'zi aniqlanadi —
// MINIAPP_URL ni qo'lda sozlash shart emas. getMe javobi o'zgarmaydi,
// shuning uchun bir marta so'ralib keshlanadi; xato bo'lsa bo'sh satr
// keshlanadi va har so'rovda qayta urinilmaydi (sovuq start sekin
// bo'lib qolmasin).
let botUsernameCache = null;
async function botUsername() {
  if (botUsernameCache !== null) return botUsernameCache;
  const token = process.env.BOT_TOKEN || "";
  if (!token) return (botUsernameCache = "");
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const j = await r.json().catch(() => ({}));
    botUsernameCache = (j.ok && j.result && j.result.username) || "";
    if (!botUsernameCache) console.error("[getMe]", JSON.stringify(j).slice(0, 200));
  } catch (e) {
    console.error("[getMe]", e.message);
    botUsernameCache = "";
  }
  return botUsernameCache;
}

// Kalendardagi rejadan trackerga qaytish havolasi. Uch pog'ona, eng
// yaxshisidan eng yomoniga:
//   miniapp — BotFather'dagi Mini App manzili (ENV bilan ustun qilinsa)
//   bot     — `https://t.me/<bot>?startapp=event_<id>`; bot nomi o'zi
//             topiladi. BotFather'da "Main Mini App" yoqilgan bo'lsa
//             reja ochiladi, yoqilmagan bo'lsa hech bo'lmasa bot
//             suhbati ochiladi — havola o'lik bo'lib qolmaydi.
//   web     — tokeni ham, boti ham yo'q: oddiy veb manzil. Ilova
//             Telegram tashqarisida ishlamaydi, lekin bu holat faqat
//             BOT_TOKEN sozlanmaganda yuz beradi.
async function eventLinkBase() {
  if (MINIAPP_URL) return { kind: "miniapp", base: MINIAPP_URL };
  const uname = await botUsername();
  if (uname) return { kind: "bot", base: `https://t.me/${uname}` };
  return { kind: "web", base: APP_URL };
}
function eventLinkFrom(b, eventId) {
  if (b.kind === "web") return `${b.base}/kalendar?openEvent=${eventId}`;
  return `${b.base}?startapp=event_${eventId}`;
}
async function eventDeepLink(eventId) {
  return eventLinkFrom(await eventLinkBase(), eventId);
}

app.get(/^\/api\/kalendar\/([0-9a-f-]{36})\.ics$/i, async (req, res) => {
  try {
    const token = req.params[0];
    const ur = await db.query(
      `select id, username, first_name, last_name, full_name
         from users where calendar_token = $1 and is_active`,
      [token],
    );
    const user = ur.rows[0];
    // Noto'g'ri token — 404. "Bunday token yo'q" deb aniqlashtirish
    // tokenlarni tanlab ko'rishga yordam berardi.
    if (!user) return res.status(404).send("Not found");

    const now = Date.now();
    const from = new Date(now - WINDOW_BACK_DAYS * 86400000);
    const to = new Date(now + WINDOW_FORWARD_DAYS * 86400000);

    // Faqat shu xodim ishtirok etadigan rejalar.
    const r = await db.query(
      `${EV_SELECT}
        where e.deleted_at is null
          and exists (
            select 1 from event_participants ep
             where ep.event_id = e.id and ep.user_id = $3 and ep.status = 'going'
          )
          and (
            (e.rrule is null and e.start_at < $2 and e.end_at > $1)
            or (e.rrule is not null and e.start_at < $2
                and (e.rrule_until is null or e.rrule_until > $1))
          )`,
      [from.toISOString(), to.toISOString(), user.id],
    );
    const ids = r.rows.map((x) => x.id);
    const excs = await evExceptions(ids);

    const items = [];
    r.rows.forEach((row) => {
      expandOccurrences(row, from, to, 400).forEach((occ) => {
        const exc = excs[`${row.id}|${occ.toISOString()}`];
        if (exc && exc.is_cancelled) return;
        const davomiylik = new Date(row.end_at).getTime() - new Date(row.start_at).getTime();
        let start = occ;
        let end = new Date(occ.getTime() + davomiylik);
        let ev = row;
        // Alohida o'zgartirilgan nusxa — o'sha qiymatlar bilan.
        if (exc && exc.override_json) {
          const o = exc.override_json;
          ev = { ...row, title: o.title || row.title, place: o.place !== undefined ? o.place : row.place, note: o.note !== undefined ? o.note : row.note };
          if (o.start_at) start = new Date(o.start_at);
          if (o.end_at) end = new Date(o.end_at);
          else if (o.start_at) end = new Date(start.getTime() + davomiylik);
        }
        items.push({ ev, start, end });
      });
    });
    items.sort((a, b) => a.start - b.start);

    const ism = user.first_name
      ? `${user.first_name} ${user.last_name || ""}`.trim()
      : user.full_name || user.username;
    // `linkFor` buildCalendar ichida SINXRON chaqiriladi, shuning
    // uchun manba oldin aniqlanadi — aks holda havola o'rniga
    // Promise tushib qolardi.
    const baza = await eventLinkBase();
    const body = buildCalendar(items, {
      name: `Nasaf Tracker — ${ism}`,
      domain: "nasafdigital.uz",
      linkFor: (ev) => eventLinkFrom(baza, ev.id),
    });

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="nasaf-tracker.ics"`);
    // Obuna manzili — qisqa keshlash yetarli; Google baribir o'z
    // jadvali bo'yicha so'raydi.
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(body);
  } catch (e) {
    console.error("[GET /api/kalendar/:token.ics]", e && e.stack ? e.stack : e);
    res.status(500).send("Server error");
  }
});

// Xodimning o'z obuna havolasi. Token faqat shu yerda, so'ralganda
// yaratiladi — hech kim ishlatmasa ochiq havola ham mavjud bo'lmaydi.
app.get("/api/me/calendar-link", auth, async (req, res) => {
  try {
    const r = await db.query(
      `update users set calendar_token = coalesce(calendar_token, gen_random_uuid())
        where id = $1 returning calendar_token`,
      [req.user.id],
    );
    const token = r.rows[0]?.calendar_token;
    const url = `${APP_URL}/api/kalendar/${token}.ics`;
    // `webcal://` — iPhone va Mac'da bosilishi bilan Kalendar ilovasi
    // "Obuna bo'lish" so'rovini chiqaradi. `https://` esa Google
    // Calendar'ning "URL orqali qo'shish" maydoni uchun.
    res.json({
      url,
      webcal: url.replace(/^https?:\/\//, "webcal://"),
      hasMiniApp: !!MINIAPP_URL,
    });
  } catch (e) {
    serverError(res, e, "GET /api/me/calendar-link", req);
  }
});

// Havola oshkor bo'lsa — yangisini yaratish. Eski havola o'sha zahoti
// ishlamay qoladi.
app.post("/api/me/calendar-link/reset", auth, async (req, res) => {
  try {
    const r = await db.query(
      `update users set calendar_token = gen_random_uuid() where id = $1 returning calendar_token`,
      [req.user.id],
    );
    // Shakl /api/me/calendar-link bilan bir xil bo'lsin — frontend
    // javobni butunlay almashtiradi, maydon tushib qolmasligi kerak.
    const url = `${APP_URL}/api/kalendar/${r.rows[0].calendar_token}.ics`;
    res.json({ url, webcal: url.replace(/^https?:\/\//, "webcal://"), hasMiniApp: !!MINIAPP_URL });
  } catch (e) {
    serverError(res, e, "POST /api/me/calendar-link/reset", req);
  }
});

// ── POST /api/events/digest/run — kunlik xulosa ──────────────────────
// Har xodimga bugungi rejalari ro'yxati. Rejasi yo'q bo'lsa xabar
// umuman yuborilmaydi (TZ 10-bo'lim) — bo'sh xabar faqat bezovta
// qiladi.
app.post("/api/events/digest/run", async (req, res) => {
  try {
    const caller = await resolveCronOrAdminCaller(req);
    if (!caller.ok) return res.status(caller.status).json({ error: caller.error });

    const bugun = todayTashkent();
    const from = new Date(`${bugun}T00:00:00+05:00`);
    const to = new Date(from.getTime() + 86400000);
    const r = await db.query(
      `${EV_SELECT}
        where e.deleted_at is null
          and (
            (e.rrule is null and e.start_at < $2 and e.end_at > $1)
            or (e.rrule is not null and e.start_at < $2
                and (e.rrule_until is null or e.rrule_until > $1))
          )`,
      [from.toISOString(), to.toISOString()],
    );
    const ids = r.rows.map((x) => x.id);
    const [parts, excs] = await Promise.all([evParticipants(ids), evExceptions(ids)]);

    // Har xodim uchun bugungi nusxalar
    const perUser = {};
    r.rows.forEach((row) => {
      const ps = (parts[row.id] || []).filter((p) => p.status === "going");
      if (!ps.length) return;
      expandOccurrences(row, from, to).forEach((occ) => {
        const exc = excs[`${row.id}|${occ.toISOString()}`];
        if (exc && exc.is_cancelled) return;
        const sh = shapeOccurrence(row, occ, {
          participants: ps, owner: evOwner(row), project: evProject(row),
          canEdit: false, exception: exc,
        });
        ps.forEach((p) => (perUser[p.id] = perUser[p.id] || []).push(sh));
      });
    });

    const userIds = Object.keys(perUser);
    if (!userIds.length) return res.json({ ok: true, sent: 0 });
    const ur = await db.query(
      `select id, telegram_chat_id from users
        where id = any($1::uuid[]) and is_active and telegram_chat_id is not null`,
      [userIds],
    );
    let sent = 0;
    for (const u of ur.rows) {
      const list = (perUser[u.id] || []).sort((a, b) => (a.start < b.start ? -1 : 1));
      if (!list.length) continue;
      const soat = (iso) => {
        const d = new Date(new Date(iso).getTime() + 5 * 3600000);
        return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      };
      const qatorlar = list.map((x) => `• ${x.all_day ? "butun kun" : soat(x.start)} — ${escHtmlTg(x.title)}${x.place ? ` (${escHtmlTg(x.place)})` : ""}`);
      await sendMsg(db, u.telegram_chat_id,
        `📅 <b>Bugungi rejalaringiz: ${list.length} ta</b>\n${qatorlar.join("\n")}`,
        { replyMarkup: appOpenButton("kalendar") });
      sent++;
    }
    res.json({ ok: true, sent });
  } catch (e) {
    serverError(res, e, "POST /api/events/digest/run", req);
  }
});

app.get("/api/projects", auth, async (req, res) => {
  try {
    const isAdm = isAdminRole(req.user.role);
    const projectsR = isAdm
      ? await db.query(`select * from projects where is_active = true order by created_at`)
      // Faqat vazifa uchun yorliq (task_only) — hammaga: vazifa ochgan
      // har qanday xodim uni tanlay olishi kerak, ruxsat berilmaydi.
      : await db.query(
          `select distinct pr.* from projects pr
           left join permissions p on p.project_id = pr.id and p.user_id = $1
           where pr.is_active = true and (p.user_id is not null or pr.task_only)
           order by pr.created_at`,
          [req.user.id],
        );

    // Qarz yopilib yangi oy ochilgan bo'lsa — keyingi oy hisobiga
    // kutayotganlar shu yerda joylanadi (cron'ni kutmasdan).
    const kutLoy = (await db.query(
      `select distinct project_id from kutilgan_kataklar where joylandi_at is null and project_id = any($1::uuid[])`,
      [projectsR.rows.map((pr) => pr.id)],
    )).rows.map((x) => String(x.project_id));
    for (const pr of projectsR.rows) {
      if (kutLoy.includes(String(pr.id))) await kutilganKataklarniJoyla(pr).catch((e) => console.error("[kutilgan]", e.message));
    }

    const projectIds = projectsR.rows.map((pr) => pr.id);
    const assigneesByProject = {};
    if (projectIds.length) {
      const assigneesR = await db.query(
        `select p.project_id, p.role, u.id as user_id, u.username, u.full_name, u.first_name, u.last_name, u.avatar_url
           from permissions p
           join users u on u.id = p.user_id
          where p.project_id = any($1::uuid[])
          order by u.full_name`,
        [projectIds],
      );
      assigneesR.rows.forEach((row) => {
        if (!assigneesByProject[row.project_id]) assigneesByProject[row.project_id] = [];
        assigneesByProject[row.project_id].push({
          userId: row.user_id,
          username: row.username,
          fullName: row.full_name,
          firstName: row.first_name,
          lastName: row.last_name,
          // Rasm ham — avval yo'q edi va loyiha jamoasi ko'rsatiladigan
          // joylarda (belgilash oynasi, Jamoa kartasi) bir odam goh
          // rasm, goh harf bilan chiqardi.
          avatarUrl: row.avatar_url || null,
          role: row.role,
        });
      });
    }

    // Mijoz fikri — hamma loyiha uchun bitta so'rovda (har loyiha
    // uchun alohida so'rov yubormaslik kerak).
    const fbMap = await fbPendingMap(projectIds);

    const projects = [];
    // Har bir loyiha o'z yozuvlariga tegadi, shu sabab ularni
    // parallel qayta ishlash xavfsiz. Ilgari sakkizta loyiha ketma-ket
    // ishlanardi va har biri bir necha so'rov yuborardi.
    const builtProjects = await mapWithLimit(projectsR.rows, 3, async (project) => {
      // Kontent rejasi yo'q loyiha: davr umuman yo'q, shuning uchun
      // `getProjectCycleSummary` CHAQIRILMAYDI — u birinchi davrni
      // o'zi yaratib qo'yardi va loyiha darhol "reja bajarilmagan"
      // holatiga tushardi. Frontend kutadigan maydonlar nol bilan
      // to'ldiriladi, `hasPlan: false` esa uni ajratib turadi.
      if (!project.has_plan) {
        return {
          id: project.slug,
          label: project.label,
          color: project.color || null,
          logo: project.logo_url || null,
          hasPlan: false,
          taskOnly: !!project.task_only,
          k: 0, s: 0, doneK: 0, doneS: 0,
          checks: {}, checkDetails: {},
          cycleId: null, cycleIndex: null,
          periodStart: null, periodEnd: null,
          anchorDate: project.anchor_date,
          outstandingDebt: null,
          assignees: assigneesByProject[project.id] || [],
        };
      }
      const summary = await getProjectCycleSummary(db, project);
      const checksR = await db.query(
        `select c.type, c.seq_number, c.work_date, c.editor_id, c.videographer_id,
                c.editor_user_id, c.videographer_user_id, c.story_kind, c.post_kind, c.designer_user_id,
                coalesce(nullif(trim(concat(du.first_name, ' ', du.last_name)), ''), du.full_name, du.username) as designer_user_name,
                c.assignee_id, c.performer_id, c.substitution_reason, c.substitution_note,
                c.mobilograf_assigned_id, c.mobilograf_reason, c.mobilograf_reason_note,
                c.montajchi_assigned_id, c.montajchi_reason, c.montajchi_reason_note,
                c.done_at, c.marked_by,
                coalesce(nullif(trim(concat(mb.first_name, ' ', mb.last_name)), ''), mb.full_name, mb.username) as marked_by_name,
                e.full_name as editor_name, v.full_name as videographer_name,
                coalesce(eu.full_name, eu.username) as editor_user_name,
                coalesce(vu.full_name, vu.username) as videographer_user_name,
                pf.username as performer_username,
                coalesce(nullif(trim(concat(pf.first_name, ' ', pf.last_name)), ''), pf.full_name, pf.username) as performer_name
           from checks c
           left join staff e on e.id = c.editor_id
           left join staff v on v.id = c.videographer_id
           left join users eu on eu.id = c.editor_user_id
           left join users vu on vu.id = c.videographer_user_id
           left join users du on du.id = c.designer_user_id
           left join users pf on pf.id = c.performer_id
           left join users mb on mb.id = c.marked_by
          where c.cycle_id = $1`,
        [summary.cycle.id],
      );
      // checks — eski format (truthy), checkDetails — kalendar va modal uchun
      const checks = {};
      const checkDetails = {};
      checksR.rows.forEach((c) => {
        const key = `${c.type}-${c.seq_number}`;
        checks[key] = true;
        checkDetails[key] = {
          workDate: c.work_date,
          editorId: c.editor_id,
          editorName: c.editor_name,
          videographerId: c.videographer_id,
          videographerName: c.videographer_name,
          editorUserId: c.editor_user_id,
          editorUserName: c.editor_user_name,
          videographerUserId: c.videographer_user_id,
          videographerUserName: c.videographer_user_name,
          storyKind: c.story_kind,
          // Post turi: "design" — dizayner tayyorlagan; null/"video" — video post.
          postKind: c.post_kind || (c.type === "k" ? "video" : null),
          designerUserId: c.designer_user_id,
          designerUserName: c.designer_user_name,
          // TABEL: kim mas'ul edi va kim bajardi
          assigneeId: c.assignee_id,
          performerId: c.performer_id,
          performerName: c.performer_name,
          performerUsername: c.performer_username,
          substitutionReason: c.substitution_reason,
          substitutionNote: c.substitution_note,
          // Mobilograf/montajor uchun ham xuddi shunday: belgilash
          // paytidagi rejadagi xodim va almashtirish sababi. Forma
          // qayta ochilganda shu qiymatlar o'rnida turadi.
          mobilografAssignedId: c.mobilograf_assigned_id,
          mobilografReason: c.mobilograf_reason,
          mobilografNote: c.mobilograf_reason_note,
          montajchiAssignedId: c.montajchi_assigned_id,
          montajchiReason: c.montajchi_reason,
          montajchiNote: c.montajchi_reason_note,
          // Kim va qachon belgiladi — tafsilot ekranidagi audit qatori
          markedByName: c.marked_by_name,
          doneAt: c.done_at,
        };
      });
      // Kontent plan (2026-12-14): plani bor davrda post katagi qo'lda
      // belgilanmaydi (server ham 409 qaytaradi) — panel katakni qulflab,
      // bosilganda postning o'zini ochadi.
      // Keyingi oy hisobiga kutayotganlar (qarz yopilgach yangi oyga tushadi).
      const kutR = await db.query(
        `select k.id, k.type, k.work_date, k.created_at, k.xato, k.marked_by,
                coalesce(nullif(trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')), ''), u.username) as kim
           from kutilgan_kataklar k left join users u on u.id = k.marked_by
          where k.project_id = $1 and k.joylandi_at is null order by k.created_at`,
        [project.id],
      );
      const kpR = await db.query(
        // kontentPlan — loyihada BIROR kontent plan bormi (2026-12-21,
        // egasi): bor bo'lsa post katagi qo'lda belgilanmaydi (checksPatch).
        `select (select 1 from kontent_plans pl join kontent_posts p on p.plan_id = pl.id and not p.bekor
                  where pl.project_id = $1 limit 1) as bor,
                coalesce((select json_object_agg(katak_seq, id) from kontent_posts
                  where katak_cycle_id = $2 and katak_seq is not null), '{}'::json) as kataklar`,
        [project.id, summary.cycle.id],
      );
      return {
        id: project.slug,
        kontentPlan: !!kpR.rows[0]?.bor,
        kontentKataklar: kpR.rows[0]?.kataklar || {},
        kutilgan: kutR.rows.map((k) => ({ id: k.id, type: k.type, workDate: k.work_date, kim: k.kim, markedBy: k.marked_by, xato: k.xato })),
        label: project.label,
        // Vazifalar doskasi va Ruxsatlar bir xil rangdan foydalanadi —
        // xodim bir ekranda o'rgangan rangni ikkinchisida ham taniydi.
        color: project.color || null,
        logo: project.logo_url || null,
        hasPlan: true,
        k: summary.cycle.posts_target,
        s: summary.cycle.stories_target,
        doneK: summary.doneK,
        doneS: summary.doneS,
        checks,
        checkDetails,
        cycleId: summary.cycle.id,
        cycleIndex: summary.cycle.cycle_index,
        periodStart: summary.cycle.period_start,
        periodEnd: summary.cycle.period_end,
        anchorDate: project.anchor_date,
        outstandingDebt: summary.outstandingDebt,
        assignees: assigneesByProject[project.id] || [],
        // Fikri olingan oy kartochka ko'rsatmaydi — shuning uchun
        // "done" holati frontendga umuman yuborilmaydi.
        feedback: (() => {
          const f = fbMap.get(String(project.id));
          return f && f.status !== "done" ? f : null;
        })(),
      };
    });
    projects.push(...builtProjects);
    res.json({ projects, isAdmin: isAdm });
  } catch (e) {
    serverError(res, e, "GET /api/projects");
  }
});

app.get("/api/projects/:slug/cycles", auth, async (req, res) => {
  try {
    const projR = await db.query(`select * from projects where slug = $1`, [req.params.slug]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    if (!isAdminRole(req.user.role)) {
      const permR = await db.query(
        `select 1 from permissions where user_id = $1 and project_id = $2`,
        [req.user.id, project.id],
      );
      if (!permR.rows[0]) return res.status(403).json({ error: "Ruxsat yo'q" });
    }
    const cyclesR = await db.query(
      `select * from project_cycles where project_id = $1 order by cycle_index desc`,
      [project.id],
    );
    const cycles = [];
    const today = todayTashkent();
    for (const c of cyclesR.rows) {
      const { doneK, doneS } = await countDoneChecks(db, c.id);
      // Belgining o'zi emas, SANASI ham qaytariladi: "qaysi post qachon
      // chiqqan" degan savolga javob berish uchun. Avval faqat
      // `true`/`false` kelardi va tarixni ko'rish uchun katakni bosib
      // ko'rishdan boshqa yo'l yo'q edi — aynan shu tasodifiy
      // bosishlarga olib kelardi.
      // Kim video olgani va kim montaj qilgani ham — Tarix sahifasi
      // har bir post bo'yicha uch rolni ko'rsatadi (desktop dizayn D08).
      // Zamena: chiqargan odam rejadagi mas'uldan boshqa bo'lsa, asl
      // mas'ulning ismi ham qaytadi ("X o'rniga").
      const checksR = await db.query(
        `select ch.type, ch.seq_number, ch.story_kind,
                coalesce(ch.work_date, (ch.done_at at time zone 'utc' at time zone 'Asia/Tashkent')::date) as kun,
                coalesce(nullif(trim(concat(pu.first_name,' ',pu.last_name)),''), pu.full_name, pu.username) as bajaruvchi,
                coalesce(nullif(trim(concat(vu.first_name,' ',vu.last_name)),''), vu.full_name, vu.username, vs.full_name) as video,
                coalesce(nullif(trim(concat(eu.first_name,' ',eu.last_name)),''), eu.full_name, eu.username, es.full_name) as montaj,
                case when ch.assignee_id is not null and ch.performer_id is not null and ch.assignee_id <> ch.performer_id
                     then coalesce(nullif(trim(concat(au.first_name,' ',au.last_name)),''), au.full_name, au.username) end as zamena_for
           from checks ch
           left join users pu on pu.id = ch.performer_id
           left join users vu on vu.id = ch.videographer_user_id
           left join staff vs on vs.id = ch.videographer_id
           left join users eu on eu.id = ch.editor_user_id
           left join staff es on es.id = ch.editor_id
           left join users au on au.id = ch.assignee_id
          where ch.cycle_id = $1`,
        [c.id],
      );
      const checksMap = {};
      const checkDates = {};
      checksR.rows.forEach((row) => {
        const k = `${row.type}-${row.seq_number}`;
        checksMap[k] = true;
        checkDates[k] = {
          day: row.kun, by: row.bajaruvchi || null, storyKind: row.story_kind || null,
          video: row.video || null, montaj: row.montaj || null, zamenaFor: row.zamena_for || null,
        };
      });
      // Oxirgi chiqqan post/stories sanasi — kartochka sarlavhasida
      // ko'rsatiladi.
      const kunlar = Object.values(checkDates).map((x) => x.day).filter(Boolean).sort();
      // `is_debt` ustuni faqat davr YOPILGANDA yoziladi. Shu sababli
      // muddati o'tgan, lekin hali yopilmagan davr bu yerda "qarz emas"
      // bo'lib ko'rinardi va Tarixdagi "Qarzli" filtri aynan hozirgi
      // qarzlarni topa olmasdi — Loyihalar ekrani esa o'sha davrlarni
      // qarz deb ko'rsatib turardi. Endi ikkala joyda bitta ta'rif:
      // muddat o'tgan va maqsadga yetilmagan bo'lsa — qarz.
      const kechikkan = c.period_end < today && (doneK < c.posts_target || doneS < c.stories_target);
      cycles.push({
        cycleId: c.id,
        cycleIndex: c.cycle_index,
        periodStart: c.period_start,
        periodEnd: c.period_end,
        k: c.posts_target,
        s: c.stories_target,
        doneK,
        doneS,
        status: c.status,
        isDebt: !!c.is_debt || kechikkan,
        checks: checksMap,
        checkDates,
        firstDay: kunlar[0] || null,
        lastDay: kunlar[kunlar.length - 1] || null,
      });
    }
    res.json({
      project: { slug: project.slug, label: project.label, anchorDate: project.anchor_date },
      cycles,
    });
  } catch (e) {
    serverError(res, e, "GET /api/projects/:slug/cycles");
  }
});

// ═══════════════════════════════════════════════════════════════════════
// TELEGRAM GURUHLARI — botning "qulog'i"
//
// Shu paytgacha bot faqat xabar yuborardi. Endi Telegram har bir
// guruh xabarini shu yerga yuboradi.
//
// IKKI QOIDA:
//  1. Webhook HECH QACHON uzoq ish qilmaydi — faqat bazaga yozadi va
//     darhol 200 qaytaradi. Telegram javobni kutmasa, o'sha xabarni
//     qayta-qayta yuboraveradi. Tahlil (AI) kunlik cronda bo'ladi.
//  2. Har qanday holatda ham 200 qaytariladi. Xato bo'lsa jurnalga
//     yoziladi, lekin Telegram'ga "qayta yubor" deb aytilmaydi —
//     aks holda bitta buzuq xabar cheksiz qaytaverardi.
//
// Guruh QO'LDA kiritilmaydi: birinchi xabarda o'zi ro'yxatdan o'tadi,
// admin keyin Boshqaruvda turini belgilaydi.
// ═══════════════════════════════════════════════════════════════════════
const TG_API = (m) => `https://api.telegram.org/bot${process.env.BOT_TOKEN || ""}/${m}`;

// Guruhga javob yozish. `sendMsg` shaxsiy xabar uchun va u har
// yuborilganni `notification_log`ga yozadi — guruh javoblari uchun bu
// ortiqcha shovqin, shuning uchun alohida.
async function tgReply(chatId, text, { replyTo, threadId, replyMarkup } = {}) {
  try {
    const body = { chat_id: chatId, text, parse_mode: "HTML" };
    if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    if (threadId) body.message_thread_id = threadId;
    if (replyMarkup) body.reply_markup = replyMarkup;
    const yubor = (x) => fetch(TG_API("sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(x),
    });
    let r = await yubor(body);
    let b = await r.json().catch(() => ({}));
    // HTML buzuq bo'lsa — sof matn bilan qayta (lib/notify.js → sendMsg
    // dagi izohga qarang). Guruhda javobsiz qolish undan ham yomon:
    // odam vazifa ochildimi-yo'qmi bilmay qoladi.
    if (!r.ok && htmlXatosimi(r.status, b)) {
      console.error("tgReply HTML xato, sof matn bilan qayta:", JSON.stringify(b));
      const sof = { ...body, text: htmldanMatn(text) };
      delete sof.parse_mode;
      r = await yubor(sof);
      b = await r.json().catch(() => ({}));
    }
    if (!r.ok) {
      console.error("tgReply xato:", r.status, JSON.stringify(b));
      return null;
    }
    // Yuborilgan xabar qaytariladi: vazifa tasdig'ining message_id si
    // bazaga yoziladi va keyin o'sha xabarga javob yozilsa, izoh
    // qaysi vazifaga tegishli ekani shundan topiladi.
    return b.result || null;
  } catch (e) {
    console.error("tgReply fetch xato:", e.message);
    return null;
  }
}

// Botning o'z useri — guruhda "meni belgilashdi"ni aniqlash va
// shaxsiy chatga havola qurish uchun. Bir marta so'raladi: nusxa
// issiq turganda qayta chaqiruv shart emas, sovuq startda esa
// bitta qo'shimcha so'rov hech narsani sekinlashtirmaydi.
let _botUsername = null;
async function tgBotUsername() {
  if (_botUsername !== null) return _botUsername;
  try {
    const r = await fetch(TG_API("getMe"));
    const j = await r.json();
    _botUsername = (j.result && j.result.username) || "";
  } catch (e) {
    console.error("getMe xato:", e.message);
    _botUsername = "";
  }
  return _botUsername;
}

// Tugma bosilganda Telegram javob kutadi — busiz tugma ustida
// aylanuvchi belgi qolib ketadi.
async function tgAnswerCallback(callbackQueryId, text, url) {
  try {
    const body = { callback_query_id: callbackQueryId };
    if (text) { body.text = text; body.show_alert = false; }
    // `t.me/<bot>?start=…` — Telegram tugma bosgan odamga bot bilan
    // shaxsiy chatni o'zi ochib beradi (guruhga hech narsa yozilmaydi).
    if (url) body.url = url;
    await fetch(TG_API("answerCallbackQuery"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  } catch (e) {
    console.error("tgAnswerCallback xato:", e.message);
  }
}

// Menyu YANGI xabar yubormaydi, mavjudini almashtiradi — BotFather
// qanday ishlasa, shunday. Aks holda har bosishda chat yangi
// xabarlar bilan to'lib ketardi.
//
// Qaytadi: `true` — xabar ekranda yangi holatda; `false` — tahrirlab
// bo'lmadi (chaqiruvchi xohlasa yangi xabar yuboradi).
async function tgEditMessage(chatId, messageId, text, replyMarkup) {
  try {
    const bir = (x) => fetch(TG_API("editMessageText"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(x),
    });
    // Tarmoq uzilishi yoki Telegram'ning vaqtinchalik xatosi (429, 5xx)
    // — bir marta qayta uriniladi.
    const tahrir = async (x) => {
      const j = await bir(x).catch(() => null);
      if (j && j.status !== 429 && j.status < 500) return j;
      await new Promise((ok) => setTimeout(ok, 1200));
      return bir(x);
    };
    const body = { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", reply_markup: replyMarkup };
    let r = await tahrir(body);
    let b = r.ok ? {} : await r.json().catch(() => ({}));
    if (!r.ok && htmlXatosimi(r.status, b)) {
      const sof = { ...body, text: htmldanMatn(text) };
      delete sof.parse_mode;
      r = await tahrir(sof);
      b = r.ok ? {} : await r.json().catch(() => ({}));
    }
    if (!r.ok) {
      // "message is not modified" — bir xil ekranni qayta bosish;
      // bu xato emas, e'tiborsiz qoldiriladi.
      if (!String(b.description || "").includes("not modified")) {
        console.error("tgEditMessage xato:", r.status, JSON.stringify(b));
        return false;
      }
    }
    return true;
  } catch (e) {
    console.error("tgEditMessage fetch xato:", e.message);
    return false;
  }
}

function tgMsgKind(m) {
  if (m.video) return "video";
  if (m.video_note) return "video_note";
  if (m.photo) return "photo";
  if (m.document) return "document";
  if (m.audio) return "audio";
  if (m.voice) return "voice";
  if (m.sticker) return "sticker";
  if (m.text) return "text";
  return "other";
}

async function tgUpsertGroup(chat) {
  const r = await db.query(
    `insert into tg_groups (chat_id, title, is_forum, last_seen_at)
     values ($1, $2, $3, now())
     on conflict (chat_id) do update
       set title = excluded.title,
           is_forum = excluded.is_forum,
           last_seen_at = now(),
           is_active = true
     returning *`,
    [chat.id, chat.title || null, !!chat.is_forum],
  );
  return r.rows[0];
}

// Telegram foydalanuvchisini bizning xodimga bog'laydi. Avval
// `telegram_user_id` bo'yicha (ishonchli), topilmasa username bo'yicha
// (xodim ilovani hali ochmagan bo'lsa ham ishlaydi).
async function tgFindUser(from) {
  if (!from) return null;
  let r = await db.query(`select * from users where telegram_user_id = $1`, [String(from.id)]);
  if (r.rows[0]) return r.rows[0];
  // Username bo'yicha — FAQAT hali hech qaysi Telegram hisobiga
  // bog'lanmagan xodim uchun. Aks holda xodim Telegram'da username'ini
  // o'zgartirsa, o'sha bo'shagan nomni olgan begona odam bot orqali uning
  // vazifalari va loyihalarini ko'ra olardi (2026-11-20, simulyator).
  if (from.username) {
    r = await db.query(
      `select * from users where lower(username) = lower($1) and telegram_user_id is null`,
      [from.username],
    );
    if (r.rows[0]) return r.rows[0];
  }
  return null;
}

async function tgLogMessage(m, user) {
  await db.query(
    `insert into tg_messages
       (chat_id, message_id, thread_id, user_id, tg_user_id, tg_username, kind, body, reply_to, sent_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9, to_timestamp($10))
     on conflict (chat_id, message_id) do nothing`,
    [
      m.chat.id, m.message_id, m.message_thread_id || null,
      user ? user.id : null,
      m.from ? String(m.from.id) : null,
      m.from ? m.from.username || null : null,
      tgMsgKind(m),
      (m.text || m.caption || "").slice(0, 4000) || null,
      m.reply_to_message ? m.reply_to_message.message_id : null,
      m.date,
    ],
  );
  // Forum mavzusi birinchi marta ko'rinsa — ro'yxatga olamiz, admin
  // keyin uni loyihaga bog'laydi.
  //
  // Nom (2026-11-25): avval birinchi ko'ringan xabar boshqa xabarga
  // javob bo'lsa, nom kelmasdi va `do nothing` tufayli mavzu abadiy
  // "Mavzu #27" bo'lib qolardi. Endi nom keyingi har qanday xabardan
  // to'ldiriladi; mavzu yaratilgani yoki qayta nomlangani (servis
  // xabarlar) ham nomni yangilaydi.
  if (m.message_thread_id && m.chat.is_forum) {
    const nom =
      (m.forum_topic_edited && m.forum_topic_edited.name) ||
      (m.forum_topic_created && m.forum_topic_created.name) ||
      (m.reply_to_message && m.reply_to_message.forum_topic_created &&
        m.reply_to_message.forum_topic_created.name) ||
      null;
    // Qayta nomlash eski nomning USTIDAN yozadi; oddiy xabardagi nom
    // esa faqat bo'sh joyni to'ldiradi (u mavzu yaratilgandagi nom).
    const ustidan = !!(m.forum_topic_edited && m.forum_topic_edited.name);
    await db.query(
      `insert into tg_topics (chat_id, thread_id, title)
       values ($1, $2, $3)
       on conflict (chat_id, thread_id) do update
         set title = case when $4 then excluded.title
                          else coalesce(tg_topics.title, excluded.title) end`,
      [m.chat.id, m.message_thread_id, nom, ustidan],
    );
  }
}

// ── /task ────────────────────────────────────────────────────────────
// Dizayner guruhida: `/task Banner kerak` yoki mijoz xabariga javob
// qilib `/task`. Ixtiyoriy sana: `/task 05.11 Banner kerak`.
// Sanasiz vazifa "backlog"ka tushadi — noto'g'ri muddat qo'yishdan
// ko'ra muddatsiz qo'ygan yaxshi.
// Natija: `{ iso }` — to'g'ri sana, `{ xato }` — sanaga o'xshaydi, lekin
// ishlatib bo'lmaydi (odamga aytiladi), `null` — umuman sana emas.
//
// 2026-11-20 gacha ikki xato bor edi (bot simulyatorida topildi):
//   • "31.02" — Postgres rad etardi va odam faqat "xatolik yuz berdi"
//     degan javobni olardi, nima noto'g'riligini bilmasdi;
//   • "01.11" (20-noyabrda) — jim ravishda 2027-yil 1-noyabrga
//     aylanardi. Vazifa bir yilga "yo'qolar", eslatma ham kelmasdi.
//     Odam deyarli har doim xato yozgan bo'ladi (01.12 demoqchi edi).
// Yaqin o'tmishdagi sana (60 kungacha) QABUL QILINADI — vazifa
// kechikkan bo'lib ochiladi, tasdiqda ogohlantiriladi (2026-11-26,
// egasi: 20-noyabrdagi "xato, qayta yuboring" qoidasi kechagi sana bilan
// yozilgan TZ'ni ochmay qo'yardi). Uzoqroq o'tmish: yil yozilgan
// bo'lsa — xato, yozilmagan bo'lsa — keyingi yil (dekabrda "05.01").
function tgParseDate(token) {
  // Oldidagi ortiqcha nol kechiriladi: "011.12" — 11-dekabr.
  const m = /^0*(\d{1,2})\.0*(\d{1,2})(?:\.(\d{4}))?$/.exec(token || "");
  if (!m) return null;
  const bugun = todayTashkent();
  let yil = m[3] ? Number(m[3]) : Number(bugun.slice(0, 4));
  const oy = Number(m[2]), kun = Number(m[1]);
  if (oy < 1 || oy > 12 || kun < 1 || kun > 31) return null;
  const qur = (y) => `${y}-${String(oy).padStart(2, "0")}-${String(kun).padStart(2, "0")}`;
  // Kalendarda bormi: 31.02, 31.04 kabi sanalar Date'da keyingi oyga
  // "oqib" ketadi — shuni tekshiramiz.
  const d = new Date(Date.UTC(yil, oy - 1, kun));
  if (d.getUTCMonth() !== oy - 1) return { xato: `${token} — bunday sana yo'q.` };
  let iso = qur(yil);
  if (iso < bugun) {
    const otgan = dayDiff(iso, bugun);
    if (otgan <= 60) return { iso, otgan };
    if (m[3]) {
      return { xato: `${token} — bu sana ancha o'tib ketgan (bugun ${bugun.slice(8, 10)}.${bugun.slice(5, 7)}). Sanani tekshiring.` };
    }
    yil += 1;
    if (new Date(Date.UTC(yil, oy - 1, kun)).getUTCMonth() !== oy - 1) return { xato: `${token} — bunday sana yo'q.` };
    iso = qur(yil);
  }
  return { iso };
}

// "2026-11-25" → "25-noyabr, chorshanba". Botda sanalar avval ISO
// shaklida chiqardi, odamlar esa `25.11` deb yozadi va "25-noyabr" deb
// gapiradi — tasdiqni o'qib, to'g'ri kun tushganini darhol ko'rish uchun.
const TG_OYLAR = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"];
const TG_HAFTA = ["yakshanba", "dushanba", "seshanba", "chorshanba", "payshanba", "juma", "shanba"];
function tgSanaKorinish(iso, { hafta = true } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  if (!m) return String(iso || "");
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const yil = m[1] !== todayTashkent().slice(0, 4) ? ` ${m[1]}` : "";
  return `${+m[3]}-${TG_OYLAR[+m[2] - 1]}${yil}` + (hafta ? `, ${TG_HAFTA[d.getUTCDay()]}` : "");
}

const TG_DARAJA_NOMI = { high: "Yuqori", medium: "O'rta", low: "Past", urgent: "Shoshilinch" };

// `/task` buyrug'i QATORNING boshida turishi kerak — xabarning boshida
// yoki oxirida. Xodimlar avval vazifani to'liq yozib, eng oxiriga
// `/task @ali 05.11 !yuqori` qo'shishni afzal ko'rishdi: matn yozilib
// bo'lgach kimga va qachongacha ekanini qo'shish tabiiyroq. Avval faqat
// xabar boshidagi `/task` tanilardi va bunday xabarga bot jim qolardi.
//
// Gap o'rtasidagi "/task deb yozing" buyruq HISOBLANMAYDI — u qator
// boshida emas. Bu tushuntirish xabarlaridan soxta vazifa ochilishining
// oldini oladi.
const TASK_BUYRUQ = /(^|\n)[ \t]*\/task(@\S+)?(?=\s|$)/i;

// `+Anhor` → faol loyiha. Brend nomi qo'lda yoziladi, shuning uchun
// nom to'liq yoki xatosiz yozilishi shart emas:
//   +anhor, +beruniy  → Anhor | Beruniy   (istalgan so'z boshi)
//   +eastbridge, +east_bridge, +East-Bridge → East Bridge School
//   +ulugbek          → Ulug'bek LC       (tutuq, bo'sh joy, belgi e'tiborsiz)
//   +granix           → Granix (aniq moslik "Granix press"dan ustun)
//   +anhr, +aqasoft, +voxa, +sokn → imlo xatosi kechiriladi
//   +Анхор            → kirillcha ham o'giriladi
// Ikki loyiha bir xil yaqin chiqsa yoki hech biri yaqin bo'lmasa —
// vazifa OCHILMAYDI va variantlar ko'rsatiladi: noto'g'ri loyihaga
// tushgan vazifani keyin hech kim sezmasligi mumkin, qayta yuborish
// esa bir soniya.
const TG_KIRILL = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "j", з: "z", и: "i", й: "y",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
  х: "x", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "", ы: "i", ь: "", э: "e", ю: "yu", я: "ya",
  ў: "o", қ: "q", ғ: "g", ҳ: "h",
};
const tgLoyihaNorm = (x) => String(x || "").toLowerCase()
  .replace(/[Ѐ-ӿ]/g, (h) => (h in TG_KIRILL ? TG_KIRILL[h] : h))
  .replace(/[^\p{L}\p{N}]+/gu, "");

// Ikki so'z orasidagi tahrir masofasi; qo'shni harflar o'rni
// almashgani ("anhro") bitta xato hisoblanadi.
function tgTahrirMasofasi(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const narx = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + narx);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

// Necha xato kechiriladi — so'z uzunligiga qarab. Qisqa so'zda bitta
// xato ham boshqa loyihaga aylantirib yuborishi mumkin.
const tgRuxsatXato = (n) => (n <= 3 ? 0 : n <= 5 ? 1 : n <= 9 ? 2 : 3);

async function tgLoyihaTop(xom, { royxat = true } = {}) {
  const r = await db.query(`select id, slug, label from projects where is_active order by label`);
  const kalit = tgLoyihaNorm(xom);
  const variantlar = r.rows.map((p) => ({
    ...p,
    toliq: tgLoyihaNorm(p.label),
    slugN: tgLoyihaNorm(p.slug),
    sozlar: String(p.label).split(/[\s|/,-]+/).map(tgLoyihaNorm).filter(Boolean),
  }));
  const royxatOf = (arr) => arr.map((p) => escHtmlTg(p.label)).join(", ");

  // 1. Aniq yoki boshidan mos — avvalgidek.
  const aniq = variantlar.filter((p) => p.toliq === kalit || p.slugN === kalit);
  const mos = aniq.length ? aniq : variantlar.filter((p) =>
    p.toliq.startsWith(kalit) || p.slugN.startsWith(kalit) || p.sozlar.some((x) => x.startsWith(kalit)));
  if (mos.length === 1) return { id: mos[0].id, label: mos[0].label, taxmin: false };
  if (mos.length > 1) {
    return { xato: `+${escHtmlTg(xom)} — bir nechta loyihaga mos: ${royxatOf(mos)}.\nAniqroq yozing va qayta yuboring.` };
  }

  // 2. Imlo xatosi. Kalit loyiha nomining o'zi, uning biror so'zi va
  //    nomning shu uzunlikdagi boshi bilan solishtiriladi ("+aqasof" →
  //    "aquasof"), eng yaqini olinadi.
  const ruxsat = tgRuxsatXato(kalit.length);
  if (ruxsat > 0) {
    const ball = variantlar.map((p) => {
      const nomzodlar = [p.toliq, p.slugN, ...p.sozlar];
      for (let n = kalit.length - 1; n <= kalit.length + 1; n++) {
        if (n > 0 && n < p.toliq.length) nomzodlar.push(p.toliq.slice(0, n));
      }
      // `t` — to'liq nomgacha masofa. Teng holatda hal qiladi: "+granx"
      // ikkala Granix'ning "granix" so'ziga bir xil yaqin, lekin to'liq
      // nomi "Granix" bo'lganiga ancha yaqinroq.
      return { p, m: Math.min(...nomzodlar.map((x) => tgTahrirMasofasi(kalit, x))), t: tgTahrirMasofasi(kalit, p.toliq) };
    }).filter((x) => x.m <= ruxsat);
    if (ball.length) {
      const eng = Math.min(...ball.map((x) => x.m));
      const tengi = ball.filter((x) => x.m === eng);
      const engT = Math.min(...tengi.map((x) => x.t));
      const golib = tengi.filter((x) => x.t === engT);
      if (golib.length === 1) return { id: golib[0].p.id, label: golib[0].p.label, taxmin: true };
      return {
        xato: `+${escHtmlTg(xom)} — qaysi loyiha ekani aniq emas: ${royxatOf(golib.map((x) => x.p))}.\n` +
          "Aniqroq yozing va qayta yuboring.",
      };
    }
  }
  return {
    // To'liq ro'yxat faqat ichki guruhda: turi belgilanmagan guruh
    // mijozniki bo'lishi mumkin, u yerda boshqa mijozlar nomi chiqmasin.
    xato: `+${escHtmlTg(xom)} — bunday loyiha topilmadi.\n` +
      (royxat ? `Loyihalar: ${royxatOf(variantlar)}.\n` : "Loyihalar ro'yxati — ilovada.\n") +
      "Vazifa ochilmadi, to'g'rilab qayta yuboring.",
  };
}

// Ichki guruh — faqat jamoa o'tiradigan guruh. Mijoz guruhi va hali
// turi belgilanmagan guruh (u ham mijozniki bo'lib chiqishi mumkin)
// ichki EMAS: u yerda bot jamoaning ichki ma'lumotini ko'rsatmasligi
// kerak.
const TG_ICHKI_TURLAR = new Set(["montaj", "dizayn", "video", "jamoa"]);
const tgIchkiGuruhmi = (group) => !!group && TG_ICHKI_TURLAR.has(group.kind);

// `oldin` — xabar TAHRIRLANGANDA shu xabardan avval ochilgan vazifa
// (tasks qatori). Unda vazifa qayta ochilmaydi, yangilanadi: xodim
// `+voha` yoki muddatni yozishni unutib, keyin xabarni tahrirlasa,
// bot buni ko'rmasdi va "Loyiha: belgilanmadi" bo'lib qolardi
// (2026-12-07). Xabarda YOZILMAGAN belgi (mas'ul, loyiha, muddat,
// daraja, teg) eski qiymatida qoladi — ilovada qilingan o'zgarish
// imlo tuzatish tahriri bilan bekor bo'lib ketmasin.
async function tgHandleTask(m, group, user, oldin = null) {
  const ichki = tgIchkiGuruhmi(group);
  const mijozGuruhi = group && group.kind === "mijoz";
  // Mijoz guruhida xato va izohlar guruhga EMAS, yozgan xodimga shaxsiy
  // boradi. Avval "+xyz — bunday loyiha topilmadi. Loyihalar: …" degan
  // javob agentlikning BARCHA mijozlari ro'yxatini boshqa mijozning
  // ko'z oldida chiqarardi (2026-11-20, simulyator).
  const javob = async (xom) => {
    const t = oldin ? String(xom).replace(/Vazifa ochilmadi/g, "Vazifa yangilanmadi") : xom;
    if (mijozGuruhi) {
      const r = user && user.telegram_chat_id
        ? await sendMsg(db, user.telegram_chat_id, `<i>«${escHtmlTg(group.title || "Mijoz guruhi")}» dagi /task:</i>\n\n${t}`)
        : { ok: false };
      if (r.ok) return null;
      return tgReply(m.chat.id, "Vazifa ochilmadi. Tafsilotni shaxsiy yubora olmadim — botga /start yozing.", {
        replyTo: m.message_id, threadId: m.message_thread_id,
      });
    }
    return tgReply(m.chat.id, t, { replyTo: m.message_id, threadId: m.message_thread_id });
  };

  if (!user || !user.is_active || user.access_status !== "active") {
    // Mijoz yoki begona odam `/task` yozsa — jim. "Ilovani oching"
    // degan ichki ko'rsatma ularga tushunarsiz va keraksiz edi.
    if (!ichki) return;
    return tgReply(m.chat.id, "Sizni xodimlar ro'yxatidan topa olmadim. Avval ilovani bir marta oching.", {
      replyTo: m.message_id, threadId: m.message_thread_id,
    });
  }
  // Guruh turi endi SHART EMAS: vazifa har qanday guruhda ochiladi.
  // Avval faqat `dizayn` guruhida ishlardi, ya'ni montaj yoki video
  // guruhida gap chiqsa, uni qo'lda ilovaga ko'chirish kerak edi.

  // Buyruq BUTUN matn bo'ylab tahlil qilinadi, faqat boshidan emas:
  // odam "Test 11.11.2026 !yuqori" deb yozsa ham ishlashi kerak edi,
  // avvalgi variant esa faqat birinchi bo'laklarni ko'rardi va sanani
  // sarlavha ichida qoldirib ketardi.
  // BIRINCHI QATOR — sarlavha (sana, daraja, @mas'ul, #teg o'shandan
  // olinadi), QOLGAN QATORLAR — tavsif. Avval butun matn bitta
  // sarlavhaga yopishib ketardi va tavsifni faqat javob orqali
  // berish mumkin edi.
  // Buyruq qaysi qatorda bo'lsa ham o'sha joydan olib tashlanadi. Qator
  // yangi qatorligicha qoladi: undagi qolgan belgilar (`@ali 05.11`)
  // pastdagi qatorma-qator tahlilda o'qiladi.
  const toliqMatn = (m.text || m.caption || "").replace(TASK_BUYRUQ, "$1");
  const botNomi = (await tgBotUsername()).toLowerCase();

  // Ilovada yangi vazifaga uch daraja qo'yiladi (`urgent` — eski
  // qiymat, faqat tarixda qoladi), shuning uchun "shoshilinch" ham
  // "yuqori"ga tushadi.
  const TG_DARAJA = {
    yuqori: "high", shoshilinch: "high", muhim: "high",
    "o'rta": "medium", orta: "medium", ortacha: "medium", "o'rtacha": "medium",
    past: "low",
  };
  // Tutuq belgisi telefonga qarab turlicha chiqadi: iPhone `’` qo'yadi,
  // boshqa klaviaturalar `‘`, `ʻ` yoki `` ` ``. Avval faqat ikkitasi
  // tanilardi va "!o’rta" darajaga aylanmay, matnda qolib ketardi.
  const tutuq = (x) => x.replace(/[’‘ʻʼ`´]/g, "'");

  let sana = null, soat = null, korsatilgan = null, daraja = null, xomLoyiha = null, sanaXato = null;
  const xomTeglar = [];

  // Bo'lak belgimi — QIYMATNI YOZMASDAN tekshiradi. Qator faqat
  // belgilardan iboratligini bilish uchun kerak: "06.11 uchrashuv"
  // qatorini tekshirayotib sanani yozib qo'ysak, u sarlavha qatori
  // bo'lib chiqqanda sana ikki marta ishlatilardi.
  // `yumshoq` — sananing erkin shakli ("6.11") ham qabul qilinsinmi.
  // Matn ichida qat'iy shakl talab qilinadi, aks holda "versiya 1.5"
  // kabi so'z sanaga aylanardi.
  const BELGI = {
    sana: (b, yumshoq) => (yumshoq || /^\d{2}\.\d{2}(\.\d{4})?$/.test(b)) && tgParseDate(b),
    // "16:9" (kadr nisbati) mos kelmaydi — daqiqa ikki raqamli.
    soat: (b) => /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(b),
    masul: (b) => /^@([A-Za-z0-9_]{3,})$/.exec(b),
    // `!` shart: busiz "shoshilinch" so'zi oddiy sarlavhadan ham
    // yulib olinardi.
    daraja: (b) => { const p = /^!(.+)$/.exec(b); return p && TG_DARAJA[tutuq(p[1]).toLowerCase()]; },
    teg: (b) => /^#([^\s#]{2,30})$/.exec(b),
    // `+Anhor` — loyiha. Harf bilan boshlanishi shart: "+998..."
    // telefon raqami loyiha bo'lib qolmasin.
    loyiha: (b) => /^\+(\p{L}[^\s+]{1,40})$/u.exec(b),
  };
  const belgimi = (b, yumshoq) => Object.values(BELGI).some((f) => f(b, yumshoq));

  // Belgini qo'llaydi. `true` — bo'lak yutildi va matnga kirmaydi.
  // Har turdan birinchisi yutadi (darajadan tashqari — eski xatti-
  // harakat saqlandi).
  function qolla(b, yumshoq) {
    let x;
    if (!sana && !sanaXato && (x = BELGI.sana(b, yumshoq))) {
      if (x.xato) sanaXato = x.xato; else sana = x.iso;
      return true;
    }
    if (!soat && (x = BELGI.soat(b))) { soat = `${x[1].padStart(2, "0")}:${x[2]}`; return true; }
    if ((x = BELGI.masul(b))) {
      // Botning o'zi belgilansa — e'tiborsiz qoldiriladi.
      if (x[1].toLowerCase() === botNomi) return true;
      if (!korsatilgan) { korsatilgan = x[1].toLowerCase(); return true; }
    }
    if ((x = BELGI.daraja(b))) { daraja = x; return true; }
    if ((x = BELGI.teg(b))) { xomTeglar.push(x[1]); return true; }
    if (!xomLoyiha && (x = BELGI.loyiha(b))) { xomLoyiha = x[1]; return true; }
    return false;
  }

  // QATORMA-QATOR. Odamlar belgilarni ko'pincha har birini alohida
  // qatorga yozishadi:
  //
  //   /task @ali
  //   06.11
  //   #dizayn
  //   TZ (AquaSoft)
  //
  // Avval faqat BIRINCHI qator o'qilardi: sarlavha "06.11" bo'lib
  // qolar, sana, teg va daraja esa tavsifga tushib ketardi.
  //
  // Endi qoida:
  //   • faqat belgilardan iborat qator — xabarning istalgan joyida
  //     o'qiladi va olib tashlanadi;
  //   • birinchi ODDIY matnli qator — sarlavha (undagi belgilar ham
  //     o'qiladi, eskisi kabi);
  //   • qolgani — tavsif. Tavsif ichidagi aralash qatorlarga
  //     ("@aquasoft bilan gaplashing") TEGILMAYDI: ular matnning bir
  //     qismi, buyruq emas.
  const qatorlar = toliqMatn.split("\n");
  const bolak = (q) => q.trim().split(/\s+/).filter(Boolean);
  const olinganQatorlar = new Set();
  const qolgan = [];
  let sarlavhaQatori = -1;
  // `/task` yozilgan qator. U BUYRUQ qatori: sarlavha undan oldin
  // yozilgan bo'lsa, undagi belgilar bittalab o'qiladi. Avval qatorda
  // bitta tanilmagan bo'lak (mas. `011.12` xatosi) bo'lsa, butun qator
  // tavsifga tushib ketardi — `@mas'ul`, `!daraja`, `#teg`, `+loyiha`
  // ham jimgina yo'qolardi (2026-12-11, "COVER (Granix)").
  const buyruqQatori = (m.text || m.caption || "")
    .split("\n")
    .findIndex((q) => /^[ \t]*\/task(@\S+)?(\s|$)/i.test(q));
  qatorlar.forEach((q, i) => {
    const b = bolak(q);
    if (!b.length) return;
    const yakka = b.length === 1;
    if (i === buyruqQatori && sarlavhaQatori >= 0) {
      // Buyruq qatorida sana erkin shaklda ham qabul qilinadi — u
      // yerda boshqa matn kutilmaydi. Tanilmagan bo'laklar tavsifda
      // qoladi, yo'qolmaydi.
      const qoldi = b.filter((x) => !qolla(x, true));
      if (qoldi.length) qatorlar[i] = qoldi.join(" ");
      else olinganQatorlar.add(i);
      return;
    }
    if (b.every((x) => belgimi(x, yakka))) {
      // Ikkinchi @mas'ul kabi yutilmagan bo'lak bo'lsa, qator tavsifda
      // qoladi — Instagram manzili kabi ma'lumot jim yo'qolmasin.
      const hammasi = b.map((x) => qolla(x, yakka)).every(Boolean);
      if (hammasi) olinganQatorlar.add(i);
      return;
    }
    if (sarlavhaQatori < 0) {
      sarlavhaQatori = i;
      olinganQatorlar.add(i);
      b.forEach((x, j) => { if (!qolla(x, j === 0)) qolgan.push(x); });
    }
  });
  const ozTavsif = qatorlar
    .filter((_, i) => !olinganQatorlar.has(i))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const sarlavha = qolgan.join(" ").trim();

  // Sana noto'g'ri bo'lsa vazifa OCHILMAYDI: noto'g'ri muddat bilan
  // ochilgan vazifani keyin hech kim sezmasligi mumkin, qayta yuborish
  // esa bir soniya (loyiha nomi xatosidagi kabi qoida).
  if (sanaXato) return javob(`${escHtmlTg(sanaXato)}\nVazifa ochilmadi, to'g'rilab qayta yuboring.`);

  // Teglar MAVJUDLARI ichidan topiladi — chatdan yangi teg yaratish
  // ro'yxatni tezda axlatga to'ldirardi. Tanilmagani javobda aytiladi.
  let tegIdlari = [];
  let tegNomlari = [];
  let tanilmaganTeglar = [];
  if (xomTeglar.length) {
    const tr = await db.query(`select id, name from tags where lower(name) = any($1::text[])`, [
      xomTeglar.map((x) => x.toLowerCase()),
    ]);
    const topildi = new Map(tr.rows.map((r) => [r.name.toLowerCase(), r.id]));
    tegIdlari = tr.rows.map((r) => r.id);
    tegNomlari = tr.rows.map((r) => r.name);
    tanilmaganTeglar = xomTeglar.filter((x) => !topildi.has(x.toLowerCase()));
  }

  // Javob bo'lsa, asl xabar ham tavsifga tushadi — mijozning gapi
  // yo'qolmasin. Ikkalasi bo'lsa ikkalasi saqlanadi: avval o'zingiz
  // yozgan tavsif, ostida javob berilgan xabar.
  const manba = m.reply_to_message;
  const manbaMatn = manba ? (manba.text || manba.caption || "").trim() : "";
  const izoh = [ozTavsif, manbaMatn].filter(Boolean).join("\n\n").slice(0, 2000) || null;
  const yakuniySarlavha = sarlavha || (izoh ? izoh.split("\n")[0].slice(0, 120) : "");
  // Sarlavha javob berilgan xabardan olingan va xabar bir qatorli bo'lsa,
  // tavsif sarlavhaning AYNAN takrori bo'lib qolardi — bildirishnomada
  // bir gap ikki marta chiqardi.
  const tavsif = izoh && izoh.trim() !== yakuniySarlavha.trim() ? izoh : null;
  if (!yakuniySarlavha) {
    return javob(
      "Vazifani yozing, eng oxiriga buyruqni qo'shing:\n\n" +
        "<pre>Banner kerak\nUch o'lchamda, rangi ko'k\n\n/task @ali 05.11 !yuqori +Anhor</pre>\n" +
        "Birinchi qator — sarlavha, qolgani — tavsif.\n" +
        "Bir qatorda ham bo'ladi: <code>/task Banner kerak</code>\n" +
        "Yoki xabarga javob qilib <code>/task</code> yuboring.\n\n" +
        "Belgilar — <code>/task</code> qatorida yoki har biri o'z qatorida:\n" +
        "<code>@ali</code> — kimga   <code>11.11</code> yoki <code>11.11.2026</code> — muddat\n" +
        "<code>14:30</code> — soat   <code>!yuqori</code> / <code>!o'rta</code> / <code>!past</code> — daraja\n" +
        "<code>#Reels</code> — teg   <code>+Anhor</code> — loyiha",
    );
  }

  // LOYIHA: avval forum mavzusi, keyin guruh. Mavzuli guruhda har
  // mavzu alohida loyiha bo'lishi mumkin va admin uni Boshqaruvda
  // allaqachon belgilay oladi — avval bu qiymat hech kim tomonidan
  // o'qilmasdi.
  let projectId = group.project_id || null;
  let loyihaTaxmin = null;   // imlo xatosidan topilgan bo'lsa: yozilgani
  if (m.message_thread_id) {
    const tp = await db.query(
      `select project_id from tg_topics where chat_id = $1 and thread_id = $2`,
      [m.chat.id, m.message_thread_id],
    );
    if (tp.rows[0] && tp.rows[0].project_id) projectId = tp.rows[0].project_id;
  }
  // Matnda `+Anhor` yozilgan bo'lsa — u hammasidan ustun. Guruh
  // loyihaga bog'lanmagan bo'lsa (umumiy jamoa guruhi), vazifa
  // avval loyihasiz ochilardi va ilovada qo'lda biriktirilardi.
  if (xomLoyiha) {
    const topildi = await tgLoyihaTop(xomLoyiha, { royxat: ichki || mijozGuruhi });
    if (topildi.xato) return javob(topildi.xato);
    projectId = topildi.id;
    if (topildi.taxmin) loyihaTaxmin = xomLoyiha;
  }
  if (oldin && !xomLoyiha) projectId = oldin.project_id;

  // MAS'UL: birinchi mos kelgan qoida yutadi.
  let masul = null;

  // 1. Buyruqda to'g'ridan-to'g'ri ko'rsatilgan.
  if (korsatilgan) {
    const u = await db.query(
      `select id from users where lower(username) = $1 and is_active and access_status = 'active'`,
      [korsatilgan],
    );
    if (!u.rows[0]) return javob(`@${escHtmlTg(korsatilgan)} — bunday faol xodim topilmadi.`);
    masul = u.rows[0].id;
  }
  // Tahrirda @ yozilmagan bo'lsa — hozirgi mas'ul(lar) qoladi.
  const masulSaqlanadi = !!(oldin && !korsatilgan && oldin.assignee_user_id);
  if (masulSaqlanadi) masul = oldin.assignee_user_id;
  // 2. XODIMNING xabariga javob bo'lsa — o'shanga. Mijoz `users` da
  //    yo'q, shuning uchun uning xabari avvalgidek faqat izoh bo'lib
  //    qoladi va zanjir pastga tushadi.
  if (!masul && manba && manba.from) {
    const mu = await tgFindUser(manba.from);
    if (mu && mu.is_active && mu.access_status === "active") masul = mu.id;
  }
  // 3. Guruhning standart mas'uli.
  if (!masul && group.assignee_id) masul = group.assignee_id;
  // 4. Guruh turiga mos loyiha roli.
  if (!masul && projectId) {
    // Mijoz guruhida so'rov odatda kontent haqida — loyihaning SMM'i.
    // Avval bu yerda `mijoz` yo'q edi va mijozning har bir so'rovi
    // mas'ulsiz backlog'ga tushib, hech kimning ro'yxatida chiqmasdi.
    const ROL = { montaj: "montajchi", video: "mobilograf", dizayn: "dizayner", mijoz: "smm" };
    const rol = ROL[group.kind];
    if (rol) {
      const pr = await db.query(
        `select p.user_id from permissions p
           join users u on u.id = p.user_id
          where p.project_id = $1 and p.role = $2 and u.is_active and u.access_status = 'active'
          limit 1`,
        [projectId, rol],
      );
      if (pr.rows[0]) masul = pr.rows[0].user_id;
    }
  }
  // 5. Dizayn guruhida eski zaxira: jamoada bitta faol dizayner bo'lsa.
  if (!masul && group.kind === "dizayn") {
    const d = await db.query(
      `select id from users where position = 'dizayner' and is_active and access_status = 'active'`,
    );
    if (d.rows.length === 1) masul = d.rows[0].id;
  }
  // 6. Baribir topilmadi — vazifa MAS'ULSIZ ochiladi. Guruhdagi gapni
  //    yo'qotgandan ko'ra, uni backlog'ga olib qo'yib, ilovada
  //    biriktirgan yaxshi.

  if (oldin) {
    if (!sana && oldin.due_date) { sana = oldin.due_date; soat = oldin.due_time ? String(oldin.due_time).slice(0, 5) : soat; }
    if (!daraja && oldin.priority && oldin.priority !== "no_priority") daraja = oldin.priority;
  }

  try {
    let taskId;
    let oldinNom = null;
    if (oldin) {
      taskId = oldin.id;
      const eski = await db.query(`${TASK_ROW_SQL} where t.id = $1`, [taskId]);
      const [eskiTask] = await attachTags([shapeTaskRow(eski.rows[0])]);
      oldinNom = eskiTask.assigneeName || null;
      const yangiHolat = oldin.status === "backlog" && sana && masul ? "todo" : oldin.status;
      await db.query(
        `update tasks set project_id = $2, title = $3, description = $4, due_date = $5, due_time = $6,
                priority = $7, status = $8, updated_at = now()
          where id = $1`,
        [taskId, projectId, yakuniySarlavha.slice(0, 200), tavsif, sana, sana ? soat : null,
         daraja || "no_priority", yangiHolat],
      );
      if (!masulSaqlanadi) await setTaskAssignees(db, taskId, masul ? [masul] : []);
      if (xomTeglar.length) {
        await db.query(`delete from task_tags where task_id = $1`, [taskId]);
        for (const tagId of tegIdlari) {
          await db.query(`insert into task_tags (task_id, tag_id) values ($1,$2) on conflict do nothing`, [taskId, tagId]);
        }
      } else {
        const et = await db.query(
          `select g.name from task_tags tt join tags g on g.id = tt.tag_id where tt.task_id = $1 order by g.name`, [taskId]);
        tegNomlari = et.rows.map((r) => r.name);
      }
      const eD = oldin.due_date || "", yD = sana || "";
      if (eD !== yD) await logTaskActivity(taskId, user.id, "deadline_change", { detail: `${eD}:${yD}` });
      if ((oldin.priority || "no_priority") !== (daraja || "no_priority")) {
        await logTaskActivity(taskId, user.id, "priority_change", { detail: `${oldin.priority}:${daraja || "no_priority"}` });
      }
    } else {
    const ins = await db.query(
      `insert into tasks (project_id, title, description, due_date, due_time, created_by, status, priority, tg_chat_id, tg_message_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       -- Indeks QISMAN (null'lar kirmaydi), shuning uchun shart shu
       -- yerda ham takrorlanishi kerak — aks holda Postgres indeksni
       -- topa olmaydi va "no unique constraint" xatosini beradi.
       on conflict (tg_chat_id, tg_message_id)
         where tg_chat_id is not null and tg_message_id is not null
         do nothing
       returning id`,
      // Soat sanasiz ma'nosiz (u muddatning soati), shuning uchun
      // faqat sana bilan birga yoziladi.
      [projectId, yakuniySarlavha.slice(0, 200), tavsif, sana, sana ? soat : null,
       user.id, sana && masul ? "todo" : "backlog", daraja || "no_priority",
       m.chat.id, m.message_id],
    );
    if (!ins.rows[0]) return javob("Bu xabardan vazifa allaqachon ochilgan.");
    taskId = ins.rows[0].id;
    await setTaskAssignees(db, taskId, masul ? [masul] : []);
    for (const tagId of tegIdlari) {
      await db.query(`insert into task_tags (task_id, tag_id) values ($1,$2) on conflict do nothing`, [taskId, tagId]);
    }
    await logTaskActivity(taskId, user.id, "created");
    }

    const r = await db.query(`${TASK_ROW_SQL} where t.id = $1`, [taskId]);
    const [task] = await attachTags([shapeTaskRow(r.rows[0])]);
    // Mas'ulga shaxsiy xabar — ilovadagi oddiy vazifa bilan bir xil.
    // O'ziga o'zi ochgan bo'lsa — yo'q: tasdiqni hozirgina ko'rdi,
    // "Sizga @o'zingiz tomonidan vazifa biriktirildi" ortiqcha takror.
    const masulYangi = !oldin || (!masulSaqlanadi && String(masul || "") !== String(oldin.assignee_user_id || ""));
    if (oldin && masulYangi) {
      await logTaskActivity(taskId, user.id, "assignment_change", {
        detail: `${oldinNom || "Biriktirilmagan"}:${task.assigneeName || "Biriktirilmagan"}`,
      });
    }
    if (masul && masul !== user.id && masulYangi) {
      notifyTaskAssigned(db, { assigneeUserId: masul, task, actorUsername: user.username })
        .catch((e) => console.error("tgHandleTask notify:", e.message));
    }

    // Tasdiq ataylab batafsil: kim, qaysi loyiha, qaysi muddat —
    // noto'g'ri biriktirish darhol ko'rinib tursin.
    const kim = task.assignees && task.assignees[0] ? task.assignees[0].name : null;
    const batafsil =
      `✅ ${oldin ? "Vazifa yangilandi" : "Vazifa ochildi"} — <b>${escHtmlTg(yakuniySarlavha.slice(0, 120))}</b>\n` +
        (kim
          ? `Mas'ul: ${escHtmlTg(kim)}\n`
          : "Mas'ul: <b>belgilanmadi</b> — ilovada biriktiring\n") +
        (task.projectLabel
          ? `Loyiha: ${escHtmlTg(task.projectLabel)}` +
            // Xato yozilgan nomdan topilgan — kim yozgan bo'lsa ko'rib
            // olsin, noto'g'ri tushgan bo'lsa ilovada bir bosishda tuzatadi.
            (loyihaTaxmin ? ` <i>(«+${escHtmlTg(loyihaTaxmin)}» deb yozilgan edi)</i>` : "") + "\n"
          : "Loyiha: <b>belgilanmadi</b> — keyingi safar <code>+Anhor</code> kabi yozing\n") +
        (sana ? `Muddat: ${tgSanaKorinish(sana)}${soat ? ", " + soat : ""}` +
            (sana < todayTashkent() ? ` — <b>⚠️ o'tib ketgan</b>, vazifa kechikkan bo'lib ochildi` : "") + "\n"
          : oldin ? "Muddat qo'yilmagan\n" : "Muddat qo'yilmagan (backlog)\n") +
        (soat && !sana ? "Soat sanasiz saqlanmadi — sanani ham yozing\n" : "") +
        (daraja ? `Daraja: ${TG_DARAJA_NOMI[daraja]}\n` : "") +
        // Nomi bilan: "2 ta" deyilsa, to'g'ri teg tushganini bilib bo'lmasdi.
        (tegNomlari.length ? `Teg: ${tegNomlari.map((x) => "#" + escHtmlTg(x)).join(" ")}\n` : "") +
        (tanilmaganTeglar.length
          ? `Tanilmagan teg: ${tanilmaganTeglar.map((x) => "#" + escHtmlTg(x)).join(", ")}\n`
          : "") +
        `Ilovada: Vazifalar bo'limi`;
    // Mijoz guruhida — faqat qisqa tasdiq. Kim mas'ul, qaysi muddat,
    // "belgilanmadi — ilovada biriktiring" kabi ichki ish mijozga
    // ko'rinmasligi kerak; batafsil tasdiq yozgan xodimga shaxsiy keladi.
    // Tahrirda yangi xabar yuborilmaydi: botning o'sha tasdig'i joyida
    // yangilanadi, guruh takror xabarlar bilan to'lmasin.
    if (oldin) {
      const yangi = batafsil + "\n<i>✏️ Xabar tahriri bo'yicha yangilandi</i>";
      const joyida = !mijozGuruhi && oldin.tg_reply_message_id
        ? await tgEditMessage(m.chat.id, Number(oldin.tg_reply_message_id), yangi)
        : false;
      // Eski tasdiqni tahrirlab bo'lmasa — jim qolinmaydi, yangisi
      // yuboriladi. Avval vazifa yangilanar, guruhda esa eski loyiha
      // turaverardi va tahrir ishlamagandek ko'rinardi (2026-12-26).
      if (!joyida) {
        const t = await javob(yangi);
        if (!mijozGuruhi && t && t.message_id) {
          await db.query(`update tasks set tg_reply_message_id = $2 where id = $1`, [taskId, t.message_id])
            .catch((e) => console.error("tg_reply_message_id yozilmadi:", e.message));
        }
      }
      return;
    }
    let tasdiq;
    if (mijozGuruhi) {
      tasdiq = await tgReply(m.chat.id, "✅ Qabul qilindi — jamoa ishga oldi.", {
        replyTo: m.message_id, threadId: m.message_thread_id,
      });
      await javob(batafsil);
    } else {
      tasdiq = await javob(batafsil);
    }
    // Shu xabarga javob yozilsa izoh bo'lib tushadi — quyidagi
    // tgHandleIzoh shu id bo'yicha vazifani topadi.
    if (tasdiq && tasdiq.message_id) {
      await db
        .query(`update tasks set tg_reply_message_id = $2 where id = $1`, [taskId, tasdiq.message_id])
        .catch((e) => console.error("tg_reply_message_id yozilmadi:", e.message));
    }
  } catch (e) {
    console.error("tgHandleTask xato:", e.message);
    await javob("Vazifa ochilmadi — xatolik yuz berdi.");
  }
}

// ── Guruhdan IZOH ────────────────────────────────────────────────────
// Bot "Vazifa ochildi" deb yozgan xabarga javob yozilsa, matn o'sha
// vazifaga izoh bo'lib tushadi. Boshqa xabarga javob bo'lsa — bu
// bizning ishimiz emas, `false` qaytariladi va xabar odatdagidek
// davom etadi.
//
// Ruxsat ilovadagi bilan bir xil (canCommentOnTask): admin yoki
// vazifaning mas'uli.
async function tgHandleIzoh(m, user, group) {
  const manba = m.reply_to_message;
  if (!manba) return false;
  const matn = (m.text || m.caption || "").trim();
  if (!matn) return false;

  const r = await db.query(
    `select id from tasks where tg_chat_id = $1 and tg_reply_message_id = $2`,
    [m.chat.id, manba.message_id],
  );
  const vazifa = r.rows[0];
  if (!vazifa) return false;

  const javob = (t) => tgReply(m.chat.id, t, { replyTo: m.message_id, threadId: m.message_thread_id });
  if (!user || !user.is_active || user.access_status !== "active") {
    // Mijoz botning "Qabul qilindi" xabariga javob yozsa — bu oddiy
    // suhbat, unga ichki ko'rsatma yozilmaydi.
    if (!tgIchkiGuruhmi(group)) return false;
    await javob("Sizni xodimlar ro'yxatidan topa olmadim. Avval ilovani bir marta oching.");
    return true;
  }
  const meniki = await db.query(`select 1 from task_assignees where task_id = $1 and user_id = $2`, [
    vazifa.id,
    user.id,
  ]);
  if (!isAdminRole(user.role) && !meniki.rows[0]) {
    await javob("Bu vazifaga izoh qoldira olmaysiz — faqat admin yoki vazifa mas'uli yoza oladi.");
    return true;
  }

  await logTaskActivity(vazifa.id, user.id, "comment", { body: matn.slice(0, 4000) });
  await javob("💬 Izoh qo'shildi.");
  return true;
}

function escHtmlTg(t) {
  return String(t == null ? "" : t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}

// ── /vazifalar ───────────────────────────────────────────────────────
// "Kimda qanday ish bor" degan savolga javob.
//
//   /vazifalar          — o'zingizniki
//   /vazifalar @ali     — bitta xodimniki (faqat admin)
//   /vazifalar hamma    — hammasi, odamlar bo'yicha (faqat admin)
//
// Ro'yxat GURUHGA EMAS, so'ragan odamga SHAXSIY yuboriladi. Sabab:
// dizayn guruhida mijozlar ham o'tiradi — `/task` oqimi aynan mijoz
// xabariga javob berish uchun qurilgan — ichki ish taqsimoti esa
// ularga ko'rinmasligi kerak. Guruhda faqat "yubordim" degan bir
// qator qoladi, ya'ni guruh ham ifloslanmaydi.
const TG_OCHIQ_HOLATLAR = ["backlog", "todo", "in_progress", "review"];
const TG_HOLAT_NOMI = {
  backlog: "rejada",
  todo: "boshlanmagan",
  in_progress: "jarayonda",
  review: "tekshiruvda",
};

// userIds = null bo'lsa — hamma xodim.
async function tgVazifalarniOl(userIds) {
  const r = await db.query(
    `select ta.user_id,
            coalesce(nullif(trim(concat(u.first_name,' ',u.last_name)), ''), u.full_name, u.username) as kim,
            t.title, t.status, t.due_date,
            p.label as project_label
       from task_assignees ta
       join tasks t on t.id = ta.task_id
       join users u on u.id = ta.user_id
       left join projects p on p.id = t.project_id
      where t.status = any($1::text[])
        and u.is_active
        and ($2::uuid[] is null or ta.user_id = any($2::uuid[]))
      order by kim, (t.due_date is null), t.due_date, t.title`,
    [TG_OCHIQ_HOLATLAR, userIds],
  );
  return r.rows;
}

// Mas'ulsiz ochiq vazifalar. Guruhda `/task` mas'ulni topa olmasa
// vazifa egasiz ochiladi va ilovada biriktirilishi kerak — lekin bot
// ro'yxatlari faqat `task_assignees` orqali qurilgani uchun bunday
// vazifa admin menyusida HAM, `/vazifalar hamma` da HAM ko'rinmasdi.
// Ya'ni eng ko'p e'tibor kerak bo'lgan ish eng ko'rinmas edi
// (2026-11-20, simulyator).
async function tgMasulsizOl() {
  const r = await db.query(
    `select '0' as user_id, 'Mas''ulsiz — biriktirish kerak' as kim,
            t.title, t.status, t.due_date, p.label as project_label
       from tasks t
       left join projects p on p.id = t.project_id
      where t.status = any($1::text[])
        and t.assignee_staff_id is null
        and not exists (select 1 from task_assignees ta where ta.task_id = t.id)
      order by (t.due_date is null), t.due_date, t.created_at desc`,
    [TG_OCHIQ_HOLATLAR],
  );
  return r.rows;
}

// Telegram xabari 4096 belgidan oshmasligi kerak, shuning uchun har
// odamga ko'pi bilan 12 ta ish va umumiy uzunlikka ham chegara.
const TG_MAX_ISH = 12;
const TG_MAX_BELGI = 3600;

function tgVazifalarMatn(rows, bugun) {
  if (!rows.length) return null;
  const odamlar = new Map();
  for (const r of rows) {
    const k = String(r.user_id);
    if (!odamlar.has(k)) odamlar.set(k, { kim: r.kim, ishlar: [] });
    odamlar.get(k).ishlar.push(r);
  }
  const bloklar = [];
  let uzunlik = 0;
  let kesildi = 0;
  for (const o of odamlar.values()) {
    const kech = o.ishlar.filter((t) => t.due_date && t.due_date < bugun).length;
    const qatorlar = o.ishlar.slice(0, TG_MAX_ISH).map((t) => {
      const muddat = t.due_date
        ? (t.due_date < bugun ? `⚠ ${tgSanaKorinish(t.due_date, { hafta: false })} (o'tgan)` : tgSanaKorinish(t.due_date, { hafta: false }))
        : "muddatsiz";
      const loyiha = t.project_label ? ` · ${escHtmlTg(t.project_label)}` : "";
      return `• ${escHtmlTg(t.title)}\n   ${muddat} · ${TG_HOLAT_NOMI[t.status] || t.status}${loyiha}`;
    });
    const qoldi = o.ishlar.length - qatorlar.length;
    const blok =
      `<b>${escHtmlTg(o.kim)}</b> — ${o.ishlar.length} ta ochiq ish` +
      (kech ? `, shundan <b>${kech} ta muddati o'tgan</b>` : "") + "\n" +
      qatorlar.join("\n") +
      (qoldi > 0 ? `\n   …va yana ${qoldi} ta` : "");
    if (uzunlik + blok.length > TG_MAX_BELGI) { kesildi++; continue; }
    uzunlik += blok.length + 2;
    bloklar.push(blok);
  }
  return bloklar.join("\n\n") + (kesildi ? `\n\n…va yana ${kesildi} ta xodim — to'liq ro'yxat ilovada.` : "");
}

// ── MENYU (shaxsiy chat) ─────────────────────────────────────────────
// Inline tugmalar faqat SHAXSIY chatda ko'rsatiladi: guruhda ichki
// ma'lumot (kimda qancha ish bor, qaysi loyiha qarzda) mijozlarga
// ko'rinib qolardi, ustiga har bosish guruhni ifloslantirardi.
//
// callback_data 64 baytdan oshmasligi kerak, shuning uchun kodlar
// qisqa: m=menyu, v=mening ishlarim, x=xodimlar, x:<uuid>=bitta
// xodim, p=loyihalar.
// Loyiha holati — ilova paneli (projStatus) va devor ekrani bilan AYNAN
// bir xil qoida. Reja KUNLIK: davrning necha kuni o'tganiga teng.
// Farq = bajarilgan − reja:
//   > +2 → 🟢 Oldinda · ±2 → 🔵 Rejada · −3…−12 → 🟡 Ortda · < −12 → 🔴 Jiddiy ortda
function tgRejaFoizi(cycle, bugun) {
  const jami = dayDiff(cycle.period_start, cycle.period_end) + 1;
  if (jami <= 0) return 0;
  const otdi = Math.min(jami, Math.max(0, dayDiff(cycle.period_start, bugun) + 1));
  return Math.round((otdi / jami) * 100);
}
function tgLoyihaHolati(foiz, reja) {
  const farq = foiz - reja;
  if (farq > 2) return { belgi: "🟢", nom: "Oldinda" };
  if (farq < -12) return { belgi: "🔴", nom: "Jiddiy ortda" };
  if (farq < -2) return { belgi: "🟡", nom: "Ortda" };
  return { belgi: "🔵", nom: "Rejada" };
}

async function tgLoyihalarMatn(user) {
  const r = isAdminRole(user.role)
    ? await db.query(`select * from projects where is_active = true and has_plan order by created_at`)
    : await db.query(
        `select pr.* from projects pr
           join permissions p on p.project_id = pr.id
          where pr.is_active = true and pr.has_plan and p.user_id = $1
          order by pr.created_at`,
        [user.id],
      );
  if (!r.rows.length) return "Sizga biriktirilgan, kontent rejasi bor loyiha yo'q.";
  const bugun = todayTashkent();
  const bloklar = [];
  for (const project of r.rows) {
    const sm = await getProjectCycleSummary(db, project);
    // Foiz — ball bo'yicha (1 post = 4 stories), lib/notify.js →
    // projectPct: panel va TV bilan bitta qoida (2026-11-10). Avval shu
    // yerda alohida, teng sanash bilan hisoblanardi.
    const foiz = projectPct(sm.doneK, sm.cycle.posts_target, sm.doneS, sm.cycle.stories_target);
    const kunlar = dayDiff(bugun, sm.cycle.period_end);
    const reja = tgRejaFoizi(sm.cycle, bugun);
    // "Bajarildi" — har tur o'z rejasiga yetganda, panel va TV kabi.
    // Avval yaxlitlangan `foiz >= 100` edi: 199/200 da bot
    // "Bajarildi", panel va TV esa "Oldinda" ko'rsatardi.
    const bajarildi =
      sm.cycle.posts_target + sm.cycle.stories_target > 0 &&
      sm.doneK >= sm.cycle.posts_target &&
      sm.doneS >= sm.cycle.stories_target;
    const holat = sm.outstandingDebt
      ? { belgi: "🔴", nom: "Qarz" }
      : bajarildi
        ? { belgi: "🟢", nom: "Bajarildi" }
        : tgLoyihaHolati(foiz, reja);
    const rejaQism = sm.outstandingDebt || bajarildi ? "" : ` (reja ${reja}%)`;
    let blok =
      `${holat.belgi} <b>${escHtmlTg(project.label)}</b> — ${foiz}% · ${holat.nom}${rejaQism}\n` +
      `   Post ${sm.doneK}/${sm.cycle.posts_target} · Stories ${sm.doneS}/${sm.cycle.stories_target} · ` +
      (kunlar >= 0 ? `${kunlar} kun qoldi` : `muddat ${-kunlar} kun oldin tugagan`);
    if (sm.outstandingDebt) {
      const d = sm.outstandingDebt;
      const qp = d.totalPosts != null ? d.totalPosts : d.remainingPosts;
      const qs = d.totalStories != null ? d.totalStories : d.remainingStories;
      blok += `\n   ⚠ Qarz: ${qp} post, ${qs} stories`;
    }
    bloklar.push(blok);
  }
  return bloklar.join("\n\n");
}

// Ochiq ishi bor xodimlar va ularning soni — menyudagi tugmalar uchun.
async function tgXodimlarSoni() {
  const r = await db.query(
    `select ta.user_id,
            coalesce(nullif(trim(concat(u.first_name,' ',u.last_name)), ''), u.full_name, u.username) as kim,
            count(*)::int as n
       from task_assignees ta
       join tasks t on t.id = ta.task_id
       join users u on u.id = ta.user_id
      where t.status = any($1::text[]) and u.is_active
      group by ta.user_id, kim
      order by n desc, kim`,
    [TG_OCHIQ_HOLATLAR],
  );
  return r.rows;
}

const TG_ORQAGA = (kod) => ({ text: "« Orqaga", callback_data: kod });

// ── TV EKRAN: MEHMON REJIMI (2026-11-30, egasi) ───────────────────────
// Ofisga begona odam kelsa, televizordagi loyihalar kartalari (qaysi
// mijoz rejadan qancha ortda) ko'rinmasligi kerak. Xodim botdagi
// tugmani bosadi — TV (nasaf-wall-screen) loyihalar o'rniga vazifalar
// doskasini ko'rsatadi; mehmon ketgach ikkinchi tugma bilan qaytadi.
// Holat `app_settings` da; TV uni har ~6 soniyada o'qiydi.
// Kalit nomi TV'dagi server/lib/vazifalar.js bilan BIR XIL bo'lishi shart.
const TV_REJIM_KALIT = "tv_ekran_rejimi";
const TV_TUGMA_VAZIFALAR = "🙈 TV: vazifalar";
const TV_TUGMA_LOYIHALAR = "📺 TV: loyihalar";
// 2026-11-30 ning birinchi versiyasidagi yozuv — o'sha klaviatura
// xodimlarda hali turgan bo'lishi mumkin.
const TV_TUGMA_LOYIHALAR_ESKI = "📊 TV: loyihalar";

// ── PASTKI MENYU (reply keyboard, 2026-11-30, egasi) ──────────────────
// Yozish maydoni tagida doim turadigan tugmalar; yonidagi ⌨️ belgisi
// bilan yig'iladi/ochiladi. Har bir tugma oddiy matn yuboradi —
// tgHandleShaxsiy uni tanib, tegishli ekranni YANGI xabar qilib
// yuboradi (ichidagi inline tugmalar avvalgidek ishlaydi).
const PASTKI = {
  vazifalarim: "📋 Vazifalarim",
  loyihalar: "📊 Loyihalar holati",
  xodimlar: "👥 Xodimlar vazifalari",
};
function tgPastkiMenyu(user) {
  const qatorlar = [[{ text: PASTKI.vazifalarim }, { text: PASTKI.loyihalar }]];
  if (isAdminRole(user.role)) qatorlar.push([{ text: PASTKI.xodimlar }]);
  qatorlar.push([{ text: TV_TUGMA_VAZIFALAR }, { text: TV_TUGMA_LOYIHALAR }]);
  // `is_persistent: true` EMAS: u menyuni doim ochiq ushlab turadi va
  // yozish maydoni yonidagi ⌨️ (yig'ish/ochish) belgisi umuman
  // chiqmaydi. Egasi aynan shu belgini xohladi (2026-11-30).
  return { keyboard: qatorlar, resize_keyboard: true, is_persistent: false };
}

async function tvRejimOl() {
  const r = await db.query(`select value, updated_at from app_settings where key = $1`, [TV_REJIM_KALIT]);
  const v = (r.rows[0] && r.rows[0].value) || {};
  return {
    rejim: v.rejim === "vazifalar" ? "vazifalar" : "loyihalar",
    kim: v.kim || null,
    vaqt: r.rows[0] ? r.rows[0].updated_at : null,
  };
}

async function tvRejimQoy(rejim, user) {
  const kim = (user.first_name || user.full_name || user.username || "").trim() || null;
  await db.query(
    `insert into app_settings (key, value, updated_at) values ($1, $2::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [TV_REJIM_KALIT, JSON.stringify({ rejim, kim })],
  );
}

function tvSoat(ts) {
  const d = new Date(new Date(ts).getTime() + 5 * 60 * 60 * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

// `buyruq`: "vazifalar" | "loyihalar" — o'rnatish, null — faqat holat.
async function tvJavob(user, buyruq) {
  const oldin = await tvRejimOl();
  if (buyruq && buyruq !== oldin.rejim) {
    await tvRejimQoy(buyruq, user);
    return buyruq === "vazifalar"
      ? "🙈 <b>TV: mehmon rejimi yoqildi</b>\n\n" +
          "Loyihalar o'rniga vazifalar doskasi chiqadi (2–3 soniyada).\n" +
          `Mehmon ketgach «${TV_TUGMA_LOYIHALAR}» ni bosing.`
      : "📊 <b>TV: loyihalar qaytdi</b>\n\nEkran odatiy holatiga qaytadi (2–3 soniyada).";
  }
  const hozir = oldin.rejim === "vazifalar" ? "🙈 vazifalar (mehmon rejimi)" : "📊 loyihalar";
  const qachon = oldin.kim && oldin.vaqt ? `\n<i>${escHtmlTg(oldin.kim)} · ${tvSoat(oldin.vaqt)}</i>` : "";
  return (
    (buyruq ? "Ekran allaqachon shu holatda.\n\n" : "📺 <b>TV ekran</b>\n\n") +
    `Hozir: <b>${hozir}</b>${qachon}\n\n` +
    `Mehmon kelsa — «${TV_TUGMA_VAZIFALAR}», ketgach — «${TV_TUGMA_LOYIHALAR}». Tugmalar pastki menyuda.`
  );
}

async function tgEkran(kod, user) {
  const admin = isAdminRole(user.role);
  const bugun = todayTashkent();

  if (kod === "v") {
    const rows = await tgVazifalarniOl([user.id]);
    return {
      text: "<b>📋 Mening vazifalarim</b>\n\n" + (tgVazifalarMatn(rows, bugun) || "Ochiq ish yo'q."),
      markup: { inline_keyboard: [[TG_ORQAGA("m")]] },
    };
  }

  if (kod === "x" && admin) {
    const odamlar = await tgXodimlarSoni();
    const tugmalar = odamlar.slice(0, 20).map((o) => [
      { text: `${o.kim} — ${o.n} ta`, callback_data: `x:${o.user_id}` },
    ]);
    const masulsiz = await tgMasulsizOl();
    if (masulsiz.length) tugmalar.unshift([{ text: `❔ Mas'ulsiz — ${masulsiz.length} ta`, callback_data: "x:0" }]);
    tugmalar.push([TG_ORQAGA("m")]);
    return {
      text: odamlar.length || masulsiz.length
        ? "<b>👥 Xodimlar vazifalari</b>\n\nKimni ko'ramiz?"
        : "<b>👥 Xodimlar vazifalari</b>\n\nHech kimda ochiq ish yo'q.",
      markup: { inline_keyboard: tugmalar },
    };
  }

  if (kod === "x:0" && admin) {
    const rows = await tgMasulsizOl();
    return {
      text: "<b>❔ Mas'ulsiz vazifalar</b>\n\n" +
        (tgVazifalarMatn(rows, bugun) || "Hammasi biriktirilgan.") +
        (rows.length ? "\n\n<i>Ilovada Vazifalar bo'limida mas'ul tanlang.</i>" : ""),
      markup: { inline_keyboard: [[TG_ORQAGA("x")], [{ text: "« Bosh menyu", callback_data: "m" }]] },
    };
  }

  if (kod.startsWith("x:") && admin) {
    const rows = await tgVazifalarniOl([kod.slice(2)]);
    const kim = rows[0] ? rows[0].kim : "Xodim";
    return {
      text: `<b>${escHtmlTg(kim)}</b>\n\n` + (tgVazifalarMatn(rows, bugun) || "Ochiq ish yo'q."),
      markup: { inline_keyboard: [[TG_ORQAGA("x")], [{ text: "« Bosh menyu", callback_data: "m" }]] },
    };
  }

  if (kod === "p") {
    return {
      text: "<b>📊 Loyihalar holati</b>\n\n" + (await tgLoyihalarMatn(user)),
      markup: { inline_keyboard: [[TG_ORQAGA("m")]] },
    };
  }

  // Asosiy menyu (noma'lum kod ham shu yerga tushadi).
  const k = [[{ text: "📋 Mening vazifalarim", callback_data: "v" }]];
  if (admin) k.push([{ text: "👥 Xodimlar vazifalari", callback_data: "x" }]);
  k.push([{ text: "📊 Loyihalar holati", callback_data: "p" }]);
  k.push([{ text: "📺 TV ekran", callback_data: "tv" }]);
  k.push([appOpenButton().inline_keyboard[0][0]]);
  const ism = (user.first_name || user.full_name || user.username || "").trim();
  return {
    text: `<b>Nasaf Digital — menyu</b>\n\n${ism ? escHtmlTg(ism) + ", s" : "S"}alom! Kerakli bo'limni tanlang.`,
    markup: { inline_keyboard: k },
  };
}

// Guruhda bot belgilanganda chiqadigan karta. Ma'lumotning O'ZI
// bu yerda ko'rsatilmaydi — faqat nima qilish mumkinligi va
// tugmalar. Natija har doim shaxsiy keladi (pastdagi
// tgHandleCallback'ga qarang), chunki guruhda mijozlar o'tiradi.
async function tgHandleEslatma(m, group, user) {
  // Begona odam (mijoz, mehmon) botni belgilasa — jim turamiz.
  // Ichki yo'riqnomani ularga ko'rsatishning ma'nosi yo'q.
  if (!user || !user.is_active || user.access_status !== "active") return;

  const bot = await tgBotUsername();
  const satrlar = [
    "<b>Nasaf Digital bot</b>",
    "",
    "Shu guruhda:",
    "• Vazifani yozing, oxiriga <code>/task @ali 05.11</code> qo'shing — yangi vazifa ochiladi",
    "   Birinchi qator — sarlavha, qolgani — tavsif",
    "   Bir qatorda ham bo'ladi: <code>/task Banner kerak</code>",
    "   Xabarga javob qilib <code>/task</code> — o'sha xabar izohga tushadi",
    "• Botning «Vazifa ochildi» xabariga javob yozsangiz — vazifaga izoh bo'lib tushadi",
    "",
    "<code>/task</code> qatoriga yoki <b>har birini alohida qatorga</b>:",
    "   <code>@ali</code> kimga · <code>11.11</code> muddat · <code>14:30</code> soat",
    "   <code>!yuqori</code> / <code>!o'rta</code> / <code>!past</code> daraja · <code>#Reels</code> teg",
    "   <code>+Anhor</code> loyiha (nomining boshi yetarli: <code>+east</code>, <code>+ulugbek</code>)",
    "",
    "• <code>/vazifalar</code> — ochiq ishlar ro'yxati",
    "",
    "<i>Ro'yxatlar guruhga emas, sizga shaxsiy keladi.</i>",
  ];
  const tugmalar = [
    [
      { text: "📋 Vazifalarim", callback_data: "v" },
      { text: "📊 Loyihalar", callback_data: "p" },
    ],
  ];
  // Mini App tugmasi guruhda ishlamaydi — o'rniga shaxsiy chatga havola.
  if (bot) tugmalar.push([{ text: "📱 To'liq menyu", url: `https://t.me/${bot}?start=menu` }]);

  await tgReply(m.chat.id, satrlar.join("\n"), {
    replyTo: m.message_id,
    threadId: m.message_thread_id,
    replyMarkup: { inline_keyboard: tugmalar },
  });
}

// ═══════════════════════════════════════════════════════════════════════
// TASDIQLANGAN ISHNI MIJOZ GURUHIGA YUBORISH
//
// Muammo: montajchi ichki "Montaj" guruhida tekshiruvdan o'tgan videoni
// mijoz guruhiga QO'LDA ko'chirardi — va esdan chiqarardi.
//
// Yechim: ichki guruhdagi xabarga reaksiya qo'yilsa, bot uni o'zi
// ko'chiradi. Reaksiya tanlangani bejiz emas: u xabarning yonida
// turadi, hech narsa yozish va eslab qolish kerak emas.
//
//   👍  bu ish tayyor  → manba guruhiga qarab Kontent yoki Dizayn
//   🔥  bu stories     → Stories
//
// Ikkita belgi uchta manzilni qoplaydi, chunki yo'nalishning yarmini
// manba guruhining O'ZI aytib turadi: montaj guruhidan chiqqan ish
// kontentga, dizayn guruhidan chiqqani dizaynga ketadi.
// ═══════════════════════════════════════════════════════════════════════

// "auto" — manba guruh turidan kelib chiqadi (pastdagi jadval).
const NASHR_EMOJI = { "\u{1F44D}": "auto", "\u{1F525}": "stories" };
// Qaysi guruhdan chiqqan ish qayerga boradi.
const NASHR_MANBA = { montaj: "kontent", dizayn: "dizayn" };
// Faqat tayyor ish ko'chiriladi: matnga qo'yilgan reaksiya oddiy
// suhbat, uni mijozga yuborish kerak emas.
const NASHR_TURLARI = new Set(["video", "video_note", "document", "photo", "audio"]);
const NASHR_NOMI = { kontent: "Kontent", stories: "Stories", dizayn: "Dizayn" };

async function tgCopyMessage(fromChatId, messageId, toChatId, threadId) {
  try {
    const body = { chat_id: toChatId, from_chat_id: fromChatId, message_id: messageId };
    if (threadId) body.message_thread_id = threadId;
    const r = await fetch(TG_API("copyMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok || !b.ok) {
      console.error("tgCopyMessage xato:", r.status, JSON.stringify(b));
      return { ok: false, error: b.description || `HTTP ${r.status}` };
    }
    return { ok: true, messageId: b.result && b.result.message_id };
  } catch (e) {
    console.error("tgCopyMessage fetch xato:", e.message);
    return { ok: false, error: e.message };
  }
}

async function tgDeleteMessage(chatId, messageId) {
  try {
    const r = await fetch(TG_API("deleteMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
    const b = await r.json().catch(() => ({}));
    // Telegram botga o'z xabarini 48 soat ichida o'chirishga ruxsat
    // beradi. Keyin "message can't be deleted" qaytadi — bu xato emas,
    // shunchaki muddat o'tgan.
    if (!r.ok || !b.ok) return { ok: false, error: b.description || `HTTP ${r.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Tasdiqlash huquqi: admin yoki shu LOYIHANING SMM mas'uli. Boshqa
// xodimning 👍 si oddiy reaksiya bo'lib qolaveradi.
async function tgTasdiqlayOladimi(user, projectId) {
  if (!user || !user.is_active || user.access_status !== "active") return false;
  if (isAdminRole(user.role)) return true;
  if (!projectId) return false;
  const r = await db.query(
    `select 1 from permissions where user_id = $1 and project_id = $2 and role = 'smm'`,
    [user.id, projectId],
  );
  return !!r.rows[0];
}

// Manzil: loyihaning mijoz guruhi va undagi kerakli mavzu.
async function tgNashrManzil(projectId, purpose) {
  const r = await db.query(
    `select g.chat_id, g.title, g.is_forum, t.thread_id, t.title as topic_title
       from tg_groups g
       left join tg_topics t on t.chat_id = g.chat_id and t.purpose = $2
      where g.kind = 'mijoz' and g.project_id = $1 and g.is_active
      order by g.last_seen_at desc nulls last
      limit 1`,
    [projectId, purpose],
  );
  return r.rows[0] || null;
}

async function tgHandleReaction(mr) {
  // Anonim admin nomidan qo'yilgan reaksiyada `user` bo'lmaydi —
  // kim bosganini bilmasak, huquqni ham tekshira olmaymiz.
  if (!mr || !mr.user || !mr.chat || !mr.chat.id) return;

  const emoji = (list) =>
    (list || []).filter((x) => x && x.type === "emoji").map((x) => x.emoji);
  const eski = emoji(mr.old_reaction);
  const yangi = emoji(mr.new_reaction);

  const qoshildi = yangi.find((e) => NASHR_EMOJI[e] && !eski.includes(e));
  if (qoshildi) return tgNashrQil(mr, qoshildi);

  const olindi = eski.find((e) => NASHR_EMOJI[e] && !yangi.includes(e));
  if (olindi) return tgNashrniQaytar(mr, olindi);
}

async function tgNashrQil(mr, emoji) {
  const chatId = mr.chat.id;

  const gr = await db.query(`select * from tg_groups where chat_id = $1`, [chatId]);
  const group = gr.rows[0];
  // Faqat ICHKI guruhdan ko'chiramiz. Mijoz guruhidagi reaksiya
  // xabarni yana o'ziga yuborib, halqa hosil qilardi.
  if (!group || !NASHR_MANBA[group.kind]) return;

  // Xabarning turini faqat o'z jurnalimizdan bilamiz: Telegram'da
  // "xabarni id bo'yicha o'qish" degan metod yo'q.
  const mm = await db.query(
    `select * from tg_messages where chat_id = $1 and message_id = $2`,
    [chatId, mr.message_id],
  );
  const msg = mm.rows[0];
  if (!msg || !NASHR_TURLARI.has(msg.kind)) return;

  const threadId = msg.thread_id || null;

  // LOYIHA: mavzu aytadi, mavzuda belgilanmagan bo'lsa — guruh.
  let projectId = group.project_id || null;
  if (threadId) {
    const tp = await db.query(
      `select project_id from tg_topics where chat_id = $1 and thread_id = $2`,
      [chatId, threadId],
    );
    if (tp.rows[0] && tp.rows[0].project_id) projectId = tp.rows[0].project_id;
  }

  const user = await tgFindUser(mr.user);
  if (!(await tgTasdiqlayOladimi(user, projectId))) return;

  // Shu yerdan boshlab odamning huquqi bor — demak javob berish
  // kerak. Yuqoridagi "jim qaytish"lar ataylab: har bir tasodifiy
  // 👍 ga bot izoh yozsa, guruh shovqinga to'lardi.
  const javob = (t, markup) =>
    tgReply(chatId, t, { replyTo: mr.message_id, threadId, replyMarkup: markup });

  if (!projectId) {
    return javob(
      "⚠️ Bu mavzu loyihaga bog'lanmagan — qayerga yuborishni bilmayman.\n" +
      "<i>Boshqaruv › Guruhlar</i> bo'limida mavzuga loyiha tanlang.",
    );
  }

  const purpose = NASHR_EMOJI[emoji] === "auto" ? NASHR_MANBA[group.kind] : NASHR_EMOJI[emoji];

  const pr = await db.query(`select label from projects where id = $1`, [projectId]);
  const loyiha = (pr.rows[0] && pr.rows[0].label) || "Loyiha";

  const bor = await db.query(
    `select id from tg_publications
      where src_chat_id = $1 and src_message_id = $2 and purpose = $3 and revoked_at is null`,
    [chatId, mr.message_id, purpose],
  );
  if (bor.rows[0]) return; // Allaqachon yuborilgan — jim.

  const manzil = await tgNashrManzil(projectId, purpose);
  if (!manzil) {
    return javob(
      `⚠️ <b>${escHtmlTg(loyiha)}</b> uchun mijoz guruhi topilmadi.\n` +
      "<i>Boshqaruv › Guruhlar</i>da guruh turini «Mijoz» qilib, loyihani tanlang.",
    );
  }
  // Forum guruhida mavzu belgilanmagan bo'lsa yuborib bo'lmaydi: xabar
  // "General"ga tushib, mijozning ko'z oldida noto'g'ri joyda turardi.
  if (manzil.is_forum && !manzil.thread_id) {
    return javob(
      `⚠️ <b>${escHtmlTg(manzil.title || "Mijoz guruhi")}</b>da ` +
      `«${NASHR_NOMI[purpose]}» mavzusi belgilanmagan.\n` +
      "<i>Boshqaruv › Guruhlar</i>da mavzuga vazifa tanlang.",
    );
  }

  const nusxa = await tgCopyMessage(chatId, mr.message_id, manzil.chat_id, manzil.thread_id);
  if (!nusxa.ok) {
    return javob(
      `⚠️ Yuborib bo'lmadi: ${escHtmlTg(nusxa.error || "noma'lum xato")}\n` +
      "<i>Bot o'sha guruhda bormi va yozishga ruxsati bormi?</i>",
    );
  }

  const ins = await db.query(
    `insert into tg_publications
       (src_chat_id, src_message_id, dst_chat_id, dst_thread_id, dst_message_id,
        purpose, project_id, approved_by, emoji)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [chatId, mr.message_id, manzil.chat_id, manzil.thread_id || null, nusxa.messageId,
     purpose, projectId, user.id, emoji],
  );

  await javob(
    `✅ <b>${escHtmlTg(loyiha)}</b> → ${NASHR_NOMI[purpose]}` +
    (manzil.title ? ` <i>(${escHtmlTg(manzil.title)})</i>` : "") + " ga yuborildi.",
    { inline_keyboard: [[{ text: "↩️ Qaytarib olish", callback_data: "np:" + ins.rows[0].id }]] },
  );
}

// Reaksiya olib tashlansa — yuborilgan nusxa ham olib tashlanadi.
// Shu sabab "qaytarib olish" ikki yo'l bilan ishlaydi: tugma orqali
// va reaksiyani bekor qilish orqali.
async function tgNashrniQaytar(mr, emoji) {
  const chatId = mr.chat.id;
  const user = await tgFindUser(mr.user);
  if (!user) return;

  const r = await db.query(
    `select * from tg_publications
      where src_chat_id = $1 and src_message_id = $2 and emoji = $3 and revoked_at is null`,
    [chatId, mr.message_id, emoji],
  );
  const pub = r.rows[0];
  if (!pub) return;
  if (!(await tgTasdiqlayOladimi(user, pub.project_id))) return;
  await tgNashrniOchir(pub, user, chatId, mr.message_id);
}

async function tgNashrniOchir(pub, user, javobChat, javobMsg, { jim = false } = {}) {
  const och = await tgDeleteMessage(pub.dst_chat_id, pub.dst_message_id);
  await db.query(
    `update tg_publications set revoked_at = now(), revoked_by = $2 where id = $1`,
    [pub.id, user.id],
  );
  const msg = await db.query(
    `select thread_id from tg_messages where chat_id = $1 and message_id = $2`,
    [javobChat, javobMsg],
  );
  const threadId = (msg.rows[0] && msg.rows[0].thread_id) || null;
  // Tugma orqali qaytarilganda natija o'sha tugmali xabarning o'zida
  // yoziladi — alohida javob ikkinchi, takroriy xabar bo'lardi.
  if (jim) return och.ok;
  await tgReply(
    javobChat,
    och.ok
      ? "↩️ Qaytarib olindi — mijoz guruhidan o'chirildi."
      : "⚠️ Mijoz guruhidan o'chira olmadim (48 soatdan oshgan bo'lishi mumkin). " +
        "Belgini olib qo'ydim, xabarni qo'lda o'chirish kerak.",
    { replyTo: javobMsg, threadId },
  );
  return och.ok;
}

async function tgHandleCallback(cq) {
  const user = await tgFindUser(cq.from);
  if (!user || !user.is_active || user.access_status !== "active") {
    return tgAnswerCallback(cq.id, "Sizni xodimlar ro'yxatidan topa olmadim.");
  }
  if (!cq.message || !cq.message.chat) return tgAnswerCallback(cq.id);
  const chat = cq.message.chat;
  const guruhda = chat.type === "group" || chat.type === "supergroup";
  // Avval javob — aks holda tugma aylanaveradi. Guruhdagi menyu tugmasi
  // bundan mustasno: unga javob natijaga qarab pastda beriladi.
  if (!guruhda || String(cq.data || "").startsWith("np:")) await tgAnswerCallback(cq.id);

  // Nashrni qaytarib olish. Menyu ekranlaridan OLDIN tekshiriladi:
  // bu tugma guruhda turadi va natijasi ham guruhda ko'rinishi kerak,
  // quyidagi umumiy shoxcha esa hammasini shaxsiy chatga yuboradi.
  if (String(cq.data || "").startsWith("np:")) {
    const id = String(cq.data).slice(3);
    const r = await db.query(`select * from tg_publications where id = $1`, [id]);
    const pub = r.rows[0];
    if (!pub) return;
    if (pub.revoked_at) return;
    if (!(await tgTasdiqlayOladimi(user, pub.project_id))) return;
    const ochdi = await tgNashrniOchir(pub, user, pub.src_chat_id, pub.src_message_id, { jim: true });
    // Tugma bir martalik: bosilgandan keyin olib tashlanadi.
    // `cq.message.text` — belgilashsiz, SOF matn (Telegram teglarni
    // ajratib beradi). Uni HTML sifatida qaytarsak, loyiha nomidagi
    // `&` yoki `<` butun xabarni buzib yuborardi.
    await tgEditMessage(chat.id, cq.message.message_id,
      escHtmlTg(cq.message.text || "") +
        (ochdi
          ? "\n\n\u21A9\uFE0F Qaytarib olindi — mijoz guruhidan o'chirildi."
          : "\n\n⚠️ Belgi olib tashlandi, lekin mijoz guruhidan o'chira olmadim " +
            "(48 soatdan oshgan bo'lishi mumkin) — xabarni qo'lda o'chiring."),
      null);
    return;
  }
  // KONTENT PLAN (2026-12-14): xabardagi "Montajga o'tkazish" kabi tugma —
  // ishni botdan chiqmay topshirish. kp:<post>:<bosqich> — bosqich eski
  // tugma ikki marta bosilsa post ikki qadam sakramasligi uchun.
  // kh:<post>:j|k — reja to'lgan, qaysi oy hisobiga (egasi qarori).
  if (/^k[ph]:/.test(String(cq.data || ""))) {
    if (guruhda) return;
    const [tur, postId, qism] = String(cq.data).split(":");
    const r = tur === "kp"
      ? await kpOtkaz(postId, user, { kutilganBosqich: qism })
      : await kpOtkaz(postId, user, { hisob: { k: "keyingi", q: "qarz" }[qism] || "joriy" });
    const asl = escHtmlTg(cq.message.text || "");
    const ochish = { text: "Ochish", web_app: { url: `${APP_URL}/?kontent=${postId}` } };
    if (r.status === 200) {
      await tgEditMessage(chat.id, cq.message.message_id,
        `${asl}\n\n✅ ${escHtmlTg(KP.BOSQICH_NOMI[r.post.bosqich])} bosqichiga o'tkazildi`,
        { inline_keyboard: [[ochish]] });
    } else if (r.code === "KP_HISOB") {
      await tgEditMessage(chat.id, cq.message.message_id,
        `${asl}\n\n❓ ${escHtmlTg(r.error)}`,
        { inline_keyboard: [r.holat === "qarz" ? [
          { text: "O'tgan oy qarzini yopadi", callback_data: `kh:${postId}:q` },
          { text: "O'z oyi hisobiga", callback_data: `kh:${postId}:j` },
        ] : [
          { text: "Shu oy hisobiga", callback_data: `kh:${postId}:j` },
          { text: "Keyingi oy hisobiga", callback_data: `kh:${postId}:k` },
        ], [ochish]] });
    } else {
      await tgEditMessage(chat.id, cq.message.message_id, `${asl}\n\n⚠️ ${escHtmlTg(r.error)}`, { inline_keyboard: [[ochish]] });
    }
    return;
  }
  // TV ekran — javob YANGI xabar bo'lib keladi: inline menyuni
  // tahrirlab, chat pastiga doimiy tugmalarni qo'yib bo'lmaydi.
  // Guruhda bu tugma yo'q; soxta callback ham e'tiborsiz qoladi.
  if (cq.data === "tv") {
    if (guruhda) return;
    await sendMsg(db, chat.id, await tvJavob(user, null), { replyMarkup: tgPastkiMenyu(user) });
    return;
  }
  // Huquq har bosishda qayta tekshiriladi: callback_data foydalanuvchi
  // tomonidan o'zgartirilishi mumkin, eski xabardagi tugma esa rol
  // olib qo'yilgandan keyin ham bosilishi mumkin.
  const ekran = await tgEkran(String(cq.data || "m"), user);

  // GURUHDA tugma bosilsa, xabarni joyida almashtirsak — kimda
  // qancha ish borligi va qaysi loyiha qarzdaligi butun guruhga,
  // shu jumladan mijozlarga ko'rinib qolardi. Shuning uchun guruhda
  // natija FAQAT shaxsiy yuboriladi, guruhdagi karta o'zgarmaydi.
  if (guruhda) {
    const yuborildi = user.telegram_chat_id
      ? await sendMsg(db, user.telegram_chat_id, ekran.text, { replyMarkup: ekran.markup })
      : { ok: false };
    if (yuborildi.ok) return tgAnswerCallback(cq.id, "📩 Shaxsiy xabarda yubordim");
    // Bot bu odamga hali yoza olmaydi (u botga /start bosmagan). Avval
    // guruhga "avval /start yozing" degan xabar tushardi — guruh
    // shovqini, odam esa botni qidirib topishi kerak edi. Endi Telegram
    // bot bilan shaxsiy chatni o'zi ochadi, /start bosilgach chat id
    // saqlanadi va keyingi safar ro'yxat to'g'ridan-to'g'ri keladi.
    const bot = await tgBotUsername();
    return tgAnswerCallback(cq.id, bot ? null : "Avval botga shaxsiy /start yozing", bot ? `https://t.me/${bot}?start=menu` : null);
  }

  await tgEditMessage(chat.id, cq.message.message_id, ekran.text, ekran.markup);
}

async function tgHandleShaxsiy(m) {
  const user = await tgFindUser(m.from);
  // Uch xil holat, uch xil javob. Avval hammasiga bitta "Avval ilovani
  // bir marta oching" yozilardi: mijoz ilovani ocha olmaydi, ishdan
  // ketgan xodim esa ochsa ham kira olmaydi — ikkalasi ham chalg'irdi.
  if (user && (!user.is_active || user.access_status !== "active")) {
    return tgReply(m.chat.id, "Sizning tizimga kirishingiz yopilgan. Savolingiz bo'lsa, rahbaringizga murojaat qiling.");
  }
  if (!user) {
    return tgReply(
      m.chat.id,
      "Bu bot — Nasaf Digital jamoasining ichki yordamchisi.\n\n" +
        "Jamoa a'zosi bo'lsangiz, rahbaringizdan sizni tizimga qo'shishini so'rang, " +
        "keyin shu yerga /start yozing.",
    );
  }
  // Botga yozgan xodimning shaxsiy chati saqlanadi. Bildirishnomalar
  // shu `telegram_chat_id` ga yuboriladi, u esa avval FAQAT ilova
  // ochilganda yozilardi: botga /start bosib, ilovani hali ochmagan
  // xodimga vazifa xabarlari umuman bormasdi (2026-11-20, simulyator).
  await db
    .query(
      `update users set telegram_chat_id = $1, telegram_user_id = coalesce(telegram_user_id, $2::bigint)
        where id = $3 and (telegram_chat_id is distinct from $1 or telegram_user_id is null)`,
      [String(m.chat.id), String(m.from.id), user.id],
    )
    .catch((e) => console.error("telegram_chat_id yozilmadi:", e.message));

  const matn = (m.text || "").trim();
  // TV ekran tugmalari (chat pastidagi) va /tv buyrug'i.
  const tvBuyruq = matn === TV_TUGMA_VAZIFALAR ? "vazifalar"
    : matn === TV_TUGMA_LOYIHALAR || matn === TV_TUGMA_LOYIHALAR_ESKI ? "loyihalar" : null;
  if (tvBuyruq || /^\/tv(@\S+)?$/i.test(matn)) {
    await sendMsg(db, m.chat.id, await tvJavob(user, tvBuyruq), { replyMarkup: tgPastkiMenyu(user) });
    return;
  }
  // Pastki menyu tugmalari.
  const pastkiKod = matn === PASTKI.vazifalarim ? "v"
    : matn === PASTKI.loyihalar ? "p"
    : matn === PASTKI.xodimlar && isAdminRole(user.role) ? "x" : null;
  if (pastkiKod) {
    const e = await tgEkran(pastkiKod, user);
    await sendMsg(db, m.chat.id, e.text, { replyMarkup: e.markup });
    return;
  }
  // /start — salom va pastki menyu. Klaviatura shu xabar bilan
  // o'rnatiladi; keyin u chatda doim turadi.
  if (/^\/start(\s|$)/i.test(matn)) {
    const ism = (user.first_name || user.full_name || user.username || "").trim();
    await sendMsg(
      db,
      m.chat.id,
      `<b>Nasaf Digital</b>\n\n${ism ? escHtmlTg(ism) + ", s" : "S"}alom! Kerakli bo'lim — pastdagi menyuda.\n` +
        "<i>Menyu yig'ilib qolsa, yozish maydoni yonidagi ⌨️ belgisini bosing.</i>",
      { replyMarkup: tgPastkiMenyu(user) },
    );
    return;
  }
  const kod = /^\/(vazifalar|tasks)(@\S+)?(\s|$)/i.test(matn) ? "v" : "m";
  const ekran = await tgEkran(kod, user);
  // Buyruq bo'lmagan oddiy gap ("bugun kechroq kelaman") botga yozilsa,
  // odam uni kimdir o'qiydi deb o'ylaydi. Jim menyu ko'rsatish o'rniga
  // ochiq aytamiz: bu xabar hech kimga yetmaydi.
  const oddiyGap = matn && !matn.startsWith("/");
  const ogoh = oddiyGap
    ? "<i>Bu yerga yozilgan xabar hech kimga yetib bormaydi — men faqat botman. " +
      "Rahbaringiz yoki jamoaga to'g'ridan-to'g'ri yozing.</i>\n\n"
    : "";
  await sendMsg(db, m.chat.id, ogoh + ekran.text, { replyMarkup: ekran.markup });
}

async function tgHandleVazifalar(m, group, user) {
  const javob = (t) => tgReply(m.chat.id, t, { replyTo: m.message_id, threadId: m.message_thread_id });

  if (!user || !user.is_active || user.access_status !== "active") {
    if (!tgIchkiGuruhmi(group)) return;
    return javob("Sizni xodimlar ro'yxatidan topa olmadim. Avval ilovani bir marta oching.");
  }

  const arg = (m.text || m.caption || "")
    .replace(/^\/(vazifalar|tasks|menu)(@\S+)?\s*/i, "")
    .trim();
  const admin = isAdminRole(user.role);

  let userIds = [user.id];
  let sarlavha = "Sizning ochiq ishlaringiz";

  if (arg) {
    if (!admin) {
      return javob(
        "Boshqa xodimning ishlarini faqat admin ko'ra oladi.\n" +
          "O'zingiznikini ko'rish uchun shunchaki <code>/vazifalar</code> yozing.",
      );
    }
    if (/^(hamma|all)$/i.test(arg)) {
      userIds = null;
      sarlavha = "Hamma xodimlarning ochiq ishlari";
    } else {
      const uname = arg.replace(/^@/, "").split(/\s+/)[0].toLowerCase();
      const u = await db.query(`select id from users where lower(username) = $1`, [uname]);
      if (!u.rows[0]) return javob(`@${escHtmlTg(uname)} — bunday xodim topilmadi.`);
      userIds = [u.rows[0].id];
      sarlavha = `@${escHtmlTg(uname)} ning ochiq ishlari`;
    }
  }

  const rows = await tgVazifalarniOl(userIds);
  if (userIds === null) rows.unshift(...(await tgMasulsizOl()));
  const matn = tgVazifalarMatn(rows, todayTashkent());
  const toliq = `<b>${sarlavha}</b>\n\n` + (matn || "Ochiq ish yo'q.");

  const yuborildi = user.telegram_chat_id
    ? await sendMsg(db, user.telegram_chat_id, toliq, { replyMarkup: appOpenButton("vazifalar") })
    : { ok: false };

  if (yuborildi.ok) {
    await javob("📋 Ro'yxatni shaxsiy xabarda yubordim.");
  } else {
    const bot = await tgBotUsername();
    await tgReply(
      m.chat.id,
      "Ro'yxatni shaxsiy yubora olmadim — siz hali botni ochmagansiz.\n" +
        "Pastdagi tugmani bosing, <b>Start</b>ni bosing va <code>/vazifalar</code> ni qayta yuboring.",
      {
        replyTo: m.message_id,
        threadId: m.message_thread_id,
        replyMarkup: bot ? { inline_keyboard: [[{ text: "🤖 Botni ochish", url: `https://t.me/${bot}?start=menu` }]] } : undefined,
      },
    );
  }
}

// ── Guruhlarni sozlash (Boshqaruv) ──────────────────────────────────
// Bot guruhni o'zi topadi, lekin "bu qaysi guruh" ekanini faqat odam
// ayta oladi. Shu yerda turi, loyihasi va `/task` mas'uli belgilanadi.
app.get("/api/tg/groups", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const g = await db.query(
      `select g.*, p.slug as project_slug, p.label as project_label,
              coalesce(nullif(trim(concat(u.first_name, ' ', u.last_name)), ''), u.full_name, u.username) as assignee_name,
              (select count(*) from tg_messages m where m.chat_id = g.chat_id)::int as msg_count
         from tg_groups g
         left join projects p on p.id = g.project_id
         left join users u on u.id = g.assignee_id
        order by g.kind nulls first, g.title`,
    );
    const t = await db.query(
      `select t.*, p.slug as project_slug, p.label as project_label
         from tg_topics t left join projects p on p.id = t.project_id
        order by t.seen_at desc`,
    );
    res.json({
      groups: g.rows.map((x) => ({
        chatId: String(x.chat_id),
        title: x.title,
        kind: x.kind,
        isForum: x.is_forum,
        isActive: x.is_active,
        project: x.project_slug,
        projectLabel: x.project_label,
        assigneeId: x.assignee_id,
        assigneeName: x.assignee_name,
        msgCount: x.msg_count,
        lastSeenAt: x.last_seen_at,
        topics: t.rows
          .filter((y) => String(y.chat_id) === String(x.chat_id))
          .map((y) => ({
            threadId: String(y.thread_id),
            title: y.title,
            project: y.project_slug,
            projectLabel: y.project_label,
            purpose: y.purpose,
          })),
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/tg/groups", req);
  }
});

app.patch("/api/tg/groups/:chatId", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const kind = req.body.kind || null;
    if (kind && !["montaj", "dizayn", "video", "mijoz"].includes(kind)) {
      return res.status(400).json({ error: "Noto'g'ri guruh turi" });
    }
    let projectId = null;
    if (req.body.project) {
      const p = await db.query(`select id from projects where slug = $1`, [req.body.project]);
      if (!p.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
      projectId = p.rows[0].id;
    }
    const r = await db.query(
      `update tg_groups set kind = $2, project_id = $3, assignee_id = $4
        where chat_id = $1 returning chat_id`,
      [req.params.chatId, kind, projectId, req.body.assigneeId || null],
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Guruh topilmadi" });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PATCH /api/tg/groups/:chatId", req);
  }
});

app.patch("/api/tg/topics/:chatId/:threadId", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    // Mavzuning ikkita mustaqil sozlamasi bor va ularni ikki xil
    // ekran tahrirlaydi: ichki guruhda LOYIHA, mijoz guruhida
    // VAZIFA. Shuning uchun faqat YUBORILGAN maydon yangilanadi —
    // ikkalasini birdan yozsak, bittasini tahrirlash ikkinchisini
    // o'chirib yuborardi.
    const set = [];
    const par = [req.params.chatId, req.params.threadId];

    if ("project" in req.body) {
      let projectId = null;
      if (req.body.project) {
        const p = await db.query(`select id from projects where slug = $1`, [req.body.project]);
        if (!p.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
        projectId = p.rows[0].id;
      }
      par.push(projectId);
      set.push(`project_id = $${par.length}`);
    }

    // `purpose` — mijoz guruhidagi mavzu nima uchun ishlatilishi.
    // Bot tasdiqlangan ishni aynan shu belgiga qarab joylaydi.
    if ("purpose" in req.body) {
      const purpose = req.body.purpose || null;
      if (purpose && !["kontent", "stories", "dizayn"].includes(purpose)) {
        return res.status(400).json({ error: "Noto'g'ri mavzu vazifasi" });
      }
      par.push(purpose);
      set.push(`purpose = $${par.length}`);
    }

    if (!set.length) return res.status(400).json({ error: "O'zgartirish berilmadi" });

    // Bitta guruhda ikkita «Kontent» bo'lsa bot qaysisini tanlashni
    // bilmaydi, shuning uchun bazadagi cheklov buni rad etadi —
    // xatoni tushunarli qilib qaytaramiz.
    let r;
    try {
      r = await db.query(
        `update tg_topics set ${set.join(", ")}
          where chat_id = $1 and thread_id = $2 returning chat_id`,
        par,
      );
    } catch (e) {
      if (e.code === "23505") {
        return res.status(409).json({
          error: "Bu guruhda shunday vazifali mavzu allaqachon bor",
        });
      }
      throw e;
    }
    if (!r.rows[0]) return res.status(404).json({ error: "Mavzu topilmadi" });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PATCH /api/tg/topics", req);
  }
});

app.post("/api/tg/webhook", async (req, res) => {
  // Telegram maxfiy sarlavhani har so'rovda qaytaradi — busiz endpoint
  // ochiq qolardi va istalgan kishi soxta xabar yuborishi mumkin edi.
  const kutilgan = process.env.TG_WEBHOOK_SECRET || "";
  if (!kutilgan || req.headers["x-telegram-bot-api-secret-token"] !== kutilgan) {
    return res.sendStatus(403);
  }
  // Ish JAVOBDAN OLDIN bajariladi.
  //
  // Avval teskari edi: "Telegramni kuttirmaslik" uchun 200 darhol
  // qaytarilib, bazaga yozish keyin kelardi. Oddiy, doim ishlab turgan
  // serverda bu to'g'ri. Serverless'da esa YO'Q: javob ketishi bilan
  // platforma funksiya nusxasini muzlatadi, yarim yo'lda qolgan baza
  // ulanishi esa keyingi chaqiruvda "Connection terminated due to
  // connection timeout" bilan uziladi. Natijada Telegram 200 oladi,
  // navbat bo'shaydi, xabar esa HECH QAYERGA yozilmaydi — guruhlar
  // ro'yxatdan o'tmaydi va hech qanday xato ham ko'rinmaydi.
  try {
    await tgWebhookIshla(req.body || {});
  } catch (e) {
    console.error("tg webhook xato:", e.message);
  }
  // Xatolikda ham 200: aks holda Telegram shu bitta yangilanishni
  // qayta-qayta yuboraverib, butun navbatni to'sib qo'yadi.
  res.sendStatus(200);
});

// Webhook mantig'i alohida funksiyada — ichkarida erta `return`'lar bor
// va ular javobni yuborishga xalal bermasligi kerak.
// GURUHDA BOT FAQAT IKKI ISH QILADI (2026-11-26, egasi): `/task` — vazifa
// ochish, `/vazifalar` (yoki `/menu`) — vazifalar ro'yxati. Qolgan
// guruh imkoniyatlari — 👍/🔥 bilan ishni mijoz guruhiga ko'chirish,
// botning tasdig'iga javob = izoh, guruhdagi eslatmalar — vaqtincha
// O'CHIQ; egasi bilan qadamma-qadam qayta ko'rib chiqiladi. Kod
// joyida, qaytarish uchun shu kalitni `true` qilish yetadi.
const TG_GURUH_QOSHIMCHA = false;

async function tgWebhookIshla(u) {
  // Xabarga reaksiya qo'yildi yoki olib tashlandi. Bu yangilanish
  // TURI SO'RALGANDA va bot guruhda ADMIN bo'lgandagina keladi —
  // ikkalasi ham Telegram'ning sharti.
  if (u.message_reaction) {
    if (TG_GURUH_QOSHIMCHA) await tgHandleReaction(u.message_reaction);
    return;
  }

  // Menyu tugmasi bosildi.
  if (u.callback_query) {
    await tgHandleCallback(u.callback_query);
    return;
  }

  // Bot guruhga qo'shilgan/chiqarilgan.
  if (u.my_chat_member) {
    const c = u.my_chat_member.chat;
    if (c && (c.type === "group" || c.type === "supergroup")) {
      const holat = u.my_chat_member.new_chat_member || {};
      if (["left", "kicked"].includes(holat.status)) {
        await db.query(`update tg_groups set is_active = false where chat_id = $1`, [c.id]);
      } else {
        await tgUpsertGroup(c);
      }
    }
    return;
  }

  // Xabar TAHRIRLANDI. Faqat guruhdagi `/task` xabarlari: shu xabardan
  // ochilgan vazifa yangilanadi; vazifa hali yo'q bo'lsa (`/task`
  // keyin qo'shilgan) — endi ochiladi. Boshqa tahrirlar e'tiborsiz.
  if (u.edited_message) {
    await tgHandleTahrir(u.edited_message);
    return;
  }

  const m = u.message || u.channel_post;
  if (!m || !m.chat) return;

  // Shaxsiy chat — menyu. Avval bu shoxcha umuman yo'q edi: botga
  // `/start` yozilsa u jim turardi va odamga "ishlamadi" bo'lib
  // tuyulardi. Shaxsiy xabarlar `tg_messages` ga YOZILMAYDI — u
  // jadval guruh faolligi uchun.
  if (m.chat.type === "private") {
    await tgHandleShaxsiy(m);
    return;
  }

  if (m.chat.type !== "group" && m.chat.type !== "supergroup") return;

  const group = await tgUpsertGroup(m.chat);
  const user = await tgFindUser(m.from);
  await tgLogMessage(m, user);

  const matn = m.text || m.caption || "";
  // Diqqat: `/task` shabloni `/tasks` ga MOS KELMAYDI (keyin `@`, probel
  // yoki satr oxiri kutiladi), shuning uchun tartib muhim emas.
  if (TASK_BUYRUQ.test(matn)) await tgHandleTask(m, group, user);
  // `/menu` ham ro'yxatni ochadi — guruhda odamlar uni ham yozadi.
  else if (/^\/(vazifalar|tasks|menu)(@\S+)?(\s|$)/i.test(matn)) await tgHandleVazifalar(m, group, user);
  else if (!TG_GURUH_QOSHIMCHA) return;
  // Izoh eslatmadan OLDIN: botning tasdiq xabariga javob yozilganda,
  // matnda `@bot` ham bo'lsa, u izoh bo'lishi kerak — yo'riqnoma
  // kartasi emas.
  else if (await tgHandleIzoh(m, user, group)) {
    // izoh qo'shildi (yoki ruxsat yo'qligi aytildi)
  } else if (matn && (await tgEslatmaBormi(matn))) await tgHandleEslatma(m, group, user);
}

async function tgHandleTahrir(m) {
  if (!m || !m.chat || (m.chat.type !== "group" && m.chat.type !== "supergroup")) return;
  const matn = m.text || m.caption || "";
  if (!TASK_BUYRUQ.test(matn)) return;
  const group = await tgUpsertGroup(m.chat);
  const user = await tgFindUser(m.from);
  const r = await db.query(
    `select id, status, project_id, to_char(due_date, 'YYYY-MM-DD') as due_date, due_time, priority,
            assignee_user_id, tg_reply_message_id
       from tasks where tg_chat_id = $1 and tg_message_id = $2`,
    [m.chat.id, m.message_id],
  );
  const oldin = r.rows[0] || null;
  if (!oldin) return tgHandleTask(m, group, user);
  // Yopilgan vazifaga tegilmaydi: bajarilgan ishning sarlavhasi yoki
  // mas'uli orqaga qarab o'zgarib, Ncoin va hisobotlar chalkashardi.
  if (["done", "cancelled", "failed"].includes(oldin.status)) {
    if (!user) return;
    return tgReply(m.chat.id, "Vazifa allaqachon yopilgan — tahrir qo'llanmadi. Kerak bo'lsa ilovada o'zgartiring.", {
      replyTo: m.message_id, threadId: m.message_thread_id,
    });
  }
  return tgHandleTask(m, group, user, oldin);
}

// Xabarda bot belgilanganmi. Buyruqlar yuqorida ushlangani uchun bu
// yerga faqat oddiy xabarlar tushadi — ya'ni `/task@bot` ikki marta
// javob bermaydi.
async function tgEslatmaBormi(matn) {
  const bot = await tgBotUsername();
  if (!bot) return false;
  return matn.toLowerCase().includes("@" + bot.toLowerCase());
}

// ═══════════════════════════════════════════════════════════════════════
// FAYL YUKLAB OLISH — qisqa muddatli imzolangan havola
//
// Telegram'ning ichki oynasi `blob:` orqali fayl saqlashni bloklaydi:
// tugma bosiladi, hech narsa bo'lmaydi. Yagona ishonchli yo'l — faylni
// TASHQI brauzerda ochish. Lekin tashqi brauzer `X-Telegram-Init-Data`
// sarlavhasini yubora olmaydi, shuning uchun manzilning o'zida qisqa
// muddatli ruxsat kerak.
//
// Token bazada saqlanmaydi — u BOT_TOKEN bilan imzolangan va ichida
// kim, nimani va qachongacha ochishi mumkinligi yozilgan. Ya'ni yangi
// jadval ham, tozalab turadigan cron ham kerak emas.
const DL_UMRI = 5 * 60 * 1000; // 5 daqiqa — havola ulashib yuborilsa ham tezda o'ladi

function dlSign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", process.env.BOT_TOKEN || "")
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}
// Token to'g'ri bo'lsa foydalanuvchi ma'lumotini, aks holda null qaytaradi.
function dlVerify(token, kind) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const kutilgan = crypto
    .createHmac("sha256", process.env.BOT_TOKEN || "")
    .update(body)
    .digest("base64url");
  // Uzunligi boshqa bo'lsa `timingSafeEqual` otib yuboradi.
  if (sig.length !== kutilgan.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(kutilgan))) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch (e) { return null; }
  if (p.k !== kind) return null;
  if (!p.exp || Date.now() > p.exp) return null;
  return p;
}

// Frontend avval shu yerdan havola oladi, keyin uni tashqi brauzerda
// ochadi. Ruxsat shu yerda tekshiriladi — eksportlarning o'zi esa
// tokenni ko'rsa `auth`siz ishlayveradi.
app.post("/api/export-link/:kind", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const kind = req.params.kind;
  if (!["users", "tabel"].includes(kind)) {
    return res.status(404).json({ error: "Bunday eksport yo'q" });
  }
  let yol, fayl;
  if (kind === "users") {
    yol = "/api/users/export.xlsx";
    fayl = `xodimlar-${todayTashkent()}.xlsx`;
  } else {
    const month = tabelMonthGuard(req, res);
    if (!month) return;
    yol = `/api/tabel/export.xlsx?month=${month}`;
    fayl = `Tabel_${month}.xlsx`;
  }
  const token = dlSign({ k: kind, u: String(req.user.id), exp: Date.now() + DL_UMRI });
  const baza = (process.env.APP_URL || "").replace(/\/+$/, "");
  res.json({ url: `${baza}${yol}${yol.includes("?") ? "&" : "?"}t=${token}`, fileName: fayl });
});

// ═══════════════════════════════════════════════════════════════════════
// MIJOZ FIKRI
//
// Oy yakunida biznes egasi bizning ishimizga baho beradi (1-4) va
// ixtiyoriy izoh qoldiradi. Fikrni XODIM emas, mijozning o'zi yozadi:
// har loyiha-oy uchun bir martalik havola ochiladi (/fikr/<token>) va
// mijozga yuboriladi. Havola Telegram ham, login ham talab qilmaydi —
// shu sababli u faqat bitta loyihaning bitta oyini ochadi va boshqa
// hech narsaga yo'l bermaydi.
//
// QACHON SO'RALADI: davr yopilganda YOKI oyi tugaganda — qaysi biri
// oldin bo'lsa. Ikkinchi shart ataylab: davrlar ko'pincha kech
// yopiladi (sentabr davri ba'zi loyihada 24-oktabrda yopilgan), faqat
// yopilishni kutsak eng kech qoladigan loyihalarning — ya'ni mijozi
// eng ko'p norozi bo'lishi mumkin bo'lganlarning — fikri hech qachon
// olinmay qolardi.
//
// IKKI OY SO'RALMAYDI: faqat ENG OXIRGI mos davr qaraladi. Eski oy
// javobsiz qolsa, u qayta so'ralmaydi — mijozni ikki oylik savol
// bilan charchatish o'rniga yangisini so'raymiz.
// ═══════════════════════════════════════════════════════════════════════
const FB_MON = ["Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun",
  "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr"];
const FB_LABELS = ["", "Juda norozi", "Norozi", "O'rtacha", "Mamnun"];
function fbMonthLabel(month) {
  const [y, m] = String(month).split("-").map(Number);
  return `${FB_MON[m - 1] || month} ${y}`;
}
// Havola qo'lda ham ko'chiriladi (Telegram'ga tashlanadi, og'zaki
// aytiladi) — shuning uchun chalkashadigan belgilar yo'q: 0/o, 1/l.
const FB_ALIFBO = "abcdefghjkmnpqrstuvwxyz23456789";
function fbToken() {
  const b = crypto.randomBytes(16);
  let out = "";
  for (let i = 0; i < 12; i++) out += FB_ALIFBO[b[i] % FB_ALIFBO.length];
  return out;
}
function fbUrl(token) {
  return `${(process.env.APP_URL || "").replace(/\/+$/, "")}/fikr/${token}`;
}

// Har loyiha uchun: fikri so'raladigan ENG OXIRGI oy va uning holati.
// Bitta so'rovda hamma loyiha uchun hisoblanadi — `/api/projects` har
// loyiha uchun alohida so'rov yubormasligi kerak.
async function fbPendingMap(projectIds) {
  const out = new Map();
  if (!projectIds.length) return out;
  const today = todayTashkent();
  const cycR = await db.query(
    `select distinct on (project_id)
            project_id, id as cycle_id, period_start, period_end, status,
            to_char(period_start, 'YYYY-MM') as month
       from project_cycles
      where project_id = any($1::uuid[])
        and (status = 'closed' or period_end < $2::date)
      order by project_id, period_start desc`,
    [projectIds, today],
  );
  if (!cycR.rows.length) return out;
  const fbR = await db.query(
    `select project_id, period_month, token, rating, note, filled_at
       from project_feedback
      where project_id = any($1::uuid[])`,
    [projectIds],
  );
  const fbBy = new Map();
  fbR.rows.forEach((r) => fbBy.set(`${r.project_id}:${r.period_month}`, r));
  cycR.rows.forEach((c) => {
    const fb = fbBy.get(`${c.project_id}:${c.month}`);
    out.set(String(c.project_id), {
      month: c.month,
      monthLabel: fbMonthLabel(c.month),
      cycleId: String(c.cycle_id),
      cycleClosed: c.status === "closed",
      // none  — hali havola ochilmagan
      // asked — havola bor, mijoz hali javob bermagan
      // done  — mijoz baho qo'ygan (kartochka ko'rsatilmaydi)
      status: !fb ? "none" : fb.filled_at ? "done" : "asked",
      rating: fb ? fb.rating : null,
      note: fb ? fb.note : null,
      url: fb ? fbUrl(fb.token) : null,
    });
  });
  return out;
}

// Havolani ochadi (yoki allaqachon ochilgan bo'lsa o'shani qaytaradi).
// Loyihaga biriktirilgan xodim ham so'ray oladi — fikr yig'ish SMM
// managerning kundalik ishi, buning uchun admin kutib turish shart emas.
app.post("/api/projects/:slug/feedback/link", auth, async (req, res) => {
  try {
    const projR = await db.query(`select * from projects where slug = $1`, [req.params.slug]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    if (!isAdminRole(req.user.role)) {
      const permR = await db.query(
        `select 1 from permissions where user_id = $1 and project_id = $2`,
        [req.user.id, project.id],
      );
      if (!permR.rows[0]) return res.status(403).json({ error: "Bu loyiha sizga biriktirilmagan" });
    }
    const pending = (await fbPendingMap([project.id])).get(String(project.id));
    if (!pending) {
      return res.status(409).json({ error: "Bu loyihada hali yakunlangan oy yo'q" });
    }
    if (pending.status === "done") {
      return res.status(409).json({ error: "Bu oyning fikri allaqachon olingan" });
    }
    if (pending.status === "asked") {
      return res.json({ month: pending.month, monthLabel: pending.monthLabel, url: pending.url, yangi: false });
    }
    // Poyga holati: ikki xodim bir vaqtda bossa, ikkinchisi mavjudini oladi.
    const ins = await db.query(
      `insert into project_feedback (project_id, cycle_id, period_month, token, asked_by)
       values ($1, $2, $3, $4, $5)
       on conflict (project_id, period_month) do nothing
       returning token`,
      [project.id, pending.cycleId, pending.month, fbToken(), req.user.id],
    );
    let token = ins.rows[0] && ins.rows[0].token;
    if (!token) {
      const cur = await db.query(
        `select token from project_feedback where project_id = $1 and period_month = $2`,
        [project.id, pending.month],
      );
      token = cur.rows[0].token;
    }
    res.json({ month: pending.month, monthLabel: pending.monthLabel, url: fbUrl(token), yangi: !!ins.rows[0] });
  } catch (e) {
    serverError(res, e, "POST /api/projects/:slug/feedback/link", req);
  }
});

// Bitta loyihaning fikrlari tarixi — oy tanlash uchun.
app.get("/api/projects/:slug/feedback", auth, async (req, res) => {
  try {
    const projR = await db.query(`select id, slug, label from projects where slug = $1`, [req.params.slug]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    const r = await db.query(
      `select period_month, rating, note, filled_at, token,
              (filled_at is not null) as filled
         from project_feedback
        where project_id = $1
        order by period_month desc`,
      [project.id],
    );
    res.json({
      project: { id: project.slug, label: project.label },
      months: r.rows.map((x) => ({
        month: x.period_month,
        monthLabel: fbMonthLabel(x.period_month),
        rating: x.rating,
        ratingLabel: x.rating ? FB_LABELS[x.rating] : null,
        note: x.note,
        filled: x.filled,
        filledAt: x.filled_at,
        url: x.filled ? null : fbUrl(x.token),
      })),
      pending: (await fbPendingMap([project.id])).get(String(project.id)) || null,
    });
  } catch (e) {
    serverError(res, e, "GET /api/projects/:slug/feedback", req);
  }
});

// Boshqaruv bo'limi: umumiy manzara + loyihalar kesimi.
app.get("/api/feedback/overview", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    // Fikrdan ochilgan vazifa (0037, D24) — holati panelda ko'rinadi.
    // Ustun hali yo'q bo'lsa (42703) — avvalgi so'rov.
    const asos = `select f.id, p.slug, p.label, p.color, p.is_active,
              f.period_month, f.rating, f.note, f.filled_at,
              (f.filled_at is not null) as filled`;
    const r = await db
      .query(
        `${asos},
              (select json_build_object('id', t.id, 'title', t.title, 'status', t.status)
                 from tasks t where t.feedback_id = f.id order by t.created_at desc limit 1) as task
         from project_feedback f
         join projects p on p.id = f.project_id
        order by f.period_month desc, p.label`,
      )
      .catch((e) => {
        if (e.code !== "42703") throw e;
        return db.query(
          `${asos}, null as task from project_feedback f join projects p on p.id = f.project_id
            order by f.period_month desc, p.label`,
        );
      });
    const oylar = [...new Set(r.rows.map((x) => x.period_month))].sort().reverse();
    res.json({
      months: oylar.map((m) => ({ month: m, monthLabel: fbMonthLabel(m) })),
      labels: FB_LABELS,
      items: r.rows.map((x) => ({
        id: x.id,
        task: x.task || null,
        project: x.slug,
        label: x.label,
        color: x.color || null,
        isActive: x.is_active,
        month: x.period_month,
        monthLabel: fbMonthLabel(x.period_month),
        rating: x.rating,
        ratingLabel: x.rating ? FB_LABELS[x.rating] : null,
        note: x.note,
        filled: x.filled,
        filledAt: x.filled_at,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/feedback/overview", req);
  }
});

// ── OCHIQ (login talab qilmaydigan) qism ────────────────────────────
// Mijoz havolani brauzerda ochadi. Bu yerda `auth` YO'Q — himoya
// tokenning o'zida: u bitta loyihaning bitta oyini ochadi, boshqa
// ma'lumotga yo'l bermaydi va javob berilgandan keyin yozib bo'lmaydi.
async function fbByToken(token) {
  if (!/^[a-z0-9]{10,32}$/.test(String(token || ""))) return null;
  const r = await db.query(
    `select f.*, p.label as project_label
       from project_feedback f join projects p on p.id = f.project_id
      where f.token = $1`,
    [token],
  );
  return r.rows[0] || null;
}

app.get("/api/fikr/:token", async (req, res) => {
  try {
    const fb = await fbByToken(req.params.token);
    if (!fb) return res.status(404).json({ error: "Havola topilmadi yoki eskirgan" });
    res.json({
      project: fb.project_label,
      month: fb.period_month,
      monthLabel: fbMonthLabel(fb.period_month),
      filled: !!fb.filled_at,
      rating: fb.rating,
      note: fb.note,
      labels: FB_LABELS,
    });
  } catch (e) {
    serverError(res, e, "GET /api/fikr/:token");
  }
});

app.post("/api/fikr/:token", async (req, res) => {
  try {
    const fb = await fbByToken(req.params.token);
    if (!fb) return res.status(404).json({ error: "Havola topilmadi yoki eskirgan" });
    if (fb.filled_at) return res.status(409).json({ error: "Bu fikr allaqachon yuborilgan" });
    const rating = Number(req.body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
      return res.status(400).json({ error: "Bahoni tanlang" });
    }
    const note = String(req.body.note || "").trim().slice(0, 500) || null;
    // `filled_at is null` sharti ikki marta yuborishni bazada to'xtatadi.
    const upd = await db.query(
      `update project_feedback set rating = $2, note = $3, filled_at = now()
        where id = $1 and filled_at is null
        returning id`,
      [fb.id, rating, note],
    );
    if (!upd.rows[0]) return res.status(409).json({ error: "Bu fikr allaqachon yuborilgan" });
    // Adminlarga ilova ichida (D29): «Granix · Oktabr — 2 · Norozi».
    const admR = await db.query(`select id from users where is_active and role in ('admin','super_admin')`);
    await yozBildirishnoma(db, admR.rows.map((a) => a.id), {
      type: "fikr",
      title: `${fb.project_label} · ${fbMonthLabel(fb.period_month)} — ${rating} · ${FB_LABELS[rating]}`,
      body: note,
      entityType: "feedback",
      entityId: fb.id,
    });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/fikr/:token");
  }
});

app.post("/api/projects", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { label, anchorDate, postsTarget, storiesTarget, assigneeUsernames, notifyTelegram } = req.body;
    // `hasPlan: false` — kontent rejasi yo'q loyiha (faqat video,
    // faqat dizayn va h.k.). Unda post/stories maqsadlari ham, davr
    // ham bo'lmaydi; `anchor_date` ustuni NOT NULL bo'lgani uchun
    // bugungi sana yoziladi, lekin hech qayerda ishlatilmaydi.
    // `taskOnly` — faqat vazifalar uchun yorliq (0043): rejasiz, Loyihalar
    // ro'yxatida ko'rinmaydi.
    const taskOnly = req.body.taskOnly === true;
    const hasPlan = !taskOnly && req.body.hasPlan !== false;
    if (!label) return res.status(400).json({ error: "label majburiy" });
    if (hasPlan && (!anchorDate || postsTarget == null || storiesTarget == null)) {
      return res.status(400).json({ error: "label, anchorDate, postsTarget, storiesTarget majburiy" });
    }
    const anchor = hasPlan ? anchorDate : anchorDate || todayTashkent();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor)) {
      return res.status(400).json({ error: "anchorDate format: YYYY-MM-DD" });
    }
    // Jamoa yaratishdan OLDIN tekshiriladi: xato bo'lsa loyiha yarim
    // holda (jamoasiz) qolib ketmasin. Izoh pastda, saqlash joyida.
    const jamoa = new Map(); // username → role
    for (const it of Array.isArray(req.body.team) ? req.body.team : []) {
      const username = String(it?.username || "").toLowerCase().replace("@", "");
      if (!username) continue;
      if (!PERM_ROLES.includes(it.role)) return res.status(400).json({ error: "Noto'g'ri rol" });
      jamoa.set(username, it.role);
    }
    for (const u of assigneeUsernames || []) {
      const username = String(u).toLowerCase().replace("@", "");
      if (username && !jamoa.has(username)) jamoa.set(username, null); // null — lavozimidan
    }
    if ([...jamoa.values()].filter((r) => r === "smm").length > 1) {
      return res.status(400).json({ error: "Loyihada bitta SMM bo'ladi" });
    }

    let slug = slugify(label);
    if (!slug) return res.status(400).json({ error: "Noto'g'ri loyiha nomi" });
    const exists = await db.query(`select 1 from projects where slug = $1`, [slug]);
    if (exists.rows[0]) slug = `${slug}_${Date.now().toString(36)}`;

    // Ruxsatlar ekranida har loyiha o'z rangida ko'rinadi.
    const color = await pickProjectColor(req.body.color);

    const r = await db.query(
      `insert into projects (slug, label, anchor_date, posts_target, stories_target, color, has_plan, task_only)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [
        slug,
        String(label).trim(),
        anchor,
        hasPlan ? parseInt(postsTarget) : 0,
        hasPlan ? parseInt(storiesTarget) : 0,
        color,
        hasPlan,
        taskOnly,
      ],
    );
    const project = r.rows[0];
    // Rejasiz loyihada davr ochilmaydi — `getProjectCycleSummary`
    // chaqirilsa u birinchi davrni O'ZI yaratib qo'yardi.
    const summary = hasPlan ? await getProjectCycleSummary(db, project) : null;

    // Jamoa — tanlangan xodimlarga shu loyihaga darhol ROL bilan ruxsat
    // beriladi (alohida "responsible person" ustuni yo'q — mavjud
    // Ruxsatlar/permissions tizimidan foydalanamiz, chunki loyihani
    // amalda ko'rish/belgilash huquqi, Tabel va Ncoin ham aynan shu
    // orqali). Ixtiyoriy: jamoa keyin Ruxsatlar'da tuzilishi mumkin.
    //
    // 2026-12-04: `team: [{ username, role }]` qo'shildi — forma endi
    // SMM / mobilograf / montajor / dizaynerni rol bilan tanlaydi. Avval
    // faqat `assigneeUsernames` bor edi va rol xodimning lavozimidan
    // olinardi, ya'ni loyihaning SMM'ini keyin Ruxsatlar'da qo'lda
    // to'g'rilash kerak bo'lardi. Eski maydon ham qabul qilinadi (eski
    // ochiq oyna yoki boshqa mijoz buzilmasin).
    const assignedUsernames = [];
    if (jamoa.size) {
      // Ruxsatlar ekrani bilan bir xil: adminlar ham biriktiriladi,
      // faqat faol va o'chirilmagan xodimlar.
      const ur = await db.query(
        `select id, username, position from users
          where lower(username) = any($1::text[]) and is_active and access_status <> 'removed'`,
        [[...jamoa.keys()]],
      );
      for (const u of ur.rows) {
        const role = jamoa.get(String(u.username).toLowerCase()) || (PERM_ROLES.includes(u.position) ? u.position : "boshqa");
        await db.query(
          `insert into permissions (user_id, project_id, role) values ($1, $2, $3)
           on conflict do nothing`,
          [u.id, project.id, role],
        );
        assignedUsernames.push(u.username);
      }
      if (notifyTelegram !== false) {
        await Promise.allSettled(
          ur.rows.map((u) =>
            notifyProjectAssigned(db, { assigneeUserId: u.id, projectLabel: project.label, actorUsername: req.user.username }),
          ),
        );
      }
    }

    res.json({
      ok: true,
      project: {
        id: project.slug,
        label: project.label,
        hasPlan,
        k: summary ? summary.cycle.posts_target : 0,
        s: summary ? summary.cycle.stories_target : 0,
        anchorDate: project.anchor_date,
        cycleId: summary ? summary.cycle.id : null,
        periodStart: summary ? summary.cycle.period_start : null,
        periodEnd: summary ? summary.cycle.period_end : null,
        assignedUsernames,
      },
    });
  } catch (e) {
    serverError(res, e, "POST /api/projects");
  }
});

// ── Loyiha logosi (egasi, 2026-12-14) ────────────────────────────────
// Frontend rasmni 256×256 kvadratga (shaffofligi saqlanib, PNG)
// kichraytirib yuboradi. Loyihani tahrirlash huquqi bilan bir xil —
// faqat admin.
const LOGO_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
app.post("/api/projects/:slug/logo", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const pr = await db.query(`select id, slug from projects where slug = $1`, [req.params.slug]);
    if (!pr.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
    const m = String(req.body.imageBase64 || "").match(/^data:([a-z/]+);base64,(.+)$/i);
    if (!m) return res.status(400).json({ error: "Rasm fayli kerak" });
    const ext = LOGO_TYPES[m[1].toLowerCase()];
    if (!ext) return res.status(400).json({ error: "Faqat JPG, PNG yoki WEBP" });
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ error: "Rasm 2MB dan oshmasin" });
    const blob = await blobPut(`logo/${pr.rows[0].slug}-${Date.now()}.${ext}`, buf, { access: "public", contentType: m[1] });
    await db.query(`update projects set logo_url = $1 where id = $2`, [blob.url, pr.rows[0].id]);
    res.json({ ok: true, url: blob.url });
  } catch (e) {
    serverError(res, e, "POST /api/projects/:slug/logo", req);
  }
});
app.delete("/api/projects/:slug/logo", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    await db.query(`update projects set logo_url = null where slug = $1`, [req.params.slug]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/projects/:slug/logo", req);
  }
});

app.put("/api/projects/:slug", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const projR = await db.query(`select * from projects where slug = $1 and is_active = true`, [
      req.params.slug,
    ]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });

    const { label, postsTarget, storiesTarget, applyToCurrentCycle, periodStart } = req.body;
    const newLabel = (label ?? project.label).toString().trim();
    const newK = postsTarget != null ? parseInt(postsTarget) : project.posts_target;
    const newS = storiesTarget != null ? parseInt(storiesTarget) : project.stories_target;

    await db.query(`update projects set label = $1, posts_target = $2, stories_target = $3 where id = $4`, [
      newLabel,
      newK,
      newS,
      project.id,
    ]);

    // Rejasiz loyihada joriy davr yo'q va ochilmasligi ham kerak.
    const applyNow = applyToCurrentCycle !== false && project.has_plan;
    if (applyNow) {
      const { cycle } = await ensureCurrentCycle(db, project);
      await db.query(`update project_cycles set posts_target = $1, stories_target = $2 where id = $3`, [
        newK,
        newS,
        cycle.id,
      ]);
      // Reja kamaytirilsa, chegaradan tashqaridagi belgilar ENDI
      // O'CHIRILMAYDI (2026-11-30): ular haqiqatda bajarilgan ish —
      // «qo'shimcha» bo'lib qoladi (Tabel/Ncoin ham saqlanadi). Avval
      // o'chirilardi va loyiha nomini tahrirlash ham qo'shimcha ishni
      // yo'qotib yuborardi.

      // Ba'zi loyihalar oyning o'rtasidan boshlangan — joriy davr sanasi
      // noto'g'ri kiritilgan bo'lishi mumkin. Tuzatilsa: bugungi davr
      // yangi kundan boshlab qayta hisoblanadi VA loyihaning anchor_date'i
      // ham shu kunga moslab suriladi — shu bilan KEYINGI davrlar ham
      // to'g'ri kundan boshlanadi (faqat o'tgan/yopilgan davrlar
      // o'zgarishsiz qoladi).
      if (periodStart && periodStart !== cycle.period_start) {
        if (cycle.cycle_index > 1) {
          const prevR = await db.query(
            `select period_end from project_cycles where project_id = $1 and cycle_index = $2`,
            [project.id, cycle.cycle_index - 1],
          );
          if (prevR.rows[0] && periodStart <= prevR.rows[0].period_end) {
            return res.status(400).json({ error: "Boshlanish sanasi oldingi davr tugashidan keyin bo'lishi kerak" });
          }
        }
        const newAnchor = addMonthsClamped(periodStart, -(cycle.cycle_index - 1));
        const bounds = cycleBounds(newAnchor, cycle.cycle_index);
        // Muhim: agar tuzatilgan davr tugash sanasi allaqachon o'tib
        // ketgan bo'lsa, keyingi ensureCurrentCycle() chaqiruvida bu davr
        // darhol "qarz" bilan yopib yuboriladi — sana xato kiritilgani
        // uchun jamoa hali maqsadga yeta olmagani adolatsiz hisoblanadi.
        // Shuning uchun bunday holatda tuzatishga yo'l qo'yilmaydi.
        if (bounds.periodEnd < todayTashkent()) {
          return res
            .status(400)
            .json({ error: "Bu sana bilan davr allaqachon tugagan bo'lardi — loyiha qarz hisobiga tushib qolmasligi uchun kechroq sana tanlang" });
        }
        await db.query(`update projects set anchor_date = $1 where id = $2`, [newAnchor, project.id]);
        await db.query(`update project_cycles set period_start = $1, period_end = $2 where id = $3`, [
          bounds.periodStart,
          bounds.periodEnd,
          cycle.id,
        ]);
      }
    }
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "PUT /api/projects/:slug");
  }
});

// Loyiha oyning o'rtasidan boshlangan, lekin davr chegarasi noto'g'ri
// (masalan to'liq kalendar-oy) qo'yilgani uchun OLDINGI davr allaqachon
// "qarz" bilan yopilib ulgurgan bo'lsa — shu yerda tuzatiladi. Faqat
// eng OXIRGI yopilgan davr uchun (joriy davrdan bevosita oldingi) va
// faqat joriy davrda hali hech narsa belgilanmagan bo'lsa (xavfsizlik —
// aks holda ikki davrni "birlashtirish" noaniq bo'lib qoladi). Agar
// to'g'irlangan sana bilan haqiqiy muddat hali o'tmagan bo'lsa (bugungi
// kundan keyin tugaydi) — oldingi davr qayta ochiladi va "qarz" belgisi
// olib tashlanadi (joriy davr esa, hali bo'sh bo'lgani uchun, shunchaki
// o'chiriladi). Aks holda — bu tuzatish qarz holatini o'zgartirmasligi
// aniq bo'lgani uchun rad etiladi.
app.post("/api/projects/:slug/fix-previous-cycle", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const projR = await db.query(`select * from projects where slug = $1 and is_active = true`, [
      req.params.slug,
    ]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });

    const periodStart = (req.body.periodStart || "").trim();
    if (!periodStart) return res.status(400).json({ error: "Sana kerak" });

    const active = await getActiveCycle(db, project.id);
    if (!active) return res.status(400).json({ error: "Joriy davr topilmadi" });
    if (active.cycle_index <= 1) {
      return res.status(400).json({ error: "Bu birinchi davr — undan oldingi davr yo'q" });
    }
    const { doneK, doneS } = await countDoneChecks(db, active.id);
    if (doneK > 0 || doneS > 0) {
      return res.status(400).json({ error: "Joriy davrda allaqachon belgilar bor — bu tuzatish endi qo'llanilmaydi" });
    }

    const prevR = await db.query(
      `select * from project_cycles where project_id = $1 and cycle_index = $2`,
      [project.id, active.cycle_index - 1],
    );
    const prev = prevR.rows[0];
    if (!prev || prev.status !== "closed") {
      return res.status(400).json({ error: "Oldingi yopilgan davr topilmadi" });
    }

    if (prev.cycle_index > 1) {
      const prevPrevR = await db.query(
        `select period_end from project_cycles where project_id = $1 and cycle_index = $2`,
        [project.id, prev.cycle_index - 1],
      );
      if (prevPrevR.rows[0] && periodStart <= prevPrevR.rows[0].period_end) {
        return res.status(400).json({ error: "Boshlanish sanasi undan oldingi davr tugashidan keyin bo'lishi kerak" });
      }
    }

    const newAnchor = addMonthsClamped(periodStart, -(prev.cycle_index - 1));
    const bounds = cycleBounds(newAnchor, prev.cycle_index);
    if (bounds.periodEnd < todayTashkent()) {
      return res
        .status(400)
        .json({ error: "Bu sana bilan ham davr allaqachon tugagan bo'lardi — qarz holati o'zgarmaydi" });
    }

    await db.withTransaction(async (client) => {
      await client.query(`delete from project_cycles where id = $1`, [active.id]);
      await client.query(
        `update project_cycles
         set period_start = $1, period_end = $2, status = 'active', is_debt = false, closed_at = null
         where id = $3`,
        [bounds.periodStart, bounds.periodEnd, prev.id],
      );
      await client.query(`update projects set anchor_date = $1 where id = $2`, [newAnchor, project.id]);
    });

    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/projects/:slug/fix-previous-cycle");
  }
});

// Loyihani arxivlash (yumshoq o'chirish). Tarixiy davrlar/belgilar
// saqlanib qoladi — faqat yangi davrlar ochilishi to'xtaydi.
app.delete("/api/projects/:slug", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const projR = await db.query(`select * from projects where slug = $1 and is_active = true`, [
      req.params.slug,
    ]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    await db.query(`update projects set is_active = false where id = $1`, [project.id]);
    // Arxivlangan sana (0037). Ustun hali yo'q bo'lsa — jim o'tkaziladi.
    await db.query(`update projects set archived_at = now() where id = $1`, [project.id]).catch(() => {});
    const active = await getActiveCycle(db, project.id);
    if (active) await closeCycle(db, active.id);
    res.json({ ok: true, archived: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/projects/:slug");
  }
});

// ── LOYIHALAR ARXIVI (D20, 2026-11-12) ───────────────────────────────
// Avval arxivlangan loyihani ko'rish ham, qaytarish ham imkonsiz edi —
// faqat bazada qo'lda. Qaytarishda davr mavjud qoida bilan aniqlanadi
// (`ensureCurrentCycle`): qarzli davr turgan bo'lsa u qayta ochiladi
// («qarz yopilmaguncha yangi davr yo'q» qoidasi), jadval uzoq orqada
// qolgan bo'lsa — bugundan yangi davr. Ruxsatlar arxivlashda
// o'chirilmaydi, shuning uchun jamoa ham qaytadi.
app.get("/api/projects/archived", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    // Mas'ul (SMM, bo'lmasa birinchi biriktirilgan xodim) va oxirgi davr —
    // arxiv ro'yxatida «—» o'rniga kim yuritgani va qachongacha ishlagani
    // ko'rinsin. Bir xil nomli loyihalar (masalan qayta ochilgan) shu
    // bilan ajraladi (2026-11-13).
    const r = await db.query(
      `select p.*,
              (select coalesce(nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), '@' || u.username)
                 from permissions pm join users u on u.id = pm.user_id
                where pm.project_id = p.id
                order by (pm.role = 'smm') desc, u.first_name nulls last
                limit 1) as masul,
              (select pc.period_end from project_cycles pc
                where pc.project_id = p.id order by pc.period_end desc limit 1) as oxirgi_davr
         from projects p where p.is_active = false and not coalesce(p.alohida, false)
        order by coalesce(p.archived_at, 'epoch'::timestamptz) desc, p.label`,
    );
    res.json({
      projects: r.rows.map((p) => ({
        id: p.slug,
        label: p.label,
        color: p.color || null,
        logo: p.logo_url || null,
        hasPlan: p.has_plan !== false,
        archivedAt: p.archived_at || null,
        owner: p.masul || null,
        lastPeriodEnd: p.oxirgi_davr ? (p.oxirgi_davr instanceof Date ? p.oxirgi_davr.toISOString() : String(p.oxirgi_davr)).slice(0, 10) : null,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/projects/archived", req);
  }
});
app.post("/api/projects/:slug/restore", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(`select * from projects where slug = $1 and is_active = false`, [req.params.slug]);
    const project = r.rows[0];
    if (!project) return res.status(404).json({ error: "Arxivda bunday loyiha yo'q" });
    await db.query(`update projects set is_active = true where id = $1`, [project.id]);
    await db.query(`update projects set archived_at = null where id = $1`, [project.id]).catch(() => {});
    if (project.has_plan !== false) await ensureCurrentCycle(db, { ...project, is_active: true });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/projects/:slug/restore", req);
  }
});

// ── CHECKS — post/stories belgisini yoqish/o'chirish ────────────────
// Post uchun Ncoin oluvchilar. Qo'lda belgilash (PATCH /api/checks) va
// Kontent plan'dagi "Joylandi" (2026-12-14) BIR XIL qoidani ishlatishi
// shart — shuning uchun alohida funksiya. Video post: video olgan +1,
// montaj qilgan +1, SMM +1; dizayn post: dizayner +1, SMM +1.
function postNcoinOluvchilari(project, { isDesignPost, designerUserId, videographerUserId, editorUserId, smmRows }) {
  const recipients = [];
  const nom = escHtmlTg(project.label);
  if (isDesignPost) {
    if (designerUserId) {
      recipients.push({
        userId: designerUserId,
        amount: 1,
        reason: "post_design",
        text: `"${nom}" loyihasida dizayn post (karusel) tayyorlaganingiz uchun 1 Ncoin qo'shildi.`,
      });
    }
  } else {
    if (videographerUserId) {
      recipients.push({
        userId: videographerUserId,
        amount: 1,
        reason: "post_video",
        text: `"${nom}" loyihasida post uchun video olganingiz uchun 1 Ncoin qo'shildi.`,
      });
    }
    if (editorUserId) {
      recipients.push({
        userId: editorUserId,
        amount: 1,
        reason: "post_edit",
        text: `"${nom}" loyihasida post uchun video montaj qilganingiz uchun 1 Ncoin qo'shildi.`,
      });
    }
  }
  (smmRows || []).forEach((r) =>
    recipients.push({
      userId: r.user_id,
      amount: 1,
      reason: "post_smm",
      text: `"${nom}" loyihasida yangi post chiqdi — 1 Ncoin qo'shildi.`,
    }),
  );
  return recipients;
}
// Bitta davrda bir tur bo'yicha nechta qo'shimcha ish qo'shish mumkin.
const QOSHIMCHA_CHEGARA = 50;
// Belgilash mantig'i nomli funksiyada: HTTP so'rovdan tashqari, keyingi oy
// hisobiga kutayotgan kataklarni yangi davrga joylash ham aynan shu yo'ldan
// o'tadi (Ncoin, tabel, bildirishnoma — hammasi bir xil).
async function checksPatch(req, res) {
  try {
    const { projectSlug, type, seqNumber, checked, cycleId } = req.body;
    // Ichki joylash (kutilganKataklarniJoyla) — tashqi so'rov bu belgini
    // qo'ya olmaydi (route'da o'chiriladi).
    const ichkiJoylash = req.ichkiJoylash === true;
    const hisob = ["joriy", "keyingi"].includes(req.body.hisob) ? req.body.hisob : null;
    // Yangi (ixtiyoriy) maydonlar: kim montaj qildi, kim video oldi,
    // va ish qaysi kuni bajarildi (kalendar shu sana bo'yicha chiziladi).
    // editorId/videographerId — ESKI, staff-based tanlov (endi faqat
    // ko'rsatish uchun saqlanadi, Ncoin bermaydi). editorUserId/
    // videographerUserId — YANGI, loyihaga biriktirilgan USERlardan
    // tanlov — Ncoin shu ikkalasiga (va SMM roliga) qarab beriladi.
    const editorId = req.body.editorId || null;
    const videographerId = req.body.videographerId || null;
    // Post turi (2026-11-28): "design" — dizayner tayyorlagan karusel/
    // dizayn post. Unda video olgan va montajchi bo'lmaydi.
    const postKind = type === "k" ? (req.body.postKind === "design" ? "design" : "video") : null;
    const isDesignPost = postKind === "design";
    const designerUserId = isDesignPost ? req.body.designerUserId || null : null;
    const editorUserId = isDesignPost ? null : req.body.editorUserId || null;
    const videographerUserId = isDesignPost ? null : req.body.videographerUserId || null;
    const workDate = req.body.workDate || null;
    // TABEL: ishni amalda kim bajargani. Berilmasa — eski xulq-atvor
    // saqlanadi (belgilagan kishining o'zi bajargan deb olinadi).
    // Frontend username bilan ishlaydi — id'ga shu yerda o'giriladi.
    let performerIdRaw = req.body.performerId || null;
    if (!performerIdRaw && req.body.performerUsername) {
      const pu = String(req.body.performerUsername).toLowerCase().replace("@", "");
      const pr = await db.query(`select id from users where username = $1`, [pu]);
      if (!pr.rows[0]) return res.status(404).json({ error: "Bajaruvchi topilmadi" });
      performerIdRaw = pr.rows[0].id;
    }
    // Almashtirish sababi har rol uchun alohida keladi: bir ishda
    // SMM o'zi chiqargan, lekin videoni boshqa mobilograf olgan
    // bo'lishi mumkin — sabablari ham boshqa.
    const SABAB_KALITLARI = ["sick", "vacation", "urgent", "other"];
    function sababOlish(reasonKey, noteKey) {
      const reason = req.body[reasonKey] || null;
      const note = (req.body[noteKey] || "").trim() || null;
      if (reason && !SABAB_KALITLARI.includes(reason)) {
        return { xato: "Noto'g'ri sabab" };
      }
      if (note && note.length > 200) {
        return { xato: "Izoh 200 belgidan oshmasligi kerak" };
      }
      return { reason, note };
    }
    const smmSabab = sababOlish("substitutionReason", "substitutionNote");
    const mobSabab = sababOlish("mobilografReason", "mobilografNote");
    const monSabab = sababOlish("montajchiReason", "montajchiNote");
    for (const x of [smmSabab, mobSabab, monSabab]) {
      if (x.xato) return res.status(400).json({ error: x.xato });
    }
    const substitutionReason = smmSabab.reason;
    const substitutionNote = smmSabab.note;
    // storyKind faqat stories (type='s') uchun ma'noli — "info"
    // (gapirib beriladigan, standart) yoki "atmospheric" (atmosferali).
    const storyKind = type === "s" ? req.body.storyKind || "info" : null;
    if (storyKind && !["info", "atmospheric"].includes(storyKind)) {
      return res.status(400).json({ error: "Noto'g'ri stories turi" });
    }
    if (workDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(workDate))) {
      return res.status(400).json({ error: "workDate formati: YYYY-MM-DD" });
    }
    if (!projectSlug || !["k", "s"].includes(type) || !seqNumber) {
      return res.status(400).json({ error: "projectSlug, type, seqNumber majburiy" });
    }

    const projR = await db.query(`select * from projects where slug = $1`, [projectSlug]);
    const project = projR.rows[0];
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });

    const isAdm = isAdminRole(req.user.role);
    if (!isAdm) {
      const permR = await db.query(
        `select 1 from permissions where user_id = $1 and project_id = $2`,
        [req.user.id, project.id],
      );
      if (!permR.rows[0]) {
        return res.status(403).json({ error: `"${project.label}" uchun ruxsat yo'q`, code: "NO_PROJECT_PERMISSION" });
      }
    }

    // Rejasiz loyihada post/stories katagi umuman yo'q.
    if (!project.has_plan) {
      return res.status(400).json({ error: `"${project.label}" loyihasida kontent rejasi yo'q` });
    }

    let cycle;
    if (cycleId) {
      // Eski (yopilgan) davrga qaytib "qarz yopish" — ataylab ruxsat beriladi
      cycle = await getCycleById(db, cycleId);
      if (!cycle || cycle.project_id !== project.id) {
        return res.status(404).json({ error: "Davr topilmadi" });
      }
    } else {
      const ensured = await ensureCurrentCycle(db, project);
      cycle = ensured.cycle;
    }

    const seq = parseInt(seqNumber);
    const targetCount = type === "k" ? cycle.posts_target : cycle.stories_target;
    // QO'SHIMCHA ISH (2026-11-30, egasi): rejadan ortiq post/stories ham
    // belgilanadi — Tabel va Ncoin oddiy ish kabi, foiz 100% dan oshadi,
    // keyingi oy rejasi o'zgarmaydi. Shart: shu turning rejasi to'liq
    // bajarilgan bo'lsin va qo'shimchalar ketma-ket bo'lsin (oraliq yo'q).
    if (!(seq >= 1 && seq <= targetCount + QOSHIMCHA_CHEGARA)) {
      return res.status(400).json({ error: "seqNumber chegaradan tashqarida" });
    }
    if (seq > targetCount && checked) {
      const holat = await db.query(
        `select count(*) filter (where seq_number <= $3)::int as reja_bajarilgan,
                coalesce(max(seq_number), 0)::int as eng_katta
           from checks where cycle_id = $1 and type = $2`,
        [cycle.id, type, targetCount],
      );
      const { reja_bajarilgan, eng_katta } = holat.rows[0];
      if (reja_bajarilgan < targetCount) {
        return res.status(400).json({ error: "Qo'shimcha ish faqat reja to'liq bajarilgach qo'shiladi", code: "PLAN_NOT_DONE" });
      }
      if (seq > Math.max(targetCount, eng_katta) + 1) {
        return res.status(400).json({ error: "Qo'shimchalar ketma-ket qo'shiladi", code: "EXTRA_GAP" });
      }
    }

    // KONTENT PLAN (2026-12-14, egasi): plani bor davrda post katagi
    // qo'lda belgilanmaydi — post Kontent plan'da "Joylandi" bo'lganda
    // o'zi belgilanadi (kim oldi, kim montaj qildi — postdan). Plani yo'q
    // loyihalarda qo'lda belgilash vaqtincha ochiq (asta-sekin hamma
    // loyihaga plan majburiy bo'ladi). Kontent post qo'ygan katakni esa
    // hech kim qo'lda olib tashlamaydi — postning o'zida "Joylanmagan"
    // deb qaytariladi, aks holda post va katak bir-biridan ajrab qoladi.
    if (type === "k") {
      const kpBog = await db.query(
        `select id from kontent_posts where katak_cycle_id = $1 and katak_seq = $2 limit 1`,
        [cycle.id, seq],
      );
      if (kpBog.rows[0]) {
        return res.status(409).json({
          error: "Bu post Kontent plan orqali belgilangan. Uni postning o'zida «Joylanmagan» deb qaytaring",
          code: "KONTENT_POST",
        });
      }
      // 2026-12-21 (egasi): avval faqat SHU davr plani bo'lsa yopilardi —
      // Anhor'da dekabr plani hali yozilmagan paytda (17-dekabr) dekabr
      // 1-katagi qo'lda bosildi, o'sha post esa noyabr qarzini ham yopgan
      // edi — bitta post ikki marta hisoblandi. Endi loyihada BIROR
      // kontent plan bo'lsa, post katagini hech kim (admin ham) qo'lda
      // belgilamaydi — o'tgan davrga ham. Faqat Kontent'dan «Joylandi».
      // Plani umuman yo'q loyihada qo'lda belgilash ochiq; stories o'zgarmaydi.
      if (checked && !ichkiJoylash) {
        const kpBor = await db.query(
          `select 1 from kontent_plans pl
             join kontent_posts p on p.plan_id = pl.id and not p.bekor
            where pl.project_id = $1 limit 1`,
          [project.id],
        );
        if (kpBor.rows[0]) {
          return res.status(409).json({
            error: "Bu loyihada post Kontent plan orqali qo'shiladi: post «Joylandi» bo'lganda katak o'zi belgilanadi",
            code: "KONTENT_PLAN",
          });
        }
      }
    }

    // 2026-11-11 (desktop biznes mantiq, D10/D12): yopilgan davrga
    // faqat admin yozadi. Avval `cycleId` bilan har qanday jamoa a'zosi
    // o'tgan oyni o'zgartira olardi — bu Tabel va Ncoin'ni orqaga
    // qarab buzish yo'li edi. Qarzdagi JORIY davr `active` bo'lib
    // turadi (ensureCurrentCycle uni yopmaydi), shuning uchun oddiy
    // qarz yopish bu cheklovga tushmaydi.
    if (cycle.status !== "active" && !isAdm) {
      return res.status(403).json({ error: "Yopilgan davrni faqat admin o'zgartira oladi" });
    }

    // QAYSI OY HISOBIGA (egasi, 2026-12-16). Faol davrda yangi katak
    // belgilanayotganda ikki holatda so'raladi:
    //   • reja to'lgan (ortiqcha) — shu oyga qo'shimcha ish (ba'zi
    //     loyihalar ortiqchasiga alohida to'laydi) yoki keyingi oy hisobiga;
    //   • oy muddati o'tib qarzli turibdi — qarzni yopadi yoki keyingi oy
    //     hisobiga (keyingi oy uchun oldindan chiqqan kontent).
    // Yopilgan davrga qaytib qarz yopish (cycleId) va ichki joylash — so'ralmaydi.
    if (checked && !ichkiJoylash && !cycleId && cycle.status === "active") {
      const mavjud = (await db.query(`select 1 from checks where cycle_id = $1 and type = $2 and seq_number = $3`, [cycle.id, type, seq])).rows[0];
      const ortiqcha = seq > targetCount;
      const qarzli = cycle.period_end < todayTashkent();
      if (!mavjud && (ortiqcha || qarzli)) {
        if (!hisob) {
          return res.status(422).json({
            error: "Bu kontent qaysi oy hisobiga yozilsin?",
            code: "HISOB_KERAK",
            holat: ortiqcha ? "ortiqcha" : "qarz",
            davr: { start: cycle.period_start, end: cycle.period_end },
          });
        }
        if (hisob === "keyingi") {
          const sorov = { ...req.body };
          ["projectSlug", "type", "seqNumber", "checked", "cycleId", "hisob", "workDate"].forEach((k) => delete sorov[k]);
          const k = await db.query(
            `insert into kutilgan_kataklar (project_id, type, dan_cycle_index, sorov, work_date, marked_by)
             values ($1, $2, $3, $4::jsonb, $5, $6) returning id`,
            [project.id, type, cycle.cycle_index, JSON.stringify(sorov), workDate || todayTashkent(), req.user.id],
          );
          const { doneK, doneS } = await countDoneChecks(db, cycle.id);
          return res.json({ ok: true, kutilmoqda: true, kutilganId: k.rows[0].id, checked: false, doneK, doneS, cycleStatus: cycle.status, isDebt: cycle.is_debt });
        }
      }
    }

    // Ish sanasi chegarasi (D10 «Boshqa sana»). Avval istalgan sana
    // qabul qilinardi: davr boshidan oldingi sana hech qaysi haftaga
    // tushmay haftalik grafikdan yo'qolardi, kelajak sana esa
    // Faollikni buzardi. Endi: davr boshidan bugungacha. Yopilgan
    // davrda — o'sha davr oralig'ida (o'tgan oy ishi bugunga yozilmasin).
    if (checked && workDate && !ichkiJoylash) {
      const bugun = todayTashkent();
      const oxiri = cycle.status === "active" ? bugun : (cycle.period_end < bugun ? cycle.period_end : bugun);
      if (workDate > bugun) {
        return res.status(400).json({ error: "Kelajak sanasini tanlab bo'lmaydi" });
      }
      if (workDate < cycle.period_start || workDate > oxiri) {
        return res.status(400).json({
          error: `Sana davr ichida bo'lishi kerak: ${cycle.period_start} — ${oxiri}`,
          code: "WORK_DATE_OUT_OF_CYCLE",
        });
      }
    }

    // ── TABEL: mas'ul va bajaruvchi ──────────────────────────────
    // Mas'ul — loyihaning SMM roli berilgan xodimi (belgilash paytidagi
    // holat, yozuvga snapshot qilinadi: keyin rol almashsa ham eski
    // ishlar eski mas'ulda qoladi).
    const asgR = await db.query(
      `select role, user_id from permissions
        where project_id = $1 and role in ('smm','mobilograf','montajchi')`,
      [project.id],
    );
    const rolMuhri = {};
    asgR.rows.forEach((r) => {
      if (!rolMuhri[r.role]) rolMuhri[r.role] = r.user_id;
    });
    const assigneeId = rolMuhri.smm || null;
    // Mobilograf va montajchi uchun ham xuddi shunday muhr. Avval
    // faqat SMM muhrlanardi va qolgan ikki rol bo'yicha zamena
    // "hozirgi ruxsatlar" bilan solishtirib topilardi — ya'ni rol
    // almashgach o'tgan oylarning hisobi ham o'zgarib ketardi.
    const mobilografAssignedId = rolMuhri.mobilograf || null;
    // Stories'ni loyihaning O'Z mobilografi montaj qilsa — bu zamena
    // emas (2026-11-25, egasi: videograf stories'ni o'zi ham montaj
    // qiladi). Shunda "rejadagi montajor" sifatida o'sha mobilograf
    // muhrlanadi — tabel va tarix ham zamena ko'rsatmaydi, sabab
    // so'ralmaydi. Postda qoida o'zgarmagan.
    const montajchiAssignedId =
      type === "s" && editorUserId && mobilografAssignedId &&
      String(editorUserId) === String(mobilografAssignedId)
        ? mobilografAssignedId
        : rolMuhri.montajchi || null;
    const performerId = performerIdRaw || req.user.id;
    const isSubstitution = !!assigneeId && String(performerId) !== String(assigneeId);
    // Mobilograf/montajor zamenasi — maydonda ko'rsatilgan xodim
    // muhrlangan rejadagi xodimdan farq qilsa. Maydon bo'sh bo'lsa
    // zamena ham yo'q (bu "kim qilgani yozilmagan" holati).
    const isMobSub =
      !!mobilografAssignedId && !!videographerUserId &&
      String(videographerUserId) !== String(mobilografAssignedId);
    const isMonSub =
      !!montajchiAssignedId && !!editorUserId &&
      String(editorUserId) !== String(montajchiAssignedId);

    // Belgini tahrirlash va olish huquqi (D10/D11, 2026-11-11): admin,
    // belgilagan odam va loyihaning SMM'i. Avval loyihaga ruxsati bor
    // har kim birovning belgisini olib tashlay olardi — bu o'sha
    // odamlarning Ncoin'ini qaytarib olish degani. Eski qatorlarda
    // `marked_by` bo'sh bo'lishi mumkin — o'shanda `done_by` olinadi.
    if (!isAdm) {
      const eskiR = await db.query(
        `select marked_by, done_by from checks where cycle_id = $1 and type = $2 and seq_number = $3`,
        [cycle.id, type, seq],
      );
      const eski = eskiR.rows[0];
      if (eski) {
        const egasi = eski.marked_by || eski.done_by;
        const smmmi = asgR.rows.some((r) => r.role === "smm" && String(r.user_id) === String(req.user.id));
        if (String(egasi) !== String(req.user.id) && !smmmi) {
          return res.status(403).json({
            error: checked
              ? "Bu katak allaqachon belgilangan. Uni belgilagan odam, loyiha SMM'i yoki admin o'zgartira oladi"
              : "Belgini faqat uni qo'ygan odam, loyiha SMM'i yoki admin olib tashlay oladi",
            code: "CHECK_NOT_OWNER",
          });
        }
      }
    }

    if (checked) {
      // Bajaruvchi — o'zi yoki SHU LOYIHAGA biriktirilgan xodim.
      //
      // Avval bu faqat admin huquqi edi, lekin oyna bajaruvchini sukut
      // bo'yicha loyihaning SMM'iga qo'yadi — ya'ni loyiha jamoasining
      // a'zosi (montajchi, mobilograf) bajarilgan ishni belgilamoqchi
      // bo'lsa, birinchi bosishdayoq 403 olardi va umuman belgilay
      // olmasdi.
      //
      // Loyihada ishlamaydigan xodimni ko'rsatish avvalgidek faqat
      // adminga ochiq: belgilash Ncoin ham beradi, shuning uchun
      // begona odamga ish yozib qo'yish yo'li ochiq qolmasligi kerak.
      if (performerIdRaw && String(performerIdRaw) !== String(req.user.id) && !isAdm) {
        const teamR = await db.query(
          `select 1 from permissions where user_id = $1 and project_id = $2`,
          [performerIdRaw, project.id],
        );
        if (!teamR.rows[0]) {
          return res.status(403).json({
            error: "Bu xodim bu loyihaga biriktirilmagan — uni bajaruvchi qilib faqat admin belgilay oladi",
          });
        }
      }
      // Sabab — bajaruvchi mas'uldan farq qilsa majburiy (yangi oqimda,
      // ya'ni bajaruvchi aniq tanlanganda).
      if (performerIdRaw && isSubstitution && !substitutionReason) {
        return res.status(422).json({ error: "Sababni tanlang" });
      }
      if (substitutionReason === "other" && !substitutionNote) {
        return res.status(422).json({ error: "«Boshqa» uchun izoh yozing" });
      }
      // Mobilograf/montajor uchun ham xuddi shu talab: tabelda
      // "nega almashgan" ustuni sabab yozilmasa bo'sh qoladi va
      // oylik hisobida savol tug'diradi.
      if (isMobSub && !mobSabab.reason) {
        return res.status(422).json({ error: "Mobilograf almashgan — sababini tanlang" });
      }
      if (mobSabab.reason === "other" && !mobSabab.note) {
        return res.status(422).json({ error: "Mobilograf uchun «Boshqa» — izoh yozing" });
      }
      if (isMonSub && !monSabab.reason) {
        return res.status(422).json({ error: "Montajor almashgan — sababini tanlang" });
      }
      if (monSabab.reason === "other" && !monSabab.note) {
        return res.status(422).json({ error: "Montajor uchun «Boshqa» — izoh yozing" });
      }
      // Dizayn post — kim tayyorlagani yozilmasa, Ncoin ham, hisobot
      // ham egasiz qoladi (yangi oqimda forma buni majburlaydi).
      if (isDesignPost && performerIdRaw && !designerUserId) {
        return res.status(422).json({ error: "«Dizayn qildi» — dizaynerni tanlang" });
      }
      // TZ'da "yopilgan oy faqat o'qish uchun" deyilgan, lekin bu
      // yerda ataylab qilingan mavjud imkoniyat bor: yopilgan davrga
      // qaytib QARZNI YOPISH (yuqoridagi `cycleId` shoxiga qarang).
      // Uni bloklash qarzni yopish yo'lini butunlay uzib qo'yardi,
      // shuning uchun yopilgan davrda faqat BAJARUVCHINI boshqa
      // xodimga o'zgartirish cheklanadi — belgilashning o'zi ochiq.
      if (cycle.status !== "active" && performerIdRaw && String(performerIdRaw) !== String(req.user.id) && req.user.role !== "super_admin") {
        return res.status(409).json({ error: "Yopilgan davrda bajaruvchini faqat super admin o'zgartira oladi" });
      }
    }

    const ncoinRef = `${cycle.id}:${type}:${seq}`;
    // Holat haqiqatan o'zgardimi. Bir xil so'rov ikki marta kelsa
    // (masalan tugma ikki marta bosilsa), ikkinchisida hech narsa
    // o'zgarmaydi — o'shanda bildirishnoma ham yuborilmasligi kerak.
    let stateChanged = false;
    if (checked) {
      // Qayta belgilanganda ham tafsilotlar yangilanadi (modal qayta ochilsa).
      // `xmax = 0` — Postgres'ning haqiqatan yangi qator INSERT qilingani
      // (ON CONFLICT orqali eski qator yangilanmagani) haqidagi standart
      // belgisi — shu orqali Ncoin faqat HAQIQIY yangi bajarilishda
      // beriladi, tafsilot yangilanganda qayta berilmaydi.
      // Ncoin oluvchilar INSERT'dan OLDIN aniqlanadi: shunda belgi va
      // coinlar bitta tranzaksiyaga sig'adi. Avval ular keyin
      // hisoblanardi va alohida yozilardi — o'rtada uzilish bo'lsa
      // belgi qolib, coin berilmasdan ketardi, qayta urinish esa
      // yordam bermasdi (`xmax = 0` qoidasi ikkinchi marta bermaydi).
      const smmRows =
        type === "k" || storyKind !== "atmospheric"
          ? (await db.query(`select user_id from permissions where project_id = $1 and role = 'smm'`, [project.id])).rows
          : [];
      const recipients =
        type === "k"
          ? postNcoinOluvchilari(project, { isDesignPost, designerUserId, videographerUserId, editorUserId, smmRows })
          : [];
      // Post oluvchilari — postNcoinOluvchilari (Kontent plan'dagi
      // "Joylandi" ham shuni ishlatadi). Quyida faqat stories.
      if (type === "s" && storyKind === "atmospheric") {
        if (videographerUserId) {
          recipients.push({
            userId: videographerUserId,
            amount: 0.1,
            reason: "story_video",
            text: `"${escHtmlTg(project.label)}" loyihasida atmosferali stories uchun video olganingiz uchun 0.1 Ncoin qo'shildi.`,
          });
        }
        if (editorUserId) {
          recipients.push({
            userId: editorUserId,
            amount: 0.1,
            reason: "story_edit",
            text: `"${escHtmlTg(project.label)}" loyihasida atmosferali stories uchun video montaj qilganingiz uchun 0.1 Ncoin qo'shildi.`,
          });
        }
      } else if (type === "s") {
        smmRows.forEach((r) =>
          recipients.push({
            userId: r.user_id,
            amount: 0.2,
            reason: "story_smm",
            text: `"${escHtmlTg(project.label)}" loyihasida yangi stories chiqdi — 0.2 Ncoin qo'shildi.`,
          }),
        );
      }

      const insR = await db.query(
        `insert into checks (cycle_id, type, seq_number, done_by, editor_id, videographer_id, work_date, editor_user_id, videographer_user_id, story_kind,
                             assignee_id, performer_id, substitution_reason, substitution_note, marked_by,
                             mobilograf_assigned_id, montajchi_assigned_id,
                             mobilograf_reason, mobilograf_reason_note,
                             montajchi_reason, montajchi_reason_note,
                             post_kind, designer_user_id)
         values ($1,$2,$3,$4,$5,$6, coalesce($7::date, $8::date), $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
         on conflict (cycle_id, type, seq_number) do update
           set editor_id           = excluded.editor_id,
               videographer_id     = excluded.videographer_id,
               work_date           = excluded.work_date,
               editor_user_id      = excluded.editor_user_id,
               videographer_user_id = excluded.videographer_user_id,
               story_kind          = excluded.story_kind,
               done_by             = excluded.done_by,
               assignee_id         = excluded.assignee_id,
               performer_id        = excluded.performer_id,
               substitution_reason = excluded.substitution_reason,
               substitution_note   = excluded.substitution_note,
               marked_by           = excluded.marked_by,
               mobilograf_assigned_id = excluded.mobilograf_assigned_id,
               montajchi_assigned_id  = excluded.montajchi_assigned_id,
               mobilograf_reason      = excluded.mobilograf_reason,
               mobilograf_reason_note = excluded.mobilograf_reason_note,
               montajchi_reason       = excluded.montajchi_reason,
               montajchi_reason_note  = excluded.montajchi_reason_note,
               post_kind              = excluded.post_kind,
               designer_user_id       = excluded.designer_user_id
         returning (xmax = 0) as inserted`,
        [
          cycle.id,
          type,
          seq,
          // `done_by` bajaruvchiga tenglashtiriladi — devor ekrani,
          // Ncoin va faoliyat tasmasi shu ustundan foydalanadi, ya'ni
          // ish haqiqatan bajargan kishiga hisoblanadi.
          performerId,
          editorId,
          videographerId,
          workDate,
          todayTashkent(),
          editorUserId,
          videographerUserId,
          storyKind,
          assigneeId,
          performerId,
          isSubstitution ? substitutionReason : null,
          isSubstitution ? substitutionNote : null,
          req.user.id,
          mobilografAssignedId,
          montajchiAssignedId,
          isMobSub ? mobSabab.reason : null,
          isMobSub && mobSabab.reason === "other" ? mobSabab.note : null,
          isMonSub ? monSabab.reason : null,
          isMonSub && monSabab.reason === "other" ? monSabab.note : null,
          postKind,
          designerUserId,
        ],
      );
      stateChanged = !!insR.rows[0]?.inserted;
      if (stateChanged) {
        // Coinlar bitta tranzaksiyada beriladi: yoki hammasi yoziladi,
        // yoki hech biri. Avval har biri alohida yozilib, xatosi
        // shunchaki log'ga tushardi — o'shanda ish bajarilgan bo'lib
        // ko'rinib, coin esa hech qachon berilmay qolardi.
        try {
          await db.withTransaction(async (c) => {
            for (const rcp of recipients) {
              await awardNcoin(c, {
                userId: rcp.userId,
                amount: rcp.amount,
                reason: rcp.reason,
                referenceType: "check",
                referenceId: ncoinRef,
              });
            }
          });
          // Telegram xabari tranzaksiyadan TASHQARIDA: tashqi xizmat
          // ishlamasligi coin yozuvini bekor qilmasligi kerak.
          // Javobdan OLDIN kutiladi (serverless: javobdan keyingi ish
          // yarmida qoladi). Endi bu ilova ichidagi bildirishnomani ham
          // yozadi (D29) — u yo'qolmasligi kerak.
          await Promise.allSettled(
            recipients.map((rcp) =>
              notifyNcoinChange(db, rcp.userId, rcp.amount, rcp.text).catch((e) =>
                console.error("Ncoin bildirishnomasi xatosi:", rcp.reason, e.message),
              ),
            ),
          );
        } catch (e) {
          console.error("[Ncoin berilmadi]", ncoinRef, e.message);
        }
      }
    } else {
      const delR = await db.query(
        `delete from checks where cycle_id = $1 and type = $2 and seq_number = $3 returning cycle_id`,
        [cycle.id, type, seq],
      );
      stateChanged = !!delR.rows[0];
      if (stateChanged) {
        await reverseNcoin(db, {
          referenceType: "check",
          referenceId: ncoinRef,
          reason: "check_reversed",
        }).catch((e) => console.error("Ncoin qaytarish xatosi:", e.message));
      }
    }

    if (cycle.status === "closed") {
      cycle = await recomputeDebtIfClosed(db, cycle.id);
    }

    const { doneK, doneS } = await countDoneChecks(db, cycle.id);

    // Bildirishnoma javob bilan BIRGA kutiladi (serverless'da
    // yo'qolmasligi uchun) va FAQAT holat o'zgargan bo'lsa yuboriladi.
    if (stateChanged) {
      await notifyCheckChange(db, {
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        project,
        cycle,
        type,
        seqNumber: seq,
        checked: !!checked,
        doneK,
        doneS,
      }).catch((e) => console.error("Bildirishnoma xatosi:", e.message));
    }

    res.json({ ok: true, checked: !!checked, doneK, doneS, cycleStatus: cycle.status, isDebt: cycle.is_debt });
  } catch (e) {
    serverError(res, e, "PATCH /api/checks");
  }
}
app.patch("/api/checks", auth, (req, res) => {
  delete req.ichkiJoylash;
  return checksPatch(req, res);
});

// ── KONTENT PLAN (2026-12-14, egasi) ─────────────────────────────────
// Loyihaning oylik kontent plani (Notion o'rniga) va har postning
// "yetkazib berish" yo'li. Qoidalar — lib/kontent.js; migratsiya — 0044.
//
// Huquq:
//   - planni yozish/tahrirlash, mas'ul almashtirish, bekor qilish —
//     admin va loyihaning SMM'i;
//   - bosqichni topshirish — hozirgi bosqich mas'uli (yoki SMM/admin);
//   - ko'rish va izoh — loyiha jamoasi (permissions) va adminlar.
// Post "joylandi" bo'lganda loyihaning post katagi (checks) o'zi
// belgilanadi — Ncoin va Tabel qo'lda belgilashdagi bilan BIR XIL
// (postNcoinOluvchilari), kim oldi / kim montaj qildi — bosqich
// mas'ullaridan.
const KP = require("./lib/kontent");

function kpIsm(u) {
  if (!u) return null;
  const f = String(u.first_name || "").trim();
  const l = String(u.last_name || "").trim();
  if (!f) return "@" + u.username;
  return l ? `${f} ${l.slice(0, 1).toUpperCase()}.` : f;
}
function kpOdam(u) {
  if (!u) return null;
  return { username: u.username, ism: kpIsm(u), toliqIsm: [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username, avatar: u.avatar_url || null };
}

// Loyiha jamoasi: { rollar: {smm: user, mobilograf: user, …}, azolar: [user…] }.
// Har roldan birinchi FAOL xodim olinadi (bir rolda ikki kishi bo'lsa —
// qolganlari postda qo'lda tanlanadi).
async function kpJamoa(projectId) {
  const r = await db.query(
    `select u.id, u.username, u.first_name, u.last_name, u.avatar_url, p.role
       from permissions p join users u on u.id = p.user_id
      where p.project_id = $1 and u.is_active and u.access_status = 'active'
      order by p.created_at nulls last, u.username`,
    [projectId],
  );
  const rollar = {};
  r.rows.forEach((x) => {
    if (x.role && !rollar[x.role]) rollar[x.role] = x;
  });
  return { rollar, azolar: r.rows };
}

async function kpFoydalanuvchilar(ids) {
  const toza = [...new Set(ids.filter(Boolean).map(String))];
  if (!toza.length) return {};
  const r = await db.query(
    `select id, username, first_name, last_name, avatar_url from users where id = any($1::uuid[])`,
    [toza],
  );
  const m = {};
  r.rows.forEach((u) => (m[String(u.id)] = u));
  return m;
}

// Foydalanuvchining shu loyihadagi huquqi.
async function kpHuquq(req, project, jamoa) {
  const admin = isAdminRole(req.user.role);
  const azo = jamoa.azolar.find((a) => String(a.id) === String(req.user.id));
  const smm = !!azo && azo.role === "smm";
  return { admin, smm, azo: !!azo, tahrir: admin || smm, korish: admin || !!azo };
}

async function kpLoyiha(slug) {
  const r = await db.query(`select * from projects where slug = $1`, [slug]);
  return r.rows[0] || null;
}

// Davr: joriy davr yoki `davr` (YYYY-MM-DD, davr boshi). Keyingi davr
// oldindan yoziladi (yanvar plani dekabrda), u hali project_cycles'da
// bo'lmaydi — sanalari hisoblab olinadi.
async function kpDavr(project, davrBoshi) {
  const { cycle } = await ensureCurrentCycle(db, project);
  const joriy = { start: cycle.period_start, end: cycle.period_end, cycleId: cycle.id, cycle };
  if (!davrBoshi || davrBoshi === joriy.start) return { ...joriy, joriy: true };
  const r = await db.query(`select * from project_cycles where project_id = $1 and period_start = $2`, [project.id, davrBoshi]);
  if (r.rows[0]) {
    const c = r.rows[0];
    return { start: c.period_start, end: c.period_end, cycleId: c.id, cycle: c, joriy: false };
  }
  // Hali ochilmagan davr: faqat joriydan KEYINGI bittasi (oldindan yozish)
  // yoki keyingisidan keyingisi — uzoq kelajak emas.
  let s = addDays(joriy.end, 1);
  for (let i = 0; i < 3; i++) {
    const e = addDays(addMonthsClamped(s, 1), -1);
    if (s === davrBoshi) return { start: s, end: e, cycleId: null, cycle: null, joriy: false };
    s = addDays(e, 1);
  }
  return null;
}

async function kpQoshniDavrlar(project, davr) {
  const oldR = await db.query(
    `select period_start from project_cycles where project_id = $1 and period_end < $2 order by period_start desc limit 1`,
    [project.id, davr.start],
  );
  const keyingi = addDays(davr.end, 1);
  // Kelajakka faqat 2 davr oldinga (joriy + 2).
  const { cycle } = await ensureCurrentCycle(db, project);
  const chegara = addDays(addMonthsClamped(addDays(cycle.period_end, 1), 2), -1);
  return {
    oldingi: oldR.rows[0]?.period_start || null,
    keyingi: keyingi <= chegara ? keyingi : null,
  };
}

async function kpPlanOl(projectId, davrStart) {
  const r = await db.query(`select * from kontent_plans where project_id = $1 and period_start = $2`, [projectId, davrStart]);
  return r.rows[0] || null;
}

async function kpPlanYarat(project, davr, userId) {
  const r = await db.query(
    `insert into kontent_plans (project_id, period_start, period_end, cycle_id, created_by, rubrikalar)
     values ($1, $2, $3, $4, $5,
             -- Rubrikalar o'tgan oydan olinadi (dizayn: "rubrikalar o'tgan oydan").
             coalesce((select rubrikalar from kontent_plans where project_id = $1 and period_start < $2
                        order by period_start desc limit 1), '[]'::jsonb))
     on conflict (project_id, period_start) do update set updated_at = kontent_plans.updated_at
     returning *`,
    [project.id, davr.start, davr.end, davr.cycleId, userId],
  );
  return r.rows[0];
}

// Postni frontend shakliga keltiradi.
function kpPostShakl(p, jamoa, odamlar, bugun, toliq) {
  const yol = KP.yol(p.format);
  const joriyI = yol.indexOf(p.bosqich);
  const yolQadamlar = yol.map((b, i) => {
    const m = KP.bosqichMasuli(p, b, jamoa.rollar);
    const u = m ? odamlar[String(m.userId)] : null;
    return {
      bosqich: b,
      nom: KP.BOSQICH_NOMI[b],
      rol: KP.BOSQICH_ROLI[b],
      masul: u ? kpOdam(u) : null,
      qoshimcha: KP.bosqichQoshimcha(p, b).filter((id) => !m || String(m.userId) !== id).map((id) => odamlar[id]).filter(Boolean).map(kpOdam),
      zamena: m ? m.zamena : false,
      muddat: KP.bosqichMuddati(p, b),
      muddatQolda: !!(p.muddatlar || {})[b],
      holat: p.bekor ? "bekor" : i < joriyI || p.bosqich === "joylandi" ? "otdi" : i === joriyI ? "hozir" : "kutilmoqda",
    };
  });
  const hozir = yolQadamlar[joriyI] || null;
  const keyingi = KP.keyingiBosqich(p.format, p.bosqich);
  const out = {
    id: p.id,
    nomer: p.nomer,
    sana: p.sana,
    mavzu: p.mavzu,
    format: p.format,
    rubrika: p.rubrika,
    buyurtmachi: p.buyurtmachi || null,
    goyaHavola: p.goya_havola,
    tavsif: p.tavsif,
    bosqich: p.bosqich,
    bosqichNomi: KP.BOSQICH_NOMI[p.bosqich],
    holatNomi: p.bekor ? "Bekor qilindi" : KP.BOSQICH_HOLATI[p.bosqich],
    bosqichVaqti: p.bosqich_vaqti,
    yaratildi: p.created_at,
    masul: hozir ? hozir.masul : null,
    muddat: hozir ? hozir.muddat : null,
    keyingi,
    keyingiTugma: keyingi ? KP.OTKAZISH[keyingi] : null,
    yol: yolQadamlar,
    muammolar: KP.postMuammolari(p, jamoa.rollar, bugun),
    qaytarilgan: p.qaytarilgan,
    qaytarishSababi: p.qaytarish_sababi,
    bekor: p.bekor,
    hisob: p.hisob,
    joylandiAt: p.joylandi_at,
    katak: p.katak_seq ? { seq: p.katak_seq, kutilmoqda: p.katak_kutilmoqda } : p.katak_kutilmoqda ? { kutilmoqda: true } : null,
    syomkaVaqt: p.syomka_vaqt,
    syomkaJoy: p.syomka_joy,
    syomkaRejaId: p.syomka_event_id || null,
    faylHavola: p.fayl_havola,
    faylIzoh: p.fayl_izoh,
  };
  if (toliq) {
    out.goya = p.goya || {};
    out.ssenariy = p.ssenariy || "";
    out.muddatlar = p.muddatlar || {};
    out.masullar = p.masullar || {};
  } else {
    out.ssenariyBor = !!(p.ssenariy && String(p.ssenariy).replace(/<[^>]*>/g, "").trim());
  }
  return out;
}

// Bir nechta post uchun kerakli odamlar (jamoa + qo'lda tanlanganlar).
async function kpOdamlar(postlar, jamoa) {
  const ids = jamoa.azolar.map((a) => a.id);
  postlar.forEach((p) => Object.values(p.masullar || {}).forEach((m) => {
    if (m && m.userId) ids.push(m.userId);
    if (m && Array.isArray(m.qoshimcha)) ids.push(...m.qoshimcha);
  }));
  const m = await kpFoydalanuvchilar(ids);
  jamoa.azolar.forEach((a) => (m[String(a.id)] = m[String(a.id)] || a));
  return m;
}

// Post katagi qaysi davrga yoziladi: plan davri, rejadan ortiq post
// "keyingi" deb belgilangan bo'lsa — keyingi davr (egasi, 2026-12-14).
async function kpKatakDavri(post) {
  const pl = (await db.query(`select * from kontent_plans where id = $1`, [post.plan_id])).rows[0];
  // «qarz» — o'tgan oy qarzini yopadi: loyihaning faol (qarzli) davriga.
  if (post.hisob === "qarz") {
    const a = (await db.query(`select * from project_cycles where project_id = $1 and status = 'active' limit 1`, [post.project_id])).rows[0];
    if (a) return { plan: pl, start: a.period_start, cycle: a };
  }
  const start = post.hisob === "keyingi" ? addDays(pl.period_end, 1) : pl.period_start;
  const c = (await db.query(`select * from project_cycles where project_id = $1 and period_start = $2`, [post.project_id, start])).rows[0];
  // O'tgan oy plani posti, o'sha oy davri esa allaqachon YOPILGAN —
  // post hozirgi (faol) davrga yoziladi, savol berilmaydi (egasi,
  // 2026-12-21). Avval yopiq noyabr 10/10 to'la bo'lgani uchun dekabrda
  // joylangan noyabr posti «reja to'lgan — qaysi oy hisobiga?» deb
  // so'ralar, «joriy» tanlansa yopiq noyabrga 11-katak (ortiqcha) bo'lib
  // yozilar, dekabr esa bo'sh qolardi. Yopiq davrga katak yozilmaydi.
  if (c && c.status === "closed" && post.hisob !== "keyingi") {
    const a = (await db.query(`select * from project_cycles where project_id = $1 and status = 'active' limit 1`, [post.project_id])).rows[0];
    if (a && a.period_start > c.period_start) return { plan: pl, start: a.period_start, cycle: a };
  }
  return { plan: pl, start, cycle: c || null };
}

// ── ALOHIDA BUYURTMALAR (egasi, 2026-12-17) ─────────────────────────
// Oylik rejadan tashqari, loyihalarimizda yo'q odamlarga olingan
// bir martalik videolar. Bitta tizim loyihasi («Alohida buyurtmalar»,
// 0048) ichida yuradi: bosqichlar, mas'ullar, izohlar oddiy post kabi,
// lekin katak (checks) yozilmaydi — loyiha foizi, treker, TV va botga
// ta'sir qilmaydi. Plan — kalendar oyi bo'yicha (davr ochilmaydi).
async function kpAlohidaLoyiha() {
  return (await db.query(`select * from projects where alohida limit 1`)).rows[0] || null;
}
// Kartada va xabarlarda loyiha nomi o'rniga — buyurtmachi.
function kpAlohidaNom(post) {
  return `Alohida · ${String(post.buyurtmachi || "").trim() || "buyurtma"}`;
}
// «Joylandi» (topshirildi) — Ncoin oddiy post kabi (postNcoinOluvchilari).
// SMM ulushi — postni topshirgan odamga (jamoa yo'q, «Joylandi»
// mas'uli, bo'lmasa bosgan odam). Ref — post id: «Joylanmagan»da
// reverseNcoin shu bo'yicha qaytaradi.
async function kpAlohidaNcoin(post, project, actorUser) {
  const video = post.format === "reels";
  const masul = (b) => (KP.yol(post.format).includes(b) ? KP.bosqichMasuli(post, b, {})?.userId || null : null);
  const topshirdi = masul("joylandi") || actorUser.id;
  const recipients = postNcoinOluvchilari({ label: kpAlohidaNom(post) }, {
    isDesignPost: !video,
    designerUserId: video ? null : masul("dizayn"),
    videographerUserId: video ? masul("syomka") : null,
    editorUserId: video ? masul("montaj") : null,
    smmRows: topshirdi ? [{ user_id: topshirdi }] : [],
  });
  try {
    await db.withTransaction(async (c) => {
      for (const rcp of recipients) {
        await awardNcoin(c, { userId: rcp.userId, amount: rcp.amount, reason: rcp.reason, referenceType: "kontent_alohida", referenceId: String(post.id) });
      }
    });
    await Promise.allSettled(recipients.map((rcp) => notifyNcoinChange(db, rcp.userId, rcp.amount, rcp.text)));
  } catch (e) {
    console.error("[Alohida: Ncoin berilmadi]", post.id, e.message);
  }
  return { alohida: true };
}

// "Joylandi" → loyihaning post katagini belgilaydi. Davr hali ochilmagan
// bo'lsa — post `katak_kutilmoqda`, davr ochilganda kpKutilganKataklar yozadi.
async function kpKatakYoz(post, project, actorUser) {
  if (project.alohida) return kpAlohidaNcoin(post, project, actorUser);
  const { cycle } = await kpKatakDavri(post);
  if (!cycle) {
    await db.query(`update kontent_posts set katak_kutilmoqda = true where id = $1`, [post.id]);
    return { kutilmoqda: true };
  }
  const jamoa = await kpJamoa(project.id);
  const R = jamoa.rollar;
  const video = post.format === "reels";
  const masulId = (b) => (KP.yol(post.format).includes(b) ? KP.bosqichMasuli(post, b, R)?.userId || null : null);
  const sababi = (b) => {
    const m = KP.yol(post.format).includes(b) ? KP.bosqichMasuli(post, b, R) : null;
    return m && m.zamena ? { reason: m.sabab || "other", note: m.sabab === "other" || !m.sabab ? m.izoh || "Kontent plan'da almashtirilgan" : null } : null;
  };
  const videographerUserId = video ? masulId("syomka") : null;
  const editorUserId = video ? masulId("montaj") : null;
  const designerUserId = video ? null : masulId("dizayn");
  const assigneeId = R.smm?.id || null;
  const performerId = masulId("joylandi") || actorUser.id;
  const smmSabab = assigneeId && String(performerId) !== String(assigneeId) ? sababi("joylandi") || { reason: "other", note: "Kontent plan'da almashtirilgan" } : null;
  const mobSabab = video ? sababi("syomka") : null;
  const monSabab = video ? sababi("montaj") : null;

  // Bo'sh katak: rejadagi birinchi bo'sh raqam, reja to'lgan bo'lsa —
  // qo'shimcha ish (ketma-ket). Bir vaqtda ikki post joylansa,
  // `on conflict do nothing` bo'sh qaytaradi va keyingi raqam olinadi.
  let seq = null;
  for (let urinish = 0; urinish < 5 && !seq; urinish++) {
    const band = (await db.query(`select seq_number from checks where cycle_id = $1 and type = 'k'`, [cycle.id])).rows.map((r) => r.seq_number);
    const bandSet = new Set(band);
    let s = 1;
    while (s <= cycle.posts_target && bandSet.has(s)) s++;
    if (s > cycle.posts_target) s = Math.max(cycle.posts_target, ...band, 0) + 1;
    const ins = await db.query(
      `insert into checks (cycle_id, type, seq_number, done_by, work_date, editor_user_id, videographer_user_id,
                           assignee_id, performer_id, substitution_reason, substitution_note, marked_by,
                           mobilograf_assigned_id, montajchi_assigned_id,
                           mobilograf_reason, mobilograf_reason_note, montajchi_reason, montajchi_reason_note,
                           post_kind, designer_user_id)
       values ($1,'k',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       on conflict (cycle_id, type, seq_number) do nothing
       returning seq_number`,
      [
        cycle.id, s, performerId, todayTashkent(), editorUserId, videographerUserId,
        assigneeId, performerId, smmSabab?.reason || null, smmSabab?.reason === "other" ? smmSabab.note : null, actorUser.id,
        R.mobilograf?.id || null, R.montajchi?.id || null,
        mobSabab?.reason || null, mobSabab?.reason === "other" ? mobSabab.note : null,
        monSabab?.reason || null, monSabab?.reason === "other" ? monSabab.note : null,
        video ? "video" : "design", designerUserId,
      ],
    );
    if (ins.rows[0]) seq = s;
  }
  if (!seq) throw new Error("Bo'sh post katagi topilmadi");
  await db.query(
    `update kontent_posts set katak_cycle_id = $2, katak_seq = $3, katak_kutilmoqda = false where id = $1`,
    [post.id, cycle.id, seq],
  );

  const smmRows = (await db.query(`select user_id from permissions where project_id = $1 and role = 'smm'`, [project.id])).rows;
  const recipients = postNcoinOluvchilari(project, { isDesignPost: !video, designerUserId, videographerUserId, editorUserId, smmRows });
  const ncoinRef = `${cycle.id}:k:${seq}`;
  try {
    await db.withTransaction(async (c) => {
      for (const rcp of recipients) {
        await awardNcoin(c, { userId: rcp.userId, amount: rcp.amount, reason: rcp.reason, referenceType: "check", referenceId: ncoinRef });
      }
    });
    await Promise.allSettled(recipients.map((rcp) => notifyNcoinChange(db, rcp.userId, rcp.amount, rcp.text)));
  } catch (e) {
    console.error("[Kontent: Ncoin berilmadi]", ncoinRef, e.message);
  }
  let cyc = cycle;
  if (cyc.status === "closed") cyc = await recomputeDebtIfClosed(db, cyc.id);
  const { doneK, doneS } = await countDoneChecks(db, cyc.id);
  await notifyCheckChange(db, {
    actorUserId: actorUser.id, actorUsername: actorUser.username, project, cycle: cyc,
    type: "k", seqNumber: seq, checked: true, doneK, doneS,
  }).catch((e) => console.error("Bildirishnoma xatosi:", e.message));
  return { seq, cycleId: cycle.id };
}

// "Joylanmagan" — katak va Ncoin qaytariladi.
async function kpKatakOchir(post, project, actorUser) {
  if (project.alohida) {
    await reverseNcoin(db, { referenceType: "kontent_alohida", referenceId: String(post.id), reason: "check_reversed" })
      .catch((e) => console.error("Ncoin qaytarish xatosi:", e.message));
    return;
  }
  if (post.katak_cycle_id && post.katak_seq) {
    const del = await db.query(
      `delete from checks where cycle_id = $1 and type = 'k' and seq_number = $2 returning cycle_id`,
      [post.katak_cycle_id, post.katak_seq],
    );
    if (del.rows[0]) {
      await reverseNcoin(db, { referenceType: "check", referenceId: `${post.katak_cycle_id}:k:${post.katak_seq}`, reason: "check_reversed" })
        .catch((e) => console.error("Ncoin qaytarish xatosi:", e.message));
      let cyc = await getCycleById(db, post.katak_cycle_id);
      if (cyc.status === "closed") cyc = await recomputeDebtIfClosed(db, cyc.id);
      const { doneK, doneS } = await countDoneChecks(db, cyc.id);
      await notifyCheckChange(db, {
        actorUserId: actorUser.id, actorUsername: actorUser.username, project, cycle: cyc,
        type: "k", seqNumber: post.katak_seq, checked: false, doneK, doneS,
      }).catch((e) => console.error("Bildirishnoma xatosi:", e.message));
    }
  }
  await db.query(`update kontent_posts set katak_cycle_id = null, katak_seq = null, katak_kutilmoqda = false where id = $1`, [post.id]);
}

// Davri hali ochilmagan paytda joylangan postlar — davr ochilgach yoziladi.
async function kpKutilganKataklar(project) {
  const r = await db.query(`select * from kontent_posts where project_id = $1 and katak_kutilmoqda and bosqich = 'joylandi' and not bekor`, [project.id]);
  for (const p of r.rows) {
    try {
      const { cycle } = await kpKatakDavri(p);
      if (!cycle) continue;
      const actor = (await db.query(`select id, username from users where id = $1`, [p.created_by])).rows[0] || { id: null, username: null };
      await kpKatakYoz(p, project, actor);
    } catch (e) {
      console.error("[Kontent: kutilgan katak]", p.id, e.message);
    }
  }
}

// Keyingi oy hisobiga kutayotgan post/stories'ni yangi davrga joylaydi.
// Shart: loyihaning faol davri ular belgilangan davrdan keyingisi bo'lsin
// (qarz yopilib, yangi oy ochilgan). Har biri bo'sh birinchi katakka,
// reja to'lsa — qo'shimcha sifatida tushadi; Ncoin/tabel oddiy belgilash
// yo'li (checksPatch) orqali.
async function kutilganKataklarniJoyla(project) {
  const r = await db.query(
    `select * from kutilgan_kataklar where project_id = $1 and joylandi_at is null order by created_at`,
    [project.id],
  );
  if (!r.rows.length) return 0;
  const { cycle } = await ensureCurrentCycle(db, project);
  if (!cycle) return 0;
  let n = 0;
  for (const k of r.rows) {
    if (cycle.cycle_index <= k.dan_cycle_index) continue;
    try {
      const target = k.type === "k" ? cycle.posts_target : cycle.stories_target;
      const band = new Set((await db.query(`select seq_number from checks where cycle_id = $1 and type = $2`, [cycle.id, k.type])).rows.map((x) => x.seq_number));
      let seq = 1;
      while (seq <= target && band.has(seq)) seq++;
      if (seq > target) seq = Math.max(target, ...band, 0) + 1;
      const user = (await db.query(`select * from users where id = $1`, [k.marked_by])).rows[0];
      if (!user) throw new Error("Belgilagan xodim topilmadi");
      const javob = { kod: 200, body: null };
      const res = { status(c) { javob.kod = c; return this; }, json(b) { javob.body = b; return this; } };
      await checksPatch(
        {
          user,
          ichkiJoylash: true,
          body: { ...k.sorov, projectSlug: project.slug, type: k.type, seqNumber: seq, checked: true, cycleId: cycle.id, workDate: k.work_date },
        },
        res,
      );
      if (javob.kod !== 200) throw new Error(javob.body?.error || `kod ${javob.kod}`);
      await db.query(
        `update kutilgan_kataklar set joylandi_at = now(), joylandi_cycle_id = $2, joylandi_seq = $3, xato = null where id = $1`,
        [k.id, cycle.id, seq],
      );
      n++;
    } catch (e) {
      console.error("[kutilgan katak]", k.id, e.message);
      await db.query(`update kutilgan_kataklar set xato = $2 where id = $1`, [k.id, String(e.message).slice(0, 300)]).catch(() => {});
    }
  }
  return n;
}

// Kutayotganni bekor qilish (adashib «keyingi oy» bosilgan bo'lsa).
app.delete("/api/kutilgan-kataklar/:id", auth, async (req, res) => {
  try {
    const k = (await db.query(`select * from kutilgan_kataklar where id = $1 and joylandi_at is null`, [req.params.id])).rows[0];
    if (!k) return res.status(404).json({ error: "Topilmadi yoki allaqachon joylangan" });
    if (!isAdminRole(req.user.role)) {
      const smm = (await db.query(`select 1 from permissions where project_id = $1 and user_id = $2 and role = 'smm'`, [k.project_id, req.user.id])).rows[0];
      if (!smm && String(k.marked_by) !== String(req.user.id)) return res.status(403).json({ error: "Faqat belgilagan odam, loyiha SMM'i yoki admin bekor qiladi" });
    }
    await db.query(`delete from kutilgan_kataklar where id = $1`, [k.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/kutilgan-kataklar/:id");
  }
});

async function kpTarix(postId, userId, tur, { bosqichdan = null, bosqichga = null, matn = null } = {}) {
  await db.query(
    `insert into kontent_tarix (post_id, user_id, tur, bosqichdan, bosqichga, matn) values ($1,$2,$3,$4,$5,$6)`,
    [postId, userId || null, tur, bosqichdan, bosqichga, matn],
  );
}

// Yangi mas'ulga xabar: Telegram (ikki tugma: "Ochish" va keyingi
// bosqich tugmasi — ishni botdan chiqmay topshirsa bo'ladi) + ilova ichida.
async function kpXabar(post, project, userId, sarlavha, qatorlar = []) {
  if (!userId) return;
  const html = `<b>${escHtmlTg(project.alohida ? kpAlohidaNom(post) : project.label)} · Post ${post.nomer}${sarlavha ? " · " + escHtmlTg(sarlavha) : ""}</b>\n` +
    [escHtmlTg(post.mavzu || ""), ...qatorlar.map((q) => escHtmlTg(q))].filter(Boolean).join("\n");
  await yozBildirishnoma(db, userId, { type: "kontent", html, entityType: "kontent_post", entityId: post.id });
  const u = (await db.query(`select telegram_chat_id from users where id = $1`, [userId])).rows[0];
  if (!u?.telegram_chat_id || !process.env.BOT_TOKEN) return;
  const tugmalar = [{ text: "Ochish", web_app: { url: `${APP_URL}/?kontent=${post.id}` } }];
  const keyingi = KP.keyingiBosqich(post.format, post.bosqich);
  if (keyingi && post.bosqich !== "mijozda") {
    // callback_data ≤ 64 bayt: "kp:" + uuid(36) + ":" + bosqich.
    tugmalar.push({ text: KP.OTKAZISH[keyingi], callback_data: `kp:${post.id}:${post.bosqich}` });
  }
  await sendMsg(db, u.telegram_chat_id, html, { replyMarkup: { inline_keyboard: [tugmalar] } })
    .catch((e) => console.error("Kontent xabari:", e.message));
}

function kpUzunMuddat(iso) {
  if (!iso) return "";
  const [, m, d] = iso.split("-").map(Number);
  const oy = ["yanvar", "fevral", "mart", "aprel", "may", "iyun", "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr"][m - 1];
  return `${d}-${oy}`;
}

// Postni keyingi bosqichga o'tkazish — ilova ham, bot tugmasi ham shuni
// chaqiradi. `kutilganBosqich` — eski tugma ikki marta bosilsa post
// ikki qadam sakrab ketmasligi uchun.
async function kpOtkaz(postId, user, { kutilganBosqich = null, hisob = null } = {}) {
  const post = (await db.query(`select * from kontent_posts where id = $1`, [postId])).rows[0];
  if (!post) return { status: 404, error: "Post topilmadi" };
  const project = (await db.query(`select * from projects where id = $1`, [post.project_id])).rows[0];
  const jamoa = await kpJamoa(project.id);
  const huquq = await kpHuquq({ user }, project, jamoa);
  if (post.bekor) return { status: 409, error: "Post bekor qilingan" };
  if (kutilganBosqich && post.bosqich !== kutilganBosqich) {
    return { status: 409, error: `Post allaqachon «${KP.BOSQICH_NOMI[post.bosqich]}» bosqichida`, code: "KP_ESKI" };
  }
  const keyingi = KP.keyingiBosqich(post.format, post.bosqich);
  if (!keyingi) return { status: 409, error: "Post allaqachon joylangan" };
  const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
  const ozi = hozirgi && String(hozirgi.userId) === String(user.id);
  if (!ozi && !huquq.tahrir) return { status: 403, error: "Bu bosqichni faqat uning mas'uli yoki loyiha SMM'i topshira oladi" };
  if (keyingi !== "joylandi" && !KP.bosqichMasuli(post, keyingi, jamoa.rollar)) {
    return { status: 422, error: `Keyingi bosqichga mas'ul yo'q — avval ${KP.ROL_NOMI[KP.BOSQICH_ROLI[keyingi]].toLowerCase()}ni tanlang`, code: "KP_MASULSIZ", bosqich: keyingi };
  }
  if (keyingi === "joylandi" && !project.alohida) {
    // Rejadan ortiq post — qaysi davr hisobiga (egasi, 2026-12-14).
    if (hisob && ["joriy", "keyingi", "qarz"].includes(hisob)) {
      await db.query(`update kontent_posts set hisob = $2 where id = $1`, [post.id, hisob]);
      post.hisob = hisob;
    }
    if (!post.hisob) {
      const { cycle, start } = await kpKatakDavri(post);
      // Qarzli oy turibdi, post esa keyingi oy rejasidan — o'tgan oy
      // qarzini yopadimi yoki o'z oyi hisobiga kutadimi (egasi, 2026-12-16).
      const faol = (await db.query(`select * from project_cycles where project_id = $1 and status = 'active' limit 1`, [post.project_id])).rows[0];
      if (faol && faol.period_end < todayTashkent() && faol.period_start < start) {
        return { status: 422, error: "O'tgan oy qarzi hali yopilmagan. Bu post qaysi oy hisobiga yozilsin?", code: "KP_HISOB", holat: "qarz", qarzDavr: { start: faol.period_start, end: faol.period_end } };
      }
      if (cycle) {
        const band = (await db.query(`select count(*)::int as n from checks where cycle_id = $1 and type = 'k' and seq_number <= $2`, [cycle.id, cycle.posts_target])).rows[0].n;
        if (band >= cycle.posts_target) {
          return { status: 422, error: "Bu davr rejasi to'lgan. Post qaysi oy hisobiga yozilsin?", code: "KP_HISOB", holat: "ortiqcha" };
        }
      }
    }
  }
  const upd = await db.query(
    `update kontent_posts set bosqich = $2, bosqich_vaqti = now(), qaytarilgan = false, qaytarish_sababi = null,
            joylandi_at = case when $2 = 'joylandi' then now() else joylandi_at end, updated_at = now()
      where id = $1 and bosqich = $3 returning *`,
    [post.id, keyingi, post.bosqich],
  );
  if (!upd.rows[0]) return { status: 409, error: "Post boshqa joyda o'zgartirildi — yangilang", code: "KP_ESKI" };
  let yangi = upd.rows[0];
  await kpTarix(post.id, user.id, "otdi", { bosqichdan: post.bosqich, bosqichga: keyingi });
  let katak = null;
  if (keyingi === "joylandi") {
    katak = await kpKatakYoz(yangi, project, user);
    // Katak yozilgach post qatori o'zgaradi (katak_seq / kutilmoqda) —
    // kartada "Trekerda N-katak" darhol ko'rinsin.
    yangi = (await db.query(`select * from kontent_posts where id = $1`, [post.id])).rows[0];
  } else {
    const m = KP.bosqichMasuli(yangi, keyingi, jamoa.rollar);
    if (m && String(m.userId) !== String(user.id)) {
      const muddat = KP.bosqichMuddati(yangi, keyingi);
      await kpXabar(yangi, project, m.userId, `${KP.BOSQICH_NOMI[keyingi]} sizda`, [muddat ? `Muddat: ${kpUzunMuddat(muddat)}` : ""]);
    }
  }
  return { status: 200, post: yangi, katak };
}

// Ruxsat tekshiruvi bilan postni olish (routelar uchun).
async function kpPostVaHuquq(req, res) {
  const post = (await db.query(`select * from kontent_posts where id = $1`, [req.params.id])).rows[0];
  if (!post) {
    res.status(404).json({ error: "Post topilmadi" });
    return null;
  }
  const project = (await db.query(`select * from projects where id = $1`, [post.project_id])).rows[0];
  const jamoa = await kpJamoa(project.id);
  const huquq = await kpHuquq(req, project, jamoa);
  // Loyiha jamoasida bo'lmasa ham, shu postning biror bosqichiga
  // biriktirilgan xodim (mas'ul yoki qo'shimcha) postni ko'radi.
  if (!huquq.korish) {
    const men = String(req.user.id);
    huquq.korish = KP.yol(post.format).some((b) => KP.bosqichOdamlari(post, b, jamoa.rollar).includes(men));
  }
  if (!huquq.korish) {
    res.status(403).json({ error: `"${project.label}" uchun ruxsat yo'q` });
    return null;
  }
  return { post, project, jamoa, huquq };
}

async function kpPostJavob(post, jamoa) {
  const odamlar = await kpOdamlar([post], jamoa);
  return kpPostShakl(post, jamoa, odamlar, todayTashkent(), true);
}

// ── GET /api/kontent/umumiy — E1: barcha loyihalar bitta ekranda ──────
app.get("/api/kontent/umumiy", auth, async (req, res) => {
  try {
    const admin = isAdminRole(req.user.role);
    const pr = await db.query(
      `select p.* from projects p
        where p.is_active and p.archived_at is null and p.has_plan and not coalesce(p.task_only, false)
          and ($1 or exists (select 1 from permissions x where x.project_id = p.id and x.user_id = $2))
        order by p.label`,
      [admin, req.user.id],
    );
    const bugun = todayTashkent();
    const loyihalar = [];
    let menga = 0;
    for (const project of pr.rows) {
      await kpKutilganKataklar(project).catch(() => {});
      const { cycle } = await ensureCurrentCycle(db, project);
      const jamoa = await kpJamoa(project.id);
      const plan = await kpPlanOl(project.id, cycle.period_start);
      const postlar = plan
        ? (await db.query(`select * from kontent_posts where plan_id = $1 order by nomer`, [plan.id])).rows
        : [];
      const faol = postlar.filter((p) => !p.bekor);
      const sanoq = { goya: 0, ssenariy: 0, ishda: 0, mijozda: 0, joylandi: 0, tekshiruv: 0 };
      faol.forEach((p) => {
        if (p.bosqich === "goya") sanoq.goya++;
        else if (p.bosqich === "ssenariy") sanoq.ssenariy++;
        else if (p.bosqich === "mijozda") sanoq.mijozda++;
        else if (p.bosqich === "joylandi") sanoq.joylandi++;
        else sanoq.ishda++;
        const m = KP.bosqichMasuli(p, p.bosqich, jamoa.rollar);
        if (p.bosqich !== "joylandi" && m && String(m.userId) === String(req.user.id)) menga++;
      });
      const muammo = { kechikkan: 0, mijozKun: 0, masulsiz: 0, qaytarilgan: 0 };
      faol.forEach((p) => {
        KP.postMuammolari(p, jamoa.rollar, bugun).forEach((m) => {
          if (m.tur === "kechikdi") muammo.kechikkan++;
          if (m.tur === "mijoz") muammo.mijozKun = Math.max(muammo.mijozKun, m.kun);
          if (m.tur === "masulsiz") muammo.masulsiz++;
          if (m.tur === "qaytarildi") muammo.qaytarilgan++;
        });
      });
      // Montajchi/dizayner umuman yo'q — post yo'li to'xtab qoladi.
      const yoqRollar = [];
      if (faol.some((p) => p.format === "reels") && !jamoa.rollar.montajchi) yoqRollar.push("Montajchi");
      if (faol.some((p) => p.format === "reels") && !jamoa.rollar.mobilograf) yoqRollar.push("Mobilograf");
      if (faol.some((p) => p.format !== "reels") && !jamoa.rollar.dizayner) yoqRollar.push("Dizayner");
      const oddiyOy = cycle.period_start.slice(8) === "01" && addDays(cycle.period_end, 1).slice(8) === "01";
      loyihalar.push({
        slug: project.slug,
        label: project.label,
        color: project.color,
        logo: project.logo_url || null,
        smm: jamoa.rollar.smm ? kpOdam(jamoa.rollar.smm) : null,
        davr: { start: cycle.period_start, end: cycle.period_end, oddiyOy },
        qarz: cycle.period_end < bugun,
        reja: cycle.posts_target,
        plan: plan ? faol.length : null,
        sanoq,
        muammo,
        yoqRollar,
        yozilmagan: plan ? Math.max(0, cycle.posts_target - faol.length) : 0,
      });
    }
    res.json({ loyihalar, menga });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/umumiy");
  }
});

// ── GET /api/kontent/doska — hamma loyihalar bitta doskada ───────────
// Egasi (2026-12-14): Vazifalar bo'limidagidek, barcha loyihalarning
// kontent jarayonini bir joyda ko'rish va kerak bo'lsa bitta loyihaga
// filtrlash kerak. Har loyihaning joriy davr plani olinadi; bekor
// qilingan postlar doskaga chiqmaydi.
app.get("/api/kontent/doska", auth, async (req, res) => {
  try {
    const admin = isAdminRole(req.user.role);
    const pr = await db.query(
      `select p.* from projects p
        where p.is_active and p.archived_at is null and p.has_plan and not coalesce(p.task_only, false)
          and ($1 or exists (select 1 from permissions x where x.project_id = p.id and x.user_id = $2))
        order by p.label`,
      [admin, req.user.id],
    );
    const bugun = todayTashkent();
    const loyihalar = [];
    const postlar = [];
    for (const project of pr.rows) {
      const { cycle } = await ensureCurrentCycle(db, project);
      const plan = await kpPlanOl(project.id, cycle.period_start);
      // Avval faqat joriy davr plani olinardi. Xato (2026-12-17, Anhor):
      // loyiha noyabr qarzida edi, postlar noyabr planida. Post «Joylandi»
      // ga o'tib noyabrning oxirgi katagini to'ldirdi — davr yopildi,
      // dekabr ochildi, dekabr plani esa yo'q. Natijada joylangan post
      // ham, hali «G'oya»dagi post ham doskadan o'zidan o'zi yo'qoldi.
      // Endi oldingi planlardan ham olinadi: tugallanmagan postlar va
      // shu davr ichida joylanganlari (ular «Joylandi» ustunida qoladi).
      const r = await db.query(
        `select p.* from kontent_posts p join kontent_plans k on k.id = p.plan_id
          where k.project_id = $1 and not p.bekor
            and (k.period_start = $2
                 or (k.period_start < $2 and (p.bosqich <> 'joylandi' or p.joylandi_at >= $2::date)))
          order by p.sana nulls last, p.nomer`,
        [project.id, cycle.period_start],
      );
      loyihalar.push({ slug: project.slug, label: project.label, color: project.color, logo: project.logo_url || null, plan: !!plan || r.rows.length > 0 });
      if (!r.rows.length) continue;
      const jamoa = await kpJamoa(project.id);
      const huquq = await kpHuquq(req, project, jamoa);
      const odamlar = await kpOdamlar(r.rows, jamoa);
      r.rows.forEach((p) => {
        const sh = kpPostShakl(p, jamoa, odamlar, bugun, false);
        const m = KP.bosqichMasuli(p, p.bosqich, jamoa.rollar);
        postlar.push({
          ...sh,
          loyiha: { slug: project.slug, label: project.label, color: project.color, logo: project.logo_url || null },
          tahrir: huquq.tahrir,
          mengami: KP.bosqichOdamlari(p, p.bosqich, jamoa.rollar).includes(String(req.user.id)),
        });
      });
    }
    // Alohida buyurtmalar: tugallanmaganlari (qaysi oyda ochilgan
    // bo'lsa ham) va shu oyda topshirilganlari. Ko'radi — admin yoki
    // postning biror bosqichiga biriktirilgan xodim.
    const al = await kpAlohidaLoyiha();
    if (al) {
      const oyBoshi = `${bugun.slice(0, 7)}-01`;
      const r = await db.query(
        `select * from kontent_posts where project_id = $1 and not bekor
            and (bosqich <> 'joylandi' or joylandi_at >= $2::date)
          order by sana nulls last, created_at`,
        [al.id, oyBoshi],
      );
      const men = String(req.user.id);
      const korinadi = r.rows.filter((p) => admin || KP.yol(p.format).some((b) => KP.bosqichOdamlari(p, b, {}).includes(men)));
      loyihalar.push({ slug: al.slug, label: al.label, color: al.color, logo: null, plan: true, alohida: true });
      const jamoa = { rollar: {}, azolar: [] };
      const odamlar = await kpOdamlar(korinadi, jamoa);
      korinadi.forEach((p) => {
        postlar.push({
          ...kpPostShakl(p, jamoa, odamlar, bugun, false),
          loyiha: { slug: al.slug, label: kpAlohidaNom(p), color: al.color, logo: null, alohida: true },
          tahrir: admin,
          mengami: KP.bosqichOdamlari(p, p.bosqich, {}).includes(men),
        });
      });
    }
    res.json({ loyihalar, postlar, men: req.user.username, alohidaYarata: admin });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/doska");
  }
});

// ── POST /api/kontent/alohida — alohida buyurtma ochish ─────────────
// body: { buyurtmachi, mavzu, format, sana, masullar: { smm, mobilograf,
// montajchi, dizayner } (username) }. Tizim loyihasida jamoa yo'q,
// shuning uchun har bosqichning mas'uli shu yerda postga yoziladi
// (bosqich → rol, lib/kontent BOSQICH_ROLI). Faqat admin ochadi.
app.post("/api/kontent/alohida", auth, async (req, res) => {
  try {
    if (!isAdminRole(req.user.role)) return res.status(403).json({ error: "Alohida buyurtmani admin ochadi" });
    const al = await kpAlohidaLoyiha();
    if (!al) return res.status(503).json({ error: "Alohida buyurtmalar hali sozlanmagan (0048 migratsiyasi)" });
    const b = req.body || {};
    const buyurtmachi = String(b.buyurtmachi || "").trim().slice(0, 120);
    if (!buyurtmachi) return res.status(422).json({ error: "Buyurtmachi nomini yozing" });
    const format = KP.YOL[b.format] ? b.format : "reels";
    const sana = b.sana && /^\d{4}-\d{2}-\d{2}$/.test(b.sana) ? b.sana : null;
    const rollar = b.masullar || {};
    const ids = {};
    for (const rol of ["smm", "mobilograf", "montajchi", "dizayner"]) {
      if (!rollar[rol]) continue;
      const u = (await db.query(`select id from users where username = $1 and is_active and access_status = 'active'`, [String(rollar[rol]).toLowerCase()])).rows[0];
      if (!u) return res.status(404).json({ error: `Xodim topilmadi: @${rollar[rol]}` });
      ids[rol] = u.id;
    }
    const masullar = {};
    KP.yol(format).forEach((bq) => {
      const id = ids[KP.BOSQICH_ROLI[bq]];
      if (id) masullar[bq] = { userId: id, sabab: null, izoh: null };
    });
    const bugun = todayTashkent();
    // Muddatlar joylash sanasidan orqaga hisoblanadi (g'oya — 10 kun
    // oldin). Rejadagi post oy boshida yoziladi, alohida buyurtma esa
    // ko'pincha bir necha kun oldin keladi — bugun ochilgan buyurtma
    // darrov «10 kun kechikdi» bo'lib chiqardi. Bugundan oldinga
    // tushgan bosqich muddati bugunga suriladi (qolganlari sanaga qarab).
    const muddatlar = {};
    if (sana) KP.yol(format).forEach((bq) => {
      if (addDays(sana, -(KP.KUN_OLDIN[bq] || 0)) < bugun) muddatlar[bq] = sana < bugun ? sana : bugun;
    });
    // Plan — buyurtma ochilgan kalendar oyi.
    const boshi = `${bugun.slice(0, 7)}-01`;
    const oxiri = addDays(addMonthsClamped(boshi, 1), -1);
    const post = await db.withTransaction(async (c) => {
      const pl = (await c.query(
        `insert into kontent_plans (project_id, period_start, period_end, created_by) values ($1,$2,$3,$4)
         on conflict (project_id, period_start) do update set updated_at = kontent_plans.updated_at returning *`,
        [al.id, boshi, oxiri, req.user.id],
      )).rows[0];
      const nomer = (await c.query(`select coalesce(max(nomer), 0)::int + 1 as n from kontent_posts where plan_id = $1`, [pl.id])).rows[0].n;
      const r = await c.query(
        `insert into kontent_posts (plan_id, project_id, nomer, sana, mavzu, format, buyurtmachi, masullar, muddatlar, tavsif, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11) returning *`,
        [pl.id, al.id, nomer, sana, String(b.mavzu || "").slice(0, 300), format, buyurtmachi, JSON.stringify(masullar),
         JSON.stringify(muddatlar), String(b.tavsif || "").slice(0, 5000) || null, req.user.id],
      );
      await c.query(`insert into kontent_tarix (post_id, user_id, tur) values ($1,$2,'yaratildi')`, [r.rows[0].id, req.user.id]);
      return r.rows[0];
    });
    const m = KP.bosqichMasuli(post, post.bosqich, {});
    if (m && String(m.userId) !== String(req.user.id)) {
      await kpXabar(post, al, m.userId, "Yangi alohida buyurtma", [sana ? `Topshirish: ${kpUzunMuddat(sana)}` : ""]);
    }
    res.json({ ok: true, id: post.id });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/alohida");
  }
});

// ── GET /api/kontent/rubrikalar — hamma loyihalar uchun umumiy ro'yxat ──
// Egasi (2026-12-14): rubrika vazifadagi teg kabi — tanlanadi yoki shu
// yerning o'zida yangisi yoziladi, va bir loyihada qo'shilgan rubrika
// boshqa loyihalarda ham tanlovda chiqadi. Alohida jadval o'rniga
// hamma planlar ro'yxati va postlardagi qiymatlardan yig'iladi (katta-
// kichik harf farqi bitta deb olinadi); ko'p ishlatilgani tepada.
app.get("/api/kontent/rubrikalar", auth, async (req, res) => {
  try {
    const r = await db.query(
      `select nom, sum(n)::int as n from (
         select trim(rubrika) as nom, 1 as n from kontent_posts
          where not bekor and coalesce(trim(rubrika), '') <> ''
         union all
         select trim(x->>'nom'), 0 from kontent_plans, jsonb_array_elements(coalesce(rubrikalar, '[]'::jsonb)) x
          where coalesce(trim(x->>'nom'), '') <> ''
       ) t group by nom`,
    );
    const by = new Map();
    for (const row of r.rows) {
      const k = row.nom.toLowerCase();
      const b = by.get(k);
      if (!b) by.set(k, { nom: row.nom, n: row.n, eng: row.n });
      else {
        b.n += row.n;
        // Bir xil rubrikaning yozilishi har xil bo'lsa — ko'p ishlatilgani.
        if (row.n > b.eng) { b.nom = row.nom; b.eng = row.n; }
      }
    }
    const rubrikalar = [...by.values()]
      .sort((a, b) => b.n - a.n || a.nom.localeCompare(b.nom))
      .map((x) => ({ nom: x.nom, soni: x.n }));
    res.json({ rubrikalar });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/rubrikalar");
  }
});

// ── GET /api/kontent/plan/:slug — E2: loyiha plani ────────────────────
app.get("/api/kontent/plan/:slug", auth, async (req, res) => {
  try {
    const project = await kpLoyiha(req.params.slug);
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    const jamoa = await kpJamoa(project.id);
    const huquq = await kpHuquq(req, project, jamoa);
    if (!huquq.korish) return res.status(403).json({ error: `"${project.label}" uchun ruxsat yo'q` });
    await kpKutilganKataklar(project).catch(() => {});
    const davr = await kpDavr(project, req.query.davr || null);
    if (!davr) return res.status(400).json({ error: "Bunday davr yo'q" });
    const qoshni = await kpQoshniDavrlar(project, davr);
    const plan = await kpPlanOl(project.id, davr.start);
    const postlar = plan ? (await db.query(`select * from kontent_posts where plan_id = $1 order by nomer`, [plan.id])).rows : [];
    const odamlar = await kpOdamlar(postlar, jamoa);
    const bugun = todayTashkent();
    const reja = davr.cycle ? { post: davr.cycle.posts_target, stories: davr.cycle.stories_target } : { post: project.posts_target, stories: project.stories_target };
    res.json({
      loyiha: { slug: project.slug, label: project.label, color: project.color, logo: project.logo_url || null },
      davr: { start: davr.start, end: davr.end, joriy: davr.joriy, ochilgan: !!davr.cycleId, ...qoshni },
      reja,
      plan: plan ? { oyRejasi: plan.oy_rejasi || {}, rubrikalar: plan.rubrikalar || [], nimalar: plan.nimalar || [] } : null,
      postlar: postlar.map((p) => kpPostShakl(p, jamoa, odamlar, bugun, false)),
      jamoa: jamoa.azolar.map((a) => ({ ...kpOdam(a), rol: a.role })),
      huquq: { tahrir: huquq.tahrir, admin: huquq.admin },
      men: req.user.username,
    });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/plan/:slug");
  }
});

// ── PUT /api/kontent/plan/:slug — oy rejasi, rubrikalar, "nimalar" ──
app.put("/api/kontent/plan/:slug", auth, async (req, res) => {
  try {
    const project = await kpLoyiha(req.params.slug);
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    const jamoa = await kpJamoa(project.id);
    const huquq = await kpHuquq(req, project, jamoa);
    if (!huquq.tahrir) return res.status(403).json({ error: "Planni loyiha SMM'i yoki admin yozadi" });
    const davr = await kpDavr(project, req.body.davr || null);
    if (!davr) return res.status(400).json({ error: "Bunday davr yo'q" });
    const plan = await kpPlanYarat(project, davr, req.user.id);
    const { oyRejasi, rubrikalar, nimalar } = req.body;
    const toza = (v, n) => String(v == null ? "" : v).slice(0, n);
    const sets = [];
    const vals = [plan.id];
    if (oyRejasi && typeof oyRejasi === "object") {
      const o = {};
      ["vazifa", "aksiya", "hajm", "ritm", "mijozdan"].forEach((k) => (o[k] = toza(oyRejasi[k], 2000)));
      vals.push(JSON.stringify(o));
      sets.push(`oy_rejasi = $${vals.length}::jsonb`);
    }
    if (Array.isArray(rubrikalar)) {
      const r = rubrikalar.slice(0, 30).map((x) => ({ nom: toza(x.nom, 60).trim(), tavsif: toza(x.tavsif, 300) })).filter((x) => x.nom);
      vals.push(JSON.stringify(r));
      sets.push(`rubrikalar = $${vals.length}::jsonb`);
    }
    if (Array.isArray(nimalar)) {
      const r = nimalar.slice(0, 30).map((x) => ({ sarlavha: toza(x.sarlavha, 120), matn: toza(x.matn, 1000) })).filter((x) => x.sarlavha || x.matn);
      vals.push(JSON.stringify(r));
      sets.push(`nimalar = $${vals.length}::jsonb`);
    }
    if (sets.length) await db.query(`update kontent_plans set ${sets.join(", ")}, updated_at = now() where id = $1`, vals);
    const yangi = await kpPlanOl(project.id, davr.start);
    res.json({ ok: true, plan: { oyRejasi: yangi.oy_rejasi, rubrikalar: yangi.rubrikalar, nimalar: yangi.nimalar } });
  } catch (e) {
    serverError(res, e, "PUT /api/kontent/plan/:slug");
  }
});

// Notion "December 2, 2026", "2/12/2026", "2.12.2026", "2026-12-02",
// "2-dekabr" — hammasi YYYY-MM-DD ga.
function kpSanaTushun(v, davr) {
  const s = String(v || "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?$/);
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? "20" + m[3] : m[3]) : davr.start.slice(0, 4);
    return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  const OY = { jan: 1, yan: 1, feb: 2, fev: 2, mar: 3, apr: 4, may: 5, jun: 6, iyn: 6, iyun: 6, jul: 7, iyl: 7, iyul: 7, aug: 8, avg: 8, sep: 9, sen: 9, oct: 10, okt: 10, nov: 11, noy: 11, dec: 12, dek: 12 };
  m = s.toLowerCase().match(/^([a-z']+)\.?\s+(\d{1,2}),?\s*(\d{4})?/);
  if (m && OY[m[1].slice(0, 3)] ) {
    const y = m[3] || davr.start.slice(0, 4);
    return `${y}-${String(OY[m[1].slice(0, 3)]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  m = s.toLowerCase().match(/^(\d{1,2})[-\s]*([a-z']+)\.?(?:\s+(\d{4}))?/);
  if (m && OY[m[2].slice(0, 3)]) {
    const y = m[3] || davr.start.slice(0, 4);
    return `${y}-${String(OY[m[2].slice(0, 3)]).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  return "xato";
}
function kpFormatTushun(v) {
  const s = String(v || "").toLowerCase().trim();
  if (!s) return "reels";
  if (/karus|carous/.test(s)) return "karusel";
  if (/dizayn|design|banner|post|rasm|foto|photo/.test(s) && !/reel|video/.test(s)) return "dizayn";
  if (/reel|video|rils|ролик|видео/.test(s)) return "reels";
  return null;
}

// ── POST /api/kontent/plan/:slug/postlar — qator(lar) qo'shish ────────
// Bitta "+ Yangi" qatori ham, Ctrl+V bilan qo'yilgan qatorlar ham,
// Notion importi ham shu yerga keladi. rejim: "qoshish" | "almashtirish".
app.post("/api/kontent/plan/:slug/postlar", auth, async (req, res) => {
  try {
    const project = await kpLoyiha(req.params.slug);
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    const jamoa = await kpJamoa(project.id);
    const huquq = await kpHuquq(req, project, jamoa);
    if (!huquq.tahrir) return res.status(403).json({ error: "Planni loyiha SMM'i yoki admin yozadi" });
    const davr = await kpDavr(project, req.body.davr || null);
    if (!davr) return res.status(400).json({ error: "Bunday davr yo'q" });
    const kirish = Array.isArray(req.body.postlar) ? req.body.postlar.slice(0, 200) : [];
    if (!kirish.length) return res.status(400).json({ error: "Qator yo'q" });
    const plan = await kpPlanYarat(project, davr, req.user.id);
    const xatolar = [];
    const tayyor = kirish.map((x, i) => {
      const sana = x.sana ? kpSanaTushun(x.sana, davr) : null;
      const format = x.format ? kpFormatTushun(x.format) : "reels";
      if (sana === "xato") xatolar.push({ qator: i, maydon: "sana", matn: "Sana tushunilmadi" });
      if (!format) xatolar.push({ qator: i, maydon: "format", matn: "Noma'lum format" });
      return {
        sana: sana === "xato" ? null : sana,
        mavzu: String(x.mavzu || "").slice(0, 300),
        format: format || "reels",
        rubrika: String(x.rubrika || "").trim().slice(0, 60) || null,
        goyaHavola: String(x.goyaHavola || "").trim().slice(0, 1000) || null,
        tavsif: String(x.tavsif || "").slice(0, 5000) || null,
      };
    });
    // E5 "Tekshirish" qadami: hech narsa yozilmaydi, faqat xatolar
    // qaytadi — odam yuklashdan oldin qaysi qator tushunilmaganini ko'radi.
    if (req.body.sinov) return res.json({ ok: true, sinov: true, soni: tayyor.length, xatolar, tayyor });
    if (xatolar.length && !req.body.xatoBilan) return res.status(422).json({ error: "Qatorlarda xato bor", xatolar });
    const yangiIdlar = [];
    await db.withTransaction(async (c) => {
      if (req.body.rejim === "almashtirish") {
        // Faqat hali yo'lga chiqmagan (G'oya) postlar almashtiriladi —
        // ishdagi va joylangan postlar yo'qolmaydi.
        await c.query(`delete from kontent_posts where plan_id = $1 and bosqich = 'goya' and katak_seq is null`, [plan.id]);
      }
      let nomer = (await c.query(`select coalesce(max(nomer), 0)::int as n from kontent_posts where plan_id = $1`, [plan.id])).rows[0].n;
      for (const t of tayyor) {
        nomer++;
        const r = await c.query(
          `insert into kontent_posts (plan_id, project_id, nomer, sana, mavzu, format, rubrika, goya_havola, tavsif, created_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [plan.id, project.id, nomer, t.sana, t.mavzu, t.format, t.rubrika, t.goyaHavola, t.tavsif, req.user.id],
        );
        yangiIdlar.push(r.rows[0].id);
        await c.query(`insert into kontent_tarix (post_id, user_id, tur) values ($1,$2,'yaratildi')`, [r.rows[0].id, req.user.id]);
      }
      // Yangi rubrikalar planning ro'yxatiga qo'shiladi.
      const bor = new Set((plan.rubrikalar || []).map((r) => r.nom.toLowerCase()));
      const qosh = [...new Set(tayyor.map((t) => t.rubrika).filter((r) => r && !bor.has(r.toLowerCase())))];
      if (qosh.length) {
        await c.query(`update kontent_plans set rubrikalar = rubrikalar || $2::jsonb where id = $1`, [plan.id, JSON.stringify(qosh.map((nom) => ({ nom, tavsif: "" })))]);
      }
    });
    const postlar = (await db.query(`select * from kontent_posts where id = any($1::uuid[]) order by nomer`, [yangiIdlar])).rows;
    const odamlar = await kpOdamlar(postlar, jamoa);
    res.json({ ok: true, postlar: postlar.map((p) => kpPostShakl(p, jamoa, odamlar, todayTashkent(), false)), xatolar });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/plan/:slug/postlar");
  }
});

// ── GET /api/kontent/postlar/:id — E3: post kartasi ───────────────────
app.get("/api/kontent/postlar/:id", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    const tarixR = await db.query(
      `select t.*, u.username, u.first_name, u.last_name, u.avatar_url
         from kontent_tarix t left join users u on u.id = t.user_id
        where t.post_id = $1 order by t.created_at`,
      [post.id],
    );
    const pl = (await db.query(`select period_start, period_end from kontent_plans where id = $1`, [post.plan_id])).rows[0];
    const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
    // Plan ichida oldingi/keyingi post (kartadagi ‹ 9 / 11 ›).
    const qoshni = (await db.query(`select id, nomer from kontent_posts where plan_id = $1 order by nomer`, [post.plan_id])).rows;
    res.json({
      post: await kpPostJavob(post, jamoa),
      syomka: await kpSyomkaReja(post),
      loyiha: { slug: project.slug, label: project.alohida ? kpAlohidaNom(post) : project.label, color: project.color, logo: project.logo_url || null, alohida: !!project.alohida },
      davr: { start: pl.period_start, end: pl.period_end },
      tarix: tarixR.rows.map((t) => ({
        id: t.id, tur: t.tur, bosqichdan: t.bosqichdan, bosqichga: t.bosqichga, matn: t.matn, vaqt: t.created_at,
        kim: t.username ? kpOdam(t) : null,
      })),
      jamoa: jamoa.azolar.map((a) => ({ ...kpOdam(a), id: a.id, rol: a.role })),
      plandagi: qoshni.map((q) => q.id),
      huquq: {
        tahrir: huquq.tahrir,
        admin: huquq.admin,
        topshirish: huquq.tahrir || (KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id))),
        ozi: KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id)),
      },
    });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/postlar/:id");
  }
});

// ── SYOMKA → KALENDAR ────────────────────────────────────────────────
// Syomka sana/vaqti aniq bo'lsa umumiy kalendarga reja bo'lib tushadi
// (egasi, 2026-12-14). Post `syomka_event_id` orqali rejaga bog'lanadi.
const KP_OY = ["yan", "fev", "mar", "apr", "may", "iyun", "iyul", "avg", "sen", "okt", "noy", "dek"];
// Toshkent vaqti (UTC+5) bo'yicha «15-dek 14:00–16:00» — kartada va
// jadvalda ko'rinadigan matn (syomka_vaqt) shundan.
function kpSyomkaMatn(startIso, endIso) {
  const s = new Date(new Date(startIso).getTime() + 5 * 3600e3);
  const e = new Date(new Date(endIso).getTime() + 5 * 3600e3);
  const t = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${s.getUTCDate()}-${KP_OY[s.getUTCMonth()]} ${t(s)}–${t(e)}`;
}
// Kartadagi forma uchun: sana, boshlanish/tugash, joy, ishtirokchilar…
async function kpSyomkaReja(post) {
  if (!post.syomka_event_id) return null;
  const ev = (await db.query(`select * from events where id = $1 and deleted_at is null`, [post.syomka_event_id])).rows[0];
  if (!ev) return null;
  const pr = await db.query(
    `select u.id, u.username, u.first_name, u.last_name, u.avatar_url, ep.status
       from event_participants ep join users u on u.id = ep.user_id where ep.event_id = $1`,
    [ev.id],
  );
  const s = new Date(new Date(ev.start_at).getTime() + 5 * 3600e3).toISOString();
  const e = new Date(new Date(ev.end_at).getTime() + 5 * 3600e3).toISOString();
  return {
    id: ev.id,
    sana: s.slice(0, 10),
    boshi: s.slice(11, 16),
    oxiri: e.slice(11, 16),
    joy: ev.place || "",
    izoh: ev.note || "",
    eslatma: ev.remind_before,
    ishtirokchilar: pr.rows.map((u) => ({ ...kpOdam(u), id: u.id, rad: u.status === "declined" })),
  };
}
// Kalendarda reja o'zgarsa/o'chirilsa — bog'langan post matni ham.
async function kpSyomkaSinx(eventId, ochirildi) {
  if (ochirildi) {
    await db.query(`update kontent_posts set syomka_event_id = null, updated_at = now() where syomka_event_id = $1`, [eventId]);
    return;
  }
  const ev = (await db.query(`select start_at, end_at, place from events where id = $1`, [eventId])).rows[0];
  if (!ev) return;
  await db.query(
    `update kontent_posts set syomka_vaqt = $2, syomka_joy = $3, updated_at = now() where syomka_event_id = $1`,
    [eventId, kpSyomkaMatn(ev.start_at, ev.end_at), ev.place || null],
  );
}

// ── PUT /api/kontent/postlar/:id/syomka — kalendarga qo'shish/yangilash ─
app.put("/api/kontent/postlar/:id/syomka", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
    const ozi = KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id));
    if (!huquq.tahrir && !ozi) return res.status(403).json({ error: "Syomkani loyiha SMM'i yoki hozirgi bosqich mas'uli belgilaydi" });
    if (post.format !== "reels") return res.status(400).json({ error: "Syomka faqat Reels uchun" });
    const b = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.sana || "")) return res.status(400).json({ error: "Sanani tanlang" });
    if (!/^\d{2}:\d{2}$/.test(b.boshi || "") || !/^\d{2}:\d{2}$/.test(b.oxiri || "")) return res.status(400).json({ error: "Boshlanish va tugash vaqtini kiriting" });
    // Ishtirokchilar username bo'yicha keladi; bo'sh bo'lsa — syomka mas'uli.
    let ishtirok = Array.isArray(b.ishtirokchilar) ? b.ishtirokchilar.map(String).filter(Boolean).slice(0, 20) : [];
    let ids = [];
    if (ishtirok.length) {
      ids = (await db.query(`select id from users where username = any($1::text[])`, [ishtirok])).rows.map((r) => r.id);
    }
    if (!ids.length) {
      const m = KP.bosqichMasuli(post, "syomka", jamoa.rollar);
      ids = [m?.userId || req.user.id];
    }
    const sarlavha = `Syomka: ${project.label} — ${post.mavzu || "post"}`.slice(0, 120);
    const v = evValidate({
      title: sarlavha,
      start_at: `${b.sana}T${b.boshi}:00+05:00`,
      end_at: `${b.sana}T${b.oxiri}:00+05:00`,
      place: b.joy || "",
      note: b.izoh || "",
      remind_before: b.eslatma,
      participants: ids,
      project_id: project.id,
    });
    if (v.error) return res.status(400).json({ error: v.error });

    let ev = post.syomka_event_id
      ? (await db.query(`select * from events where id = $1 and deleted_at is null`, [post.syomka_event_id])).rows[0]
      : null;
    const ownerId = v.participants[0];
    let eski = new Set();
    if (ev) {
      eski = new Set((await db.query(`select user_id from event_participants where event_id = $1`, [ev.id])).rows.map((r) => String(r.user_id)));
      await db.query(
        `update events set title=$2, start_at=$3, end_at=$4, owner_id=$5, project_id=$6, place=$7, note=$8,
                remind_before=$9, sequence = sequence + 1, updated_at = now() where id = $1`,
        [ev.id, v.title, v.start_at, v.end_at, ownerId, project.id, v.place, v.note, v.remind_before],
      );
      await db.query(`delete from event_participants where event_id = $1 and user_id <> all($2::uuid[])`, [ev.id, v.participants]);
    } else {
      const ins = await db.query(
        `insert into events (title, start_at, end_at, all_day, is_team, owner_id, project_id, place, note, remind_before, created_by)
         values ($1,$2,$3,false,false,$4,$5,$6,$7,$8,$9) returning *`,
        [v.title, v.start_at, v.end_at, ownerId, project.id, v.place, v.note, v.remind_before, req.user.id],
      );
      ev = ins.rows[0];
    }
    const vals = v.participants.map((_, i) => `($1, $${i + 2}, 'going')`).join(",");
    await db.query(`insert into event_participants (event_id, user_id, status) values ${vals} on conflict do nothing`, [ev.id, ...v.participants]);
    let r = await db.query(
      `update kontent_posts set syomka_event_id = $2, syomka_vaqt = $3, syomka_joy = $4, updated_at = now() where id = $1 returning *`,
      [post.id, ev.id, kpSyomkaMatn(v.start_at, v.end_at), v.place],
    );
    // Syomkaga boradiganlar = syomka bosqichi odamlari: asosiy mas'uldan
    // boshqalari qo'shimcha bo'lib yoziladi (postni ko'radi, «Menga»da).
    if (huquq.tahrir) r = { rows: [await kpQoshimchaYoz(r.rows[0], "syomka", v.participants.map(String), jamoa)] };
    // Reja saqlandi — eslatma navbati va xabarlar yiqilsa ham javob qaytadi.
    const yangilar = v.participants.filter((u) => !eski.has(String(u)) && String(u) !== String(req.user.id));
    const joyLine = v.place ? `\n📍 ${v.place}` : "";
    await Promise.allSettled([
      evRescheduleReminders(ev.id),
      evSendInvites(ev.id, "REQUEST"),
      evNotify(ev.id, yangilar, `🎬 <b>Yangi reja:</b> ${escHtmlTg(v.title)}\n${evFmtRange(v.start_at, v.end_at, false)}${joyLine}\nQo'shdi: @${req.user.username}`),
    ]).then((rr) => rr.forEach((q) => q.status === "rejected" && console.error("[syomka reja, yon ish]", q.reason)));
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa), syomka: await kpSyomkaReja(r.rows[0]) });
  } catch (e) {
    serverError(res, e, "PUT /api/kontent/postlar/:id/syomka");
  }
});

// ── DELETE /api/kontent/postlar/:id/syomka — kalendardan olib tashlash ─
app.delete("/api/kontent/postlar/:id/syomka", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, jamoa, huquq } = x;
    const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
    const ozi = KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id));
    if (!huquq.tahrir && !ozi) return res.status(403).json({ error: "Ruxsat yo'q" });
    if (post.syomka_event_id) {
      const id = post.syomka_event_id;
      const ev = (await db.query(`select * from events where id = $1 and deleted_at is null`, [id])).rows[0];
      if (ev) {
        await db.query(`update events set sequence = sequence + 1 where id = $1`, [id]);
        await evSendInvites(id, "CANCEL").catch((e) => console.error("[syomka bekor xati]", e.message));
        await db.query(`update events set deleted_at = now() where id = $1`, [id]);
        await db.query(`delete from event_reminders where event_id = $1 and sent_at is null`, [id]);
        const pr = await db.query(`select user_id from event_participants where event_id = $1`, [id]);
        await evNotify(id, pr.rows.map((q) => q.user_id).filter((u) => String(u) !== String(req.user.id)),
          `❌ <b>Syomka bekor qilindi:</b> ${escHtmlTg(ev.title)}\n${evFmtRange(ev.start_at, ev.end_at, false)}`).catch(() => {});
      }
    }
    const r = await db.query(
      `update kontent_posts set syomka_event_id = null, syomka_vaqt = null, updated_at = now() where id = $1 returning *`,
      [post.id],
    );
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa), syomka: null });
  } catch (e) {
    serverError(res, e, "DELETE /api/kontent/postlar/:id/syomka");
  }
});

// ── PATCH /api/kontent/postlar/:id — maydonlarni tahrirlash ───────────
app.patch("/api/kontent/postlar/:id", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, jamoa, huquq } = x;
    const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
    const ozi = KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id));
    const b = req.body || {};
    // Jadval ustunlari (meta) — faqat SMM/admin. Mazmun (g'oya, ssenariy,
    // fayl, syomka joyi) — hozirgi bosqich mas'uli ham yozadi.
    const META = { sana: "sana", mavzu: "mavzu", format: "format", rubrika: "rubrika", goyaHavola: "goya_havola", tavsif: "tavsif", hisob: "hisob", buyurtmachi: "buyurtmachi" };
    const MAZMUN = { goya: "goya", ssenariy: "ssenariy", syomkaVaqt: "syomka_vaqt", syomkaJoy: "syomka_joy", faylHavola: "fayl_havola", faylIzoh: "fayl_izoh" };
    const sets = [];
    const vals = [post.id];
    const qosh = (col, v, cast = "") => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}${cast}`);
    };
    for (const [k, col] of Object.entries(META)) {
      if (!(k in b)) continue;
      if (!huquq.tahrir) return res.status(403).json({ error: "Bu maydonni loyiha SMM'i yoki admin o'zgartiradi" });
      let v = b[k];
      if (k === "sana") {
        if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ error: "Sana formati: YYYY-MM-DD" });
        v = v || null;
      }
      if (k === "format") {
        if (!KP.YOL[v]) return res.status(400).json({ error: "Noma'lum format" });
        if (post.bosqich === "joylandi") return res.status(409).json({ error: "Joylangan post formatini o'zgartirib bo'lmaydi" });
        const mos = KP.bosqichniMoslash(v, post.bosqich);
        if (mos !== post.bosqich) qosh("bosqich", mos);
      }
      if (k === "hisob" && v && !["joriy", "keyingi"].includes(v)) return res.status(400).json({ error: "Noto'g'ri hisob" });
      if (k === "mavzu") v = String(v || "").slice(0, 300);
      if (k === "buyurtmachi") v = String(v || "").trim().slice(0, 120) || null;
      if (k === "tavsif" || k === "goyaHavola" || k === "rubrika") v = String(v || "").slice(0, 5000) || null;
      qosh(col, v);
    }
    for (const [k, col] of Object.entries(MAZMUN)) {
      if (!(k in b)) continue;
      if (!huquq.tahrir && !ozi) return res.status(403).json({ error: "Faqat hozirgi bosqich mas'uli yoki SMM yozadi" });
      let v = b[k];
      if (k === "goya") {
        const g = v || {};
        v = JSON.stringify({
          qisqacha: String(g.qisqacha || "").slice(0, 2000),
          maqsad: String(g.maqsad || "").slice(0, 500),
          hook: String(g.hook || "").slice(0, 500),
          referenslar: (Array.isArray(g.referenslar) ? g.referenslar : []).slice(0, 10).map((r) => String(r || "").slice(0, 1000)).filter(Boolean),
        });
        qosh(col, v, "::jsonb");
        continue;
      }
      if (k === "ssenariy") v = String(v || "").slice(0, 100000);
      else v = String(v || "").slice(0, 1000) || null;
      qosh(col, v);
    }
    if ("muddatlar" in b) {
      if (!huquq.tahrir) return res.status(403).json({ error: "Muddatni loyiha SMM'i o'zgartiradi" });
      const m = {};
      Object.entries(b.muddatlar || {}).forEach(([k, v]) => {
        if (KP.BOSQICH_NOMI[k] && /^\d{4}-\d{2}-\d{2}$/.test(v)) m[k] = v;
      });
      qosh("muddatlar", JSON.stringify(m), "::jsonb");
    }
    if (!sets.length) return res.status(400).json({ error: "O'zgarish yo'q" });
    const r = await db.query(`update kontent_posts set ${sets.join(", ")}, updated_at = now() where id = $1 returning *`, vals);
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa) });
  } catch (e) {
    serverError(res, e, "PATCH /api/kontent/postlar/:id");
  }
});

// ── POST /api/kontent/postlar/:id/otkaz — keyingi bosqichga topshirish ─
app.post("/api/kontent/postlar/:id/otkaz", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const r = await kpOtkaz(x.post.id, req.user, { kutilganBosqich: req.body.bosqich || null, hisob: req.body.hisob || null });
    if (r.status !== 200) return res.status(r.status).json({ error: r.error, code: r.code, bosqich: r.bosqich, holat: r.holat, qarzDavr: r.qarzDavr });
    res.json({ ok: true, post: await kpPostJavob(r.post, x.jamoa), katak: r.katak });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/otkaz");
  }
});

// ── POST /api/kontent/postlar/:id/tuzatish — orqaga qaytarish (sabab) ──
app.post("/api/kontent/postlar/:id/tuzatish", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    const hozirgi = KP.bosqichMasuli(post, post.bosqich, jamoa.rollar);
    const ozi = KP.bosqichOdamlari(post, post.bosqich, jamoa.rollar).includes(String(req.user.id));
    if (!huquq.tahrir && !ozi) return res.status(403).json({ error: "Qaytarishni bosqich mas'uli yoki SMM qiladi" });
    const yol = KP.yol(post.format);
    const bosqichga = req.body.bosqichga || KP.oldingiBosqich(post.format, post.bosqich);
    if (post.bosqich === "joylandi") return res.status(409).json({ error: "Joylangan postni avval «Joylanmagan» deb qaytaring" });
    if (!bosqichga || yol.indexOf(bosqichga) < 0 || yol.indexOf(bosqichga) >= yol.indexOf(post.bosqich)) {
      return res.status(400).json({ error: "Faqat oldingi bosqichga qaytariladi" });
    }
    const sabab = String(req.body.sabab || "").trim().slice(0, 1000);
    if (!sabab) return res.status(422).json({ error: "Sababini yozing" });
    const r = await db.query(
      `update kontent_posts set bosqich = $2, bosqich_vaqti = now(), qaytarilgan = true, qaytarish_sababi = $3, updated_at = now()
        where id = $1 and bosqich = $4 returning *`,
      [post.id, bosqichga, sabab, post.bosqich],
    );
    if (!r.rows[0]) return res.status(409).json({ error: "Post boshqa joyda o'zgartirildi — yangilang" });
    await kpTarix(post.id, req.user.id, "qaytdi", { bosqichdan: post.bosqich, bosqichga, matn: sabab });
    const m = KP.bosqichMasuli(r.rows[0], bosqichga, jamoa.rollar);
    if (m && String(m.userId) !== String(req.user.id)) {
      await kpXabar(r.rows[0], project, m.userId, "tuzatishga qaytarildi", [`Sabab: ${sabab}`]);
    }
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/tuzatish");
  }
});

// ── POST /api/kontent/postlar/:id/masul — bosqich mas'ulini almashtirish ─
// Zamena (egasi, 2026-12-14): montajchi, dizayner, mobilograf kasal yoki
// ta'tilda bo'lsa, postda boshqa xodim qo'lda tanlanadi. Sabab Tabeldagi
// bilan bir xil kalitlar — joylanganda katakka yoziladi.
app.post("/api/kontent/postlar/:id/masul", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    if (!huquq.tahrir) return res.status(403).json({ error: "Mas'ulni loyiha SMM'i yoki admin almashtiradi" });
    const bosqich = req.body.bosqich;
    if (!KP.yol(post.format).includes(bosqich)) return res.status(400).json({ error: "Noto'g'ri bosqich" });
    const masullar = { ...(post.masullar || {}) };
    let yangiId = null;
    if (req.body.username) {
      const u = (await db.query(`select id from users where username = $1 and is_active and access_status = 'active'`, [String(req.body.username).toLowerCase()])).rows[0];
      if (!u) return res.status(404).json({ error: "Xodim topilmadi" });
      yangiId = u.id;
      const rolOdami = jamoa.rollar[KP.BOSQICH_ROLI[bosqich]];
      const zamena = !!rolOdami && String(rolOdami.id) !== String(u.id);
      const sabab = req.body.sabab || null;
      if (sabab && !KP.SABAB_KALITLARI.includes(sabab)) return res.status(400).json({ error: "Noto'g'ri sabab" });
      if (zamena && !sabab) return res.status(422).json({ error: "Sababini tanlang" });
      const izoh = String(req.body.izoh || "").trim().slice(0, 200) || null;
      if (sabab === "other" && !izoh) return res.status(422).json({ error: "«Boshqa» uchun izoh yozing" });
      const qosh = KP.bosqichQoshimcha(post, bosqich).filter((i) => i !== String(u.id));
      masullar[bosqich] = { userId: u.id, sabab: zamena ? sabab : null, izoh: zamena ? izoh : null, ...(qosh.length ? { qoshimcha: qosh } : {}) };
    } else {
      // Jamoadagi rol odamiga qaytadi; qo'shimchalar qoladi.
      const qosh = KP.bosqichQoshimcha(post, bosqich);
      if (qosh.length) masullar[bosqich] = { qoshimcha: qosh };
      else delete masullar[bosqich];
    }
    const r = await db.query(`update kontent_posts set masullar = $2::jsonb, updated_at = now() where id = $1 returning *`, [post.id, JSON.stringify(masullar)]);
    const yangi = r.rows[0];
    const m = KP.bosqichMasuli(yangi, bosqich, jamoa.rollar);
    const u = m ? (await kpFoydalanuvchilar([m.userId]))[String(m.userId)] : null;
    await kpTarix(post.id, req.user.id, "masul", { bosqichga: bosqich, matn: u ? kpIsm(u) : "—" });
    if (m && post.bosqich === bosqich && String(m.userId) !== String(req.user.id)) {
      await kpXabar(yangi, project, m.userId, `${KP.BOSQICH_NOMI[bosqich]} sizda`, []);
    }
    void yangiId;
    res.json({ ok: true, post: await kpPostJavob(yangi, jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/masul");
  }
});

// ── POST /api/kontent/postlar/:id/qoshimcha — bosqichga qo'shimcha odamlar ─
// body: { bosqich, usernames: [...] } — ro'yxat to'liq almashtiriladi.
// Har qanday faol xodim bo'lishi mumkin (loyiha jamoasida bo'lmasa ham).
app.post("/api/kontent/postlar/:id/qoshimcha", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    if (!huquq.tahrir) return res.status(403).json({ error: "Odamlarni loyiha SMM'i yoki admin biriktiradi" });
    const bosqich = req.body.bosqich;
    if (!KP.yol(post.format).includes(bosqich) || bosqich === "joylandi") return res.status(400).json({ error: "Noto'g'ri bosqich" });
    const names = (Array.isArray(req.body.usernames) ? req.body.usernames : []).map((u) => String(u).toLowerCase()).slice(0, 15);
    const ids = names.length
      ? (await db.query(`select id from users where username = any($1::text[]) and is_active and access_status = 'active'`, [names])).rows.map((r) => String(r.id))
      : [];
    const yangi = await kpQoshimchaYoz(post, bosqich, ids, jamoa);
    const eski = new Set(KP.bosqichQoshimcha(post, bosqich));
    const qoshildi = KP.bosqichQoshimcha(yangi, bosqich).filter((i) => !eski.has(i) && i !== String(req.user.id));
    const odam = await kpFoydalanuvchilar(KP.bosqichQoshimcha(yangi, bosqich));
    await kpTarix(post.id, req.user.id, "masul", {
      bosqichga: bosqich,
      matn: ["qo'shimcha:", ...KP.bosqichQoshimcha(yangi, bosqich).map((i) => (odam[i] ? kpIsm(odam[i]) : "?"))].join(" ") || null,
    });
    if (post.bosqich === bosqich) {
      for (const uid of qoshildi) await kpXabar(yangi, project, uid, `${KP.BOSQICH_NOMI[bosqich]} — siz ham biriktirildingiz`, []);
    }
    res.json({ ok: true, post: await kpPostJavob(yangi, jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/qoshimcha");
  }
});
// Qo'shimchalar ro'yxatini yozadi (asosiy mas'ul ro'yxatga kirmaydi).
async function kpQoshimchaYoz(post, bosqich, ids, jamoa) {
  const asosiy = KP.bosqichMasuli(post, bosqich, jamoa.rollar);
  const toza = [...new Set(ids.map(String))].filter((i) => !asosiy || String(asosiy.userId) !== i);
  const masullar = { ...(post.masullar || {}) };
  const q = { ...(masullar[bosqich] || {}) };
  if (toza.length) q.qoshimcha = toza;
  else delete q.qoshimcha;
  if (Object.keys(q).length) masullar[bosqich] = q;
  else delete masullar[bosqich];
  return (await db.query(`update kontent_posts set masullar = $2::jsonb, updated_at = now() where id = $1 returning *`, [post.id, JSON.stringify(masullar)])).rows[0];
}

// ── POST /api/kontent/postlar/:id/bekor — bekor qilish / tiklash ──────
app.post("/api/kontent/postlar/:id/bekor", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, jamoa, huquq } = x;
    if (!huquq.tahrir) return res.status(403).json({ error: "Postni loyiha SMM'i yoki admin bekor qiladi" });
    const bekor = req.body.bekor !== false;
    if (bekor && post.bosqich === "joylandi") return res.status(409).json({ error: "Joylangan postni avval «Joylanmagan» deb qaytaring" });
    const r = await db.query(`update kontent_posts set bekor = $2, updated_at = now() where id = $1 returning *`, [post.id, bekor]);
    await kpTarix(post.id, req.user.id, bekor ? "bekor" : "tiklandi", { matn: String(req.body.sabab || "").slice(0, 500) || null });
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/bekor");
  }
});

// ── POST /api/kontent/postlar/:id/joylanmagan — xato "Joylandi"ni qaytarish ─
app.post("/api/kontent/postlar/:id/joylanmagan", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, project, jamoa, huquq } = x;
    if (post.bosqich !== "joylandi") return res.status(409).json({ error: "Post joylanmagan" });
    // 6 soniyalik "Qaytarish" — joylagan odamning o'zi ham qila oladi.
    const oxirgi = (await db.query(
      `select user_id, created_at from kontent_tarix where post_id = $1 and tur = 'otdi' order by created_at desc limit 1`,
      [post.id],
    )).rows[0];
    const yaqindaOzi = oxirgi && String(oxirgi.user_id) === String(req.user.id) && Date.now() - new Date(oxirgi.created_at).getTime() < 5 * 60 * 1000;
    if (!huquq.tahrir && !yaqindaOzi) return res.status(403).json({ error: "Faqat loyiha SMM'i yoki admin qaytaradi" });
    await kpKatakOchir(post, project, req.user);
    const oldingi = KP.oldingiBosqich(post.format, "joylandi");
    const r = await db.query(
      `update kontent_posts set bosqich = $2, bosqich_vaqti = now(), joylandi_at = null, updated_at = now() where id = $1 returning *`,
      [post.id, oldingi],
    );
    await kpTarix(post.id, req.user.id, "joylanmagan", { bosqichdan: "joylandi", bosqichga: oldingi });
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/joylanmagan");
  }
});

// ── POST /api/kontent/plan/:slug/excel — E7: plan Excel'da ──────────────
// Dizayn (E7): fayl bot orqali shaxsiy chatga keladi — Telegram ichki
// oynasi `blob:` yuklashni bloklaydi, chatdagi fayl esa telefonda ham,
// kompyuterda ham darhol ochiladi. Bot yo'q yoki chat bog'lanmagan
// bo'lsa (brauzer, lokal) — fayl javobning o'zida qaytadi.
app.post("/api/kontent/plan/:slug/excel", auth, async (req, res) => {
  try {
    const project = await kpLoyiha(req.params.slug);
    if (!project) return res.status(404).json({ error: "Loyiha topilmadi" });
    const jamoa = await kpJamoa(project.id);
    const huquq = await kpHuquq(req, project, jamoa);
    if (!huquq.korish) return res.status(403).json({ error: "Ruxsat yo'q" });
    const davr = await kpDavr(project, req.body.davr || null);
    if (!davr) return res.status(400).json({ error: "Bunday davr yo'q" });
    const plan = await kpPlanOl(project.id, davr.start);
    const postlar = plan ? (await db.query(`select * from kontent_posts where plan_id = $1 order by nomer`, [plan.id])).rows : [];
    const odamlar = await kpOdamlar(postlar, jamoa);
    const S = XLSX_STYLE;
    const hdr = (v) => ({ v, s: S.HEADER });
    const satr = (h) => String(h || "").replace(/<\/(p|h3|li|div)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{2,}/g, "\n").trim();
    const rows = [
      ["№", "Sana", "Bosqich", "Mavzu", "Format", "Rubrika", "G'oya havolasi", "Tavsif", "Kimda", "Ssenariy"].map(hdr),
      ...postlar.map((p) => {
        const m = KP.bosqichMasuli(p, p.bosqich, jamoa.rollar);
        const u = m ? odamlar[String(m.userId)] : null;
        return [
          p.nomer,
          p.sana || "",
          p.bekor ? { v: "Bekor", s: S.MISSING } : KP.BOSQICH_NOMI[p.bosqich],
          p.mavzu || "",
          KP.FORMAT_NOMI[p.format] || p.format,
          p.rubrika || "",
          p.goya_havola || "",
          p.tavsif || "",
          p.bosqich === "joylandi" || p.bekor ? "" : u ? kpIsm(u) : "—",
          satr(p.ssenariy),
        ];
      }),
    ];
    // Oy rejasi, rubrikalar va «nima olib chiqamiz» bloklari plan
    // sahifasidan olib tashlandi (egasi, 2026-12-14) — Excel'da faqat
    // postlar jadvali qoladi; rubrika har postning o'z ustunida.
    const buf = buildXlsx([
      { name: "Kontent plan", widths: [5, 11, 12, 40, 11, 14, 30, 50, 14, 60], rows },
    ]);
    const nom = `${project.label.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "Loyiha"} — kontent plan ${davr.start.slice(0, 7)}.xlsx`;
    const chat = (await db.query(`select telegram_chat_id from users where id = $1`, [req.user.id])).rows[0]?.telegram_chat_id;
    if (chat && process.env.BOT_TOKEN && !req.body.togridan) {
      const fd = new FormData();
      fd.append("chat_id", String(chat));
      fd.append("caption", `${project.label} · kontent plan · ${postlar.length} post`);
      fd.append("document", new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), nom);
      // Telegram yetib bo'lmasa ham odam faylsiz qolmasin — pastda
      // fayl javobning o'zida qaytadi.
      try {
        const r = await fetch(TG_API("sendDocument"), { method: "POST", body: fd });
        const d = await r.json().catch(() => ({}));
        if (d.ok) return res.json({ ok: true, chat: true });
        console.error("kontent excel sendDocument:", d.description || r.status);
      } catch (e) {
        console.error("kontent excel sendDocument:", e.message);
      }
    }
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(nom)}`);
    res.send(buf);
  } catch (e) {
    serverError(res, e, "POST /api/kontent/plan/:slug/excel");
  }
});

// ── POST /api/kontent/postlar/:id/ortga — 6 soniyalik "Qaytarish" ──────
// Dizaynda (E3, "Topshirilgandan keyin") har topshirishdan keyin toast
// chiqadi: xato bosilgan bo'lsa — "Qaytarish". Joylandi'dan qaytarish
// katakni ham o'chiradi, shuning uchun u alohida yo'l (joylanmagan).
// Bu yerda faqat oxirgi "otdi" bekor qilinadi — oradan boshqa amal
// bo'lgan bo'lsa (izohdan tashqari), qaytarilmaydi.
app.post("/api/kontent/postlar/:id/ortga", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const { post, jamoa, huquq } = x;
    if (post.bosqich === "joylandi") return res.status(409).json({ error: "Joylangan postni «Joylanmagan» bilan qaytaring", code: "KP_JOYLANDI" });
    const oxirgi = (await db.query(
      `select * from kontent_tarix where post_id = $1 and tur <> 'izoh' order by created_at desc limit 1`,
      [post.id],
    )).rows[0];
    if (!oxirgi || oxirgi.tur !== "otdi" || oxirgi.bosqichga !== post.bosqich) {
      return res.status(409).json({ error: "Qaytarib bo'lmaydi — postda boshqa o'zgarish bo'lgan" });
    }
    const yaqindaOzi = String(oxirgi.user_id) === String(req.user.id) && Date.now() - new Date(oxirgi.created_at).getTime() < 5 * 60 * 1000;
    if (!huquq.tahrir && !yaqindaOzi) return res.status(403).json({ error: "Qaytarish vaqti o'tdi" });
    const r = await db.query(
      `update kontent_posts set bosqich = $2, bosqich_vaqti = now(), updated_at = now() where id = $1 returning *`,
      [post.id, oxirgi.bosqichdan],
    );
    await db.query(`delete from kontent_tarix where id = $1`, [oxirgi.id]);
    res.json({ ok: true, post: await kpPostJavob(r.rows[0], jamoa) });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/ortga");
  }
});

// ── POST /api/kontent/postlar/:id/izoh ─────────────────────────────────
app.post("/api/kontent/postlar/:id/izoh", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    const matn = String(req.body.matn || "").trim().slice(0, 2000);
    if (!matn) return res.status(400).json({ error: "Izoh bo'sh" });
    await kpTarix(x.post.id, req.user.id, "izoh", { matn });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/kontent/postlar/:id/izoh");
  }
});

// ── DELETE /api/kontent/postlar/:id — faqat yo'lga chiqmagan qator ─────
app.delete("/api/kontent/postlar/:id", auth, async (req, res) => {
  try {
    const x = await kpPostVaHuquq(req, res);
    if (!x) return;
    if (!x.huquq.tahrir) return res.status(403).json({ error: "Qatorni loyiha SMM'i yoki admin o'chiradi" });
    if (x.post.bosqich !== "goya" || x.post.katak_seq) {
      return res.status(409).json({ error: "Ishga tushgan postni o'chirib bo'lmaydi — uni bekor qiling" });
    }
    await db.query(`delete from kontent_posts where id = $1`, [x.post.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/kontent/postlar/:id");
  }
});

// ── GET /api/kontent/mening — E6: menga tushgan ish ───────────────────
// Hozirgi bosqich mas'uli men bo'lgan postlar ("Sizda") va keyingi
// bosqichi menga tushadiganlar ("Kelayapti"), loyihalar bo'yicha.
// SMM uchun yana: plan yo'q loyihalar.
app.get("/api/kontent/mening", auth, async (req, res) => {
  try {
    const pr = await db.query(
      `select p.*, x.role as mening_rolim from projects p
         left join permissions x on x.project_id = p.id and x.user_id = $1
        where p.is_active and p.archived_at is null and p.has_plan and not coalesce(p.task_only, false)
          and (x.user_id is not null
               -- jamoada emas, lekin postga biriktirilgan (masalan syomkaga qo'shilgan)
               or exists (select 1 from kontent_posts kp where kp.project_id = p.id and not kp.bekor
                           and kp.bosqich <> 'joylandi' and kp.masullar::text like '%' || $1::text || '%'))
        order by p.label`,
      [req.user.id],
    );
    const bugun = todayTashkent();
    const loyihalar = [];
    const planYoq = [];
    for (const project of pr.rows) {
      const { cycle } = await ensureCurrentCycle(db, project);
      const jamoa = await kpJamoa(project.id);
      const r = await db.query(
        `select p.* from kontent_posts p join kontent_plans pl on pl.id = p.plan_id
          where p.project_id = $1 and not p.bekor and p.bosqich <> 'joylandi' and pl.period_end >= $2
          order by p.sana nulls last, p.nomer`,
        [project.id, cycle.period_start],
      );
      const planBor = (await kpPlanOl(project.id, cycle.period_start));
      if (!planBor && project.mening_rolim === "smm") planYoq.push({ slug: project.slug, label: project.label, color: project.color, logo: project.logo_url || null });
      const odamlar = await kpOdamlar(r.rows, jamoa);
      const sizda = [];
      const kelayapti = [];
      r.rows.forEach((p) => {
        const m = KP.bosqichMasuli(p, p.bosqich, jamoa.rollar);
        const shakl = () => kpPostShakl(p, jamoa, odamlar, bugun, false);
        const men = String(req.user.id);
        if (KP.bosqichOdamlari(p, p.bosqich, jamoa.rollar).includes(men)) sizda.push(shakl());
        else {
          const k = KP.keyingiBosqich(p.format, p.bosqich);
          if (k && k !== "joylandi" && KP.bosqichOdamlari(p, k, jamoa.rollar).includes(men)) kelayapti.push(shakl());
          else if (project.mening_rolim === "smm" && !m) sizda.push(shakl()); // mas'ulsiz — SMM navbatida
        }
      });
      if (sizda.length || kelayapti.length) {
        loyihalar.push({ slug: project.slug, label: project.label, color: project.color, logo: project.logo_url || null, sizda, kelayapti });
      }
    }
    // Alohida buyurtmalar — tizim loyihasi faol emas, yuqoridagi
    // so'rovga tushmaydi; bosqich odamlari bo'yicha alohida.
    const al = await kpAlohidaLoyiha();
    if (al) {
      const men = String(req.user.id);
      const r = await db.query(
        `select * from kontent_posts where project_id = $1 and not bekor and bosqich <> 'joylandi' and masullar::text like '%' || $2::text || '%'
          order by sana nulls last, created_at`,
        [al.id, men],
      );
      const jamoa = { rollar: {}, azolar: [] };
      const odamlar = await kpOdamlar(r.rows, jamoa);
      const sizda = [];
      const kelayapti = [];
      r.rows.forEach((p) => {
        const shakl = () => ({ ...kpPostShakl(p, jamoa, odamlar, bugun, false), loyihaNom: kpAlohidaNom(p) });
        if (KP.bosqichOdamlari(p, p.bosqich, {}).includes(men)) sizda.push(shakl());
        else {
          const k = KP.keyingiBosqich(p.format, p.bosqich);
          if (k && k !== "joylandi" && KP.bosqichOdamlari(p, k, {}).includes(men)) kelayapti.push(shakl());
        }
      });
      if (sizda.length || kelayapti.length) loyihalar.push({ slug: al.slug, label: al.label, color: al.color, logo: null, alohida: true, sizda, kelayapti });
    }
    res.json({ loyihalar, planYoq });
  } catch (e) {
    serverError(res, e, "GET /api/kontent/mening");
  }
});

// ── TASKS — muayyan xodimga biriktirilgan, muddati bor vazifalar ────
// Ish oynasi teskari bo'lmasligi kerak. Bazadagi CHECK ham shuni
// qo'riqlaydi, lekin u xatoni Postgres tilida qaytaradi — bu yerda
// foydalanuvchi o'qiydigan xabar beriladi.
// Muddat soati — "HH:MM" (yoki "HH:MM:SS", Postgres shu shaklda
// qaytaradi). Bo'sh qiymat — soat belgilanmagan degani.
function normalizeDueTime(v) {
  if (v === null || typeof v === "undefined" || v === "") return { value: null };
  const m = String(v).match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  if (!m) return { error: "Noto'g'ri soat (HH:MM kutilgan)" };
  return { value: `${m[1]}:${m[2]}` };
}
function validateTaskRange(startDate, dueDate) {
  if (!startDate || !dueDate) return null;
  if (String(startDate) > String(dueDate)) {
    return "Boshlanish sanasi muddatdan keyin bo'lishi mumkin emas";
  }
  return null;
}

const TASK_ROW_SQL = `
  select
    t.id, t.title, t.description, t.start_date, t.due_date, t.due_time, t.status, t.reason, t.priority,
    t.created_at, t.updated_at, t.completed_at,
    p.slug as project_slug, p.label as project_label,
    au.username as assignee_username,
    coalesce(au.full_name, au.username) as assignee_user_name,
    au.job_title as assignee_job_title,
    au.avatar_url as assignee_avatar_url,
    ast.full_name as assignee_staff_name,
    cu.username as created_by_username,
    -- Barcha mas'ullar bitta so'rovda (N+1 so'rovsiz). Tartib muhim:
    -- position = 0 — asosiy mas'ul, kartochkada birinchi turadi.
    coalesce((
      select json_agg(json_build_object(
               'username', u2.username,
               'name', coalesce(nullif(trim(concat(u2.first_name,' ',u2.last_name)), ''), u2.full_name, u2.username),
               'jobTitle', u2.job_title,
               'avatarUrl', u2.avatar_url
             ) order by ta.position, u2.username)
        from task_assignees ta
        join users u2 on u2.id = ta.user_id
       where ta.task_id = t.id
    ), '[]'::json) as assignees
  from tasks t
  left join projects p on p.id = t.project_id
  left join users au on au.id = t.assignee_user_id
  left join staff ast on ast.id = t.assignee_staff_id
  left join users cu on cu.id = t.created_by
`;
// Mas'ullarni yozishning YAGONA joyi. `tasks.assignee_user_id` —
// birinchi mas'ulning nusxasi; u shu yerdan boshqa hech qayerda
// yozilmaydi, shuning uchun jadval bilan ikkisi uzilib qolmaydi.
// `userIds` tartibi saqlanadi: birinchisi — asosiy mas'ul.
async function setTaskAssignees(client, taskId, userIds) {
  const uniq = [...new Set((userIds || []).filter(Boolean).map(String))];
  await client.query(`delete from task_assignees where task_id = $1`, [taskId]);
  for (let i = 0; i < uniq.length; i++) {
    await client.query(
      `insert into task_assignees (task_id, user_id, position) values ($1, $2, $3)
       on conflict (task_id, user_id) do update set position = excluded.position`,
      [taskId, uniq[i], i],
    );
  }
  await client.query(`update tasks set assignee_user_id = $2 where id = $1`, [taskId, uniq[0] || null]);
  return uniq;
}

// So'rov tanasidan mas'ullar ro'yxati. Yangi maydon —
// `assigneeUsernames: []`, eski `assigneeUsername` ham qabul qilinadi
// (mobil ilovaning eski versiyalari hali shuni yuboradi).
async function resolveAssigneeIds(body) {
  const names = Array.isArray(body.assigneeUsernames)
    ? body.assigneeUsernames
    : body.assigneeUsername
      ? [body.assigneeUsername]
      : [];
  const clean = [...new Set(names.map((u) => String(u || "").toLowerCase().replace("@", "").trim()).filter(Boolean))];
  if (!clean.length) return { ids: [], missing: [] };
  const r = await db.query(`select id, username from users where username = any($1::text[])`, [clean]);
  const byName = new Map(r.rows.map((x) => [x.username, String(x.id)]));
  return {
    ids: clean.map((u) => byName.get(u)).filter(Boolean),
    missing: clean.filter((u) => !byName.has(u)),
  };
}

function shapeTaskRow(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    // Ish oynasi: `startDate` — qachondan, `dueDate` — qachongacha
    // (muddat). `startDate` ixtiyoriy: eski vazifalarda u yo'q.
    startDate: row.start_date || null,
    dueDate: row.due_date,
    // Muddat soati ("18:00") — oraliqning oxirgi kuniga tegishli.
    // Bo'sh bo'lsa muddat avvalgidek kun bo'yicha.
    dueTime: row.due_time ? String(row.due_time).slice(0, 5) : null,
    status: row.status,
    reason: row.reason,
    priority: row.priority,
    projectSlug: row.project_slug,
    projectLabel: row.project_label,
    // Mas'ullar ro'yxati — asosiysi birinchi. Bitta mas'ulli vazifada
    // ham shu ro'yxat ishlatiladi (ichida bitta element bo'ladi).
    assignees: Array.isArray(row.assignees) ? row.assignees : [],
    // Quyidagi uchta maydon — birinchi mas'ul. Eski kod (hisobotlar,
    // bildirishnomalar) shular orqali ishlayveradi.
    assigneeUsername: row.assignee_username || null,
    assigneeName: row.assignee_user_name || row.assignee_staff_name || null,
    assigneeJobTitle: row.assignee_job_title || null,
    // Telegram profil rasmi — vazifa kartochkalaridagi avatar uchun
    // (bo'lmasa, rangli harf ko'rinadi).
    assigneeAvatarUrl: row.assignee_avatar_url || null,
    createdByUsername: row.created_by_username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    tags: [],
    checklistTotal: 0,
    checklistDone: 0,
  };
}

// Bir nechta vazifaga tegishli taglarni BITTA so'rov bilan olib, har bir
// shaped task'ga `tags: [{id,name}]` qilib biriktiradi (N+1 so'rovsiz).
async function attachTags(tasks) {
  if (!tasks.length) return tasks;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const r = await db.query(
    `select tt.task_id, tg.id, tg.name
     from task_tags tt join tags tg on tg.id = tt.tag_id
     where tt.task_id = any($1::uuid[])`,
    [tasks.map((t) => t.id)],
  );
  r.rows.forEach((row) => {
    const t = byId.get(row.task_id);
    if (t) t.tags.push({ id: row.id, name: row.name });
  });
  return tasks;
}

// Checklist bandlari SONI (jami / bajarilgan) — doskadagi kartochkada
// "\u2611 2/3" ko'rsatish uchun. Bandlarning o'zi emas, faqat sanoq —
// bitta agregat so'rov, N+1 yo'q (bandlar hamon vazifa detali ochilganda
// /api/tasks/:id/checklist orqali alohida yuklanadi).
async function attachChecklistCounts(tasks) {
  if (!tasks.length) return tasks;
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const r = await db.query(
    `select task_id, count(*)::int as total, (count(*) filter (where done))::int as done
     from task_checklist_items
     where task_id = any($1::uuid[])
     group by task_id`,
    [tasks.map((t) => t.id)],
  );
  r.rows.forEach((row) => {
    const t = byId.get(row.task_id);
    if (t) {
      t.checklistTotal = row.total;
      t.checklistDone = row.done;
    }
  });
  return tasks;
}

// Yangi vazifaga taglarni biriktiradi (yaratishda) — tagIds mavjud
// tags jadvalidagi id'lar bo'lishi shart, aks holda e'tiborsiz qoldiriladi.
async function setTaskTags(taskId, tagIds) {
  await db.query(`delete from task_tags where task_id = $1`, [taskId]);
  const ids = Array.isArray(tagIds) ? [...new Set(tagIds)].filter(Boolean) : [];
  if (!ids.length) return;
  const valid = await db.query(`select id from tags where id = any($1::uuid[])`, [ids]);
  for (const row of valid.rows) {
    await db.query(`insert into task_tags (task_id, tag_id) values ($1,$2) on conflict do nothing`, [
      taskId,
      row.id,
    ]);
  }
}

async function logTaskActivity(taskId, actorUserId, kind, { body, detail } = {}) {
  await db.query(
    `insert into task_activity (task_id, actor_user_id, kind, body, detail) values ($1,$2,$3,$4,$5)`,
    [taskId, actorUserId || null, kind, body || null, detail || null],
  );
}

// Vazifalar bo'limidagi barcha o'zgarishlar HAMMAGA ko'rinadi (faqat
// admin emas) — kim nima ustida ishlayotgani va statuslar jamoaviy
// shaffoflik uchun ochiq. Tahrirlash/status o'zgartirish huquqi bundan
// mustaqil — u har bir endpoint'ning o'z ichida (masalan PATCH'dagi
// `existing.assignee_user_id !== req.user.id` tekshiruvi) saqlanadi.
app.get("/api/tasks", auth, async (req, res) => {
  try {
    const conds = [];
    const values = [];
    if (req.query.project) {
      values.push(req.query.project);
      conds.push(`p.slug = $${values.length}`);
    }
    if (req.query.status) {
      values.push(req.query.status);
      conds.push(`t.status = $${values.length}`);
    }
    const where = conds.length ? `where ${conds.join(" and ")}` : "";
    const r = await db.query(
      `${TASK_ROW_SQL} ${where} order by (t.status in ('done','cancelled')), t.due_date nulls last, t.created_at desc`,
      values,
    );
    const tasks = await attachChecklistCounts(await attachTags(r.rows.map(shapeTaskRow)));
    res.json({ tasks });
  } catch (e) {
    serverError(res, e, "GET /api/tasks");
  }
});

// Har qanday xodim vazifa yaratib, boshqasiga (yoki o'ziga) biriktira
// oladi — faqat "Bajarildi" deb belgilash (pastdagi PATCH) admin uchun
// cheklangan.
app.post("/api/tasks", auth, async (req, res) => {
  try {
    const title = (req.body.title || "").trim();
    if (!title) return res.status(400).json({ error: "title kerak" });
    const description = (req.body.description || "").trim() || null;
    const status = req.body.status === "backlog" ? "backlog" : "todo";
    const dueDate = req.body.dueDate || null;
    const startDate = req.body.startDate || null;
    const dueTimeR = normalizeDueTime(req.body.dueTime);
    if (dueTimeR.error) return res.status(400).json({ error: dueTimeR.error });
    // Backlog — hali navbatga qo'yilmagan, muddat keyinroq ("To Do"ga
    // o'tkazilganda) kiritiladi. Boshqa har qanday holatda muddat shart.
    if (status !== "backlog" && !dueDate) return res.status(400).json({ error: "Muddat (dueDate) kerak" });
    const rangeErr = validateTaskRange(startDate, dueDate);
    if (rangeErr) return res.status(400).json({ error: rangeErr });
    const priority = req.body.priority || "no_priority";
    if (!["urgent", "high", "medium", "low", "no_priority"].includes(priority)) {
      return res.status(400).json({ error: "Noto'g'ri priority" });
    }

    let projectId = null;
    if (req.body.projectSlug) {
      const pr = await db.query(`select id from projects where slug = $1`, [req.body.projectSlug]);
      if (!pr.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
      projectId = pr.rows[0].id;
    }

    const { ids: assigneeIds, missing } = await resolveAssigneeIds(req.body);
    if (missing.length) {
      return res.status(404).json({ error: `Foydalanuvchi topilmadi: ${missing.join(", ")}` });
    }
    // Mas'ulsiz vazifa — egasiz ish: u hech kimning ro'yxatida
    // ko'rinmaydi, eslatma ham bormaydi va amalda unutilib ketadi.
    // Shuning uchun biriktirish majburiy.
    if (!assigneeIds.length && !req.body.assigneeStaffId) {
      return res.status(400).json({ error: "Vazifani kamida bitta xodimga biriktiring" });
    }
    const assigneeStaffId = assigneeIds.length ? null : req.body.assigneeStaffId || null;

    const ins = await db.query(
      `insert into tasks (project_id, title, description, assignee_user_id, assignee_staff_id, start_date, due_date, due_time, created_by, status, priority)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [projectId, title, description, null, assigneeStaffId, startDate, dueDate, dueTimeR.value, req.user.id, status, priority],
    );
    const taskId = ins.rows[0].id;
    const assigneeUserId = assigneeIds[0] || null;
    if (assigneeIds.length) await setTaskAssignees(db, taskId, assigneeIds);
    // Mijoz fikridan ochilgan vazifa (D24, 0037) — fikrga bog'lanadi.
    // Faqat admin (Mijoz fikri bo'limi faqat adminda).
    if (req.body.feedbackId && isAdminRole(req.user.role) && /^[0-9a-f-]{36}$/i.test(req.body.feedbackId)) {
      await db
        .query(`update tasks set feedback_id = $1 where id = $2`, [req.body.feedbackId, taskId])
        .catch((e) => console.error("feedback_id yozilmadi:", e.message));
    }

    await setTaskTags(taskId, req.body.tagIds);
    await logTaskActivity(taskId, req.user.id, "created");

    const r = await db.query(`${TASK_ROW_SQL} where t.id = $1`, [taskId]);
    const [task] = await attachTags([shapeTaskRow(r.rows[0])]);

    // "Telegramga xabar yuborilsin" belgisi — yangi vazifa formasidagi
    // checkbox orqali o'chirilishi mumkin (standart holatda yuboriladi).
    // Natija javobga qo'shiladi — frontend xabar bormaganini (masalan
    // xodim botni hali ochmagani uchun) admin'ga darhol ko'rsatadi.
    // Shaxsiy xabar HAR BIR mas'ulga — umumiy vazifada ham hamma
    // o'ziga ish tushganini bilishi kerak. Javobdagi `notify` birinchi
    // mas'ulniki (frontend "xabar bormadi" ogohlantirishini shundan
    // ko'rsatadi), qolganlari fonda yuboriladi.
    let notify = { attempted: false, ok: false, reason: "not_applicable" };
    if (assigneeIds.length && req.body.notifyTelegram !== false) {
      notify = await notifyTaskAssigned(db, {
        assigneeUserId: assigneeIds[0],
        task,
        actorUsername: req.user.username,
      }).catch((e) => {
        console.error("Task bildirishnomasi xatosi:", e.message);
        return { attempted: true, ok: false, reason: e.message };
      });
      assigneeIds.slice(1).forEach((uid) =>
        notifyTaskAssigned(db, { assigneeUserId: uid, task, actorUsername: req.user.username }).catch((e) =>
          console.error("Task bildirishnomasi xatosi:", e.message),
        ),
      );
    }

    // Nazorat xabari — faqat adminlarga, yangi vazifa yaratilgani haqida
    // (mas'ul bunga kirmaydi, u yuqorida o'zining batafsil shaxsiy
    // xabarini oldi — hammaga yubormaymiz, aks holda daxldor bo'lmagan
    // xodimlar oqimida yo'qolib ketadi).
    if (req.body.notifyTelegram !== false) {
      const overviewText =
        `📋 <b>@${req.user.username}</b> yangi vazifa yaratdi` +
        (task.assignees.length
          ? ` — <b>${escHtmlTg(task.assignees.map((a) => a.name).join(", "))}</b>ga`
          : "") +
        `\n${escHtmlTg(task.title)}` +
        (task.dueDate ? `\n📅 Muddat: ${task.dueDate}` : "");
      notifyTaskEvent(db, {
        actorUserId: req.user.id,
        overviewText,
        // O'zi ham yaratganini bilib tursin — agar o'ziga biriktirmagan
        // bo'lsa (o'ziga biriktirgan bo'lsa, yuqorida notifyTaskAssigned
        // orqali allaqachon shaxsiy xabar oldi, qayta yubormaymiz).
        selfText: assigneeIds.includes(String(req.user.id)) ? null : overviewText,
        taskId: task.id,
      }).catch((e) => console.error("Nazorat bildirishnomasi xatosi:", e.message));
    }

    res.json({ ok: true, task, notify });
  } catch (e) {
    serverError(res, e, "POST /api/tasks");
  }
});

app.patch("/api/tasks/:id", auth, async (req, res) => {
  try {
    const existingR = await db.query(`select * from tasks where id = $1`, [req.params.id]);
    const existing = existingR.rows[0];
    if (!existing) return res.status(404).json({ error: "Vazifa topilmadi" });
    // Activity uchun "oldin" holatini (odam o'qiy oladigan shaklda,
    // TASK_ROW_SQL orqali) update'dan oldin saqlab qo'yamiz.
    const beforeR = await db.query(`${TASK_ROW_SQL} where t.id = $1`, [req.params.id]);
    const before = shapeTaskRow(beforeR.rows[0]);
    // reassigned-bildirishnoma uchun — assigneeUsername berilganda shu
    // yerga yoziladi (RAW ID kerak, TASK_ROW_SQL'da assignee_user_id yo'q).
    let newAssigneeUserId = null;
    // So'rovda mas'ullar berilgan bo'lsa — yangi ro'yxat; berilmasa
    // `null` (ya'ni tegilmaydi).
    let nextAssigneeIds = null;

    const isAdm = isAdminRole(req.user.role);
    // Vazifani OCHGAN kishi ham uni to'liq tahrirlay oladi — admin
    // bo'lmasa ham. Boshqalar (faqat mas'ul) avvalgidek faqat statusni
    // o'zgartira oladi.
    const isCreator = !!existing.created_by && String(existing.created_by) === String(req.user.id);
    const canEditFields = isAdm || isCreator;
    // Vazifa bir nechta odamga biriktirilgan bo'lishi mumkin —
    // ro'yxatdagi har biri statusni o'zgartira oladi.
    const myAssignR = await db.query(
      `select 1 from task_assignees where task_id = $1 and user_id = $2`,
      [req.params.id, req.user.id],
    );
    const isAssignee = !!myAssignR.rows[0];
    if (!canEditFields) {
      if (!isAssignee) {
        return res.status(403).json({ error: "Bu vazifa sizga biriktirilmagan" });
      }
      if (typeof req.body.status !== "string") {
        return res.status(400).json({ error: "Faqat status o'zgartirishga ruxsat bor" });
      }
    }

    const sets = ["updated_at = now()"];
    const values = [];
    if (canEditFields) {
      if (typeof req.body.title === "string") {
        values.push(req.body.title.trim());
        sets.push(`title = $${values.length}`);
      }
      if (typeof req.body.description === "string") {
        values.push(req.body.description.trim() || null);
        sets.push(`description = $${values.length}`);
      }
      if (typeof req.body.dueDate !== "undefined") {
        values.push(req.body.dueDate || null);
        sets.push(`due_date = $${values.length}`);
      }
      if (typeof req.body.startDate !== "undefined") {
        values.push(req.body.startDate || null);
        sets.push(`start_date = $${values.length}`);
      }
      if (typeof req.body.dueTime !== "undefined") {
        const r = normalizeDueTime(req.body.dueTime);
        if (r.error) return res.status(400).json({ error: r.error });
        values.push(r.value);
        sets.push(`due_time = $${values.length}`);
      }
      // Oraliqni tekshirishda so'rovda berilmagan tomoni bazadagi
      // qiymatdan olinadi — faqat bitta tomonini o'zgartirgan so'rov ham
      // teskari oraliq hosil qila olmasligi kerak.
      const nextStart =
        typeof req.body.startDate !== "undefined" ? req.body.startDate || null : existing.start_date;
      const nextDue =
        typeof req.body.dueDate !== "undefined" ? req.body.dueDate || null : existing.due_date;
      const rangeErr = validateTaskRange(nextStart, nextDue);
      if (rangeErr) return res.status(400).json({ error: rangeErr });
      if (typeof req.body.priority === "string") {
        if (!["urgent", "high", "medium", "low", "no_priority"].includes(req.body.priority)) {
          return res.status(400).json({ error: "Noto'g'ri priority" });
        }
        values.push(req.body.priority);
        sets.push(`priority = $${values.length}`);
      }
      if (typeof req.body.projectSlug !== "undefined") {
        let projectId = null;
        if (req.body.projectSlug) {
          const pr = await db.query(`select id from projects where slug = $1`, [req.body.projectSlug]);
          if (!pr.rows[0]) return res.status(404).json({ error: "Loyiha topilmadi" });
          projectId = pr.rows[0].id;
        }
        values.push(projectId);
        sets.push(`project_id = $${values.length}`);
      }
      // Mas'ullar — `assignee_user_id` bu yerda yozilmaydi, uni
      // `setTaskAssignees()` o'zi update'dan keyin yangilaydi (yagona
      // manba qoidasi). Bu yerda faqat eski staff maydoni tozalanadi.
      if (
        typeof req.body.assigneeUsernames !== "undefined" ||
        typeof req.body.assigneeUsername !== "undefined" ||
        typeof req.body.assigneeStaffId !== "undefined"
      ) {
        const { ids, missing } = await resolveAssigneeIds(req.body);
        if (missing.length) {
          return res.status(404).json({ error: `Foydalanuvchi topilmadi: ${missing.join(", ")}` });
        }
        // Yaratishda mas'ul majburiy; tahrirlashda oxirgisini olib
        // tashlash ham xuddi shu natijaga olib kelardi — egasiz vazifa.
        if (!ids.length && !req.body.assigneeStaffId) {
          return res.status(400).json({ error: "Vazifada kamida bitta mas'ul qolishi kerak" });
        }
        nextAssigneeIds = ids;
        newAssigneeUserId = ids[0] || null;
        values.push(ids.length ? null : req.body.assigneeStaffId || null);
        sets.push(`assignee_staff_id = $${values.length}`);
      }
      if (typeof req.body.tagIds !== "undefined") {
        await setTaskTags(req.params.id, req.body.tagIds);
      }
    }
    if (typeof req.body.status === "string") {
      if (!["backlog", "todo", "in_progress", "review", "done", "failed", "cancelled"].includes(req.body.status)) {
        return res.status(400).json({ error: "Noto'g'ri status" });
      }
      // Vazifani "Bajarildi" deb yakuniy tasdiqlash faqat admin huquqi —
      // oddiy xodim (o'zi biriktirilgan bo'lsa ham) ko'pi bilan
      // "Tekshiruvga yubordim" holatiga o'tkaza oladi.
      if (req.body.status === "done" && !isAdm) {
        return res.status(403).json({ error: "Vazifani faqat admin 'Bajarildi' deb belgilashi mumkin" });
      }
      // Backlog'dan chiqqanda ("bitiruv" — Linear'dagi kabi) muddat shart
      // bo'lib qoladi. Vazifada hali muddat yo'q bo'lsa, shu so'rovda
      // berilishi kerak — o'ziga biriktirilgan xodim ham (admin bo'lmasa
      // ham) shu bitta holatda muddatni kirita oladi, chunki ishni
      // boshlashga qaror qilayotgan aynan o'sha.
      const needsDueDate = ["todo", "in_progress", "review"].includes(req.body.status);
      const effectiveDueDate = existing.due_date || (typeof req.body.dueDate !== "undefined" ? req.body.dueDate : null);
      if (needsDueDate && !effectiveDueDate) {
        return res.status(400).json({ error: "Muddat (dueDate) kerak" });
      }
      // Diqqat: bu faqat "faqat mas'ul" yo'li uchun. Yaratuvchi/admin
      // muddatni yuqoridagi maydonlar blokida beradi — bu yerda ham
      // qo'shilsa `due_date` SET ro'yxatida IKKI MARTA paydo bo'lib,
      // Postgres xato qaytarardi.
      if (!canEditFields && !existing.due_date && req.body.dueDate) {
        values.push(req.body.dueDate);
        sets.push(`due_date = $${values.length}`);
      }
      const reason = String(req.body.reason || "").trim() || null;
      if (req.body.status === "failed" && !reason) {
        return res.status(400).json({ error: "Bajarilmagan sababi yozilishi shart" });
      }
      values.push(req.body.status);
      sets.push(`status = $${values.length}`);
      values.push(req.body.status === "failed" ? reason : null);
      sets.push(`reason = $${values.length}`);
      sets.push(`completed_at = ${["done", "failed"].includes(req.body.status) ? "now()" : "null"}`);
    }

    values.push(req.params.id);
    await db.query(`update tasks set ${sets.join(", ")} where id = $${values.length}`, values);
    if (nextAssigneeIds) await setTaskAssignees(db, req.params.id, nextAssigneeIds);

    const r = await db.query(`${TASK_ROW_SQL} where t.id = $1`, [req.params.id]);
    const [task] = await attachTags([shapeTaskRow(r.rows[0])]);

    // ── Activity: faqat haqiqatan o'zgargan maydonlar uchun yoziladi.
    // status/priority — enum qiymatlarining o'zi saqlanadi (frontend
    // TASK_STATUS_LABEL/TASK_PRIORITY_LABEL orqali formatlaydi), muddat —
    // xom ISO sana (frontend fmtDay bilan formatlaydi), mas'ul esa
    // tayyor inson-o'qiydigan ism (frontendda ID→ism xaritasi yo'q).
    if (task.status !== before.status) {
      await logTaskActivity(req.params.id, req.user.id, "status_change", {
        detail: `${before.status}:${task.status}`,
      });
      // Bildirishnoma — endi faqat tegishli odamlarga: mas'ulga shaxsiy
      // shaklda ("Vazifangiz holati o'zgardi"), yaratuvchi va
      // adminlarga esa nazorat shaklida. Boshqa xodimlarga yubormaymiz —
      // bu ularning ishi emas.
      if (req.body.notifyTelegram !== false) {
        const statusLine =
          `${TASK_STATUS_LABEL_UZ[before.status] || before.status} → ${TASK_STATUS_LABEL_UZ[task.status] || task.status}`;
        const personalText = `🔄 <b>Vazifangiz holati o'zgardi</b>\n${escHtmlTg(task.title)}\n${statusLine}`;
        const overviewText =
          `🔄 <b>@${req.user.username}</b>: <b>${escHtmlTg(task.title)}</b>\n${statusLine}` +
          (task.assignees.length ? `\n👤 ${escHtmlTg(task.assignees.map((a) => a.name).join(", "))}` : "");
        notifyTaskEvent(db, {
          actorUserId: req.user.id,
          assigneeUserId: existing.assignee_user_id,
          createdByUserId: existing.created_by,
          personalText,
          overviewText,
          // O'zi bajargan/o'zgartirgan ishini o'ziga ham tasdiqlab
          // qo'yish — faqat aynan o'zining vazifasi bo'lsa (personalText
          // "Vazifangiz..." deb boshlanadi, shu sabab boshqa birovning
          // vazifasini o'zgartirgan admin'ga yubormaymiz — matn noto'g'ri
          // bo'lib qoladi).
          selfText: existing.assignee_user_id === req.user.id ? personalText : null,
          taskId: task.id,
        }).catch((e) => console.error("Vazifa bildirishnomasi xatosi:", e.message));
      }
      // Ncoin — mukofot ishni bajargan mas'ulga boradi, holatni
      // o'zgartirgan odamga emas. Endi FAQAT "Tekshiruvda" (review)
      // holatidan "Bajarildi"ga o'tganda VA admin shu aniq vazifa
      // uchun coin berishga qaror qilganda (req.body.awardNcoin===true,
      // frontend'dagi tasdiqlash so'rovidan keladi) — to'g'ridan-to'g'ri
      // boshqa holatdan (masalan "Boshlanmagan"dan) "Bajarildi"ga
      // o'tkazilsa, coin berilmaydi. Holat "bajarildi"dan chiqarilsa
      // (masalan xato bilan belgilangan bo'lsa) — avval berilgan bo'lsa,
      // mukofot qaytarib olinadi.
      // UMUMIY VAZIFAGA COIN BERILMAYDI. Bir nechta odam birga
      // qiladigan ishda kim qancha hissa qo'shganini tizim bila olmaydi,
      // shuning uchun avtomatik taqsimot har doim noto'g'ri chiqardi.
      // Kerak bo'lsa admin Profil → "Ncoin berish" orqali o'zi beradi.
      const yakkaMasul = task.assignees.length <= 1;
      if (existing.assignee_user_id && yakkaMasul) {
        if (before.status === "review" && task.status === "done" && req.body.awardNcoin === true) {
          try {
            const jtR = await db.query(`select job_title from users where id = $1`, [existing.assignee_user_id]);
            const amount = isDesignerJob(jtR.rows[0]?.job_title) ? TASK_NCOIN_DESIGNER_AMOUNT : TASK_NCOIN_DEFAULT_AMOUNT;
            await awardNcoin(db, {
              userId: existing.assignee_user_id,
              amount,
              reason: "task_completed",
              referenceType: "task",
              referenceId: task.id,
            });
            await notifyNcoinChange(
              db,
              existing.assignee_user_id,
              amount,
              `Siz "${escHtmlTg(task.title)}" vazifasini bajarganingiz uchun ${amount} Ncoin ishlab topdingiz.`,
            );
          } catch (e) {
            console.error("Ncoin berish xatosi:", e.message);
          }
          // Vazifani biriktirgan (yaratgan) odamga ham mukofot — lekin
          // FAQAT bajaruvchidan boshqa odam bo'lsa. Xodim o'ziga o'zi
          // vazifa yozib, o'zi bajarsa, ikkinchi marta (endi "biriktiruvchi"
          // sifatida) coin olmasligi kerak — aks holda bitta ishdan ikki
          // karra coin "ishlab topish" imkoniyati tug'ilardi.
          if (existing.created_by && existing.created_by !== existing.assignee_user_id) {
            try {
              await awardNcoin(db, {
                userId: existing.created_by,
                amount: TASK_CREATOR_NCOIN_AMOUNT,
                reason: "task_creator_bonus",
                referenceType: "task",
                referenceId: task.id,
              });
              await notifyNcoinChange(
                db,
                existing.created_by,
                TASK_CREATOR_NCOIN_AMOUNT,
                `Siz biriktirgan "${escHtmlTg(task.title)}" vazifasi bajarilgani uchun ${TASK_CREATOR_NCOIN_AMOUNT} Ncoin ishlab topdingiz.`,
              );
            } catch (e) {
              console.error("Vazifa biriktiruvchiga Ncoin berish xatosi:", e.message);
            }
          }
        } else if (before.status === "done" && task.status !== "done") {
          await reverseNcoin(db, {
            referenceType: "task",
            referenceId: task.id,
            reason: "task_reversed",
          }).catch((e) => console.error("Ncoin qaytarish xatosi:", e.message));
        }
      }
    }
    if (task.priority !== before.priority) {
      await logTaskActivity(req.params.id, req.user.id, "priority_change", {
        detail: `${before.priority}:${task.priority}`,
      });
    }
    if ((task.dueDate || "") !== (before.dueDate || "")) {
      await logTaskActivity(req.params.id, req.user.id, "deadline_change", {
        detail: `${before.dueDate || ""}:${task.dueDate || ""}`,
      });
    }
    if ((task.startDate || "") !== (before.startDate || "")) {
      await logTaskActivity(req.params.id, req.user.id, "start_change", {
        detail: `${before.startDate || ""}:${task.startDate || ""}`,
      });
    }
    if ((task.assigneeName || "") !== (before.assigneeName || "")) {
      await logTaskActivity(req.params.id, req.user.id, "assignment_change", {
        detail: `${before.assigneeName || "Biriktirilmagan"}:${task.assigneeName || "Biriktirilmagan"}`,
      });
    }

    const reassigned =
      isAdm &&
      typeof req.body.assigneeUsername !== "undefined" &&
      newAssigneeUserId &&
      newAssigneeUserId !== existing.assignee_user_id;
    let notify = { attempted: false, ok: false, reason: "not_applicable" };
    if (reassigned && req.body.notifyTelegram !== false) {
      notify = await notifyTaskAssigned(db, {
        assigneeUserId: newAssigneeUserId,
        task,
        actorUsername: req.user.username,
      }).catch((e) => {
        console.error("Task bildirishnomasi xatosi:", e.message);
        return { attempted: true, ok: false, reason: e.message };
      });
      // Yangi mas'ul allaqachon shaxsiy xabar oldi (yuqorida) — bu esa
      // faqat yaratuvchi va adminlar uchun nazorat xabari.
      const overviewText = `👤 <b>@${req.user.username}</b>: <b>${escHtmlTg(task.title)}</b> vazifasi ${escHtmlTg(task.assigneeName || "boshqa xodim")}ga qayta biriktirildi`;
      notifyTaskEvent(db, {
        actorUserId: req.user.id,
        createdByUserId: existing.created_by,
        overviewText,
        taskId: task.id,
        excludeUserIds: [newAssigneeUserId],
      }).catch((e) => console.error("Vazifa bildirishnomasi xatosi:", e.message));
    }

    res.json({ ok: true, task, notify });
  } catch (e) {
    serverError(res, e, "PATCH /api/tasks/:id");
  }
});

// Vazifani o'chirish — admin yoki uni OCHGAN kishi.
app.delete("/api/tasks/:id", auth, async (req, res) => {
  try {
    const r = await db.query(`select created_by from tasks where id = $1`, [req.params.id]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ error: "Vazifa topilmadi" });
    const isAdm = isAdminRole(req.user.role);
    const isCreator = !!row.created_by && String(row.created_by) === String(req.user.id);
    if (!isAdm && !isCreator) {
      return res.status(403).json({ error: "Faqat o'zingiz ochgan vazifani o'chira olasiz" });
    }
    await db.query(`delete from tasks where id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/tasks/:id");
  }
});

// ── NCOIN / NSHOP ─────────────────────────────────────────────────
// `pg` Postgres'ning `numeric` ustunini standart holatda JS satr
// sifatida qaytaradi (aniqlik yo'qolmasin deb) — xuddi `date` uchun
// pg-types.js'da hal qilingani kabi, bu yerda ham `price`ni har doim
// aniq Number'ga o'tkazamiz, front-end tasodifiy JS coercion'iga
// tayanib qolmasin deb.
// NShop toifasi (0040): bo'sh joylar yig'iladi, bo'sh qator — toifasiz
// (null), 40 belgidan uzuni kesiladi (bazadagi check bilan bir xil).
function nshopToifa(v) {
  const t = String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, 40);
  return t || null;
}

function normalizeProduct(row) {
  return row && { ...row, price: Number(row.price) };
}

// Faqat balans — menyudagi Ncoin raqamini yangilash uchun. `/api/ncoin/me`
// butun tranzaksiya tarixini qaytaradi va har bir amaldan keyin uni
// tortib olish isrof bo'lardi; bu yerda bitta yengil so'rov.
app.get("/api/ncoin/me/balance", auth, async (req, res) => {
  try {
    res.json({ balance: await getBalance(db, req.user.id) });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/me/balance");
  }
});

app.get("/api/ncoin/me", auth, async (req, res) => {
  try {
    const balance = await getBalance(db, req.user.id);
    const statsR = await db.query(
      `select
         coalesce(sum(amount) filter (where amount > 0), 0)::float as earned,
         coalesce(-sum(amount) filter (where amount < 0), 0)::float as spent,
         count(*) filter (where reason = 'purchase') as purchase_count
       from ncoin_transactions where user_id = $1`,
      [req.user.id],
    );
    // `detail` — tranzaksiya nimaga tegishli ekani (mahsulot nomi /
    // vazifa nomi / loyiha + post-stories raqami) — xodimning o'z
    // tarixida "nimaga sarflandi" va "qaysi ish uchun berildi" aniq
    // ko'rinishi uchun. `reference_id` format: mahsulot/vazifa uchun
    // oddiy uuid, check uchun `${cycleId}:${type}:${seq}`.
    const txR = await db.query(
      `select t.amount, t.reason, t.reference_type, t.created_at,
              p.name as product_name, p.image_url as product_image_url,
              tk.title as task_title,
              pr.label as project_label,
              split_part(t.reference_id, ':', 2) as check_type,
              split_part(t.reference_id, ':', 3) as check_seq,
              pr2.label as bonus_project_label
       from ncoin_transactions t
       left join ncoin_products p on p.id::text = t.reference_id and t.reference_type = 'product'
       left join tasks tk on tk.id::text = t.reference_id and t.reference_type = 'task'
       left join project_cycles pc on pc.id::text = split_part(t.reference_id, ':', 1) and t.reference_type = 'check'
       left join projects pr on pr.id = pc.project_id
       left join project_cycles pc2 on pc2.id::text = t.reference_id and t.reference_type = 'cycle'
       left join projects pr2 on pr2.id = pc2.project_id
       where t.user_id = $1 order by t.created_at desc limit 50`,
      [req.user.id],
    );
    const unseenR = await db.query(
      `select exists(
         select 1 from ncoin_transactions t
         where t.user_id = $1 and t.amount > 0
           and t.created_at > coalesce((select ncoin_seen_at from users where id = $1), '-infinity')
       ) as has_unseen`,
      [req.user.id],
    );
    res.json({
      ok: true,
      balance,
      earned: Number(statsR.rows[0].earned),
      spent: Number(statsR.rows[0].spent),
      purchaseCount: Number(statsR.rows[0].purchase_count),
      hasUnseen: unseenR.rows[0].has_unseen,
      transactions: txR.rows.map((row) => {
        let detail = null;
        if (row.reference_type === "product") detail = row.product_name;
        else if (row.reference_type === "task") detail = row.task_title;
        else if (row.reference_type === "check" && row.project_label) {
          detail = `${row.project_label} — ${row.check_type === "k" ? "Post" : "Stories"} #${row.check_seq}`;
        } else if (row.reference_type === "cycle" && row.bonus_project_label) {
          detail = row.bonus_project_label;
        }
        return {
          amount: Number(row.amount),
          reason: row.reason,
          referenceType: row.reference_type,
          productName: row.product_name,
          productImageUrl: row.product_image_url,
          detail,
          at: row.created_at,
        };
      }),
    });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/me");
  }
});

// Xodim "Ncoin tarixi"ni ochganda chaqiriladi — shu vaqtgacha bo'lgan
// barcha tranzaksiyalar "ko'rilgan" deb belgilanadi, Profildagi "yangi"
// nuqta shundan keyin faqat YANGI tranzaksiya kelsa qayta chiqadi.
app.post("/api/ncoin/ack", auth, async (req, res) => {
  try {
    await db.query(`update users set ncoin_seen_at = now() where id = $1`, [req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/ncoin/ack");
  }
});

app.get("/api/ncoin/products", auth, async (req, res) => {
  try {
    const r = await db.query(
      `select id, name, description, price, stock, image_url, category from ncoin_products
       where is_visible = true and is_archived = false order by price asc, name asc`,
    );
    res.json({ ok: true, products: r.rows.map(normalizeProduct) });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/products");
  }
});

app.post("/api/ncoin/purchase", auth, async (req, res) => {
  try {
    const { productId } = req.body;
    if (!productId) return res.status(400).json({ error: "productId kerak" });

    const result = await db.withTransaction(async (client) => {
      const prR = await client.query(
        `select * from ncoin_products where id = $1 for update`,
        [productId],
      );
      const product = normalizeProduct(prR.rows[0]);
      if (!product || !product.is_visible) {
        throw Object.assign(new Error("Mahsulot topilmadi"), { status: 404 });
      }
      if (product.stock <= 0) {
        throw Object.assign(new Error("Mahsulot tugagan"), { status: 400 });
      }
      const balR = await client.query(
        `select coalesce(sum(amount), 0)::float as balance from ncoin_transactions where user_id = $1`,
        [req.user.id],
      );
      const balance = balR.rows[0].balance;
      if (balance < product.price) {
        throw Object.assign(new Error("Balansingiz yetarli emas"), { status: 400 });
      }
      await client.query(`update ncoin_products set stock = stock - 1 where id = $1`, [productId]);
      await client.query(
        `insert into ncoin_transactions (user_id, amount, reason, reference_type, reference_id)
         values ($1, $2, 'purchase', 'product', $3)`,
        [req.user.id, -product.price, productId],
      );
      return { newBalance: balance - product.price, product };
    });

    const priceLabel = Number.isInteger(result.product.price)
      ? String(result.product.price)
      : result.product.price.toFixed(1);
    await notifyNcoinChange(
      db,
      req.user.id,
      -result.product.price,
      `Siz "${result.product.name}" uchun ${priceLabel} Ncoin sarfladingiz.`,
    ).catch((e) => console.error("Ncoin bildirishnomasi xatosi:", e.message));

    res.json({
      ok: true,
      balance: result.newBalance,
      product: { id: result.product.id, name: result.product.name },
    });
  } catch (e) {
    // Bu yerda ataylab ikki xil: `e.status` qo'yilgan xatolar — bu
    // biznes qoidalari ("qoldiq yetarli emas", "balans yetmaydi"), ular
    // foydalanuvchiga ko'rsatilishi kerak. Qolgani — kutilmagan xato.
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    serverError(res, e, "POST /api/ncoin/purchase");
  }
});

app.get("/api/ncoin/admin/products", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const includeArchived = req.query.includeArchived === "1";
    const r = await db.query(
      `select p.*,
              (select count(*) from ncoin_transactions t
                where t.reason = 'purchase' and t.reference_type = 'product' and t.reference_id = p.id::text) as sold_count
       from ncoin_products p
       ${includeArchived ? "" : "where p.is_archived = false"}
       order by p.created_at asc`,
    );
    // «Bu oy sotildi» (D28, 2026-11-12): shu kalendar oyda (Toshkent).
    const oyda = {};
    const oyR = await db.query(
      `select reference_id as pid, count(*)::int as n from ncoin_transactions
        where reason = 'purchase' and reference_type = 'product'
          and to_char(created_at at time zone 'Asia/Tashkent', 'YYYY-MM') = to_char(now() at time zone 'Asia/Tashkent', 'YYYY-MM')
        group by reference_id`,
    );
    oyR.rows.forEach((x) => (oyda[x.pid] = x.n));
    res.json({
      ok: true,
      products: r.rows.map((row) => ({
        ...normalizeProduct(row),
        sold_count: Number(row.sold_count),
        sold_month: oyda[row.id] || 0,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/admin/products");
  }
});

// Mahsulot rasmini Vercel Blob'ga yuklaydi va ochiq URL qaytaradi —
// mahsulot yaratish/tahrirlash formasidan mustaqil ishlaydi (yangi
// mahsulot hali bazada yo'q bo'lsa ham rasm avval yuklanadi), qaytgan
// URL keyin oddiy `imageUrl` maydoni sifatida create/PATCH so'roviga
// qo'shiladi. Rasm base64 (data URL) ko'rinishida JSON body ichida
// keladi — alohida multipart middleware (masalan multer) qo'shmaslik
// uchun, mavjud express.json() bilan bir xil yo'l ishlatiladi.
app.post("/api/ncoin/admin/upload-image", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const dataUrl = req.body.imageBase64;
    if (!dataUrl || typeof dataUrl !== "string") return res.status(400).json({ error: "Rasm kerak" });
    const match = dataUrl.match(/^data:(image\/(png|jpeg|jpg|webp|gif));base64,(.+)$/);
    if (!match) return res.status(400).json({ error: "Faqat PNG/JPEG/WEBP/GIF rasm qabul qilinadi" });
    const [, mimeType, ext, base64Data] = match;
    const buffer = Buffer.from(base64Data, "base64");
    const MAX_BYTES = 4 * 1024 * 1024;
    if (buffer.length > MAX_BYTES) return res.status(400).json({ error: "Rasm hajmi 4MB dan oshmasligi kerak" });
    const filename = `nshop/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext === "jpeg" ? "jpg" : ext}`;
    const blob = await blobPut(filename, buffer, { access: "public", contentType: mimeType });
    res.json({ ok: true, url: blob.url });
  } catch (e) {
    serverError(res, e, "POST /api/ncoin/admin/upload-image");
  }
});

app.post("/api/ncoin/admin/products", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ error: "Mahsulot nomi kerak" });
    const description = req.body.description ? String(req.body.description).trim() : null;
    const price = Math.max(0, parseFloat(req.body.price) || 0);
    const stock = Math.max(0, parseInt(req.body.stock, 10) || 0);
    const isVisible = req.body.isVisible !== false;
    const imageUrl = req.body.imageUrl ? String(req.body.imageUrl).trim() : null;
    const category = nshopToifa(req.body.category);
    const r = await db.query(
      `insert into ncoin_products (name, description, price, stock, stock_capacity, is_visible, image_url, category)
       values ($1,$2,$3,$4,$4,$5,$6,$7) returning *`,
      [name, description, price, stock, isVisible, imageUrl, category],
    );
    res.json({ ok: true, product: normalizeProduct(r.rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Shu nomli mahsulot allaqachon bor" });
    serverError(res, e, "POST /api/ncoin/admin/products");
  }
});

app.patch("/api/ncoin/admin/products/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const sets = [];
    const values = [];
    const fieldMap = { name: "name", description: "description", price: "price", stock: "stock", isVisible: "is_visible", isArchived: "is_archived", imageUrl: "image_url", category: "category" };
    if (typeof req.body.category !== "undefined") req.body.category = nshopToifa(req.body.category);
    let stockPlaceholder = null;
    Object.entries(fieldMap).forEach(([bodyKey, col]) => {
      if (typeof req.body[bodyKey] === "undefined") return;
      values.push(req.body[bodyKey]);
      sets.push(`${col} = $${values.length}`);
      if (bodyKey === "stock") stockPlaceholder = values.length;
    });
    if (!sets.length) return res.status(400).json({ error: "O'zgartiriladigan maydon yo'q" });
    // `stock` qo'lda oshirilsa ("to'liq zaxira"ni yangilash uchun) yoki
    // "Qoldiq qo'shish" orqali to'ldirilsa — `stock_capacity` (progress-bar
    // uchun "to'liq" chegara) ham shunga ko'tariladi. Faqat XARID kamaytirsa
    // (`/api/ncoin/purchase`) `stock_capacity`ga tegilmaydi — bar shunga
    // nisbatan pasayadi.
    if (stockPlaceholder) {
      sets.push(`stock_capacity = greatest(stock_capacity, $${stockPlaceholder})`);
    }
    values.push(req.params.id);
    const r = await db.query(
      `update ncoin_products set ${sets.join(", ")} where id = $${values.length} returning *`,
      values,
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Mahsulot topilmadi" });
    res.json({ ok: true, product: normalizeProduct(r.rows[0]) });
  } catch (e) {
    serverError(res, e, "PATCH /api/ncoin/admin/products/:id");
  }
});

app.delete("/api/ncoin/admin/products/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const usedR = await db.query(
      `select 1 from ncoin_transactions where reference_type = 'product' and reference_id = $1 limit 1`,
      [req.params.id],
    );
    if (usedR.rows.length) {
      return res.status(400).json({ error: "Bu mahsulot xarid qilingan — o'chirib bo'lmaydi, arxivlang" });
    }
    const r = await db.query(`delete from ncoin_products where id = $1 returning id`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: "Mahsulot topilmadi" });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/ncoin/admin/products/:id");
  }
});

app.get("/api/ncoin/admin/purchases", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const limit = Math.min(100, parseInt(req.query.limit, 10) || 100);
    const r = await db.query(
      `select t.created_at, t.amount,
              coalesce(nullif(trim(concat(u.first_name,' ',u.last_name)), ''), u.username) as user_name,
              p.name as product_name
       from ncoin_transactions t
       join users u on u.id = t.user_id
       left join ncoin_products p on p.id::text = t.reference_id and t.reference_type = 'product'
       where t.reason = 'purchase'
       order by t.created_at desc
       limit $1`,
      [limit],
    );
    res.json({ ok: true, purchases: r.rows.map((row) => ({ ...row, amount: Number(row.amount) })) });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/admin/purchases");
  }
});

// NShop boshqaruvi paneli — statistika kartochkalari + "e'tibor talab
// qiladi" ro'yxati (kam qoldiq: to'liq zaxiraning 25% yoki undan kami,
// arxivlanmagan mahsulotlar orasidan) + "bu oy sotildi" (Toshkent oyi).
// Ncoin harakatlari ro'yxati — "kim, qachon, nima uchun, qancha".
// `reference_id` turga qarab boshqa jadvalga ishora qiladi (mahsulot,
// vazifa, davr+post raqami, davr), shuning uchun nomni chiqarish uchun
// hammasi left join qilinadi. Bitta joyda saqlanadi, chunki uni ham
// NShop paneli (oxirgi 6 ta), ham to'liq tarix ishlatadi — ikkalasida
// yozuv AYNAN bir xil ko'rinishi kerak.
const NCOIN_ACTIVITY_SQL = `
  select t.created_at, t.amount, t.reason, t.reference_type,
         u.username,
         coalesce(nullif(trim(concat(u.first_name,' ',u.last_name)), ''), u.username) as user_name,
         p.name as product_name,
         tk.title as task_title,
         pr.label as project_label,
         split_part(t.reference_id, ':', 2) as check_type,
         split_part(t.reference_id, ':', 3) as check_seq,
         pr2.label as bonus_project_label
    from ncoin_transactions t
    join users u on u.id = t.user_id
    left join ncoin_products p on p.id::text = t.reference_id and t.reference_type = 'product'
    left join tasks tk on tk.id::text = t.reference_id and t.reference_type = 'task'
    left join project_cycles pc on pc.id::text = split_part(t.reference_id, ':', 1) and t.reference_type = 'check'
    left join projects pr on pr.id = pc.project_id
    left join project_cycles pc2 on pc2.id::text = t.reference_id and t.reference_type = 'cycle'
    left join projects pr2 on pr2.id = pc2.project_id
`;
function shapeNcoinActivityRow(row) {
  let detail = row.product_name;
  if (row.reference_type === "task") detail = row.task_title;
  else if (row.reference_type === "check" && row.project_label) {
    detail = `${row.project_label} — ${row.check_type === "k" ? "Post" : "Stories"} #${row.check_seq}`;
  } else if (row.reference_type === "cycle" && row.bonus_project_label) {
    detail = row.bonus_project_label;
  }
  return {
    createdAt: row.created_at,
    amount: Number(row.amount),
    reason: row.reason,
    username: row.username,
    userName: row.user_name,
    detail,
  };
}

// To'liq Ncoin tarixi (admin) — hamma xodimlar bo'yicha, sahifalab.
// NShop panelidagi "Oxirgi harakatlar" faqat oxirgi 6 tasini
// ko'rsatadi; bu yerda butun tarix, filtr bilan ochiladi.
app.get("/api/ncoin/admin/history", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const type = ["earned", "spent"].includes(req.query.type) ? req.query.type : "all";
    const username = String(req.query.username || "").toLowerCase().replace("@", "").trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const where = [];
    const values = [];
    if (type === "earned") where.push("t.amount > 0");
    else if (type === "spent") where.push("t.amount < 0");
    if (username) {
      values.push(username);
      where.push(`u.username = $${values.length}`);
    }
    const whereSql = where.length ? ` where ${where.join(" and ")}` : "";

    const rowsR = await db.query(
      `${NCOIN_ACTIVITY_SQL}${whereSql} order by t.created_at desc limit ${limit} offset ${offset}`,
      values,
    );
    // Jami — filtr bo'yicha, lekin sahifadan qat'i nazar: foydalanuvchi
    // "yana yuklash"ni bosmasdan ham umumiy manzarani ko'rishi kerak.
    const sumR = await db.query(
      `select count(*)::int as total,
              coalesce(sum(t.amount) filter (where t.amount > 0), 0)::float as earned,
              coalesce(-sum(t.amount) filter (where t.amount < 0), 0)::float as spent
         from ncoin_transactions t
         join users u on u.id = t.user_id${whereSql}`,
      values,
    );
    res.json({
      transactions: rowsR.rows.map(shapeNcoinActivityRow),
      total: sumR.rows[0].total,
      earned: Number(sumR.rows[0].earned),
      spent: Number(sumR.rows[0].spent),
      hasMore: offset + rowsR.rows.length < sumR.rows[0].total,
    });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/admin/history");
  }
});

app.get("/api/ncoin/admin/nshop-stats", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const month = todayTashkent().slice(0, 7);
    const totalsR = await db.query(
      `select count(*) as product_count,
              count(*) filter (where is_visible) as visible_count,
              coalesce(sum(stock), 0) as total_stock,
              coalesce(sum(stock_capacity), 0) as total_capacity,
              count(*) filter (where stock_capacity > 0 and stock <= stock_capacity * 0.25) as low_stock_count
       from ncoin_products where is_archived = false`,
    );
    const soldR = await db.query(
      `select count(*) as sold_count, coalesce(-sum(amount), 0)::float as revenue
       from ncoin_transactions
       where reason = 'purchase' and to_char(created_at at time zone 'Asia/Tashkent', 'YYYY-MM') = $1`,
      [month],
    );
    const lowStockR = await db.query(
      `select p.id, p.name, p.stock, p.stock_capacity, p.is_visible,
              (select count(*) from ncoin_transactions t
                where t.reason = 'purchase' and t.reference_type = 'product' and t.reference_id = p.id::text
                  and t.created_at > now() - interval '7 days') as weekly_sales
       from ncoin_products p
       where p.is_archived = false and p.stock_capacity > 0 and p.stock <= p.stock_capacity * 0.25
       order by p.stock asc limit 6`,
    );
    // Faqat xaridlar emas — xodim coin ISHLAB TOPGANDA (vazifa, post/
    // stories, loyiha bonusi, admin qo'lda qo'shgani) ham shu ro'yxatda
    // ko'rinadi, xuddi /api/ncoin/me'dagi bilan bir xil `detail`
    // aniqlash mantig'i (mahsulot/vazifa/loyiha+post# nomi) qo'llaniladi,
    // faqat bitta userga emas — HAMMA xodimlar bo'yicha.
    const recentR = await db.query(
      `${NCOIN_ACTIVITY_SQL} order by t.created_at desc limit 6`,
    );
    // Xodimlar Ncoin reytingi — kim qancha ishlab topgan/sarflagan,
    // eng ko'p ishlab topgandan boshlab (jamoa faolligini bir qarashda
    // ko'rish uchun).
    //
    // Adminlar ham kiradi. Avval ular chiqarib tashlangan edi ("ishlab
    // topish auditoriyasi emas" degan mulohaza bilan), lekin endi ular
    // ham coin oladi: vazifa biriktirgani uchun bonus, loyihada SMM
    // roli bo'lsa post/stories uchun. Ularni yashirish jadvalni
    // noto'g'ri qilardi — berilgan coinlarning bir qismi hech qayerda
    // ko'rinmasdi va jami hisobga kelmasdi.
    const employeesR = await db.query(
      `select u.username, u.first_name, u.last_name, u.job_title,
              coalesce(sum(t.amount) filter (where t.amount > 0), 0)::float as earned,
              coalesce(-sum(t.amount) filter (where t.amount < 0), 0)::float as spent,
              coalesce(sum(t.amount), 0)::float as balance
       from users u
       left join ncoin_transactions t on t.user_id = u.id
       where u.is_active = true
       group by u.id, u.username, u.first_name, u.last_name, u.job_title
       order by earned desc, u.username asc`,
    );
    res.json({
      ok: true,
      productCount: Number(totalsR.rows[0].product_count),
      visibleCount: Number(totalsR.rows[0].visible_count),
      totalStock: Number(totalsR.rows[0].total_stock),
      totalCapacity: Number(totalsR.rows[0].total_capacity),
      lowStockCount: Number(totalsR.rows[0].low_stock_count),
      soldThisMonth: Number(soldR.rows[0].sold_count),
      revenueThisMonth: Number(soldR.rows[0].revenue),
      lowStock: lowStockR.rows.map((row) => ({
        id: row.id,
        name: row.name,
        stock: row.stock,
        capacity: row.stock_capacity,
        isVisible: row.is_visible,
        weeklySales: Number(row.weekly_sales),
      })),
      recentActivity: recentR.rows.map(shapeNcoinActivityRow),
      employees: employeesR.rows.map((row) => ({
        username: row.username,
        name: row.first_name ? `${row.first_name} ${row.last_name || ""}`.trim() : row.username,
        jobTitle: row.job_title,
        earned: Number(row.earned),
        spent: Number(row.spent),
        balance: Number(row.balance),
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/ncoin/admin/nshop-stats");
  }
});

// Admin o'z profilidan boshqa xodimga qo'lda Ncoin qo'shishi/ayirishi
// (masalan mukofot yoki xato tuzatish uchun) — natija oddiy
// "admin_adjustment" ledger yozuvi, xuddi avvalgi bir martalik
// skriptlar bilan qilingani kabi, endi doimiy UI orqali.
app.post("/api/ncoin/admin/adjust", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const username = String(req.body.username || "")
      .toLowerCase()
      .replace("@", "")
      .trim();
    const amount = Number(req.body.amount);
    const note = String(req.body.note || "").trim().slice(0, 300);
    if (!username) return res.status(400).json({ error: "Xodim tanlanmagan" });
    if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: "Miqdor noto'g'ri" });
    const ur = await db.query(
      `select id, first_name, last_name, username from users where username = $1 and is_active = true`,
      [username],
    );
    if (!ur.rows[0]) return res.status(404).json({ error: "Xodim topilmadi" });
    const user = ur.rows[0];
    await awardNcoin(db, { userId: user.id, amount, reason: "admin_adjustment" });
    const baseText =
      amount > 0
        ? `Admin tomonidan balansingizga ${amount} Ncoin qo'shildi.`
        : `Admin tomonidan balansingizdan ${Math.abs(amount)} Ncoin ayirildi.`;
    await notifyNcoinChange(db, user.id, amount, note ? `${baseText}\n${note}` : baseText).catch((e) =>
      console.error("Ncoin bildirishnomasi xatosi:", e.message),
    );
    const name = user.first_name ? `${user.first_name} ${user.last_name || ""}`.trim() : user.username;
    res.json({ ok: true, name, amount });
  } catch (e) {
    serverError(res, e, "POST /api/ncoin/admin/adjust");
  }
});

// ── TAGLAR ─────────────────────────────────────────────────────────
app.get("/api/tags", auth, async (req, res) => {
  try {
    // `color` (0039) to_jsonb orqali — ustun hali yo'q bo'lsa null.
    const r = await db.query(`select id, name, to_jsonb(tags)->>'color' as color from tags order by name`);
    res.json({ tags: r.rows });
  } catch (e) {
    serverError(res, e, "GET /api/tags");
  }
});

// Teg rangi — faqat admin (D05 qarori, 2026-11-12). null — avvalgi qoida.
app.patch("/api/tags/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const c = req.body.color == null || req.body.color === "" ? null : String(req.body.color);
    if (c !== null && !/^[0-9]$/.test(c)) return res.status(400).json({ error: "Noto'g'ri rang" });
    const r = await db.query(`update tags set color = $1 where id = $2 returning id, name, color`, [c, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: "Teg topilmadi" });
    res.json({ ok: true, tag: r.rows[0] });
  } catch (e) {
    serverError(res, e, "PATCH /api/tags/:id", req);
  }
});

app.post("/api/tags", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const name = (req.body.name || "").trim();
    if (!name) return res.status(400).json({ error: "Tag nomi kerak" });
    const ins = await db
      .query(`insert into tags (name) values ($1) returning id, name`, [name])
      .catch((e) => {
        if (e.code === "23505") return null; // unique violation — allaqachon mavjud
        throw e;
      });
    if (!ins) {
      const existing = await db.query(`select id, name from tags where name = $1`, [name]);
      return res.status(409).json({ error: "Bunday tag allaqachon mavjud", tag: existing.rows[0] });
    }
    res.json({ ok: true, tag: ins.rows[0] });
  } catch (e) {
    serverError(res, e, "POST /api/tags");
  }
});

// ── LOYIHA SHABLONLARI ("Yangi loyiha" modalidagi "Shablondan") ────
app.get("/api/project-templates", auth, async (req, res) => {
  try {
    const r = await db.query(
      `select id, name, posts_target, stories_target from project_templates order by name`,
    );
    res.json({
      templates: r.rows.map((row) => ({
        id: row.id,
        name: row.name,
        postsTarget: row.posts_target,
        storiesTarget: row.stories_target,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/project-templates");
  }
});

app.post("/api/project-templates", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const name = (req.body.name || "").trim();
    const postsTarget = parseInt(req.body.postsTarget);
    const storiesTarget = parseInt(req.body.storiesTarget);
    if (!name) return res.status(400).json({ error: "Shablon nomi kerak" });
    if (!Number.isFinite(postsTarget) || postsTarget < 0 || !Number.isFinite(storiesTarget) || storiesTarget < 0) {
      return res.status(400).json({ error: "Post/stories soni noto'g'ri" });
    }
    const ins = await db
      .query(
        `insert into project_templates (name, posts_target, stories_target, created_by)
         values ($1,$2,$3,$4) returning id, name, posts_target, stories_target`,
        [name, postsTarget, storiesTarget, req.user.id],
      )
      .catch((e) => {
        if (e.code === "23505") return null;
        throw e;
      });
    if (!ins) return res.status(409).json({ error: "Bunday nomdagi shablon allaqachon mavjud" });
    const row = ins.rows[0];
    res.json({
      ok: true,
      template: { id: row.id, name: row.name, postsTarget: row.posts_target, storiesTarget: row.stories_target },
    });
  } catch (e) {
    serverError(res, e, "POST /api/project-templates");
  }
});

app.delete("/api/project-templates/:id", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    await db.query(`delete from project_templates where id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/project-templates/:id");
  }
});

// ── VAZIFA ACTIVITY / IZOHLAR ─────────────────────────────────────
// Vazifani ko'rish huquqi bilan bir xil: admin yoki shu vazifaning
// o'ziga biriktirilgan xodimi.
// Izoh QOLDIRISH huquqi — faqat admin yoki vazifaning o'z mas'uli
// (ko'rish huquqidan mustaqil: hamma ko'radi, lekin hamma yozolmaydi —
// aks holda aloqasi yo'q xodimlar bir-birining vazifalariga izoh
// yozib chiqishi mumkin bo'lib qolardi).
async function canCommentOnTask(req, taskId) {
  const r = await db.query(
    `select exists (select 1 from task_assignees ta where ta.task_id = t.id and ta.user_id = $2) as mine
       from tasks t where t.id = $1`,
    [taskId, req.user.id],
  );
  if (!r.rows[0]) return { ok: false, status: 404, error: "Vazifa topilmadi" };
  if (isAdminRole(req.user.role) || r.rows[0].mine) return { ok: true };
  return { ok: false, status: 403, error: "Bu vazifaga izoh qoldira olmaysiz" };
}

// Izoh/tarixni KO'RISH — Vazifalar bo'limidagi barcha o'zgarishlar
// hammaga ko'rinishi kerak degan talab bo'yicha, har qanday autentifikatsiya
// qilingan foydalanuvchiga ochiq (faqat vazifa mavjudligi tekshiriladi).
app.get("/api/tasks/:id/activity", auth, async (req, res) => {
  try {
    const exists = await db.query(`select 1 from tasks where id = $1`, [req.params.id]);
    if (!exists.rows[0]) return res.status(404).json({ error: "Vazifa topilmadi" });
    const r = await db.query(
      `select ta.id, ta.kind, ta.body, ta.detail, ta.created_at,
              u.username as actor_username, coalesce(u.full_name, u.username) as actor_name
       from task_activity ta
       left join users u on u.id = ta.actor_user_id
       where ta.task_id = $1
       order by ta.created_at asc`,
      [req.params.id],
    );
    res.json({
      activity: r.rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        body: row.body,
        detail: row.detail,
        createdAt: row.created_at,
        actorUsername: row.actor_username,
        actorName: row.actor_name,
      })),
    });
  } catch (e) {
    serverError(res, e, "GET /api/tasks/:id/activity");
  }
});

app.post("/api/tasks/:id/comments", auth, async (req, res) => {
  try {
    const access = await canCommentOnTask(req, req.params.id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Izoh matni kerak" });
    await logTaskActivity(req.params.id, req.user.id, "comment", { body: text });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "POST /api/tasks/:id/comments");
  }
});

// ── VAZIFA CHECKLIST — ko'rish ruxsati vazifaning o'zi bilan bir xil
// (admin yoki shu vazifaning mas'uli), izoh qoldirish bilan bir xil
// tekshiruv (canCommentOnTask) — band qo'shish/belgilash/o'chirish.
app.get("/api/tasks/:id/checklist", auth, async (req, res) => {
  try {
    const exists = await db.query(`select 1 from tasks where id = $1`, [req.params.id]);
    if (!exists.rows[0]) return res.status(404).json({ error: "Vazifa topilmadi" });
    const r = await db.query(
      `select id, text, done, position from task_checklist_items where task_id = $1 order by position asc, created_at asc`,
      [req.params.id],
    );
    res.json({ items: r.rows });
  } catch (e) {
    serverError(res, e, "GET /api/tasks/:id/checklist");
  }
});

app.post("/api/tasks/:id/checklist", auth, async (req, res) => {
  try {
    const access = await canCommentOnTask(req, req.params.id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "Band matni kerak" });
    const maxR = await db.query(`select coalesce(max(position), -1) as m from task_checklist_items where task_id = $1`, [
      req.params.id,
    ]);
    const r = await db.query(
      `insert into task_checklist_items (task_id, text, position) values ($1,$2,$3) returning id, text, done, position`,
      [req.params.id, text, maxR.rows[0].m + 1],
    );
    res.json({ ok: true, item: r.rows[0] });
  } catch (e) {
    serverError(res, e, "POST /api/tasks/:id/checklist");
  }
});

app.patch("/api/tasks/:id/checklist/:itemId", auth, async (req, res) => {
  try {
    const access = await canCommentOnTask(req, req.params.id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    const sets = [];
    const values = [];
    if (typeof req.body.done !== "undefined") {
      values.push(!!req.body.done);
      sets.push(`done = $${values.length}`);
    }
    if (typeof req.body.text !== "undefined") {
      const text = String(req.body.text).trim();
      if (!text) return res.status(400).json({ error: "Band matni kerak" });
      values.push(text);
      sets.push(`text = $${values.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: "O'zgartiriladigan maydon yo'q" });
    values.push(req.params.itemId, req.params.id);
    const r = await db.query(
      `update task_checklist_items set ${sets.join(", ")} where id = $${values.length - 1} and task_id = $${values.length} returning id, text, done, position`,
      values,
    );
    if (!r.rows[0]) return res.status(404).json({ error: "Band topilmadi" });
    res.json({ ok: true, item: r.rows[0] });
  } catch (e) {
    serverError(res, e, "PATCH /api/tasks/:id/checklist/:itemId");
  }
});

app.delete("/api/tasks/:id/checklist/:itemId", auth, async (req, res) => {
  try {
    const access = await canCommentOnTask(req, req.params.id);
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    await db.query(`delete from task_checklist_items where id = $1 and task_id = $2`, [req.params.itemId, req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, "DELETE /api/tasks/:id/checklist/:itemId");
  }
});

// ── DAVR ROLLOVER (kunlik cron uchun, lekin qo'lda ham chaqirilishi mumkin) ─
app.post("/api/cycles/rollover", async (req, res) => {
  const access = await resolveCronOrAdminCaller(req);
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  try {
    // Rejasiz loyihada davr tushunchasi yo'q — `ensureCurrentCycle`
    // chaqirilsa u birinchi davrni yaratib, loyihani darhol
    // "bajarilmagan reja" holatiga tushirardi.
    const projR = await db.query(`select * from projects where is_active = true and has_plan`);
    const events = [];
    for (const project of projR.rows) {
      const { cycle, closedNow } = await ensureCurrentCycle(db, project);
      for (const closed of closedNow) {
        events.push({ project: project.label, cycleIndex: closed.cycle_index, isDebt: closed.is_debt });
        const text = closed.is_debt
          ? `⚠️ <b>${escHtmlTg(project.label)}</b> — ${closed.cycle_index}-davr yakunlandi, lekin TO'LIQ bajarilmadi (qarz qoldi).`
          : `✅ <b>${escHtmlTg(project.label)}</b> — ${closed.cycle_index}-davr to'liq bajarilgan holda yakunlandi! 🎉`;
        const recipients = await resolveRecipients(db, "__system__", project.id);
        await Promise.allSettled(recipients.map((r) => sendMsg(db, r.chatId, text, { replyMarkup: appOpenButton() })));
      }
      if (closedNow.length > 0) {
        const newText = `🆕 <b>${escHtmlTg(project.label)}</b> — yangi davr boshlandi (${cycle.period_start} – ${cycle.period_end}).`;
        const recipients = await resolveRecipients(db, "__system__", project.id);
        await Promise.allSettled(recipients.map((r) => sendMsg(db, r.chatId, newText, { replyMarkup: appOpenButton() })));
      }
    }
    res.json({ ok: true, caller: access.caller, projectsChecked: projR.rows.length, events });
  } catch (e) {
    serverError(res, e, "POST /api/cycles/rollover");
  }
});

// ── PACING ESLATMASI (haftalik/davriy — eski /api/weekly-reminder o'rnini bosadi) ─
app.post("/api/reminder/run", async (req, res) => {
  const access = await resolveCronOrAdminCaller(req, { requireSuper: true });
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  try {
    const today = todayTashkent();
    // Haftalik "Kontent reja bo'yicha holat" xabari (loyihalar progressi,
    // shu haftaga rejalashtirilgan hajm) faqat DUSHANBA kuni yuboriladi —
    // bu haftaning umumiy hisoboti, har kuni takrorlanishi shart emas.
    // Pastdagi vazifa (muddat) eslatmalari esa alohida narsa — ular
    // har kuni davom etadi.
    const isMonday = new Date(today).getUTCDay() === 1;

    const perUser = {}; // username -> { chatId, stats: [] }

    if (isMonday) {
      const projR = await db.query(`select * from projects where is_active = true and has_plan`);
      const allUsersR = await db.query(
        `select id, username, role, telegram_chat_id from users where telegram_chat_id is not null and is_active`,
      );

      for (const project of projR.rows) {
        const summary = await getProjectCycleSummary(db, project);
        const cycle = summary.cycle;
        const remK = cycle.posts_target - summary.doneK;
        const remS = cycle.stories_target - summary.doneS;
        if (remK <= 0 && remS <= 0) continue; // bu loyiha to'liq — eslatma shart emas

        const daysLeft = Math.max(1, dayDiff(today, cycle.period_end) + 1);
        const weeksLeft = Math.max(1, Math.ceil(daysLeft / 7));
        const weekK = Math.ceil(Math.max(0, remK) / weeksLeft);
        const weekS = Math.ceil(Math.max(0, remS) / weeksLeft);
        const overallP = projectPct(summary.doneK, cycle.posts_target, summary.doneS, cycle.stories_target);

        const permR = await db.query(`select user_id from permissions where project_id = $1`, [project.id]);
        const allowedUserIds = new Set(permR.rows.map((r) => r.user_id));

        for (const u of allUsersR.rows) {
          const isAdm = u.role === "super_admin" || u.role === "admin";
          if (!isAdm && !allowedUserIds.has(u.id)) continue;
          if (!perUser[u.username]) perUser[u.username] = { chatId: u.telegram_chat_id, stats: [] };
          perUser[u.username].stats.push({
            label: project.label,
            remK,
            remS,
            weekK,
            weekS,
            overallP,
            periodEnd: cycle.period_end,
          });
        }
      }
    }

    // Vazifa "Tekshiruvda"ga o'tmaguncha (ya'ni backlog/todo/in_progress
    // holatida turar ekan) muddati YAQINLASHGANDA (2 kun qolganda),
    // bugun tugaganda yoki o'tib ketganda xodimga eslatma boradi —
    // tekshiruvga yuborilgach (yoki bajarilgan/bekor qilingan/
    // bajarilmagan deb belgilangach) xodimning qo'lidan chiqqan
    // hisoblanadi, shuning uchun ular bu ro'yxatga kirmaydi. Chastota
    // (har kuni yoki kamroq) shu endpoint qanchalik tez-tez
    // chaqirilishiga bog'liq — so'rov har chaqiriqda joriy holatni
    // qayta hisoblaydi, shuning uchun alohida "yuborilganmi" belgisi
    // kerak emas (har kuni chaqirilsa — kuniga bir marta boradi).
    const REMINDER_LEAD_DAYS = 2;
    const overdueR = await db.query(
      // Mas'ullar jadvali orqali — umumiy vazifada eslatma HAR BIR
      // biriktirilgan xodimga boradi, faqat birinchisiga emas.
      `select t.title, t.status, t.due_date, u.username, u.first_name, u.telegram_chat_id
       from tasks t
       join task_assignees ta on ta.task_id = t.id
       join users u on u.id = ta.user_id
       where t.status not in ('review','done','failed','cancelled') and t.due_date is not null
         and t.due_date <= $1 and u.telegram_chat_id is not null and u.is_active`,
      [addDays(today, REMINDER_LEAD_DAYS)],
    );
    const overdueByUser = {};
    overdueR.rows.forEach((row) => {
      (overdueByUser[row.username] ||= { chatId: row.telegram_chat_id, items: [] }).items.push(row);
    });

    const results = [];
    const sends = [];
    for (const [username, { chatId, stats }] of Object.entries(perUser)) {
      if (stats.length === 0) continue;
      const text = buildPacingMessage(stats);
      sends.push(
        sendMsg(db, chatId, text, { replyMarkup: appOpenButton() })
          .then(() => results.push({ username, status: "sent" }))
          .catch((e) => results.push({ username, status: "error", error: e.message })),
      );
    }
    for (const [username, { chatId, items }] of Object.entries(overdueByUser)) {
      const lines = items
        .map((it) => {
          const daysLeft = dayDiff(today, it.due_date); // musbat = hali oldinda, manfiy = o'tib ketgan
          if (daysLeft < 0)
            return `❗ <b>${escHtmlTg(it.title)}</b> — muddati (${it.due_date}) o'tib ketdi. Nima sababdan bajarilmadi? Vazifani yoping yoki uning holatini aniqlang.`;
          if (daysLeft === 0) return `📌 <b>${escHtmlTg(it.title)}</b> — bugun tugaydi. Iltimos, bajarib qo'ying.`;
          if (daysLeft === 1) return `⏰ <b>${escHtmlTg(it.title)}</b> — ertaga tugaydi.`;
          return `⏰ <b>${escHtmlTg(it.title)}</b> — muddatiga ${daysLeft} kun qoldi.`;
        })
        .join("\n");
      const name = items[0]?.first_name;
      const greeting = name ? `${name}, sizga` : "Sizga";
      const text = `📋 <b>${greeting} biriktirilgan vazifalar bo'yicha eslatma</b>\n─────────────────\n\n${lines}`;
      sends.push(
        sendMsg(db, chatId, text, { replyMarkup: appOpenButton("?tab=tasks") })
          .then(() => results.push({ username, status: "sent", kind: "task" }))
          .catch((e) => results.push({ username, status: "error", error: e.message, kind: "task" })),
      );
    }

    // Xodimning o'ziga yuqorida har kuni eslatma boradi — bundan tashqari,
    // vazifa 2 kun yoki undan ko'proq muddatidan o'tib ketgan bo'lsa,
    // adminlarga ALOHIDA xabar boradi (xodim bilan shaxsan — masalan
    // qo'ng'iroq qilib — bog'lanish uchun). Bot orqali haqiqiy qo'ng'iroq
    // qilib bo'lmaydi (Telegram Bot API buni qo'llab-quvvatlamaydi),
    // shuning uchun bu yerda odamni ogohlantirib, real qo'ng'iroqni admin
    // o'zi qiladi. Xuddi yuqoridagi kabi, har kuni qayta hisoblanadi —
    // vazifa hal bo'lmaguncha admin har kuni eslatib turiladi.
    const ESCALATE_OVERDUE_DAYS = 2;
    const escalated = overdueR.rows.filter((row) => dayDiff(today, row.due_date) <= -ESCALATE_OVERDUE_DAYS);
    if (escalated.length) {
      const adminR = await db.query(
        `select username, telegram_chat_id from users
         where role in ('admin','super_admin') and is_active and telegram_chat_id is not null`,
      );
      const escLines = escalated
        .map((row) => {
          const overdueDays = -dayDiff(today, row.due_date);
          const empName = row.first_name || row.username;
          return `📵 <b>${escHtmlTg(row.title)}</b> — ${empName} (@${row.username}), muddatidan ${overdueDays} kun o'tdi (${row.due_date}). Shaxsan bog'laning.`;
        })
        .join("\n");
      const adminText = `🚨 <b>E'tibor: ${escalated.length} ta vazifa 2+ kundan beri kechikmoqda</b>\n─────────────────\n\n${escLines}`;
      for (const admin of adminR.rows) {
        sends.push(
          sendMsg(db, admin.telegram_chat_id, adminText, { replyMarkup: appOpenButton("?tab=tasks") })
            .then(() => results.push({ username: admin.username, status: "sent", kind: "admin_escalation" }))
            .catch((e) => results.push({ username: admin.username, status: "error", error: e.message, kind: "admin_escalation" })),
        );
      }
    }

    await Promise.allSettled(sends);

    res.json({
      ok: true,
      caller: access.caller,
      total: results.length,
      sent: results.filter((r) => r.status === "sent").length,
      errors: results.filter((r) => r.status === "error").length,
      results,
    });
  } catch (e) {
    serverError(res, e, "POST /api/reminder/run");
  }
});

// ── TUG'ILGAN KUN ESLATMASI (2 kun oldin, Super Adminlarga) ──────────
// /api/reminder/run'dan farqli — bu HAR KUNI chaqirilishi shart (masalan
// /api/cycles/rollover kabi kunlik cron orqali), chunki "2 kun qoldi"
// aniq bitta kunga to'g'ri keladi — haftalik/kamroq chastota bilan
// chaqirilsa ba'zi tug'ilgan kunlar butunlay o'tkazib yuborilishi mumkin.
app.post("/api/birthdays/run", async (req, res) => {
  const access = await resolveCronOrAdminCaller(req, { requireSuper: true });
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  try {
    const target = addDays(todayTashkent(), 2);
    const targetMD = target.slice(5); // "MM-DD"
    const targetYear = parseInt(target.slice(0, 4), 10);

    const usersR = await db.query(
      `select first_name, last_name, username, birth_date from users
        where is_active and birth_date is not null and to_char(birth_date, 'MM-DD') = $1`,
      [targetMD],
    );
    if (usersR.rows.length === 0) {
      return res.json({ ok: true, caller: access.caller, birthdays: 0, total: 0, sent: 0 });
    }

    const lines = usersR.rows.map((u) => {
      const name = u.first_name ? `${u.first_name} ${u.last_name || ""}`.trim() : `@${u.username}`;
      const turning = targetYear - new Date(u.birth_date).getUTCFullYear();
      return `🎂 <b>${name}</b> (@${u.username}) — tug'ilgan kuni ${target}, shu kuni ${turning} yoshga to'ladi.`;
    });
    const text = `🎉 <b>Yaqinlashib kelayotgan tug'ilgan kun (2 kundan keyin)</b>\n─────────────────\n\n${lines.join("\n")}`;

    const adminsR = await db.query(
      `select telegram_chat_id from users where role = 'super_admin' and is_active and telegram_chat_id is not null`,
    );
    const results = [];
    await Promise.allSettled(
      adminsR.rows.map((a) =>
        sendMsg(db, a.telegram_chat_id, text)
          .then((r) => results.push({ chatId: a.telegram_chat_id, status: r.ok ? "sent" : "error" }))
          .catch((e) => results.push({ chatId: a.telegram_chat_id, status: "error", error: e.message })),
      ),
    );

    res.json({
      ok: true,
      caller: access.caller,
      birthdays: usersR.rows.length,
      total: results.length,
      sent: results.filter((r) => r.status === "sent").length,
      results,
    });
  } catch (e) {
    serverError(res, e, "POST /api/birthdays/run");
  }
});

// ── JAMOA GURUHIGA "BUGUNGI ISHLAR" (2026-11-25, egasi) ───────────────
// Har kuni 08:00 da (kunlik cron bilan) «Nasaf Digital | Team» guruhining
// «Muhokama» mavzusiga — muddati AYNAN BUGUN bo'lgan ochiq vazifalar,
// xodimlar bo'yicha. Kechikkanlar kirmaydi (egasi tanlovi), yakshanba
// yuborilmaydi, bugungi vazifa bo'lmasa — jim.
//
// Manzil hozircha shu yerda (TEAM_DIGEST_CHAT / TEAM_DIGEST_THREAD bilan
// almashtirsa bo'ladi). Guruhlar bo'limi qayta ko'rib chiqilganda u
// yerdagi sozlamaga ko'chiriladi.
const TEAM_DIGEST_CHAT = process.env.TEAM_DIGEST_CHAT || "-1003234932333";
const TEAM_DIGEST_THREAD = Number(process.env.TEAM_DIGEST_THREAD || 4);
// Sinov hisobi — real xodim emas, jamoa ro'yxatida chiqmasin.
const TEAM_DIGEST_SKIP = new Set(["nasafdigital_manager"]);

// Bugungi umumiy majlislar (2026-11-30, egasi): kalendarda «Hammasi»
// (is_team) deb belgilangan rejalar. Shaxsiy va bir necha kishilik
// rejalar guruhga CHIQMAYDI — ular shaxsiy bo'lishi mumkin.
async function teamDigestMajlislar(today) {
  const from = new Date(`${today}T00:00:00+05:00`);
  const to = new Date(from.getTime() + 86400000);
  const r = await db.query(
    `${EV_SELECT}
      where e.deleted_at is null and e.is_team = true
        and (
          (e.rrule is null and e.start_at < $2 and e.end_at > $1)
          or (e.rrule is not null and e.start_at < $2
              and (e.rrule_until is null or e.rrule_until > $1))
        )`,
    [from.toISOString(), to.toISOString()],
  );
  const excs = await evExceptions(r.rows.map((x) => x.id));
  const out = [];
  r.rows.forEach((row) => {
    expandOccurrences(row, from, to).forEach((occ) => {
      const exc = excs[`${row.id}|${occ.toISOString()}`];
      if (exc && exc.is_cancelled) return;
      out.push(shapeOccurrence(row, occ, { participants: [], owner: null, project: null, canEdit: false, exception: exc }));
    });
  });
  // Bitta nusxa boshqa kunga ko'chirilgan bo'lsa — bugungisi emas.
  const bugungi = out.filter((x) => new Date(x.start) < to && new Date(x.end) > from);
  bugungi.sort((a, b) => (a.all_day === b.all_day ? (a.start < b.start ? -1 : 1) : a.all_day ? -1 : 1));
  return bugungi;
}
function tgSoatTashkent(iso) {
  const d = new Date(new Date(iso).getTime() + 5 * 60 * 60 * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

async function teamDigestMatn(today) {
  const majlislar = await teamDigestMajlislar(today);
  const r = await db.query(
    `select t.id, t.title, t.due_time, p.label as project,
            u.username, u.first_name, u.last_name, ast.full_name as staff_name
       from tasks t
       left join projects p on p.id = t.project_id
       left join task_assignees ta on ta.task_id = t.id
       left join users u on u.id = ta.user_id
       left join staff ast on ast.id = t.assignee_staff_id
      where t.due_date = $1
        and t.status not in ('review', 'done', 'failed', 'cancelled')
      order by t.due_time nulls last, t.created_at`,
    [today],
  );
  // vazifa -> mas'ullar; xodim -> vazifalar (bir vazifa bir nechta
  // mas'ulda bo'lsa, har birining ro'yxatida chiqadi).
  const odamlar = new Map();
  const korildi = new Set();
  for (const x of r.rows) {
    if (x.username && TEAM_DIGEST_SKIP.has(x.username)) continue;
    // Eski usul: mas'ul `staff` jadvalidagi xodim (Telegram'siz).
    const kalit = x.username || (x.staff_name ? "staff:" + x.staff_name : "");
    if (!odamlar.has(kalit)) {
      const ism = x.username
        ? [x.first_name, x.last_name ? x.last_name.slice(0, 1) + "." : ""].filter(Boolean).join(" ") || "@" + x.username
        : x.staff_name || "Mas'ulsiz";
      odamlar.set(kalit, { ism, vazifalar: [] });
    }
    odamlar.get(kalit).vazifalar.push(x);
    korildi.add(x.id);
  }
  if (!korildi.size && !majlislar.length) return null;

  // Mas'ulsizlar oxirida, qolganlar ism bo'yicha.
  const tartib = [...odamlar.entries()].sort(([a, x], [b, y]) =>
    !a ? 1 : !b ? -1 : x.ism.localeCompare(y.ism),
  );
  const qatorlar = [];
  for (const [, o] of tartib) {
    qatorlar.push(`\n👤 <b>${escHtmlTg(o.ism)}</b> — ${o.vazifalar.length} ta`);
    for (const v of o.vazifalar) {
      const soat = v.due_time ? String(v.due_time).slice(0, 5) : "";
      const qism = [v.project, soat].filter(Boolean).map(escHtmlTg).join(" · ");
      qatorlar.push(` • ${escHtmlTg(v.title.slice(0, 120))}${qism ? ` <i>(${qism})</i>` : ""}`);
    }
  }
  // Majlislar tepada — vaqtga bog'liq, hammaga tegishli.
  const majlisQator = majlislar.map((m) => {
    const vaqt = m.all_day ? "Kun bo'yi" : `${tgSoatTashkent(m.start)}–${tgSoatTashkent(m.end)}`;
    const joy = m.place ? ` · 📍 ${escHtmlTg(m.place)}` : "";
    return ` • <b>${vaqt}</b> — ${escHtmlTg(String(m.title).slice(0, 120))}${joy}`;
  });
  const bloklar = [];
  if (majlisQator.length) bloklar.push(`\n📅 <b>Majlislar</b>\n` + majlisQator.join("\n"));
  if (qatorlar.length) bloklar.push(qatorlar.join("\n"));
  const jami = [
    majlislar.length ? `${majlislar.length} ta majlis` : "",
    korildi.size ? `${korildi.size} ta vazifa` : "",
  ].filter(Boolean).join(" · ");
  let matn =
    `📋 <b>Bugungi ishlar — ${tgSanaKorinish(today)}</b>\n` +
    bloklar.join("\n") +
    `\n\nJami: ${jami} · Ilovada: Kalendar, Vazifalar`;
  // Telegram chegarasi 4096 — juda uzun kunda ro'yxat qisqartiriladi.
  if (matn.length > 3900) matn = matn.slice(0, 3850).replace(/\n[^\n]*$/, "") + "\n…\n\nTo'liq ro'yxat — ilovada.";
  return matn;
}

app.post("/api/team-digest/run", async (req, res) => {
  const access = await resolveCronOrAdminCaller(req, { requireSuper: true });
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  try {
    const today = todayTashkent();
    // ?force=1 — qo'lda sinash uchun (yakshanba va "bugun yuborilgan"
    // tekshiruvini chetlab o'tadi). Faqat super admin / cron.
    const force = req.query.force === "1";
    if (!force && new Date(today).getUTCDay() === 0) return res.json({ ok: true, skipped: "yakshanba" });
    // Cron ikki marta ishlab qolsa — bir kunda bitta xabar.
    if (!force) {
      const s = await db.query(`select value #>> '{}' as d from app_settings where key = 'team_digest_last'`);
      if (s.rows[0] && s.rows[0].d === today) return res.json({ ok: true, skipped: "bugun yuborilgan" });
    }
    const matn = await teamDigestMatn(today);
    if (!matn) return res.json({ ok: true, skipped: "bugun vazifa ham, majlis ham yo'q" });
    const yuborildi = await tgReply(TEAM_DIGEST_CHAT, matn, { threadId: TEAM_DIGEST_THREAD });
    if (!yuborildi) return res.status(502).json({ ok: false, error: "Telegram xabarni qabul qilmadi" });
    await db.query(
      `insert into app_settings (key, value, updated_at) values ('team_digest_last', to_jsonb($1::text), now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [today],
    );
    res.json({ ok: true, sent: true });
  } catch (e) {
    serverError(res, e, "POST /api/team-digest/run", req);
  }
});

// ── KUNLIK CRON (Vercel Cron Jobs) ────────────────────────────────────
// Ilgari alohida `api/cron-daily.js` Vercel funksiyasi edi — bitta
// Express ilovaga ko'chirildi, chunki Vercel'da `api/[...path].js`
// catch-all funksiyasi ko'p segmentli yo'llarni (masalan
// `/api/users/directory`, `/api/tasks/:id`) noto'g'ri ishlatgani
// aniqlandi (2026-09-11, real xodimlar buni sezgan). Endi HAMMA
// `/api/*` so'rovi bitta funksiyaga (`api/index.js`) yo'naltiriladi
// (vercel.json'dagi rewrite orqali) — ikkinchi, alohida funksiya
// umuman yo'q, shuning uchun bu turdagi nomuvofiqlik endi mumkin emas.
// Vercel Cron o'zi GET so'rov yuboradi va (CRON_SECRET mavjud bo'lsa)
// "Authorization: Bearer <secret>" header'ini avtomatik qo'shadi —
// qo'lda tekshirish uchun eski "X-Cron-Secret" header'i ham qabul
// qilinadi.
app.all("/api/cron-daily", async (req, res) => {
  const secret = process.env.CRON_SECRET || "";
  const authHeader = req.headers["authorization"] || "";
  const legacyHeader = req.headers["x-cron-secret"] || "";
  const authorized = !!secret && (authHeader === `Bearer ${secret}` || legacyHeader === secret);
  if (!authorized) return res.status(401).json({ error: "Ruxsatsiz" });

  const base = process.env.APP_URL || `https://${req.headers.host}`;
  const endpoints = [
    "/api/cycles/rollover",
    "/api/reminder/run",
    "/api/birthdays/run",
    // Kalendar: kunlik xulosa va vaqti kelgan eslatmalar.
    "/api/events/digest/run",
    "/api/events/reminders/run",
    // Jamoa guruhiga "Bugungi ishlar" (Muhokama mavzusi).
    "/api/team-digest/run",
  ];
  const results = [];

  // Kundalik tozalash. Bu ikkala jadval ham cheksiz o'sardi:
  // `notification_log` 40 kunda 4000 qatordan oshdi va bazadagi eng
  // katta jadvalga aylandi, `wall_otp_codes` esa ishlatilgan kodlarni
  // abadiy saqlab turardi. Ikkalasi ham faqat yaqin o'tmish uchun
  // kerak — jurnal 60 kun, bir martalik kod esa 1 kun.
  try {
    const logR = await db.query(`delete from notification_log where created_at < now() - interval '60 days'`);
    const otpR = await db.query(`delete from wall_otp_codes where created_at < now() - interval '1 day'`);
    // Ilova bildirishnomalari — 90 kun, o'qilmaganlari ham (D29).
    const ntfR = await db
      .query(`delete from notifications where created_at < now() - interval '90 days'`)
      .catch(() => ({ rowCount: 0 }));
    results.push({ path: "cleanup", deleted: { notificationLog: logR.rowCount, otpCodes: otpR.rowCount, notifications: ntfR.rowCount } });
  } catch (e) {
    console.error("[cron-daily cleanup]", e.message);
    results.push({ path: "cleanup", error: "tozalash bajarilmadi" });
  }

  // Kontent plan: davri hali ochilmagan paytda joylangan postlar katagi
  // (rollover'dan keyin — yangi davr endi ochilgan bo'lishi mumkin).
  const kpKeyin = async () => {
    try {
      const r = await db.query(
        `select distinct p.* from projects p join kontent_posts k on k.project_id = p.id
          where k.katak_kutilmoqda and k.bosqich = 'joylandi' and not k.bekor`,
      );
      for (const pr of r.rows) await kpKutilganKataklar(pr);
      results.push({ path: "kontent-kataklar", loyihalar: r.rows.length });
      const kk = await db.query(
        `select distinct p.* from projects p join kutilgan_kataklar k on k.project_id = p.id where k.joylandi_at is null`,
      );
      for (const pr of kk.rows) await kutilganKataklarniJoyla(pr);
      results.push({ path: "kutilgan-kataklar", loyihalar: kk.rows.length });
    } catch (e) {
      console.error("[cron-daily kontent]", e.message);
      results.push({ path: "kontent-kataklar", error: e.message });
    }
  };
  for (const path of endpoints) {
    try {
      const r = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "X-Cron-Secret": secret, "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await r.json().catch(() => ({}));
      results.push({ path, status: r.status, body });
    } catch (e) {
      results.push({ path, error: e.message });
    }
  }
  await kpKeyin();
  res.status(200).json({ ok: true, ranAt: new Date().toISOString(), results });
});

// ── BILDIRISHNOMALAR JURNALI (admin, faqat o'qish) ───────────────────
app.get("/api/notifications", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const r = await db.query(
      `select id, chat_id, message, status, error, created_at
       from notification_log order by created_at desc limit 50`,
    );
    res.json({ notifications: r.rows });
  } catch (e) {
    serverError(res, e, "GET /api/notifications");
  }
});

// ── DEBUG / TEST ─────────────────────────────────────────────────────
app.get("/api/debug", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const counts = await db.query(`select
        (select count(*) from projects where is_active = true) as projects,
        (select count(*) from project_cycles) as cycles,
        (select count(*) from checks) as checks,
        (select count(*) from users) as users`);
    res.json({
      ok: true,
      env: {
        BOT_TOKEN: process.env.BOT_TOKEN ? "✅" : "❌ YOQ",
        DATABASE_URL: process.env.DATABASE_URL ? "✅" : "❌ YOQ",
        ADMIN_CHAT_IDS: process.env.ADMIN_CHAT_IDS || process.env.ALL_CHAT_IDS ? "✅" : "❌ YOQ",
        CRON_SECRET: process.env.CRON_SECRET ? "✅" : "❌ YOQ",
      },
      counts: counts.rows[0],
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/test-notify", auth, async (req, res) => {
  if (!requireAdmin(req, res)) return;
  if (!process.env.BOT_TOKEN) return res.status(500).json({ error: "BOT_TOKEN yo'q" });
  const text = `🔔 <b>Test xabar</b>\n✅ Nasaf Digital (Postgres) ishlayapti!\n👤 Admin: @${req.user.username}`;
  // Takrorlar olib tashlanadi: ENV ro'yxatida bir xil id ikki marta
  // yozilgan bo'lsa, xabar ham ikki marta ketardi.
  const envIds = [
    ...new Set(
      (process.env.ADMIN_CHAT_IDS || process.env.ALL_CHAT_IDS || "")
        .replace(/['"]/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s)),
    ),
  ];
  const usersR = await db.query(`select username, telegram_chat_id from users where telegram_chat_id is not null`);
  const sent = [];
  const sends = [];
  envIds.forEach((id) => sends.push(sendMsg(db, id, text, { replyMarkup: appOpenButton() }).then(() => sent.push(id))));
  usersR.rows.forEach((u) => {
    if (!envIds.includes(String(u.telegram_chat_id))) {
      sends.push(
        sendMsg(db, u.telegram_chat_id, text, { replyMarkup: appOpenButton() }).then(() =>
          sent.push(`${u.username}:${u.telegram_chat_id}`),
        ),
      );
    }
  });
  await Promise.allSettled(sends);
  res.json({ ok: true, sent_to: sent });
});

// Netlify Functions handler + lokal test/skriptlar uchun `app`ning o'zi
module.exports = app;
module.exports.handler = serverless(app);
