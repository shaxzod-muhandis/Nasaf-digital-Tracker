-- Keyingi oy hisobiga belgilangan post/stories (egasi, 2026-12-16).
--
-- Reja to'lgan yoki oy qarzli turgan paytda chiqqan kontent uchun so'raladi:
-- shu oyga (qo'shimcha ish / qarzni yopish) yoki keyingi oy hisobiga.
-- «Keyingi oy» tanlansa katak hozir yozilmaydi — shu jadvalda kutadi va
-- qarz yopilib keyingi davr ochilganda o'sha davrga joylanadi (Ncoin ham
-- o'shanda beriladi — Kontent plan'dagi «katak kutilmoqda» kabi).
-- Qayta yuritishga chidamli (if not exists).

create table if not exists kutilgan_kataklar (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references projects(id) on delete cascade,
  type              text not null check (type in ('k', 's')),
  -- Belgilangan paytdagi faol davr: joylash shundan KEYINGI davrga bo'ladi.
  dan_cycle_index   int not null,
  -- /api/checks so'rovi tafsilotlari (kim oldi, montaj, stories turi…).
  sorov             jsonb not null default '{}'::jsonb,
  work_date         date,
  marked_by         uuid references users(id) on delete set null,
  created_at        timestamptz not null default now(),
  joylandi_at       timestamptz,
  joylandi_cycle_id uuid references project_cycles(id) on delete set null,
  joylandi_seq      int,
  xato              text
);

create index if not exists kutilgan_kataklar_ochiq
  on kutilgan_kataklar (project_id, created_at) where joylandi_at is null;

-- Kontent plan: qarzli oy turganda keyingi oy rejasidagi post joylansa —
-- «qarz» tanlanishi mumkin (post o'tgan oy qarzini yopadi).
alter table kontent_posts drop constraint if exists kontent_posts_hisob_check;
alter table kontent_posts add constraint kontent_posts_hisob_check
  check (hisob is null or hisob in ('joriy', 'keyingi', 'qarz'));
