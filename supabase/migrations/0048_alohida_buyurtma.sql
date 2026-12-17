-- Alohida (bir martalik) buyurtmalar — egasi, 2026-12-17.
--
-- Oylik kontent rejasidan tashqari, loyihalarimizda yo'q odamlarga bitta-
-- ikkita video olib beriladi (masalan to'y, tadbir). Ular:
--   • Kontent doskasida oddiy post kabi bosqichlardan o'tadi;
--   • Ncoin oddiy post kabi beriladi;
--   • Tabelda xodim qatorida «Alohida ishlar» bo'lib alohida ko'rinadi;
--   • loyiha foizi, reja, treker, TV va botga TA'SIR QILMAYDI.
--
-- Kontent post mexanikasi (bosqich, mas'ul, muddat, izoh, syomka
-- kalendari) loyiha va plan orqali ishlaydi. Har biriga yangi yo'l
-- yozish o'rniga bitta TIZIM loyihasi ochiladi: «Alohida buyurtmalar».
-- U `is_active = false` — shu bilan treker, TV (nasaf-wall-screen),
-- bot ro'yxatlari, davr rollover va Tabel loyiha jadvali uni ko'rmaydi
-- (hammasi is_active bo'yicha filtrlaydi). Arxiv ro'yxati esa `alohida`
-- bo'yicha chiqarib tashlanadi. Davr (project_cycles) ochilmaydi —
-- plan kalendar oyi bo'yicha yoziladi, katak (checks) yozilmaydi.
--
-- Buyurtmachi nomi postning o'zida (`buyurtmachi`) — erkin matn.
-- Qayta yuritishga chidamli.

alter table projects add column if not exists alohida boolean not null default false;
alter table kontent_posts add column if not exists buyurtmachi text;

insert into projects (slug, label, anchor_date, posts_target, stories_target, color, has_plan, task_only, is_active, alohida)
values ('alohida', 'Alohida buyurtmalar', current_date, 0, 0, '#64748B', true, false, false, true)
on conflict (slug) do update set alohida = true, is_active = false;
