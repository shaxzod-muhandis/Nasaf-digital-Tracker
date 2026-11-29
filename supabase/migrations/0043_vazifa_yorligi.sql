-- ═══════════════════════════════════════════════════════════════════
-- FAQAT VAZIFA UCHUN LOYIHA (yorliq) — 2026-11-29, egasi
--
-- Ba'zi ishlar reja bo'yicha olib borilmaydigan "loyiha"ga tegishli
-- (masalan agentlikning o'zi — Nasaf Digital, yoki bir-ikki martalik
-- ish). Vazifa formasidagi loyiha tanlovidan shunday nom yaratilsa,
-- avval u to'liq loyiha bo'lib Loyihalar ro'yxati, Bugun, Ruxsatlar va
-- boshqa joylarda chiqib qolardi (egasi ularni arxivlashga majbur
-- bo'lgan). task_only = true — faqat vazifalar uchun yorliq: vazifa
-- tanlovi, vazifa kartasi va Vazifalar filtrida ko'rinadi, boshqa
-- hech qayerda emas. Kontent rejasi yo'q (has_plan = false).
-- ═══════════════════════════════════════════════════════════════════

alter table projects add column if not exists task_only boolean not null default false;
