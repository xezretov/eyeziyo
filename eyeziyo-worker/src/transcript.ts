/**
 * Dars transkripti — FAQAT admin tugma bosib tasdiqlaganda.
 *
 * tatuziyo'dagidek audio ~10 daqiqalik bo'laklarga bo'linadi (uzun audioni bitta
 * so'rovda berish qisqarib qolish va takrorlash sikliga olib keladi), hammasi
 * bitta Batch ishida yuboriladi (standart narxning 50%).
 */

import { ANALYSIS_MODEL, API, AnalyzeEnv, gemini, PRICE_IN, PRICE_OUT, uploadAudio } from "./analyze";
import { splitOggOpus } from "./ogg";
import { collapseCycles, hasMarkers, normalizeChunk } from "./timeline";

const CHUNK_SEC = 600;

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

// tatuziyo (worker/src/gemini.ts, transcriptionInstruction) bilan bir xil.
function instruction(subject: string): string {
  return `Sen dars audiosini matnga o'giruvchi transkriberisan. Sen REDAKTOR EMASSAN, faqat eshitgan narsangni so'zma-so'z yozasan va HAR BIR parcha kimdan/nimadan kelayotganini belgilaysan.

Kontekst: ${subject || "umumiy ta'lim"}. Audio auditoriyadagi mikrofondan yozilgan, asosiy til — o'zbek tili.

VAZIFA: Audioyozuvdagi nutqni boshidan oxirigacha, aynan eshitganingdek yoz. Har bir parcha yangi qatorda, oldida vaqt va ovoz manbasi yorlig'i bo'lsin:
[MM:SS MANBA] matn

MANBA faqat quyidagilardan biri:
- O'QITUVCHI — dars o'tayotgan o'qituvchining jonli nutqi (odatda eng baland va eng ko'p gapiradigan ovoz).
- TALABA — talabalarning jonli savol-javobi, izohi (o'qituvchidan boshqa jonli ovoz).
- VIDEO — kolonka/kompyuterdan qo'yilgan yozib olingan audio yoki video: diktor ovozi, fon musiqasi, boshqa tildagi nutq, ovozi "studiya"/efir kabi tekis va tiniq eshitiladigan, auditoriyadagi jonli suhbatdan farq qiladigan nutq. O'qituvchi video ichidagi gapni takrorlasa yoki izohlasa — bu O'QITUVCHI.
MM:SS — shu audio parcha boshidan hisoblangan vaqt (00:00 dan boshlanadi). Manba o'zgarganda yoki har ~30–60 soniyada yangi qator och.

QAT'IY QOIDALAR:
1. HECH NIMA O'YLAB TOPMA — aniq eshitilmagan so'zni yozma yoki "[...]" qoldir. Bir gapni qayta-qayta takrorlama; loop'ga tushsang to'xta.
2. VIDEO parchasini ham eshitilgan tilda yoz (inglizcha bo'lsa inglizcha), tarjima qilma.
3. NOMLAR — brend va atamalarni asl holida yoz: Excel, Python, GitHub, API, SQL.
4. TALAFFUZ — faqat aniq xatolarni tuzat: payton→Python, vekent→backend.
5. FORMAT — faqat yuqoridagi qatorlar. Markdown YO'Q, izoh YO'Q. Instruksiya parchalarini ("Kontekst:", "VAZIFA:") qaytarma.
6. SHOVQIN/JIMLIK — nutq bo'lmasa, bo'sh javob qaytar.

Faqat yorliqli transkriptni qaytar, boshqa hech narsa qo'shma.`;
}

const setStatus = (env: AnalyzeEnv, id: number, status: string, error = "") =>
  env.DB.prepare(
    "UPDATE audio_transcripts SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?"
  ).bind(status, error.slice(0, 500), id).run();

/** Atomar egallash — bir ish ikki marta yuborilmasin. */
async function claim(env: AnalyzeEnv, id: number, from: string, to: string): Promise<boolean> {
  const r = await env.DB.prepare(
    "UPDATE audio_transcripts SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ? AND status = ?"
  ).bind(to, id, from).run();
  return r.meta.changes === 1;
}

async function submit(env: AnalyzeEnv, id: number): Promise<void> {
  if (!(await claim(env, id, "queued", "submitting"))) return;
  try {
    const row = await env.DB.prepare(
      `SELECT a.r2_key, a.duration_seconds, l.subject_name
         FROM audiotap_recordings a LEFT JOIN recording_lessons l ON l.audiotap_id = a.id
        WHERE a.id = ?`
    ).bind(id).first<any>();
    const obj = row?.r2_key ? await env.AUDIO_BUCKET?.get(row.r2_key) : null;
    if (!obj) throw new Error("R2 da audio topilmadi");
    const mime = obj.httpMetadata?.contentType?.startsWith("audio/")
      ? obj.httpMetadata.contentType : "audio/ogg";
    const chunks = splitOggOpus(new Uint8Array(await obj.arrayBuffer()), CHUNK_SEC, 120);
    if (chunks.length === 1 && !chunks[0].endSec) chunks[0].endSec = row.duration_seconds || 0;

    const files: { uri: string }[] = [];
    for (let i = 0; i < chunks.length; i += 4) {
      files.push(...await Promise.all(chunks.slice(i, i + 4).map(
        (c) => uploadAudio(env, c.bytes, mime, `transcript-${id}-${c.index}`)
      )));
    }
    const requests = files.map((file, i) => ({
      request: {
        contents: [{ parts: [
          { text: instruction(row.subject_name) },
          { file_data: { mime_type: mime, file_uri: file.uri } },
        ] }],
        generationConfig: { temperature: 0, maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: "minimal" } },
      },
      metadata: { key: String(i) },
    }));
    const created = await gemini(env, `${API}/v1beta/models/${ANALYSIS_MODEL}:batchGenerateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batch: {
        display_name: `eyeziyo-transcript-${id}`,
        input_config: { requests: { requests } },
      } }),
    });
    const batchName = ((await created.json()) as any).name;
    if (!batchName) throw new Error("Gemini batch nomi qaytmadi");
    await env.DB.prepare(
      `UPDATE audio_transcripts SET status = 'submitted', batch_name = ?, chunks = ?, error = '',
         updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?`
    ).bind(batchName, JSON.stringify(chunks.map((c) => ({ start: c.startSec, end: c.endSec }))), id).run();
  } catch (e: any) {
    await setStatus(env, id, "failed", e?.message || String(e));
  }
}

async function poll(env: AnalyzeEnv, job: any): Promise<void> {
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
    const chunks: { start: number; end: number }[] = JSON.parse(job.chunks || "[]");
    const items: any[] = batch.response?.inlinedResponses?.inlinedResponses || [];
    let inTok = 0, outTok = 0;
    const pieces: string[] = [];
    const bad: string[] = [];
    chunks.forEach((c, i) => {
      const item = items.find((x) => x.metadata?.key === String(i)) ?? items[i];
      const usage = item?.response?.usageMetadata || {};
      inTok += usage.promptTokenCount || 0;
      outTok += (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
      const cand = item?.response?.candidates?.[0];
      const text = (cand?.content?.parts?.map((p: any) => p.text || "").join("") || "").trim();
      const range = `${Math.round(c.start / 60)}–${Math.round(c.end / 60)} daq`;
      if (item?.error || !item?.response) bad.push(`${range}: xato`);
      else if (cand?.finishReason && cand.finishReason !== "STOP") bad.push(`${range}: chala`);
      else if (!text) bad.push(`${range}: nutq aniqlanmadi`);
      if (text) {
        pieces.push(hasMarkers(text) ? collapseCycles(normalizeChunk(text, c.start, c.end)) : text);
      }
    });
    await env.DB.prepare(
      `UPDATE audio_transcripts SET status = ?, text = ?, note = ?, error = ?, input_tokens = ?,
         output_tokens = ?, cost_usd = ?, updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ?`
    ).bind(pieces.length ? "done" : "failed", pieces.join("\n"), bad.join("; "),
      pieces.length ? "" : "Gemini transkript qaytarmadi", inTok, outTok,
      (inTok * PRICE_IN + outTok * PRICE_OUT) / 1e6, id).run();
  } catch (e: any) {
    await setStatus(env, id, "failed", e?.message || String(e));
  }
}

/** Cron: tasdiqlangan ishlarni yuboradi va natijalarni oladi. */
export async function processTranscripts(env: AnalyzeEnv): Promise<void> {
  await env.DB.prepare(
    `UPDATE audio_transcripts SET status = 'failed', error = 'Jarayon uzilib qoldi, qayta tasdiqlang',
       updated_at = CURRENT_TIMESTAMP
     WHERE status IN ('submitting','saving') AND updated_at < datetime('now', '-15 minutes')`
  ).run();
  const rows = await env.DB.prepare(
    `SELECT audiotap_id, status, batch_name, chunks FROM audio_transcripts
      WHERE status = 'submitted' OR (status = 'queued' AND updated_at < datetime('now', '-2 minutes'))
      ORDER BY updated_at LIMIT 20`
  ).all<any>();
  for (const job of rows.results || []) {
    try {
      if (job.status === "queued") await submit(env, job.audiotap_id);
      else {
        await poll(env, job);
        await env.DB.prepare(
          "UPDATE audio_transcripts SET updated_at = CURRENT_TIMESTAMP WHERE audiotap_id = ? AND status = 'submitted'"
        ).bind(job.audiotap_id).run();
      }
    } catch (e: any) {
      console.error(`Transkript xatosi (yozuv ${job.audiotap_id}):`, e?.message || e);
    }
  }
}

/** GET .../recordings/:id/transcript */
export async function handleGetTranscript(env: AnalyzeEnv, id: number): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT status, text, note, error, cost_usd FROM audio_transcripts WHERE audiotap_id = ?"
  ).bind(id).first<any>();
  return json(row || { status: null });
}

/** POST .../recordings/:id/transcript {confirm:true} */
export async function handleRequestTranscript(
  request: Request, admin: any, env: AnalyzeEnv, ctx: ExecutionContext, id: number
): Promise<Response> {
  const body = (await request.json().catch(() => null)) as any;
  if (body?.confirm !== true) return json({ detail: "Tasdiqlash kerak" }, 400);
  const rec = await env.DB.prepare("SELECT status FROM audiotap_recordings WHERE id = ?").bind(id).first<any>();
  if (!rec) return json({ detail: "Yozuv topilmadi" }, 404);
  if (rec.status !== "stored") return json({ detail: "Audio hali saqlanmagan" }, 409);
  const r = await env.DB.prepare(
    `INSERT INTO audio_transcripts (audiotap_id, status, requested_by) VALUES (?, 'queued', ?)
     ON CONFLICT(audiotap_id) DO UPDATE SET status = 'queued', requested_by = excluded.requested_by,
       batch_name = '', error = '', updated_at = CURRENT_TIMESTAMP
     WHERE audio_transcripts.status = 'failed'`
  ).bind(id, admin.id).run();
  if (!r.meta.changes) return json({ detail: "Transkript allaqachon so'ralgan" }, 409);
  ctx.waitUntil(submit(env, id));
  return json({ status: "queued" }, 202);
}
