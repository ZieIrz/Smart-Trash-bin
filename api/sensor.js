// Vercel Serverless Function: /api/sensor
// Mendukung:
// 1. POST  /api/sensor          -> Ingest data dari ESP8266 (balas ringkas + kirim batasJarak & lidMode terbaru ke alat)
// 2. PATCH /api/sensor          -> Ubah pengaturan batasJarak / lidMode dari Website (push instan ke SSE & sync ke ESP8266)
// 3. GET   /api/sensor?stream=1 -> Server-Sent Events (SSE) real-time push ke browser
// 4. GET   /api/sensor          -> Snapshot JSON dengan ETag / 304 Not Modified (fallback polling cepat)
// Mendukung Upstash Redis (opsional via Environment Variables) dengan fallback otomatis ke memori.

let memoryStore = {
  jarak: 0,
  status: "TERTUTUP",
  batasJarak: 15,
  batasConfiguredByWeb: false,
  lidMode: "AUTO",
  lidModeExpiresAt: null,
  updatedAt: null,
  seq: 0,
  history: []
};

// Daftar koneksi SSE aktif pada instance hangat (zero-delay push saat POST/PATCH masuk)
const sseClients = new Set();

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_KEY = "esp8266_sensor_data";

// Tutup stream SSE sebelum batas timeout 10 detik Vercel Hobby agar browser reconnect mulus
const SSE_MAX_DURATION_MS = 8500;
const SSE_REDIS_POLL_MS = 250;
const SSE_EXPIRY_CHECK_MS = 300;
const SSE_HEARTBEAT_MS = 4000;
const MANUAL_LID_TIMEOUT_MS = 10000;

const VALID_LID_MODES = new Set(["AUTO", "OPEN", "CLOSE"]);

function normalizeLidMode(val, fallback = "AUTO") {
  if (typeof val !== "string") return fallback;
  const upper = val.trim().toUpperCase();
  return VALID_LID_MODES.has(upper) ? upper : fallback;
}

function clampBatasJarak(val, fallback = 15) {
  const num = Math.round(Number(val));
  if (!Number.isFinite(num)) return fallback;
  return Math.max(5, Math.min(100, num));
}

function resolveLidExpiration(data) {
  const mode = normalizeLidMode(data.lidMode, "AUTO");
  const expiresAt = data.lidModeExpiresAt ? Number(data.lidModeExpiresAt) : null;
  if (mode !== "AUTO" && expiresAt && Date.now() >= expiresAt) {
    return {
      expired: true,
      data: {
        ...data,
        lidMode: "AUTO",
        lidModeExpiresAt: null,
        seq: (Number(data.seq) || 0) + 1
      }
    };
  }
  return {
    expired: false,
    data: {
      ...data,
      lidMode: mode,
      lidModeExpiresAt: mode === "AUTO" ? null : expiresAt
    }
  };
}

function withRemaining(data) {
  const resolved = resolveLidExpiration(data).data;
  const remaining = (resolved.lidMode !== "AUTO" && resolved.lidModeExpiresAt)
    ? Math.max(0, Number(resolved.lidModeExpiresAt) - Date.now())
    : 0;
  return {
    ...resolved,
    lidModeRemainingMs: remaining
  };
}

function makeStamp(data) {
  return `${data.updatedAt || ""}|${data.seq || 0}|${data.batasJarak || 15}|${normalizeLidMode(data.lidMode)}|${data.lidModeExpiresAt || 0}`;
}

function makeEtag(data) {
  return `"${data.updatedAt || "init"}-${data.seq || 0}-${data.batasJarak || 15}-${normalizeLidMode(data.lidMode)}-${data.lidModeExpiresAt || 0}"`;
}

function broadcastToSse(data) {
  if (sseClients.size === 0) return;
  const enriched = withRemaining(data);
  const payload = `event: sensor\nid: ${enriched.seq || 0}\ndata: ${JSON.stringify(enriched)}\n\n`;
  const stamp = makeStamp(enriched);
  for (const client of sseClients) {
    try {
      client.res.write(payload);
      client.lastSentStamp = stamp;
    } catch {
      sseClients.delete(client);
    }
  }
}

async function saveData(data) {
  memoryStore = data;
  if (REDIS_URL && REDIS_TOKEN) {
    try {
      await fetch(`${REDIS_URL}/set/${REDIS_KEY}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REDIS_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(data)
      });
    } catch (err) {
      console.error("Redis save error:", err);
    }
  }
}

async function loadData() {
  let raw = memoryStore;
  if (REDIS_URL && REDIS_TOKEN) {
    try {
      const resp = await fetch(`${REDIS_URL}/get/${REDIS_KEY}`, {
        headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
      });
      const json = await resp.json();
      if (json && json.result) {
        raw = typeof json.result === "string" ? JSON.parse(json.result) : json.result;
      }
    } catch (err) {
      console.error("Redis load error:", err);
    }
  }

  const resolved = resolveLidExpiration(raw);
  memoryStore = resolved.data;
  if (resolved.expired && REDIS_URL && REDIS_TOKEN) {
    await saveData(resolved.data);
  }
  return resolved.data;
}

async function handleSseStream(req, res) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  // Reconnect cepat (300ms) saat koneksi serverless selesai
  res.write("retry: 300\n\n");

  const initial = withRemaining(await loadData());
  const initialStamp = makeStamp(initial);
  res.write(`event: sensor\nid: ${initial.seq || 0}\ndata: ${JSON.stringify(initial)}\n\n`);

  const client = { res, lastSentStamp: initialStamp };
  sseClients.add(client);

  let closed = false;
  let redisTimer = null;
  let expiryTimer = null;
  let heartbeatTimer = null;
  let closeTimer = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sseClients.delete(client);
    if (redisTimer) clearInterval(redisTimer);
    if (expiryTimer) clearInterval(expiryTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (closeTimer) clearTimeout(closeTimer);
    try {
      res.end();
    } catch {
      // Abaikan jika socket sudah tertutup
    }
  };

  req.on("close", cleanup);
  req.on("error", cleanup);

  // Jika Upstash Redis aktif, sinkronkan perubahan antar instance serverless
  if (REDIS_URL && REDIS_TOKEN) {
    let polling = false;
    redisTimer = setInterval(async () => {
      if (closed || polling) return;
      polling = true;
      try {
        const latest = withRemaining(await loadData());
        const stamp = makeStamp(latest);
        if (stamp !== client.lastSentStamp) {
          client.lastSentStamp = stamp;
          res.write(`event: sensor\nid: ${latest.seq || 0}\ndata: ${JSON.stringify(latest)}\n\n`);
        }
      } catch {
        // Biarkan siklus berikutnya mencoba lagi
      } finally {
        polling = false;
      }
    }, SSE_REDIS_POLL_MS);
  } else {
    // Saat memakai memori lokal, cek kedaluwarsa mode manual dan push otomatis ke SSE
    expiryTimer = setInterval(() => {
      if (closed) return;
      const resolved = resolveLidExpiration(memoryStore);
      if (resolved.expired) {
        memoryStore = resolved.data;
        broadcastToSse(resolved.data);
      }
    }, SSE_EXPIRY_CHECK_MS);
  }

  // Keep-alive comment agar proxy tidak memutus koneksi idle
  heartbeatTimer = setInterval(() => {
    if (closed) return;
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, SSE_HEARTBEAT_MS);

  // Tutup dengan rapi sebelum batas eksekusi serverless agar EventSource auto-reconnect mulus
  closeTimer = setTimeout(cleanup, SSE_MAX_DURATION_MS);
}

module.exports = async (req, res) => {
  // Header CORS agar bisa diakses dari mana saja
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, If-None-Match");
  res.setHeader("Access-Control-Expose-Headers", "ETag");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  // PATCH /api/sensor -> Ubah batas jarak pemicu dan/atau mode buka tutup dari Website
  if (req.method === "PATCH") {
    res.setHeader("Cache-Control", "no-store, max-age=0, must-revalidate");
    try {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
      const hasBatas = body.batasJarak !== undefined && body.batasJarak !== null;
      const hasLidMode = body.lidMode !== undefined && body.lidMode !== null;

      if (!hasBatas && !hasLidMode) {
        return res.status(400).json({ ok: false, error: "Field batasJarak atau lidMode wajib diisi" });
      }

      if (hasLidMode && !VALID_LID_MODES.has(String(body.lidMode).trim().toUpperCase())) {
        return res.status(400).json({ ok: false, error: "lidMode harus AUTO, OPEN, atau CLOSE" });
      }

      const current = REDIS_URL && REDIS_TOKEN ? await loadData() : resolveLidExpiration(memoryStore).data;
      const newBatas = hasBatas
        ? clampBatasJarak(body.batasJarak, current.batasJarak || 15)
        : clampBatasJarak(current.batasJarak, 15);
      const newLidMode = hasLidMode
        ? normalizeLidMode(body.lidMode, current.lidMode || "AUTO")
        : normalizeLidMode(current.lidMode, "AUTO");
      const newLidExpiresAt = hasLidMode
        ? (newLidMode === "AUTO" ? null : Date.now() + MANUAL_LID_TIMEOUT_MS)
        : (current.lidModeExpiresAt || null);

      const updated = {
        ...current,
        batasJarak: newBatas,
        batasConfiguredByWeb: hasBatas ? true : Boolean(current.batasConfiguredByWeb),
        lidMode: newLidMode,
        lidModeExpiresAt: newLidExpiresAt,
        seq: (Number(current.seq) || 0) + 1
      };

      memoryStore = updated;
      broadcastToSse(updated);

      if (REDIS_URL && REDIS_TOKEN) {
        await saveData(updated);
      }

      const enriched = withRemaining(updated);
      return res.status(200).json({
        ok: true,
        batasJarak: enriched.batasJarak,
        lidMode: enriched.lidMode,
        lidModeExpiresAt: enriched.lidModeExpiresAt,
        lidModeRemainingMs: enriched.lidModeRemainingMs,
        seq: enriched.seq
      });
    } catch {
      return res.status(400).json({ ok: false, error: "Format JSON tidak valid" });
    }
  }

  if (req.method === "POST") {
    res.setHeader("Cache-Control", "no-store, max-age=0, must-revalidate");
    try {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};

      // Izinkan juga update konfigurasi batasJarak via POST jika membawa action: "setThreshold"
      if (body.action === "setThreshold" && body.batasJarak !== undefined) {
        const current = REDIS_URL && REDIS_TOKEN ? await loadData() : memoryStore;
        const newBatas = clampBatasJarak(body.batasJarak, current.batasJarak || 15);
        const updated = {
          ...current,
          batasJarak: newBatas,
          batasConfiguredByWeb: true,
          seq: (Number(current.seq) || 0) + 1
        };
        memoryStore = updated;
        broadcastToSse(updated);
        if (REDIS_URL && REDIS_TOKEN) {
          await saveData(updated);
        }
        return res.status(200).json({ ok: true, batasJarak: updated.batasJarak, seq: updated.seq });
      }

      const jarak = Number(body.jarak ?? 0);
      const status = body.status === "TERBUKA" ? "TERBUKA" : "TERTUTUP";
      const now = new Date().toISOString();

      // Gunakan cache memori bila tersedia saat Redis tidak dipakai agar hemat latensi
      const current = REDIS_URL && REDIS_TOKEN ? await loadData() : resolveLidExpiration(memoryStore).data;
      const history = Array.isArray(current.history) ? current.history.slice() : [];

      // Jika batas sudah diatur dari website, pertahankan nilai website agar tidak tertimpa ESP8266 lama
      const batasJarak = current.batasConfiguredByWeb
        ? clampBatasJarak(current.batasJarak, 15)
        : clampBatasJarak(body.batasJarak ?? current.batasJarak ?? 15, 15);
      const lidMode = normalizeLidMode(current.lidMode, "AUTO");
      const lidModeExpiresAt = lidMode === "AUTO" ? null : (current.lidModeExpiresAt || null);

      history.push({
        jarak,
        status,
        time: now
      });

      // Simpan maksimal 60 data terakhir untuk grafik & log telemetri
      if (history.length > 60) {
        history.shift();
      }

      const updated = {
        jarak,
        status,
        batasJarak,
        batasConfiguredByWeb: Boolean(current.batasConfiguredByWeb),
        lidMode,
        lidModeExpiresAt,
        updatedAt: now,
        seq: (Number(current.seq) || 0) + 1,
        history
      };

      // Push instan ke semua browser yang terhubung lewat SSE sebelum menunggu Redis selesai
      memoryStore = updated;
      broadcastToSse(updated);

      if (REDIS_URL && REDIS_TOKEN) {
        await saveData(updated);
      }

      const enriched = withRemaining(updated);
      // Respons ringkas untuk ESP8266 + sertakan batasJarak, lidMode & sisa waktu aktif agar alat tersinkronisasi
      res.setHeader("Connection", "keep-alive");
      return res.status(200).json({
        ok: true,
        seq: enriched.seq,
        batasJarak: enriched.batasJarak,
        lidMode: enriched.lidMode,
        lidModeRemainingMs: enriched.lidModeRemainingMs
      });
    } catch (err) {
      return res.status(400).json({ ok: false, error: "Format JSON tidak valid" });
    }
  }

  if (req.method === "GET") {
    // Mode Server-Sent Events (SSE): /api/sensor?stream=1
    const isStream =
      (req.query && (req.query.stream === "1" || req.query.stream === "true")) ||
      (typeof req.url === "string" && req.url.includes("stream=1")) ||
      (req.headers.accept && req.headers.accept.includes("text/event-stream"));

    if (isStream) {
      return handleSseStream(req, res);
    }

    // Mode Snapshot JSON dengan ETag / 304 Not Modified
    res.setHeader("Cache-Control", "no-store, max-age=0, must-revalidate");
    const data = withRemaining(await loadData());
    const etag = makeEtag(data);
    res.setHeader("ETag", etag);

    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }

    return res.status(200).json(data);
  }

  return res.status(405).json({ error: "Method tidak diizinkan" });
};
