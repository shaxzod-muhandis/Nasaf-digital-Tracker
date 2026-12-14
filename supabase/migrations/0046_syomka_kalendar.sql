-- ═══════════════════════════════════════════════════════════════════════
-- SYOMKA → KALENDAR (egasi, 2026-12-14)
--
-- Post kartasidagi «Syomka» blokida sana va vaqt aniq bo'lsa, u umumiy
-- kalendarga reja bo'lib tushadi (ishtirokchilar, joy, eslatma bilan).
-- Post shu rejaga bog'lanadi: syomka kartadan o'zgartirilsa reja
-- yangilanadi, kalendarda o'zgartirilsa — post matni ham yangilanadi.
-- Reja o'chirilsa bog'lanish o'z-o'zidan uziladi (on delete set null;
-- events yozuvlari soft delete bo'lgani uchun buni API ham tozalaydi).
-- Qayta yuritishga chidamli: `if not exists`.
-- ═══════════════════════════════════════════════════════════════════════
alter table kontent_posts
  add column if not exists syomka_event_id uuid references events(id) on delete set null;

create index if not exists idx_kontent_posts_syomka_event
  on kontent_posts(syomka_event_id) where syomka_event_id is not null;
