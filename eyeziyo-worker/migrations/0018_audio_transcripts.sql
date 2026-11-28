-- Admin tasdig'i bilan olinadigan transkriptlar (src/transcript.ts).
-- status: queued -> submitting -> submitted -> saving -> done | failed
--
-- Apply once:
--   npx wrangler d1 execute eyeziyo-db --remote --file=migrations/0018_audio_transcripts.sql

CREATE TABLE IF NOT EXISTS audio_transcripts (
  audiotap_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  requested_by INTEGER NOT NULL,
  batch_name TEXT DEFAULT '',
  chunks TEXT DEFAULT '[]',            -- JSON: [{start,end}] soniyada
  text TEXT DEFAULT '',                -- [MM:SS MANBA] qatorlari
  note TEXT DEFAULT '',                -- chala qolgan bo'laklar haqida
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  error TEXT DEFAULT '',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audio_transcripts_status ON audio_transcripts(status, updated_at);
