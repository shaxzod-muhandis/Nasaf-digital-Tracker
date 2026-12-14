-- ═══════════════════════════════════════════════════════════════════
-- KONTENT PLAN — 2026-12-14, egasi
--
-- Loyihaning oylik kontent plani endi Notion'da emas, Tracker'da
-- yoziladi. Plan loyiha DAVRIGA (project_cycles) bog'lanadi — loyiha
-- davri kalendar oyidan farq qilishi mumkin (Tez Taksi: 11-dek – 10-yan).
--
-- Har post "yetkazib berish" kabi bosqichma-bosqich yuradi:
--   reels:            goya → ssenariy → syomka → montaj → tekshiruv → mijozda → joylandi
--   karusel / dizayn: goya → ssenariy → dizayn → tekshiruv → mijozda → joylandi
-- Post "joylandi" bo'lganda loyihaning post katagi (checks) O'ZI
-- belgilanadi — qo'lda post belgilash plani bor loyihada yopiladi.
-- Stories oqimga kirmaydi (hozirgidek qo'lda).
--
-- Mas'ul — loyiha jamoasidagi rol (permissions.role) bo'yicha; zamena
-- bo'lsa postda qo'lda almashtiriladi va sababi yoziladi (Tabel uchun).
-- ═══════════════════════════════════════════════════════════════════

create table if not exists kontent_plans (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references projects(id) on delete cascade,
  -- Plan davr SANALARIGA bog'lanadi: keyingi oy plani oldindan
  -- yoziladi, o'sha paytda keyingi davr (project_cycles) hali ochilmagan.
  -- Davr ochilgach cycle_id to'ldiriladi.
  period_start date not null,
  period_end   date not null,
  cycle_id    uuid references project_cycles(id) on delete set null,
  -- Notion sahifasining tepasidagi matn bloklari.
  -- oy_rejasi:  {vazifa, aksiya, hajm, ritm, mijozdan}
  -- rubrikalar: [{nom, tavsif}]
  -- nimalar:    [{sarlavha, matn}] — "Kontent orqali nimalar olib chiqamiz"
  oy_rejasi   jsonb not null default '{}'::jsonb,
  rubrikalar  jsonb not null default '[]'::jsonb,
  nimalar     jsonb not null default '[]'::jsonb,
  created_by  uuid references users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (project_id, period_start)
);
create index if not exists idx_kontent_plans_project on kontent_plans(project_id);

create table if not exists kontent_posts (
  id           uuid primary key default gen_random_uuid(),
  plan_id      uuid not null references kontent_plans(id) on delete cascade,
  project_id   uuid not null references projects(id) on delete cascade,
  nomer        int  not null,
  sana         date,                       -- joylash sanasi
  mavzu        text not null default '',
  format       text not null default 'reels',
  rubrika      text,
  goya_havola  text,                       -- jadvaldagi "G'oya" (havola)
  tavsif       text,
  -- Post kartasidagi G'oya bloki: {qisqacha, maqsad, hook, referenslar:[url]}
  goya         jsonb not null default '{}'::jsonb,
  ssenariy     text,                       -- muharrirdan HTML
  bosqich      text not null default 'goya',
  bosqich_vaqti timestamptz not null default now(),  -- shu bosqichga kirgan vaqt
  -- Qo'lda o'zgartirilgan mas'ul/muddat: {bosqich: {userId, sabab, izoh}}
  -- va {bosqich: 'YYYY-MM-DD'}. Bo'sh bo'lsa — jamoadan / sanadan o'zi.
  masullar     jsonb not null default '{}'::jsonb,
  muddatlar    jsonb not null default '{}'::jsonb,
  syomka_vaqt  text,
  syomka_joy   text,
  fayl_havola  text,
  fayl_izoh    text,
  qaytarilgan  boolean not null default false,
  qaytarish_sababi text,
  bekor        boolean not null default false,
  -- Rejadan ortiq post qaysi davr hisobiga yoziladi (egasi, 2026-12-14):
  -- 'joriy' — shu davrga qo'shimcha ish, 'keyingi' — keyingi davr
  -- rejasiga. Reja ichidagi postda NULL.
  hisob        text,
  -- Joylanganda belgilangan katak (checks). keyingi davr hali
  -- ochilmagan bo'lsa katak_kutilmoqda = true, davr ochilganda yoziladi.
  katak_cycle_id uuid references project_cycles(id) on delete set null,
  katak_seq    int,
  katak_kutilmoqda boolean not null default false,
  joylandi_at  timestamptz,
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table kontent_posts drop constraint if exists kontent_posts_format_check;
alter table kontent_posts add constraint kontent_posts_format_check
  check (format in ('reels', 'karusel', 'dizayn'));
alter table kontent_posts drop constraint if exists kontent_posts_bosqich_check;
alter table kontent_posts add constraint kontent_posts_bosqich_check
  check (bosqich in ('goya', 'ssenariy', 'syomka', 'montaj', 'dizayn', 'tekshiruv', 'mijozda', 'joylandi'));
alter table kontent_posts drop constraint if exists kontent_posts_hisob_check;
alter table kontent_posts add constraint kontent_posts_hisob_check
  check (hisob is null or hisob in ('joriy', 'keyingi'));
create index if not exists idx_kontent_posts_plan on kontent_posts(plan_id, nomer);
create index if not exists idx_kontent_posts_project on kontent_posts(project_id);

-- Izohlar va tarix — post kartasining pastki bloki.
create table if not exists kontent_tarix (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references kontent_posts(id) on delete cascade,
  user_id     uuid references users(id) on delete set null,
  tur         text not null,   -- izoh, yaratildi, otdi, qaytdi, masul, bekor, tiklandi, joylandi, joylanmagan, tahrir
  bosqichdan  text,
  bosqichga   text,
  matn        text,
  created_at  timestamptz not null default now()
);
create index if not exists idx_kontent_tarix_post on kontent_tarix(post_id, created_at);

alter table kontent_plans enable row level security;
alter table kontent_posts enable row level security;
alter table kontent_tarix enable row level security;
