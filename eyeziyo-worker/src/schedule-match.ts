/**
 * Audiotap yozuvlarini HEMIS dars jadvaliga bog'lash.
 *
 * Moslik: xona (audiotap source_name == auditoriums.name) + sana + juftlik vaqti.
 * Jadval to'liq sinxronlanmaydi — faqat kerakli xona/kun HEMIS'dan so'raladi.
 */

import { HemisEnv, hemisConfigured, hemisFetchPage } from "./hemis-client";

interface MatchEnv extends HemisEnv {
  DB: D1Database;
}

export interface ScheduleItem {
  id: number;
  subject?: { id: number; name: string };
  group?: { id: number; name: string };
  trainingType?: { name: string };
  lessonPair?: { name: string; start_time: string; end_time: string };
  employee?: { id: number; name: string };
  auditorium?: { code: number; name: string };
  lesson_date: number; // UTC yarim tun (sekund)
}

// HEMIS juftlik vaqtlari mahalliy (Asia/Tashkent, UTC+5, yozgi vaqt yo'q).
export const TZ_OFFSET = 5 * 3600;
// Juda qisqa to'qnashuv (masalan test yozuvi) dars hisoblanmaydi.
const MIN_OVERLAP = 600;
const BATCH = 6;

function clock(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 3600 + m * 60;
}

export interface Lesson {
  items: ScheduleItem[];
  overlap: number;
}

/** Yozuv oralig'iga eng ko'p mos keladigan darsni tanlaydi (start/end — epoch sekund). */
export function pickLesson(items: ScheduleItem[], start: number, end: number): Lesson | null {
  // Ma'ruzada har bir guruh alohida qator: vaqt+fan+o'qituvchi bo'yicha yig'iladi.
  const lessons = new Map<string, Lesson>();
  for (const it of items) {
    if (!it.lessonPair?.start_time || !it.lessonPair?.end_time) continue;
    const from = it.lesson_date + clock(it.lessonPair.start_time) - TZ_OFFSET;
    const to = it.lesson_date + clock(it.lessonPair.end_time) - TZ_OFFSET;
    const overlap = Math.min(end, to) - Math.max(start, from);
    if (overlap < MIN_OVERLAP || overlap < (end - start) * 0.5) continue;
    const key = `${from}|${it.subject?.id}|${it.employee?.id}`;
    const lesson = lessons.get(key) || { items: [], overlap };
    lesson.items.push(it);
    lessons.set(key, lesson);
  }
  return [...lessons.values()].sort(
    (a, b) => b.overlap - a.overlap || b.items.length - a.items.length
  )[0] || null;
}

async function matchOne(env: MatchEnv, rec: any): Promise<void> {
  const save = (status: string, f: Record<string, any> = {}) => {
    const row: Record<string, any> = { audiotap_id: rec.id, status, ...f };
    const cols = Object.keys(row);
    return env.DB.prepare(
      `INSERT INTO recording_lessons (${cols.join(",")}, checked_at)
       VALUES (${cols.map(() => "?").join(",")}, CURRENT_TIMESTAMP)
       ON CONFLICT(audiotap_id) DO UPDATE SET
         ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}, checked_at = CURRENT_TIMESTAMP
       WHERE recording_lessons.status != 'manual'`
    ).bind(...cols.map((c) => row[c] ?? null)).run();
  };

  const room = await env.DB.prepare(
    "SELECT institution_id, hemis_code FROM auditoriums WHERE name = ? AND hemis_code IS NOT NULL LIMIT 1"
  ).bind(String(rec.source_name || "").trim()).first<any>();
  const start = Math.floor(Date.parse(rec.started_at) / 1000);
  if (!room || !Number.isFinite(start)) {
    await save("no_room");
    return;
  }
  const end = start + Math.round(Number(rec.duration_seconds) || 0);
  const day = Math.floor((start + TZ_OFFSET) / 86400) * 86400;
  const lessonDate = new Date(day * 1000).toISOString().slice(0, 10);

  const page = await hemisFetchPage<ScheduleItem>(
    env, "v1/data/schedule-list",
    { _auditorium: room.hemis_code, lesson_date_from: day, lesson_date_to: day },
    1, 200
  );
  const lesson = pickLesson(page.items, start, end);
  if (!lesson) {
    await save("no_lesson", { auditorium_code: room.hemis_code, lesson_date: lessonDate });
    return;
  }
  const first = lesson.items[0];
  const teacher = first.employee?.id
    ? await env.DB.prepare(
        "SELECT id FROM users WHERE institution_id = ? AND role = 'teacher' AND hemis_id = ? LIMIT 1"
      ).bind(room.institution_id, first.employee.id).first<{ id: number }>()
    : null;

  await save("matched", {
    auditorium_code: room.hemis_code,
    lesson_date: lessonDate,
    pair_name: first.lessonPair?.name,
    start_time: first.lessonPair?.start_time,
    end_time: first.lessonPair?.end_time,
    subject_hemis_id: first.subject?.id,
    subject_name: first.subject?.name?.trim(),
    employee_hemis_id: first.employee?.id,
    employee_name: first.employee?.name,
    teacher_user_id: teacher?.id,
    group_names: [...new Set(lesson.items.map((i) => i.group?.name).filter(Boolean))].sort().join(", "),
    training_type: first.trainingType?.name,
    schedule_ids: lesson.items.map((i) => i.id).join(","),
    overlap_seconds: lesson.overlap,
  });
}

/**
 * Cron: hali tekshirilmagan yozuvlarni bog'laydi. Dars topilmaganlar jadval
 * keyin kiritilishi mumkinligi uchun 3 kun davomida har 6 soatda qayta tekshiriladi.
 */
export async function matchPendingRecordings(env: MatchEnv): Promise<void> {
  if (!hemisConfigured(env)) return;
  const rows = await env.DB.prepare(
    `SELECT a.id, a.source_name, a.started_at, a.duration_seconds
       FROM audiotap_recordings a
       LEFT JOIN recording_lessons l ON l.audiotap_id = a.id
      WHERE a.status != 'skipped'
        AND (l.audiotap_id IS NULL
             OR (l.status NOT IN ('matched', 'manual')
                 AND l.checked_at < datetime('now', '-6 hours')
                 AND a.created_at > datetime('now', '-3 days')))
      ORDER BY a.id DESC LIMIT ?`
  ).bind(BATCH).all<any>();

  for (const rec of rows.results || []) {
    try {
      await matchOne(env, rec);
    } catch (e: any) {
      // Qator yozilmaydi — keyingi cron qayta urinadi.
      console.error(`Jadvalga bog'lash xatosi (yozuv ${rec.id}):`, e?.message || e);
    }
  }
}
