// ═══════════════════════════════════════════════════════
// Audiotap webhook integration
//
// Audiotap (AES67 audio capture server) delivers CloudEvents-style webhooks.
// We subscribe to `recording.available`: the payload lists export artifacts
// with a permanent `download_url`. On receipt we persist the event to D1 and
// download the audio into R2.
//
// Downloads are done in 2 MB HTTP Range parts (each retried) — a single long
// connection to the audiotap server drops after a few minutes ("Network
// connection lost"). First attempt runs in ctx.waitUntil; a cron trigger
// (every 5 min) retries `received` / `failed` rows (processPendingAudiotap).
//
// Endpoints wired in index.ts:
//   POST /api/webhooks/audiotap                      — webhook receiver (HMAC verified)
//   GET  /api/admin/audiotap/recordings              — list received recordings (admin)
//   GET  /api/admin/audiotap/recordings/:id/audio    — stream stored audio from R2 (admin, Range)
//   POST /api/admin/audiotap/recordings/:id/retry    — re-download a failed artifact (admin)
//
// Config:
//   AUDIOTAP_BASE_URL        (var)    — public base URL of the audiotap API, e.g.
//                                       "https://audiotap.example.uz/api". Payload
//                                       download_url hosts of "localhost" are rewritten
//                                       to this base. Public https URLs are used as is;
//                                       internal hosts are rejected (SSRF guard).
//   AUDIOTAP_WEBHOOK_SECRET  (secret) — REQUIRED. Shared secret registered on the
//                                       audiotap webhook target. Webhook-Signature =
//                                       "v1,<base64 HMAC-SHA256>" over
//                                       "{Webhook-Id}.{Webhook-Timestamp}.{raw body}".
//   TARGET_PROFILE           (var)    — only this artifact profile is downloaded
//                                       (default "speech"); others are "skipped".
//   MAX_INGEST_MB            (var)    — per-file size cap (default 90; Worker memory).
// ═══════════════════════════════════════════════════════

export interface AudiotapEnv {
  DB: D1Database;
  AUDIO_BUCKET?: R2Bucket;
  AUDIOTAP_BASE_URL?: string;
  AUDIOTAP_WEBHOOK_SECRET?: string;
  TARGET_PROFILE?: string;
  MAX_INGEST_MB?: string;
}

const TOLERANCE_SEC = 5 * 60;
const MAX_ATTEMPTS = 5;
const PART_BYTES = 2 * 1024 * 1024;

function json(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ── Signature verification ──
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function bytesToHex(b: Uint8Array): string {
  return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}
function tryBase64(s: string): Uint8Array | null {
  try {
    const norm = s.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm + "=".repeat((4 - (norm.length % 4)) % 4);
    return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
  } catch { return null; }
}
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The secret may be used by audiotap as plain text, hex, or base64 (with/without "whsec_"). */
function secretKeyVariants(secret: string): Uint8Array[] {
  const raw = secret.trim();
  const enc = new TextEncoder();
  const out: Uint8Array[] = [enc.encode(raw)];
  const bare = raw.startsWith("whsec_") ? raw.slice(6) : raw;
  if (bare !== raw) out.push(enc.encode(bare));
  if (/^[0-9a-f]+$/i.test(bare) && bare.length % 2 === 0) out.push(hexToBytes(bare));
  const b64 = tryBase64(bare);
  if (b64 && b64.length >= 16) out.push(b64);
  return out;
}

async function verifySignature(
  secret: string,
  webhookId: string,
  timestamp: string,
  rawBody: string,
  signatureHeader: string
): Promise<{ ok: boolean; reason?: string }> {
  if (!webhookId || !timestamp || !signatureHeader) {
    return { ok: false, reason: "Webhook-Id / Webhook-Timestamp / Webhook-Signature sarlavhalari kerak" };
  }
  // Seconds or milliseconds; reject stale/future deliveries (replay protection).
  let ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "Webhook-Timestamp raqam emas" };
  if (ts > 1e12) ts = Math.floor(ts / 1000);
  if (Math.abs(Date.now() / 1000 - ts) > TOLERANCE_SEC) {
    return { ok: false, reason: "Webhook-Timestamp eskirgan (server soatini tekshiring)" };
  }

  const candidates = signatureHeader.split(/\s+/).filter(Boolean).map((c) => c.replace(/^v1[,=]/, ""));
  const signed = new TextEncoder().encode(`${webhookId}.${timestamp}.${rawBody}`);

  for (const keyBytes of secretKeyVariants(secret)) {
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
    const expected = [bytesToBase64(mac), bytesToHex(mac)];
    for (const cand of candidates) {
      for (const exp of expected) {
        if (timingSafeEqual(cand, exp) || timingSafeEqual(cand.toLowerCase(), exp)) return { ok: true };
      }
    }
  }
  return { ok: false, reason: "Imzo mos kelmadi" };
}

// ── Download URL resolution (SSRF guard) ──
/**
 * Payloads may carry "http://localhost/api/recordings/..." — that origin is
 * rewritten to AUDIOTAP_BASE_URL (required in that case). A public https
 * download_url is used as is (AUDIOTAP_BASE_URL not needed). Internal/private
 * hosts are never fetched unless they equal the configured base, so an event
 * can't point the Worker at metadata/LAN addresses.
 */
function isInternalHost(h: string): boolean {
  return /^(localhost|0\.0\.0\.0|\[::1?\]|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)
    || h.endsWith(".local") || h.endsWith(".internal");
}

function resolveDownloadUrl(rawUrl: string, baseUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const base = baseUrl ? new URL(baseUrl) : null;
    const isLocal = isInternalHost(u.hostname);

    // Already pointing at the configured base (any scheme the operator chose) — use as is.
    if (base && u.origin === base.origin) return u.toString();
    // Public https URL (events are HMAC-verified): use as is, no base needed.
    if (!isLocal && u.protocol === "https:") return u.toString();
    // Internal host ("http://localhost/api/...") — only fixable by rewriting to the base.
    if (!isLocal || !base) return null;
    const basePath = base.pathname.replace(/\/$/, "");
    let path = u.pathname;
    if (basePath.endsWith("/api") && path.startsWith("/api/")) path = path.slice(4);
    return `${base.origin}${basePath}${path}${u.search}`;
  } catch {
    return null;
  }
}

function mimeFor(container?: string, codec?: string): string {
  const c = (container || "").toLowerCase();
  if (c === "ogg" || (codec || "").toLowerCase() === "opus") return "audio/ogg";
  if (c === "flac") return "audio/flac";
  if (c === "mp3") return "audio/mpeg";
  if (c === "wav") return "audio/wav";
  return "application/octet-stream";
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)));
}

// ── Webhook receiver ──
export async function handleAudiotapWebhook(
  request: Request,
  env: AudiotapEnv,
  ctx: ExecutionContext
): Promise<Response> {
  const rawBody = await request.text();

  if (!env.AUDIOTAP_WEBHOOK_SECRET) {
    console.error("AUDIOTAP_WEBHOOK_SECRET o'rnatilmagan — webhook rad etildi");
    return json({ detail: "Webhook sozlanmagan" }, 503);
  }
  const v = await verifySignature(
    env.AUDIOTAP_WEBHOOK_SECRET,
    request.headers.get("Webhook-Id") || "",
    request.headers.get("Webhook-Timestamp") || "",
    rawBody,
    request.headers.get("Webhook-Signature") || ""
  );
  if (!v.ok) {
    console.warn("Audiotap webhook 401:", v.reason);
    return json({ detail: `Imzo noto'g'ri: ${v.reason}` }, 401);
  }

  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ detail: "JSON emas" }, 400);
  }

  const eventType = String(event?.type || "");
  const eventId = String(event?.id || "");
  if (!eventId) return json({ detail: "Event id yo'q" }, 400);

  // Ack everything else so audiotap doesn't retry events we intentionally ignore.
  if (eventType !== "recording.available") {
    return json({ ok: true, ignored: eventType });
  }

  const data = event.data || {};
  const recording = data.recording || {};
  const recordingId = String(recording.id || event.subject || "");
  const artifacts: any[] = Array.isArray(data.artifacts) ? data.artifacts : [];
  if (!recordingId || artifacts.length === 0) {
    return json({ detail: "recording/artifacts yo'q" }, 400);
  }

  const target = (env.TARGET_PROFILE || "speech").toLowerCase();
  const sourceName = String(data.audio_source?.name || "");
  const scheduleName = String(data.schedule?.name || "");
  const completeness = String(data.completeness?.status || "");
  const gapSeconds = Number(data.completeness?.gap_seconds_total || 0);

  const queued: number[] = [];
  for (const art of artifacts) {
    const profile = String(art.profile || "");
    const wanted = profile.toLowerCase() === target;
    // INSERT OR IGNORE + unique(event_id, profile): redeliveries are acked silently.
    const res = await env.DB.prepare(`
      INSERT OR IGNORE INTO audiotap_recordings
        (event_id, recording_id, event_type, source_name, schedule_name,
         profile, codec, container, size_bytes, duration_seconds, checksum_sha256,
         download_url, started_at, finalized_at, completeness, gap_seconds_total,
         status, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      eventId, recordingId, eventType, sourceName, scheduleName,
      profile, String(art.codec || ""), String(art.container || ""),
      Number(art.size_bytes || 0), Number(art.duration_seconds || 0),
      String(art.checksum_sha256 || ""),
      String(art.download_url || ""),
      String(recording.started_at || ""), String(recording.finalized_at || ""),
      completeness, gapSeconds,
      wanted ? "received" : "skipped",
      rawBody
    ).run();
    if (wanted && res.meta.changes > 0) queued.push(Number(res.meta.last_row_id));
  }

  // First download attempt in the background; the cron retries whatever fails.
  if (queued.length > 0) {
    ctx.waitUntil((async () => {
      for (const id of queued) await downloadArtifact(env, id);
    })());
  }

  return json({ ok: true, recording_id: recordingId, queued: queued.length });
}

// ── Ranged download ──
async function downloadRanged(url: string): Promise<ArrayBuffer> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const getRange = async (u: string, a: number, b: number): Promise<Response> => {
    let lastErr: any;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetch(u, { redirect: "follow", headers: { Range: `bytes=${a}-${b}` } });
        if (res.status === 206 || res.status === 200) return res;
        lastErr = new Error(`Yuklab olish xatosi: HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) break;
      } catch (e) { lastErr = e; }
      await sleep(3000 * (attempt + 1));
    }
    throw lastErr;
  };

  // First part gives the total size (Content-Range) and the post-redirect URL.
  const first = await getRange(url, 0, PART_BYTES - 1);
  if (first.status === 200) return await first.arrayBuffer(); // server ignores Range
  const total = Number((first.headers.get("content-range") || "").split("/")[1]);
  const finalUrl = first.url || url;
  const head = new Uint8Array(await first.arrayBuffer());
  if (!Number.isFinite(total) || total <= head.byteLength) return head.buffer as ArrayBuffer;

  const out = new Uint8Array(total);
  out.set(head, 0);
  let off = head.byteLength;
  while (off < total) {
    const end = Math.min(total, off + PART_BYTES) - 1;
    let chunk: Uint8Array | null = null;
    for (let attempt = 0; attempt < 5 && !chunk; attempt++) {
      try {
        // Presigned URL may have expired (403) — fall back to the original /download URL.
        const res = await getRange(attempt < 2 ? finalUrl : url, off, end);
        const b = new Uint8Array(await res.arrayBuffer());
        if (res.status === 206 && b.byteLength === end - off + 1) chunk = b;
        else throw new Error(`bo'lak hajmi mos emas: ${b.byteLength}`);
      } catch (e) {
        if (attempt === 4) throw e;
        await sleep(3000 * (attempt + 1));
      }
    }
    out.set(chunk as Uint8Array, off);
    off = end + 1;
  }
  return out.buffer as ArrayBuffer;
}

// ── Background download → R2 ──
async function downloadArtifact(env: AudiotapEnv, rowId: number): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT * FROM audiotap_recordings WHERE id = ?"
  ).bind(rowId).first<any>();
  if (!row || row.status === "stored" || row.status === "skipped") return;

  const setStatus = (status: string, extra: { r2_key?: string; error?: string } = {}) =>
    env.DB.prepare(
      `UPDATE audiotap_recordings
          SET status = ?, r2_key = COALESCE(?, r2_key), error = ?,
              attempts = attempts + ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`
    ).bind(status, extra.r2_key ?? null, extra.error || "", status === "failed" ? 1 : 0, rowId).run();

  if (!env.AUDIO_BUCKET) {
    await setStatus("failed", { error: "AUDIO_BUCKET (R2) sozlanmagan" });
    return;
  }
  const url = resolveDownloadUrl(row.download_url, env.AUDIOTAP_BASE_URL);
  if (!url) {
    await setStatus("failed", { error: "download_url yaroqsiz yoki AUDIOTAP_BASE_URL sozlanmagan" });
    return;
  }

  const maxBytes = (parseInt(env.MAX_INGEST_MB || "90", 10) || 90) * 1024 * 1024;
  if (row.size_bytes && row.size_bytes > maxBytes) {
    await setStatus("failed", { error: `Fayl juda katta: ${Math.round(row.size_bytes / 1048576)}MB > ${maxBytes / 1048576}MB` });
    // Not retryable — make sure the cron skips it.
    await env.DB.prepare("UPDATE audiotap_recordings SET attempts = ? WHERE id = ?").bind(MAX_ATTEMPTS, rowId).run();
    return;
  }

  await setStatus("downloading");
  try {
    const buf = await downloadRanged(url);
    if (buf.byteLength === 0) throw new Error("Bo'sh fayl");
    if (buf.byteLength > maxBytes) throw new Error(`Fayl juda katta: ${Math.round(buf.byteLength / 1048576)}MB`);
    if (row.checksum_sha256) {
      const actual = await sha256Hex(buf);
      if (actual.toLowerCase() !== String(row.checksum_sha256).toLowerCase()) {
        throw new Error("SHA-256 mos kelmadi — fayl buzilgan");
      }
    }

    const ext = row.container || "bin";
    const key = `audiotap/${row.recording_id}/${row.profile || "audio"}.${ext}`;
    await env.AUDIO_BUCKET.put(key, buf, {
      httpMetadata: { contentType: mimeFor(row.container, row.codec) },
      customMetadata: {
        recording_id: String(row.recording_id),
        profile: String(row.profile || ""),
        checksum_sha256: String(row.checksum_sha256 || ""),
      },
    });
    await setStatus("stored", { r2_key: key });
  } catch (e: any) {
    await setStatus("failed", { error: String(e?.message || e).slice(0, 500) });
  }
}

/**
 * Cron: pick up artifacts whose first attempt never ran (Worker restarted) or
 * failed. Few rows per tick — each file is buffered in memory.
 */
export async function processPendingAudiotap(env: AudiotapEnv): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT id FROM audiotap_recordings
      WHERE ((status = 'received' OR status = 'downloading') AND updated_at < datetime('now','-10 minutes'))
         OR (status = 'failed' AND attempts < ? AND updated_at < datetime('now','-5 minutes'))
      ORDER BY id LIMIT 3`
  ).bind(MAX_ATTEMPTS).all<{ id: number }>();
  for (const r of rows.results || []) await downloadArtifact(env, r.id);
  return (rows.results || []).length;
}

const listSql = (where: string) => `SELECT a.id, a.event_id, a.recording_id, a.source_name, a.schedule_name,
      a.profile, a.codec, a.container, a.size_bytes, a.duration_seconds, a.started_at, a.finalized_at,
      a.completeness, a.gap_seconds_total, a.status, a.attempts, a.r2_key, a.error, a.created_at, a.updated_at,
      l.status AS lesson_status, l.pair_name, l.start_time AS lesson_start, l.end_time AS lesson_end,
      l.subject_name, l.employee_name, l.teacher_user_id, l.group_names, l.training_type,
      l.course_name, l.topic AS lesson_topic,
      j.status AS analysis_status, j.error AS analysis_error, j.cost_usd, j.lesson_id,
      e.overall_score, j.teacher_user_id AS analysis_teacher_id
    FROM audiotap_recordings a LEFT JOIN recording_lessons l ON l.audiotap_id = a.id
      LEFT JOIN audio_analyses j ON j.audiotap_id = a.id
      LEFT JOIN evaluations e ON e.lesson_id = j.lesson_id
    ${where} ORDER BY a.created_at DESC LIMIT ?`;

// ── Admin: list recordings ──
export async function handleAudiotapList(request: Request, env: AudiotapEnv): Promise<Response> {
  const url = new URL(request.url);
  const rawLimit = parseInt(url.searchParams.get("limit") || "50", 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;
  const status = url.searchParams.get("status") || "";

  const rows = status
    ? await env.DB.prepare(listSql("WHERE a.status = ?")).bind(status, limit).all()
    : await env.DB.prepare(listSql("")).bind(limit).all();

  return json(rows.results || []);
}

// ── Admin: bitta yozuv — dars, baho va dars bosqichlari ──
export async function handleAudiotapDetail(env: AudiotapEnv, rowId: number): Promise<Response> {
  const recording = await env.DB.prepare(listSql("WHERE a.id = ?")).bind(rowId, 1).first<any>();
  if (!recording) return json({ detail: "Yozuv topilmadi" }, 404);
  const job = await env.DB.prepare(
    `SELECT j.timeline, j.lesson_id, l.topic, l.group_name, u.name AS teacher_name
       FROM audio_analyses j
       JOIN lessons l ON l.id = j.lesson_id
       LEFT JOIN users u ON u.id = l.user_id
      WHERE j.audiotap_id = ?`
  ).bind(rowId).first<any>();
  const ev = job
    ? await env.DB.prepare("SELECT * FROM evaluations WHERE lesson_id = ?").bind(job.lesson_id).first<any>()
    : null;
  const parse = (v: any, fallback: any) => {
    try { return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  };
  return json({
    recording,
    lesson: job ? { id: job.lesson_id, topic: job.topic, group_name: job.group_name, teacher_name: job.teacher_name } : null,
    evaluation: ev ? { ...ev, strengths: parse(ev.strengths, []), improvements: parse(ev.improvements, []), advice: parse(ev.advice, []) } : null,
    timeline: parse(job?.timeline, null),
  });
}

// ── Admin: stream stored audio from R2 (Range-aware, so <audio> can seek) ──
export async function handleAudiotapAudio(
  request: Request,
  env: AudiotapEnv,
  rowId: number
): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT r2_key, status, container, codec FROM audiotap_recordings WHERE id = ?"
  ).bind(rowId).first<any>();
  if (!row) return json({ detail: "Yozuv topilmadi" }, 404);
  if (row.status !== "stored" || !row.r2_key) {
    return json({ detail: `Audio hali saqlanmagan (status: ${row.status})` }, 409);
  }
  if (!env.AUDIO_BUCKET) return json({ detail: "AUDIO_BUCKET sozlanmagan" }, 503);

  const hasRange = !!request.headers.get("Range");
  const obj = await env.AUDIO_BUCKET.get(row.r2_key, hasRange ? { range: request.headers } : undefined);
  if (!obj) return json({ detail: "R2 da fayl topilmadi" }, 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("Content-Type", mimeFor(row.container, row.codec));
  headers.set("Accept-Ranges", "bytes");

  if (hasRange && obj.range && "offset" in obj.range) {
    const start = obj.range.offset ?? 0;
    const len = (obj.range as any).length ?? obj.size - start;
    headers.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    return new Response((obj as R2ObjectBody).body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response((obj as R2ObjectBody).body, { status: 200, headers });
}

// ── Admin: retry a failed download ──
export async function handleAudiotapRetry(
  env: AudiotapEnv,
  ctx: ExecutionContext,
  rowId: number
): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT id, status FROM audiotap_recordings WHERE id = ?"
  ).bind(rowId).first<any>();
  if (!row) return json({ detail: "Yozuv topilmadi" }, 404);
  if (row.status === "stored") return json({ detail: "Allaqachon saqlangan" }, 409);

  await env.DB.prepare(
    "UPDATE audiotap_recordings SET status = 'received', attempts = 0, error = '', updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).bind(rowId).run();
  ctx.waitUntil(downloadArtifact(env, rowId));
  return json({ ok: true, id: rowId, status: "downloading" });
}
