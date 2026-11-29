// Vercel Serverless Function: /api/sensor
// Menerima data POST dari ESP8266 dan menyediakan data GET untuk Website Monitoring.
// Mendukung Upstash Redis (opsional via Environment Variables) dengan fallback otomatis ke memori.

let memoryStore = {
  jarak: 0,
  status: "TERTUTUP",
  batasJarak: 15,
  updatedAt: null,
  history: []
};

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_KEY = "esp8266_sensor_data";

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
  if (REDIS_URL && REDIS_TOKEN) {
    try {
      const resp = await fetch(`${REDIS_URL}/get/${REDIS_KEY}`, {
        headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
      });
      const json = await resp.json();
      if (json && json.result) {
        return typeof json.result === "string" ? JSON.parse(json.result) : json.result;
      }
    } catch (err) {
      console.error("Redis load error:", err);
    }
  }
  return memoryStore;
}

module.exports = async (req, res) => {
  // Header CORS agar bisa diakses dari mana saja
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method === "POST") {
    try {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
      const jarak = Number(body.jarak ?? 0);
      const status = body.status === "TERBUKA" ? "TERBUKA" : "TERTUTUP";
      const batasJarak = Number(body.batasJarak ?? 15);
      const now = new Date().toISOString();

      const current = await loadData();
      const history = Array.isArray(current.history) ? current.history : [];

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
        updatedAt: now,
        history
      };

      await saveData(updated);
      return res.status(200).json({ ok: true, data: updated });
    } catch (err) {
      return res.status(400).json({ ok: false, error: "Format JSON tidak valid" });
    }
  }

  if (req.method === "GET") {
    const data = await loadData();
    return res.status(200).json(data);
  }

  return res.status(405).json({ error: "Method tidak diizinkan" });
};
