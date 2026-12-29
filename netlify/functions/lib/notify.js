// ═══════════════════════════════════════════════════════════════════════
// Telegram bildirishnomalari
// ═══════════════════════════════════════════════════════════════════════
// sendMsg — eski kod bilan bir xil mantiq, endi qo'shimcha ravishda
// notification_log jadvaliga yozadi (audit/debug uchun foydali, eskisida
// yo'q edi). Yuborish DB yozuvi bilan BIRGA kutiladi (await) — eski
// koddagi "serverless cold-cut" muammosidan saqlanish falsafasi davom
// ettiriladi.
// ═══════════════════════════════════════════════════════════════════════

// Mini App'ning haqiqiy manzili — bildirishnomalardagi "Ilovani ochish"
// tugmasi shu asosda quriladi. TO'G'RI YECHIM — Vercel'da APP_URL
// environment o'zgaruvchisini o'zini sozlash (Netlify'dan Vercel'ga
// ko'chgach, bu hech qachon sozlanmagan edi — natijada HAR BIR
// bildirishnomadagi tugma pastdagi eski, endi muzlab qolgan Netlify
// manziliga olib borar edi, real xodimlar o'sha yerdagi eski koddan
// "hammaga umumiy xabar" muammosiga qayta-qayta duch kelishardi,
// 2026-09-11). Shu yerdagi qiymat faqat oxirgi chora — ENV o'rnatilgan
// bo'lsa, u ustun keladi.
const { yozBildirishnoma } = require("./inbox");
const { sanaKorinish } = require("./dates");
const APP_URL = (process.env.APP_URL || "https://nasaf-digital-tracker.vercel.app").replace(/\/$/, "");

// Bitta "Ilovani ochish" tugmasi bo'lgan inline keyboard quradi. `path`
// berilsa (masalan "?openTask=<id>"), bosilganda ilova to'g'ridan-to'g'ri
// o'sha ekranga ochiladi (frontend buni window.location.search orqali
// o'qib, tegishli joyga navigatsiya qiladi).
function appOpenButton(path = "") {
  const url = path ? `${APP_URL}/${path}` : APP_URL;
  return { inline_keyboard: [[{ text: "📱 Ilovani ochish", web_app: { url } }]] };
}

// Xabarda odam ISMI bilan yoziladi, `@username` emas (egasi, 2026-12-29).
// Ismi kiritilmagan bo'lsa — zaxira sifatida @username.
function odamIsmi(u) {
  if (!u) return "";
  const ism = [u.first_name, u.last_name].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
  return ism || String(u.full_name || "").trim() || `@${u.username}`;
}
async function aktyorIsmi(db, username) {
  if (!username) return "";
  const r = await db.query(`select username, first_name, last_name, full_name from users where username = $1`, [username]);
  return odamIsmi(r.rows[0] || { username });
}

// Matndagi `<`, `>` va `&` ni Telegram HTML'i uchun xavfsiz qiladi.
// Vazifa nomi, loyiha nomi kabi odam yozgan har qanday qiymat xabarga
// shu orqali qo'shilishi kerak.
function escHtml(t) {
  return String(t == null ? "" : t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}

// HTML belgilashni olib tashlab, sof matnga aylantiradi — zaxira yo'l.
function htmldanMatn(t) {
  return String(t || "")
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

// Telegram HTML'ni tahlil qila olmasa (vazifa nomida `<1 daqiqa>` yoki
// `<yangi>` kabi belgi bo'lsa) BUTUN xabarni rad etadi va xodimga hech
// narsa yetib bormaydi. 2026-11-20 bot simulyatorida aniqlandi: nomida
// `<` bor vazifa haqidagi biriktirish, holat o'zgarishi va eslatma
// xabarlarining HAMMASI jim yo'qolardi. Qiymatlar endi manbada
// eskeyp qilinadi, lekin bitta joy unutilsa ham xabar yo'qolmasligi
// uchun — rad etilsa, o'sha matn belgilashsiz qayta yuboriladi.
function htmlXatosimi(status, b) {
  return status === 400 && /parse entities|unsupported start tag|can't find end/i.test(String((b && b.description) || ""));
}

async function sendMsg(db, chatId, text, opts = {}) {
  const botToken = process.env.BOT_TOKEN || "";
  if (!botToken || !chatId) return { ok: false, reason: "no_token_or_chatid" };
  let result;
  try {
    const body = { chat_id: chatId, text, parse_mode: "HTML" };
    if (opts.replyMarkup) body.reply_markup = opts.replyMarkup;
    const yubor = (b) => fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b),
    });
    let r = await yubor(body);
    let b = await r.json().catch(() => ({}));
    if (!r.ok && htmlXatosimi(r.status, b)) {
      console.error(`TG HTML xato (${chatId}), sof matn bilan qayta yuborildi:`, JSON.stringify(b));
      const sof = { ...body, text: htmldanMatn(text) };
      delete sof.parse_mode;
      r = await yubor(sof);
      b = await r.json().catch(() => ({}));
    }
    if (!r.ok) {
      console.error(`TG xato (${chatId}) [${r.status}]:`, JSON.stringify(b));
      result = { ok: false, chatId, status: r.status, body: b };
    } else {
      result = { ok: true, chatId };
    }
  } catch (e) {
    console.error(`TG fetch xato (${chatId}):`, e.message);
    result = { ok: false, chatId, error: e.message };
  }
  if (db) {
    await db
      .query(
        `insert into notification_log (chat_id, message, status, error) values ($1,$2,$3,$4)`,
        [
          String(chatId),
          text,
          result.ok ? "sent" : "error",
          result.ok ? null : result.error || JSON.stringify(result.body || {}),
        ],
      )
      .catch((e) => console.error("notification_log yozib bo'lmadi:", e.message));
  }
  return result;
}

// Bitta loyihaga tegishli xabar oluvchilarni aniqlaydi:
//  1) ENV orqali sozlangan admin chat idlar (har doim, hammasi haqida)
//  2) shu loyihaga ruxsati bor yoki admin/super_admin bo'lgan userlar
//     (actor bundan mustasno, chat_id ENV ro'yxatida bo'lsa qayta yubormaymiz)
async function resolveRecipients(db, actorUsername, projectId) {
  const envIds = (process.env.ADMIN_CHAT_IDS || process.env.ALL_CHAT_IDS || "")
    .replace(/['"]/g, "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));

  const recipients = [];
  const seen = new Set();
  envIds.forEach((id) => {
    // ENV ro'yxatining O'ZIDA ham bir xil id ikki marta yozilgan
    // bo'lishi mumkin — shuning uchun bu yerda ham tekshiriladi.
    if (seen.has(id)) return;
    seen.add(id);
    recipients.push({ chatId: id });
  });

  const r = await db.query(
    `select u.username, u.telegram_chat_id
     from users u
     where u.telegram_chat_id is not null
       and u.username <> $1
       and (
         u.role in ('super_admin','admin')
         or exists (select 1 from permissions p where p.user_id = u.id and p.project_id = $2)
       )`,
    [actorUsername, projectId],
  );
  r.rows.forEach((u) => {
    const cid = String(u.telegram_chat_id);
    if (seen.has(cid)) return;
    seen.add(cid);
    recipients.push({ chatId: cid, username: u.username });
  });
  return recipients;
}

// Bitta checkbox o'zgarishi haqida xabar quradi va yuboradi
async function notifyCheckChange(db, { actorUserId, actorUsername, project, cycle, type, seqNumber, checked, doneK, doneS }) {
  if (!process.env.BOT_TOKEN) return;
  const kind = type === "k" ? "Post" : "Stories";
  const actionLine = checked
    ? `✅ ${kind} #${seqNumber} bajarildi`
    : `↩️ ${kind} #${seqNumber} bekor qilindi`;
  const remK = cycle.posts_target - doneK;
  const remS = cycle.stories_target - doneS;
  const remParts = [
    remK > 0 ? `${remK} post` : "barcha postlar ✓",
    remS > 0 ? `${remS} stories` : "barcha stories ✓",
  ];

  const text =
    `👤 <b>${escHtml(await aktyorIsmi(db, actorUsername))}</b>\n` +
    `📁 <b>${escHtml(project.label)}</b>\n` +
    `${actionLine}\n` +
    `📊 Qoldi: ${remParts.join(", ")}`;

  const recipients = await resolveRecipients(db, actorUsername, project.id);
  const jobs = recipients.map((r) => sendMsg(db, r.chatId, text, { replyMarkup: appOpenButton() }));

  // O'zi bajargan ishini o'ziga ham tasdiqlab qo'yamiz — resolveRecipients
  // ataylab actor'ni chetlab o'tadi (u boshqalarga ketadigan oqim), shu
  // sabab bu alohida, to'g'ridan-to'g'ri actor'ning o'z chat_id'siga
  // yuboriladi (2026-09-14, foydalanuvchi so'rovi: "o'zi ham shu ishni
  // qilganini bilish uchun").
  if (actorUserId) {
    const ur = await db.query(`select telegram_chat_id from users where id = $1`, [actorUserId]);
    const chatId = ur.rows[0]?.telegram_chat_id;
    // resolveRecipients aktyorni faqat BAZADAN olinadigan ro'yxatdan
    // chiqaradi (username bo'yicha). ADMIN_CHAT_IDS ro'yxati esa
    // to'g'ridan-to'g'ri chat id'lardan iborat va u yerda aktyorning
    // o'zi ham bo'lishi mumkin — admin uchun odatda shunday. O'shanda
    // u yuqorida allaqachon xabar olgan bo'ladi va bu yerda ikkinchi
    // marta yuborilsa, aynan bir xil ikkita xabar kelardi.
    const already = recipients.some((r) => String(r.chatId) === String(chatId));
    if (chatId && !already) jobs.push(sendMsg(db, chatId, text, { replyMarkup: appOpenButton() }));
  }

  await Promise.allSettled(jobs);
}

// Ncoin balansi o'zgarganda (topilgan/sarflangan) — shaxsiy, o'ziga
// xos bildirishnoma. Reversal (xatoni tuzatish) uchun ATAYLAB
// chaqirilmaydi — chaqiruvchi tomon buni ta'minlaydi, chunki bu
// haqiqiy ishlab topish/sarflash hodisasi emas.
async function notifyNcoinChange(db, userId, amountSigned, text) {
  if (!userId) return;
  // Ilova ichida ham (D29) — Telegram'dan qat'i nazar.
  {
    const a = Math.abs(Number(amountSigned));
    const f = Number.isInteger(a) ? String(a) : a.toFixed(1);
    await yozBildirishnoma(db, userId, {
      type: "ncoin",
      title: `${Number(amountSigned) < 0 ? "−" : "+"}${f} Ncoin`,
      // Matn Telegram HTML'i: teglar olinadi va `&lt;` kabi belgilar
      // qaytariladi (avval faqat teglar olinardi).
      body: htmldanMatn(text),
    });
  }
  if (!process.env.BOT_TOKEN) return;
  const ur = await db.query(`select telegram_chat_id from users where id = $1`, [userId]);
  const chatId = ur.rows[0]?.telegram_chat_id;
  if (!chatId) return;
  // Endi +/- belgisiz — faqat ikonka, bo'sh joy va son (masalan
  // "🪙 0.2 Ncoin"). Sabab: manfiy miqdorlar (sarflash/qaytarish)
  // "-0.2" ko'rinishida chiqib, boshqa (bog'liq bo'lmagan) xabarlar
  // bilan chalkashtirilishi mumkin edi — matn (pastda) allaqachon
  // "ishlab topdingiz"/"sarfladingiz" deb aniq ayтib turadi.
  const amt = Math.abs(Number(amountSigned));
  const fmt = Number.isInteger(amt) ? String(amt) : amt.toFixed(1);
  await sendMsg(db, chatId, `🪙 <b>${fmt} Ncoin</b>\n${text}`, { replyMarkup: appOpenButton() }).catch(
    (e) => console.error("Ncoin bildirishnomasi xatosi:", e.message),
  );
}

// Vazifa biriktirilganda/qayta biriktirilganda bildirishnoma yuboradi —
// kim biriktirganini va (bo'lsa) vazifa izohini ham ko'rsatadi.
// Natija obyektini qaytaradi ({attempted, ok, reason}) — chaqiruvchi
// tomon (api.js) buni javobga qo'shib, admin panelida "xabar bordimi
// yo'qmi"ni ko'rsatishi uchun (jim-ketgan xatoni yashirmaslik uchun).
async function notifyTaskAssigned(db, { assigneeUserId, task, actorUsername }) {
  if (!assigneeUserId) return { attempted: false, ok: false, reason: "no_assignee" };
  // Ilova ichida (D29): «Sizga vazifa biriktirildi».
  await yozBildirishnoma(db, assigneeUserId, {
    type: "vazifa",
    title: `Sizga «${task.title}» biriktirildi`,
    body: [task.projectLabel, task.dueDate ? `Muddat: ${sanaKorinish(task.dueDate)}` : ""].filter(Boolean).join(" · ") || null,
    entityType: "task",
    entityId: task.id,
  });
  if (!process.env.BOT_TOKEN) return { attempted: false, ok: false, reason: "no_bot_token" };
  const ur = await db.query(`select telegram_chat_id from users where id = $1`, [assigneeUserId]);
  const chatId = ur.rows[0]?.telegram_chat_id;
  if (!chatId) return { attempted: false, ok: false, reason: "no_chat_id" };
  const byLine = actorUsername ? ` ${escHtml(await aktyorIsmi(db, actorUsername))} tomonidan` : "";
  const dueLine = task.dueDate ? `\n📅 Muddat: ${sanaKorinish(task.dueDate)}` : "";
  const projLine = task.projectLabel ? `\n📁 ${escHtml(task.projectLabel)}` : "";
  const descLine = task.description ? `\n\n📝 ${escHtml(task.description)}` : "";
  const text = `🆕 <b>Sizga${byLine} yangi vazifa biriktirildi</b>\n${escHtml(task.title)}${projLine}${dueLine}${descLine}`;
  const result = await sendMsg(db, chatId, text, { replyMarkup: appOpenButton(`?openTask=${task.id}`) });
  return { attempted: true, ok: result.ok, reason: result.ok ? null : result.error || "send_failed" };
}

// Vazifa hodisasi (status o'zgarishi, qayta biriktirilishi, yangi
// vazifa) haqida — endi HAMMAGA emas, faqat tegishli odamlarga:
//   - mas'ulga (`assigneeUserId`) — `personalText` bilan ("Sizning
//     vazifangiz..."), chunki bu haqiqatan HAM uning ishi;
//   - vazifani yaratganga (`createdByUserId`) va barcha admin/super
//     admin'larga — `overviewText` bilan (nazorat uchun umumiy shakl).
// Actor va `excludeUserIds` (masalan, allaqachon notifyTaskAssigned
// orqali shaxsiy xabar olgan yangi mas'ul) har doim chetlab o'tiladi.
// Ilgari bu joyda har bir vazifa hodisasi FAOL bo'lgan HAR BIR xodimga
// yuborilardi — shu sabab xodimlar o'zlariga tegishli xabarni boshqalar
// haqidagi oqim ichida topa olmay qiynalishgan (2026-09-10 fikr-mulohaza).
async function notifyTaskEvent(
  db,
  { actorUserId, assigneeUserId, createdByUserId, personalText, overviewText, selfText, taskId, excludeUserIds = [] },
) {
  const excluded = new Set([actorUserId, ...excludeUserIds].filter(Boolean).map(String));
  // Ilova ichida (D29) — Telegram bilan bir xil oluvchilar: mas'ulga
  // shaxsiy matn, bergan odam va adminlarga umumiy matn. O'z amalingiz
  // haqida bildirishnoma kelmaydi (actor chiqarib tashlanadi).
  {
    const tegdi = new Set();
    if (assigneeUserId && personalText && !excluded.has(String(assigneeUserId))) {
      tegdi.add(String(assigneeUserId));
      await yozBildirishnoma(db, assigneeUserId, { type: "vazifa", html: personalText, entityType: "task", entityId: taskId });
    }
    if (overviewText) {
      const r = await db
        .query(
          `select id from users where is_active = true and (role in ('super_admin','admin') or id = $1)`,
          [createdByUserId || null],
        )
        .catch(() => ({ rows: [] }));
      const kimga = r.rows.map((u) => String(u.id)).filter((id) => !excluded.has(id) && !tegdi.has(id));
      await yozBildirishnoma(db, kimga, { type: "vazifa", html: overviewText, entityType: "task", entityId: taskId });
    }
  }
  if (!process.env.BOT_TOKEN) return { attempted: false, ok: false, reason: "no_bot_token" };
  const replyMarkup = appOpenButton(taskId ? `?openTask=${taskId}` : "");
  const sentTo = new Set();
  const jobs = [];

  if (assigneeUserId && personalText && !excluded.has(String(assigneeUserId))) {
    const ur = await db.query(`select telegram_chat_id from users where id = $1`, [assigneeUserId]);
    const chatId = ur.rows[0]?.telegram_chat_id;
    if (chatId) {
      sentTo.add(String(assigneeUserId));
      jobs.push(sendMsg(db, chatId, personalText, { replyMarkup }));
    }
  }

  if (overviewText) {
    const r = await db.query(
      `select id, telegram_chat_id from users
       where is_active = true and telegram_chat_id is not null
         and (role in ('super_admin','admin') or id = $1)`,
      [createdByUserId || null],
    );
    r.rows.forEach((u) => {
      const id = String(u.id);
      if (excluded.has(id) || sentTo.has(id)) return;
      sentTo.add(id);
      jobs.push(sendMsg(db, u.telegram_chat_id, overviewText, { replyMarkup }));
    });
  }

  // Actor'ning o'ziga — shu ishni qilgani (yaratgani/bajargani) haqida
  // tasdiq. Yuqoridagi `excluded` ataylab actor'ni boshqalarga ketadigan
  // oqimdan chetlab o'tadi — bu esa shundan mustasno, alohida shaxsiy
  // tasdiqlash xabari (chaqiruvchi tomon `selfText` orqali beradi, faqat
  // matn to'g'ri bo'ladigan holatlarda — masalan "Vazifangiz..." matni
  // faqat actor haqiqatan ham mas'ul bo'lgandagina beriladi).
  if (actorUserId && selfText) {
    const ur = await db.query(`select telegram_chat_id from users where id = $1`, [actorUserId]);
    const chatId = ur.rows[0]?.telegram_chat_id;
    if (chatId) jobs.push(sendMsg(db, chatId, selfText, { replyMarkup }));
  }

  await Promise.allSettled(jobs);
  return { attempted: true, ok: true, recipients: sentTo.size };
}

// Loyihaga ruxsat berilganda bildirishnoma yuboradi (kim berganini
// ko'rsatib) — vazifalarnikiga o'xshash, lekin loyiha uchun.
async function notifyProjectAssigned(db, { assigneeUserId, actorUsername, projectLabel }) {
  if (!assigneeUserId) return;
  await yozBildirishnoma(db, assigneeUserId, { type: "ruxsat", title: `Siz «${projectLabel}» loyihasiga qo'shildingiz` });
  if (!process.env.BOT_TOKEN) return;
  const ur = await db.query(`select telegram_chat_id from users where id = $1`, [assigneeUserId]);
  const chatId = ur.rows[0]?.telegram_chat_id;
  if (!chatId) return;
  const byLine = actorUsername ? ` ${escHtml(await aktyorIsmi(db, actorUsername))} tomonidan` : "";
  const text = `📁 <b>Sizga${byLine} loyihaga ruxsat berildi</b>\n${escHtml(projectLabel)}`;
  await sendMsg(db, chatId, text, { replyMarkup: appOpenButton() });
}

function progressEmoji(p) {
  if (p >= 100) return "🏆";
  if (p >= 75) return "🔥";
  if (p >= 50) return "💪";
  if (p >= 25) return "⚡";
  return "⚠️";
}

const pct = (d, t) => (t === 0 ? 0 : Math.round((d / t) * 100));

// Loyiha progress foizi — bajarilgan post+stories JAMI maqsadga
// nisbatan. Botdagi "📊 Loyihalar holati", ilova paneli (projPct) va
// devor ekrani bilan bir xil. Avval Post 70% / Stories 30% og'irlik
// bilan hisoblanardi va raqamlar bir-biridan farq qilardi.
//
// 2026-11-10: ish HAJMI bo'yicha — 1 post = 4 stories (ball). Teng
// sanalganda stories ko'p bo'lgani uchun foizni o'zi tortardi (Voha:
// post 4/10, stories 1/20 → 17%). Ulush loyihaning rejasidan o'zi
// chiqadi, bitta postning qiymati hamma loyihada bir xil. Ncoin'ga
// aloqasi yo'q. Panel (projPct, PROJ_POST_VAZNI) va TV (stats.js) bilan
// AYNAN bir xil.
//
// 2026-11-30: QO'SHIMCHA ISH (rejadan ortiq post/stories). Reja to'liq
// bajarilgan bo'lsa (ikkala tur ham) foiz 100% dan oshadi — ortiqcha
// ish ham hisobga kiradi. Reja to'liq bo'lmasa, har tur o'z rejasi
// bilan chegaralanadi: 12/10 post ortiqchasi 10/20 stories kamini
// "yopib" yubormasin.
const POST_VAZNI = 4;
function projectPct(doneK, k, doneS, s) {
  const jami = POST_VAZNI * k + s;
  if (!(jami > 0)) return 0;
  const toliq = doneK >= k && doneS >= s;
  const dK = toliq ? doneK : Math.min(doneK, k);
  const dS = toliq ? doneS : Math.min(doneS, s);
  return Math.round(((POST_VAZNI * dK + dS) / jami) * 100);
}

// Xodimga shaxsiy pacing-eslatma matnini quradi (bir nechta loyiha bo'yicha)
function buildPacingMessage(stats) {
  let text = `📊 <b>Kontent reja bo'yicha holat</b>\n\n`;
  stats.forEach((p) => {
    const emoji = progressEmoji(p.overallP);
    text += `${emoji} <b>${escHtml(p.label)}</b> — ${p.overallP}% (davr oxiri: ${sanaKorinish(p.periodEnd)})\n`;
    if (p.remK > 0)
      text += `   📝 Post: qoldi <b>${p.remK}</b> ta${p.weekK > 0 ? ` → shu hafta <b>${p.weekK} ta</b>` : ""}\n`;
    if (p.remS > 0)
      text += `   🎬 Stories: qoldi <b>${p.remS}</b> ta${p.weekS > 0 ? ` → shu hafta <b>${p.weekS} ta</b>` : ""}\n`;
    text += `\n`;
  });
  text += `💡 <i>Shu haftadagi maqsadni bajarsangiz, davr oxirigacha rejani o'z vaqtida yopasiz.</i>`;
  return text;
}

module.exports = {
  odamIsmi,
  APP_URL,
  escHtml,
  htmldanMatn,
  htmlXatosimi,
  appOpenButton,
  sendMsg,
  resolveRecipients,
  notifyNcoinChange,
  notifyCheckChange,
  notifyTaskAssigned,
  notifyTaskEvent,
  notifyProjectAssigned,
  progressEmoji,
  pct,
  projectPct,
  buildPacingMessage,
};
