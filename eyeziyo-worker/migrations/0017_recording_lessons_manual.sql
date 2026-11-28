-- Qo'lda biriktirilgan darslar (recording_lessons.status = 'manual').
--
-- Apply once:
--   npx wrangler d1 execute eyeziyo-db --remote --file=migrations/0017_recording_lessons_manual.sql

ALTER TABLE recording_lessons ADD COLUMN course_name TEXT DEFAULT '';
ALTER TABLE recording_lessons ADD COLUMN topic TEXT DEFAULT '';
