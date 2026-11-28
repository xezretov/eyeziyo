-- Admin tasdig'i bilan boshlanadigan audio tahlillari (src/analyze.ts).
-- status: queued -> submitting -> submitted -> saving -> done | failed
--
-- Apply once:
--   npx wrangler d1 execute eyeziyo-db --remote --file=migrations/0016_audio_analyses.sql

CREATE TABLE IF NOT EXISTS audio_analyses (
  audiotap_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  requested_by INTEGER NOT NULL,       -- tasdiqlagan admin
  teacher_user_id INTEGER NOT NULL,
  topic TEXT NOT NULL,
  group_name TEXT DEFAULT '',
  lesson_at TEXT NOT NULL,             -- UTC "YYYY-MM-DD HH:MM:SS"
  model TEXT DEFAULT '',
  batch_name TEXT DEFAULT '',
  lesson_id INTEGER,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  error TEXT DEFAULT '',
  timeline TEXT DEFAULT '',           -- JSON: dars bosqichlari, video ulushi
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audio_analyses_status ON audio_analyses(status, updated_at);
