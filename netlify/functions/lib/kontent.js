// ═══════════════════════════════════════════════════════════════════════
// KONTENT PLAN — post yo'li, mas'ul va muddat qoidalari (2026-12-14)
// ═══════════════════════════════════════════════════════════════════════
// Post "yetkazib berish" kabi yuradi: bosqich tugagach ijrochi bitta
// tugmani bosadi va post loyiha jamoasidagi keyingi odamga o'zi o'tadi.
// Bu fayl faqat SOF qoidalar (bazaga tegmaydi) — frontend ham xuddi shu
// jadvallarni ishlatadi (app.html → KP_YOL, KP_BOSQICH), bittasini
// o'zgartirsangiz ikkinchisini ham o'zgartiring.
//
// Egasining qarorlari (2026-12-14):
//  - Video post (reels) MONTAJdan o'tadi, karusel va dizayn post
//    DIZAYNERga o'tadi — montajga tushmaydi.
//  - Zamena: keyingi bosqich mas'ulini postda qo'lda almashtirish
//    mumkin (montajchi, dizayner, mobilograf…), sababi yoziladi.
//  - Kontent bosqichlari Vazifalar Kanban'iga tushmaydi — alohida.
// ═══════════════════════════════════════════════════════════════════════

const { addDays, dayDiff } = require("./dates");

const BOSQICH_NOMI = {
  goya: "G'oya",
  ssenariy: "Ssenariy",
  syomka: "Syomka",
  montaj: "Montaj",
  dizayn: "Dizayn",
  tekshiruv: "Tekshiruv",
  mijozda: "Mijozda",
  joylandi: "Joylandi",
};

// Post holati sarlavhasi ("Syomkada", "Mijoz ko'rib chiqyapti") — karta tepasida.
const BOSQICH_HOLATI = {
  goya: "G'oya",
  ssenariy: "Ssenariy yozilmoqda",
  syomka: "Syomkada",
  montaj: "Montajda",
  dizayn: "Dizaynda",
  tekshiruv: "Tekshiruvda",
  mijozda: "Mijoz ko'rib chiqyapti",
  joylandi: "Joylandi",
};

const YOL = {
  reels: ["goya", "ssenariy", "syomka", "montaj", "tekshiruv", "mijozda", "joylandi"],
  karusel: ["goya", "ssenariy", "dizayn", "tekshiruv", "mijozda", "joylandi"],
  dizayn: ["goya", "ssenariy", "dizayn", "tekshiruv", "mijozda", "joylandi"],
};

const FORMAT_NOMI = { reels: "Reels", karusel: "Karusel", dizayn: "Dizayn post" };

// Bosqich → loyiha ichidagi rol (permissions.role). G'oya, ssenariy,
// tekshiruv va mijoz bilan ishlash — SMM'niki.
const BOSQICH_ROLI = {
  goya: "smm",
  ssenariy: "smm",
  syomka: "mobilograf",
  montaj: "montajchi",
  dizayn: "dizayner",
  tekshiruv: "smm",
  mijozda: "smm",
  joylandi: "smm",
};

const ROL_NOMI = {
  smm: "SMM",
  mobilograf: "Mobilograf",
  montajchi: "Montajchi",
  dizayner: "Dizayner",
};

// Muddat joylash sanasidan ORQAGA hisoblanadi (dizayn: "montaj — 3 kun
// oldin"). SMM postda qo'lda o'zgartira oladi (`muddatlar`).
const KUN_OLDIN = { goya: 10, ssenariy: 7, syomka: 5, montaj: 3, dizayn: 3, tekshiruv: 2, mijozda: 1, joylandi: 0 };

// Bosqichga o'tkazuvchi tugma matni — "Montajga o'tkazish" va h.k.
const OTKAZISH = {
  ssenariy: "Ssenariyga o'tkazish",
  syomka: "Syomkaga o'tkazish",
  montaj: "Montajga o'tkazish",
  dizayn: "Dizaynga o'tkazish",
  tekshiruv: "Tekshiruvga o'tkazish",
  mijozda: "Mijozga yuborish",
  joylandi: "Joylandi",
};

// Zamena sabablari — Tabeldagi bilan bir xil kalitlar (checks).
const SABAB_KALITLARI = ["sick", "vacation", "urgent", "other"];

function yol(format) {
  return YOL[format] || YOL.reels;
}

function keyingiBosqich(format, bosqich) {
  const y = yol(format);
  const i = y.indexOf(bosqich);
  return i >= 0 && i < y.length - 1 ? y[i + 1] : null;
}

function oldingiBosqich(format, bosqich) {
  const y = yol(format);
  const i = y.indexOf(bosqich);
  return i > 0 ? y[i - 1] : null;
}

// Format almashsa (reels → karusel), joriy bosqich yangi yo'lda bo'lmasligi
// mumkin (montaj ↔ dizayn). O'shanda tengdoshiga o'tkaziladi.
function bosqichniMoslash(format, bosqich) {
  const y = yol(format);
  if (y.includes(bosqich)) return bosqich;
  if (bosqich === "montaj" || bosqich === "syomka") return "dizayn";
  if (bosqich === "dizayn") return "montaj";
  return "goya";
}

function isoSana(v) {
  if (!v) return null;
  if (typeof v === "string") return v.slice(0, 10);
  // pg `date` turini Date qilib berishi mumkin — mahalliy sana kerak.
  const d = v;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function bosqichMuddati(post, bosqich) {
  const q = (post.muddatlar || {})[bosqich];
  if (q) return q;
  const sana = isoSana(post.sana);
  if (!sana) return null;
  return addDays(sana, -(KUN_OLDIN[bosqich] || 0));
}

// jamoa: { smm: {id, username, ...}, mobilograf: …, montajchi: …, dizayner: … }
// Qaytaradi: { userId, zamena: bool, sabab, izoh } yoki null.
function bosqichMasuli(post, bosqich, jamoa) {
  const q = (post.masullar || {})[bosqich];
  const rolOdami = jamoa[BOSQICH_ROLI[bosqich]] || null;
  if (q && q.userId) {
    return {
      userId: q.userId,
      zamena: !!rolOdami && String(rolOdami.id) !== String(q.userId),
      sabab: q.sabab || null,
      izoh: q.izoh || null,
    };
  }
  return rolOdami ? { userId: rolOdami.id, zamena: false, sabab: null, izoh: null } : null;
}

// Bosqichga qo'shimcha biriktirilgan odamlar (masalan syomkaga bir
// nechta odam boradi — egasi, 2026-12-14). Asosiy mas'ul bitta qoladi
// (bosqichni topshiradi, muddat unga), qo'shimchalar ham postni ko'radi,
// shu bosqichda ish qila oladi va «Menga»da ko'radi.
function bosqichQoshimcha(post, bosqich) {
  const q = (post.masullar || {})[bosqich];
  return q && Array.isArray(q.qoshimcha) ? q.qoshimcha.map(String) : [];
}
// Asosiy mas'ul + qo'shimchalar (id'lar, takrorsiz).
function bosqichOdamlari(post, bosqich, jamoa) {
  const m = bosqichMasuli(post, bosqich, jamoa);
  const ids = m ? [String(m.userId)] : [];
  bosqichQoshimcha(post, bosqich).forEach((i) => !ids.includes(i) && ids.push(i));
  return ids;
}

// Post ostidagi "muammo" — faqat shu bo'lsa yoziladi (dizayn: "Mavzu
// ostida faqat muammo: kechikdi, mijoz javob bermadi, qaytarildi, bugun").
function postMuammolari(post, jamoa, bugun) {
  const m = [];
  if (post.bekor || post.bosqich === "joylandi") return m;
  const muddat = bosqichMuddati(post, post.bosqich);
  if (post.qaytarilgan) m.push({ tur: "qaytarildi", matn: "Tuzatishga qaytarildi" });
  if (post.bosqich === "mijozda" && post.bosqich_vaqti) {
    const kun = dayDiff(isoSana(new Date(post.bosqich_vaqti)), bugun);
    if (kun >= 2) m.push({ tur: "mijoz", kun, matn: `Mijoz ${kun} kundan beri javob bermadi` });
  }
  if (muddat && muddat < bugun) {
    const kun = dayDiff(muddat, bugun);
    m.push({ tur: "kechikdi", kun, matn: `${kun} kun kechikdi` });
  } else if (muddat && muddat === bugun) {
    m.push({ tur: "bugun", matn: "Bugun" });
  }
  if (!bosqichMasuli(post, post.bosqich, jamoa)) {
    m.push({ tur: "masulsiz", matn: "Mas'ul yo'q" });
  } else {
    // Keyingi bosqichda ham odam yo'q bo'lsa — oldindan ogohlantirish
    // (Samarqand Choyxona: montajchi biriktirilmagan).
    const k = keyingiBosqich(post.format, post.bosqich);
    if (k && k !== "joylandi" && !bosqichMasuli(post, k, jamoa)) {
      m.push({ tur: "masulsiz", matn: `${ROL_NOMI[BOSQICH_ROLI[k]]} yo'q`, bosqich: k });
    }
  }
  return m;
}

module.exports = {
  BOSQICH_NOMI,
  BOSQICH_HOLATI,
  YOL,
  FORMAT_NOMI,
  BOSQICH_ROLI,
  ROL_NOMI,
  KUN_OLDIN,
  OTKAZISH,
  SABAB_KALITLARI,
  yol,
  keyingiBosqich,
  oldingiBosqich,
  bosqichniMoslash,
  bosqichMuddati,
  bosqichMasuli,
  bosqichQoshimcha,
  bosqichOdamlari,
  postMuammolari,
  isoSana,
};
