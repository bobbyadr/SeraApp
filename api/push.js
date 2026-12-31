const webpush = require("web-push");
const { createClient } = require("@supabase/supabase-js");

function getEnv() {
  return {
    supabaseUrl: (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, ""),
    supabaseAnonKey: (process.env.SUPABASE_ANON_KEY || "").trim(),
    supabaseServiceKey: (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim(),
    vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || "").trim(),
    vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || "").trim(),
    vapidSubject: (process.env.VAPID_SUBJECT || "mailto:admin@sera-app.local").trim(),
    cronSecret: (process.env.CRON_SECRET || "").trim()
  };
}

function getAdminClient(env) {
  if (!env.supabaseUrl || !env.supabaseServiceKey) {
    throw new Error("Environment variable SUPABASE_URL atau SUPABASE_SERVICE_ROLE_KEY belum diatur di Vercel.");
  }
  return createClient(env.supabaseUrl, env.supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function setupVapid(env) {
  if (!env.vapidPublicKey || !env.vapidPrivateKey) {
    throw new Error("VAPID_PUBLIC_KEY atau VAPID_PRIVATE_KEY belum diatur di Vercel.");
  }
  webpush.setVapidDetails(env.vapidSubject, env.vapidPublicKey, env.vapidPrivateKey);
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body;
}

function sanitizeRoom(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
}

function evaluateRoomAlerts(roomCode, state, now) {
  const alerts = [];
  if (!state || typeof state !== "object") return alerts;
  const baby = (state.config && state.config.babyName) || "Bayi";
  const roomUrl = `/?room=${encodeURIComponent(roomCode)}`;

  // 1. Susu Aktif: sisa <= 15 menit & expired
  const activeMilks = Array.isArray(state.activeMilks) ? state.activeMilks : [];
  for (const m of activeMilks) {
    if (!m || !m.expiresAt) continue;
    const remMs = Number(m.expiresAt) - now;
    const remMin = Math.ceil(remMs / 60000);
    const mlTxt = `${m.remainingMl ?? m.ml ?? 0} ml`;
    if (remMs > 0 && remMs <= 15 * 60000) {
      alerts.push({
        key: `milk_warn_${roomCode}_${m.id}_${m.expiresAt}`,
        title: `🍼 Susu ${baby} Sisa ${remMin} Menit`,
        body: `Sisa ${mlTxt} (${m.source === "fresh" ? "Susu Baru" : "Dari Kulkas"}). Segera habiskan sebelum batas aman.`,
        tag: `milk-${m.id}`,
        url: roomUrl
      });
    } else if (remMs <= 0 && remMs >= -120 * 60000) {
      alerts.push({
        key: `milk_exp_${roomCode}_${m.id}_${m.expiresAt}`,
        title: `⚠️ Susu ${baby} Sudah Expired!`,
        body: `Sisa ${mlTxt} sudah melewati batas aman. Sebaiknya dibuang ya.`,
        tag: `milk-${m.id}`,
        url: roomUrl
      });
    }
  }

  // 2. Pumping: H-1 Jam alat belum siap + Alarm Persisten (0m, +15m, +30m)
  const pumping = state.pumping || {};
  const dryer = state.dryer || {};
  const todos = Array.isArray(state.todos) ? state.todos : [];

  if (!pumping.active && pumping.nextPumpingAt) {
    const diffMs = Number(pumping.nextPumpingAt) - now;
    const diffMin = Math.ceil(diffMs / 60000);

    if (diffMs > 0 && diffMs <= 60 * 60000) {
      const undoneWashPump = todos.find(
        (t) => t && !t.done && String(t.title || "").toLowerCase().includes("cuci") && String(t.title || "").toLowerCase().includes("pumping")
      );
      const pumpInDryer = Boolean(dryer.active && dryer.hasPump);
      if (undoneWashPump || pumpInDryer) {
        alerts.push({
          key: `pump_prep_${roomCode}_${pumping.nextPumpingAt}`,
          title: `⏰ ${diffMin} Menit Lagi Jadwal Pumping`,
          body: undoneWashPump
            ? "Alat pumping sebelumnya belum dicuci. Yuk siapkan sekarang!"
            : "Alat pumping masih di dalam dryer/sterilizer.",
          tag: `pump-prep-${roomCode}`,
          url: roomUrl
        });
      }
    } else if (diffMs <= 0 && diffMs >= -55 * 60000) {
      const overdueMin = Math.floor(Math.abs(diffMs) / 60000);
      const step = Math.min(2, Math.floor(overdueMin / 15)); // 0m, +15m, +30m (max 3x)
      alerts.push({
        key: `pump_due_${roomCode}_${pumping.nextPumpingAt}_s${step}`,
        title: step === 0 ? "🍼 Waktunya Pumping!" : `🔔 Pengingat Pumping (+${overdueMin} mnt)`,
        body: `Jadwal pumping ${baby} sudah tiba. Tap untuk mulai timer atau snooze.`,
        tag: `pump-due-${roomCode}`,
        url: roomUrl
      });
    }
  }

  // 3. Dryer / Sterilizer selesai
  if (dryer.active && dryer.endsAt) {
    const remMs = Number(dryer.endsAt) - now;
    if (remMs <= 0 && remMs >= -120 * 60000) {
      alerts.push({
        key: `dryer_done_${roomCode}_${dryer.endsAt}`,
        title: "✅ Dryer Selesai — Siap Dirakit",
        body: `${dryer.bottleCount || 0} botol${dryer.hasPump ? " + alat pumping" : ""} sudah kering dan siap dirakit.`,
        tag: `dryer-${roomCode}`,
        url: roomUrl
      });
    }
  }

  // 4. Mode Bepergian (Cooler Bag / Ice Gel)
  const tr = state.travelMode || {};
  if (tr.active && tr.expiresAt) {
    const remMs = Number(tr.expiresAt) - now;
    const remMin = Math.ceil(remMs / 60000);
    if (remMs > 0 && remMs <= 60 * 60000) {
      alerts.push({
        key: `travel_warn_${roomCode}_${tr.expiresAt}`,
        title: `🧊 Ice Gel Cooler Bag Sisa ${remMin} Menit`,
        body: "Ketahanan dingin hampir habis. Segera gunakan atau pindahkan ASIP ke kulkas.",
        tag: `travel-${roomCode}`,
        url: roomUrl
      });
    } else if (remMs <= 0 && remMs >= -120 * 60000) {
      alerts.push({
        key: `travel_exp_${roomCode}_${tr.expiresAt}`,
        title: "⚠️ Timer Cooler Bag Sudah Habis",
        body: "Periksa suhu ASIP di dalam cooler bag ya.",
        tag: `travel-${roomCode}`,
        url: roomUrl
      });
    }
  }

  return alerts;
}

module.exports = async function handler(req, res) {
  const env = getEnv();
  const action = String((req.query && req.query.action) || "").toLowerCase();

  try {
    // 1. Dynamic PWA Manifest (agar iPhone Add to Home Screen menyimpan ?room=...)
    if (action === "manifest") {
      const room = sanitizeRoom(req.query && req.query.room);
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({
        name: "Sera — Baby & Caregiver Tracker",
        short_name: "Sera",
        description: "Tracker harian bayi & pengasuh untuk keluarga.",
        display: "standalone",
        background_color: "#F9F8F6",
        theme_color: "#F9F8F6",
        orientation: "portrait",
        scope: "/",
        start_url: room ? `/?room=${room}` : "/",
        icons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }
        ]
      });
    }

    // 2. Public Client Config (VAPID Public Key + Optional Supabase Public Config)
    if (action === "config") {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({
        vapidPublicKey: env.vapidPublicKey,
        supabaseUrl: env.supabaseUrl,
        supabaseAnonKey: env.supabaseAnonKey,
        pushReady: Boolean(env.vapidPublicKey && env.vapidPrivateKey && env.supabaseUrl && env.supabaseServiceKey)
      });
    }

    // 3. Subscribe Device
    if (action === "subscribe" && req.method === "POST") {
      const body = parseBody(req);
      const roomCode = sanitizeRoom(body.room_code);
      const userName = String(body.user_name || "").slice(0, 50);
      const sub = body.subscription;
      if (!roomCode || roomCode.length < 4 || !sub || !sub.endpoint) {
        return res.status(400).json({ ok: false, error: "Data room_code atau subscription tidak lengkap." });
      }
      const sb = getAdminClient(env);
      const { error } = await sb.from("sera_push_subs").upsert(
        {
          room_code: roomCode,
          user_name: userName,
          endpoint: sub.endpoint,
          subscription: sub,
          updated_at: Date.now()
        },
        { onConflict: "endpoint" }
      );
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    // 4. Unsubscribe Device
    if (action === "unsubscribe" && req.method === "POST") {
      const body = parseBody(req);
      const endpoint = String(body.endpoint || "");
      if (!endpoint) return res.status(400).json({ ok: false, error: "Endpoint kosong." });
      const sb = getAdminClient(env);
      const { error } = await sb.from("sera_push_subs").delete().eq("endpoint", endpoint);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    // 5. Test Push Notification (1-Tap Verify on iPhone & Android)
    if (action === "test" && req.method === "POST") {
      setupVapid(env);
      const body = parseBody(req);
      const roomCode = sanitizeRoom(body.room_code);
      const userName = String(body.user_name || "Orang Tua").slice(0, 40);
      let sub = body.subscription;

      if (!sub && body.endpoint) {
        const sb = getAdminClient(env);
        const { data } = await sb.from("sera_push_subs").select("subscription").eq("endpoint", body.endpoint).maybeSingle();
        if (data && data.subscription) sub = data.subscription;
      }
      if (!sub || !sub.endpoint) {
        return res.status(400).json({ ok: false, error: "Subscription HP ini belum ditemukan." });
      }

      const payload = JSON.stringify({
        title: "🔔 Tes Notifikasi Sera Berhasil!",
        body: `Halo ${userName}, notifikasi pengingat otomatis sudah aktif di HP ini.`,
        tag: "sera-test",
        url: roomCode ? `/?room=${encodeURIComponent(roomCode)}` : "/"
      });
      await webpush.sendNotification(sub, payload, { TTL: 300 });
      return res.status(200).json({ ok: true });
    }

    // 6. Cron Sweep (Dipanggil Supabase pg_cron setiap 2 menit)
    if (action === "cron") {
      const provided = String((req.query && req.query.secret) || req.headers["x-cron-secret"] || "");
      if (!env.cronSecret || provided !== env.cronSecret) {
        return res.status(401).json({ ok: false, error: "Unauthorized cron secret." });
      }
      setupVapid(env);
      const sb = getAdminClient(env);
      const now = Date.now();

      const { data: subs, error: subErr } = await sb.from("sera_push_subs").select("room_code, endpoint, subscription");
      if (subErr) throw subErr;
      if (!subs || !subs.length) {
        return res.status(200).json({ ok: true, checkedRooms: 0, sent: 0 });
      }

      const subsByRoom = {};
      for (const s of subs) {
        if (!subsByRoom[s.room_code]) subsByRoom[s.room_code] = [];
        subsByRoom[s.room_code].push(s);
      }
      const roomCodes = Object.keys(subsByRoom);

      const { data: rooms, error: roomErr } = await sb
        .from("sera_rooms")
        .select("room_code, state")
        .in("room_code", roomCodes);
      if (roomErr) throw roomErr;

      const candidateEvents = [];
      for (const r of rooms || []) {
        const evs = evaluateRoomAlerts(r.room_code, r.state, now);
        for (const ev of evs) candidateEvents.push({ roomCode: r.room_code, ...ev });
      }

      if (!candidateEvents.length) {
        return res.status(200).json({ ok: true, checkedRooms: roomCodes.length, eventsTriggered: 0, sent: 0 });
      }

      // Deduplicate against sera_push_log
      const keys = candidateEvents.map((e) => e.key);
      const { data: already } = await sb.from("sera_push_log").select("dedup_key").in("dedup_key", keys);
      const sentSet = new Set((already || []).map((x) => x.dedup_key));

      let eventsTriggered = 0;
      let sentCount = 0;
      const deadEndpoints = [];

      for (const ev of candidateEvents) {
        if (sentSet.has(ev.key)) continue;
        // Lock key first to avoid duplicates under concurrent runs
        const { error: lockErr } = await sb.from("sera_push_log").insert({
          dedup_key: ev.key,
          room_code: ev.roomCode,
          sent_at: now
        });
        if (lockErr) continue;

        eventsTriggered++;
        const payload = JSON.stringify({
          title: ev.title,
          body: ev.body,
          tag: ev.tag,
          url: ev.url
        });

        const targets = subsByRoom[ev.roomCode] || [];
        await Promise.all(
          targets.map(async (t) => {
            try {
              await webpush.sendNotification(t.subscription, payload, { TTL: 900 });
              sentCount++;
            } catch (err) {
              const code = err && err.statusCode;
              if (code === 404 || code === 410) deadEndpoints.push(t.endpoint);
            }
          })
        );
      }

      // Cleanup expired subscriptions & old push logs (> 7 days)
      if (deadEndpoints.length) {
        await sb.from("sera_push_subs").delete().in("endpoint", deadEndpoints);
      }
      await sb.from("sera_push_log").delete().lt("sent_at", now - 7 * 86400000);

      return res.status(200).json({
        ok: true,
        checkedRooms: roomCodes.length,
        eventsTriggered,
        sent: sentCount,
        removedDead: deadEndpoints.length
      });
    }

    return res.status(400).json({ ok: false, error: "Action tidak dikenal." });
  } catch (err) {
    console.error("Sera push API error:", err);
    return res.status(500).json({ ok: false, error: (err && err.message) || "Internal Server Error" });
  }
};
