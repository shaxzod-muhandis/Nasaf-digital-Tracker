-- ═══════════════════════════════════════════════════════════════════════
-- 0045 — Loyiha logosi (egasi, 2026-12-14)
-- Har loyihaga o'z logosini qo'yish imkoni: rasm Vercel Blob'da, bu
-- yerda faqat havolasi. Logo yo'q bo'lsa — avvalgidek rangli harf.
-- Qayta yuritishga chidamli.
-- ═══════════════════════════════════════════════════════════════════════
alter table projects add column if not exists logo_url text;
