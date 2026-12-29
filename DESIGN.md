# DESIGN.md — Nasaf Tracker uslubi (QORALAMA)

> **Holati: qoralama, 2026-12-29.** Koddan o'lchab yozilgan. Asosiy
> variantlarni egasi shu kuni tanlagan («✔» bilan belgilangan), hujjatning
> qolgan qismi tasdiq kutmoqda. Kod hali shu qarorlarga o'tkazilmagan:
> nima qolgani 8-bo'limda.
>
> Bu fayl asosiy dizayn hujjati. `docs/UI-USLUB.md` yoki `CLAUDE.md` bilan
> farq bo'lsa, shu yerdagisi to'g'ri.
>
> Satr raqamlari `32d9015` commit'iga tegishli. Kod siljisa, klass yoki
> funksiya nomi bo'yicha qidiring.

Butun panel bitta faylda: `private/app.html` (CSS, HTML va JS). Alohida
komponent fayllari yo'q: «komponent» — shu fayldagi CSS klass yoki HTML
qaytaradigan JS funksiya. Mijoz fikri sahifasi — `private/fikr.html`, bot
matnlari — `netlify/functions/api.js` va `netlify/functions/lib/notify.js`.

## 1. Ranglar

Manba: `private/app.html`, `:root` (97) va `:root[data-theme="dark"]` (226).
Rang faqat `var(--…)` orqali yoziladi. Yangi rang ikkala blokka qo'shiladi.

| Vazifasi | Token | Yorug' | Qorong'i |
|---|---|---|---|
| Sahifa foni | `--bg` | `#f7f8fa` | `#0e1116` |
| Karta, oyna | `--surf` | `#ffffff` | `#171b22` |
| Ikkinchi yuza | `--surf2` | `#fafbfc` | `#1c212a` |
| Brend, asosiy tugma | `--brand` | `#2f7ab9` | `#5aa3dd` |
| Asosiy matn | `--ink` | `#0f172a` | `#eceef1` |
| Matn: to'q → och | `--t5` `--t2` `--t3` `--t4` | `#374151` `#6b7280` `#8b929c` `#9aa1ac` | `#c7ccd4` `#9aa3b0` `#7d8590` `#6b7280` |
| Oq matnli to'q fon (toast) | `--inkfill` | `#0f172a` | o'zgarmaydi |
| Xato, xavfli amal | `--red` `--red-bg` `--red-bd` | `#dc2626` `#fdecec` | `#f0554a` |
| Chegara: ingichka → aniq | `--bd1` … `--bd4` | qora 6 / 8 / 9 / 14% | oq 8 / 10 / 12 / 18% |
| Kulrang fon | `--chip` `--chip2` `--chip3` | `#f1f3f6` `#eef0f3` `#edeff2` | `#232833` `#272d38` `#2b313d` |
| Progress yo'lagi | `--track` | `#e6e9ed` | oq 12% |

**Loyiha holati** (`--st-*`: matn, `-bg` fon, `-dot` nuqta). Rang doim matn
bilan birga beriladi. Panel, bot va TV'da bir xil:

| Holat | Token | Rang |
|---|---|---|
| Qarz, Jiddiy ortda | `--st-debt` | qizil |
| Ortda | `--st-mid` | sariq |
| Rejada | `--st-onplan` | ko'k |
| Oldinda, Bajarildi | `--st-ahead` | yashil |

**Kontent bosqichlari** (14159 va 14169): `--kp-goya`, `--kp-ssenariy`,
`--kp-syomka`, `--kp-montaj` (dizayn ham shu), `--kp-tekshiruv`,
`--kp-mijozda`, `--kp-joylandi`; har birida `-bg` va `-ink`. Klass:
`.kp-b-<bosqich>`.

**Boshqalar:** post `--type-post`, stories `--type-story`; Ncoin
`--nav-coin-*`; faollik `--act-lvl-0…4`; yon menyu `--nav-*`.

**Kod ichidagi palitralar** (tokendan tashqarida qolishi ataylab): xodim
avatari `PERSON_COLORS` → `personColor()` (16405), loyiha `PROJECT_PALETTE`
(28523), teg `TAG_PALETTE` → `tagColor()` (18712).

## 2. Shriftlar

✔ Sarlavha va katta raqam — **Sora**, qolgan hamma matn — **Onest** (ko'pchilik ekranda
`font-family: Onest`; `body` ning o'zi hali Sora, 320-satr).

| Matn turi | Kompyuter | Telefon |
|---|---|---|
| Sahifa sarlavhasi | Sora 700, 22px | Sora 700, 18px |
| Oyna sarlavhasi | Sora 700, 18px | Sora 700, 20px |
| Statistika raqami | Sora 700, 28px | Sora 700, 24px |
| Tugma | Onest 600, 14–14,5px | Onest 600, 14–15,5px |
| Oddiy matn | 13–14px | 13–14px |
| Yordamchi matn, pill | 11–12px | 11–12px |

- Og'irlik faqat 400, 500, 600, 700.
- 10,5–14,5px o'lchamlar `var(--fs-13, 13px)` ko'rinishida yoziladi: 1280px+
  ekranda ular butun songa ko'tariladi (15003). Vazifalar ekrani bundan
  ataylab chiqarilgan. 15px dan katta sarlavha oddiy px bilan.
- Eng kichik o'qiladigan matn 11px; undan kichigi faqat avatar harfi va nishon.
- Ustunli raqamlar: `.num` (tabular-nums).

## 3. Oraliq, burchak, soya

- **Oraliq** uchun token yo'q. Ko'p ishlatiladigani: 4, 6, 8, 10, 12, 14, 16,
  20, 28px. Karta ichi 12–16px. Kompyuterda sahifa cheti 28px, telefonda 16px.
- **Burchak** uchun token yo'q: pill 99px · karta va oyna 14px · tugma va maydon
  12px · kichik tugma, segment 10px · holat pill 7–8px.
- **Chegara:** kartada `1px solid var(--bd2)`. Ikkilamchi tugmada
  `box-shadow: inset 0 0 0 1px var(--bd4)`.
- **Soya** faqat ko'tarilgan qatlamda (oyna, menyu, toast). Kartada soya yo'q.
- **Balandlik:** 46px (`.btn`, oyna tugmasi) · 44px (sahifa amali, maydon) ·
  36px (jadval ichidagi amal) · 32px (kompyuterda segment).
- **Qatlam (z-index):** oyna 800 · tasdiq 900 · kalendar oynasi 1300 ·
  toast va tasdiq uning ustida 1400–1500.
- **Kenglik:** 860px dan past — telefon, undan yuqori — kompyuter. Boshqa
  nuqtalar faqat ichki moslash uchun (1200, 1280, 1400).
- **Telegram joyi:** kompyuterda sarlavha o'ngida `--d4-tg-right` (124px)
  shartsiz qoldiriladi; telefonda `--tg-safe-top`, `--tg-safe-bottom`.

## 4. Tayyor komponentlar

Hammasi `private/app.html` da. «Soni» — shablonlarda uchrashi, taxminiy.

### Tugma ✔

Asosiysi ikkita: **`.btn`** — oyna va formalarda, **`.kp-btn`** — sahifa va
jadval ichida. Boshqa tugma klasslari shu ikkisiga o'tkaziladi, yangi joyda
ishlatilmaydi.

| Klass | Satr | Balandlik / burchak | Qayerda | Soni |
|---|---|---|---|---|
| `.btn` + `.btn-blue` `.btn-soft` `.btn-danger` `.btn-sm` | 8172 | 46 / 12, to'liq kenglik | umumiy formalar, oynalar | 81 |
| `.kp-btn` + `.blue` `.ghost` `.danger` `.lg` | 14229 | 36 / 10 | Kontent | 63 |
| `.kal-pop-btn` | 11059 | 34 / 9 | Kalendar | 18 |
| `.m5-btn` | 13375 | 52 / 12 | telefon, pastki panel | 9 |
| `.d4-btn-primary` | 12082 | 44 / 12 | kompyuter, sahifa sarlavhasi | 7 |
| `.cf-btn` | 13621 | 46 / 12 | tasdiq oynasi | 2 |

Faqat ikonka: `.icon-btn` (3942), `.m5-hbtn` (13333), `.kp-ibtn` (14239).

### Oyna

| Vazifa | Ishlatiladi | Satr |
|---|---|---|
| Oyna, forma ✔ | `makeSheet(title, {wide, drawer})` | 32363 |
| Tasdiq so'rash ✔ | `showConfirmModal(…)`, Promise ko'rinishi `uiConfirm(…)` | 34721, 34765 |

Eski variantlar (`kpModal`, `rbModal`, `kpTasdiq` va boshqalar) yangi joyda
ishlatilmaydi. Brauzerning `alert`, `confirm`, `prompt` oynalari ishlatilmaydi: Telegram
WebView'da ochilmaydi.

### Xabar va holatlar

| Holat | Ishlatiladi | Satr |
|---|---|---|
| Natija xabari | `showToast(matn)`: 3 s, «⚠» bilan boshlansa 5 s | 16291 |
| Qaytarish mumkin bo'lgan amal | `undoToast(matn, fn)`: 6 s, «Qaytarish» | 23615 |
| Yuklanish (ro'yxat) | `.skel`, `skelRoyxat()` | 342, 16746 |
| Yuklanish (tugma) | `.spinner` va «Saqlanmoqda…» | 8190 |
| Bo'sh holat ✔ | `.empty` + `.empty-ico` `.empty-t` `.empty-s` | 2327 |
| Xato | `showToast("⚠ " + sabab)` | |

### Qolganlari

| Nima | Ishlatiladi | Satr |
|---|---|---|
| Karta (ekrandagi mavjudi) | `.list-card`, `.d2-card` (kompyuter), `.m5-card` (telefon), `.kp-card` (Kontent); ko'rinishi bir xil: 14px, `--bd2` | 736, 9706, 13182, 14223 |
| Holat pill ✔ | `.d4-pill` + `.st-<holat>`: 24px, 8px burchak | 12149, 12367 |
| Bosqich belgisi | `kpSt(bosqich)` | 14177 |
| Post / Stories | `.type-pill` | 8582 |
| Segment ✔ | `.kp-seg` | 14224 |
| Matn maydoni | `.f-input`: 44px, 11px burchak | 8106 |
| Sana maydoni | `renderDateFieldHtml()`, `renderDateRangeFieldHtml()` | 15516, 15503 |
| Avatar rasmi | `avatarImg(url)`, rangi `personColor(username)` | 16436, 16414 |
| Ikonka | inline SVG, `SVG_ATTRS`: 24×24, chiziq 1.8, `currentColor` | 15735 |
| Foydalanuvchi matni | doim `escHtml()`; `onclick` ichida `escArg()` | |

## 5. Panel matnlari

- O'zbek lotin, «siz» bilan, qisqa. Tutuq belgisi oddiy `'`.
- Tugma — fe'l bilan: «Saqlash», «Qo'shish», «O'chirish». Rad etish —
  «Bekor qilish»; faqat ko'rish oynasida «Yopish».
- Davom etayotgan amal: «Saqlanmoqda…», bitta `…` belgisi bilan.
- Xato: nima bo'ldi va nima qilish kerak. «Xatolik yuz berdi» yetarli emas.
- Muvaffaqiyat xabari ✔ belgisiz: «Saqlandi». Emoji faqat ogohlantirishda (⚠).
- Sana: «5-noyabr»; zich joyda «5-noy»; oraliq «3–8 okt». Vaqt «14:30».

## 6. Bot xabarlari

`parse_mode: HTML`. Shaxsiy xabar — `sendMsg` (`lib/notify.js:61`), guruhdagi
javob — `tgReply` (`api.js:4166`).

**Tuzilishi:**

```
🆕 <b>Nima bo'ldi</b>
Vazifa yoki post nomi
📁 Loyiha
📅 Muddat: 5-noyabr
```

- Birinchi qator: bitta emoji va qalin sarlavha. Har qatorda bitta fakt.
- Sana doim `sanaKorinish(iso)` (`lib/dates.js`) orqali: «5-noyabr», boshqa yil bo'lsa
  yili bilan. Sarlavha ostiga chiziq (`─────`) qo'yilmaydi.
- Odam yozgan har qanday matn (`title`, `label`, ism) `escHtml` /
  `escHtmlTg` dan o'tadi: aks holda `<` belgisi butun xabarni buzadi.
- Odam ismi bilan yoziladi ✔, `@username` emas: «Ali Valiyev yangi vazifa
  yaratdi».
- Ro'yxatda `•`, bir qatordagi faktlar orasida ` · `.
- Xabar 4096 belgidan oshmaydi; ortig'i «…va yana N ta».
- Mijoz guruhida ichki tafsilot (mas'ul, muddat, xato) yozilmaydi.
- Buyruq namunasi `<code>/task @ali 05.11</code>`, izoh `<i>…</i>`.

**Emoji ma'nosi** (yangisini qo'shishdan oldin shu ro'yxatga qarang):

| Emoji | Ma'nosi | Emoji | Ma'nosi |
|---|---|---|---|
| ✅ | bajarildi, qabul qilindi | 📋 | vazifalar |
| 🆕 | sizga yangi vazifa | 📊 | loyihalar holati |
| 🔄 | holat o'zgardi | 👥 / 👤 | xodimlar / xodim |
| ↩️ | qaytarildi | 📁 | loyiha |
| ⚠️ | ogohlantirish, xato | 📅 | muddat, reja |
| ⏰ | yaqin eslatma | 🪙 | Ncoin |
| 🟢 🔵 🟡 🔴 | loyiha holati (1-bo'lim) | 📺 | TV ekran |

**Tugmalar:**

| Tugma | Matn | Qayerdan |
|---|---|---|
| Ilovaga o'tish ✔ | «📱 Ilovani ochish» | `appOpenButton(path)`, `lib/notify.js:28` |
| Kontent posti ✔ | «📱 Ilovani ochish» va bosqich tugmasi (kodda hali «Ochish») | `kpXabar`, `api.js` (7994) |
| Bosqichga o'tkazish | «Montajga o'tkazish» … | `OTKAZISH`, `lib/kontent.js:76` |
| Ortga | «« Orqaga», «« Bosh menyu» | `TG_ORQAGA`, `api.js:5227` |
| Doimiy menyu | «📋 Vazifalarim», «📊 Loyihalar holati» … | `PASTKI`, `api.js:5248` |

- `callback_data` 64 baytdan oshmaydi. Bosilganda huquq qayta tekshiriladi.
- `web_app` tugmasi guruhda ishlamaydi, u yerda `t.me/<bot>?start=` havolasi.

## 7. Bir xil nomlanadigan tushunchalar

| Tushuncha | Yozuv | Manba |
|---|---|---|
| Vazifa holati | Backlog · Boshlanmagan · Jarayonda · Tekshiruvda · Bajarilgan · Bajarilmadi · Bekor qilingan | `app.html:18615`, `api.js:71` |
| Loyiha holati | Bajarildi · Oldinda · Rejada · Ortda · Jiddiy ortda · Qarz | `app.html:17222`, `api.js:5154`, TV |
| Kontent bosqichi | G'oya · Ssenariy · Syomka · Montaj · Dizayn · Tekshiruv · Mijozda · Joylandi | `lib/kontent.js:20`, `app.html:35506` |
| `montajchi` roli ✔ | Montajor (bazadagi kod `montajchi` o'zgarmaydi) | A3 |
| `smm` roli ✔ | SMM | A10 |
| Vazifa muhimligi ✔ | Daraja | A7 |

Bittasi o'zgarsa, manbalarning hammasi shu ishning o'zida o'zgaradi.

## 8. Mos kelmayotgan joylar

Hali tuzatilmagan. Tuzatilgani shu ro'yxatdan o'chiriladi.
`app.html` — `private/app.html`; `api.js`, `lib/` — `netlify/functions/` ichida.

### A. Bir nechta variant: egasi tanlagan, kod hali o'tkazilmagan

| № | Nima | Qaror (2026-12-29) | Hozirgi variantlar va joyi |
|---|---|---|---|
| A1 | Tugma | `.btn` va `.kp-btn` | `.btn` `app.html:8155` · `.kp-btn` `:14212` · `.m5-btn` `:13358` · `.d4-btn-primary` `:12065` · `.np2-btn-primary` `:3588` · `.ntf-btn` `:6814` · `.pf5-btn` `:13829` · `.kal-newbtn` `:10724` · `.kal-d4-btn` `:12942` · `.kal-pop-btn` `:11042` · `.cf-btn` `:13604` · `.pd-btn` `:9398` · `.kr-btn` `:34863` |
| A2 | Asosiy shrift | Sora sarlavhada, Onest matnda | Sora: `CLAUDE.md:204`, `docs/UI-USLUB.md`, `app.html:320` · Onest: `app.html:12050`, `:12397`, `:14171` va boshqa ekranlar |
| A3 | `montajchi` roli | Montajor | «Montajor»: `app.html:15881`, `:26289`, `:27932`, `:30761`, `api.js:1515`, `:7302` · «Montajchi»: `app.html:27089`, `:27196`, `:27675`, `:35510`, `:36068`, `:37586`, `api.js:1331`, `:8146`, `lib/kontent.js:67` |
| A4 | Oyna | `makeSheet` | `makeSheet` `app.html:32363` · `kpModal` `:36725` · `rbModal` `:31113` · `ntfOpenSheet` `:21878` · `.kal-form` `:11062` · `#np-overlay` `:13540` |
| A5 | Tasdiq so'rash | `showConfirmModal` | `showConfirmModal` `app.html:34721` · `kpTasdiq` `:36733` · `mk-confirm` `:12355` |
| A6 | Muvaffaqiyat toast'i | «Saqlandi», belgisiz | «✅ Saqlandi» `app.html:20691`, `:22363`, `:29194` · «Saqlandi» `:36114`, `:37188`, `:37875` · «✅ Saqlandi!» `:34477` |
| A7 | Vazifa muhimligi | Daraja | «Daraja»: `app.html:18891`, `:19169`, `:19493`, `:21408`, `api.js:4944` · «Ustuvorlik»: `app.html:19229`, `:19362`, `:20236`, `:20422`, `:20824`, `:21579` |
| A8 | Botda odam nomi | Ism | `@username`: `api.js:9514`, `:9716`, `:9839`, `lib/notify.js:164` · ism: `api.js:4928`, `:10814`, jamoa ro'yxati |
| A9 | Botdan ilovaga o'tish | «📱 Ilovani ochish» | «📱 Ilovani ochish» `lib/notify.js:30` · «Ochish» `api.js:5719`, `:7994` |
| A10 | SMM roli | SMM | «SMM manager»: `app.html:15883`, `:27694`, `api.js:1333`, `:1513` · «SMM»: `app.html:35506`, `:36068`, `lib/kontent.js` |
| A11 | Holat pill | `.d4-pill` | `.st-pill` 22px/7 `app.html:8524` · `.d4-pill` 24px/8 `:12149`, `:12367` · `.m5-pill` 24px/8 `:13636` |
| A12 | Segment | `.kp-seg` | `app.html:2841`, `:7713`, `:9591`, `:10684`, `:14224`, `:6607`, `:1603`, `:13216`, `:12926`, `:12686` (10 xil) |
| A13 | Bo'sh holat | `.empty` | `app.html:2327`, `:1951`, `:4727`, `:5257`, `:7056`, `:11221`, `:11712`, `:12175`, `:12698`, `:13348`, `:14241` |

### B. Aniq xato: tuzatilmagan qoldiq

2026-12-29 da ro'yxatdagi 16 ta xato tuzatildi; quyidagilari qoldi.

| № | Muammo | Nega qoldi |
|---|---|---|
| B2 | Guruhlar kartasida (`.tgg`, `.tgg-tag.off`) `--c1`, `--c2` tokenlari aniqlanmagan, fon chizilmaydi | Guruhlar bo'limi egasi bilan birga ko'rib chiqiladi |
| B12 | Tokensiz rang qolgan joylar: atmosferali stories `#7c3aed` to'ldirmasi (`.mkg-cell`, `.trk-d4-cell`, `.m5-cell`, `.h4-num`), `.elon-*` Telegram ko'rinishi, chiziqli naqshlar | Teng token yo'q: `--type-story` qorong'i temada och, ustidagi oq yozuv o'qilmaydi |
| B13 | Avatar harfi 1 ta yoki 2 ta; 17 ta avatar klassi | Kichik avatarga ikki harf sig'maydi, qaysi o'lchamdan ikki harf bo'lishini egasi tanlaydi |

### C. Hujjatdagi eskirgan gaplar

- `CLAUDE.md`: `app.html` «~27 ming», `api.js` «~8 ming» satr — amalda 38 244
  va 11 249; migratsiyalar «0034» gacha — amalda 0048; «alohida web-login yo'q» —
  2026-12-12 dan telefon va kod bilan kirish bor.
- `docs/UI-USLUB.md`: shrift faqat Sora deyilgan; Kontent bosqichi ranglari va
  1280px+ shkalasi yo'q.

## 9. Tekshirilmagan

Brauzerda (2026-12-29, lokal baza) ko'rilgan: Bugun, Vazifalar, yangi vazifa,
Kalendar formasi, post belgilash, Faollik, Tabel (bo'sh oy), Profil, mijoz
fikri. Qolgan ekranlar kod o'qib ro'yxatga olingan. Ekran o'quvchi, kontrast
va TV loyihasining to'liq uslubi ko'rilmagan (TV'da faqat holat nomlari
solishtirilgan, ular mos).
