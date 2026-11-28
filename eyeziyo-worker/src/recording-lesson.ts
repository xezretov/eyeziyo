/**
 * Yozuvga darsni admin qo'lda biriktiradi: HEMIS jadvalidan tanlab yoki
 * HEMIS'da hali yo'q o'qituvchi / fan / guruhni yangi yaratib. Gemini ishlatilmaydi.
 */

import { HemisEnv, hemisConfigured, hemisFetchPage } from "./hemis-client";
import { ScheduleItem, TZ_OFFSET } from "./schedule-match";

interface Env extends HemisEnv {
  DB: D1Database;
}

// Parol xeshi yaroqsiz — qo'lda qo'shilgan o'qituvchi bu yozuv bilan tizimga kira olmaydi.
const NO_LOGIN = "manual-no-login";

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

const clean = (v: any, max = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * GET .../recordings/:id/schedule?date=YYYY-MM-DD[&all=1]
 * Shu kundagi HEMIS darslari: odatda yozuv xonasi, all=1 bo'lsa barcha xonalar.
 */
export async function handleDaySchedule(request: Request, admin: any, env: Env, id: number): Promise<Response> {
  if (!hemisConfigured(env)) return json({ detail: "HEMIS_API_TOKEN sozlanmagan" }, 503);
  const url = new URL(request.url);
  const date = url.searchParams.get("date") || "";
  const day = Date.parse(`${date}T00:00:00Z`) / 1000;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day)) {
    return json({ detail: "date=YYYY-MM-DD kerak" }, 400);
  }
  const rec = await env.DB.prepare("SELECT source_name FROM audiotap_recordings WHERE id = ?")
    .bind(id).first<any>();
  if (!rec) return json({ detail: "Yozuv topilmadi" }, 404);

  const params: Record<string, number> = { lesson_date_from: day, lesson_date_to: day };
  if (url.searchParams.get("all") !== "1") {
    const room = await env.DB.prepare(
      "SELECT hemis_code FROM auditoriums WHERE institution_id = ? AND name = ? AND hemis_code IS NOT NULL LIMIT 1"
    ).bind(admin.institution_id, clean(rec.source_name)).first<any>();
    if (!room) return json({ lessons: [], detail: "Xona HEMIS'da topilmadi" });
    params._auditorium = room.hemis_code;
  }

  const items: ScheduleItem[] = [];
  try {
    for (let page = 1; page <= 6; page++) {
      const p = await hemisFetchPage<ScheduleItem>(env, "v1/data/schedule-list", params, page, 200);
      items.push(...p.items);
      if (page >= p.pageCount) break;
    }
  } catch (e: any) {
    return json({ detail: `HEMIS jadvalini olib bo'lmadi: ${e?.message || e}` }, 502);
  }

  const lessons = new Map<string, any>();
  for (const it of items) {
    if (!it.lessonPair?.start_time) continue;
    const key = [it.lessonPair.start_time, it.subject?.id, it.employee?.id, it.auditorium?.code].join("|");
    const l = lessons.get(key) || {
      pair_name: it.lessonPair.name, start_time: it.lessonPair.start_time, end_time: it.lessonPair.end_time,
      room: it.auditorium?.name || "", subject_name: clean(it.subject?.name),
      employee_hemis_id: it.employee?.id ?? null, employee_name: it.employee?.name || "", groups: new Set<string>(),
    };
    if (it.group?.name) l.groups.add(it.group.name);
    lessons.set(key, l);
  }

  // HEMIS o'qituvchisini tizimdagi foydalanuvchiga bog'lash.
  const ids = [...new Set([...lessons.values()].map((l) => l.employee_hemis_id).filter(Boolean))];
  const users = new Map<number, { id: number; name: string }>();
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const rows = await env.DB.prepare(
      `SELECT id, name, hemis_id FROM users WHERE institution_id = ? AND role = 'teacher'
         AND hemis_id IN (${part.map(() => "?").join(",")})`
    ).bind(admin.institution_id, ...part).all<any>();
    for (const u of rows.results || []) users.set(u.hemis_id, u);
  }

  return json({
    lessons: [...lessons.values()]
      .map((l) => ({
        ...l,
        group_names: [...l.groups].sort().join(", "),
        groups: undefined,
        teacher_user_id: users.get(l.employee_hemis_id)?.id ?? null,
        teacher_name: users.get(l.employee_hemis_id)?.name || l.employee_name,
      }))
      .sort((a, b) => a.start_time.localeCompare(b.start_time) || a.room.localeCompare(b.room)),
  });
}

/**
 * GET .../recordings/:id/students — darsdagi guruhlar talabalari (davomat emas, ro'yxat).
 * HEMIS guruhi bo'lsa to'g'ridan-to'g'ri HEMIS'dan, aks holda bazadan.
 */
export async function handleRecordingStudents(admin: any, env: Env, id: number): Promise<Response> {
  const row = await env.DB.prepare("SELECT group_names FROM recording_lessons WHERE audiotap_id = ?")
    .bind(id).first<any>();
  const names = String(row?.group_names || "").split(",").map((g) => g.trim()).filter(Boolean).slice(0, 30);
  const groups: { name: string; source: string; students: string[] }[] = [];
  for (const name of names) {
    const g = await env.DB.prepare(
      "SELECT id, hemis_id FROM groups_v2 WHERE institution_id = ? AND name = ? ORDER BY hemis_id IS NULL LIMIT 1"
    ).bind(admin.institution_id, name).first<any>();
    let students: string[] | null = null;
    let source = "hemis";
    if (g?.hemis_id && hemisConfigured(env)) {
      try {
        const found: string[] = [];
        for (let page = 1; page <= 5; page++) {
          const p = await hemisFetchPage<any>(env, "v1/data/student-list", { _group: g.hemis_id }, page, 200);
          // Filtr ishlamay qolsa boshqa guruh talabalari aralashmasin.
          found.push(...p.items.filter((s) => s.group?.id === g.hemis_id).map((s) => s.full_name));
          if (page >= p.pageCount) break;
        }
        students = found;
      } catch (e: any) {
        console.error(`HEMIS talabalar xatosi (${name}):`, e?.message || e);
      }
    }
    if (!students) {
      source = "baza";
      const rows = g ? await env.DB.prepare(
        `SELECT u.name FROM student_groups sg JOIN users u ON u.id = sg.student_id
          WHERE sg.group_id = ? AND COALESCE(u.type, '') != 'inactive'`
      ).bind(g.id).all<any>() : { results: [] as any[] };
      students = (rows.results || []).map((r: any) => r.name);
    }
    groups.push({ name, source, students: students.sort((a, b) => a.localeCompare(b)) });
  }
  return json({ groups });
}

/** Nomi bo'yicha (harf kattaligisiz) topadi, bo'lmasa yaratadi. */
async function findOrCreate(
  db: D1Database, table: "subjects" | "groups_v2", instId: number, instType: string | null, name: string
): Promise<number> {
  // SQLite lower() faqat ASCII; lotin o'zbek nomlari uchun yetarli.
  const found = await db.prepare(
    `SELECT id FROM ${table} WHERE institution_id = ? AND lower(trim(name)) = lower(?) LIMIT 1`
  ).bind(instId, name).first<{ id: number }>();
  if (found) return found.id;
  const created = table === "subjects"
    ? await db.prepare("INSERT INTO subjects (institution_id, type, name) VALUES (?, ?, ?) RETURNING id")
        .bind(instId, instType, name).first<{ id: number }>()
    : await db.prepare("INSERT INTO groups_v2 (institution_id, name) VALUES (?, ?) RETURNING id")
        .bind(instId, name).first<{ id: number }>();
  return created!.id;
}

/** POST .../recordings/:id/lesson — darsni qo'lda biriktirish. */
export async function handleSaveRecordingLesson(
  request: Request, admin: any, env: Env, id: number
): Promise<Response> {
  const instId = admin.institution_id;
  if (!instId) return json({ detail: "Muassasa sozlanmagan" }, 400);
  const b = (await request.json().catch(() => null)) as any;
  const teacherName = clean(b?.teacher_name, 120);
  const subject = clean(b?.subject_name);
  const topic = clean(b?.topic);
  const course = clean(b?.course_name, 30);
  const groups = [...new Set(String(b?.group_names ?? "").split(",").map((g) => clean(g, 60)).filter(Boolean))].slice(0, 30);
  const at = new Date(String(b?.lesson_at || ""));
  if ((!b?.teacher_user_id && !teacherName) || !subject || Number.isNaN(at.getTime())) {
    return json({ detail: "O'qituvchi, fan va dars vaqti majburiy" }, 400);
  }

  const rec = await env.DB.prepare(
    `SELECT a.id, j.status AS analysis_status FROM audiotap_recordings a
       LEFT JOIN audio_analyses j ON j.audiotap_id = a.id WHERE a.id = ?`
  ).bind(id).first<any>();
  if (!rec) return json({ detail: "Yozuv topilmadi" }, 404);
  if (rec.analysis_status && rec.analysis_status !== "failed") {
    return json({ detail: "Yozuv tahlilga yuborilgan — dars ma'lumotini o'zgartirib bo'lmaydi" }, 409);
  }

  const inst = await env.DB.prepare("SELECT type FROM institutions WHERE id = ?").bind(instId).first<any>();
  const instType = (inst?.type as string) || null;

  let teacher: { id: number; name: string } | null = null;
  if (b.teacher_user_id) {
    teacher = await env.DB.prepare(
      "SELECT id, name FROM users WHERE id = ? AND role = 'teacher' AND institution_id = ?"
    ).bind(Number(b.teacher_user_id), instId).first<any>();
    if (!teacher) return json({ detail: "O'qituvchi topilmadi" }, 404);
  } else {
    teacher = await env.DB.prepare(
      "SELECT id, name FROM users WHERE institution_id = ? AND role = 'teacher' AND lower(trim(name)) = lower(?) LIMIT 1"
    ).bind(instId, teacherName).first<any>();
    if (!teacher) {
      teacher = await env.DB.prepare(
        `INSERT INTO users (email, password_hash, name, role, avatar, groups, course_type, institution_id, type)
         VALUES (?, ?, ?, 'teacher', ?, '[]', '', ?, ?) RETURNING id, name`
      ).bind(`manual-${crypto.randomUUID()}@manual.local`, NO_LOGIN, teacherName,
        teacherName.charAt(0).toUpperCase(), instId, instType).first<any>();
    }
  }

  const subjectId = await findOrCreate(env.DB, "subjects", instId, instType, subject);
  const links = [env.DB.prepare("INSERT OR IGNORE INTO teacher_subjects (teacher_id, subject_id) VALUES (?, ?)")
    .bind(teacher!.id, subjectId)];
  for (const name of groups) {
    const groupId = await findOrCreate(env.DB, "groups_v2", instId, instType, name);
    links.push(env.DB.prepare(
      "INSERT OR IGNORE INTO teacher_groups (teacher_id, group_id, subject_id) VALUES (?, ?, ?)"
    ).bind(teacher!.id, groupId, subjectId));
  }

  const local = new Date(at.getTime() + TZ_OFFSET * 1000).toISOString();
  links.push(env.DB.prepare(
    `INSERT OR REPLACE INTO recording_lessons (audiotap_id, status, lesson_date, pair_name, start_time, end_time,
       subject_name, employee_name, teacher_user_id, group_names, course_name, topic, checked_at)
     VALUES (?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
  ).bind(id, local.slice(0, 10), clean(b.pair_name, 30), clean(b.start_time, 5) || local.slice(11, 16),
    clean(b.end_time, 5), subject, teacher!.name, teacher!.id, groups.join(", "), course, topic));
  await env.DB.batch(links);

  return json({ teacher_user_id: teacher!.id, teacher_name: teacher!.name });
}
