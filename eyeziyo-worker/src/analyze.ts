/**
 * Audio yozuvni Gemini bilan baholash — FAQAT admin tugma bosib tasdiqlaganda.
 *
 * Xarajatni kamaytirish:
 *  - Batch API (standart narxning 50%), natija odatda bir necha daqiqada, ko'pi bilan 24 soatda;
 *  - audio to'g'ridan-to'g'ri baholanadi, to'liq transkript so'ralmaydi (chiqish tokeni eng qimmati);
 *  - bitta yozuv bir marta tahlil qilinadi (xatodan keyingina qayta), kunlik limit bor.
 */

interface AnalyzeEnv {
  DB: D1Database;
  AUDIO_BUCKET?: R2Bucket;
  GEMINI_API_KEY: string;
  MAX_ANALYSES_PER_DAY?: string;
}

const API = "https://generativelanguage.googleapis.com";
export const ANALYSIS_MODEL = "gemini-3.5-flash-lite";
// Batch narxi, USD / 1M token (ai.google.dev/pricing, 2026-11).
const PRICE_IN = 0.15;
const PRICE_OUT = 1.25;

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

async function gemini(env: AnalyzeEnv, url: string, init: RequestInit = {}): Promise<Response> {
  const resp = await fetch(url, {
    ...init,
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, ...(init.headers || {}) },
  });
  if (!resp.ok) {
    throw new Error(`Gemini ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  }
  return resp;
}

/**
 * Mezonlar va qoidalar tatuziyo (worker/src/gemini.ts, evaluateLesson) bilan bir xil;
 * farqi — matn transkript emas, audioning o'zi, video ulushini ham model aniqlaydi.
 */
function prompt(topic: string, minutes: number): string {
  return `Sen pedagogika fanlari bo'yicha tajribali metodist-ekspertsan. O'qituvchi darsini audioyozuv asosida diqqat bilan tinglab baholab, professional metodik tavsiyalar ber.

DARS: ${topic} · ${minutes} daqiqa

OVOZ MANBALARI: audioda O'QITUVCHI (jonli nutq), TALABA (talabalar) va VIDEO (darsda qo'yilgan yozib olingan video/audio) bo'lishi mumkin. Ularni bir-biridan ajrat.

VIDEO/MEDIA QOIDALARI:
- VIDEO parchalari o'qituvchi nutqi EMAS. topic_score, speech_score va method_score uchun dalilni faqat O'QITUVCHI va TALABA nutqidan ol.
- Video qo'yish metodik usul bo'lishi mumkin: o'qituvchi videoni mavzuga bog'lab tanishtirgan va keyin muhokama qilgan bo'lsa, method_score da buni ijobiy hisobla; izohsiz uzoq video — salbiy.
- Video dars vaqtining 30% dan ko'pini egallasa, speech_score 12 dan oshmasin va buni improvements da aniq ko'rsat (necha daqiqa, qaysi vaqt oralig'i).
- interaction_score ni TALABA nutqi ulushi va talabalar necha marta gapirganiga tayanib qo'y.
- media_pct — dars vaqtining necha foizi VIDEO ekanligi (video bo'lmasa 0).

BAHOLASH MEZONLARI (har biri 0 dan 20 gacha BUTUN SON):
- topic_score — Mavzu mosligi va ilmiy terminologiya: dars rejasi/sillabusga mosligi, sohaga oid tayanch kalit so'zlar zichligi va terminlarning to'g'ri kontekstda ishlatilishi.
- speech_score — Nutq maqsadliligi va akademik tozalik: dars vaqtining faqat ilmga yo'naltirilgani; mavzudan tashqari suhbatlar, shaxsiy hikoyalar, uzoq tanbehlar va parazit so'zlar qancha kam bo'lsa, ball shuncha yuqori.
- method_score — Metodik mahorat va tushuntirish uslubi: darsning mantiqiy tuzilishi (kirish, asosiy qism, xulosa) va amaliy/hayotiy misollardan foydalanish darajasi.
- interaction_score — Interaktivlik va talabalar qamrovi: dialog balansi (o'qituvchi/talaba nutqi nisbati) va o'qituvchi bergan savollar soni; monolog emas, faol muloqot.
- feedback_score — Baholash va teskari aloqa: talaba javoblariga munosabat (rag'batlantirish/xatoni tushuntirish), mustahkamlash savollari va uyga vazifa ko'rsatmalari.
- Umumiy ball — yuqoridagi 5 mezonning YIG'INDISI (0-100).

QAT'IY:
- Har bir ballni audioda haqiqatan eshitilgan dalillar asosida hisobla.
- 10 yoki 12 kabi standart "o'rtacha" raqamlardan qochib, real darajaga mos ball qo'y.
- Kuchli mezon uchun 15-20, zaif mezon uchun 2-8 oralig'iga ham tush.
- Audioda dars bo'lmasa (jimlik, shovqin, tasodifiy suhbat), hamma ball 0 bo'lsin va summary da buni yozing.
${minutes <= 2 ? "- BU JUDA QISQA DARS (≤2 daqiqa) — har bir mezon 8 dan oshmasin." : ""}

TAVSIYALAR (advice) TALABLARI:
- Kamida 8, ko'pi bilan 12 ta tavsiya yoz — har bir mezon (mavzu, nutq, metodika, interaktivlik, baholash) bo'yicha kamida bittadan tavsiya bo'lsin.
- Har bir tavsiya professional metodik tilda, aniq va amaliy bo'lsin: nimani, qanday usul bilan va qanday natija kutilishini ko'rsat.
- Umumiy gaplardan ("darsni yaxshilang") qoch — audiodagi aniq holatlarga tayangan, zamonaviy pedagogik metodlarga (interfaol usullar, formativ baholash, faol o'qitish strategiyalari) asoslangan tavsiyalar ber.
- Eng past ball olgan mezonlarga alohida e'tibor qarat.
- strengths va improvements uchun ham kamida 4 tadan band yoz.

- summary: 2-3 gap dars haqida xulosa.
- phases: darsning boshidan oxirigacha xronologik bosqichlari (5–12 ta). from/to — DAQIQADA (0 dan ${minutes} gacha), oraliqlar ketma-ket va butun darsni qoplasin. type: tashkiliy | kirish | yangi mavzu | misol | video | savol-javob | amaliy ish | mustahkamlash | uy vazifasi | mavzudan tashqari | jimlik. note: shu bosqichda nima bo'ldi, 1 gap.
- media_note: video/media ishlatilishi haqida 1-2 gap (qancha vaqt, mavzuga mosmi, o'qituvchi izohladimi); video bo'lmasa bo'sh satr.
- Barcha matn o'zbek tilida (lotin yozuvi).`;
}

const strList = { type: "ARRAY", items: { type: "STRING" } };
const score = { type: "INTEGER" };
const SCHEMA = {
  type: "OBJECT",
  properties: {
    topic_score: score, speech_score: score, method_score: score,
    interaction_score: score, feedback_score: score,
    summary: { type: "STRING" }, strengths: strList, improvements: strList, advice: strList,
    media_pct: score,
    phases: { type: "ARRAY", items: { type: "OBJECT", properties: {
      from: { type: "NUMBER" }, to: { type: "NUMBER" }, type: { type: "STRING" }, note: { type: "STRING" },
    }, required: ["from", "to", "type", "note"] } },
    media_note: { type: "STRING" },
  },
  required: ["topic_score", "speech_score", "method_score", "interaction_score",
    "feedback_score", "summary", "strengths", "improvements", "advice", "media_pct", "phases", "media_note"],
};

const setStatus = (env: AnalyzeEnv, id: number, status: string, error = "") =>
  env.DB.prepare(
    "UPDATE audio_analyses SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?"
  ).bind(status, error.slice(0, 500), id).run();

/** Holatni atomar egallaydi — bir ish ikki marta yuborilmasin (ikki marta pul ketmasin). */
async function claim(env: AnalyzeEnv, id: number, from: string, to: string): Promise<boolean> {
  const r = await env.DB.prepare(
    "UPDATE audio_analyses SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ? AND status = ?"
  ).bind(to, id, from).run();
  return r.meta.changes === 1;
}

async function submitJob(env: AnalyzeEnv, id: number): Promise<void> {
  if (!(await claim(env, id, "queued", "submitting"))) return;
  try {
    const row = await env.DB.prepare(
      `SELECT j.topic, a.r2_key, a.duration_seconds
         FROM audio_analyses j JOIN audiotap_recordings a ON a.id = j.audiotap_id
        WHERE j.audiotap_id = ?`
    ).bind(id).first<any>();
    const obj = row?.r2_key ? await env.AUDIO_BUCKET?.get(row.r2_key) : null;
    if (!obj) throw new Error("R2 da audio topilmadi");
    const mime = obj.httpMetadata?.contentType?.startsWith("audio/")
      ? obj.httpMetadata.contentType : "audio/ogg";

    const start = await gemini(env, `${API}/upload/v1beta/files`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(obj.size),
        "X-Goog-Upload-Header-Content-Type": mime,
      },
      body: JSON.stringify({ file: { display_name: `audiotap-${id}` } }),
    });
    const uploadUrl = start.headers.get("x-goog-upload-url");
    if (!uploadUrl) throw new Error("Gemini upload URL bermadi");
    const uploaded = await gemini(env, uploadUrl, {
      method: "POST",
      headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
      body: await obj.arrayBuffer(),
    });
    const file = ((await uploaded.json()) as any).file;

    const minutes = Math.max(1, Math.round((row.duration_seconds || 0) / 60));
    const request = {
      contents: [{ parts: [
        { text: prompt(row.topic, minutes) },
        { file_data: { mime_type: mime, file_uri: file.uri } },
      ] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 8192,
        responseMimeType: "application/json",
        responseSchema: SCHEMA,
        thinkingConfig: { thinkingLevel: "minimal" },
      },
    };
    const created = await gemini(env, `${API}/v1beta/models/${ANALYSIS_MODEL}:batchGenerateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batch: {
        display_name: `eyeziyo-audiotap-${id}`,
        input_config: { requests: { requests: [{ request, metadata: { key: String(id) } }] } },
      } }),
    });
    const batchName = ((await created.json()) as any).name;
    if (!batchName) throw new Error("Gemini batch nomi qaytmadi");
    await env.DB.prepare(
      `UPDATE audio_analyses SET status = 'submitted', batch_name = ?, model = ?, error = '',
         updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?`
    ).bind(batchName, ANALYSIS_MODEL, id).run();
  } catch (e: any) {
    await setStatus(env, id, "failed", e?.message || String(e));
  }
}

export interface Evaluation {
  overall_score: number; topic_score: number; speech_score: number; method_score: number;
  interaction_score: number; feedback_score: number;
  summary: string; strengths: string[]; improvements: string[]; advice: string[];
  timeline: { phases: { from: number; to: number; type: string; note: string }[]; media_pct: number; media_note: string };
}

/** Model javobini tekshiradi; umumiy ball doim 5 mezon yig'indisi. */
export function parseEvaluation(text: string, minutes: number): Evaluation {
  const d = JSON.parse(text);
  const crit = (v: any) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) throw new Error("Javobda ball yo'q");
    return Math.min(20, Math.max(0, n));
  };
  const list = (v: any) => (Array.isArray(v) ? v.map(String) : []);
  const s = {
    topic_score: crit(d.topic_score), speech_score: crit(d.speech_score),
    method_score: crit(d.method_score), interaction_score: crit(d.interaction_score),
    feedback_score: crit(d.feedback_score),
  };
  // Video ko'p bo'lsa nutq/metodika cheklanadi (model qoidani e'tiborsiz qoldirsa ham) — tatuziyo'dagidek.
  const media = Math.min(100, Math.max(0, Number(d.media_pct) || 0));
  if (media >= 30) s.speech_score = Math.min(s.speech_score, 12);
  if (media >= 50) {
    s.speech_score = Math.min(s.speech_score, 8);
    s.method_score = Math.min(s.method_score, 14);
  }
  const toMin = (v: any) => Math.max(0, Math.round((Number(v) || 0) * 10) / 10);
  const phases = (Array.isArray(d.phases) ? d.phases : [])
    .map((p: any) => ({ from: toMin(p?.from), to: toMin(p?.to),
      type: String(p?.type || "").slice(0, 40), note: String(p?.note || "").slice(0, 300) }))
    .filter((p: any) => p.to > p.from);
  // Model vaqtni noto'g'ri o'qisa — dars uzunligiga moslanadi.
  const maxTo = phases.reduce((a: number, p: any) => Math.max(a, p.to), 0);
  if (maxTo > minutes * 1.05) {
    const k = minutes / maxTo;
    for (const p of phases) { p.from = toMin(p.from * k); p.to = toMin(p.to * k); }
  }
  return {
    ...s,
    overall_score: Object.values(s).reduce((a, b) => a + b, 0),
    summary: String(d.summary || ""),
    strengths: list(d.strengths), improvements: list(d.improvements), advice: list(d.advice),
    timeline: { phases, media_pct: media, media_note: String(d.media_note || "").slice(0, 600) },
  };
}

async function pollJob(env: AnalyzeEnv, job: any): Promise<void> {
  const id = job.audiotap_id;
  const batch = (await (await gemini(env, `${API}/v1beta/${job.batch_name}`)).json()) as any;
  const state = String(batch.metadata?.state || "");
  if (/FAILED|CANCELLED|EXPIRED/.test(state) || batch.error) {
    await setStatus(env, id, "failed", batch.error?.message || state);
    return;
  }
  if (!state.endsWith("SUCCEEDED")) return;
  if (!(await claim(env, id, "submitted", "saving"))) return;

  try {
    const item = batch.response?.inlinedResponses?.inlinedResponses?.[0];
    const usage = item?.response?.usageMetadata || {};
    const inTok = usage.promptTokenCount || 0;
    const outTok = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
    // Sarf javob yaroqsiz bo'lsa ham yoziladi — pul baribir ketgan.
    await env.DB.prepare(
      "UPDATE audio_analyses SET input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE audiotap_id = ?"
    ).bind(inTok, outTok, (inTok * PRICE_IN + outTok * PRICE_OUT) / 1e6, id).run();

    const text = item?.response?.candidates?.[0]?.content?.parts
      ?.map((p: any) => p.text || "").join("");
    if (!text) throw new Error(item?.error?.message || "Gemini bo'sh javob qaytardi");
    const rec = await env.DB.prepare(
      "SELECT duration_seconds FROM audiotap_recordings WHERE id = ?"
    ).bind(id).first<any>();
    const ev = parseEvaluation(text, Math.max(1, Math.round((rec?.duration_seconds || 0) / 60)));
    const lesson = await env.DB.prepare(
      `INSERT INTO lessons (user_id, group_name, topic, course_type, duration_seconds, transcript, created_at)
       VALUES (?, ?, ?, '', ?, '', ?) RETURNING id`
    ).bind(job.teacher_user_id, job.group_name || "", job.topic,
      Math.round(rec?.duration_seconds || 0), job.lesson_at).first<{ id: number }>();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO evaluations (lesson_id, overall_score, topic_score, speech_score, method_score,
           interaction_score, feedback_score, summary, strengths, improvements, advice)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(lesson!.id, ev.overall_score, ev.topic_score, ev.speech_score, ev.method_score,
        ev.interaction_score, ev.feedback_score, ev.summary, JSON.stringify(ev.strengths),
        JSON.stringify(ev.improvements), JSON.stringify(ev.advice)),
      env.DB.prepare(
        `UPDATE audio_analyses SET status = 'done', lesson_id = ?, timeline = ?, error = '',
           updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?`
      ).bind(lesson!.id, JSON.stringify(ev.timeline), id),
    ]);
  } catch (e: any) {
    await setStatus(env, id, "failed", e?.message || String(e));
  }
}

/** Cron: tasdiqlangan ishlarni yuboradi va natijalarni oladi. Yangi tahlil boshlamaydi. */
export async function processAnalyses(env: AnalyzeEnv): Promise<void> {
  // O'rtada uzilib qolgan ishlar avtomatik qayta yuborilmaydi (ikki marta sarf xavfi).
  await env.DB.prepare(
    `UPDATE audio_analyses SET status = 'failed', error = 'Jarayon uzilib qoldi, qayta tasdiqlang',
       updated_at = CURRENT_TIMESTAMP
     WHERE status IN ('submitting','saving') AND updated_at < datetime('now', '-15 minutes')`
  ).run();
  const rows = await env.DB.prepare(
    `SELECT * FROM audio_analyses
      WHERE status = 'submitted' OR (status = 'queued' AND updated_at < datetime('now', '-2 minutes'))
      ORDER BY updated_at LIMIT 8`
  ).all<any>();
  for (const job of rows.results || []) {
    try {
      if (job.status === "queued") await submitJob(env, job.audiotap_id);
      else {
        await pollJob(env, job);
        // Navbat aylansin: hali tayyor bo'lmagan ish ro'yxat oxiriga o'tadi.
        await env.DB.prepare(
          "UPDATE audio_analyses SET updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ? AND status = 'submitted'"
        ).bind(job.audiotap_id).run();
      }
    } catch (e: any) {
      console.error(`Tahlil xatosi (yozuv ${job.audiotap_id}):`, e?.message || e);
    }
  }
}

/** POST /api/admin/audiotap/recordings/:id/analyze — admin tasdig'i. */
export async function handleAnalyzeRecording(
  request: Request, admin: any, env: AnalyzeEnv, ctx: ExecutionContext, id: number
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as any;
  const teacherId = Number(body?.teacher_user_id);
  const topic = String(body?.topic || "").trim().slice(0, 200);
  const group = String(body?.group_name || "").trim().slice(0, 200);
  const at = new Date(String(body?.lesson_at || ""));
  if (body?.confirm !== true) return json({ detail: "Tasdiqlash kerak" }, 400);
  if (!Number.isInteger(teacherId) || !topic || Number.isNaN(at.getTime())) {
    return json({ detail: "O'qituvchi, mavzu va dars vaqti majburiy" }, 400);
  }
  const teacher = await env.DB.prepare(
    "SELECT id FROM users WHERE id = ? AND role = 'teacher' AND institution_id = ?"
  ).bind(teacherId, admin.institution_id).first();
  if (!teacher) return json({ detail: "O'qituvchi topilmadi" }, 404);
  const rec = await env.DB.prepare(
    "SELECT status FROM audiotap_recordings WHERE id = ?"
  ).bind(id).first<any>();
  if (!rec) return json({ detail: "Yozuv topilmadi" }, 404);
  if (rec.status !== "stored") return json({ detail: "Audio hali saqlanmagan" }, 409);

  const limit = parseInt(env.MAX_ANALYSES_PER_DAY || "20", 10);
  const today = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM audio_analyses WHERE updated_at >= date('now') AND status != 'failed'"
  ).first<{ n: number }>();
  if ((today?.n || 0) >= limit) {
    return json({ detail: `Kunlik tahlil limiti (${limit}) tugadi` }, 429);
  }

  // Mavjud ish faqat 'failed' bo'lsa qayta ochiladi.
  const r = await env.DB.prepare(
    `INSERT INTO audio_analyses (audiotap_id, status, requested_by, teacher_user_id, topic, group_name, lesson_at)
     VALUES (?, 'queued', ?, ?, ?, ?, ?)
     ON CONFLICT(audiotap_id) DO UPDATE SET status = 'queued', requested_by = excluded.requested_by,
       teacher_user_id = excluded.teacher_user_id, topic = excluded.topic, group_name = excluded.group_name,
       lesson_at = excluded.lesson_at, batch_name = '', error = '', updated_at = CURRENT_TIMESTAMP
     WHERE audio_analyses.status = 'failed'`
  ).bind(id, admin.id, teacherId, topic, group,
    at.toISOString().slice(0, 19).replace("T", " ")).run();
  if (!r.meta.changes) return json({ detail: "Bu yozuv allaqachon tahlilga yuborilgan" }, 409);

  ctx.waitUntil(submitJob(env, id));
  return json({ status: "queued" }, 202);
}
