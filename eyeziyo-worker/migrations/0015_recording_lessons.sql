-- Audiotap yozuvi <-> HEMIS dars jadvali bog'lanishi (src/schedule-match.ts).
-- Bir yozuvga bitta qator. status: matched | no_lesson | no_room
--
-- Apply once:
--   npx wrangler d1 execute eyeziyo-db --remote --file=migrations/0015_recording_lessons.sql

CREATE TABLE IF NOT EXISTS recording_lessons (
  audiotap_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  auditorium_code INTEGER,
  lesson_date TEXT DEFAULT '',        -- YYYY-MM-DD (Toshkent)
  pair_name TEXT DEFAULT '',
  start_time TEXT DEFAULT '',
  end_time TEXT DEFAULT '',
  subject_hemis_id INTEGER,
  subject_name TEXT DEFAULT '',
  employee_hemis_id INTEGER,
  employee_name TEXT DEFAULT '',
  teacher_user_id INTEGER,            -- users.id (hemis_id bo'yicha), topilsa
  group_names TEXT DEFAULT '',
  training_type TEXT DEFAULT '',
  schedule_ids TEXT DEFAULT '',
  overlap_seconds INTEGER DEFAULT 0,
  checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
