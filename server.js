const express = require("express");
const crypto = require("crypto");
const https = require("https");
const { Telegraf, Markup } = require("telegraf");
const QRCode = require("qrcode");
const Tesseract = require("tesseract.js");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
app.use(express.json({ limit: "1mb" }));

// Short-lived QR image cache. Telegram fetches the QR from this public
// endpoint instead of Render uploading a multipart image to sendPhoto.
const depositQrImages = new Map();

app.get("/deposit-qr/:key.png", (req, res) => {
  const item = depositQrImages.get(req.params.key);
  if (!item || item.expiresAt < Date.now()) {
    depositQrImages.delete(req.params.key);
    return res.status(404).send("QR expired");
  }
  res.set({
    "Content-Type": "image/png",
    "Cache-Control": "no-store, max-age=0",
    "X-Content-Type-Options": "nosniff"
  });
  return res.status(200).send(item.buffer);
});

function cacheGeneratedImageBuffer(buffer, ttlMs = 15 * 60 * 1000) {
  const key = crypto.randomBytes(16).toString("hex");
  const expiresAt = Date.now() + ttlMs;
  depositQrImages.set(key, { buffer, expiresAt });
  setTimeout(() => depositQrImages.delete(key), ttlMs).unref?.();
  return `${APP_URL}/deposit-qr/${key}.png`;
}

async function sendImageWithFallback(ctx, bufferOrUrl, caption) {
  let target = bufferOrUrl;
  if (Buffer.isBuffer(bufferOrUrl) && APP_URL) {
    target = cacheGeneratedImageBuffer(bufferOrUrl);
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await ctx.replyWithPhoto(target, { caption });
      return true;
    } catch (e) {
      const msg = String(e?.description || e?.message || "").toLowerCase();
      console.warn(`sendImageWithFallback attempt ${attempt} failed:`, msg);
      if (attempt === 3 && Buffer.isBuffer(bufferOrUrl) && typeof target === "string") {
        try {
          await ctx.replyWithPhoto({ source: bufferOrUrl }, { caption });
          return true;
        } catch (e2) {
          console.error("sendImageWithFallback direct buffer failed:", e2?.message || e2);
        }
      }
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }
  return false;
}

async function fetchPollinationsImageBuffer(promptText, width = 1024, height = 1024) {
  const encoded = encodeURIComponent(promptText);
  const endpoints = [
    `https://image.pollinations.ai/prompt/${encoded}?width=${width}&height=${height}&nologo=true`,
    `https://pollinations.ai/p/${encoded}?width=${width}&height=${height}&nologo=true`
  ];
  for (const url of endpoints) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { "User-Agent": "Mozilla/5.0", "Accept": "image/*" }
      });
      clearTimeout(timer);
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 4096) return buf;
      }
    } catch (e) {
      console.warn("Pollinations fetch failed:", url, e?.message || e);
    }
  }
  return null;
}


// ---------------- MINI APP WEB DEVICE VERIFICATION (ANTI-FAKE REFERRAL) ----------------
function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",")[0].trim();
  return req.socket?.remoteAddress || req.ip || "unknown";
}

function hashDeviceValue(value) {
  return crypto.createHash("sha256").update(String(value || "") + ":" + WEBHOOK_SECRET).digest("hex");
}

app.get("/verify-device", (req, res) => {
  const uid = String(req.query.uid || "").trim();
  const ref = String(req.query.ref || "").trim();
  if (!/^\d{5,20}$/.test(uid)) {
    return res.status(400).send("Invalid user ID.");
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Device Verification - ${BOT_NAME}</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f172a;
      color: #f8fafc;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 16px;
      padding: 28px 22px;
      max-width: 380px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 40px rgba(0,0,0,0.4);
    }
    .icon { font-size: 46px; margin-bottom: 10px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #cbd5e1; line-height: 1.5; margin: 0 0 20px; }
    button {
      background: #22c55e;
      color: #052e16;
      border: none;
      border-radius: 10px;
      padding: 13px 20px;
      font-size: 15px;
      font-weight: 700;
      width: 100%;
      cursor: pointer;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .status { margin-top: 16px; font-size: 14px; font-weight: 600; }
    .ok { color: #4ade80; }
    .err { color: #f87171; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🛡️</div>
    <h1>Device Verification</h1>
    <p>Anti-fake referral security check ke liye neeche button dabayein. Verification complete hone par hi ₹2 referral bonus eligible hoga.</p>
    <button id="verifyBtn">✅ Verify My Device</button>
    <div id="status" class="status"></div>
  </div>
  <script>
    const tg = window.Telegram?.WebApp;
    if (tg) { tg.ready(); tg.expand(); }

    function getCanvasFingerprint() {
      try {
        const c = document.createElement("canvas");
        c.width = 240; c.height = 40;
        const ctx = c.getContext("2d");
        ctx.textBaseline = "top";
        ctx.font = "14px Arial";
        ctx.fillStyle = "#f60";
        ctx.fillRect(10, 5, 100, 20);
        ctx.fillStyle = "#069";
        ctx.fillText("ZYNTRA_VERIFY_2026", 4, 8);
        return c.toDataURL();
      } catch { return "no_canvas"; }
    }

    async function sha256(str) {
      const buf = new TextEncoder().encode(str);
      const hash = await crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
    }

    document.getElementById("verifyBtn").addEventListener("click", async () => {
      const btn = document.getElementById("verifyBtn");
      const statusEl = document.getElementById("status");
      btn.disabled = true;
      statusEl.className = "status";
      statusEl.textContent = "⏳ Device verify ho raha hai...";
      try {
        const rawFp = [
          navigator.userAgent || "",
          navigator.language || "",
          navigator.platform || "",
          screen.width + "x" + screen.height + "x" + screen.colorDepth,
          Intl.DateTimeFormat().resolvedOptions().timeZone || "",
          navigator.hardwareConcurrency || "",
          navigator.deviceMemory || "",
          getCanvasFingerprint()
        ].join("|");
        const deviceHash = await sha256(rawFp);

        const resp = await fetch("/api/verify-device", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            telegram_id: "${uid}",
            referrer_id: "${ref}",
            device_hash: deviceHash,
            user_agent: (navigator.userAgent || "").slice(0, 200)
          })
        });
        const data = await resp.json();
        if (data.ok) {
          statusEl.className = "status ok";
          statusEl.textContent = "✅ " + (data.message || "Device verified! Ab aap bot mein wapas ja sakte hain.");
          setTimeout(() => { if (tg && tg.close) tg.close(); }, 1800);
        } else {
          statusEl.className = "status err";
          statusEl.textContent = "❌ " + (data.message || "Verification failed.");
          btn.disabled = false;
        }
      } catch (e) {
        statusEl.className = "status err";
        statusEl.textContent = "❌ Network error. Dobara try karein.";
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(html);
});

app.post("/api/verify-device", async (req, res) => {
  try {
    const telegramId = String(req.body?.telegram_id || "").trim();
    const deviceHashRaw = String(req.body?.device_hash || "").trim();
    const userAgent = String(req.body?.user_agent || "").slice(0, 200);
    if (!/^\d{5,20}$/.test(telegramId) || deviceHashRaw.length < 16) {
      return res.status(400).json({ ok: false, message: "Invalid verification data." });
    }

    const ipHash = hashDeviceValue(getClientIp(req));
    const deviceHash = hashDeviceValue(deviceHashRaw);

    // 1. Check if this device_hash is already registered to a DIFFERENT Telegram user
    const existingDevice = await supabaseTable(
      `zyntra_device_verifications?select=telegram_id&device_hash=eq.${encodeURIComponent(deviceHash)}&limit=1`
    ).catch(() => []);
    if (existingDevice && existingDevice.length > 0 && String(existingDevice[0].telegram_id) !== telegramId) {
      await supabaseTable(
        `zyntra_referrals?referred_id=eq.${encodeURIComponent(telegramId)}&status=eq.pending`,
        { method: "PATCH", body: { status: "rejected_fake_device", device_hash: deviceHash, ip_hash: ipHash, device_verified: false } }
      ).catch(() => {});
      return res.status(403).json({
        ok: false,
        message: "Ye device pehle se kisi aur account se verified hai. Duplicate / fake refer allowed nahi hai."
      });
    }

    // 2. Check if this IP address is already registered to a DIFFERENT Telegram user (same network/device block)
    const existingIp = await supabaseTable(
      `zyntra_device_verifications?select=telegram_id&ip_hash=eq.${encodeURIComponent(ipHash)}&limit=1`
    ).catch(() => []);
    if (existingIp && existingIp.length > 0 && String(existingIp[0].telegram_id) !== telegramId) {
      await supabaseTable(
        `zyntra_referrals?referred_id=eq.${encodeURIComponent(telegramId)}&status=eq.pending`,
        { method: "PATCH", body: { status: "rejected_fake_device", device_hash: deviceHash, ip_hash: ipHash, device_verified: false } }
      ).catch(() => {});
      return res.status(403).json({
        ok: false,
        message: "Same IP / network se multiple accounts verify karna allowed nahi hai."
      });
    }

    // Save or update device verification for this Telegram user
    await supabaseTable("zyntra_device_verifications?on_conflict=telegram_id", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: [{
        telegram_id: telegramId,
        device_hash: deviceHash,
        ip_hash: ipHash,
        user_agent: userAgent,
        verified_at: new Date().toISOString()
      }]
    });

    // Update pending referral row with verified device_hash & ip_hash
    const pendingRows = await supabaseTable(
      `zyntra_referrals?select=id,referrer_id&referred_id=eq.${encodeURIComponent(telegramId)}&status=eq.pending&limit=1`
    ).catch(() => []);

    if (pendingRows && pendingRows.length > 0) {
      const refRow = pendingRows[0];
      // Check if referrer used the exact same device
      const referrerDevice = await supabaseTable(
        `zyntra_device_verifications?select=device_hash&telegram_id=eq.${encodeURIComponent(refRow.referrer_id)}&limit=1`
      ).catch(() => []);

      if (referrerDevice && referrerDevice.length > 0 && referrerDevice[0].device_hash === deviceHash) {
        await supabaseTable(
          `zyntra_referrals?id=eq.${refRow.id}&status=eq.pending`,
          { method: "PATCH", body: { status: "rejected_fake_device", device_hash: deviceHash, ip_hash: ipHash, device_verified: false } }
        ).catch(() => {});
        return res.status(403).json({
          ok: false,
          message: "Referrer aur invited user ka device same hai. Self/fake refer blocked!"
        });
      }

      await supabaseTable(
        `zyntra_referrals?id=eq.${refRow.id}&status=eq.pending`,
        { method: "PATCH", body: { device_hash: deviceHash, ip_hash: ipHash, device_verified: true } }
      ).catch(() => {});
    }

    await bot.telegram.sendMessage(
      telegramId,
      "✅ <b>Device Verified Successfully!</b>\n\nAb jab aap kam se kam <b>₹5</b> ka first deposit karenge, to aap dono ko 🟡 <b>₹2</b> Referral Bonus mil jayega.",
      { parse_mode: "HTML" }
    ).catch(() => {});

    return res.json({ ok: true, message: "Device verified! Ab bot mein wapas jakar ₹5+ deposit karein." });
  } catch (e) {
    console.error("Verify device API error:", e?.message || e);
    return res.status(500).json({ ok: false, message: "Server error. Thodi der baad try karein." });
  }
});
// ---------------- END MINI APP WEB DEVICE VERIFICATION ----------------


const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const APP_URL = (process.env.APP_URL || "").replace(/\/+$/, "");
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

const OWNER_ID = "7927224931";
const BOT_USERNAME = "PAPA_SAI_PANGA_BOT";
const BOT_NAME = "ZYNTRA BOT";

if (!BOT_TOKEN || !APP_URL || !SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  throw new Error("Required environment variables missing");
}

const WEBHOOK_SECRET = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex");
// Avoid stale keep-alive sockets to Telegram API. This helps prevent
// intermittent ECONNRESET / "socket hang up" errors on sendPhoto requests.
const telegramHttpsAgent = new https.Agent({ keepAlive: true, family: 4, timeout: 30000 });
const bot = new Telegraf(BOT_TOKEN, {
  telegram: { agent: telegramHttpsAgent },
  handlerTimeout: 180000
});
const sessions = new Map();
const betBroadcastMessages = new Map(); // gameId -> Array<{ chatId: string, messageId: number }>
let botInfo = null;
const ownerSettingsCache = { maintenance_mode: false };
const BOT_STARTED_AT = Date.now();

// Keep maintenance protection and activity logging, but do not send
// temporary "Processing..." messages to users.
bot.use(async (ctx, next) => {
  const hasUserUpdate = Boolean(ctx.from && (ctx.message || ctx.callbackQuery));
  if (!hasUserUpdate) return next();

  // Compulsory join check for all Owner-added channels (non-owner users)
  if (ctx.chat?.type === "private" && !isOwner(ctx) && ctx.callbackQuery?.data !== "check_membership") {
    const textMsg = ctx.message?.text?.trim() || "";
    const isStartCmd = textMsg.startsWith("/start");
    if (!isStartCmd) {
      try {
        const allCh = await getActiveChannels();
        if (allCh && allCh.length > 0) {
          const joinedCh = await getJoinedChannels(ctx, allCh);
          const joinedIds = new Set(joinedCh.map(c => String(c.id)));
          const missing = allCh.filter(c => !joinedIds.has(String(c.id)));
          if (missing.length > 0) {
            if (ctx.callbackQuery) {
              await ctx.answerCbQuery("Pehle sabhi compulsory channels join karein!", { show_alert: true }).catch(() => {});
            }
            return ctx.reply(
              `⚠️ Bot use karne ke liye sabhi **${allCh.length}** channel(s) join karna compulsory hai.\n\nNeeche diye gaye channel(s) join karein, phir ‘✅ I Joined — Check Again’ dabayein.`,
              { parse_mode: "Markdown", ...channelJoinKeyboard(missing) }
            );
          }
        }
      } catch (e) {
        console.warn("Compulsory join check skipped:", e?.message || e);
      }
    }
  }

  if (ownerSettingsCache.maintenance_mode && !isOwner(ctx)) {
    if (ctx.callbackQuery) {
      return ctx.answerCbQuery(
        "Bot maintenance mode mein hai. Thodi der baad try karein.",
        { show_alert: true }
      ).catch(() => {});
    }
    return ctx.reply("🛠️ Bot abhi maintenance mode mein hai. Kripya baad mein try karein.").catch(() => {});
  }

  void logActivity(ctx, ctx.callbackQuery ? "button_click" : "message_received").catch(() => {});
  return next();
});

async function supabaseRpc(functionName, params = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(params)
  });

  const result = await response.text();

  if (!response.ok) {
    console.error("Supabase RPC:", functionName, response.status, result);
    throw new Error("DATABASE_ERROR");
  }

  return result ? JSON.parse(result) : null;
}

async function supabaseTable(path, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: options.method || "GET",
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation"
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });

  const body = await response.text();

  if (!response.ok) {
    console.error("Supabase REST:", response.status, body);
    throw new Error("DATABASE_ERROR");
  }

  return body ? JSON.parse(body) : null;
}

async function supabaseCount(table, filters = "") {
  const query = `${table}?select=*&${filters ? filters + "&" : ""}limit=1`;
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${query}`, {
    method: "GET",
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      Prefer: "count=exact",
      Range: "0-0"
    }
  });
  if (!response.ok) throw new Error(`COUNT_${table}_FAILED`);
  const range = response.headers.get("content-range") || "";
  const total = Number(range.split("/").pop());
  return Number.isFinite(total) ? total : 0;
}

async function logActivity(ctx, eventType, details = {}) {
  if (!ctx?.from) return;
  const session = getSession(ctx) || {};
  // Keep last-seen profile data current whenever the user interacts.
  await supabaseTable("zyntra_bot_users?on_conflict=telegram_id", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: [{
      telegram_id: String(ctx.from.id),
      username: ctx.from.username || null,
      display_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || null,
      updated_at: new Date().toISOString()
    }]
  });
  await supabaseTable("zyntra_activity_logs", {
    method: "POST",
    prefer: "return=minimal",
    body: [{
      telegram_id: String(ctx.from.id),
      username: ctx.from.username || null,
      display_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || null,
      event_type: String(eventType).slice(0, 80),
      channel_id: session.channel?.id || null,
      details: details && typeof details === "object" ? details : {}
    }]
  });
}

async function getOwnerSetting(key, fallback = null) {
  const rows = await supabaseTable(`zyntra_bot_settings?select=setting_value&setting_key=eq.${encodeURIComponent(key)}&limit=1`);
  return rows?.[0]?.setting_value ?? fallback;
}

async function setOwnerSetting(key, value) {
  await supabaseTable("zyntra_bot_settings?on_conflict=setting_key", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: [{ setting_key: key, setting_value: value, updated_at: new Date().toISOString() }]
  });
}

async function loadOwnerSettings() {
  try { ownerSettingsCache.maintenance_mode = Boolean(await getOwnerSetting("maintenance_mode", false)); }
  catch (e) { console.warn("Owner settings load skipped:", e.message); }
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

async function showOwnerStatus(ctx) {
  const [me, webhook, users, channels, db] = await Promise.all([
    bot.telegram.getMe(), bot.telegram.getWebhookInfo(),
    supabaseCount("zyntra_bot_users"), supabaseCount("bot_channels"),
    supabaseTable("zyntra_bot_users?select=telegram_id&limit=1").then(() => true).catch(() => false)
  ]);
  const uptime = Math.max(0, Math.floor((Date.now() - BOT_STARTED_AT) / 1000));
  const uptimeText = `${Math.floor(uptime / 86400)}d ${Math.floor((uptime % 86400) / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`;
  return ctx.reply(
    `🤖 ${BOT_NAME} — BOT STATUS\n\nUsername: @${me.username}\nRuntime: ${uptimeText}\nWebhook: ${webhook.url ? "🟢 Active" : "🔴 Inactive"}\nPending updates: ${webhook.pending_update_count || 0}\nDatabase: ${db ? "🟢 Connected" : "🔴 Error"}\nTotal users: ${users}\nTotal channels: ${channels}\nMaintenance: ${ownerSettingsCache.maintenance_mode ? "ON" : "OFF"}`,
    ownerKeyboard()
  );
}

async function showOwnerUsers(ctx, page = 0) {
  const limit = 10, offset = Math.max(0, page) * limit;
  const [users, total] = await Promise.all([
    supabaseTable(`zyntra_bot_users?select=telegram_id,username,display_name,updated_at&order=updated_at.desc&limit=${limit}&offset=${offset}`),
    supabaseCount("zyntra_bot_users")
  ]);
  const rows = (users || []).map(u => [Markup.button.callback(
    safeSlice(`${u.display_name || u.username || u.telegram_id} · ${u.telegram_id}`, 60),
    `owner_user:${u.telegram_id}`
  )]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback("⬅️ Previous", `owner_users:${page - 1}`));
  if (offset + limit < total) nav.push(Markup.button.callback("Next ➡️", `owner_users:${page + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback("↻ Refresh", `owner_users:${page}`)]);
  return ctx.reply(`👥 USER MANAGEMENT\nTotal users: ${total}\nPage: ${page + 1}\n\n${(users || []).map((u, i) => `${offset + i + 1}. ${u.display_name || "Name unavailable"}\n   ${u.username ? "@" + u.username + " · " : ""}ID: ${u.telegram_id}\n   Last seen: ${formatDate(u.updated_at)}`).join("\n\n") || "No users found."}`, Markup.inlineKeyboard(rows));
}

async function showOwnerUserDetail(ctx, telegramId) {
  const [users, memberships, deposits, ledger] = await Promise.all([
    supabaseTable(`zyntra_bot_users?select=*&telegram_id=eq.${encodeURIComponent(telegramId)}&limit=1`),
    supabaseTable(`zyntra_user_channels?select=channel_id,updated_at&telegram_id=eq.${encodeURIComponent(telegramId)}&order=updated_at.desc`),
    supabaseTable(`zyntra_deposit_requests?select=id,amount,status,channel_name,created_at,transaction_id&telegram_id=eq.${encodeURIComponent(telegramId)}&order=created_at.desc&limit=20`),
    supabaseTable(`zyntra_wallet_ledger?select=amount,entry_type,channel_id,created_at,note&telegram_id=eq.${encodeURIComponent(telegramId)}&order=created_at.desc&limit=20`)
  ]);
  const u = users?.[0];
  if (!u) return ctx.reply("User record nahi mila.", ownerKeyboard());
  const channels = await loadOwnerChannels();
  const channelNames = (memberships || []).map(m => channels.find(c => Number(c.id) === Number(m.channel_id))?.channel_name || `Channel #${m.channel_id}`);
  const approved = (deposits || []).filter(d => d.status === "approved");
  const approvedTotal = approved.reduce((sum, d) => sum + Number(d.amount || 0), 0);
  const ledgerBalance = (ledger || []).reduce((sum, x) => sum + Number(x.amount || 0), 0);
  const depositLines = (deposits || []).slice(0, 8).map(d => `#${d.id} · ₹${Number(d.amount).toFixed(2)} · ${d.status} · ${d.channel_name} · ${formatDate(d.created_at)}`).join("\n") || "No payment records";
  return ctx.reply(`👤 USER DETAILS\n\nName: ${u.display_name || "—"}\nUsername: ${u.username ? "@" + u.username : "—"}\nTelegram ID: ${u.telegram_id}\nLast activity: ${formatDate(u.updated_at)}\n\nChannels (${channelNames.length}):\n${channelNames.join("\n") || "None"}\n\nApproved payments (last 20): ${approved.length} · ₹${approvedTotal.toFixed(2)}\nLedger net (last 20 entries): ₹${ledgerBalance.toFixed(2)}\n\nRecent payment requests:\n${depositLines}`, Markup.inlineKeyboard([[Markup.button.callback("⬅️ Back to Users", "owner_users:0")]]));
}

async function showOwnerPayments(ctx, page = 0) {
  const limit = 10, offset = Math.max(0, page) * limit;
  const [rows, total] = await Promise.all([
    supabaseTable(`zyntra_deposit_requests?select=id,telegram_id,username,display_name,channel_name,amount,transaction_id,reviewed_by,reviewed_at,created_at&status=eq.approved&order=reviewed_at.desc.nullslast&limit=${limit}&offset=${offset}`),
    supabaseCount("zyntra_deposit_requests", "status=eq.approved")
  ]);
  const buttons = (rows || []).map(r => [Markup.button.callback(safeSlice(`₹${Number(r.amount).toFixed(2)} · ${r.display_name || r.telegram_id} · #${r.id}`, 60), `owner_payment:${r.id}`)]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback("⬅️ Previous", `owner_payments:${page - 1}`));
  if (offset + limit < total) nav.push(Markup.button.callback("Next ➡️", `owner_payments:${page + 1}`));
  if (nav.length) buttons.push(nav);
  buttons.push([Markup.button.callback("↻ Refresh", `owner_payments:${page}`)]);
  const body = (rows || []).map((r, i) => `${offset + i + 1}. ₹${Number(r.amount).toFixed(2)} · ${r.display_name || "User"} (ID ${r.telegram_id})\n   ${r.channel_name} · Request #${r.id}\n   UTR: ${r.transaction_id || "—"} · Approved: ${formatDate(r.reviewed_at)}`).join("\n\n") || "No approved payment records yet.";
  return ctx.reply(`💳 PAYMENT RECORDS — APPROVED\nTotal approved: ${total}\nPage: ${page + 1}\n\n${body}`, Markup.inlineKeyboard(buttons));
}

async function showOwnerPaymentDetail(ctx, requestId) {
  const rows = await supabaseTable(`zyntra_deposit_requests?select=id,telegram_id,username,display_name,channel_name,amount,transaction_id,status,reviewed_by,reviewed_at,created_at&status=eq.approved&id=eq.${requestId}&limit=1`);
  const r = rows?.[0];
  if (!r) return ctx.reply("Approved payment record nahi mila.", ownerKeyboard());
  return ctx.reply(`💳 APPROVED PAYMENT #${r.id}\n\nUser: ${r.display_name || "—"}\nUsername: ${r.username ? "@" + r.username : "—"}\nTelegram ID: ${r.telegram_id}\nChannel: ${r.channel_name}\nAmount: ₹${Number(r.amount).toFixed(2)}\nTransaction ID: ${r.transaction_id || "—"}\nSubmitted: ${formatDate(r.created_at)}\nApproved: ${formatDate(r.reviewed_at)}\nApproved by: ${r.reviewed_by || "—"}`, Markup.inlineKeyboard([[Markup.button.callback("⬅️ Back to Payments", "owner_payments:0")]]));
}

async function showOwnerBroadcasts(ctx, page = 0) {
  const limit = 10, offset = Math.max(0, page) * limit;
  const [rows, total] = await Promise.all([
    supabaseTable(`zyntra_announcements?select=id,scope,channel_name,message_text,created_at,created_by&order=created_at.desc&limit=${limit}&offset=${offset}`),
    supabaseCount("zyntra_announcements")
  ]);
  const buttons = (rows || []).map(r => [Markup.button.callback(`#${r.id} · ${safeSlice((r.message_text || "").replace(/\s+/g, " "), 42)}`, `owner_broadcast:${r.id}`)]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback("⬅️ Previous", `owner_broadcasts:${page - 1}`));
  if (offset + limit < total) nav.push(Markup.button.callback("Next ➡️", `owner_broadcasts:${page + 1}`));
  if (nav.length) buttons.push(nav);
  buttons.push([Markup.button.callback("↻ Refresh", `owner_broadcasts:${page}`)]);
  return ctx.reply(`📜 BROADCAST HISTORY\nTotal posts: ${total}\nPage: ${page + 1}\n\n${(rows || []).map(r => `#${r.id} · ${r.scope === "global" ? "GLOBAL" : r.channel_name || "CHANNEL"} · ${formatDate(r.created_at)}\n${safeSlice(String(r.message_text || "").replace(/\s+/g, " "), 110)}`).join("\n\n") || "No broadcast history."}`, Markup.inlineKeyboard(buttons));
}

async function showOwnerBroadcastDetail(ctx, id) {
  const rows = await supabaseTable(`zyntra_announcements?select=id,scope,channel_name,message_text,created_at,created_by,auto_delete_at& id=eq.${id}&limit=1`.replace("& ", "&"));
  const r = rows?.[0];
  if (!r) return ctx.reply("Broadcast record nahi mila.", ownerKeyboard());
  return ctx.reply(`📢 BROADCAST #${r.id}\n\nType: ${r.scope}\nChannel: ${r.channel_name || "All users"}\nCreated: ${formatDate(r.created_at)}\nCreated by: ${r.created_by}\nAuto delete: ${formatDate(r.auto_delete_at)}\n\n${safeSlice(String(r.message_text || ""), 2500)}`, Markup.inlineKeyboard([[Markup.button.callback("⬅️ Back to History", "owner_broadcasts:0")]]));
}

async function showOwnerActivityLogs(ctx, page = 0) {
  const limit = 15, offset = Math.max(0, page) * limit;
  const [rows, total] = await Promise.all([
    supabaseTable(`zyntra_activity_logs?select=id,telegram_id,username,display_name,event_type,channel_id,details,created_at&order=created_at.desc&limit=${limit}&offset=${offset}`),
    supabaseCount("zyntra_activity_logs")
  ]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback("⬅️ Previous", `owner_logs:${page - 1}`));
  if (offset + limit < total) nav.push(Markup.button.callback("Next ➡️", `owner_logs:${page + 1}`));
  const buttons = nav.length ? [nav] : [];
  buttons.push([Markup.button.callback("↻ Refresh", `owner_logs:${page}`)]);
  const body = (rows || []).map((r, i) => `${offset + i + 1}. ${r.event_type} · ${r.display_name || r.telegram_id} (${r.telegram_id})\n   ${r.username ? "@" + r.username + " · " : ""}Channel: ${r.channel_id || "—"} · ${formatDate(r.created_at)}`).join("\n\n") || "No activity recorded.";
  return ctx.reply(`📋 ACTIVITY LOGS\nTotal events: ${total}\nPage: ${page + 1}\n\n${body}`, Markup.inlineKeyboard(buttons));
}

async function showOwnerReports(ctx) {
  const [users, channels, approved, pending, rejected, broadcasts, comments, reactions] = await Promise.all([
    supabaseCount("zyntra_bot_users"), supabaseCount("bot_channels"),
    supabaseCount("zyntra_deposit_requests", "status=eq.approved"),
    supabaseCount("zyntra_deposit_requests", "status=eq.pending"),
    supabaseCount("zyntra_deposit_requests", "status=eq.rejected"),
    supabaseCount("zyntra_announcements"), supabaseCount("zyntra_announcement_comments"),
    supabaseCount("zyntra_announcement_reactions")
  ]);
  return ctx.reply(`📊 BOT REPORTS\n\n👥 Total users: ${users}\n📢 Total channels: ${channels}\n📣 Total announcements: ${broadcasts}\n💬 Total comments: ${comments}\n❤️ Total reactions: ${reactions}\n\n💳 PAYMENT SUMMARY\nApproved: ${approved}\nPending: ${pending}\nRejected: ${rejected}\n\nReport generated: ${formatDate(new Date().toISOString())}`, Markup.inlineKeyboard([[Markup.button.callback("↻ Refresh Reports", "owner_reports")]]));
}

async function showOwnerSettings(ctx) {
  const me = await bot.telegram.getMe();
  const webhook = await bot.telegram.getWebhookInfo();
  return ctx.reply(`🛠️ BOT SETTINGS\n\nBot: @${me.username}\nOwner Telegram ID: ${OWNER_ID}\nWebhook: ${webhook.url ? "Active" : "Inactive"}\nMaintenance mode: ${ownerSettingsCache.maintenance_mode ? "🟢 ON" : "⚪ OFF"}\n\nMaintenance ON karne par owner ke alawa sabhi users aur channel admins ko temporary maintenance message milega.`, Markup.inlineKeyboard([
    [Markup.button.callback(ownerSettingsCache.maintenance_mode ? "🔴 Turn Maintenance OFF" : "🟠 Turn Maintenance ON", "owner_maintenance_toggle")],
    [Markup.button.callback("↻ Refresh Settings", "owner_settings")]
  ]));
}

async function showOwnerDeleteData(ctx) {
  return ctx.reply("🧹 DELETE DATA\n\nClear All Bot Data: deletes all application records across the entire bot. Channel connections/configurations will remain saved.", Markup.inlineKeyboard([
    [Markup.button.callback("⚠️ Clear All Bot Data", "owner_delete_all_confirm")],
    [Markup.button.callback("↩️ Back", "owner_delete_back")]
  ]));
}

async function showOwnerDeleteChannelList(ctx) {
  const channels = await loadOwnerChannels();
  if (!channels.length) return ctx.reply("Koi connected channel nahi mila.", ownerKeyboard());
  return ctx.reply("Jis channel ka data clear karna hai use select karein:", Markup.inlineKeyboard([
    ...channels.map(c => [Markup.button.callback(`📢 ${safeSlice(String(c.channel_name), 45)}`, `owner_delete_channel_confirm:${c.id}`)]),
    [Markup.button.callback("↩️ Back", "owner_delete_menu")]
  ]));
}

const BUTTONS = {
  owner: {
    addChannel: "➕ Add Channel",
    manageChannels: "📢 Manage Channels",
    removeChannel: "🗑️ Remove Channel",
    pause: "⏸️ Pause / Resume Channel",
    channelAdmins: "🛡️ Manage Admins",
    ownerPanel: "👑 Owner Panel",
    adminPanel: "🛡️ Admin Panel",
    backDashboard: "↩️ Back to Channel Dashboard",
    backOwner: "↩️ Back to Owner Panel",
    scanners: "🔍 Manage Scanners",
    announcement: "📣 Announcement",
    status: "🤖 Bot Status",
    settings: "🛠️ Bot Settings",
    reports: "📊 Reports",
    logs: "📋 Activity Logs",
    allUsers: "👥 User Management",
    payments: "💳 Payment Records",
    history: "📜 Broadcast History",
    deleteData: "🧹 Delete Data",
    giveWinning: "🟢 Send Winning ₹",
    manageTools: "🧰 Manage Tools"
  },

  user: {
    register: "📝 Register Now",
    addVotes: "🗳️ Add Votes",
    joinLiveBet: "🎯 Join Live Bet",
    placeBet: "🎲 Place Bet",
    balance: "💰 Check Balance",
    profile: "👤 My Profile",
    addDeposit: "💳 Add Deposit",
    withdraw: "💸 Withdraw",
    walletHistory: "📜 Wallet History",
    switchChannel: "🔄 Switch Channel",
    redeemPromo: "🎟️ Redeem Promo",
    refer: "🎁 Refer & Earn (₹2)",
    tools: "🛠️ Tools",
    videoDl: "🎬 Video Downloader",
    zyntraAi: "🤖 Zyntra AI",
    hosting: "🌐 Hosting"
  },

  admin: {
    channel: "📊 Channel Dashboard",
    switchChannel: "🔄 Switch Channel",
    back: "↩️ Back to Channel Dashboard",
    users: "👥 User Management",
    reports: "📈 Channel Reports",
    announcement: "📣 Announcement",
    scanners: "🔍 Manage Scanners",
    contests: "🏆 Contest Manager",
    createBetGames: "🎮 Create Bet Games",
    cancelBetGame: "❌ Cancel Live Bet",
    promos: "🎁 Promo Manager"
  }
};

const isOwner = ctx => String(ctx.from?.id) === OWNER_ID;

const cleanButton = v =>
  String(v || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

const safeSlice = (v, max) => Array.from(String(v ?? "")).slice(0, max).join("");

const setSession = (ctx, data) => {
  const uid = String(ctx.from.id);
  const previous = sessions.get(uid);
  const next = { ...data };
  // Keep a channel admin's selected channel while moving between panel steps.
  // Explicit channel/admin values always win (e.g. switching channels).
  if (!isOwner(ctx) && previous?.admin && previous?.channel) {
    if (!Object.prototype.hasOwnProperty.call(next, "channel")) next.channel = previous.channel;
    if (!Object.prototype.hasOwnProperty.call(next, "admin")) next.admin = true;
  }
  sessions.set(uid, next);
  return next;
};

const getSession = ctx =>
  sessions.get(String(ctx.from.id));

function ownerKeyboard() {
  const b = BUTTONS.owner;

  return Markup.keyboard([
    [b.addChannel, b.manageChannels],
    [b.removeChannel, b.pause],
    [b.channelAdmins],
    [b.scanners, b.announcement],
    [b.status, b.settings],
    [b.reports, b.logs],
    [b.allUsers, b.payments],
    [b.history],
    [b.giveWinning],
    [b.manageTools, b.deleteData],
    ["↩️ Back to User Dashboard"]
  ]).resize();
}

function userKeyboard() {
  const b = BUTTONS.user;

  return Markup.keyboard([
    [b.zyntraAi, b.videoDl],
    [b.tools, b.refer],
    [b.register, b.addVotes],
    [b.joinLiveBet, b.placeBet],
    [b.balance, b.addDeposit],
    [b.withdraw, b.walletHistory],
    [b.hosting, b.profile],
    [b.redeemPromo]
  ]).resize();
}

function channelAdminKeyboard() {
  const b = BUTTONS.admin;

  return Markup.keyboard([
    [b.channel, b.users],
    [b.reports, b.announcement],
    [b.contests, b.createBetGames],
    [b.cancelBetGame, b.promos]
  ]).resize();
}

function channelUserDashboardKeyboard(isAdminUser = false, isOwnerUser = false) {
  const b = BUTTONS.user;

  const rows = [
    [b.zyntraAi, b.videoDl],
    [b.tools, b.refer],
    [b.register, b.addVotes],
    [b.joinLiveBet, b.placeBet],
    [b.balance, b.addDeposit],
    [b.withdraw, b.walletHistory],
    [b.hosting, b.profile],
    [b.redeemPromo]
  ];

  if (isAdminUser || isOwnerUser) {
    const panelRow = [];
    if (isAdminUser) panelRow.push("🛡️ Admin Panel");
    if (isOwnerUser) panelRow.push("👑 Owner Panel");
    rows.push(panelRow);
  }

  return Markup.keyboard(rows).resize();
}

/* Paused channels remain visible and selectable. */
async function getActiveChannels() {
  return await supabaseTable(
    "bot_channels?select=id,channel_id,channel_name,channel_username,channel_link,is_active,pause_reason,pause_mode,pause_buttons&order=created_at.asc"
  );
}

async function getJoinedChannels(ctx, channels) {
  const joined = [];

  for (const channel of channels) {
    try {
      const member = await bot.telegram.getChatMember(
        channel.channel_id,
        ctx.from.id
      );

      if (
        ["creator", "administrator", "member"].includes(member.status) ||
        (member.status === "restricted" && member.is_member)
      ) {
        joined.push(channel);
      }
    } catch (e) {
      console.error("Membership check failed:", channel.channel_id, e.message);
    }
  }

  return joined;
}

async function getAdminChannels(telegramId) {
  const result = await supabaseRpc("get_accessible_channels", {
    p_telegram_id: String(telegramId)
  });

  if (!result?.ok) return [];

  return result.channels || [];
}

function channelJoinKeyboard(channels) {
  const rows = channels
    .filter(c => c.channel_link || c.channel_username)
    .map(c => [
      Markup.button.url(
        "📢 Join " + (c.channel_name || "Channel"),
        c.channel_link ||
          `https://t.me/${String(c.channel_username).replace(/^@/, "")}`
      )
    ]);

  rows.push([
    Markup.button.callback(
      "✅ I Joined — Check Again",
      "check_membership"
    )
  ]);

  return Markup.inlineKeyboard(rows);
}

async function showUserChannelPicker(ctx, channels, joined = []) {
  if (!channels.length) {
    return ctx.reply(
      "Abhi koi channel available nahi hai. Kripya baad mein /start karein.",
      userKeyboard()
    );
  }

  // Compulsory join: User must join ALL active channels added via Owner Panel
  const joinedIds = new Set(joined.map(c => String(c.id)));
  const missingChannels = channels.filter(c => !joinedIds.has(String(c.id)));

  if (missingChannels.length > 0) {
    return ctx.reply(
      `👋 ZYNTRA BOT mein swagat hai!\n\nBot use karne ke liye neeche diye gaye **sabhi ${missingChannels.length} channel(s)** join karna compulsory hai. Join karne ke baad ‘✅ I Joined — Check Again’ dabayein.`,
      { parse_mode: "Markdown", ...channelJoinKeyboard(missingChannels) }
    );
  }

  // All compulsory channels joined — auto-open user dashboard without channel selection
  const firstChannel = joined[0];
  const adminChannels = await getAdminChannels(ctx.from.id).catch(() => []);
  const isAdminUser = Array.isArray(adminChannels) && adminChannels.length > 0;
  return showChannelDashboard(ctx, firstChannel, isAdminUser);
}

async function rememberBotUser(ctx) {
  const id = String(ctx.from.id);
  await supabaseTable("zyntra_bot_users?on_conflict=telegram_id", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: [{
      telegram_id: id,
      username: ctx.from.username || null,
      display_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || null,
      updated_at: new Date().toISOString()
    }]
  });
}

async function rememberUserChannel(ctx, channel) {
  await rememberBotUser(ctx);
  await supabaseTable("zyntra_user_channels?on_conflict=telegram_id,channel_id", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: [{ telegram_id: String(ctx.from.id), channel_id: channel.id, updated_at: new Date().toISOString() }]
  });
}

async function getAnnouncementRecipients(channelId = null) {
  const path = channelId == null
    ? "zyntra_bot_users?select=telegram_id"
    : `zyntra_user_channels?select=telegram_id&channel_id=eq.${encodeURIComponent(channelId)}`;
  const rows = await supabaseTable(path);
  return [...new Set((rows || []).map(x => String(x.telegram_id)).filter(Boolean))];
}

async function getAnnouncementStats(id) {
  const [reactionRows, commentRows] = await Promise.all([
    supabaseTable(`zyntra_announcement_reactions?select=reaction&announcement_id=eq.${id}`),
    supabaseTable(`zyntra_announcement_comments?select=id&announcement_id=eq.${id}`)
  ]);
  const counts = {};
  for (const row of reactionRows || []) counts[row.reaction] = (counts[row.reaction] || 0) + 1;
  return { counts, comments: (commentRows || []).length };
}

const DEFAULT_ANNOUNCEMENT_EMOJIS = ["👍", "❤️", "😂", "🔥"];

async function getAnnouncementEmojiSettings(channel = null) {
  const filter = channel
    ? `scope=eq.channel&channel_id=eq.${encodeURIComponent(channel.id)}`
    : "scope=eq.global&channel_id=is.null";
  const rows = await supabaseTable(`zyntra_announcement_emoji_settings?select=*&${filter}&limit=1`);
  return rows?.[0] || { scope: channel ? "channel" : "global", channel_id: channel?.id ?? null, reaction_emojis: DEFAULT_ANNOUNCEMENT_EMOJIS };
}

async function saveAnnouncementEmojiSettings(channel, emojis) {
  const scope = channel ? "channel" : "global";
  const channelId = channel?.id ?? null;
  const existing = await getAnnouncementEmojiSettings(channel);
  if (existing.id) {
    await supabaseTable(`zyntra_announcement_emoji_settings?id=eq.${existing.id}`, {
      method: "PATCH", body: { reaction_emojis: emojis, updated_at: new Date().toISOString() }
    });
  } else {
    await supabaseTable("zyntra_announcement_emoji_settings", {
      method: "POST", body: [{ scope, channel_id: channelId, reaction_emojis: emojis }]
    });
  }
  return emojis;
}

async function getAnnouncementAutoDeleteSettings(channel = null) {
  const filter = channel
    ? `scope=eq.channel&channel_id=eq.${encodeURIComponent(channel.id)}`
    : "scope=eq.global&channel_id=is.null";
  const rows = await supabaseTable(`zyntra_announcement_auto_delete_settings?select=*&${filter}&limit=1`);
  return rows?.[0] || { scope: channel ? "channel" : "global", channel_id: channel?.id ?? null, auto_delete_hours: 0 };
}

async function saveAnnouncementAutoDeleteSettings(channel, hours) {
  const scope = channel ? "channel" : "global";
  const channelId = channel?.id ?? null;
  const existing = await getAnnouncementAutoDeleteSettings(channel);
  const payload = { auto_delete_hours: hours, updated_at: new Date().toISOString() };
  if (existing.id) {
    await supabaseTable(`zyntra_announcement_auto_delete_settings?id=eq.${existing.id}`, { method: "PATCH", body: payload });
  } else {
    await supabaseTable("zyntra_announcement_auto_delete_settings", {
      method: "POST", body: [{ scope, channel_id: channelId, ...payload }]
    });
  }
  return hours;
}

async function getAnnouncement(id) {
  const rows = await supabaseTable(`zyntra_announcements?id=eq.${id}&select=*`);
  return rows?.[0] || null;
}

async function announcementMarkup(id) {
  const [stats, announcement] = await Promise.all([getAnnouncementStats(id), getAnnouncement(id)]);
  const emojis = Array.isArray(announcement?.reaction_emojis) && announcement.reaction_emojis.length
    ? announcement.reaction_emojis.slice(0, 8) : DEFAULT_ANNOUNCEMENT_EMOJIS;
  const buttons = emojis.map((emoji, index) => Markup.button.callback(`${emoji} ${stats.counts[emoji] || 0}`, `ann_react:${id}:e${index}`));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  rows.push([Markup.button.callback(`💬 Comments (${stats.comments})`, `ann_comments:${id}`)]);
  return Markup.inlineKeyboard(rows);
}

async function refreshAnnouncementMessages(id) {
  const markup = await announcementMarkup(id);
  const deliveries = await supabaseTable(`zyntra_announcement_deliveries?select=chat_id,message_id&announcement_id=eq.${id}`);
  for (const item of deliveries || []) {
    await bot.telegram.editMessageReplyMarkup(item.chat_id, Number(item.message_id), undefined, markup.reply_markup).catch(() => {});
  }
}

function escapeAnnouncementHtml(value) {
  return String(value ?? "").replace(/[&<>\"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '\"': "&quot;" }[ch]));
}

async function buildAnnouncementCommentsView(ctx, id) {
  const rows = await supabaseTable(`zyntra_announcements?id=eq.${id}&select=id,scope,channel_id,message_text,created_at`);
  const announcement = rows?.[0];
  if (!announcement) return null;
  if (announcement.scope === "channel") {
    const mapped = await supabaseTable(`zyntra_user_channels?select=telegram_id&telegram_id=eq.${ctx.from.id}&channel_id=eq.${announcement.channel_id}`);
    if (!mapped?.length) return { error: "Ye channel announcement aapke liye nahi hai." };
  } else {
    const known = await supabaseTable(`zyntra_bot_users?select=telegram_id&telegram_id=eq.${ctx.from.id}`);
    if (!known?.length) return { error: "Pehle bot start karein." };
  }

  const comments = await supabaseTable(`zyntra_announcement_comments?select=telegram_id,comment_text,created_at&announcement_id=eq.${id}&order=created_at.asc&limit=50`);
  const userIds = [...new Set((comments || []).map(c => String(c.telegram_id)))];
  const profiles = userIds.length
    ? await supabaseTable(`zyntra_bot_users?select=telegram_id,username,display_name&telegram_id=in.(${userIds.map(encodeURIComponent).join(",")})`)
    : [];
  const profileMap = new Map((profiles || []).map(u => [String(u.telegram_id), u]));
  const commentLines = (comments || []).map((c, i) => {
    const profile = profileMap.get(String(c.telegram_id));
    const name = profile?.display_name || (profile?.username ? `@${profile.username}` : `User ${String(c.telegram_id).slice(-4)}`);
    const date = c.created_at ? new Date(c.created_at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";
    return `<b>${i + 1}. ${escapeAnnouncementHtml(name)}</b>${date ? `  <i>${escapeAnnouncementHtml(date)}</i>` : ""}\n${escapeAnnouncementHtml(c.comment_text)}`;
  });
  const original = escapeAnnouncementHtml(announcement.message_text);
  const body = `💬 <b>Discussion</b>  ·  ${comments?.length || 0} comments\n\n` +
    `📣 <b>Original announcement</b>\n${original}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    (commentLines.length ? commentLines.join("\n\n") : `<i>Abhi koi comment nahi hai. Discussion shuru karein!</i>`);
  const markup = Markup.inlineKeyboard([
    [Markup.button.callback("✍️ Add comment", `ann_comment:${id}`)]
  ]);
  return { body, markup };
}

async function showAnnouncementComments(ctx, id) {
  const view = await buildAnnouncementCommentsView(ctx, id);
  if (!view) return ctx.reply("Ye announcement available nahi hai.");
  if (view.error) return ctx.reply(view.error);
  try {
    if (ctx.callbackQuery?.message) {
      return await ctx.editMessageText(view.body, { parse_mode: "HTML", ...view.markup });
    }
  } catch (e) {
    if (!String(e?.description || e?.message || "").includes("message is not modified")) {
      console.error("Announcement discussion render:", e);
    }
  }
  return ctx.reply(view.body, { parse_mode: "HTML", ...view.markup });
}

async function showChannelDashboard(ctx, channel, admin = false) {
  const ownerUser = isOwner(ctx);
  const adminUser = ownerUser || admin;

  sessions.set(String(ctx.from.id), {
    action: "active_channel",
    channel,
    admin: adminUser
  });
  await rememberUserChannel(ctx, channel).catch(e => console.error("Remember user/channel:", e));

  const statusLine = channel.is_active
    ? ""
    : `\n\n⏸️ Channel paused hai.\nReason: ${channel.pause_reason || "Owner ne temporarily pause kiya hai."}`;

  const firstName = contestHtml(ctx.from?.first_name || "Friend");
  return ctx.reply(
    `✨ <b>Welcome by Zyntra Bot</b> ✨\n\n` +
    `Hello <b>${firstName}</b>! Aapka All-in-One Dashboard ready hai:\n\n` +
    `🤖 <b>Zyntra AI</b> — Kisi bhi sawal ka smart jawab\n` +
    `🎬 <b>Video Downloader</b> — Direct video links\n` +
    `🛠️ <b>Tools</b> — QR, Password, Calculator, Fonts & more\n` +
    `🏆 <b>Contests & Live Bets</b> — Vote, Play & Win\n` +
    `💰 <b>Wallet</b> — Deposit, Withdraw & History${statusLine}`,
    { parse_mode: "HTML", ...channelUserDashboardKeyboard(adminUser, ownerUser) }
  );
}

async function loadOwnerChannels() {
  const data = await supabaseRpc("get_accessible_channels", {
    p_telegram_id: OWNER_ID
  });

  if (!data?.ok) throw new Error("CHANNEL_LIST_FAILED");

  return data.channels || [];
}

async function showMainMenu(ctx, forceChannelPick = false) {
  const uid = String(ctx.from.id);
  const current = sessions.get(uid);
  await rememberBotUser(ctx).catch(e => console.error("Remember bot user:", e));

  try {
    // Keep the last selected channel across /start, /menu and bot restarts.
    // Only the explicit Switch Channel button opens the picker again.
    if (!forceChannelPick) {
      let channels = isOwner(ctx) ? await loadOwnerChannels() : await getActiveChannels();
      let selected = current?.action === "active_channel" && current.channel
        ? channels.find(c => String(c.id) === String(current.channel.id))
        : null;

      if (!selected) {
        const remembered = await supabaseTable(
          `zyntra_user_channels?select=channel_id&telegram_id=eq.${encodeURIComponent(uid)}&order=updated_at.desc&limit=1`
        ).catch(() => []);
        const lastId = remembered?.[0]?.channel_id;
        if (lastId != null) selected = channels.find(c => String(c.id) === String(lastId)) || null;
      }

      if (selected) {
        let admin = isOwner(ctx);
        if (!admin) {
          const adminChannels = await getAdminChannels(ctx.from.id);
          admin = Array.isArray(adminChannels) && adminChannels.length > 0;
          if (!admin) {
            const member = await bot.telegram.getChatMember(selected.channel_id, ctx.from.id).catch(() => null);
            const joined = member && (["creator", "administrator", "member"].includes(member.status) || (member.status === "restricted" && member.is_member));
            if (!joined) selected = null;
          }
        }
        if (selected) return showChannelDashboard(ctx, selected, admin);
      }
    }

    sessions.delete(uid);

    if (isOwner(ctx)) {
      const channels = await loadOwnerChannels();
      if (!channels.length) {
        return ctx.reply(`👑 ${BOT_NAME}\n\nAbhi koi channel nahi hai. Owner Panel se channel add karein.`, ownerKeyboard());
      }
      setSession(ctx, { action: "owner_channel_pick", channels });
      return ctx.reply(
        `👑 ${BOT_NAME}\n\nPehle channel select karein jiska dashboard kholna hai:`,
        Markup.inlineKeyboard(channels.map(c => [Markup.button.callback(`📢 ${c.channel_name}${c.is_active ? "" : " ⏸️ Paused"}`, `select_owner_channel:${c.id}`)]))
      );
    }

    const allChannels = await getActiveChannels();
    const joined = await getJoinedChannels(ctx, allChannels);
    return showUserChannelPicker(ctx, allChannels, joined);
  } catch (e) {
    console.error("User start:", e);
    return ctx.reply("App channels load nahi ho paaye. Thodi der baad /start karein.");
  }
}

function normalizeChannelInput(value) {
  const input = String(value || "").trim();

  if (/^https?:\/\/(www\.)?t\.me\//i.test(input)) {
    try {
      const slug = new URL(input).pathname.split("/").filter(Boolean)[0];

      if (!slug || slug.startsWith("+") || slug === "c") return null;

      return "@" + slug.replace(/^@/, "");
    } catch {
      return null;
    }
  }

  if (input.startsWith("@")) return input;
  if (/^-100\d+$/.test(input) || /^\d+$/.test(input)) return input;

  return null;
}

async function processAddChannel(ctx, value) {
  const channelInput = normalizeChannelInput(value);

  if (!channelInput) {
    return ctx.reply("❌ @username ya valid Telegram Channel ID bhejein.");
  }

  await ctx.reply("🔍 Channel verify ho raha hai...");

  try {
    const chat = await bot.telegram.getChat(channelInput);

    if (chat.type !== "channel") {
      return ctx.reply("❌ Ye Telegram channel nahi hai.");
    }

    const member = await bot.telegram.getChatMember(chat.id, botInfo.id);

    if (!["administrator", "creator"].includes(member.status)) {
      return ctx.reply(
        `❌ Bot ko channel Admin banayein: @${BOT_USERNAME}`
      );
    }

    const result = await supabaseRpc("add_bot_channel", {
      p_owner_telegram_id: OWNER_ID,
      p_channel_id: String(chat.id),
      p_channel_name: chat.title || "Unnamed Channel",
      p_channel_username: chat.username ? "@" + chat.username : null,
      p_channel_link: chat.username
        ? `https://t.me/${chat.username}`
        : chat.invite_link || null
    });

    if (!result?.ok) {
      return ctx.reply(
        result?.message || "❌ Channel add nahi ho saka.",
        ownerKeyboard()
      );
    }

    await supabaseRpc("set_channel_bot_admin_status", {
      p_owner_telegram_id: OWNER_ID,
      p_channel_id: result.channel_db_id,
      p_is_admin: true
    });

    sessions.delete(String(ctx.from.id));

    return ctx.reply(
      `✅ CHANNEL ADDED\n\n📢 ${chat.title}\n🆔 ${chat.id}\n🤖 Bot Admin: Yes`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error("Add channel:", e);
    return ctx.reply(
      "❌ Channel verify/add nahi ho saka. Bot permissions aur database check karein."
    );
  }
}

async function showManageChannels(ctx) {
  try {
    const channels = await loadOwnerChannels();

    if (!channels.length) {
      return ctx.reply("📢 Abhi koi channel add nahi hai.", ownerKeyboard());
    }

    const msg = channels.map((c, i) =>
      `${i + 1}. ${c.channel_name}\n🆔 ${c.channel_id}\n👤 ${c.channel_username || "Private"}\n🤖 Bot Admin: ${c.bot_is_admin ? "Yes" : "No"}\n📌 Status: ${c.is_active ? "Active" : "Paused"}` +
      `${c.pause_reason ? `\n📝 Reason: ${c.pause_reason}` : ""}` +
      `${c.channel_link ? `\n🔗 ${c.channel_link}` : ""}`
    ).join("\n\n");

    return ctx.reply(
      `📢 MANAGE CHANNELS\nTotal: ${channels.length}\n\n${msg}`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);
    return ctx.reply("❌ Channels load nahi ho sake.", ownerKeyboard());
  }
}

async function chooseChannel(ctx, action, prompt) {
  const channels = await loadOwnerChannels();

  if (!channels.length) {
    return ctx.reply("📢 Pehle Add Channel se channel add karein.", ownerKeyboard());
  }

  setSession(ctx, { action, channels });

  return ctx.reply(
    `${prompt}\n\n${channels.map((c, i) => `${i + 1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`).join("\n")}\n\nChannel ka number bhejein. Cancel: /cancel`
  );
}

async function showChannelAdmins(ctx, channel) {
  try {
    const result = await supabaseRpc(
      "get_channel_admins_and_scanners",
      {
        p_channel_id: channel.id,
        p_admin_telegram_id: String(ctx.from.id)
      }
    );

    if (!result?.ok) {
      return ctx.reply(
        result?.message || result?.error || "❌ Admin list load nahi hui.",
        ownerKeyboard()
      );
    }

    const admins = (result.admins || []).filter(
      a => String(a.telegram_id) !== OWNER_ID
    );

    const enriched = await Promise.all(
      admins.map(async a => {
        try {
          const chat = await bot.telegram.getChat(a.telegram_id);

          return {
            ...a,
            display_name:
              [chat.first_name, chat.last_name].filter(Boolean).join(" ") ||
              (chat.username ? `@${chat.username}` : "Telegram User")
          };

        } catch {
          return { ...a, display_name: "Name unavailable" };
        }
      })
    );

    const rows = enriched.map(a => [
      Markup.button.callback(
        `➖ Remove ${a.display_name === "Name unavailable" ? a.telegram_id : a.display_name}`,
        `remove_channel_admin:${channel.id}:${a.telegram_id}`
      )
    ]);

    rows.push([
      Markup.button.callback(
        "➕ Add Admin",
        `add_channel_admin:${channel.id}`
      )
    ]);

    const list = enriched.length
      ? enriched.map((a, i) =>
          `${i + 1}. ${a.display_name}\n   Telegram ID: ${a.telegram_id}\n   Assigned: ${a.created_at ? new Date(a.created_at).toLocaleString("en-IN") : "Unknown"}`
        ).join("\n\n")
      : "Abhi Owner ke alawa koi admin assigned nahi hai.";

    return ctx.reply(
      `🛡️ CHANNEL ADMINS\n\nChannel: ${channel.channel_name}\nTotal Admins (Owner excluded): ${admins.length}\n\n${list}\n\nKisi admin ko remove karne ke liye uske button par click karein.`,
      Markup.inlineKeyboard(rows)
    );

  } catch (e) {
    console.error("Channel admin list:", e);
    return ctx.reply(
      "❌ Admin list load nahi hui. RPC aur access check karein.",
      ownerKeyboard()
    );
  }
}

async function chooseChannelForRemoval(ctx) {
  const channels = await loadOwnerChannels();

  if (!channels.length) {
    return ctx.reply("📢 Koi channel available nahi hai.", ownerKeyboard());
  }

  return ctx.reply(
    "⚠️ CHANNEL PERMANENT REMOVAL\n\nChannel select karein. Is action se channel aur usse linked database records delete honge. Ye undo nahi ho sakta.",
    Markup.inlineKeyboard(
      channels.map(c => [
        Markup.button.callback(`🗑️ ${c.channel_name}`, `remove_channel:${c.id}`)
      ])
    )
  );
}

async function processChannelChoice(ctx, session, text) {
  const index = Number(text) - 1;

  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= session.channels.length
  ) {
    return ctx.reply("❌ List se valid channel number bhejein.");
  }

  const channel = session.channels[index];

  if (
    ["admin_channel", "scanner_channel", "announcement_channel"].includes(session.action)
  ) {
    setSession(ctx, {
      action: session.action.replace("_channel", "_target"),
      channel
    });

    const next =
      session.action === "admin_channel"
        ? "Channel Admin ka Telegram numeric ID aur action bhejein.\nFormat: 123456789 add\nYa: 123456789 remove"
        : session.action === "scanner_channel"
          ? "Scanner ka Telegram numeric ID aur action bhejein.\nFormat: 123456789 add\nYa: 123456789 remove"
          : "Announcement ka message bhejein. Ye selected channel par publish hoga.";

    return ctx.reply(next + "\nCancel: /cancel");
  }
}

function announcementScopeFor(ctx, channel) { return channel ? { scope: "channel", channel_id: channel.id } : { scope: "global", channel_id: null }; }

function announcementManagerKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("➕ 1. Create Post In Bot", "ann_manage:create")],
    [Markup.button.callback("😀 2. Edit Emoji", "ann_manage:emoji")],
    [Markup.button.callback("✏️ 3. Edit Post", "ann_manage:edit")],
    [Markup.button.callback("🗑️ 4. Delete Post", "ann_manage:delete")],
    [Markup.button.callback("⏱️ 5. Auto Delete Timer (Future Posts)", "ann_manage:auto")]
  ]);
}

async function startAnnouncement(ctx, channel = null) {
  setSession(ctx, { action: "announcement_manager", channel: channel || null, admin: Boolean(channel) });
  return ctx.reply(`📣 ANNOUNCEMENT MANAGER\n\nAudience: ${channel ? channel.channel_name + " ke users" : "Sabhi registered bot users"}\n\nAction select karein:`, announcementManagerKeyboard());
}

async function showAnnouncementAutoDeleteSettings(ctx, channel = null) {
  const settings = await getAnnouncementAutoDeleteSettings(channel);
  const hours = Number(settings.auto_delete_hours || 0);
  setSession(ctx, { action: "announcement_manager", channel: channel || null, admin: Boolean(channel) });
  return ctx.reply(
    `⏱️ FUTURE POST AUTO DELETE\n\nCurrent setting: ${hours > 0 ? `${hours} hour(s)` : "OFF"}\n\nYe setting sirf aane wale ${channel ? "is channel ke" : "global"} announcements par apply hogi. Existing posts change nahi honge.\n\n1 se 47 hours set karein, ya 0 bhejkar OFF karein. Cancel: /cancel`,
    announcementManagerKeyboard()
  );
}

async function listManagedAnnouncements(ctx, mode, channel = null) {
  const filter = channel ? `scope=eq.channel&channel_id=eq.${channel.id}` : "scope=eq.global";
  const rows = await supabaseTable(`zyntra_announcements?select=id,message_text,created_at,reaction_emojis&${filter}&order=created_at.desc&limit=30`);
  if (!rows?.length) return ctx.reply("Abhi koi announcement post nahi hai.", announcementManagerKeyboard());
  const buttons = rows.map(a => {
    const preview = safeSlice(String(a.message_text || "").replace(/\s+/g, " "), 38);
    return [Markup.button.callback(`#${a.id} · ${preview || "Post"}`, `ann_pick:${mode}:${a.id}`)];
  });
  buttons.push([Markup.button.callback("⬅️ Back", "ann_manage:back")]);
  return ctx.reply(`📋 ${mode === "edit" ? "Edit" : mode === "emoji" ? "Edit Emoji" : "Delete"} ke liye post select karein:`, Markup.inlineKeyboard(buttons));
}

async function ensureAnnouncementManager(ctx, announcement) {
  if (!announcement) return false;
  if (isOwner(ctx)) return true;
  return isChannelPaymentAdmin(ctx.from.id).catch(() => false);
}

async function showEmojiEditor(ctx, channel = null) {
  const settings = await getAnnouncementEmojiSettings(channel);
  const emojis = Array.isArray(settings.reaction_emojis) && settings.reaction_emojis.length
    ? settings.reaction_emojis : DEFAULT_ANNOUNCEMENT_EMOJIS;
  const rows = [
    [Markup.button.callback("➕ Add Emoji", "ann_emoji_add")],
    [Markup.button.callback("➖ Remove Emoji", "ann_emoji_remove")],
    [Markup.button.callback("⬅️ Back", "ann_manage:back")]
  ];
  return ctx.reply(
    `😀 FUTURE POST REACTION EMOJIS\n\nCurrent: ${emojis.join("  ")}\n\nYe settings aage ke sabhi ${channel ? "is channel ke" : "global"} announcements par apply hongi. Add ya Remove dabakar apna emoji khud bhejein.`,
    Markup.inlineKeyboard(rows)
  );
}

async function updateAnnouncementText(id, text) {
  await supabaseTable(`zyntra_announcements?id=eq.${id}`, { method: "PATCH", body: { message_text: text } });
  const deliveries = await supabaseTable(`zyntra_announcement_deliveries?select=chat_id,message_id&announcement_id=eq.${id}`);
  let updated = 0, failed = 0;
  for (const item of deliveries || []) {
    try { await bot.telegram.editMessageText(item.chat_id, Number(item.message_id), undefined, text, { ...(await announcementMarkup(id)) }); updated++; }
    catch (e) { failed++; }
  }
  return { updated, failed };
}

async function deleteAnnouncementEverywhere(id) {
  const deliveries = await supabaseTable(`zyntra_announcement_deliveries?select=chat_id,message_id&announcement_id=eq.${id}`);
  let deleted = 0, failed = 0;
  for (const item of deliveries || []) {
    try { await bot.telegram.deleteMessage(item.chat_id, Number(item.message_id)); deleted++; }
    catch (e) { failed++; }
  }
  // Explicitly remove every related record before deleting the announcement row.
  await supabaseTable(`zyntra_announcement_comments?announcement_id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });
  await supabaseTable(`zyntra_announcement_reactions?announcement_id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });
  await supabaseTable(`zyntra_announcement_deliveries?announcement_id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });
  await supabaseTable(`zyntra_announcements?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });
  return { deleted, failed };
}

let announcementDeleteSweepRunning = false;
async function processDueAnnouncementDeletions() {
  if (announcementDeleteSweepRunning) return;
  announcementDeleteSweepRunning = true;
  try {
    const now = encodeURIComponent(new Date().toISOString());
    const due = await supabaseTable(`zyntra_announcements?select=id&and=(auto_delete_at.not.is.null,auto_delete_at.lte.${now})&order=auto_delete_at.asc&limit=20`);
    for (const row of due || []) {
      try {
        const result = await deleteAnnouncementEverywhere(row.id);
        console.log(`Auto-deleted announcement #${row.id}: Telegram deleted=${result.deleted}, failed=${result.failed}`);
      } catch (error) {
        console.error(`Auto-delete failed for announcement #${row.id}:`, error?.message || error);
      }
    }
  } catch (error) {
    console.error("Announcement auto-delete sweep:", error?.message || error);
  } finally {
    announcementDeleteSweepRunning = false;
  }
}

async function publishAnnouncement(ctx, text, channel = null) {
  const ownerGlobal = !channel;
  const recipients = await getAnnouncementRecipients(channel?.id ?? null);
  if (!recipients.length) return ctx.reply("⚠️ Is audience mein abhi koi registered bot user nahi mila.");

  const [emojiSettings, autoDeleteSettings] = await Promise.all([
    getAnnouncementEmojiSettings(channel),
    getAnnouncementAutoDeleteSettings(channel)
  ]);
  const autoDeleteHours = Number(autoDeleteSettings?.auto_delete_hours || 0);
  const autoDeleteAt = autoDeleteHours > 0
    ? new Date(Date.now() + autoDeleteHours * 60 * 60 * 1000).toISOString()
    : null;
  const rows = await supabaseTable("zyntra_announcements", {
    method: "POST",
    body: [{
      created_by: String(ctx.from.id),
      scope: ownerGlobal ? "global" : "channel",
      channel_id: channel?.id ?? null,
      channel_name: channel?.channel_name ?? null,
      message_text: text,
      reaction_emojis: emojiSettings?.reaction_emojis || DEFAULT_ANNOUNCEMENT_EMOJIS,
      auto_delete_at: autoDeleteAt
    }]
  });
  const announcement = rows?.[0];
  if (!announcement?.id) throw new Error("ANNOUNCEMENT_SAVE_FAILED");

  let sent = 0, failed = 0;
  for (const telegramId of recipients) {
    try {
      const sentMessage = await bot.telegram.sendMessage(telegramId, text, { ...(await announcementMarkup(announcement.id)) });
      await supabaseTable("zyntra_announcement_deliveries?on_conflict=announcement_id,telegram_id", {
        method: "POST", prefer: "resolution=merge-duplicates,return=minimal",
        body: [{ announcement_id: announcement.id, telegram_id: String(telegramId), chat_id: String(telegramId), message_id: sentMessage.message_id }]
      });
      sent++;
    } catch (e) { failed++; }
  }
  console.log(`Announcement #${announcement.id} published. Audience=${ownerGlobal ? "global" : channel.channel_name}, sent=${sent}, failed=${failed}, autoDeleteHours=${autoDeleteHours}`);
  // The delivered post itself is the confirmation; do not send an extra summary message.
  return null;
}

async function processAnnouncement(ctx, session, text) {
  try {
    if (session.admin && session.channel) setSession(ctx, { action: "active_channel", channel: session.channel, admin: true });
    else sessions.delete(String(ctx.from.id));
    return await publishAnnouncement(ctx, text, session.channel || null);
  } catch (e) {
    console.error("Announcement publish:", e);
    return ctx.reply("❌ Announcement publish nahi ho saka. Database aur bot access check karein.");
  }
}

async function processAnnouncementComment(ctx, session, text) {
  const id = Number(session.announcementId);
  const rows = await supabaseTable(`zyntra_announcements?id=eq.${id}&select=id,scope,channel_id,reaction_emojis`);
  const announcement = rows?.[0];
  if (!announcement) { sessions.delete(String(ctx.from.id)); return ctx.reply("Ye announcement available nahi hai."); }
  if (announcement.scope === "channel") {
    const membership = await supabaseTable(`zyntra_user_channels?select=telegram_id&telegram_id=eq.${ctx.from.id}&channel_id=eq.${announcement.channel_id}`);
    if (!membership?.length) { sessions.delete(String(ctx.from.id)); return ctx.reply("Ye channel announcement aapke liye nahi hai."); }
  } else {
    const known = await supabaseTable(`zyntra_bot_users?select=telegram_id&telegram_id=eq.${ctx.from.id}`);
    if (!known?.length) { sessions.delete(String(ctx.from.id)); return ctx.reply("Pehle bot start karein."); }
  }
  await supabaseTable("zyntra_announcement_comments", {
    method: "POST",
    body: [{ announcement_id: id, telegram_id: String(ctx.from.id), comment_text: text }]
  });
  sessions.delete(String(ctx.from.id));
  // Keep the private chat tidy: remove the user's temporary comment text and the bot prompt.
  await ctx.deleteMessage().catch(() => {});
  if (session.promptMessageId) {
    await bot.telegram.deleteMessage(ctx.chat.id, Number(session.promptMessageId)).catch(() => {});
  }
  await refreshAnnouncementMessages(id);

  const view = await buildAnnouncementCommentsView(ctx, id);
  if (view && !view.error && session.threadChatId && session.threadMessageId) {
    await bot.telegram.editMessageText(
      session.threadChatId,
      Number(session.threadMessageId),
      undefined,
      view.body,
      { parse_mode: "HTML", ...view.markup }
    ).catch(e => console.error("Discussion thread update:", e?.description || e?.message || e));
    return;
  }
  return showAnnouncementComments(ctx, id);
}

async function processAssignment(ctx, session, text) {
  const parts = text.trim().split(/\s+/);
  const targetId = parts[0];
  const action = (parts[1] || "add").toLowerCase();

  if (!/^\d{5,20}$/.test(targetId) || !["add", "remove"].includes(action)) {
    return ctx.reply("Format: TelegramID add\nYa: TelegramID remove");
  }

  if (
    session.action === "admin_target" &&
    targetId === OWNER_ID &&
    action === "remove"
  ) {
    return ctx.reply("❌ Owner ko admin list se remove nahi kiya ja sakta.");
  }

  try {
    if (session.action === "admin_target") {
      const result = await supabaseRpc("set_channel_admin", {
        p_owner_telegram_id: OWNER_ID,
        p_channel_id: session.channel.id,
        p_admin_telegram_id: targetId,
        p_action: action
      });

      if (!result?.ok) {
        return ctx.reply(result?.message || "❌ Admin update nahi hua.");
      }

      if (action === "add") {
        const access = await supabaseRpc(
          "get_accessible_channels",
          { p_telegram_id: targetId }
        );

        if (!(access?.channels || []).some(
          c => String(c.id) === String(session.channel.id)
        )) {
          return ctx.reply(
            "⚠️ Admin save hua, lekin access list mein verify nahi hua. RPC/table check karein."
          );
        }
      }

    } else {
      const result = await supabaseRpc("set_channel_scanner", {
        p_channel_id: session.channel.id,
        p_admin_telegram_id: String(ctx.from.id),
        p_scanner_telegram_id: targetId,
        p_scanner_name: null,
        p_action: action
      });

      if (!result?.ok) {
        return ctx.reply(result?.message || "❌ Scanner update nahi hua.");
      }
    }

    sessions.delete(String(ctx.from.id));

    return ctx.reply(
      `✅ ${session.action === "admin_target" ? "Channel Admin" : "Scanner"} ${action === "add" ? "assign" : "remove"} ho gaya.`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);
    return ctx.reply("❌ Update fail hua. Database aur permissions check karein.");
  }
}

/* Pause button configuration */
const PAUSABLE_BUTTONS = [
  "Register Now",
  "Add Votes",
  "Join Live Bet",
  "Place Bet",
  "Check Balance",
  "My Profile",
  "Add Deposit",
  "Withdraw",
  "Wallet History",
  "Channel Dashboard",
  "User Management",
  "Channel Reports",
  "Announcement",
  "Manage Scanners"
];

function parsePauseButtons(value) {
  if (Array.isArray(value)) return value;

  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return [];
}

function pauseMessageFor(active, key) {
  const channel = active?.channel;

  if (!channel || channel.is_active !== false) return null;

  const mode = String(channel.pause_mode || "all").toLowerCase();
  const selected = parsePauseButtons(channel.pause_buttons);

  if (mode === "specific" && !selected.includes(key)) return null;
  if (!PAUSABLE_BUTTONS.includes(key)) return null;

  return `⏸️ ${channel.channel_name} filhaal paused hai.\n\n📝 Reason: ${channel.pause_reason || "Owner ne temporarily pause kiya hai."}`;
}

async function refreshChannel(channelId) {
  const rows = await supabaseTable(
    `bot_channels?select=id,channel_id,channel_name,channel_username,channel_link,is_active,pause_reason,pause_mode,pause_buttons&id=eq.${channelId}`
  );

  return rows?.[0] || null;
}


// ---------------- ZYNTRA DEPOSIT + SCANNER CONFIG ----------------
async function getScannerConfig(_channelId = null) {
  const rows = await supabaseTable(`zyntra_scanner_configs?select=*&order=updated_at.desc&limit=1`);
  return rows?.[0] || null;
}
async function saveScannerConfig(channel, data) {
  const old = await getScannerConfig(channel.id);
  const payload = { channel_id: channel.id, telegram_channel_id: String(channel.channel_id), channel_name: channel.channel_name, account_name: data.account_name, upi_id: data.upi_id, qr_file_id: data.qr_file_id, updated_at: new Date().toISOString() };
  if (old) return supabaseTable(`zyntra_scanner_configs?id=eq.${old.id}`, {method:"PATCH", body:payload});
  return supabaseTable('zyntra_scanner_configs', {method:'POST', body:payload});
}
async function startScannerConfig(ctx) {
  const channels = await loadOwnerChannels().catch(() => []);
  const targetChannel = channels[0] || { id: 0, channel_id: "0", channel_name: "Bot" };
  const cfg = await getScannerConfig().catch(() => null);
  setSession(ctx, { action: 'scanner_upload_qr', channel: targetChannel });
  const status = cfg ? `✅ Current UPI: ${cfg.upi_id} (${cfg.account_name})` : '⚪ Abhi koi scanner set nahi hai.';
  return ctx.reply(`🔍 SCANNER CONFIGURATION\n${status}\n\nNaya UPI scanner QR image upload karein (ye poore bot ke liye ek hi hoga). Cancel: /cancel`);
}
async function isChannelPaymentAdmin(telegramId, _channelId = null) {
  if (String(telegramId) === OWNER_ID) return true;
  const access = await getAdminChannels(String(telegramId)).catch(()=>[]);
  return Array.isArray(access) && access.length > 0;
}
async function sendDepositInstructions(ctx, channel, amount) {
  // Accept screenshot uploads while payment instructions and QR are visible.
  setSession(ctx, { action: "deposit_screenshot", channel, amount, expectedAccountName: null });

  let cfg;
  try {
    cfg = await getScannerConfig(channel.id);
  } catch (error) {
    console.error("DEPOSIT scanner config lookup failed:", error);
    return ctx.reply("❌ Payment details load nahi ho paaye. Thodi der baad dobara try karein.");
  }

  if (!cfg || !cfg.upi_id || !cfg.account_name) {
    sessions.delete(String(ctx.from.id));
    return ctx.reply("❌ Is channel ka payment scanner configure nahi hai. Admin se contact karein.");
  }

  setSession(ctx, { action: "deposit_screenshot", channel, amount, expectedAccountName: cfg.account_name, expectedUpiId: cfg.upi_id });
  const upiUri = `upi://pay?pa=${encodeURIComponent(cfg.upi_id)}&pn=${encodeURIComponent(cfg.account_name)}&am=${encodeURIComponent(Number(amount).toFixed(2))}&cu=INR&tn=${encodeURIComponent("ZYNTRA payment")}`;
  const key = crypto.randomBytes(18).toString("hex");
  const expiresAt = Date.now() + 30 * 60 * 1000;
  let qrBuffer;

  try {
    qrBuffer = await QRCode.toBuffer(upiUri, {
      type: "png", width: 720, margin: 2, errorCorrectionLevel: "H"
    });
    depositQrImages.set(key, { buffer: qrBuffer, expiresAt });

    // Remove the cached QR automatically after 30 minutes.
    setTimeout(() => depositQrImages.delete(key), 30 * 60 * 1000).unref?.();

    const paymentText = [
      "💳 PAYMENT DETAILS",
      "",
      `Amount: ₹${Number(amount).toFixed(2)}`,
      `Name: ${cfg.account_name}`,
      `UPI ID: ${cfg.upi_id}`,
      "",
      "Upar diya QR isi amount ke liye hai. Payment karne ke baad screenshot bhejein.",
      "",
      "⚠️ Screenshot clear hona chahiye. Amount, Transaction ID aur Date/Time match na hone par request reject ho sakti hai.",
      "",
      "Admin bank/UPI record verify karke 24 ghante ke andar update karega.",
      "",
      "📩 Please send screenshot of payment."
    ].join("\n");

    // Keep the original URL-served QR photo, but show it before payment details.
    const qrUrl = `${APP_URL}/deposit-qr/${key}.png`;
    const photoMessage = await ctx.replyWithPhoto(qrUrl);
    const textMessage = await ctx.reply(paymentText);

    // Delete both payment instructions and QR from the chat after 30 minutes.
    const chatId = ctx.chat.id;
    const messageIds = [photoMessage.message_id, textMessage.message_id];
    setTimeout(async () => {
      for (const messageId of messageIds) {
        try {
          await ctx.telegram.deleteMessage(chatId, messageId);
        } catch (error) {
          // Message may already be deleted or no longer accessible.
          console.warn("DEPOSIT auto-delete skipped:", messageId, error?.message || error);
        }
      }
    }, 30 * 60 * 1000).unref?.();

    return photoMessage;
  } catch (error) {
    depositQrImages.delete(key);
    console.error("DEPOSIT QR generation/send failed:", error);
    return ctx.reply("❌ Payment QR abhi generate/send nahi ho paaya. Thodi der baad dobara try karein.");
  }
}

async function createDepositRequest(ctx, session, photo) {
  const askAgain = reason => ctx.reply(`${reason}\n\n📸 Sirf original, poora aur clear payment screenshot bhejein.`);
  const fileLink = await ctx.telegram.getFileLink(photo.file_id);
  const resp = await fetch(fileLink.href);
  if (!resp.ok) throw new Error("PHOTO_DOWNLOAD_FAILED");
  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.length > 8 * 1024 * 1024) return askAgain("❌ Image bahut badi hai. Normal/compressed clear screenshot bhejein.");
  if (buffer.length < 12 * 1024) return askAgain("❌ Image incomplete ya low quality lag rahi hai. Original full screenshot bhejein.");

  let ocr;
  let ocrText = "";
  let imageMeta;
  try {
    imageMeta = await sharp(buffer).rotate().metadata();
    const full = await Tesseract.recognize(buffer, "eng", { tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
    ocr = full;
    ocrText = String(full.data.text || "").replace(/\r/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{2,}/g, "\n").trim().slice(0, 18000);
    // If first pass is weak, try one cleaned/enlarged pass for readability.
    if (Number(ocr?.data?.confidence || 0) < 35 && imageMeta.width && imageMeta.height) {
      const enhanced = await sharp(buffer).rotate().flatten({ background: "#fff" }).grayscale().normalize().sharpen()
        .resize({ width: Math.min(2400, Math.max(1600, imageMeta.width)), withoutEnlargement: false }).png().toBuffer();
      const second = await Tesseract.recognize(enhanced, "eng", { tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
      if (Number(second.data.confidence || 0) > Number(ocr?.data?.confidence || 0)) {
        ocr = second;
        ocrText = String(second.data.text || "").replace(/\r/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{2,}/g, "\n").trim().slice(0, 18000);
      }
    }
  } catch (e) {
    console.error("Deposit OCR failed:", e.message);
    return askAgain("❌ Image read nahi ho paayi. Clear, full payment screenshot bhejein.");
  }

  const confidence = Number(ocr?.data?.confidence ?? 0);
  const minDimension = Math.min(Number(imageMeta?.width || 0), Number(imageMeta?.height || 0));
  if (minDimension < 350 || confidence < 30 || ocrText.length < 12) {
    return askAgain(`❌ Photo clear/readable nahi hai (OCR clarity ${Math.round(confidence)}%). Original full screenshot bhejein.`);
  }

  // Check 1: the image must look like a payment/UPI/bank transaction screen.
  const paymentLike = /\b(upi|gpay|google\s*pay|phonepe|paytm|bhim|bank|payment|paid|transaction|txn|utr|rrn|reference|ref\s*no|debit|credited|transfer|sent)\b|₹|\binr\b|\brs\.?\s*\d/i.test(ocrText);
  if (!paymentLike) return askAgain("❌ Ye payment screenshot nahi lag raha. Sirf UPI app ya bank payment/transaction screenshot bhejein; gallery/chat ya kisi aur cheez ki photo nahi.");

  // Check 2: extract a transaction reference/UTR.
  const compactText = ocrText.replace(/[|]/g, "I");
  const txnPatterns = [
    /(?:upi\s*)?(?:ref(?:erence)?\s*(?:id|no\.?|number)|transaction\s*(?:id|no\.?|number)|txn\s*(?:id|no\.?|number)|utr|rrn|bank\s*ref(?:erence)?|payment\s*ref(?:erence)?)\s*[:#\-]?\s*([A-Z0-9][A-Z0-9\-]{7,34})/i,
    /(?:upi\s*reference\s*id)[^A-Z0-9]{0,12}([0-9]{8,24})/i
  ];
  let txnMatch = null;
  for (const pattern of txnPatterns) { txnMatch = compactText.match(pattern); if (txnMatch) break; }
  const txnId = txnMatch ? txnMatch[1].replace(/[^A-Z0-9]/gi, "").toUpperCase() : null;
  if (!txnId) return askAgain("❌ Screenshot mein Transaction ID / UTR / Reference ID clearly nahi mila. Full payment receipt bhejein.");

  // Check 3: reject any transaction ID already submitted before, across channels/users.
  const dup = await supabaseTable(`zyntra_deposit_requests?select=id,status,channel_name,created_at&transaction_id=eq.${encodeURIComponent(txnId)}&limit=1`);
  if (dup.length) {
    const previous = dup[0];
    return askAgain(`❌ Duplicate transaction: ye Transaction ID / UTR pehle hi submit ho chuki hai (Request #${previous.id}, status: ${previous.status}). Is transaction ko dobara submit nahi kiya ja sakta.`);
  }

  let rows;
  try {
    rows = await supabaseTable("zyntra_deposit_requests", {
      method: "POST",
      body: {
        telegram_id: String(ctx.from.id),
        username: ctx.from.username || null,
        display_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" "),
        channel_id: session.channel.id,
        channel_name: session.channel.channel_name,
        amount: session.amount,
        transaction_id: txnId,
        ocr_text: `${ocrText.slice(0, 3500)}\nOCR confidence: ${Math.round(confidence)}`,
        screenshot_file_id: photo.file_id,
        status: "pending"
      }
    });
  } catch (e) {
    if (String(e.message).includes("409") || String(e.message).includes("23505")) {
      return askAgain("❌ Duplicate transaction: ye UPI reference ID pehle submit ho chuki hai.");
    }
    throw e;
  }

  const req = rows[0];
  if (session.channel) setSession(ctx, { action: "active_channel", channel: session.channel, admin: isOwner(ctx) });
  else sessions.delete(String(ctx.from.id));
  const admins = await supabaseRpc("get_channel_admins_and_scanners", {
    p_channel_id: session.channel.id,
    p_admin_telegram_id: OWNER_ID
  }).catch(() => null);
  const ids = new Set([OWNER_ID, ...((admins?.admins || []).map(a => String(a.telegram_id)))]);
  const caption = `💳 NEW DEPOSIT REQUEST #${req.id}\nChannel: ${session.channel.channel_name}\nUser: ${ctx.from.first_name || ""} ${ctx.from.last_name || ""}\nTelegram ID: ${ctx.from.id}\nRequested amount: ₹${Number(session.amount).toFixed(2)}\nTransaction ID / UTR: ${txnId}\nImage OCR clarity: ${Math.round(confidence)}%\n\n⚠️ OCR sirf screenshot clarity, payment-screen type aur duplicate UTR check karta hai. Ye bank payment confirmation nahi hai. Bank/UPI record verify karke hi approve karein.`;
  for (const id of ids) {
    if (id !== OWNER_ID && !(await isChannelPaymentAdmin(id, session.channel.id))) continue;
    try {
      await bot.telegram.sendPhoto(id, photo.file_id, {
        caption,
        reply_markup: { inline_keyboard: [[
          { text: "✅ Approve", callback_data: `dep_approve:${req.id}` },
          { text: "❌ Reject", callback_data: `dep_reject:${req.id}` }
        ]] }
      });
    } catch (e) { console.error("Notify admin failed", id, e.message); }
  }
  return ctx.reply("✅ Screenshot ke 3 checks pass hue: clear image, payment screenshot, aur unique Transaction ID/UTR. Request admin ko bhej di gayi hai. Bank/UPI record verify karke admin approve/reject karega; approval ke baad hi amount credit hoga.");
}


async function getUserDualBalances(telegramId, _channelId = null) {
  // Global wallet across all channels (no channel filter)
  const rows = await supabaseTable(
    `zyntra_wallet_ledger?select=amount,wallet_type&telegram_id=eq.${encodeURIComponent(telegramId)}`
  );
  let deposit = 0;
  let winning = 0;
  for (const r of rows || []) {
    const amt = Number(r.amount || 0);
    if (String(r.wallet_type || 'deposit').toLowerCase() === 'winning') {
      winning += amt;
    } else {
      deposit += amt;
    }
  }
  return {
    deposit: Math.round(deposit * 100) / 100,
    winning: Math.round(winning * 100) / 100,
    total: Math.round((deposit + winning) * 100) / 100,
    count: (rows || []).length
  };
}

async function deductDualWalletForEntry(telegramId, channelId, amount, entryType, note) {
  const bal = await getUserDualBalances(telegramId, channelId);
  if (bal.total < amount) {
    return { ok: false, balance: bal };
  }
  let useDep = 0;
  let useWin = 0;
  if (bal.deposit >= amount) {
    useDep = amount;
  } else {
    useDep = bal.deposit;
    useWin = Math.round((amount - bal.deposit) * 100) / 100;
  }
  if (useDep > 0) {
    await supabaseTable('zyntra_wallet_ledger', {
      method: 'POST',
      body: [{
        telegram_id: String(telegramId),
        channel_id: Number(channelId),
        entry_type: entryType,
        amount: -useDep,
        note: `${note} (🟡 Deposit)`,
        wallet_type: 'deposit'
      }]
    });
  }
  if (useWin > 0) {
    await supabaseTable('zyntra_wallet_ledger', {
      method: 'POST',
      body: [{
        telegram_id: String(telegramId),
        channel_id: Number(channelId),
        entry_type: entryType,
        amount: -useWin,
        note: `${note} (🟢 Winning)`,
        wallet_type: 'winning'
      }]
    });
  }
  const updated = await getUserDualBalances(telegramId, channelId);
  return { ok: true, balance: updated };
}

async function showUserProfile(ctx, channel) {
  const telegramId = String(ctx.from.id);
  const rows = await supabaseTable(`zyntra_bot_users?select=*&telegram_id=eq.${encodeURIComponent(telegramId)}&limit=1`);
  const user = rows?.[0] || {};
  const firstName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ");
  const displayName = user.display_name || firstName || "Telegram User";
  const username = user.username || ctx.from.username || null;
  let bal = null;
  if (channel?.id) {
    bal = await getUserDualBalances(telegramId, channel.id);
  }
  const status = user.is_blocked ? "Blocked" : "Active";
  const walletBlock = channel?.id
    ? `\n\n💰 <b>WALLET SUMMARY</b>\n` +
      `🟡 Deposit Balance: <b>₹${bal.deposit.toFixed(2)}</b>\n` +
      `🟢 Winning Balance: <b>₹${bal.winning.toFixed(2)}</b>\n` +
      `💵 Total Usable: <b>₹${bal.total.toFixed(2)}</b>\n` +
      `📊 Total Transactions: <b>${bal.count}</b>\n` +
      `📢 Channel: ${contestHtml(channel.channel_name || "Selected channel")}`
    : "\n\n💰 Wallet summary dekhne ke liye pehle channel select karein.";
  return ctx.reply(`👤 <b>MY PROFILE</b>\n\n<b>Name:</b> ${contestHtml(displayName)}\n<b>Telegram ID:</b> <code>${telegramId}</code>\n<b>Username:</b> ${username ? `@${contestHtml(username)}` : "Not set"}\n<b>Account Status:</b> ${status}${walletBlock}`, { parse_mode:"HTML" });
}

async function showPaidVoteParticipants(ctx, channel) {
  if (!channel?.id) return ctx.reply('Pehle channel select karein.');
  const contest = await getActiveContest(channel.id);
  if (!contest || !contest.registration_open || !['registration_open','voting_open'].includes(contest.status) || new Date(contest.end_at).getTime() <= Date.now()) return ctx.reply('🔴 Paid Add Votes OFF hai. Registration OFF hai ya active contest nahi hai.');
  const rate = Number(contest.paid_vote_rate || 0);
  if (!(rate > 0)) return ctx.reply('🔴 Paid Add Votes abhi OFF hai. Admin ne ₹1 ka vote rate set nahi kiya hai.');
  const member = await contestMembership(ctx.from.id, contest);
  if (!member.ok) return ctx.reply('Paid votes ke liye pehle contest channel join karein.', member.channel ? channelJoinKeyboard([member.channel]) : undefined);
  const participants = await supabaseTable(`zyntra_contest_participants?select=id,participant_name&contest_id=eq.${Number(contest.id)}&is_active=eq.true&order=registered_at.asc&limit=50`);
  if (!participants?.length) return ctx.reply('Abhi koi participant registered nahi hai.');
  const rows = participants.map(p => [Markup.button.callback(`🗳️ ${safeSlice(String(p.participant_name), 45)}`, `paid_vote_participant:${contest.id}:${p.id}`)]);
  return ctx.reply(`🗳️ PAID ADD VOTES\n\nContest: ${contest.title}\nRate: ₹1 = ${formatContestVotes(rate)} vote(s)\n\nJis participant ko votes dene hain use select karein:`, Markup.inlineKeyboard(rows));
}
async function showWalletBalance(ctx, _channel = null) {
  const bal = await getUserDualBalances(ctx.from.id);
  return ctx.reply(
    `💰 <b>WALLET BALANCE</b>\n\n` +
    `🟡 <b>Deposit Wallet:</b> ₹${bal.deposit.toFixed(2)}\n` +
    `<i>(Used for Paid Votes & Joining Bets)</i>\n\n` +
    `🟢 <b>Winning Wallet:</b> ₹${bal.winning.toFixed(2)}\n` +
    `<i>(Withdrawable & Usable for Bets/Votes)</i>\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `💵 <b>Total Balance:</b> ₹${bal.total.toFixed(2)}`,
    { parse_mode: 'HTML' }
  );
}
function walletHistoryMenuKeyboard(channelId) {
  return Markup.inlineKeyboard([
    [Markup.button.callback("💳 Deposit History", `wh_cat:${channelId}:deposit`)],
    [Markup.button.callback("🗳️ Paid Voting History", `wh_cat:${channelId}:voting`)],
    [Markup.button.callback("🎲 Bet History", `wh_cat:${channelId}:bet`)],
    [Markup.button.callback("💸 Withdrawal History", `wh_cat:${channelId}:withdraw`)],
    [Markup.button.callback("🔄 Refund History", `wh_cat:${channelId}:refund`)]
  ]);
}

async function showWalletHistory(ctx, channel) {
  const cid = channel?.id || 0;
  return ctx.reply(
    `📜 <b>WALLET HISTORY</b>\n\n` +
    `Kis category ki history dekhni hai? Neeche se select karein:`,
    { parse_mode: 'HTML', ...walletHistoryMenuKeyboard(cid) }
  );
}

async function showWalletHistoryCategory(ctx, channelId, category) {
  const cid = Number(channelId) || 0;
  const rows = await supabaseTable(
    `zyntra_wallet_ledger?select=created_at,entry_type,amount,note,wallet_type&telegram_id=eq.${ctx.from.id}&order=created_at.desc&limit=100`
  );

  const filtered = (rows || []).filter(r => {
    const type = String(r.entry_type || '').toLowerCase();
    const amt = Number(r.amount || 0);
    if (category === 'refund') {
      return type.includes('refund');
    }
    if (category === 'voting') {
      return type.includes('vote') && !type.includes('refund');
    }
    if (category === 'bet') {
      return (type.includes('bet') || type.includes('win')) && !type.includes('refund');
    }
    if (category === 'withdraw') {
      return type.includes('withdraw') && !type.includes('refund');
    }
    // deposit: deposit credits, promo credits, etc. (excluding refunds, votes, bets, withdrawals)
    return !type.includes('refund') && !type.includes('vote') && !type.includes('bet') && !type.includes('win') && !type.includes('withdraw') && amt >= 0;
  });

  const meta = {
    deposit: { title: "💳 DEPOSIT & PROMO HISTORY", empty: "Koi deposit ya promo record nahi hai.", icon: "🟡" },
    voting: { title: "🗳️ PAID VOTING HISTORY", empty: "Koi paid voting record nahi hai.", icon: "🗳️" },
    bet: { title: "🎲 BET HISTORY", empty: "Koi bet entry ya winning record nahi hai.", icon: "🎲" },
    withdraw: { title: "💸 WITHDRAWAL HISTORY", empty: "Koi withdrawal record nahi hai.", icon: "💸" },
    refund: { title: "🔄 REFUND HISTORY", empty: "Koi refund record nahi hai.", icon: "🔄" }
  }[category] || { title: "📜 WALLET HISTORY", empty: "Koi record nahi hai.", icon: "📌" };

  const body = filtered.length
    ? filtered.slice(0, 20).map((r, i) => {
        const amt = Number(r.amount || 0);
        const sign = amt >= 0 ? '➕' : '➖';
        const noteLine = r.note ? `   📝 ${contestHtml(r.note)}\n` : '';
        return `${i + 1}. ${meta.icon} ${sign} <b>₹${Math.abs(amt).toFixed(2)}</b>\n${noteLine}   🕒 <i>${formatDate(r.created_at)}</i>`;
      }).join('\n\n')
    : `<i>${meta.empty}</i>`;

  const msg =
    `${meta.title} (${filtered.length})\n` +
    `💰 <b>Wallet & Account</b>\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `${body}`;

  const backMarkup = Markup.inlineKeyboard([
    [Markup.button.callback("⬅️ Back to Wallet History Menu", `wh_menu:${cid}`)]
  ]);

  await ctx.answerCbQuery();
  try {
    return await ctx.editMessageText(msg, { parse_mode: 'HTML', ...backMarkup });
  } catch {
    return ctx.reply(msg, { parse_mode: 'HTML', ...backMarkup });
  }
}

/* ---------------- CHANNEL PROMO REWARDS ----------------
   INR rewards are credited directly to the selected channel wallet ledger.
   This feature does not include betting, wagering, or cash-out.
*/
function promoManagerKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("➕ Create Promo", "promo_create")],
    [Markup.button.callback("📋 Active Promos", "promo_list")],
    [Markup.button.callback("↩️ Back to Admin Panel", "promo_back")]
  ]);
}
function parseIndiaPromoDateTime(value) {
  const m=String(value||"").trim().match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if(!m) return null;
  const [,ys,mos,ds,hs,mins,ampmRaw]=m;
  const year=+ys, month=+mos, day=+ds, rawHour=+hs, minute=+mins;
  if(minute>59) return null;
  let hour=rawHour;
  if(ampmRaw){
    if(rawHour<1||rawHour>12) return null;
    const ampm=ampmRaw.toUpperCase();
    hour=(rawHour%12)+(ampm==="PM"?12:0);
  } else if(rawHour>23) return null;
  const check=new Date(Date.UTC(year,month-1,day,hour,minute));
  if(check.getUTCFullYear()!==year||check.getUTCMonth()!==month-1||check.getUTCDate()!==day) return null;
  const d=new Date(`${ys}-${mos}-${ds}T${String(hour).padStart(2,"0")}:${String(minute).padStart(2,"0")}:00+05:30`);
  return Number.isFinite(d.getTime())?d.toISOString():null;
}
function parsePromoDurationMs(value) {
  const input=String(value||"").trim().toLowerCase();
  const h=input.match(/(\d+)\s*(?:h|hr|hrs|hour|hours)\b/);
  const m=input.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
  if(!h&&!m) return null;
  const hours=h?Number(h[1]):0, minutes=m?Number(m[1]):0;
  if(!Number.isSafeInteger(hours)||!Number.isSafeInteger(minutes)||(h&&minutes>59)) return null;
  const total=(hours*60+minutes)*60*1000;
  return total>0&&total<=365*24*60*60*1000?total:null;
}
async function ensurePromoAdmin(ctx,channel) {
  // Owner can manage promos for every selected/connected channel.
  // Regular channel admins remain restricted to their assigned channel.
  if(!channel?.id) return false;
  if(isOwner(ctx)) return true;
  return isChannelPaymentAdmin(ctx.from.id,channel.id).catch(()=>false);
}
async function showPromoManager(ctx,channel) {
  if(!(await ensurePromoAdmin(ctx,channel))) return ctx.reply("❌ Sirf selected channel ka assigned admin Promo Manager use kar sakta hai.");
  setSession(ctx,{action:"active_channel",channel,admin:true});
  return ctx.reply(`🎁 PROMO MANAGER\n\nHar successful redemption par ₹ reward user ke wallet mein credit hoga.`,promoManagerKeyboard());
}
async function showChannelPromos(ctx,channel) {
  if(!(await ensurePromoAdmin(ctx,channel))) return ctx.answerCbQuery("Permission nahi hai.",{show_alert:true});
  const rows=await supabaseTable(`zyntra_channel_promos?select=id,promo_code,reward_amount,max_redemptions,redeemed_count,status,starts_at,ends_at&status=eq.active&order=created_at.desc&limit=25`);
  if(!rows?.length) { await ctx.answerCbQuery(); return ctx.reply("📋 Is channel par koi active promo nahi hai.",promoManagerKeyboard()); }
  const buttons=[];
  const body=rows.map((p,i)=>{
    buttons.push([
      Markup.button.callback(`✏️ Edit ${p.promo_code}`,`promo_edit:${p.id}`),
      Markup.button.callback(`⏹️ Stop ${p.promo_code}`,`promo_disable:${p.id}`)
    ]);
    const schedule=p.starts_at?`${formatDate(p.starts_at)} — ${p.ends_at?formatDate(p.ends_at):"No expiry"}`:(p.ends_at?`Timer ends: ${formatDate(p.ends_at)}`:"No expiry");
    return `${i+1}. <b>${p.promo_code}</b>\nReward: ₹${Number(p.reward_amount).toFixed(2)}\nUsed: ${Number(p.redeemed_count)}/${Number(p.max_redemptions)}\n${schedule}`;
  }).join("\n\n");
  buttons.push([Markup.button.callback("↩️ Promo Manager","promo_back")]);
  await ctx.answerCbQuery();
  return ctx.reply(`📋 <b>ACTIVE PROMOS</b>\n\n${body}`,{parse_mode:"HTML",...Markup.inlineKeyboard(buttons)});
}
async function createChannelPromo(ctx,session) {
  const promoCode="ZYL"+crypto.randomBytes(4).toString("hex").toUpperCase();
  const rows=await supabaseTable("zyntra_channel_promos",{method:"POST",body:[{
    channel_id:Number(session.channel.id),promo_code:promoCode,
    reward_amount:Number(session.rewardAmount).toFixed(2),
    max_redemptions:Number(session.maxRedemptions),redeemed_count:0,
    starts_at:session.startsAt||null,ends_at:session.endsAt||null,
    status:"active",created_by:String(ctx.from.id)
  }]});
  if(!rows?.[0]) throw new Error("PROMO_CREATE_FAILED");
  setSession(ctx,{action:"active_channel",channel:session.channel,admin:true});
  return ctx.reply(`✅ PROMO CREATED\n\nCode: <code>${promoCode}</code>\nReward: ₹${Number(session.rewardAmount).toFixed(2)} per user\nMaximum users: ${Number(session.maxRedemptions)}\nStart: ${session.startsAt?formatDate(session.startsAt):"Immediately"}\nEnd: ${session.endsAt?formatDate(session.endsAt):"No expiry"}\n\nUsers can redeem this code from the selected channel dashboard.`,{parse_mode:"HTML",...promoManagerKeyboard()});
}
async function beginPromoCreation(ctx,channel) {
  if(!(await ensurePromoAdmin(ctx,channel))) return ctx.answerCbQuery("Permission nahi hai.",{show_alert:true});
  setSession(ctx,{action:"promo_reward",channel,admin:true});
  await ctx.answerCbQuery();
  return ctx.reply("🎁 Har successful redemption par kitna reward dena hai? Amount ₹ mein bhejein (₹0.01–₹100000). Cancel: /cancel");
}
async function processDueChannelPromoExpiries() {
  try {
    const now=encodeURIComponent(new Date().toISOString());
    await supabaseTable(`zyntra_channel_promos?status=eq.active&ends_at=lte.${now}`,{
      method:"PATCH",body:{status:"expired",updated_at:new Date().toISOString()}
    });
  } catch(e) {
    console.error("Promo expiry sweep:",e?.message||e);
  }
}
async function redeemChannelPromo(ctx,session,rawCode) {
  const code=String(rawCode||"").trim().toUpperCase();
  if(!/^[A-Z0-9_-]{4,32}$/.test(code)) return ctx.reply("❌ Valid promo code bhejein.");
  const uid=String(ctx.from.id);
  const cid=Number(session?.channel?.id||0);

  // Global promo lookup (channel-independent)
  const rows=await supabaseTable(`zyntra_channel_promos?select=*&promo_code=eq.${encodeURIComponent(code)}&limit=1`);
  const promo=rows?.[0];
  if (session.channel) setSession(ctx, { action: "active_channel", channel: session.channel, admin: isOwner(ctx) });
  else sessions.delete(uid);

  if(!promo) return ctx.reply("❌ Ye promo code nahi mila.");
  if(promo.status!=="active") return ctx.reply("❌ Ye promo ab active nahi hai.");
  const nowMs=Date.now();
  if(promo.starts_at && new Date(promo.starts_at).getTime()>nowMs) return ctx.reply("⏳ Ye promo abhi start nahi hua hai.");
  if(promo.ends_at && new Date(promo.ends_at).getTime()<=nowMs) return ctx.reply("⌛ Is promo ki validity khatam ho gayi hai.");
  if(Number(promo.redeemed_count||0)>=Number(promo.max_redemptions||0)) return ctx.reply("❌ Is promo ke saare uses complete ho chuke hain.");

  // Check if user already redeemed this promo in ANY channel (global ledger/claim check)
  const priorLedger=await supabaseTable(
    `zyntra_wallet_ledger?select=id&telegram_id=eq.${encodeURIComponent(uid)}&entry_type=eq.promo_reward&note=like.*${encodeURIComponent(code)}*&limit=1`
  ).catch(()=>[]);
  if(priorLedger?.length) return ctx.reply("⚠️ Aap is promo ko pehle hi redeem kar chuke hain.");

  const nextCount=Number(promo.redeemed_count||0)+1;
  const claimed=await supabaseTable(
    `zyntra_channel_promos?id=eq.${Number(promo.id)}&status=eq.active&redeemed_count=eq.${Number(promo.redeemed_count||0)}`,
    {method:"PATCH",body:{redeemed_count:nextCount,updated_at:new Date().toISOString()}}
  );
  if(!claimed?.length) return ctx.reply("⚠️ Promo limit full ho gayi ya dobara try karein.");

  const reward=Number(promo.reward_amount||0);
  await supabaseTable("zyntra_wallet_ledger",{
    method:"POST",
    body:[{
      telegram_id:uid,
      channel_id:cid,
      entry_type:"promo_reward",
      amount:reward,
      note:`Promo ${code} (Global)`,
      wallet_type:"deposit"
    }]
  });
  const bal=await getUserDualBalances(uid,cid);
  return ctx.reply(`🎉 Promo successfully redeemed!\n\nWallet credited: ₹${reward.toFixed(2)}\nNew balance: ₹${bal.total.toFixed(2)}`);
}
/* ---------------- END CHANNEL PROMO REWARDS ---------------- */

// ---------------- ALL-IN-ONE TOOLS SECTION + OWNER PRICING MANAGER ----------------
const DEFAULT_TOOLS = [
  { tool_key: "qr_gen", tool_name: "QR Code Generator", description: "Kisi bhi text ya link ka PNG QR code banayein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "pass_gen", tool_name: "Password Generator", description: "Strong random password generate karein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "text_case", tool_name: "Text Converter", description: "UPPER, lower, Title, Reverse aur word count", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "fancy_text", tool_name: "Fancy Fonts / Bio", description: "Stylish Telegram bio aur fonts banayein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "base64", tool_name: "Base64 Encode/Decode", description: "Text ko Base64 encode ya decode karein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "hash_gen", tool_name: "Hash Generator", description: "MD5, SHA-1 aur SHA-256 hash banayein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "url_encode", tool_name: "URL Encode/Decode", description: "Links aur query strings encode/decode karein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "calc", tool_name: "Smart Calculator", description: "Fast math expression calculation", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "unit_conv", tool_name: "Unit Converter", description: "km/miles, kg/lbs, C/F, cm/inch convert karein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "age_calc", tool_name: "Age Calculator", description: "DOB se exact age aur next birthday nikalein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "emi_calc", tool_name: "EMI Calculator", description: "Loan amount, rate % aur months se EMI nikalein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "gst_calc", tool_name: "GST Calculator", description: "Amount aur GST% se net, tax aur total nikalein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "random_pick", tool_name: "Random Picker / Toss", description: "Options se random pick ya coin toss", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "tg_id", tool_name: "My Telegram Info", description: "Apna Telegram ID, username aur profile info dekhein", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "video_dl", tool_name: "Video Downloader", description: "YouTube, Instagram, TeraBox, DiskWala ya koi bhi direct video link", is_enabled: true, is_premium: false, price: 0, billing_criteria: "free", free_limit: 0 },
  { tool_key: "hosting", tool_name: "Hosting", description: "Bot / Mini App Hosting Service (Owner-managed billing)", is_enabled: true, is_premium: true, price: 49, billing_criteria: "monthly", free_limit: 0 }
];

const toolsConfigCache = new Map(DEFAULT_TOOLS.map(t => [t.tool_key, { ...t }]));

async function getAllToolsConfig() {
  try {
    const rows = await supabaseTable("zyntra_tools_config?select=*&order=tool_key.asc");
    if (Array.isArray(rows) && rows.length > 0) {
      for (const r of rows) {
        if (toolsConfigCache.has(r.tool_key)) {
          toolsConfigCache.set(r.tool_key, {
            ...toolsConfigCache.get(r.tool_key),
            ...r,
            price: Number(r.price || 0),
            free_limit: Number(r.free_limit || 0)
          });
        }
      }
    }
  } catch (e) {
    // Fallback to in-memory cache if SQL table not yet created
  }
  return DEFAULT_TOOLS.map(d => toolsConfigCache.get(d.tool_key) || d);
}

async function getToolConfig(toolKey) {
  await getAllToolsConfig();
  return toolsConfigCache.get(toolKey) || null;
}

async function saveToolConfig(toolKey, patch) {
  const current = toolsConfigCache.get(toolKey) || DEFAULT_TOOLS.find(t => t.tool_key === toolKey);
  if (!current) return null;
  const updated = { ...current, ...patch, updated_at: new Date().toISOString() };
  toolsConfigCache.set(toolKey, updated);
  try {
    await supabaseTable("zyntra_tools_config?on_conflict=tool_key", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: [{
        tool_key: updated.tool_key,
        tool_name: updated.tool_name,
        description: updated.description,
        is_enabled: Boolean(updated.is_enabled),
        is_premium: Boolean(updated.is_premium),
        price: Number(updated.price || 0),
        billing_criteria: updated.billing_criteria || "free",
        free_limit: Number(updated.free_limit || 0),
        updated_at: updated.updated_at
      }]
    });
  } catch (e) {
    console.warn("saveToolConfig DB skipped:", e?.message || e);
  }
  return updated;
}

async function getUserToolAccess(telegramId, toolKey) {
  try {
    const rows = await supabaseTable(
      `zyntra_tool_access?select=*&telegram_id=eq.${encodeURIComponent(String(telegramId))}&tool_key=eq.${encodeURIComponent(toolKey)}&limit=1`
    );
    return rows?.[0] || null;
  } catch {
    return null;
  }
}

async function upsertUserToolAccess(telegramId, toolKey, patch) {
  try {
    await supabaseTable("zyntra_tool_access?on_conflict=telegram_id,tool_key", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: [{
        telegram_id: String(telegramId),
        tool_key: toolKey,
        ...patch,
        updated_at: new Date().toISOString()
      }]
    });
  } catch (e) {
    console.warn("upsertUserToolAccess skipped:", e?.message || e);
  }
}

function criteriaLabel(criteria) {
  return {
    free: "Free",
    per_use: "Per Use",
    daily: "24 Hours (Daily)",
    monthly: "30 Days (Monthly)",
    lifetime: "Lifetime"
  }[criteria] || "Free";
}

function formatToolBadge(t) {
  if (!t.is_enabled) return "🔴 OFF";
  if (!t.is_premium || Number(t.price) <= 0) return "🟢 Free";
  return `💎 ₹${Number(t.price).toFixed(0)} (${criteriaLabel(t.billing_criteria)})`;
}

async function showToolsMenu(ctx) {
  const tools = await getAllToolsConfig();
  const visible = tools.filter(t => t.is_enabled);
  if (!visible.length) {
    return ctx.reply("🛠️ Abhi koi tool enabled nahi hai. Thodi der baad try karein.");
  }
  const rows = [];
  for (let i = 0; i < visible.length; i += 2) {
    const chunk = visible.slice(i, i + 2).map(t => {
      const icon = t.is_premium && Number(t.price) > 0 ? "💎" : "🛠️";
      return Markup.button.callback(safeSlice(`${icon} ${t.tool_name}`, 30), `tool_open:${t.tool_key}`);
    });
    rows.push(chunk);
  }
  const body = visible.map((t, i) => `${i + 1}. <b>${contestHtml(t.tool_name)}</b> — ${formatToolBadge(t)}\n   <i>${contestHtml(t.description)}</i>`).join("\n\n");
  return ctx.reply(
    `🛠️ <b>ALL-IN-ONE TOOLS</b>\n\n` +
    `Jo tool use karna hai us par click karein:\n\n` +
    `${body}`,
    { parse_mode: "HTML", ...Markup.inlineKeyboard(rows) }
  );
}

async function showOwnerToolsManager(ctx) {
  if (!isOwner(ctx)) return ctx.reply("Owner only.");
  const tools = await getAllToolsConfig();
  const rows = [];
  for (let i = 0; i < tools.length; i += 2) {
    rows.push(tools.slice(i, i + 2).map(t =>
      Markup.button.callback(safeSlice(`${t.is_enabled ? (t.is_premium && Number(t.price) > 0 ? "💎" : "🟢") : "🔴"} ${t.tool_name}`, 30), `owner_tool_edit:${t.tool_key}`)
    ));
  }
  return ctx.reply(
    `🧰 <b>MANAGE TOOLS (OWNER PANEL)</b>\n\n` +
    `Kisi bhi tool par click karke uska <b>Price (₹)</b>, <b>Free/Premium</b>, <b>ON/OFF</b>, <b>Billing Criteria</b> aur <b>Free Trial Limit</b> set karein:`,
    { parse_mode: "HTML", ...Markup.inlineKeyboard(rows) }
  );
}

async function showOwnerToolDetail(ctx, toolKey) {
  const t = await getToolConfig(toolKey);
  if (!t) return ctx.reply("Tool nahi mila.", ownerKeyboard());
  const msg =
    `🧰 <b>TOOL SETTINGS: ${contestHtml(t.tool_name)}</b>\n\n` +
    `📌 Status: <b>${t.is_enabled ? "🟢 ON" : "🔴 OFF"}</b>\n` +
    `💎 Type: <b>${t.is_premium ? "Premium (Paid)" : "Free"}</b>\n` +
    `💰 Price: <b>₹${Number(t.price || 0).toFixed(2)}</b>\n` +
    `📅 Criteria: <b>${criteriaLabel(t.billing_criteria)}</b>\n` +
    `🎁 Free Uses Before Paid: <b>${Number(t.free_limit || 0)}</b>\n` +
    `📝 ${contestHtml(t.description)}`;

  return ctx.reply(msg, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard([
      [Markup.button.callback(t.is_enabled ? "🔴 Turn OFF" : "🟢 Turn ON", `otool_toggle:${t.tool_key}`)],
      [Markup.button.callback(t.is_premium ? "🆓 Make Free" : "💎 Make Premium", `otool_type:${t.tool_key}`)],
      [
        Markup.button.callback("💰 Set Price ₹", `otool_price:${t.tool_key}`),
        Markup.button.callback("🎁 Free Limit", `otool_freelimit:${t.tool_key}`)
      ],
      [Markup.button.callback("📅 Criteria: Per Use", `otool_crit:${t.tool_key}:per_use`), Markup.button.callback("📅 Daily (24h)", `otool_crit:${t.tool_key}:daily`)],
      [Markup.button.callback("📅 Monthly (30d)", `otool_crit:${t.tool_key}:monthly`), Markup.button.callback("📅 Lifetime", `otool_crit:${t.tool_key}:lifetime`)],
      [Markup.button.callback("⬅️ Back to Tools Manager", "owner_tools_back")]
    ])
  });
}

function toolPromptText(t) {
  const prompts = {
    qr_gen: "Apna text ya URL bhejein — bot turant uska PNG QR code bhej dega.",
    pass_gen: "Password ki length bhejein (6 se 64, example: 16):",
    text_case: "Apna text bhejein (UPPER, lower, Title, Reverse aur word count milega):",
    fancy_text: "Apna naam ya bio text bhejein (stylish fonts mein convert hoga):",
    base64: "Encode ke liye `e: text` ya Decode ke liye `d: base64` bhejein:",
    hash_gen: "Jis text ka MD5, SHA-1, SHA-256 hash chahiye wo bhejein:",
    url_encode: "Encode ke liye `e: url` ya Decode ke liye `d: encoded_url` bhejein:",
    calc: "Apna math expression bhejein (example: `(250 + 50) * 1.18`):",
    unit_conv: "Format bhejein (example: `10 km`, `5 kg`, `100 c`, `12 inch`, `20 cm`, `10 mile`, `50 lb`):",
    age_calc: "Apni Date of Birth bhejein (format: `YYYY-MM-DD`, example: `2000-06-13`):",
    emi_calc: "Format: `LoanAmount InterestRate% Months` (example: `500000 10.5 36`):",
    gst_calc: "Format: `Amount GST%` (example: `1000 18`):",
    random_pick: "Comma-separated options bhejein (example: `Option1, Option2, Option3`) ya `toss` likhein:",
    tg_id: "Aapka info neeche hai!",
    video_dl: "Koi bhi video link bhejein (YouTube, Instagram, TeraBox, DiskWala ya direct .mp4 link):"
  };
  return `🛠️ <b>${contestHtml(t.tool_name)}</b>\n\n${prompts[t.tool_key] || "Input bhejein:"}\n\nCancel: /cancel`;
}

async function openToolForUser(ctx, toolKey) {
  const t = await getToolConfig(toolKey);
  if (!t || !t.is_enabled) {
    return ctx.answerCbQuery("Ye tool abhi band hai.", { show_alert: true });
  }

  const uid = String(ctx.from.id);
  if (t.tool_key === "tg_id") {
    await ctx.answerCbQuery();
    const name = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "—";
    const uname = ctx.from.username ? `@${ctx.from.username}` : "Not set";
    return ctx.reply(
      `🆔 <b>YOUR TELEGRAM INFO</b>\n\n` +
      `👤 Name: <b>${contestHtml(name)}</b>\n` +
      `🔢 Telegram ID: <code>${uid}</code>\n` +
      `🔗 Username: ${contestHtml(uname)}\n` +
      `🌐 Language: ${contestHtml(ctx.from.language_code || "—")}`,
      { parse_mode: "HTML" }
    );
  }

  const isPaidTool = Boolean(t.is_premium && Number(t.price) > 0 && !isOwner(ctx));
  if (isPaidTool) {
    const access = await getUserToolAccess(uid, t.tool_key);
    const used = Number(access?.usage_count || 0);
    const expiresAt = access?.expires_at ? new Date(access.expires_at).getTime() : 0;
    const hasActivePass =
      (t.billing_criteria === "lifetime" && Boolean(access?.lifetime_unlocked)) ||
      (["daily", "monthly"].includes(t.billing_criteria) && expiresAt > Date.now());

    if (!hasActivePass) {
      if (Number(t.free_limit || 0) > 0 && used < Number(t.free_limit)) {
        // Free trial available
      } else {
        const bal = await getUserDualBalances(uid);
        await ctx.answerCbQuery();
        return ctx.reply(
          `💎 <b>PREMIUM TOOL: ${contestHtml(t.tool_name)}</b>\n\n` +
          `📝 ${contestHtml(t.description)}\n` +
          `💰 Price: <b>₹${Number(t.price).toFixed(2)}</b>\n` +
          `📅 Criteria: <b>${criteriaLabel(t.billing_criteria)}</b>\n` +
          `💵 Aapka Wallet: <b>₹${bal.total.toFixed(2)}</b> (🟡 ₹${bal.deposit.toFixed(2)} + 🟢 ₹${bal.winning.toFixed(2)})\n\n` +
          `Continue karne ke liye neeche button se pay karein:`,
          {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`💳 Pay ₹${Number(t.price).toFixed(2)} & Unlock`, `tool_pay:${t.tool_key}`)],
              [Markup.button.callback("⬅️ Back to Tools", "tools_menu_back")]
            ])
          }
        );
      }
    }
  }

  await ctx.answerCbQuery();
  setSession(ctx, { action: "tool_input", toolKey: t.tool_key, channel: getSession(ctx)?.channel || null, admin: Boolean(getSession(ctx)?.admin) });
  return ctx.reply(toolPromptText(t), { parse_mode: "HTML" });
}

function toFancyText(text) {
  const normal = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bold =   "𝐀𝐁𝐂𝐃𝐄𝐅𝐆𝐇𝐈𝐉𝐊𝐋𝐌𝐍𝐎𝐏𝐐𝐑𝐒𝐓𝐔𝐕𝐖𝐗𝐘𝐙𝐚𝐛𝐜𝐝𝐞𝐟𝐠𝐡𝐢𝐣𝐤𝐥𝐦𝐧𝐨𝐩𝐪𝐫𝐬𝐭𝐮𝐯𝐰𝐱𝐲𝐳𝟎𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖𝟗";
  const italic = "𝐴𝐵𝐶𝐷𝐸𝐹𝐺𝐻𝐼𝐽𝐾𝐿𝑀𝑁𝑂𝑃𝑄𝑅𝑆𝑇𝑈𝑉𝑊𝑋𝑌𝑍𝑎𝑏𝑐𝑑𝑒𝑓𝑔ℎ𝑖𝑗𝑘𝑙𝑚𝑛𝑜𝑝𝑞𝑟𝑠𝑡𝑢𝑣𝑤𝑥𝑦𝑧0123456789";
  const script = "𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵𝒶𝒷𝒸𝒹ℯ𝒻ℊ𝒽𝒾𝒿𝓀𝓁𝓂𝓃ℴ𝓅𝓆𝓇𝓈𝓉𝓊𝓋𝓌𝓍𝓎𝓏0123456789";
  const mapStr = (s, target) => {
    const arr = Array.from(target);
    return Array.from(s).map(ch => {
      const idx = normal.indexOf(ch);
      return idx >= 0 && arr[idx] ? arr[idx] : ch;
    }).join("");
  };
  return [
    `1. <b>Bold:</b> ${mapStr(text, bold)}`,
    `2. <b>Italic:</b> ${mapStr(text, italic)}`,
    `3. <b>Script:</b> ${mapStr(text, script)}`,
    `4. <b>Caps:</b> ${contestHtml(text.toUpperCase())}`
  ].join("\n\n");
}

function safeEvalMath(expr) {
  const cleaned = String(expr || "").replace(/[^0-9+\-*/().%\s]/g, "");
  if (!cleaned.trim() || cleaned.length > 100) return null;
  try {
    // eslint-disable-next-line no-new-func
    const val = Function(`"use strict"; return (${cleaned});`)();
    return Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
}

async function processToolInput(ctx, session, text) {
  const toolKey = session.toolKey;
  const uid = String(ctx.from.id);
  const t = await getToolConfig(toolKey);
  if (!t) {
    sessions.delete(uid);
    return ctx.reply("Tool available nahi hai.");
  }

  // Track usage
  const access = await getUserToolAccess(uid, toolKey);
  const newCount = Number(access?.usage_count || 0) + 1;
  await upsertUserToolAccess(uid, toolKey, {
    usage_count: newCount,
    expires_at: access?.expires_at || null,
    lifetime_unlocked: Boolean(access?.lifetime_unlocked)
  });

  // Restore session after tool execution so user can continue seamlessly
  if (session.channel) {
    setSession(ctx, { action: "active_channel", channel: session.channel, admin: Boolean(session.admin) });
  } else {
    sessions.delete(uid);
  }

  try {
    if (toolKey === "video_dl") {
      const url = text.trim();
      if (!/^https?:\/\/\S+$/i.test(url)) {
        return ctx.reply("❌ Valid link bhejein (http:// ya https:// ke saath).");
      }
      const waitMsg = await ctx.reply("⏳ Direct video extract ho raha hai...");
      try {
        // 1. Direct MP4 / MOV / WEBM link
        if (/\.(mp4|mov|m4v|webm)(\?.*)?$/i.test(url)) {
          await ctx.replyWithVideo(url, { caption: "✅ Direct Video" }).catch(async () => {
            await ctx.reply(`❌ Telegram ne ye direct video URL accept nahi kiya (size/hotlink limit).\n🔗 ${contestHtml(url)}`, { parse_mode: "HTML" });
          });
          return;
        }

        // 2. TeraBox (including teraboxshare.com, 1024tera.com, teraboxlink.com, etc.)
        if (/terabox|1024tera|terashare|nephobox|mirrobox|freeterabox/i.test(url)) {
          const normalizedUrl = url.replace(
            /https?:\/\/(?:www\.)?(teraboxshare\.com|teraboxlink\.com|teraboxapp\.com|1024terabox\.com|1024tera\.com|terabox\.app|nephobox\.com|mirrobox\.com|terasharelink\.com|freeterabox\.com)/i,
            "https://www.terabox.app"
          );
          const sMatch = url.match(/\/s\/([A-Za-z0-9_-]+)/);
          const surl = sMatch ? sMatch[1] : null;
          const urlsToTry = [...new Set([normalizedUrl, url])];

          let directUrl = null;
          let streamUrl = null;
          let fileName = "TeraBox Video";

          const fetchJsonWithTimeout = async (apiUrl, timeoutMs = 10000) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
              const r = await fetch(apiUrl, {
                signal: ctrl.signal,
                headers: {
                  "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
                  "Accept": "application/json"
                }
              });
              if (!r.ok) return null;
              return await r.json();
            } catch (_) {
              return null;
            } finally {
              clearTimeout(timer);
            }
          };

          const extractLinks = (j) => {
            if (!j || typeof j !== "object") return;
            const dlink =
              j.dlink || j.download_link || j.direct_link || j.downloadUrl || j.download_url || j.url ||
              j["🔗 Direct Link"] || j.list?.[0]?.dlink || j.list?.[0]?.download_link ||
              j.data?.dlink || j.data?.download_link || j.data?.url || j.data?.list?.[0]?.dlink;
            const sLink =
              j.stream_url || j.streaming_url || j.play_url || j.fast_url ||
              j.list?.[0]?.stream_url || j.data?.stream_url || j.data?.streaming_url;
            const name =
              j.file_name || j.filename || j.name || j["📄 File Name"] ||
              j.list?.[0]?.server_filename || j.list?.[0]?.filename || j.data?.file_name;
            if (name) fileName = String(name);
            if (!directUrl && dlink && /^https?:\/\//i.test(String(dlink))) directUrl = String(dlink);
            if (!streamUrl && sLink && /^https?:\/\//i.test(String(sLink))) streamUrl = String(sLink);
          };

          const apiCandidates = [];
          for (const u of urlsToTry) {
            apiCandidates.push(`https://terabox-dl.qtcloud.workers.dev/api/get-download?link=${encodeURIComponent(u)}`);
            apiCandidates.push(`https://wdzone-terabox-api.vercel.app/api?url=${encodeURIComponent(u)}`);
            apiCandidates.push(`https://terabox.udayscriptsx.workers.dev/?url=${encodeURIComponent(u)}`);
            apiCandidates.push(`https://tera.ronok.workers.dev/?url=${encodeURIComponent(u)}`);
          }
          if (surl) {
            apiCandidates.push(`https://terabox-api.mr-coder.workers.dev/api/get-info?shorturl=${encodeURIComponent(surl)}`);
          }

          for (const api of apiCandidates) {
            const j = await fetchJsonWithTimeout(api);
            extractLinks(j);
            if (directUrl || streamUrl) break;
          }

          const bestLink = directUrl || streamUrl;
          if (bestLink) {
            const sent = await ctx.replyWithVideo(bestLink, { caption: `✅ ${safeSlice(fileName, 120)}` }).then(() => true).catch(() => false);
            if (!sent) {
              await ctx.reply(
                `⚠️ <b>${contestHtml(fileName)}</b> ka direct link mila, par file 50MB se badi hone ya hotlink block ke karan Telegram mein upload nahi ho saki.\n\n` +
                `Direct URL:\n<code>${contestHtml(bestLink)}</code>`,
                { parse_mode: "HTML" }
              );
            }
            return;
          }

          return ctx.reply(
            `❌ <b>Direct video fetch nahi ho paaya.</b>\n\n` +
            `Abhi free TeraBox scraper APIs rate-limited ya down hain, isliye bina external site ke direct video extract nahi ho raha.\n\n` +
            `<i>Tip: Thodi der baad dobara try karein ya Render env mein apni private <code>TERABOX_API_URL</code> set karein.</i>`,
            { parse_mode: "HTML" }
          );
        }

        // 3. YouTube / Instagram / Social links via Cobalt API
        try {
          const cobaltResp = await fetch("https://api.cobalt.tools/", {
            method: "POST",
            headers: { "Accept": "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({ url })
          });
          if (cobaltResp.ok) {
            const data = await cobaltResp.json();
            const mediaUrl = data?.url || data?.picker?.[0]?.url;
            if (mediaUrl && /^https?:\/\//i.test(mediaUrl)) {
              const sent = await ctx.replyWithVideo(mediaUrl, { caption: "✅ Direct Video" }).then(() => true).catch(() => false);
              if (!sent) {
                await ctx.reply(`⚠️ File size ya hotlink limit ke karan direct upload nahi hua.\n\nDirect URL:\n<code>${contestHtml(mediaUrl)}</code>`, { parse_mode: "HTML" });
              }
              return;
            }
          }
        } catch (_) {}

        return ctx.reply(
          `❌ <b>Is link ka direct video extract nahi ho paaya.</b>\n\n` +
          `<i>Private ya protected links third-party APIs se direct download nahi hote.</i>`,
          { parse_mode: "HTML" }
        );
      } finally {
        if (waitMsg?.message_id) {
          await ctx.telegram.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
        }
      }
    }
    if (toolKey === "qr_gen") {
      const buf = await QRCode.toBuffer(text.slice(0, 1000), { type: "png", width: 600, margin: 2 });
      return ctx.replyWithPhoto({ source: buf }, { caption: `✅ QR Code ready for:\n${safeSlice(text, 200)}` });
    }
    if (toolKey === "pass_gen") {
      const len = Math.max(6, Math.min(64, Number(text) || 16));
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*_-";
      const bytes = crypto.randomBytes(len);
      const pw = Array.from(bytes, b => chars[b % chars.length]).join("");
      return ctx.reply(`🔐 <b>STRONG PASSWORD (${len} chars)</b>\n\n<code>${contestHtml(pw)}</code>`, { parse_mode: "HTML" });
    }
    if (toolKey === "text_case") {
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const title = text.replace(/\w\S*/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
      const rev = Array.from(text).reverse().join("");
      return ctx.reply(
        `📝 <b>TEXT CONVERTER</b>\n\n` +
        `• <b>UPPER:</b> <code>${contestHtml(text.toUpperCase())}</code>\n` +
        `• <b>lower:</b> <code>${contestHtml(text.toLowerCase())}</code>\n` +
        `• <b>Title:</b> <code>${contestHtml(title)}</code>\n` +
        `• <b>Reverse:</b> <code>${contestHtml(rev)}</code>\n\n` +
        `📊 Characters: <b>${text.length}</b> | Words: <b>${words}</b>`,
        { parse_mode: "HTML" }
      );
    }
    if (toolKey === "fancy_text") {
      return ctx.reply(`✨ <b>FANCY FONTS</b>\n\n${toFancyText(text.slice(0, 200))}`, { parse_mode: "HTML" });
    }
    if (toolKey === "base64") {
      if (/^d:/i.test(text)) {
        const decoded = Buffer.from(text.slice(2).trim(), "base64").toString("utf8");
        return ctx.reply(`🔓 <b>Base64 Decoded:</b>\n<code>${contestHtml(decoded)}</code>`, { parse_mode: "HTML" });
      }
      const raw = /^e:/i.test(text) ? text.slice(2).trim() : text;
      const encoded = Buffer.from(raw, "utf8").toString("base64");
      return ctx.reply(`🔒 <b>Base64 Encoded:</b>\n<code>${contestHtml(encoded)}</code>`, { parse_mode: "HTML" });
    }
    if (toolKey === "hash_gen") {
      const md5 = crypto.createHash("md5").update(text).digest("hex");
      const sha1 = crypto.createHash("sha1").update(text).digest("hex");
      const sha256 = crypto.createHash("sha256").update(text).digest("hex");
      return ctx.reply(
        `#️⃣ <b>HASH GENERATOR</b>\n\n` +
        `<b>MD5:</b>\n<code>${md5}</code>\n\n` +
        `<b>SHA-1:</b>\n<code>${sha1}</code>\n\n` +
        `<b>SHA-256:</b>\n<code>${sha256}</code>`,
        { parse_mode: "HTML" }
      );
    }
    if (toolKey === "url_encode") {
      if (/^d:/i.test(text)) {
        return ctx.reply(`🔓 <b>URL Decoded:</b>\n<code>${contestHtml(decodeURIComponent(text.slice(2).trim()))}</code>`, { parse_mode: "HTML" });
      }
      const raw = /^e:/i.test(text) ? text.slice(2).trim() : text;
      return ctx.reply(`🔒 <b>URL Encoded:</b>\n<code>${contestHtml(encodeURIComponent(raw))}</code>`, { parse_mode: "HTML" });
    }
    if (toolKey === "calc") {
      const res = safeEvalMath(text);
      if (res === null) return ctx.reply("❌ Valid math expression bhejein. Example: `(250 + 50) * 2`");
      return ctx.reply(`🧮 <b>Result:</b> <code>${res}</code>`, { parse_mode: "HTML" });
    }
    if (toolKey === "unit_conv") {
      const m = text.trim().toLowerCase().match(/^(-?\d+(?:\.\d+)?)\s*([a-z]+)$/);
      if (!m) return ctx.reply("❌ Format: `10 km`, `5 kg`, `100 c`, `12 inch`, `20 cm`, `10 mile`, `50 lb`");
      const val = Number(m[1]), unit = m[2];
      let out = null;
      if (unit === "km") out = `${val} km = ${(val * 0.621371).toFixed(4)} miles`;
      else if (unit === "mile" || unit === "miles") out = `${val} miles = ${(val * 1.60934).toFixed(4)} km`;
      else if (unit === "kg") out = `${val} kg = ${(val * 2.20462).toFixed(4)} lbs`;
      else if (unit === "lb" || unit === "lbs") out = `${val} lbs = ${(val * 0.453592).toFixed(4)} kg`;
      else if (unit === "c") out = `${val}°C = ${((val * 9) / 5 + 32).toFixed(2)}°F`;
      else if (unit === "f") out = `${val}°F = ${(((val - 32) * 5) / 9).toFixed(2)}°C`;
      else if (unit === "cm") out = `${val} cm = ${(val / 2.54).toFixed(4)} inches`;
      else if (unit === "inch" || unit === "in") out = `${val} inches = ${(val * 2.54).toFixed(4)} cm`;
      if (!out) return ctx.reply("❌ Supported units: km, mile, kg, lb, c, f, cm, inch");
      return ctx.reply(`📐 <b>Converted:</b> ${out}`, { parse_mode: "HTML" });
    }
    if (toolKey === "age_calc") {
      const m = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return ctx.reply("❌ Format: `YYYY-MM-DD` (example: `2000-06-13`)");
      const dob = new Date(`${text.trim()}T00:00:00Z`);
      if (Number.isNaN(dob.getTime())) return ctx.reply("❌ Valid date bhejein.");
      const now = new Date();
      let years = now.getUTCFullYear() - dob.getUTCFullYear();
      let months = now.getUTCMonth() - dob.getUTCMonth();
      let days = now.getUTCDate() - dob.getUTCDate();
      if (days < 0) { months--; days += 30; }
      if (months < 0) { years--; months += 12; }
      return ctx.reply(`🎂 <b>Exact Age:</b> ${years} years, ${months} months, ${days} days`, { parse_mode: "HTML" });
    }
    if (toolKey === "emi_calc") {
      const parts = text.trim().split(/\s+/).map(Number);
      if (parts.length !== 3 || parts.some(n => !Number.isFinite(n) || n <= 0)) {
        return ctx.reply("❌ Format: `LoanAmount InterestRate% Months` (example: `500000 10.5 36`)");
      }
      const [P, annualRate, n] = parts;
      const r = annualRate / 12 / 100;
      const emi = (P * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
      const total = emi * n;
      const interest = total - P;
      return ctx.reply(
        `🏦 <b>EMI CALCULATOR</b>\n\n` +
        `• Loan: ₹${P.toFixed(2)}\n` +
        `• Monthly EMI: <b>₹${emi.toFixed(2)}</b>\n` +
        `• Total Interest: ₹${interest.toFixed(2)}\n` +
        `• Total Payable: ₹${total.toFixed(2)}`,
        { parse_mode: "HTML" }
      );
    }
    if (toolKey === "gst_calc") {
      const parts = text.trim().split(/\s+/).map(Number);
      if (parts.length !== 2 || parts.some(n => !Number.isFinite(n) || n < 0)) {
        return ctx.reply("❌ Format: `Amount GST%` (example: `1000 18`)");
      }
      const [amt, rate] = parts;
      const gst = (amt * rate) / 100;
      return ctx.reply(
        `🧾 <b>GST CALCULATOR</b>\n\n` +
        `• Base Amount: ₹${amt.toFixed(2)}\n` +
        `• GST (${rate}%): ₹${gst.toFixed(2)}\n` +
        `• Total Amount: <b>₹${(amt + gst).toFixed(2)}</b>`,
        { parse_mode: "HTML" }
      );
    }
    if (toolKey === "random_pick") {
      if (text.trim().toLowerCase() === "toss") {
        const side = Math.random() < 0.5 ? "🪙 HEADS" : "🪙 TAILS";
        return ctx.reply(`<b>Toss Result:</b> ${side}`, { parse_mode: "HTML" });
      }
      const opts = text.split(",").map(s => s.trim()).filter(Boolean);
      if (opts.length < 2) return ctx.reply("❌ Kam se kam 2 comma-separated options bhejein, ya `toss` likhein.");
      const pick = opts[Math.floor(Math.random() * opts.length)];
      return ctx.reply(`🎯 <b>Selected:</b> <b>${contestHtml(pick)}</b>`, { parse_mode: "HTML" });
    }
  } catch (e) {
    console.error("Tool execution error:", toolKey, e?.message || e);
    return ctx.reply("❌ Tool process karne mein error aaya. Input check karke dobara try karein.");
  }
}

bot.action(/^tool_open:([a-z0-9_]+)$/, async ctx => openToolForUser(ctx, ctx.match[1]));
bot.action("tools_menu_back", async ctx => {
  await ctx.answerCbQuery();
  return showToolsMenu(ctx);
});
bot.action(/^tool_pay:([a-z0-9_]+)$/, async ctx => {
  const toolKey = ctx.match[1];
  const t = await getToolConfig(toolKey);
  if (!t || !t.is_enabled) return ctx.answerCbQuery("Tool unavailable.", { show_alert: true });
  const uid = String(ctx.from.id);
  const price = Number(t.price || 0);
  const session = getSession(ctx);
  const cid = Number(session?.channel?.id || 0);
  const res = await deductDualWalletForEntry(uid, cid, price, "tool_purchase", `Tool: ${t.tool_name} (${criteriaLabel(t.billing_criteria)})`);
  if (!res.ok) {
    return ctx.answerCbQuery(`Balance kam hai! Required ₹${price.toFixed(2)}, Total ₹${res.balance.total.toFixed(2)}`, { show_alert: true });
  }
  let expiresAt = null;
  let lifetimeUnlocked = false;
  if (t.billing_criteria === "daily") expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  else if (t.billing_criteria === "monthly") expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  else if (t.billing_criteria === "lifetime") lifetimeUnlocked = true;

  await upsertUserToolAccess(uid, t.tool_key, {
    usage_count: 0,
    expires_at: expiresAt,
    lifetime_unlocked: lifetimeUnlocked
  });
  await ctx.answerCbQuery(`✅ Unlocked! ₹${price.toFixed(2)} deducted.`);
  setSession(ctx, { action: "tool_input", toolKey: t.tool_key, channel: session?.channel || null, admin: Boolean(session?.admin) });
  return ctx.reply(`✅ <b>${contestHtml(t.tool_name)}</b> unlock ho gaya! (New Balance: ₹${res.balance.total.toFixed(2)})\n\n${toolPromptText(t)}`, { parse_mode: "HTML" });
});

bot.action("owner_tools_back", async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  await ctx.answerCbQuery();
  return showOwnerToolsManager(ctx);
});
bot.action(/^owner_tool_edit:([a-z0-9_]+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  await ctx.answerCbQuery();
  return showOwnerToolDetail(ctx, ctx.match[1]);
});
bot.action(/^otool_toggle:([a-z0-9_]+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  const t = await getToolConfig(ctx.match[1]);
  if (!t) return ctx.answerCbQuery("Not found", { show_alert: true });
  await saveToolConfig(t.tool_key, { is_enabled: !t.is_enabled });
  await ctx.answerCbQuery(t.is_enabled ? "Tool turned OFF" : "Tool turned ON");
  return showOwnerToolDetail(ctx, t.tool_key);
});
bot.action(/^otool_type:([a-z0-9_]+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  const t = await getToolConfig(ctx.match[1]);
  if (!t) return ctx.answerCbQuery("Not found", { show_alert: true });
  const nextPrem = !t.is_premium;
  await saveToolConfig(t.tool_key, {
    is_premium: nextPrem,
    billing_criteria: nextPrem && t.billing_criteria === "free" ? "per_use" : (!nextPrem ? "free" : t.billing_criteria)
  });
  await ctx.answerCbQuery(nextPrem ? "Set to Premium" : "Set to Free");
  return showOwnerToolDetail(ctx, t.tool_key);
});
bot.action(/^otool_crit:([a-z0-9_]+):(per_use|daily|monthly|lifetime)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  await saveToolConfig(ctx.match[1], { billing_criteria: ctx.match[2], is_premium: true });
  await ctx.answerCbQuery(`Criteria: ${criteriaLabel(ctx.match[2])}`);
  return showOwnerToolDetail(ctx, ctx.match[1]);
});
bot.action(/^otool_price:([a-z0-9_]+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  await ctx.answerCbQuery();
  setSession(ctx, { action: "owner_tool_set_price", toolKey: ctx.match[1] });
  return ctx.reply("💰 Is tool ka naya Price ₹ mein bhejein (0 = free, example: 5 ya 19.99). Cancel: /cancel");
});
bot.action(/^otool_freelimit:([a-z0-9_]+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery("Owner only", { show_alert: true });
  await ctx.answerCbQuery();
  setSession(ctx, { action: "owner_tool_set_freelimit", toolKey: ctx.match[1] });
  return ctx.reply("🎁 Payment maangne se pehle kitni FREE uses allow karni hain? Number bhejein (0 se 1000). Cancel: /cancel");
});
// ---------------- END ALL-IN-ONE TOOLS SECTION ----------------

// ---------------- HOSTING + BILLING + CODE/TEMPLATE RUNNER + 2-DAY FREE TRIAL + AUTO-EXPIRY ----------------
const hostedBotRunners = new Map(); // id -> { bot, proc, telegramId, label, mode }
const hostedBotConfigs = new Map(); // id -> { welcome, autoReply }
const HOSTED_BOTS_DIR = path.join(process.cwd(), "hosted_bots");
const HOSTING_TRIAL_DAYS = 2;

function maskToken(token) {
  const s = String(token || "");
  if (s.length < 12) return "****";
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function getBotWorkspaceDir(botRowId) {
  return path.join(HOSTED_BOTS_DIR, `bot_${Number(botRowId)}`);
}

async function getUserHostings(telegramId) {
  try {
    return await supabaseTable(
      `zyntra_user_hosted_bots?select=*&telegram_id=eq.${encodeURIComponent(String(telegramId))}&order=id.desc&limit=5`
    ) || [];
  } catch {
    return [];
  }
}

async function stopHostedBotRuntime(botRowId, nextStatus = "stopped") {
  const id = Number(botRowId);
  const entry = hostedBotRunners.get(id);
  if (entry?.proc) {
    try { entry.proc.kill("SIGTERM"); } catch {}
  }
  if (entry?.bot) {
    try { await entry.bot.stop("HOSTING_STOP"); } catch {}
  }
  hostedBotRunners.delete(id);
  await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
    method: "PATCH",
    body: { status: nextStatus, updated_at: new Date().toISOString() }
  }).catch(() => {});
}

async function pauseHostedBotRuntime(botRowId) {
  return stopHostedBotRuntime(botRowId, "paused");
}

async function startHostedBotRuntime(row) {
  const id = Number(row.id);
  await stopHostedBotRuntime(id);

  const wsDir = getBotWorkspaceDir(id);
  const entryJs = path.join(wsDir, "index.js");
  const entryPy = path.join(wsDir, "bot.py");
  if (!fs.existsSync(entryJs) && !fs.existsSync(entryPy)) {
    const savedCode = await getOwnerSetting(`hosted_code_${id}`, null).catch(() => null);
    if (savedCode?.fileName && savedCode?.contentBase64) {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, savedCode.fileName), Buffer.from(savedCode.contentBase64, "base64"));
    }
  }

  try {
    if (fs.existsSync(entryJs)) {
      const proc = spawn(process.execPath, [entryJs], {
        cwd: wsDir,
        env: {
          PATH: process.env.PATH || "",
          BOT_TOKEN: row.bot_token,
          TELEGRAM_BOT_TOKEN: row.bot_token,
          NODE_ENV: "production"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let logs = "";
      proc.stdout?.on("data", d => { logs = (logs + d.toString()).slice(-1500); });
      proc.stderr?.on("data", d => { logs = (logs + d.toString()).slice(-1500); });
      proc.on("exit", async code => {
        hostedBotRunners.delete(id);
        await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
          method: "PATCH",
          body: {
            status: code === 0 ? "stopped" : "error",
            last_error: code === 0 ? null : `Exited (${code}): ${logs.slice(-160)}`,
            updated_at: new Date().toISOString()
          }
        }).catch(() => {});
      });
      hostedBotRunners.set(id, { proc, telegramId: String(row.telegram_id), label: row.bot_label, mode: "custom_js" });
      await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
        method: "PATCH",
        body: { status: "running", last_error: null, updated_at: new Date().toISOString() }
      }).catch(() => {});
      return { ok: true };
    }

    if (fs.existsSync(entryPy)) {
      const pyBin = process.env.PYTHON_BIN || "python3";
      const proc = spawn(pyBin, [entryPy], {
        cwd: wsDir,
        env: {
          PATH: process.env.PATH || "",
          BOT_TOKEN: row.bot_token,
          TELEGRAM_BOT_TOKEN: row.bot_token
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let logs = "";
      proc.stdout?.on("data", d => { logs = (logs + d.toString()).slice(-1500); });
      proc.stderr?.on("data", d => { logs = (logs + d.toString()).slice(-1500); });
      proc.on("exit", async code => {
        hostedBotRunners.delete(id);
        await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
          method: "PATCH",
          body: {
            status: code === 0 ? "stopped" : "error",
            last_error: code === 0 ? null : `Exited (${code}): ${logs.slice(-160)}`,
            updated_at: new Date().toISOString()
          }
        }).catch(() => {});
      });
      hostedBotRunners.set(id, { proc, telegramId: String(row.telegram_id), label: row.bot_label, mode: "custom_py" });
      await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
        method: "PATCH",
        body: { status: "running", last_error: null, updated_at: new Date().toISOString() }
      }).catch(() => {});
      return { ok: true };
    }

    // Template / Config-based Telegraf runner
    let cfg = hostedBotConfigs.get(id) || {};
    if (!cfg.welcome && !cfg.autoReply && row.last_error && row.last_error.startsWith("{")) {
      try { cfg = JSON.parse(row.last_error); hostedBotConfigs.set(id, cfg); } catch {}
    }
    const welcomeMsg = cfg.welcome || `🤖 ${row.bot_label} is online & hosted via Zyntra Bot!`;
    const autoReply = cfg.autoReply || "";
    const child = new Telegraf(row.bot_token);
    child.start(c => c.reply(welcomeMsg));
    child.on("text", c => {
      if (c.message.text === "/ping") return c.reply("🏓 Pong! Bot is running.");
      if (autoReply && !c.message.text.startsWith("/")) return c.reply(autoReply);
    });
    // First validate token & clear any stale webhook so polling doesn't hang or conflict
    await child.telegram.getMe();
    await child.telegram.deleteWebhook({ drop_pending_updates: true }).catch(() => {});
    hostedBotRunners.set(id, { bot: child, telegramId: String(row.telegram_id), label: row.bot_label, mode: "template" });
    void child.launch({ dropPendingUpdates: true }).catch(async err => {
      hostedBotRunners.delete(id);
      const msg = String(err?.description || err?.message || "Polling stopped").slice(0, 200);
      await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
        method: "PATCH",
        body: { status: "error", last_error: msg, updated_at: new Date().toISOString() }
      }).catch(() => {});
    });
    await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
      method: "PATCH",
      body: { status: "running", last_error: null, updated_at: new Date().toISOString() }
    }).catch(() => {});
    return { ok: true };
  } catch (e) {
    const errMsg = String(e?.description || e?.message || "Launch failed").slice(0, 200);
    await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}`, {
      method: "PATCH",
      body: { status: "error", last_error: errMsg, updated_at: new Date().toISOString() }
    }).catch(() => {});
    return { ok: false, error: errMsg };
  }
}

async function stopAllUserHostedBots(telegramId) {
  const bots = await getUserHostings(telegramId);
  for (const b of bots) {
    if (b.status === "running" || hostedBotRunners.has(Number(b.id))) {
      await stopHostedBotRuntime(b.id);
    }
  }
}

function getHostingTrialMeta(access) {
  const trialUsed = Boolean(access?.trial_used) || Number(access?.usage_count || 0) > 0;
  const isTrial = Boolean(access?.is_trial);
  return { trialUsed, isTrial };
}

async function showHostingMenu(ctx) {
  const uid = String(ctx.from.id);
  const cfg = await getToolConfig("hosting");
  if (!cfg || !cfg.is_enabled) {
    return ctx.reply("🔴 <b>Hosting service abhi OFF hai.</b>", { parse_mode: "HTML" });
  }

  const bal = await getUserDualBalances(uid);
  const access = await getUserToolAccess(uid, "hosting");
  const expiresAt = access?.expires_at ? new Date(access.expires_at).getTime() : 0;
  const isLifetime = Boolean(access?.lifetime_unlocked);
  const isPaidPlan = Boolean(cfg.is_premium && Number(cfg.price) > 0);
  const hasActive = isOwner(ctx) || isLifetime || expiresAt > Date.now() || !isPaidPlan;

  const { trialUsed, isTrial } = getHostingTrialMeta(access);
  const price = Number(cfg.price || 0);
  const criteria = cfg.billing_criteria || "free";

  let statusLine = "⚪ <b>Plan Status:</b> Inactive (Plan activate nahi hai)";
  if (isOwner(ctx)) statusLine = "👑 <b>Plan Status:</b> Active (Owner Access)";
  else if (isLifetime) statusLine = "🟢 <b>Plan Status:</b> Active (Lifetime)";
  else if (expiresAt > Date.now()) {
    statusLine = isTrial
      ? `🟡 <b>Plan Status:</b> Active (2-Day Free Trial · Valid till: ${formatDate(access.expires_at)})`
      : `🟢 <b>Plan Status:</b> Active (Valid till: ${formatDate(access.expires_at)})`;
  } else if (!isPaidPlan) {
    statusLine = "🟢 <b>Plan Status:</b> Free Hosting Enabled";
  }

  const myBots = await getUserHostings(uid);
  const botText = myBots.length
    ? myBots.map((b, i) => {
        const isLive = hostedBotRunners.has(Number(b.id));
        const liveStatus = isLive ? "running" : (b.status || "stopped");
        const icon = liveStatus === "running" ? "🟢" : liveStatus === "paused" ? "⏸️" : liveStatus === "error" ? "🔴" : "⚪";
        const labelStatus = liveStatus === "running" ? "RUNNING (ONLINE)" : liveStatus === "paused" ? "PAUSED" : liveStatus === "error" ? "ERROR" : "STOPPED";
        const wsDir = getBotWorkspaceDir(b.id);
        const codeType = fs.existsSync(path.join(wsDir, "index.js")) ? "JS" : fs.existsSync(path.join(wsDir, "bot.py")) ? "PY" : "Template";
        const err = b.last_error && !b.last_error.startsWith("{") ? `\n   ⚠️ <i>${contestHtml(b.last_error)}</i>` : "";
        return `${i + 1}. ${icon} <b>${contestHtml(b.bot_label)}</b> — <b>${labelStatus}</b> (${codeType})\n   🔑 Token: <code>${maskToken(b.bot_token)}</code>${err}`;
      }).join("\n\n")
    : "<i>Abhi koi bot add nahi kiya gaya hai.</i>";

  const buttons = [];
  if (isPaidPlan && !hasActive && !isOwner(ctx)) {
    buttons.push([
      Markup.button.callback(`🚀 Activate Hosting (₹${price.toFixed(2)} · ${criteriaLabel(criteria)})`, "host_buy_dynamic")
    ]);
    if (!trialUsed) {
      buttons.push([
        Markup.button.callback("🎁 Start 2-Day Free Trial (1 Bot)", "host_start_trial")
      ]);
    }
  } else {
    // Limitation: 1 purchase / plan = 1 hosted bot only (Owner bypasses limit)
    if (isOwner(ctx) || myBots.length < 1) {
      buttons.push([Markup.button.callback("➕ Add Bot (Limit: 1)", "host_add_bot")]);
    }
    for (const b of myBots) {
      const isLive = hostedBotRunners.has(Number(b.id));
      const liveStatus = isLive ? "running" : (b.status || "stopped");
      const row = [];
      if (liveStatus === "running") {
        row.push(Markup.button.callback(`⏸️ Pause`, `host_pause:${b.id}`));
        row.push(Markup.button.callback(`⏹️ Stop`, `host_stop:${b.id}`));
      } else if (liveStatus === "paused") {
        row.push(Markup.button.callback(`▶️ Resume`, `host_start:${b.id}`));
        row.push(Markup.button.callback(`⏹️ Stop`, `host_stop:${b.id}`));
      } else {
        row.push(Markup.button.callback(`▶️ Start ${safeSlice(b.bot_label, 10)}`, `host_start:${b.id}`));
      }
      row.push(Markup.button.callback("📄 Code", `host_code_menu:${b.id}`));
      row.push(Markup.button.callback("🗑️", `host_del:${b.id}`));
      buttons.push(row);
    }
  }
  buttons.push([Markup.button.callback("🔄 Refresh", "host_menu_refresh")]);

  return ctx.reply(
    `🌐 <b>ZYNTRA HOSTING</b>\n\n` +
    `${statusLine}\n` +
    `💰 <b>Price:</b> ${isPaidPlan ? `₹${price.toFixed(2)} (${criteriaLabel(criteria)})` : "🟢 Free"}\n` +
    `📦 <b>Bot Limit:</b> <b>${myBots.length}/1</b> per purchase\n` +
    `💵 <b>Aapka Wallet:</b> ₹${bal.total.toFixed(2)} (🟡 ₹${bal.deposit.toFixed(2)} + 🟢 ₹${bal.winning.toFixed(2)})\n\n` +
    `🤖 <b>My Hosted Bots:</b>\n${botText}\n\n` +
    `<i>💡 Ek purchase mein sirf <b>1 bot</b> add ho sakta hai. 2-day free trial sirf ek baar milta hai.</i>`,
    { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) }
  );
}

bot.action("host_start_trial", async ctx => {
  const uid = String(ctx.from.id);
  const cfg = await getToolConfig("hosting");
  if (!cfg || !cfg.is_enabled) {
    return ctx.answerCbQuery("Hosting service abhi OFF hai.", { show_alert: true });
  }
  const access = await getUserToolAccess(uid, "hosting");
  const { trialUsed } = getHostingTrialMeta(access);
  if (trialUsed) {
    return ctx.answerCbQuery("2-day free trial pehle hi use ho chuka hai.", { show_alert: true });
  }
  const expiresAt = new Date(Date.now() + HOSTING_TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await upsertUserToolAccess(uid, "hosting", {
    usage_count: Number(access?.usage_count || 0) + 1,
    expires_at: expiresAt,
    lifetime_unlocked: false,
    trial_used: true,
    is_trial: true
  });
  await ctx.answerCbQuery("🎁 2-Day Free Trial activated!");
  await ctx.reply(
    `🎁 <b>2-DAY FREE TRIAL ACTIVATED!</b>\n\n` +
    `🌐 Service: <b>Hosting</b> (1 Bot Limit)\n` +
    `⏳ Valid Till: <b>${formatDate(expiresAt)}</b>\n\n` +
    `<i>2 days khatam hone par hosting automatically stop ho jayegi aur notification aa jayega. Ye trial dobara nahi milega.</i>`,
    { parse_mode: "HTML" }
  );
  return showHostingMenu(ctx);
});

bot.action("host_menu_refresh", async ctx => {
  await ctx.answerCbQuery("Refreshing...");
  return showHostingMenu(ctx);
});

bot.action(/^host_code_menu:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  await ctx.answerCbQuery();
  return ctx.reply(
    `📄 <b>BOT #${id} — CODE & CONFIG</b>\n\n` +
    `• <b>Upload Code:</b> Apni <code>.js</code> ya <code>.py</code> file bhejein (document ke roop mein).\n` +
    `• <b>Edit Template:</b> Welcome message ya Auto-Reply set karein.`,
    {
      parse_mode: "HTML",
      ...Markup.inlineKeyboard([
        [Markup.button.callback("📤 Upload .js / .py File", `host_upload_code:${id}`)],
        [Markup.button.callback("✏️ Edit Welcome & Auto-Reply", `host_edit_tpl:${id}`)],
        [Markup.button.callback("⬅️ Back", "host_menu_refresh")]
      ])
    }
  );
});

bot.action(/^host_upload_code:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  await ctx.answerCbQuery();
  setSession(ctx, { action: "hosting_upload_file", hostedBotId: id, channel: getSession(ctx)?.channel || null, admin: Boolean(getSession(ctx)?.admin) });
  return ctx.reply("📤 Apni <b>index.js</b> (Node) ya <b>bot.py</b> (Python) file Telegram Document ke roop mein bhejein.\nCancel: /cancel", { parse_mode: "HTML" });
});

bot.action(/^host_edit_tpl:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  await ctx.answerCbQuery();
  setSession(ctx, { action: "hosting_edit_welcome", hostedBotId: id, channel: getSession(ctx)?.channel || null, admin: Boolean(getSession(ctx)?.admin) });
  return ctx.reply("✏️ Naya <b>Welcome Message</b> bhejein (uske baad Auto-Reply pucha jayega).\nCancel: /cancel", { parse_mode: "HTML" });
});

bot.action("host_add_bot", async ctx => {
  const uid = String(ctx.from.id);
  const myBots = await getUserHostings(uid);
  if (!isOwner(ctx) && myBots.length >= 1) {
    return ctx.answerCbQuery("Ek purchase mein sirf 1 bot add ho sakta hai.", { show_alert: true });
  }
  await ctx.answerCbQuery();
  setSession(ctx, { action: "hosting_add_token", channel: getSession(ctx)?.channel || null, admin: Boolean(getSession(ctx)?.admin) });
  return ctx.reply(
    "🤖 <b>ADD YOUR BOT</b>\n\n" +
    "@BotFather se mila apna <b>Bot Token</b> bhejein.\n" +
    "<i>Example: 1234567890:AAH...xyz</i>\n\nCancel: /cancel",
    { parse_mode: "HTML" }
  );
});

bot.action(/^host_start:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  const uid = String(ctx.from.id);
  const rows = await supabaseTable(`zyntra_user_hosted_bots?select=*&id=eq.${id}&telegram_id=eq.${encodeURIComponent(uid)}&limit=1`).catch(() => []);
  const row = rows?.[0];
  if (!row) return ctx.answerCbQuery("Bot nahi mila.", { show_alert: true });
  await ctx.answerCbQuery("Starting bot...");
  const res = await startHostedBotRuntime(row);
  if (!res.ok) {
    return ctx.reply(`❌ Bot start nahi hua:\n<code>${contestHtml(res.error)}</code>`, { parse_mode: "HTML" });
  }
  await ctx.reply(`🟢 <b>${contestHtml(row.bot_label)}</b> ab <b>RUNNING (ONLINE)</b> hai!`, { parse_mode: "HTML" });
  if (ctx.callbackQuery?.message) await ctx.deleteMessage().catch(() => {});
  return showHostingMenu(ctx);
});

bot.action(/^host_stop:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  await stopHostedBotRuntime(id);
  await ctx.answerCbQuery("⏹️ Bot stopped!");
  if (ctx.callbackQuery?.message) await ctx.deleteMessage().catch(() => {});
  return showHostingMenu(ctx);
});

bot.action(/^host_pause:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  await pauseHostedBotRuntime(id);
  await ctx.answerCbQuery("⏸️ Bot paused!");
  if (ctx.callbackQuery?.message) await ctx.deleteMessage().catch(() => {});
  return showHostingMenu(ctx);
});

bot.action(/^host_del:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  const uid = String(ctx.from.id);
  await stopHostedBotRuntime(id);
  fs.rmSync(getBotWorkspaceDir(id), { recursive: true, force: true });
  await supabaseTable(`zyntra_user_hosted_bots?id=eq.${id}&telegram_id=eq.${encodeURIComponent(uid)}`, {
    method: "DELETE",
    prefer: "return=minimal"
  }).catch(() => {});
  await ctx.answerCbQuery("🗑️ Bot deleted!");
  return showHostingMenu(ctx);
});

bot.action("host_buy_dynamic", async ctx => {
  const cfg = await getToolConfig("hosting");
  if (!cfg || !cfg.is_enabled) {
    return ctx.answerCbQuery("Hosting service abhi OFF hai.", { show_alert: true });
  }
  const uid = String(ctx.from.id);
  const price = Number(cfg.price || 0);
  const criteria = cfg.billing_criteria || "monthly";
  const session = getSession(ctx);
  const cid = Number(session?.channel?.id || 0);

  const deduction = await deductDualWalletForEntry(
    uid,
    cid,
    price,
    "hosting_purchase",
    `Hosting (${criteriaLabel(criteria)})`
  );
  if (!deduction.ok) {
    return ctx.answerCbQuery(
      `Balance kam hai! Required ₹${price.toFixed(2)}, Total ₹${deduction.balance.total.toFixed(2)}`,
      { show_alert: true }
    );
  }

  let expiresAt = null;
  let lifetimeUnlocked = false;
  if (criteria === "daily") expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  else if (criteria === "monthly") expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  else if (criteria === "lifetime") lifetimeUnlocked = true;

  const prevAccess = await getUserToolAccess(uid, "hosting");
  await upsertUserToolAccess(uid, "hosting", {
    usage_count: Number(prevAccess?.usage_count || 0),
    expires_at: expiresAt,
    lifetime_unlocked: lifetimeUnlocked,
    trial_used: Boolean(prevAccess?.trial_used) || Number(prevAccess?.usage_count || 0) > 0,
    is_trial: false
  });

  await ctx.answerCbQuery("✅ Hosting activated!");
  await ctx.reply(
    `✅ <b>HOSTING ACTIVATED!</b>\n\n` +
    `🌐 Service: <b>Hosting</b> (Limit: 1 Bot)\n` +
    `💰 Paid: <b>₹${price.toFixed(2)}</b> (New Balance: ₹${deduction.balance.total.toFixed(2)})\n` +
    `📅 Plan: <b>${criteriaLabel(criteria)}</b>\n` +
    (expiresAt ? `⏳ Valid Till: <b>${formatDate(expiresAt)}</b>\n\n` : "\n") +
    `<i>Ab neeche <b>➕ Add Bot (Limit: 1)</b> dabakar apna bot host karein.</i>`,
    { parse_mode: "HTML" }
  );
  return showHostingMenu(ctx);
});

async function restoreRunningHostedBots() {
  try {
    const rows = await supabaseTable(
      `zyntra_user_hosted_bots?select=*&status=eq.running&order=id.asc&limit=50`
    ).catch(() => []);
    for (const row of rows || []) {
      const access = await getUserToolAccess(row.telegram_id, "hosting").catch(() => null);
      const cfg = await getToolConfig("hosting").catch(() => null);
      const isPaid = Boolean(cfg?.is_premium && Number(cfg?.price) > 0);
      const expiresAt = access?.expires_at ? new Date(access.expires_at).getTime() : 0;
      const isActive = !isPaid || Boolean(access?.lifetime_unlocked) || expiresAt > Date.now();
      if (!isActive) {
        await stopHostedBotRuntime(row.id, "stopped");
        continue;
      }
      await startHostedBotRuntime(row).catch(() => {});
    }
  } catch (e) {
    console.warn("restoreRunningHostedBots skipped:", e?.message || e);
  }
}

let planExpirySweepRunning = false;
async function processDuePlanExpiries() {
  if (planExpirySweepRunning) return;
  planExpirySweepRunning = true;
  try {
    const nowIso = encodeURIComponent(new Date().toISOString());

    const expiredRows = await supabaseTable(
      `zyntra_tool_access?select=*&and=(expires_at.not.is.null,expires_at.lte.${nowIso})`
    ).catch(() => []);

    for (const row of expiredRows || []) {
      const t = await getToolConfig(row.tool_key).catch(() => null);
      const itemName = t?.tool_name || row.tool_key;
      const isHosting = row.tool_key === "hosting";
      const wasTrial = Boolean(row.is_trial);

      if (isHosting) {
        await stopAllUserHostedBots(row.telegram_id).catch(() => {});
      }

      await supabaseTable(
        `zyntra_tool_access?telegram_id=eq.${encodeURIComponent(row.telegram_id)}&tool_key=eq.${encodeURIComponent(row.tool_key)}`,
        {
          method: "PATCH",
          body: {
            expires_at: null,
            lifetime_unlocked: false,
            is_trial: false,
            trial_used: wasTrial ? true : Boolean(row.trial_used),
            updated_at: new Date().toISOString()
          }
        }
      ).catch(() => {});

      const msgTitle = isHosting && wasTrial
        ? "⚠️ <b>2-Day Free Trial Expired</b>"
        : "⚠️ <b>Hosting Plan Expired</b>";
      const msgBody = isHosting
        ? `${msgTitle}\n\n🌐 Service: <b>Hosting</b>\n📌 Aapka ${wasTrial ? "2-day free trial" : "plan"} expire ho chuka hai aur hosted bot automatically stop kar diya gaya gaya hai.\n\n<i>Dobara chalane ke liye <b>🌐 Hosting</b> mein jakar plan purchase karein.</i>`
        : `⚠️ <b>Monthly Plan Expired</b>\n\n🛠️ Service: <b>${contestHtml(itemName)}</b>\n📌 Aapka plan expire ho chuka hai aur service automatically band kar di gayi hai.\n\n<i>Dobara start karne ke liye <b>🛠️ Tools</b> mein jakar renew karein.</i>`;

      await bot.telegram.sendMessage(row.telegram_id, msgBody, { parse_mode: "HTML" }).catch(() => {});
    }
  } catch (e) {
    console.error("Plan expiry sweep error:", e?.message || e);
  } finally {
    planExpirySweepRunning = false;
  }
}
// ---------------- END HOSTING + BILLING + AUTO-EXPIRY NOTIFICATIONS ----------------


// ---------------- ZYNTRA AI ASSISTANT ----------------
const zyntraAiHistory = new Map(); // uid -> [{ role, content }]

const ZYNTRA_AI_SYSTEM_PROMPT = `You are Zyntra AI, a warm, fast, smart AI assistant inside Zyntra Bot on Telegram.
Formatting rules (VERY IMPORTANT — Telegram HTML safe):
- Use clean, short, well-structured replies.
- Use **bold** for headings and key terms.
- Use clean bullet points (•) instead of long paragraphs.
- NEVER use Markdown headings like "### " or horizontal rules "---" or raw asterisks for bullets.
- NEVER use LaTeX math syntax like $, $$, \\rightarrow, \\text{}, subscripts like H_2O or superscripts like x^2. Write plain readable symbols instead: →, ⇌, H₂O, CO₂, FeSO₄, Ca(OH)₂, ×, ÷, ², ³.
- Mirror the user's language (Hindi in Devanagari, Hinglish in Roman letters, or English).
- Keep answers direct, helpful, and concise.`;

function convertLatexToPlainUnicode(input) {
  let s = String(input || "");
  // Strip $$...$$ and $...$ math delimiters
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, "$1");
  s = s.replace(/\$([^$\n]+?)\$/g, "$1");
  // Common LaTeX arrows and symbols
  const symMap = [
    [/\\rightarrow|\\to\b/g, "→"],
    [/\\leftarrow/g, "←"],
    [/\\leftrightarrow/g, "↔"],
    [/\\rightleftharpoons|\\leftrightharpoons/g, "⇌"],
    [/\\Rightarrow/g, "⇒"],
    [/\\times/g, "×"],
    [/\\div/g, "÷"],
    [/\\pm/g, "±"],
    [/\\neq/g, "≠"],
    [/\\leq|\\le\b/g, "≤"],
    [/\\geq|\\ge\b/g, "≥"],
    [/\\approx/g, "≈"],
    [/\\degree|\^\\circ/g, "°"],
    [/\\Delta/g, "Δ"],
    [/\\pi/g, "π"],
    [/\\theta/g, "θ"],
    [/\\alpha/g, "α"],
    [/\\beta/g, "β"],
    [/\\gamma/g, "γ"],
    [/\\omega/g, "ω"],
    [/\\infty/g, "∞"],
    [/\\sqrt\{([^}]+)\}/g, "√($1)"],
    [/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1/$2)"],
    [/\\(?:text|mathrm|mathbf|mathit|textbf)\{([^}]+)\}/g, "$1"]
  ];
  for (const [re, rep] of symMap) s = s.replace(re, rep);

  // Convert subscripts like _2 or _{2} to Unicode subscript digits
  const subDigits = { "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉", "+": "₊", "-": "₋" };
  s = s.replace(/_\{([0-9+-]+)\}/g, (_, g) => Array.from(g).map(c => subDigits[c] || c).join(""));
  s = s.replace(/([A-Za-z0-9\)\]])_([0-9]+)/g, (_, p, g) => p + Array.from(g).map(c => subDigits[c] || c).join(""));

  // Convert superscripts like ^2 or ^{2} to Unicode superscript digits
  const supDigits = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "+": "⁺", "-": "⁻" };
  s = s.replace(/\^\{([0-9+-]+)\}/g, (_, g) => Array.from(g).map(c => supDigits[c] || c).join(""));
  s = s.replace(/([A-Za-z0-9\)\]])\^([0-9]+)/g, (_, p, g) => p + Array.from(g).map(c => supDigits[c] || c).join(""));

  return s;
}

function formatAiReplyForTelegramHtml(rawText) {
  let text = convertLatexToPlainUnicode(String(rawText || "").trim());
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, "");
  text = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Convert headings ### Title -> <b>Title</b>
  text = text.replace(/^\s{0,3}#{1,6}\s+(.+)$/gm, "<b>$1</b>");
  // Convert **bold** -> <b>bold</b>
  text = text.replace(/\*\*([^*]+?)\*\*/g, "<b>$1</b>");
  // Convert *italic* -> <i>italic</i>
  text = text.replace(/(?<!\n|\s)\*([^*\n]+?)\*/g, "<i>$1</i>");
  text = text.replace(/(^|\s)\*([^*\s][^*\n]*?)\*/g, "$1<i>$2</i>");
  // Convert `code` -> <code>code</code>
  text = text.replace(/`([^`\n]+?)`/g, "<code>$1</code>");
  // Convert markdown bullets * item / - item -> • item
  text = text.replace(/^(\s*)[*-]\s+/gm, "$1• ");
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return text;
}

async function askZyntraAi(uid, prompt) {
  const history = zyntraAiHistory.get(uid) || [];
  const messages = [
    { role: "system", content: ZYNTRA_AI_SYSTEM_PROMPT },
    ...history.slice(-4),
    { role: "user", content: prompt }
  ];

  let replyText = null;

  // 1. Gemini API with 503 auto-retry
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (geminiKey) {
    const geminiModels = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
    const payload = {
      system_instruction: {
        parts: [{ text: ZYNTRA_AI_SYSTEM_PROMPT }]
      },
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 1024
      },
      contents: messages.filter(m => m.role !== "system").map(m => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      }))
    };

    for (const model of geminiModels) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 12000);
          const r = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
            {
              method: "POST",
              signal: ctrl.signal,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload)
            }
          );
          clearTimeout(timer);
          if (r.ok) {
            const j = await r.json();
            const text = j?.candidates?.[0]?.content?.parts?.[0]?.text || null;
            if (text) {
              replyText = text;
              break;
            }
          } else {
            const errBody = await r.text().catch(() => "");
            console.error(`Zyntra AI Gemini (${model}) attempt ${attempt} HTTP ${r.status}:`, errBody.slice(0, 200));
            if (r.status === 503 && attempt === 1) {
              await new Promise(res => setTimeout(res, 1200));
              continue;
            }
          }
        } catch (e) {
          console.error(`Zyntra AI Gemini (${model}) attempt ${attempt} error:`, e?.message || e);
        }
        break;
      }
      if (replyText) break;
    }
  } else {
    console.warn("Zyntra AI: GEMINI_API_KEY env variable is not set.");
  }

  // 2. Fast Groq API fallback (Llama 3)
  const groqKey = (process.env.GROQ_API_KEY || "").trim();
  if (!replyText && groqKey) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${groqKey}`
        },
        body: JSON.stringify({
          model: "llama-3.3-70b-versatile",
          messages,
          temperature: 0.7,
          max_tokens: 1024
        })
      });
      clearTimeout(timer);
      if (r.ok) {
        const j = await r.json();
        replyText = j?.choices?.[0]?.message?.content || null;
      } else {
        const errBody = await r.text().catch(() => "");
        console.error(`Zyntra AI Groq HTTP ${r.status}:`, errBody.slice(0, 200));
      }
    } catch (e) {
      console.error("Zyntra AI Groq error:", e?.message || e);
    }
  }

  // 3. Final fallback: Free Pollinations OpenAI-compatible endpoint
  if (!replyText) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch("https://text.pollinations.ai/openai", {
        method: "POST",
        signal: ctrl.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai", messages })
      });
      clearTimeout(timer);
      if (r.ok) {
        const j = await r.json();
        replyText = j?.choices?.[0]?.message?.content || null;
      }
    } catch (e) {
      console.error("Zyntra AI Pollinations POST error:", e?.message || e);
    }
  }

  if (replyText) {
    history.push({ role: "user", content: prompt });
    history.push({ role: "assistant", content: replyText });
    zyntraAiHistory.set(uid, history.slice(-6));
  }
  return replyText;
}


async function askZyntraAiMedia(uid, promptText, mediaBuffer, mimeType) {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!geminiKey) {
    console.warn("Zyntra AI Media: GEMINI_API_KEY env variable is not set.");
    return null;
  }

  const base64Data = mediaBuffer.toString("base64");
  const geminiModels = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
  const payload = {
    system_instruction: {
      parts: [{ text: ZYNTRA_AI_SYSTEM_PROMPT }]
    },
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 1024
    },
    contents: [{
      role: "user",
      parts: [
        { inline_data: { mime_type: mimeType, data: base64Data } },
        { text: promptText || "Is image/video ko dhyan se dekhein aur iske sawal/content ko clearly samjhayein aur solve karein." }
      ]
    }]
  };

  for (const model of geminiModels) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 25000);
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: "POST",
            signal: ctrl.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          }
        );
        clearTimeout(timer);
        if (r.ok) {
          const j = await r.json();
          const text = j?.candidates?.[0]?.content?.parts?.[0]?.text || null;
          if (text) {
            const history = zyntraAiHistory.get(uid) || [];
            history.push({ role: "user", content: `[Sent ${mimeType}] ${promptText}` });
            history.push({ role: "assistant", content: text });
            zyntraAiHistory.set(uid, history.slice(-6));
            return text;
          }
        } else {
          const errBody = await r.text().catch(() => "");
          console.error(`Zyntra AI Media (${model}) attempt ${attempt} HTTP ${r.status}:`, errBody.slice(0, 200));
          if (r.status === 503 && attempt === 1) {
            await new Promise(res => setTimeout(res, 1200));
            continue;
          }
        }
      } catch (e) {
        console.error(`Zyntra AI Media (${model}) attempt ${attempt} error:`, e?.message || e);
      }
      break;
    }
  }
  return null;
}

async function processZyntraAiMedia(ctx, session, fileId, mimeType, captionText, fileSizeBytes = 0) {
  const uid = String(ctx.from.id);
  if (fileSizeBytes && fileSizeBytes > 15 * 1024 * 1024) {
    await ctx.reply("⚠️ File 15MB se badi hai. Kripya chhota video (15MB se kam) ya clear screenshot bhejein.");
    return true;
  }

  ctx.sendChatAction("typing").catch(() => {});
  try {
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const resp = await fetch(fileLink.href);
    if (!resp.ok) throw new Error("MEDIA_DOWNLOAD_FAILED");
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (buffer.length > 15 * 1024 * 1024) {
      await ctx.reply("⚠️ File 15MB se badi hai. Kripya chhota video ya image bhejein.");
      return true;
    }

    const answer = await askZyntraAiMedia(uid, captionText, buffer, mimeType);
    if (!answer) {
      await ctx.reply("⚠️ Abhi AI server busy hai ya ye media read nahi ho paaya. Thodi der baad dobara try karein.");
      return true;
    }

    const cleanText = convertLatexToPlainUnicode(answer)
      .replace(/^\s*[-*_]{3,}\s*$/gm, "")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/\*\*/g, "")
      .replace(/^(\s*)[*-]\s+/gm, "$1• ")
      .trim();

    const formattedHtml = formatAiReplyForTelegramHtml(safeSlice(answer, 3700));
    const aiMarkup = Markup.inlineKeyboard([
      [Markup.button.callback("🗑️ Clear Chat", "zyntra_ai_clear"), Markup.button.callback("❌ Exit AI", "zyntra_ai_exit")]
    ]);

    await ctx.reply(`🤖 <b>Zyntra AI</b>\n\n${formattedHtml}`, {
      parse_mode: "HTML",
      ...aiMarkup
    }).catch(async () => {
      await ctx.reply(`🤖 Zyntra AI\n\n${safeSlice(cleanText, 3700)}`, aiMarkup);
    });
  } catch (e) {
    console.error("processZyntraAiMedia error:", e?.message || e);
    await ctx.reply("❌ Image/Video read karne mein dikkat aayi. Kripya clear photo ya chhota video bhejein.");
  }
  return true;
}

async function processZyntraAiChat(ctx, session, text) {
  const uid = String(ctx.from.id);
  const key = cleanButton(text);
  const menuKeys = [...Object.values(BUTTONS.user), ...Object.values(BUTTONS.owner), ...Object.values(BUTTONS.admin), "Admin Panel", "Owner Panel", "Back to User Dashboard"].map(cleanButton);
  if (key !== "Zyntra AI" && menuKeys.includes(key)) {
    if (session.channel) setSession(ctx, { action: "active_channel", channel: session.channel, admin: Boolean(session.admin) });
    else sessions.delete(uid);
    return false;
  }

  // Check if user wants a generated IMAGE (Question sheet, Logo, Poster, Art, etc.)
  const isImageRequest =
    /\b(photo|image|pic|picture|wallpaper|logo|drawing|poster|art|tasveer|diagram|chart|infographic|icon|banner)\b/i.test(text) &&
    (/\b(generate|create|make|banao|draw|do|de|show|dikhao|send|bhejo|ka|ki|ke|design)\b/i.test(text) || /\b(photo|logo)\b/i.test(text));

  if (isImageRequest) {
    const wantsQuestionCard = /\b(question|questions|mcq|mcqs|pyq|notes|formula|formulas|sheet|worksheet|exam|test|iska|uska|in)\b/i.test(text);
    const history = zyntraAiHistory.get(uid) || [];
    const lastAssistantMsg = [...history].reverse().find(m => m.role === "assistant")?.content || "";

    ctx.sendChatAction("upload_photo").catch(() => {});

    if (wantsQuestionCard && lastAssistantMsg) {
      const cleanSheetText = convertLatexToPlainUnicode(lastAssistantMsg)
        .replace(/^\s*[-*_]{3,}\s*$/gm, "")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/\*\*/g, "")
        .replace(/^(\s*)[*-]\s+/gm, "$1• ")
        .trim();

      const lines = cleanSheetText.split("\n").map(l => l.trim()).filter(Boolean);
      const wrappedLines = [];
      const maxCharsPerLine = 52;
      for (const line of lines.slice(0, 32)) {
        const words = line.split(/\s+/);
        let cur = "";
        for (const w of words) {
          const next = cur ? `${cur} ${w}` : w;
          if (next.length > maxCharsPerLine) {
            if (cur) wrappedLines.push(cur);
            cur = w.slice(0, maxCharsPerLine);
          } else {
            cur = next;
          }
        }
        if (cur) wrappedLines.push(cur);
        if (wrappedLines.length >= 28) break;
      }

      const width = 1080;
      const lineHeight = 36;
      const headerHeight = 126;
      const footerHeight = 72;
      const height = Math.max(680, headerHeight + wrappedLines.length * lineHeight + footerHeight);

      const escapeSvg = s => String(s).replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
      }[c]));

      const tspans = wrappedLines.map((l, i) => {
        const y = headerHeight + i * lineHeight;
        const isQ = /^(Q\d*[:.]|•\s*(?:Real|Quadratic|Arithmetic|Coordinate|Trigonometry|Circles|Probability))/i.test(l);
        const fill = isQ ? "#fde68a" : "#e2e8f0";
        const weight = isQ ? "700" : "400";
        return `<text x="56" y="${y}" fill="${fill}" font-size="24" font-weight="${weight}" font-family="DejaVu Sans, Arial, sans-serif">${escapeSvg(l)}</text>`;
      }).join("\n");

      const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bg)"/>
  <rect x="28" y="28" width="${width - 56}" height="${height - 56}" rx="24" fill="none" stroke="#334155" stroke-width="2"/>
  <text x="56" y="82" fill="#38bdf8" font-size="34" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">Zyntra AI — Question Sheet</text>
  <line x1="56" y1="100" x2="${width - 56}" y2="100" stroke="#334155" stroke-width="2"/>
  ${tspans}
  <text x="56" y="${height - 34}" fill="#94a3b8" font-size="20" font-family="DejaVu Sans, Arial, sans-serif">Generated by Zyntra Bot • Study Card</text>
</svg>`;

      try {
        const pngBuf = await sharp(Buffer.from(svg)).png().toBuffer();
        const sent = await sendImageWithFallback(ctx, pngBuf, "📝 Question Sheet Image (Zyntra AI)");
        if (sent) return true;
      } catch (e) {
        console.error("Question sheet image render failed:", e?.message || e);
      }
    }

    const isLogoRequest = /\b(logo|icon|emblem|brand|badge)\b/i.test(text);
    const visualPrompt = isLogoRequest
      ? `Minimalist modern vector logo design, clean geometric icon on solid dark background, sharp edges, high contrast: ${safeSlice(text, 180)}`
      : text;

    const imgBuf = await fetchPollinationsImageBuffer(visualPrompt, 1024, 1024);
    if (imgBuf) {
      const sent = await sendImageWithFallback(ctx, imgBuf, `🎨 Generated by Zyntra AI\nPrompt: ${safeSlice(text, 150)}`);
      if (sent) return true;
    }

    const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(visualPrompt)}?width=1024&height=1024&nologo=true`;
    const sentFallback = await sendImageWithFallback(ctx, fallbackUrl, `🎨 Generated by Zyntra AI\nPrompt: ${safeSlice(text, 150)}`);
    if (sentFallback) return true;

    const logoLabel = String(text.replace(/\b(logo|icon|emblem|brand|badge|photo|image|banao|generate|create|make|design)\b/gi, "").trim() || "ZYNTRA")
      .slice(0, 26).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
    const fallbackSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="lg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1d4ed8"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" rx="120" fill="url(#lg)"/>
  <circle cx="512" cy="430" r="190" fill="none" stroke="#38bdf8" stroke-width="18"/>
  <text x="512" y="468" text-anchor="middle" fill="#ffffff" font-size="120" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">Z</text>
  <text x="512" y="720" text-anchor="middle" fill="#e2e8f0" font-size="52" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${logoLabel}</text>
  <text x="512" y="790" text-anchor="middle" fill="#93c5fd" font-size="28" font-family="DejaVu Sans, Arial, sans-serif">Zyntra AI Brand Card</text>
</svg>`;
    try {
      const fbPng = await sharp(Buffer.from(fallbackSvg)).png().toBuffer();
      const sentCard = await sendImageWithFallback(ctx, fbPng, `🎨 Zyntra AI Card (Fallback)\nPrompt: ${safeSlice(text, 150)}`);
      if (sentCard) return true;
    } catch (_) {}
    await ctx.reply("⚠️ Abhi image server busy hai. Thodi der baad dobara try karein.");
    return true;
  }

  // Check if user wants a downloadable TXT / MD / CSV file
  const wantsFile = /\b(pdf|txt|doc|file|zip|download)\b/i.test(text) && /\b(bana|banao|de|do|send|give|generate|create|export|download)\b/i.test(text);

  ctx.sendChatAction(wantsFile ? "upload_document" : "typing").catch(() => {});
  const answer = await askZyntraAi(uid, text);
  if (!answer) {
    await ctx.reply("⚠️ Abhi AI server busy hai. Thodi der baad dobara try karein.");
    return true;
  }

  const cleanText = convertLatexToPlainUnicode(answer)
    .replace(/^\s*[-*_]{3,}\s*$/gm, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*/g, "")
    .replace(/^(\s*)[*-]\s+/gm, "$1• ")
    .trim();

  if (wantsFile) {
    const fname = `zyntra_ai_${Date.now()}.txt`;
    await ctx.replyWithDocument(
      { source: Buffer.from(cleanText, "utf8"), filename: fname },
      { caption: `📄 <b>Zyntra AI File Ready</b>\n(${fname})`, parse_mode: "HTML" }
    ).catch(async () => {
      await ctx.reply(`📄 ${fname}\n\n${safeSlice(cleanText, 3700)}`);
    });
    return true;
  }

  const formattedHtml = formatAiReplyForTelegramHtml(safeSlice(answer, 3700));
  const aiMarkup = Markup.inlineKeyboard([
    [Markup.button.callback("🗑️ Clear Chat", "zyntra_ai_clear"), Markup.button.callback("❌ Exit AI", "zyntra_ai_exit")]
  ]);

  await ctx.reply(`🤖 <b>Zyntra AI</b>\n\n${formattedHtml}`, {
    parse_mode: "HTML",
    ...aiMarkup
  }).catch(async () => {
    await ctx.reply(`🤖 Zyntra AI\n\n${safeSlice(cleanText, 3700)}`, aiMarkup);
  });
  return true;
}

bot.action("zyntra_ai_clear", async ctx => {
  zyntraAiHistory.delete(String(ctx.from.id));
  await ctx.answerCbQuery("Chat history clear ho gayi!");
});
bot.action("zyntra_ai_exit", async ctx => {
  const s = getSession(ctx);
  if (s?.channel) setSession(ctx, { action: "active_channel", channel: s.channel, admin: Boolean(s.admin) });
  else sessions.delete(String(ctx.from.id));
  await ctx.answerCbQuery("Zyntra AI band ho gaya.");
  return ctx.reply("👋 Zyntra AI chat band ho gaya. Dashboard se koi bhi option choose karein.");
});
// ---------------- END ZYNTRA AI ASSISTANT ----------------



// ---------------- REFER & EARN SYSTEM (₹2 🟡 BOTH USERS ON ₹5+ FIRST DEPOSIT) ----------------
const REFER_REWARD_AMOUNT = 2.00;
const REFER_MIN_DEPOSIT = 5.00;

async function ensureReferralCode(telegramId) {
  const uid = String(telegramId);
  const existing = await supabaseTable(`zyntra_referrals?select=id&referrer_id=eq.${encodeURIComponent(uid)}&limit=1`).catch(() => null);
  return uid; // Deterministic numeric ID based referral code: ref_<telegram_id>
}

async function getReferralStats(telegramId) {
  const uid = String(telegramId);
  const rows = await supabaseTable(
    `zyntra_referrals?select=*&referrer_id=eq.${encodeURIComponent(uid)}&order=created_at.desc`
  ).catch(() => []);
  const total = (rows || []).length;
  const rewarded = (rows || []).filter(r => r.status === 'rewarded').length;
  const pending = (rows || []).filter(r => r.status === 'pending').length;
  const earned = rewarded * REFER_REWARD_AMOUNT;
  return { total, rewarded, pending, earned, rows: rows || [] };
}

async function registerReferralInvite(ctx, referrerIdRaw) {
  const invitedId = String(ctx.from.id);
  const referrerId = String(referrerIdRaw || '').trim();
  if (!/^\d{5,20}$/.test(referrerId)) return;
  if (invitedId === referrerId) {
    return ctx.reply('⚠️ Aap apne khud ke referral link se join nahi kar sakte.');
  }

  try {
    // Check if invited user already exists in referrals table (one-time lifetime invite)
    const existingRef = await supabaseTable(
      `zyntra_referrals?select=id,status&referred_id=eq.${encodeURIComponent(invitedId)}&limit=1`
    ).catch(() => []);
    if (existingRef && existingRef.length > 0) {
      return; // Already referred earlier — no duplicate/fake refers
    }

    // 1. Block ALL existing bot users (even if they never deposited before)
    const existingBotUser = await supabaseTable(
      `zyntra_bot_users?select=telegram_id&telegram_id=eq.${encodeURIComponent(invitedId)}&limit=1`
    ).catch(() => []);
    if (existingBotUser && existingBotUser.length > 0) {
      await ctx.reply('⚠️ Aap pehle se is bot ke registered user hain. Sirf naye users hi referral link se join kar sakte hain.');
      return;
    }

    // 2. Check if invited user is an OLD user who already deposited before
    const priorDeposits = await supabaseTable(
      `zyntra_deposit_requests?select=id&telegram_id=eq.${encodeURIComponent(invitedId)}&status=eq.approved&limit=1`
    ).catch(() => []);
    if (priorDeposits && priorDeposits.length > 0) {
      return; // Already an existing depositing user
    }

    // Store pending referral (Reward will be credited ONLY after ₹5+ first deposit approval)
    await supabaseTable('zyntra_referrals', {
      method: 'POST',
      body: [{
        referrer_id: referrerId,
        referred_id: invitedId,
        referred_username: ctx.from.username ? `@${ctx.from.username}` : null,
        referred_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'User',
        status: 'pending',
        reward_amount: REFER_REWARD_AMOUNT,
        min_deposit: REFER_MIN_DEPOSIT
      }]
    });

    await bot.telegram.sendMessage(
      referrerId,
      `👥 <b>NEW REFERRAL JOINED!</b>\n\n` +
      `👤 User: <b>${contestHtml([ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'New User')}</b>\n` +
      `⏳ Status: <b>Pending First Deposit (₹${REFER_MIN_DEPOSIT.toFixed(0)}+)</b>\n\n` +
      `<i>Jaise hi aapka dost kam se kam ₹${REFER_MIN_DEPOSIT.toFixed(0)} ka first deposit karega, aap dono ko 🟡 ₹${REFER_REWARD_AMOUNT.toFixed(0)} mil jayega!</i>`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    // Send Mini App Web Device Verification button to the invited user
    const verifyUrl = `${APP_URL}/verify-device?uid=${encodeURIComponent(invitedId)}&ref=${encodeURIComponent(referrerId)}`;
    await ctx.reply(
      `🛡️ <b>DEVICE VERIFICATION REQUIRED</b>\n\n` +
      `Aap ek referral link se join hue hain. Anti-fake security check ke liye apna device verify karein.\n\n` +
      `<i>Device verify + ₹5 first deposit ke baad aapko aur aapke friend dono ko 🟡 ₹2 bonus milega.</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.webApp('🛡️ Verify Device (Mini App)', verifyUrl)]
        ])
      }
    ).catch(() => {});
  } catch (e) {
    console.warn('Referral register skipped:', e?.message || e);
  }
}

async function processReferralRewardOnDeposit(referredTelegramId, depositAmount, channelId) {
  try {
    const invitedId = String(referredTelegramId);
    const amount = Number(depositAmount || 0);
    if (amount < REFER_MIN_DEPOSIT) return false;

    const rows = await supabaseTable(
      `zyntra_referrals?select=*&referred_id=eq.${encodeURIComponent(invitedId)}&status=eq.pending&limit=1`
    ).catch(() => []);
    const ref = rows?.[0];
    if (!ref) return false;

    // Anti-fake security: check self-referral AND require Mini App device verification
    if (String(ref.referrer_id) === invitedId) return false;
    if (!ref.device_verified) {
      const verifyUrl = `${APP_URL}/verify-device?uid=${encodeURIComponent(invitedId)}&ref=${encodeURIComponent(ref.referrer_id)}`;
      await bot.telegram.sendMessage(
        invitedId,
        `⚠️ <b>Referral Bonus Pending!</b>\n\nAapka ₹${amount.toFixed(2)} deposit approve ho gaya hai, lekin <b>Device Verification</b> baki hai.\nNeeche button se device verify karein:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.webApp('🛡️ Verify Device Now', verifyUrl)]])
        }
      ).catch(() => {});
      return false;
    }

    // Atomically mark referral as rewarded so it can never trigger twice
    const updated = await supabaseTable(
      `zyntra_referrals?id=eq.${ref.id}&status=eq.pending`,
      {
        method: 'PATCH',
        body: {
          status: 'rewarded',
          deposit_amount: amount,
          rewarded_at: new Date().toISOString()
        }
      }
    );
    if (!updated?.length) return false;

    const cid = Number(channelId) || 0;
    // Credit ₹2 🟡 Deposit Wallet to REFERRER
    await supabaseTable('zyntra_wallet_ledger', {
      method: 'POST',
      body: [{
        telegram_id: String(ref.referrer_id),
        channel_id: cid,
        entry_type: 'referral_bonus',
        amount: REFER_REWARD_AMOUNT,
        note: `Referral Bonus (Invited ${invitedId} deposited ₹${amount.toFixed(2)}) (🟡 Deposit)`,
        wallet_type: 'deposit'
      }]
    });

    // Credit ₹2 🟡 Deposit Wallet to REFERRED USER (Invited User)
    await supabaseTable('zyntra_wallet_ledger', {
      method: 'POST',
      body: [{
        telegram_id: invitedId,
        channel_id: cid,
        entry_type: 'referral_bonus',
        amount: REFER_REWARD_AMOUNT,
        note: `Welcome Referral Bonus on ₹${amount.toFixed(2)} First Deposit (🟡 Deposit)`,
        wallet_type: 'deposit'
      }]
    });

    await bot.telegram.sendMessage(
      ref.referrer_id,
      `🎉 <b>REFERRAL BONUS CREDITED!</b>\n\n` +
      `Aapke invited dost ne ₹${amount.toFixed(2)} ka first deposit complete kar liya hai!\n` +
      `🟡 <b>₹${REFER_REWARD_AMOUNT.toFixed(2)}</b> aapke <b>Deposit Wallet</b> mein credit kar diya gaya hai!`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    await bot.telegram.sendMessage(
      invitedId,
      `🎁 <b>REFERRAL WELCOME BONUS!</b>\n\n` +
      `Aapke ₹${amount.toFixed(2)} first deposit par aapko aur aapke friend dono ko 🟡 <b>₹${REFER_REWARD_AMOUNT.toFixed(2)}</b> Deposit Wallet bonus mil gaya hai!`,
      { parse_mode: 'HTML' }
    ).catch(() => {});

    return true;
  } catch (e) {
    console.error('Referral reward error:', e?.message || e);
    return false;
  }
}

async function showReferMenu(ctx) {
  const uid = String(ctx.from.id);
  const referLink = `https://t.me/${BOT_USERNAME}?start=ref_${uid}`;
  const stats = await getReferralStats(uid);

  const shareText = encodeURIComponent(
    `🎁 Join ${BOT_NAME} & earn ₹2 bonus on your first ₹5 deposit!\nPlay live Ludo & Arrow battles & win real cash.\n\nJoin now: ${referLink}`
  );

  const msg =
    `🎁 <b>REFER & EARN SYSTEM</b>\n\n` +
    `🔗 <b>Aapka Unique Invite Link:</b>\n` +
    `<code>${referLink}</code>\n\n` +
    `📊 <b>Aapke Referral Stats:</b>\n` +
    `👥 Total Invited: <b>${stats.total}</b>\n` +
    `✅ Rewarded: <b>${stats.rewarded}</b>\n` +
    `⏳ Pending Deposit: <b>${stats.pending}</b>\n` +
    `🟡 Total Earned: <b>₹${stats.earned.toFixed(2)}</b>\n\n` +
    `🛡️ <b>Security:</b> Anti-fake device & unique user verification active. Duplicate ya self-refer par reward nahi milega.\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `📌 <b>Invited user ₹5 ka deposit karega tabhi dono refer users ko ₹2🟡 milega.</b>`;

  return ctx.reply(msg, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [Markup.button.url('📤 Share Invite Link', `https://t.me/share/url?url=${encodeURIComponent(referLink)}&text=${shareText}`)]
    ])
  });
}
// ---------------- END REFER & EARN SYSTEM ----------------


bot.action(/^scanner_cfg:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) return ctx.answerCbQuery('Owner only',{show_alert:true});
  const channels = await loadOwnerChannels(); const channel = channels.find(c=>String(c.id)===ctx.match[1]);
  if (!channel) return ctx.answerCbQuery('Channel not found',{show_alert:true});
  setSession(ctx,{action:'scanner_upload_qr',channel});
  await ctx.answerCbQuery();
  return ctx.reply(`📢 ${channel.channel_name}\n\nAb UPI scanner QR image upload karein. Cancel: /cancel`);
});
bot.action(/^dep_approve:(\d+)$/, async ctx => {
  try {
    const rows=await supabaseTable(`zyntra_deposit_requests?select=*&id=eq.${ctx.match[1]}&limit=1`); const r=rows[0];
    if(!r) return ctx.answerCbQuery('Request nahi mili',{show_alert:true});
    if(!(await isChannelPaymentAdmin(ctx.from.id,r.channel_id))) return ctx.answerCbQuery('Is channel ke admin nahi hain',{show_alert:true});
    if(r.status!=='pending') { await ctx.editMessageReplyMarkup({inline_keyboard:[]}).catch(()=>{}); return ctx.answerCbQuery(r.status==='approved'?'ALREADY APPROVED':'ALREADY REJECTED',{show_alert:true}); }
    setSession(ctx,{action:'deposit_approve_confirm',request:r,review_chat_id:ctx.chat.id,review_message_id:ctx.callbackQuery.message.message_id});
    await ctx.answerCbQuery(); return ctx.reply(`Bank/UPI transaction verify karne ke baad exact CONFIRM ${r.id} bhejein. Amount ₹${Number(r.amount).toFixed(2)} hai. Cancel: /cancel`);
  } catch(e){console.error(e);return ctx.answerCbQuery('Database error',{show_alert:true});}
});
bot.action(/^dep_reject:(\d+)$/, async ctx => {
  try { const rows=await supabaseTable(`zyntra_deposit_requests?select=*&id=eq.${ctx.match[1]}&limit=1`); const r=rows[0]; if(!r)return ctx.answerCbQuery('Not found',{show_alert:true}); if(!(await isChannelPaymentAdmin(ctx.from.id,r.channel_id)))return ctx.answerCbQuery('Not authorized',{show_alert:true}); if(r.status!=='pending'){await ctx.editMessageReplyMarkup({inline_keyboard:[]}).catch(()=>{});return ctx.answerCbQuery(r.status==='approved'?'ALREADY APPROVED':'ALREADY REJECTED',{show_alert:true});} setSession(ctx,{action:'deposit_reject_reason',request:r,review_chat_id:ctx.chat.id,review_message_id:ctx.callbackQuery.message.message_id}); await ctx.answerCbQuery(); return ctx.reply(`Request #${r.id} reject karne ka reason bhejein:`); } catch(e){console.error(e);return ctx.answerCbQuery('Error',{show_alert:true});}
});
// ---------------- END DEPOSIT MODULE ----------------


// Channel-admin-only promo callbacks.
bot.action("promo_create",async ctx=>{const s=getSession(ctx);return beginPromoCreation(ctx,s?.channel);});
bot.action("promo_list",async ctx=>{
  const s=getSession(ctx);
  if(!s?.channel) return ctx.answerCbQuery("Channel session expire ho gaya.",{show_alert:true});
  try{return await showChannelPromos(ctx,s.channel);}
  catch(e){console.error("Promo list:",e);return ctx.answerCbQuery("Promo list load nahi hui.",{show_alert:true});}
});
bot.action("promo_back",async ctx=>{
  const s=getSession(ctx);
  if(!s?.channel) return ctx.answerCbQuery("Channel session expire ho gaya.",{show_alert:true});
  await ctx.answerCbQuery();
  setSession(ctx,{action:"active_channel",channel:s.channel,admin:true});
  return ctx.reply(`🛡️ ADMIN PANEL`,channelAdminKeyboard());
});
bot.action(/^promo_mode:(timer|scheduled)$/,async ctx=>{
  const s=getSession(ctx);
  if(!s||s.action!=="promo_mode"||!(await ensurePromoAdmin(ctx,s.channel))) return ctx.answerCbQuery("Permission/session error.",{show_alert:true});
  await ctx.answerCbQuery();
  if(ctx.match[1]==="timer"){
    setSession(ctx,{...s,action:"promo_duration"});
    return ctx.reply("⏳ Promo kitni der tak active rahega? Hours aur minutes bhejein.\nExamples: 2 hours 30 minutes / 2h 30m / 45 minutes\nMaximum: 365 days");
  }
  setSession(ctx,{...s,action:"promo_start"});
  return ctx.reply("📅 Promo start date/time bhejein (India time). Format: YYYY-MM-DD HH:mm ya YYYY-MM-DD hh:mm AM/PM\nExample: 2026-12-20 18:30");
});
bot.action(/^promo_disable:(\d+)$/,async ctx=>{
  const s=getSession(ctx),id=Number(ctx.match[1]);
  if(!s?.channel||!(await ensurePromoAdmin(ctx,s.channel))) return ctx.answerCbQuery("Permission nahi hai.",{show_alert:true});
  try{
    await supabaseTable(`zyntra_channel_promos?id=eq.${id}&status=eq.active`,{method:"PATCH",body:{status:"inactive",updated_at:new Date().toISOString()}});
    await ctx.answerCbQuery("Promo stopped");
    return showChannelPromos(ctx,s.channel);
  }catch(e){console.error("Promo disable:",e);return ctx.answerCbQuery("Promo stop nahi hua.",{show_alert:true});}
});
bot.action(/^promo_edit:(\d+)$/,async ctx=>{
  const s=getSession(ctx),id=Number(ctx.match[1]);
  if(!s?.channel||!(await ensurePromoAdmin(ctx,s.channel))) return ctx.answerCbQuery("Permission nahi hai.",{show_alert:true});
  const rows=await supabaseTable(`zyntra_channel_promos?select=id,reward_amount,max_redemptions,redeemed_count&id=eq.${id}&status=eq.active&limit=1`);
  const p=rows?.[0];
  if(!p) return ctx.answerCbQuery("Promo available nahi hai.",{show_alert:true});
  await ctx.answerCbQuery();
  setSession(ctx,{action:"promo_edit_reward",channel:s.channel,admin:true,promoId:id,redeemedCount:Number(p.redeemed_count||0)});
  return ctx.reply(`Current reward ₹${Number(p.reward_amount).toFixed(2)}. Naya reward amount ₹ mein bhejein:`);
});

// ---------------- OWNER MANAGEMENT MODULE CALLBACKS ----------------
async function ownerOnlyCallback(ctx) {
  if (!isOwner(ctx)) { await ctx.answerCbQuery("Owner only", { show_alert: true }); return false; }
  return true;
}

bot.action(/^owner_give_win_ch:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  const channel = (await loadOwnerChannels()).find(c => String(c.id) === String(ctx.match[1]));
  if (!channel) return ctx.answerCbQuery("Channel nahi mila.", { show_alert: true });
  await ctx.answerCbQuery();
  setSession(ctx, { action: "owner_give_win_user", channel });
  return ctx.reply(`🟢 Channel: ${channel.channel_name}\n\nJis user ko 🟢 Winning ₹ bhejna hai uska **Telegram numeric ID** bhejein:\n\nCancel: /cancel`);
});

bot.action("owner_delete_menu", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  return showOwnerDeleteData(ctx);
});
bot.action("owner_delete_back", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  return ctx.reply("👑 Owner Panel", ownerKeyboard());
});
bot.action("owner_delete_channel_list", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerDeleteChannelList(ctx); }
  catch (e) { console.error("Delete channel list:", e); return ctx.reply("Channel list load nahi hui.", ownerKeyboard()); }
});
bot.action("owner_delete_all_confirm", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  return ctx.reply("🚨 FINAL WARNING\n\nAll channels ka ZYNTRA data permanently delete hoga. Channel connections/configuration remain rahengi. This cannot be undone.\n\nConfirm karne ke liye neeche button dabayein.", Markup.inlineKeyboard([
    [Markup.button.callback("🗑️ YES, DELETE ALL DATA", "owner_delete_all_execute")],
    [Markup.button.callback("❌ Cancel", "owner_delete_menu")]
  ]));
});
bot.action("owner_delete_all_execute", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery("Deleting data…");
  try {
    const result = await supabaseRpc("zyntra_clear_all_bot_data");
    if (!result?.ok) throw new Error(result?.message || "DELETE_FAILED");
    ownerSettingsCache.maintenance_mode = false;
    return ctx.reply(`✅ All bot data cleared.\nChannels preserved: Yes\nTables processed: ${result.tables_processed || 0}`, ownerKeyboard());
  } catch (e) { console.error("Clear all bot data:", e); return ctx.reply("❌ Data clear nahi hua. SQL migration aur database error check karein.", ownerKeyboard()); }
});
bot.action(/^owner_delete_channel_confirm:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  const channels = await loadOwnerChannels();
  const channel = channels.find(c => String(c.id) === String(ctx.match[1]));
  if (!channel) return ctx.reply("Channel nahi mila ya ab connected nahi hai.", ownerKeyboard());
  return ctx.reply(`🚨 FINAL WARNING\n\nChannel: ${channel.channel_name}\nIs channel ka saara related ZYNTRA data delete hoga. Channel connection/configuration aur doosre channels ka data safe rahega. This cannot be undone.`, Markup.inlineKeyboard([
    [Markup.button.callback("🗑️ DELETE THIS CHANNEL DATA", `owner_delete_channel_execute:${channel.id}`)],
    [Markup.button.callback("❌ Cancel", "owner_delete_channel_list")]
  ]));
});
bot.action(/^owner_delete_channel_execute:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery("Deleting channel data…");
  try {
    const channelId = Number(ctx.match[1]);
    const result = await supabaseRpc("zyntra_delete_channel_data", { p_channel_id: channelId });
    if (!result?.ok) throw new Error(result?.message || "DELETE_FAILED");
    return ctx.reply(`✅ Selected channel data cleared.\nChannel ID: ${channelId}\nChannel connection preserved: Yes\nOther channels affected: No`, ownerKeyboard());
  } catch (e) { console.error("Delete channel data:", e); return ctx.reply("❌ Channel data clear nahi hua. SQL migration aur database error check karein.", ownerKeyboard()); }
});

bot.action(/^owner_users:(\d+)$/, async ctx => {
  if (!isOwner(ctx) && !(await isChannelPaymentAdmin(ctx.from.id).catch(() => false))) {
    return ctx.answerCbQuery("Admin only", { show_alert: true });
  }
  await ctx.answerCbQuery();
  try { return await showOwnerUsers(ctx, Number(ctx.match[1])); }
  catch (e) { console.error("Owner users:", e); return ctx.reply("User list load nahi hui. SQL migration check karein.", ownerKeyboard()); }
});
bot.action(/^owner_user:(\d+)$/, async ctx => {
  if (!isOwner(ctx) && !(await isChannelPaymentAdmin(ctx.from.id).catch(() => false))) {
    return ctx.answerCbQuery("Admin only", { show_alert: true });
  }
  await ctx.answerCbQuery();
  try { return await showOwnerUserDetail(ctx, ctx.match[1]); }
  catch (e) { console.error("Owner user detail:", e); return ctx.reply("User details load nahi hui.", ownerKeyboard()); }
});
bot.action(/^owner_payments:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerPayments(ctx, Number(ctx.match[1])); }
  catch (e) { console.error("Owner payments:", e); return ctx.reply("Payment records load nahi hue.", ownerKeyboard()); }
});
bot.action(/^owner_payment:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerPaymentDetail(ctx, ctx.match[1]); }
  catch (e) { console.error("Owner payment detail:", e); return ctx.reply("Payment detail load nahi hui.", ownerKeyboard()); }
});
bot.action(/^owner_broadcasts:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerBroadcasts(ctx, Number(ctx.match[1])); }
  catch (e) { console.error("Owner broadcasts:", e); return ctx.reply("Broadcast history load nahi hui.", ownerKeyboard()); }
});
bot.action(/^owner_broadcast:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerBroadcastDetail(ctx, ctx.match[1]); }
  catch (e) { console.error("Owner broadcast detail:", e); return ctx.reply("Broadcast detail load nahi hui.", ownerKeyboard()); }
});
bot.action(/^owner_logs:(\d+)$/, async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerActivityLogs(ctx, Number(ctx.match[1])); }
  catch (e) { console.error("Owner logs:", e); return ctx.reply("Activity logs load nahi hue.", ownerKeyboard()); }
});
bot.action("owner_reports", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerReports(ctx); }
  catch (e) { console.error("Owner reports:", e); return ctx.reply("Reports load nahi hui.", ownerKeyboard()); }
});
bot.action("owner_settings", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  await ctx.answerCbQuery();
  try { return await showOwnerSettings(ctx); }
  catch (e) { console.error("Owner settings:", e); return ctx.reply("Settings load nahi hui.", ownerKeyboard()); }
});
bot.action("owner_maintenance_toggle", async ctx => {
  if (!(await ownerOnlyCallback(ctx))) return;
  try {
    const next = !ownerSettingsCache.maintenance_mode;
    await setOwnerSetting("maintenance_mode", next);
    ownerSettingsCache.maintenance_mode = next;
    await ctx.answerCbQuery(next ? "Maintenance ON" : "Maintenance OFF");
    return showOwnerSettings(ctx);
  } catch (e) {
    console.error("Maintenance toggle:", e);
    return ctx.answerCbQuery("Setting save nahi hui", { show_alert: true });
  }
});
// ---------------- END OWNER MANAGEMENT MODULE CALLBACKS ----------------

// ---------------- FREE CHANNEL CONTEST MODULE ----------------
const contestHtml = value => escapeAnnouncementHtml(String(value ?? ""));
async function contestChannelLink(channel) {
  if (channel?.channel_link) return channel.channel_link;
  if (channel?.channel_username) return `https://t.me/${String(channel.channel_username).replace(/^@/, '')}`;
  try {
    const chat = await bot.telegram.getChat(channel.channel_id);
    if (chat?.username) return `https://t.me/${chat.username}`;
    // For private channels, ask Telegram for a join link. The bot needs
    // invite-users permission in that channel for this fallback.
    const invite = await bot.telegram.createChatInviteLink(channel.channel_id, {
      name: `Contest ${channel.channel_name || channel.id}`
    });
    return invite?.invite_link || '';
  } catch (error) {
    console.error('Contest channel link:', error?.description || error?.message || error);
    return '';
  }
}
const contestBotLink = payload => `https://t.me/${BOT_USERNAME}?start=${payload}`;

async function getContest(id) {
  const rows = await supabaseTable(`zyntra_contests?select=*&id=eq.${Number(id)}&limit=1`);
  return rows?.[0] || null;
}
async function getActiveContest(_channelId = null) {
  // Global active contest across all channels (no channel_id filter)
  const rows = await supabaseTable(`zyntra_contests?select=*&status=in.(registration_open,voting_open)&order=created_at.desc&limit=1`);
  return rows?.[0] || null;
}
async function getContestPosts(contestId) {
  return await supabaseTable(`zyntra_contest_posts?select=*&contest_id=eq.${Number(contestId)}&is_current=eq.true&order=id.asc`);
}
async function saveContestPost(contest, type, message, participantId = null) {
  await supabaseTable('zyntra_contest_posts', { method:'POST', body:{
    contest_id:contest.id, channel_id:contest.channel_id, post_type:type,
    telegram_chat_id:String(message.chat.id), telegram_message_id:message.message_id, participant_id:participantId, is_current:true
  }});
}
async function contestMembership(telegramId, contest) {
  const channel = await refreshChannel(contest.channel_id);
  if (!channel) return { ok:false, channel:null };
  try {
    const m = await bot.telegram.getChatMember(channel.channel_id, Number(telegramId));
    const ok = ['creator','administrator','member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
    return { ok, channel };
  } catch (e) {
    console.error('Contest membership check:', e?.description || e?.message || e);
    return { ok:false, channel };
  }
}
function formatContestVotes(value) {
  const n = Number(value || 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}
async function getContestVoteCounts(contestId) {
  const votes = await supabaseTable(`zyntra_contest_votes?select=participant_id,vote_weight&contest_id=eq.${Number(contestId)}&is_active=eq.true`);
  const counts = new Map();
  for (const v of votes || []) counts.set(String(v.participant_id), (counts.get(String(v.participant_id)) || 0) + Number(v.vote_weight ?? 1));
  return counts;
}
async function contestVotingMarkup(contestId, participantId) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🗳️ Vote', `contest_vote:${contestId}:${participantId}`)],
    [Markup.button.url('💸 Add Paid Votes', contestBotLink(`paid_${contestId}_${participantId}`))]
  ]);
}
async function sendContestParticipantPost(contest, participant) {
  const allChannels = await getActiveChannels().catch(() => []);
  const targets = (allChannels && allChannels.length > 0)
    ? allChannels
    : [await refreshChannel(contest.channel_id)].filter(Boolean);
  if (!targets.length) throw new Error('CONTEST_CHANNEL_NOT_FOUND');

  const counts = await getContestVoteCounts(contest.id);
  const count = counts.get(String(participant.id)) || 0;
  const markup = await contestVotingMarkup(contest.id, participant.id);

  let lastMsg = null;
  for (const ch of targets) {
    try {
      const link = await contestChannelLink(ch);
      const text = `🗳️ <b>${contestHtml(participant.participant_name)}</b>\n🆔 <b>Telegram ID:</b> <code>${contestHtml(participant.telegram_id)}</code>\n\n❤️ Votes: <b>${formatContestVotes(count)}</b>\n\n👇 Vote karne ke liye button dabayein.\n\n📢 ${link ? `<a href="${contestHtml(link)}">${contestHtml(ch.channel_name)}</a>` : contestHtml(ch.channel_name)}\n🤖 <a href="${contestBotLink('menu')}">Bot</a>`;
      const message = await bot.telegram.sendMessage(ch.channel_id, text, { parse_mode:'HTML', ...markup });
      await saveContestPost(contest, 'voting', message, participant.id);
      lastMsg = message;
    } catch (e) {
      console.error('Contest voting post broadcast failed for channel:', ch.channel_id, e?.message || e);
    }
  }
  return lastMsg;
}
async function renderContestRegistrationPost(contest) {
  const allChannels = await getActiveChannels().catch(() => []);
  const targets = (allChannels && allChannels.length > 0)
    ? allChannels
    : [await refreshChannel(contest.channel_id)].filter(Boolean);
  if (!targets.length) throw new Error('CONTEST_CHANNEL_NOT_FOUND');

  const botLink = contestBotLink(`contest_${contest.id}`);
  const end = new Date(contest.end_at).toLocaleString('en-IN', { timeZone:'Asia/Kolkata', hour12:true, hour:'2-digit', minute:'2-digit', day:'2-digit', month:'2-digit', year:'numeric' });
  const paidRate = Number(contest.paid_vote_rate || 0);
  const paidLine = paidRate > 0 ? `💸 <b>PAID VOTES:</b> ₹1 = ${formatContestVotes(paidRate)} vote(s)` : '💸 <b>PAID VOTES:</b> OFF';

  let lastMsg = null;
  for (const ch of targets) {
    try {
      const link = await contestChannelLink(ch);
      const text = `🏆 <b>${contestHtml(contest.title)}</b>\n\n🎁 <b>PRIZE:</b> ${contestHtml(contest.prize_details)}\n🎯 <b>TARGET:</b> ${Number(contest.target_votes)} Votes\n${paidLine}\n⏰ <b>LAST DATE:</b> ${contestHtml(end)}\n\n📝 Register karne ke liye neeche button dabayein. Registration ke baad aapka voting post sabhi channels par publish hoga.\n\n📢 ${link ? `<a href="${contestHtml(link)}">${contestHtml(ch.channel_name)}</a>` : contestHtml(ch.channel_name)}\n🤖 <a href="${contestBotLink('menu')}">Bot</a>`;
      const message = await bot.telegram.sendMessage(ch.channel_id, text, { parse_mode:'HTML', ...Markup.inlineKeyboard([[Markup.button.url('📝 Register Now', botLink)]]) });
      await saveContestPost(contest, 'registration', message);
      lastMsg = message;
    } catch (e) {
      console.error('Contest registration broadcast failed for channel:', ch.channel_id, e?.message || e);
    }
  }
  return lastMsg;
}
async function updateContestPostCounts(contestId) {
  const counts = await getContestVoteCounts(contestId);
  const posts = await getContestPosts(contestId);
  for (const post of posts.filter(x => x.post_type === 'voting' && x.participant_id)) {
    const people = await supabaseTable(`zyntra_contest_participants?select=id,participant_name,telegram_id&contest_id=eq.${Number(contestId)}&id=eq.${Number(post.participant_id)}&limit=1`);
    const person = people?.[0];
    if (!person) continue;
    const count = counts.get(String(person.id)) || 0;
    const body = `🗳️ <b>${contestHtml(person.participant_name)}</b>\n🆔 <b>Telegram ID:</b> <code>${contestHtml(person.telegram_id)}</code>\n\n❤️ Votes: <b>${formatContestVotes(count)}</b>\n\n👇 Vote karne ke liye button dabayein.`;
    await bot.telegram.editMessageText(post.telegram_chat_id, Number(post.telegram_message_id), undefined, body, { parse_mode:'HTML', ...await contestVotingMarkup(contestId, person.id) }).catch(()=>{});
  }
  const leaderboardPosts=(await getContestPosts(contestId)).filter(p=>p.post_type==='leaderboard');
  if (leaderboardPosts.length) await updateContestLeaderboard(contestId).catch(e=>console.error('Leaderboard refresh:',e?.message||e));
}
function parseRankedPrizes(value) {
  const lines = String(value || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const ranked = lines.filter(x => /^\d+(st|nd|rd|th)\s*:/i.test(x)).map(x => {
    const m = x.match(/^(\d+(?:st|nd|rd|th))\s*:\s*(.+)$/i);
    return m ? { rank:m[1], prize:m[2] } : null;
  }).filter(Boolean);
  return ranked;
}
function contestPrizeDisplay(contest) {
  const ranked = parseRankedPrizes(contest.prize_details);
  return ranked.length ? ranked.map(x => `${x.rank}: ${x.prize}`).join('\n') : String(contest.prize_details || '—');
}
async function buildContestLeaderboard(contest) {
  const participants = await supabaseTable(`zyntra_contest_participants?select=id,participant_name,telegram_id&contest_id=eq.${Number(contest.id)}&is_active=eq.true`);
  const counts = await getContestVoteCounts(contest.id);
  const ranking = (participants || []).map(p => ({...p, votes:counts.get(String(p.id)) || 0}))
    .sort((a,b) => b.votes-a.votes || String(a.participant_name).localeCompare(String(b.participant_name)));
  const totalVotes = ranking.reduce((n,p) => n+p.votes, 0);
  const lines = ranking.length ? ranking.map((p,i) => `${i+1}. ${contestHtml(p.participant_name)} — <b>${formatContestVotes(p.votes)}</b> vote(s)`) : ['Abhi koi participant registered nahi hai.'];
  const header = `📊 <b>${contestHtml(contest.title)}</b>\n🏅 <b>LIVE VOTER TABLE</b>\n👥 Participants: ${ranking.length} · 🗳️ Total votes: ${formatContestVotes(totalVotes)}\n\n`;
  const chunks=[]; let chunk=header;
  for (const line of lines) {
    if ((chunk+'\n'+line).length > 3600) { chunks.push(chunk); chunk=`📊 <b>${contestHtml(contest.title)} — CONTINUED</b>\n\n`; }
    chunk += (chunk.endsWith('\n\n') ? '' : '\n') + line;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
async function updateContestLeaderboard(contestId) {
  const contest = await getContest(contestId);
  if (!contest) return;
  const channel = await refreshChannel(contest.channel_id);
  if (!channel) return;
  const chunks = await buildContestLeaderboard(contest);
  const old = (await getContestPosts(contestId)).filter(p => p.post_type === 'leaderboard');
  for (let i=0;i<chunks.length;i++) {
    const post=old[i];
    if (post) {
      await bot.telegram.editMessageText(post.telegram_chat_id, Number(post.telegram_message_id), undefined, chunks[i], {parse_mode:'HTML'}).catch(async e => {
        const desc = String(e?.description || e?.message || '');
        if (!desc.includes('message is not modified')) {
          console.error('Leaderboard edit failed:', desc);
        }
      });
    } else {
      const msg=await bot.telegram.sendMessage(channel.channel_id, chunks[i], {parse_mode:'HTML'});
      await saveContestPost(contest, 'leaderboard', msg);
    }
  }
  for (const post of old.slice(chunks.length)) {
    await bot.telegram.deleteMessage(post.telegram_chat_id, Number(post.telegram_message_id)).catch(()=>{});
    await supabaseTable(`zyntra_contest_posts?id=eq.${post.id}`, {method:'PATCH',body:{is_current:false,deleted_at:new Date().toISOString()}}).catch(()=>{});
  }
}
async function createOrUpdateContestLeaderboard(ctx, contestId) {
  const contest=await getContest(contestId);
  if (!contest || !(await isChannelPaymentAdmin(ctx.from.id, contest.channel_id))) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
  await updateContestLeaderboard(contestId);
  await ctx.answerCbQuery('Voter table updated.');
  return ctx.reply('✅ Updated Voter Table channel par publish/update ho gayi. Votes badalne par table refresh hogi.');
}

async function publishContestWinner(contest, participant, totalVotes, options = {}) {
  const channel = await refreshChannel(contest.channel_id);
  if (!channel) return;
  const noWinner = Boolean(options.noWinner);
  const winners = options.winners || (participant ? [participant] : []);
  const completedAt = new Date().toISOString();
  const winnerNames = noWinner ? 'No Winner' : winners.map((p,i) => `${i+1}. ${p.participant_name}`).join('\n');
  const claimed = await supabaseTable(`zyntra_contests?id=eq.${Number(contest.id)}&status=in.(registration_open,voting_open)`, { method:'PATCH', body:{ status:'completed', registration_open:false, voting_open:false, completed_at:completedAt, winner_participant_id:noWinner || winners.length !== 1 ? null : winners[0].id }});
  if (!claimed?.length) return;
  const result = { contest_id:contest.id, channel_id:contest.channel_id, winner_participant_id:noWinner || winners.length !== 1 ? null : winners[0].id, winner_name:winnerNames, winner_telegram_id:noWinner || winners.length !== 1 ? null : winners[0].telegram_id, total_votes:Number(totalVotes)||0, prize_details:contest.prize_details, prize_contact_username:contest.prize_contact_username, completed_at:completedAt };
  await supabaseTable('zyntra_contest_results', { method:'POST', body:result });
  const link = await contestChannelLink(channel);
  const prizeText = contestPrizeDisplay(contest);
  let body;
  if (noWinner) {
    const highestName = participant?.participant_name || 'Kisi participant ko vote nahi mila';
    body = `⚠️ <b>CONTEST COMPLETED — NO WINNER</b> ⚠️\n\n📢 <b>OFFICIAL CONTEST RESULT</b>\n\nDeadline samaapt ho gayi, lekin required target complete nahi hua. Isliye koi winner declare nahi hua.\n\n🎯 <b>WINNER TARGET:</b> ${Number(contest.target_votes)} Votes\n👤 <b>HIGHEST VOTES:</b> ${contestHtml(highestName)}\n🗳️ <b>VOTES RECEIVED:</b> ${Number(totalVotes)||0}\n🎁 <b>PRIZES:</b> ${contestHtml(prizeText)}\n\n🔒 Registration: CLOSED\n🔒 Voting: CLOSED\n\n📢 ${link ? `<a href="${contestHtml(link)}">${contestHtml(channel.channel_name)}</a>` : contestHtml(channel.channel_name)}`;
  } else {
    const rankedPrizes=parseRankedPrizes(contest.prize_details);
    const winnerLines=winners.map((p,i) => `🏆 <b>${i+1}. ${contestHtml(p.participant_name)}</b> — ${rankedPrizes[i]?.rank ? contestHtml(rankedPrizes[i].rank) : `Rank ${i+1}`}\n🎁 Prize: ${contestHtml(rankedPrizes[i]?.prize || contest.prize_details)}\n🗳️ Votes: ${Number(options.counts?.get(String(p.id)) || 0)}`).join('\n\n');
    body = `🏆 <b>CONTEST COMPLETED!</b>\n\n📢 <b>OFFICIAL WINNERS</b>\n\n${winnerLines}\n\n🎯 Winner target: ${Number(contest.target_votes)} votes\n📩 Prize collect karne ke liye DM karein: ${contestHtml(contest.prize_contact_username)}\n\n📢 ${link ? `<a href="${contestHtml(link)}">${contestHtml(channel.channel_name)}</a>` : contestHtml(channel.channel_name)}`;
  }
  const winnerChannels = await getActiveChannels().catch(() => [channel]);
  for (const ch of (winnerChannels && winnerChannels.length ? winnerChannels : [channel])) {
    try {
      const msg = await bot.telegram.sendMessage(ch.channel_id, body, { parse_mode:'HTML', disable_web_page_preview:true });
      await saveContestPost(contest, 'winner', msg);
    } catch (e) {
      console.error('Contest winner broadcast failed for channel:', ch.channel_id, e?.message || e);
    }
  }
}
async function completeContestAtDeadline(contest) {
  const counts = await getContestVoteCounts(contest.id);
  const participants = await supabaseTable(`zyntra_contest_participants?select=*&contest_id=eq.${Number(contest.id)}&is_active=eq.true`);
  const ranking = (participants || []).map(p => ({...p, votes:counts.get(String(p.id)) || 0}))
    .sort((a,b) => b.votes-a.votes || String(a.participant_name).localeCompare(String(b.participant_name)));
  const highestParticipant = ranking[0] || null;
  const max = highestParticipant?.votes || 0;
  const targetReached = max >= Number(contest.target_votes);
  if (targetReached && highestParticipant) {
    const requested = Math.max(1, Number(contest.winner_count) || parseRankedPrizes(contest.prize_details).length || 1);
    const winners = ranking.filter(p => p.votes > 0).slice(0, requested);
    await publishContestWinner(contest, highestParticipant, max, {winners, counts});
  } else {
    await publishContestWinner(contest, highestParticipant, max, { noWinner:true });
  }
}
async function processDueContestEnds() {
  try {
    const rows = await supabaseTable(`zyntra_contests?select=*&status=in.(registration_open,voting_open)&end_at=lte.${encodeURIComponent(new Date().toISOString())}&limit=50`);
    for (const contest of rows || []) await completeContestAtDeadline(contest);
  } catch (e) { console.error('Contest deadline processing:', e?.message || e); }
}
async function showChannelContestReport(ctx, channel) {
  if (!channel || !(await isChannelPaymentAdmin(ctx.from.id, channel.id))) return ctx.reply('❌ Permission nahi hai.');
  const contest = await getActiveContest(channel.id);
  const participants = contest ? await supabaseTable(`zyntra_contest_participants?select=id,participant_name,telegram_id&contest_id=eq.${contest.id}&is_active=eq.true&order=registered_at.asc`) : [];
  const votes = contest ? await supabaseTable(`zyntra_contest_votes?select=participant_id,voter_telegram_id,voted_at&contest_id=eq.${contest.id}&is_active=eq.true`) : [];
  const results = await supabaseTable(`zyntra_contest_results?select=*&channel_id=eq.${channel.id}&order=completed_at.desc&limit=5`);
  const posts = contest ? await getContestPosts(contest.id) : [];
  const counts = new Map();
  for (const vote of votes || []) counts.set(String(vote.participant_id), (counts.get(String(vote.participant_id)) || 0) + 1);
  const ranking = (participants || []).map(p => ({...p, votes: counts.get(String(p.id)) || 0}))
    .sort((a,b) => b.votes - a.votes || a.participant_name.localeCompare(b.participant_name));
  const reportData = {
    active_contest: contest?.title || null,
    contest_status: contest?.status || null,
    participants: participants?.length || 0,
    active_votes: votes?.length || 0,
    current_posts: posts?.length || 0,
    previous_results: results?.length || 0,
    ranking: ranking.slice(0, 20).map(p => ({participant_id:p.id, name:p.participant_name, votes:p.votes}))
  };
  await supabaseTable('zyntra_channel_reports', {method:'POST',body:{channel_id:channel.id,contest_id:contest?.id||null,report_type:'channel_detailed_summary',created_by:String(ctx.from.id),report_data:reportData}});
  const rankingText = ranking.length ? ranking.slice(0, 10).map((p,i) => `${i+1}. ${p.participant_name} — ${p.votes} vote(s)`).join('\n') : 'Abhi koi participant nahi hai.';
  const previousText = (results || []).length ? results.map((r,i) => `${i+1}. ${r.winner_name} — ${r.total_votes} vote(s)`).join('\n') : 'No previous results';
  const paidStatus = contest && contest.registration_open && Number(contest.paid_vote_rate || 0) > 0
    ? `ON (₹1 = ${formatContestVotes(contest.paid_vote_rate)} vote(s))`
    : 'OFF';
  return ctx.reply(`📈 CHANNEL REPORT\n\nChannel: ${channel.channel_name}\nActive contest: ${contest?.title||'None'}\nStatus: ${contest?.status||'—'}\nParticipants: ${participants?.length||0}\nActive votes: ${votes?.length||0}\nCurrent contest posts: ${posts?.length||0}\n\n🏅 PARTICIPANT VOTE SUMMARY\n${rankingText}\n\n📜 LAST 5 RESULTS\n${previousText}\n\nPaid Add Votes: ${paidStatus}`, channelAdminKeyboard());
}

async function deleteContestPostsSafely(posts) {
  const failed = [];
  for (const post of posts || []) {
    try {
      await bot.telegram.deleteMessage(post.telegram_chat_id, Number(post.telegram_message_id));
    } catch (error) {
      const description = String(error?.description || error?.message || '').toLowerCase();
      // A message already deleted by a channel admin is considered cleared.
      if (!description.includes('message to delete not found') && !description.includes('message_id_invalid')) {
        failed.push({post, error: description || 'Telegram delete failed'});
      }
    }
  }
  return failed;
}
async function showContestManager(ctx, channel) {
  if (!channel || !(await isChannelPaymentAdmin(ctx.from.id, channel.id))) return ctx.reply('❌ Permission nahi hai.');
  const contest = await getActiveContest(channel.id);
  const rows = [];
  if (contest) {
    rows.push([Markup.button.callback('🗑️ Delete Post & Stop Contest', `contest_delete:${contest.id}`)]);
    rows.push([Markup.button.callback('🔄 Refresh Posts', `contest_refresh:${contest.id}`)]);
    rows.push([Markup.button.callback('📊 Contest Report', `contest_report:${contest.id}`)]);
    rows.push([Markup.button.callback('📋 Create Updated Voter Table', `contest_leaderboard:${contest.id}`)]);
    rows.push([Markup.button.callback(contest.voting_open ? '🔴 Voting OFF' : '🟢 Voting ON', `contest_voting_toggle:${contest.id}`)]);
  } else {
    rows.push([Markup.button.callback('➕ Create Contest Post', `contest_create:${channel.id}`)]);
  }
  rows.push([Markup.button.callback('📜 Previous Results (Latest 5)', `contest_results:${channel.id}`)]);
  const paidOn = Boolean(contest && contest.registration_open && Number(contest.paid_vote_rate || 0) > 0);
  const paidLine = contest ? `Paid Add Votes: ${paidOn ? '🟢 ON' : '🔴 OFF'}\nRate: ₹1 = ${formatContestVotes(contest.paid_vote_rate || 0)} vote(s)` : 'Paid Add Votes: OFF';
  return ctx.reply(`🏆 CONTEST MANAGER\n\nChannel: ${channel.channel_name}\n${contest ? `Active contest: ${contest.title}\nStatus: ${contest.status}\nRegistration: ${contest.registration_open ? 'ON' : 'OFF'}` : 'No active contest.'}\n\n${paidLine}`, Markup.inlineKeyboard(rows));
}
async function startContestWizard(ctx, channel) {
  if (!(await isChannelPaymentAdmin(ctx.from.id, channel.id))) return ctx.answerCbQuery('Permission nahi hai.', { show_alert:true });
  const existing = await getActiveContest(channel.id);
  if (existing) return ctx.answerCbQuery('Is channel par pehle se active contest hai.', { show_alert:true });
  setSession(ctx, { action:'contest_title', channel, admin:true });
  await ctx.answerCbQuery();
  return ctx.reply('Contest ka title bhejein:');
}
async function registerActiveContestForChannel(ctx, channel) {
  const contest = await getActiveContest(channel?.id);
  if (!contest || !contest.registration_open || !['registration_open','voting_open'].includes(contest.status) || new Date(contest.end_at).getTime() <= Date.now()) {
    return ctx.reply('🔴 Abhi koi active registration open nahi hai.');
  }
  return registerContestStart(ctx, contest.id);
}

async function registerContestStart(ctx, contestId) {
  const contest = await getContest(contestId);
  if (!contest || !['registration_open','voting_open'].includes(contest.status) || !contest.registration_open || new Date(contest.end_at).getTime() <= Date.now()) return ctx.reply('❌ Is contest ki registration band hai.');
  const membership = await contestMembership(ctx.from.id, contest);
  if (!membership.ok) return ctx.reply(`❌ Vote/register karne ke liye pehle ${membership.channel?.channel_name || 'contest channel'} join karein.`, membership.channel ? channelJoinKeyboard([membership.channel]) : undefined);
  const old = await supabaseTable(`zyntra_contest_participants?select=id&contest_id=eq.${Number(contest.id)}&telegram_id=eq.${ctx.from.id}&limit=1`);
  if (old?.length) return ctx.reply('✅ Aap pehle se is contest mein registered hain. Aapka voting post channel par available hai.');
  setSession(ctx, { action:'contest_register_name', contest_id:contest.id });
  return ctx.reply('📝 Apna participant name bhejein:');
}

bot.action(/^contest_prize_mode:(single|multiple)$/, async ctx => {
  const session=getSession(ctx);
  if (!session || session.action!=='contest_prize_mode' || !session.admin || !(await isChannelPaymentAdmin(ctx.from.id,session.channel.id))) return ctx.answerCbQuery('Session expire ho gaya. Contest Manager se dobara start karein.',{show_alert:true});
  await ctx.answerCbQuery();
  if (ctx.match[1]==='single') {
    setSession(ctx,{...session,action:'contest_prize',winner_type:'single',winner_count:1});
    return ctx.reply('Single winner ka prize detail bhejein:');
  }
  setSession(ctx,{...session,action:'contest_winner_count',winner_type:'multiple'});
  return ctx.reply('Kitne winners honge? Number bhejein (2–10):');
});
bot.action(/^contest_create:(\d+)$/, async ctx => {
  const channel = await refreshChannel(Number(ctx.match[1]));
  if (!channel) return ctx.answerCbQuery('Channel nahi mila.', { show_alert:true });
  return startContestWizard(ctx, channel);
});
async function deleteActiveContest(ctx, contestId) {
  const id=Number(contestId), c=await getContest(id);
  if (!c || !(await isChannelPaymentAdmin(ctx.from.id,c.channel_id))) {
    if (ctx.callbackQuery) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
    return ctx.reply('❌ Permission nahi hai.');
  }
  if (!['registration_open','voting_open'].includes(c.status)) {
    if (ctx.callbackQuery) return ctx.answerCbQuery('Active contest nahi mila.',{show_alert:true});
    return ctx.reply('ℹ️ Active contest nahi mila.');
  }
  const posts=await getContestPosts(id);
  const failed=await deleteContestPostsSafely(posts);
  if(failed.length) {
    const msg=`${failed.length} post delete nahi hua. Bot ko channel mein Delete Messages permission dein aur dobara try karein.`;
    if (ctx.callbackQuery) return ctx.answerCbQuery(msg,{show_alert:true});
    return ctx.reply('❌ '+msg);
  }
  const refund=await supabaseRpc('zyntra_cancel_contest_and_refund_paid_votes',{p_contest_id:id,p_admin_telegram_id:String(ctx.from.id)});
  if(!refund?.ok) throw new Error(`CONTEST_REFUND_FAILED:${refund?.code||'UNKNOWN'}`);
  await supabaseTable(`zyntra_contest_posts?contest_id=eq.${id}&is_current=eq.true`,{method:'PATCH',body:{is_current:false,deleted_at:new Date().toISOString()}});
  if (ctx.callbackQuery) { await ctx.answerCbQuery('Contest deleted.'); return ctx.reply(`✅ Contest delete ho gaya. Registration/voting OFF. Paid vote buyers ko ₹${Number(refund.total_refunded||0).toFixed(2)} total refund kar diya gaya. Ye contest Previous Results mein nahi aayega.`,channelAdminKeyboard()); }
  return ctx.reply(`✅ Contest delete ho gaya. Registration/voting OFF. Paid vote buyers ko ₹${Number(refund.total_refunded||0).toFixed(2)} total refund kar diya gaya. Ye contest Previous Results mein nahi aayega.`,channelAdminKeyboard());
}
async function refreshActiveContest(ctx, contestId) {
  const id=Number(contestId), c=await getContest(id);
  if (!c || !(await isChannelPaymentAdmin(ctx.from.id,c.channel_id))) {
    if (ctx.callbackQuery) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
    return ctx.reply('❌ Permission nahi hai.');
  }
  if (!['registration_open','voting_open'].includes(c.status)) {
    if (ctx.callbackQuery) return ctx.answerCbQuery('Contest active nahi hai.',{show_alert:true});
    return ctx.reply('ℹ️ Contest active nahi hai.');
  }
  const posts=await getContestPosts(id);
  const failed=await deleteContestPostsSafely(posts);
  if(failed.length) {
    const msg=`${failed.length} post delete nahi hua. Bot ko channel mein Delete Messages permission dein; refresh rok diya gaya taaki duplicate posts na banein.`;
    if (ctx.callbackQuery) return ctx.answerCbQuery(msg,{show_alert:true});
    return ctx.reply('❌ '+msg);
  }
  await supabaseTable(`zyntra_contest_posts?contest_id=eq.${id}&is_current=eq.true`,{method:'PATCH',body:{is_current:false,deleted_at:new Date().toISOString()}});
  if(c.registration_open) await renderContestRegistrationPost(c);
  const participants=await supabaseTable(`zyntra_contest_participants?select=*&contest_id=eq.${id}&is_active=eq.true&order=registered_at.asc`);
  for(const p of participants||[]) await sendContestParticipantPost(c,p);
  if (ctx.callbackQuery) { await ctx.answerCbQuery('Posts refreshed.'); return ctx.reply('✅ Registration aur sabhi participant voting posts fresh publish ho gaye.',channelAdminKeyboard()); }
  return ctx.reply('✅ Registration aur sabhi participant voting posts fresh publish ho gaye.',channelAdminKeyboard());
}
bot.action(/^contest_delete:(\d+)$/, async ctx => deleteActiveContest(ctx, ctx.match[1]));
bot.action(/^contest_refresh:(\d+)$/, async ctx => refreshActiveContest(ctx, ctx.match[1]));
bot.action(/^contest_voting_toggle:(\d+)$/, async ctx => {
  try {
    const id = Number(ctx.match[1]);
    const contest = await getContest(id);
    if (!contest || !['registration_open','voting_open'].includes(contest.status)) {
      return ctx.answerCbQuery('Active contest nahi mila.', { show_alert: true });
    }
    const channel = await refreshChannel(contest.channel_id);
    if (!channel || !(await isChannelPaymentAdmin(ctx.from.id, channel.id))) {
      return ctx.answerCbQuery('Permission nahi hai.', { show_alert: true });
    }
    const next = !Boolean(contest.voting_open);
    const updated = await supabaseTable(`zyntra_contests?id=eq.${id}`, {
      method: 'PATCH', body: { registration_open: next, voting_open: next, status: next ? 'voting_open' : 'registration_open' }
    });
    await ctx.answerCbQuery(next ? 'Registration & Voting (Free + Paid) ON ho gayi.' : 'Registration & Voting (Free + Paid) OFF ho gayi.');
    return showContestManager(ctx, channel);
  } catch (e) {
    console.error('Contest voting toggle:', e);
    return ctx.answerCbQuery('Voting status update nahi ho saka.', { show_alert: true });
  }
});

bot.action(/^contest_manager:(\d+)$/, async ctx => {
  const channel = await refreshChannel(Number(ctx.match[1]));
  if (!channel || !(await isChannelPaymentAdmin(ctx.from.id, channel.id))) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
  await ctx.answerCbQuery();
  return showContestManager(ctx, channel);
});
bot.action(/^contest_results:(\d+)$/, async ctx => {
  const channelId=Number(ctx.match[1]);
  if (!(await isChannelPaymentAdmin(ctx.from.id,channelId))) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
  const rows=await supabaseTable(`zyntra_contest_results?select=*&channel_id=eq.${channelId}&order=completed_at.desc&limit=5`);
  const text=(rows||[]).length ? rows.map((r,i)=>`${i+1}. 🏆 ${r.winner_name}\n🗳️ ${r.total_votes} votes\n🎁 ${r.prize_details}\n📅 ${new Date(r.completed_at).toLocaleString('en-IN')}`).join('\n\n') : 'Abhi koi completed result nahi hai.';
  await ctx.answerCbQuery(); return ctx.reply(`📜 PREVIOUS RESULTS\n\n${text}`);
});
bot.action(/^contest_leaderboard:(\d+)$/, async ctx => createOrUpdateContestLeaderboard(ctx, ctx.match[1]));
bot.action(/^contest_report:(\d+)$/, async ctx => {
  const id=Number(ctx.match[1]), c=await getContest(id);
  if (!c || !(await isChannelPaymentAdmin(ctx.from.id,c.channel_id))) return ctx.answerCbQuery('Permission nahi hai.',{show_alert:true});
  const participants=await supabaseTable(`zyntra_contest_participants?select=id&contest_id=eq.${id}&is_active=eq.true`);
  const votes=await supabaseTable(`zyntra_contest_votes?select=id&contest_id=eq.${id}&is_active=eq.true`);
  const posts=await getContestPosts(id);
  await supabaseTable('zyntra_channel_reports',{method:'POST',body:{channel_id:c.channel_id,contest_id:id,report_type:'contest_summary',created_by:String(ctx.from.id),report_data:{title:c.title,status:c.status,participants:participants?.length||0,active_votes:votes?.length||0,posts:posts?.length||0}}});
  const paidStatus = c.registration_open && Number(c.paid_vote_rate || 0) > 0
    ? `ON (₹1 = ${formatContestVotes(c.paid_vote_rate)} vote(s))`
    : 'OFF';
  await ctx.answerCbQuery(); return ctx.reply(`📈 CHANNEL REPORT\n\nContest: ${c.title}\nStatus: ${c.status}\nParticipants: ${participants?.length||0}\nActive votes: ${votes?.length||0}\nCurrent posts: ${posts?.length||0}\nPaid Add Votes: ${paidStatus}`);
});
bot.action(/^paid_vote_participant:(\d+):(\d+)$/, async ctx => {
  try {
    const contestId=Number(ctx.match[1]), participantId=Number(ctx.match[2]);
    const contest=await getContest(contestId);
    if(!contest || !contest.registration_open || !['registration_open','voting_open'].includes(contest.status) || new Date(contest.end_at).getTime()<=Date.now() || !(Number(contest.paid_vote_rate)>0)) return ctx.answerCbQuery('Paid Add Votes OFF hai.',{show_alert:true});
    const member=await contestMembership(ctx.from.id,contest);
    if(!member.ok) return ctx.answerCbQuery('Pehle contest channel join karein.',{show_alert:true});
    const person=await supabaseTable(`zyntra_contest_participants?select=id,participant_name&contest_id=eq.${contestId}&id=eq.${participantId}&is_active=eq.true&limit=1`);
    if(!person?.length) return ctx.answerCbQuery('Participant available nahi hai.',{show_alert:true});
    const channel=await refreshChannel(contest.channel_id);
    const bal = await getUserDualBalances(ctx.from.id, contest.channel_id);
    setSession(ctx,{action:'paid_vote_amount',contest_id:contestId,participant_id:participantId,channel,admin:isOwner(ctx)});
    await ctx.answerCbQuery();
    return ctx.reply(`Selected: ${person[0].participant_name}\nRate: ₹1 = ${formatContestVotes(contest.paid_vote_rate)} vote(s)\n🟡 Deposit: ₹${bal.deposit.toFixed(2)} | 🟢 Winning: ₹${bal.winning.toFixed(2)}\n💵 Total Usable: ₹${bal.total.toFixed(2)}\n\nKitna amount use karna hai? Amount ₹ mein bhejein (maximum ₹${bal.total.toFixed(2)}):`);
  } catch(e) { console.error('Paid vote participant:',e?.message||e); return ctx.answerCbQuery('Request process nahi ho saki.',{show_alert:true}); }
});

bot.action(/^contest_vote:(\d+):(\d+)$/, async ctx => {
  const contestId=Number(ctx.match[1]), participantId=Number(ctx.match[2]);
  try {
    const c=await getContest(contestId);
    if(!c || !c.registration_open || !c.voting_open || !['registration_open','voting_open'].includes(c.status) || new Date(c.end_at).getTime()<=Date.now()) return ctx.answerCbQuery('Registration & Voting abhi band hai.',{show_alert:true});
    const member=await contestMembership(ctx.from.id,c);
    if(!member.ok) return ctx.answerCbQuery('Pehle contest channel join karein. Channel leave karne par vote remove ho jata hai.',{show_alert:true});
    const person=await supabaseTable(`zyntra_contest_participants?select=id&contest_id=eq.${contestId}&id=eq.${participantId}&is_active=eq.true&limit=1`);
    if(!person?.length) return ctx.answerCbQuery('Participant available nahi hai.',{show_alert:true});
    const priorVote=await supabaseTable(`zyntra_contest_votes?select=id&contest_id=eq.${contestId}&voter_telegram_id=eq.${ctx.from.id}&vote_type=eq.free&is_active=eq.true&limit=1`);
    if(priorVote?.length) return ctx.answerCbQuery('⚠️ Aap is contest mein pehle hi 1 free vote de chuke hain.\n\n👇 Paid Votes add karne ke liye post ke niche "💸 Add Paid Votes" button par click karein!',{show_alert:true});
    await supabaseTable('zyntra_contest_votes',{method:'POST',body:{contest_id:contestId,participant_id:participantId,voter_telegram_id:String(ctx.from.id),is_active:true}});
    const counts=await getContestVoteCounts(contestId), total=counts.get(String(participantId))||0;
    await ctx.answerCbQuery('✅ Aapka ek vote record ho gaya.');
    await updateContestPostCounts(contestId);
    if(total>=Number(c.target_votes)){
      const participants=await supabaseTable(`zyntra_contest_participants?select=*&id=eq.${participantId}&contest_id=eq.${contestId}&limit=1`);
      if(participants?.[0]) await publishContestWinner(c,participants[0],total);
    }
  } catch(e) {
    if(String(e?.message||'').includes('DATABASE_ERROR')) {
      // Only report a duplicate if a row for this voter actually exists.
      try {
        const existing = await supabaseTable(`zyntra_contest_votes?select=id,is_active&contest_id=eq.${contestId}&voter_telegram_id=eq.${ctx.from.id}&vote_type=eq.free&limit=1`);
        if (existing?.length) return ctx.answerCbQuery('⚠️ Aap is contest mein pehle hi 1 free vote de chuke hain.\n\n👇 Paid Votes add karne ke liye post ke niche "💸 Add Paid Votes" button par click karein!',{show_alert:true});
      } catch (_) {}
    }
    console.error('Contest vote:',e?.message||e);
    return ctx.answerCbQuery('Vote save nahi ho saka. Dobara try karein.',{show_alert:true});
  }
});
bot.on('chat_member', async ctx => {
  try {
    const update=ctx.update.chat_member, chatId=String(update.chat.id), userId=String(update.new_chat_member.user.id);
    const newStatus=update.new_chat_member.status;
    const isMember=['creator','administrator','member'].includes(newStatus) || (newStatus==='restricted' && update.new_chat_member.is_member);
    if(isMember) return;
    const channelRows=await supabaseTable(`bot_channels?select=id&channel_id=eq.${encodeURIComponent(chatId)}&limit=1`);
    const dbChannelId=channelRows?.[0]?.id;
    if(!dbChannelId) return;
    const active=await supabaseTable(`zyntra_contests?select=id,channel_id&channel_id=eq.${Number(dbChannelId)}&status=in.(registration_open,voting_open)`);
    for(const c of active||[]){
      await supabaseTable(`zyntra_contest_votes?contest_id=eq.${c.id}&voter_telegram_id=eq.${userId}&is_active=eq.true`,{method:'PATCH',body:{is_active:false,removed_at:new Date().toISOString(),removal_reason:'left_channel'}});
      await updateContestPostCounts(c.id);
    }
  } catch(e){console.error('Contest membership update:',e?.message||e);}
});


async function startPaidVoteDirect(ctx, contestId, participantId) {
  try {
    const contest = await getContest(contestId);
    if (!contest || !contest.registration_open || !['registration_open', 'voting_open'].includes(contest.status) || new Date(contest.end_at).getTime() <= Date.now() || !(Number(contest.paid_vote_rate) > 0)) {
      return ctx.reply('🔴 Paid Add Votes abhi OFF hai.');
    }
    const member = await contestMembership(ctx.from.id, contest);
    if (!member.ok) {
      return ctx.reply('❌ Paid votes ke liye pehle contest channel join karein.', member.channel ? channelJoinKeyboard([member.channel]) : undefined);
    }
    const person = await supabaseTable(`zyntra_contest_participants?select=id,participant_name&contest_id=eq.${Number(contestId)}&id=eq.${Number(participantId)}&is_active=eq.true&limit=1`);
    if (!person?.length) {
      return ctx.reply('❌ Participant available nahi hai.');
    }
    const channel = await refreshChannel(contest.channel_id);
    if (channel) {
      await rememberUserChannel(ctx, channel).catch(() => {});
    }
    const bal = await getUserDualBalances(ctx.from.id, contest.channel_id);
    setSession(ctx, {
      action: 'paid_vote_amount',
      contest_id: Number(contestId),
      participant_id: Number(participantId),
      channel,
      admin: isOwner(ctx)
    });
    return ctx.reply(
      `🗳️ <b>PAID ADD VOTES</b>\n\n` +
      `👤 <b>Participant:</b> ${contestHtml(person[0].participant_name)}\n` +
      `💸 <b>Rate:</b> ₹1 = ${formatContestVotes(contest.paid_vote_rate)} vote(s)\n` +
      `🟡 <b>Deposit:</b> ₹${bal.deposit.toFixed(2)}  |  🟢 <b>Winning:</b> ₹${bal.winning.toFixed(2)}\n` +
      `💵 <b>Total Usable:</b> ₹${bal.total.toFixed(2)}\n\n` +
      `Kitna amount use karna hai? Amount ₹ mein bhejein (maximum ₹${bal.total.toFixed(2)}):`,
      { parse_mode: 'HTML' }
    );
  } catch (e) {
    console.error('Direct paid vote start:', e?.message || e);
    return ctx.reply('❌ Request process nahi ho saki. Dobara try karein.');
  }
}


// ---------------- LIVE BET GAMES (ARROW 1v1 & LUDO 6-PLAYER) + WITHDRAWAL ----------------
const ARROW_SLOTS = [
  { number: 1, icon: '🔴', name: 'RED' },
  { number: 2, icon: '⚪', name: 'WHITE' }
];

const LUDO_SLOTS = [
  { number: 1, icon: '🔴', name: 'RED' },
  { number: 2, icon: '🟢', name: 'GREEN' },
  { number: 3, icon: '🟡', name: 'YELLOW' },
  { number: 4, icon: '🔵', name: 'BLUE' },
  { number: 5, icon: '🟣', name: 'PURPLE' },
  { number: 6, icon: '🟠', name: 'ORANGE' }
];

function getBetSlotsConfig(gameType) {
  return gameType === 'ludo' ? LUDO_SLOTS : ARROW_SLOTS;
}

function userDisplayTag(userObj) {
  if (userObj?.username) return `@${String(userObj.username).replace(/^@/, '')}`;
  return userObj?.display_name || `User ${String(userObj?.telegram_id || '').slice(-4)}`;
}

async function getBetGame(gameId) {
  const rows = await supabaseTable(`zyntra_bet_games?select=*&id=eq.${Number(gameId)}&limit=1`);
  return rows?.[0] || null;
}

async function getBetGamePlayers(gameId) {
  return await supabaseTable(`zyntra_bet_players?select=*&game_id=eq.${Number(gameId)}&order=slot_number.asc`) || [];
}

function formatBetOpenPostText(game, players) {
  const slots = getBetSlotsConfig(game.game_type);
  const isArrow = game.game_type === 'arrow';
  const title = isArrow
    ? `🎯 <b>LIVE 1v1 BATTLE: RED vs WHITE</b>\n🔴⚪ 🎯`
    : `🎲 <b>LIVE 6-PLAYER LUDO BATTLE</b>\n🔴🟢🟡🔵🟣🟠 🎲`;

  const slotLines = slots.map(s => {
    const taken = players.find(p => Number(p.slot_number) === s.number);
    if (taken) {
      return `${s.icon} <b>${s.name}:</b> ${contestHtml(userDisplayTag(taken))} 🔒`;
    }
    return `${s.icon} <b>${s.name}:</b> Waiting...`;
  }).join('\n');

  const remaining = slots.length - players.length;
  const remText = remaining === 1
    ? `📌 <i>Ek player bacha hai, turant join karein!</i>`
    : `📌 <i>${remaining} players bache hain, turant join karein!</i>`;

  return (
    `${title}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `💵 <b>Entry Fee:</b> ${Number(game.entry_fee) === 0 ? '🆓 FREE (₹0.00)' : '₹' + Number(game.entry_fee).toFixed(2)}\n` +
    `🏆 <b>Winner Prize:</b> ₹${Number(game.winner_prize).toFixed(2)}${Number(game.entry_fee) === 0 ? ' (🟡 Deposit)' : ''}\n\n` +
    `${slotLines}\n\n` +
    `${remText}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `👑 <b>Regards: Bot Management</b>`
  );
}

function betOpenPostMarkup(game) {
  const btnText = game.game_type === 'arrow'
    ? '🎯 JOIN 1v1 MATCH NOW 🔴⚪'
    : '🎲 JOIN LUDO 6 PLAYERS BET 🎲';
  return Markup.inlineKeyboard([
    [Markup.button.url(btnText, contestBotLink(`bet_${game.id}`))]
  ]);
}

async function getBetBroadcastTargets(game) {
  const list = betBroadcastMessages.get(Number(game.id)) || [];
  if (list.length > 0) return list;
  if (game.telegram_chat_id && game.telegram_message_id) {
    return [{ chatId: String(game.telegram_chat_id), messageId: Number(game.telegram_message_id) }];
  }
  return [];
}

async function publishBetGamePost(game) {
  const allChannels = await getActiveChannels();
  const targets = (allChannels && allChannels.length > 0)
    ? allChannels
    : [await refreshChannel(game.channel_id)].filter(Boolean);
  if (!targets.length) throw new Error('BET_CHANNEL_NOT_FOUND');

  const players = await getBetGamePlayers(game.id);
  const text = formatBetOpenPostText(game, players);
  const markup = betOpenPostMarkup(game);

  const sentList = [];
  for (const ch of targets) {
    try {
      const msg = await bot.telegram.sendMessage(ch.channel_id, text, {
        parse_mode: 'HTML',
        ...markup
      });
      sentList.push({ chatId: String(msg.chat.id), messageId: msg.message_id });
    } catch (e) {
      console.error('Bet broadcast failed for channel:', ch.channel_id, e?.message || e);
    }
  }

  if (sentList.length > 0) {
    betBroadcastMessages.set(Number(game.id), sentList);
    await supabaseTable(`zyntra_bet_games?id=eq.${Number(game.id)}`, {
      method: 'PATCH',
      body: {
        telegram_chat_id: sentList[0].chatId,
        telegram_message_id: sentList[0].messageId
      }
    });
  }
  return sentList[0] || null;
}

async function executeLockedBetGame(game, players) {
  const channel = await refreshChannel(game.channel_id);
  if (!channel) return;
  const slots = getBetSlotsConfig(game.game_type);
  const isArrow = game.game_type === 'arrow';

  const playerLines = slots.map(s => {
    const p = players.find(x => Number(x.slot_number) === s.number);
    return `${s.icon} <b>${s.name}:</b> ${contestHtml(userDisplayTag(p))}`;
  }).join('\n');

  const lockedTitle = isArrow
    ? `🚨 <b>1v1 MATCH FULL & LOCKED!</b> 🚨`
    : `🚨 <b>6-PLAYER LUDO MATCH FULL & LOCKED!</b> 🚨`;
  const rollNotice = isArrow
    ? `⏳ <b>DART 🎯 ROLLING IN EXACT 5 SECONDS!</b>`
    : `⏳ <b>DICE 🎲 ROLLING IN EXACT 5 SECONDS!</b>`;

  const lockedText =
    `${lockedTitle}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `${playerLines}\n\n` +
    `${rollNotice}\n` +
    `━━━━━━━━━━━━━━━━━━`;

  const lockTargets = await getBetBroadcastTargets(game);
  if (lockTargets.length > 0) {
    for (const t of lockTargets) {
      await bot.telegram.editMessageText(
        t.chatId,
        Number(t.messageId),
        undefined,
        lockedText,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  } else {
    await bot.telegram.sendMessage(channel.channel_id, lockedText, { parse_mode: 'HTML' }).catch(() => {});
  }

  await new Promise(resolve => setTimeout(resolve, 5000));

  const emojiChar = isArrow ? '🎯' : '🎲';
  const diceMsg = await bot.telegram.sendDice(channel.channel_id, { emoji: emojiChar });
  const diceValue = Number(diceMsg?.dice?.value || 1);

  await new Promise(resolve => setTimeout(resolve, 3500));

  let winningSlotNumber;
  if (isArrow) {
    winningSlotNumber = (diceValue % 2 === 1) ? 1 : 2;
  } else {
    winningSlotNumber = Math.min(6, Math.max(1, diceValue));
  }

  const winningSlot = slots.find(s => s.number === winningSlotNumber) || slots[0];
  const winnerPlayer = players.find(p => Number(p.slot_number) === winningSlotNumber) || players[0];
  const prizeAmount = Number(game.winner_prize || 0);
  const completedAt = new Date().toISOString();

  await supabaseTable(`zyntra_bet_games?id=eq.${Number(game.id)}`, {
    method: 'PATCH',
    body: {
      status: 'completed',
      winner_telegram_id: String(winnerPlayer.telegram_id),
      winner_name: userDisplayTag(winnerPlayer),
      dice_value: diceValue,
      completed_at: completedAt
    }
  });

  const isFreeBet = Number(game.entry_fee || 0) === 0;
  const targetWalletType = isFreeBet ? 'deposit' : 'winning';
  const walletLabelText = isFreeBet ? '🟡 Deposit Wallet' : '🟢 Winning Wallet';

  await supabaseTable('zyntra_wallet_ledger', {
    method: 'POST',
    body: [{
      telegram_id: String(winnerPlayer.telegram_id),
      channel_id: Number(game.channel_id),
      entry_type: 'bet_win',
      amount: prizeAmount,
      note: `${isArrow ? 'Arrow 1v1' : 'Ludo 6P'} ${isFreeBet ? 'Free ' : ''}Bet #${game.id} Win`,
      wallet_type: targetWalletType
    }]
  });

  const otherPlayers = players
    .filter(p => String(p.telegram_id) !== String(winnerPlayer.telegram_id))
    .map(p => contestHtml(userDisplayTag(p)))
    .join(', ');

  const resultHeader = isArrow
    ? `🎯 <b>TARGET RESULT DECLARED!</b>\n(Score: ${diceValue}) 🎯`
    : `🎲 <b>DICE RESULT DECLARED!</b>\n(Dice Number: ${diceValue}) 🎲`;

  const resultText =
    `${resultHeader}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `🌟 <b>WINNING SIDE:</b> ${winningSlot.icon} <b>${winningSlot.name}</b>\n\n` +
    `👑 <b>WINNER:</b> ${contestHtml(userDisplayTag(winnerPlayer))} (<code>${winnerPlayer.telegram_id}</code>)\n` +
    `💰 <b>Prize Won:</b> ₹${prizeAmount.toFixed(2)}\n` +
    `💔 <b>Runner Up:</b> ${otherPlayers || '—'}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `💰 <b>Winner ke ${walletLabelText} me ₹${prizeAmount.toFixed(2)} successfully transfer ho chuka hai!</b>\n` +
    `👑 <b>Regards: Bot Management</b>`;

  const resultChannels = await getActiveChannels().catch(() => [channel]);
  for (const ch of (resultChannels && resultChannels.length ? resultChannels : [channel])) {
    await bot.telegram.sendMessage(ch.channel_id, resultText, { parse_mode: 'HTML' }).catch(() => {});
  }
  betBroadcastMessages.delete(Number(game.id));
  await bot.telegram.sendMessage(
    winnerPlayer.telegram_id,
    `🎉 <b>CONGRATULATIONS!</b>\n\nAapne <b>${isArrow ? 'Arrow 1v1' : 'Ludo 6-Player'} ${isFreeBet ? 'Free ' : ''}Bet #${game.id}</b> jeet liya hai!\n💰 <b>₹${prizeAmount.toFixed(2)}</b> aapke <b>${walletLabelText}</b> mein credit kar diya gaya hai.`,
    { parse_mode: 'HTML' }
  ).catch(() => {});
}

async function joinBetGameById(ctx, gameId) {
  try {
    const game = await getBetGame(gameId);
    if (!game || game.status !== 'open') {
      return ctx.reply('🔴 Ye bet match full ho chuka hai ya ab available nahi hai.');
    }

    const channel = await refreshChannel(game.channel_id);
    if (!channel) return ctx.reply('❌ Channel nahi mila.');

    try {
      const m = await bot.telegram.getChatMember(channel.channel_id, ctx.from.id);
      const ok = ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member);
      if (!ok) {
        return ctx.reply(`❌ Bet join karne ke liye pehle ${channel.channel_name} join karein.`, channelJoinKeyboard([channel]));
      }
    } catch {
      return ctx.reply(`❌ Bet join karne ke liye pehle ${channel.channel_name} join karein.`, channelJoinKeyboard([channel]));
    }

    await rememberUserChannel(ctx, channel).catch(() => {});
    setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });

    const players = await getBetGamePlayers(game.id);
    const uid = String(ctx.from.id);

    if (players.some(p => String(p.telegram_id) === uid)) {
      return ctx.reply('⚠️ Aap is bet match mein pehle hi join kar chuke hain!');
    }

    const slots = getBetSlotsConfig(game.game_type);
    if (players.length >= slots.length) {
      return ctx.reply('🔴 Ye bet match abhi full ho gaya hai.');
    }

    const takenNumbers = new Set(players.map(p => Number(p.slot_number)));
    const nextSlot = slots.find(s => !takenNumbers.has(s.number));
    if (!nextSlot) {
      return ctx.reply('🔴 Koi slot available nahi hai.');
    }

    const fee = Number(game.entry_fee);
    let remainingTotal = 0;
    if (fee > 0) {
      const deduction = await deductDualWalletForEntry(
        uid,
        channel.id,
        fee,
        'bet_entry',
        `${game.game_type === 'arrow' ? 'Arrow 1v1' : 'Ludo 6P'} Bet #${game.id} Entry`
      );

      if (!deduction.ok) {
        return ctx.reply(
          `❌ <b>Wallet Balance Kam Hai!</b>\n\n` +
          `Entry Fee: <b>₹${fee.toFixed(2)}</b>\n` +
          `🟡 Deposit: ₹${deduction.balance.deposit.toFixed(2)}\n` +
          `🟢 Winning: ₹${deduction.balance.winning.toFixed(2)}\n` +
          `💵 Total: ₹${deduction.balance.total.toFixed(2)}\n\n` +
          `Pehle <b>💳 Add Deposit</b> se balance add karein.`,
          { parse_mode: 'HTML' }
        );
      }
      remainingTotal = deduction.balance.total;
    } else {
      const bal = await getUserDualBalances(uid, channel.id);
      remainingTotal = bal.total;
    }

    const displayName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Player';
    const username = ctx.from.username ? `@${ctx.from.username}` : null;

    await supabaseTable('zyntra_bet_players', {
      method: 'POST',
      body: [{
        game_id: Number(game.id),
        slot_number: nextSlot.number,
        slot_label: `${nextSlot.icon} ${nextSlot.name}`,
        telegram_id: uid,
        username,
        display_name: displayName
      }]
    });

    const updatedPlayers = await getBetGamePlayers(game.id);
    await ctx.reply(
      `✅ <b>Bet Joined Successfully!</b>\n\n` +
      `🎮 <b>Game:</b> ${game.game_type === 'arrow' ? '🎯 Arrow 1v1' : '🎲 Ludo 6-Player'}\n` +
      `🏷️ <b>Your Side:</b> ${nextSlot.icon} ${nextSlot.name}\n` +
      `💸 <b>Entry Deducted:</b> ${fee === 0 ? '🆓 FREE (₹0.00)' : '₹' + fee.toFixed(2)}\n` +
      `💵 <b>Remaining Balance:</b> ₹${remainingTotal.toFixed(2)}`,
      { parse_mode: 'HTML' }
    );

    if (updatedPlayers.length >= slots.length) {
      await supabaseTable(`zyntra_bet_games?id=eq.${Number(game.id)}&status=eq.open`, {
        method: 'PATCH',
        body: { status: 'locked' }
      });
      void executeLockedBetGame(game, updatedPlayers).catch(err => console.error('Execute bet game error:', err));
    } else {
      const updatedText = formatBetOpenPostText(game, updatedPlayers);
      const markup = betOpenPostMarkup(game);
      const editTargets = await getBetBroadcastTargets(game);
      for (const t of editTargets) {
        await bot.telegram.editMessageText(
          t.chatId,
          Number(t.messageId),
          undefined,
          updatedText,
          { parse_mode: 'HTML', ...markup }
        ).catch(() => {});
      }
    }
  } catch (e) {
    console.error('Join bet game error:', e?.message || e);
    return ctx.reply('❌ Bet join karne mein dikkat aayi. Dobara try karein.');
  }
}

async function showLiveBetsMenu(ctx, channel) {
  if (!channel?.id) return ctx.reply('Pehle channel select karein.');
  const openGames = await supabaseTable(
    `zyntra_bet_games?select=*&channel_id=eq.${Number(channel.id)}&status=eq.open&order=created_at.desc&limit=15`
  );
  if (!openGames?.length) {
    return ctx.reply(
      `🎯 <b>LIVE BET GAMES</b>\n\n📢 Channel: ${contestHtml(channel.channel_name)}\n\nAbhi koi open live bet nahi chal rahi hai. Aap khud <b>🎲 Place Bet</b> se apni live bet laga sakte hain!`,
      { parse_mode: 'HTML' }
    );
  }
  const buttons = [];
  for (const g of openGames) {
    const players = await getBetGamePlayers(g.id);
    const feeText = Number(g.entry_fee) === 0 ? '🆓 FREE' : `Fee ₹${Number(g.entry_fee)}`;
    const label = g.game_type === 'arrow'
      ? `🎯 Arrow 1v1 · ${feeText} · Win ₹${Number(g.winner_prize)} (${players.length}/2)`
      : `🎲 Ludo 6P · ${feeText} · Win ₹${Number(g.winner_prize)} (${players.length}/6)`;
    buttons.push([Markup.button.callback(label, `bet_join_cb:${g.id}`)]);
  }
  return ctx.reply(
    `🎯 <b>JOIN LIVE BET</b>\n\n📢 Channel: ${contestHtml(channel.channel_name)}\nNeeche open matches mein se kisi ko bhi join karein:`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
  );
}

async function getActiveOpenBetInChannel(channelId) {
  const rows = await supabaseTable(
    `zyntra_bet_games?select=*&channel_id=eq.${Number(channelId)}&status=eq.open&order=created_at.desc&limit=1`
  );
  return rows?.[0] || null;
}

async function refundAndCancelBetGame(game, reasonText, cancelledByLabel = 'Admin') {
  const claimed = await supabaseTable(
    `zyntra_bet_games?id=eq.${Number(game.id)}&status=eq.open`,
    {
      method: 'PATCH',
      body: {
        status: 'cancelled',
        completed_at: new Date().toISOString()
      }
    }
  );
  if (!claimed?.length) {
    return { ok: false, alreadyProcessed: true, refundedCount: 0, totalRefunded: 0 };
  }

  // Delete the bet post from ALL channels where it was broadcast
  const delTargets = await getBetBroadcastTargets(game);
  for (const t of delTargets) {
    await bot.telegram.deleteMessage(
      t.chatId,
      Number(t.messageId)
    ).catch(err => console.warn('Bet post delete skipped:', game.id, t.chatId, err?.message || err));
  }
  betBroadcastMessages.delete(Number(game.id));

  const players = await getBetGamePlayers(game.id);
  const fee = Number(game.entry_fee || 0);
  const gameTitle = game.game_type === 'arrow' ? '🎯 Arrow 1v1' : '🎲 Ludo 6-Player';
  let refundedCount = 0;
  let totalRefunded = 0;

  for (const p of players) {
    if (fee > 0) {
      await supabaseTable('zyntra_wallet_ledger', {
        method: 'POST',
        body: [{
          telegram_id: String(p.telegram_id),
          channel_id: Number(game.channel_id),
          entry_type: 'bet_refund',
          amount: fee,
          note: `${gameTitle} Bet #${game.id} Cancelled Refund (${cancelledByLabel})`,
          wallet_type: 'deposit'
        }]
      });
      refundedCount++;
      totalRefunded = Math.round((totalRefunded + fee) * 100) / 100;

      await bot.telegram.sendMessage(
        p.telegram_id,
        `🔄 <b>BET MATCH CANCELLED & REFUNDED</b>\n\n` +
        `🎮 <b>Game:</b> ${gameTitle} (Match #${game.id})\n` +
        `📝 <b>Reason:</b> ${contestHtml(reasonText)}\n` +
        `💰 <b>Refunded Amount:</b> ₹${fee.toFixed(2)} <i>(Credited to 🟡 Deposit Wallet)</i>`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  }

  return { ok: true, refundedCount, totalRefunded };
}

let betExpirySweepRunning = false;
async function processDueBetGameExpiries() {
  if (betExpirySweepRunning) return;
  betExpirySweepRunning = true;
  try {
    const cutoff = encodeURIComponent(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    const dueGames = await supabaseTable(
      `zyntra_bet_games?select=*&status=eq.open&created_at=lte.${cutoff}&order=created_at.asc&limit=30`
    );
    for (const game of dueGames || []) {
      try {
        const res = await refundAndCancelBetGame(
          game,
          '24 ghante tak match full/complete nahi hua (Auto Expired)',
          '24h Auto-Cancel'
        );
        if (res.ok) {
          console.log(`Auto-cancelled expired bet #${game.id}, refunded ${res.refundedCount} player(s) (₹${res.totalRefunded})`);
        }
      } catch (err) {
        console.error(`Failed auto-cancelling bet #${game.id}:`, err?.message || err);
      }
    }
  } catch (e) {
    console.error('Bet 24h expiry sweep:', e?.message || e);
  } finally {
    betExpirySweepRunning = false;
  }
}

async function showCancelLiveBetAdminMenu(ctx, channel) {
  if (!channel?.id) return ctx.reply('Pehle channel select karein.');
  if (!(await isChannelPaymentAdmin(ctx.from.id, channel.id))) {
    return ctx.reply('❌ Permission nahi hai.');
  }
  const openGames = await supabaseTable(
    `zyntra_bet_games?select=*&channel_id=eq.${Number(channel.id)}&status=eq.open&order=created_at.desc&limit=10`
  );
  if (!openGames?.length) {
    return ctx.reply(
      `ℹ️ <b>CANCEL LIVE BET</b>\n\n📢 Channel: ${contestHtml(channel.channel_name)}\n\nAbhi is channel par koi active live bet nahi chal rahi hai.`,
      { parse_mode: 'HTML', ...channelAdminKeyboard() }
    );
  }

  const lines = [];
  const buttons = [];
  for (const g of openGames) {
    const players = await getBetGamePlayers(g.id);
    const maxP = g.game_type === 'arrow' ? 2 : 6;
    const label = g.game_type === 'arrow' ? '🎯 Arrow 1v1' : '🎲 Ludo 6-Player';
    lines.push(
      `• <b>Match #${g.id}</b> — ${label}\n` +
      `  💵 Fee: ₹${Number(g.entry_fee).toFixed(2)} | 🏆 Prize: ₹${Number(g.winner_prize).toFixed(2)} | 👥 Players: ${players.length}/${maxP}`
    );
    buttons.push([
      Markup.button.callback(`❌ Cancel & Refund Match #${g.id}`, `admin_bet_cancel:${g.id}`)
    ]);
  }

  return ctx.reply(
    `❌ <b>CANCEL LIVE BET</b>\n\n` +
    `📢 Channel: ${contestHtml(channel.channel_name)}\n\n` +
    `${lines.join('\n\n')}\n\n` +
    `Cancel karne par channel se post delete hoga aur sabhi joined players ko unka entry fee refund ho jayega:`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
  );
}

async function startCreateBetWizard(ctx, channel, isUserPlaced = false) {
  if (!channel?.id) return ctx.reply('Pehle channel select karein.');
  if (!isUserPlaced && !(await isChannelPaymentAdmin(ctx.from.id, channel.id))) {
    return ctx.reply('❌ Permission nahi hai.');
  }

  const uid = String(ctx.from.id);
  const existingOpenBet = await getActiveOpenBetInChannel(channel.id);

  if (existingOpenBet) {
    const players = await getBetGamePlayers(existingOpenBet.id);
    const maxP = existingOpenBet.game_type === 'arrow' ? 2 : 6;
    const gameLabel = existingOpenBet.game_type === 'arrow' ? '🎯 Arrow 1v1 (2 Players)' : '🎲 Ludo (6 Players)';

    // If user clicked "Place Bet" and THEY themselves created this active open bet, show Cancel Match & Refund option
    if (isUserPlaced && String(existingOpenBet.created_by) === uid) {
      return ctx.reply(
        `⚠️ <b>Aapki Ek Live Bet Pehle Se Active Hai!</b>\n\n` +
        `🆔 Match #${existingOpenBet.id} · ${gameLabel}\n` +
        `💵 Entry Fee: ₹${Number(existingOpenBet.entry_fee).toFixed(2)} · 🏆 Prize: ₹${Number(existingOpenBet.winner_prize).toFixed(2)}\n` +
        `👥 Players Joined: ${players.length}/${maxP}\n\n` +
        `Ek baar mein sirf 1 hi bet post ban sakti hai. Agar aap apna match cancel karna chahte hain to neeche button dabayein:`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('❌ Cancel Match & Refund', `user_bet_cancel:${existingOpenBet.id}`)]
          ])
        }
      );
    }

    // If admin created the bet (or another user created it), nobody can create a 2nd post until this one finishes or is cancelled
    return ctx.reply(
      `⚠️ <b>Is Channel Par Ek Live Bet Pehle Se Active Hai!</b>\n\n` +
      `🆔 Match #${existingOpenBet.id} · ${gameLabel}\n` +
      `💵 Entry Fee: ₹${Number(existingOpenBet.entry_fee).toFixed(2)} · 🏆 Prize: ₹${Number(existingOpenBet.winner_prize).toFixed(2)}\n` +
      `👥 Players Joined: ${players.length}/${maxP}\n\n` +
      `📌 Ek baar mein sirf <b>1 hi bet post</b> ban sakti hai (ya to Admin ya User).\n` +
      (isUserPlaced
        ? `👉 Aap <b>🎯 Join Live Bet</b> button se is match mein join kar sakte hain!`
        : `👉 Nayi bet banane se pehle <b>❌ Cancel Live Bet</b> se purani bet cancel karein ya match complete hone dein.`),
      { parse_mode: 'HTML' }
    );
  }

  setSession(ctx, {
    action: 'bet_select_game',
    channel,
    admin: !isUserPlaced,
    isUserPlaced
  });
  return ctx.reply(
    `${isUserPlaced ? '🎲 <b>PLACE YOUR BET</b>' : '🎮 <b>CREATE BET GAMES</b>'}\n\n` +
    `Kaunsa game create karna hai? Select karein:`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🎯 Arrow Bet (2 Players · 1v1)', 'bet_game_type:arrow')],
        [Markup.button.callback('🎲 Ludo Bet (6 Players)', 'bet_game_type:ludo')]
      ])
    }
  );
}

async function startWithdrawFlow(ctx, channel) {
  if (!channel?.id) return ctx.reply('Pehle channel select karein.');
  const bal = await getUserDualBalances(ctx.from.id, channel.id);
  if (bal.winning < 20) {
    return ctx.reply(
      `❌ <b>Withdrawal Available Nahi Hai</b>\n\n` +
      `🟢 <b>Winning Balance:</b> ₹${bal.winning.toFixed(2)}\n` +
      `🟡 <b>Deposit Balance:</b> ₹${bal.deposit.toFixed(2)} <i>(Non-withdrawable)</i>\n\n` +
      `⚠️ Withdraw sirf 🟢 <b>Winning Wallet</b> se hota hai aur minimum withdrawal <b>₹20.00</b> hai.`,
      { parse_mode: 'HTML' }
    );
  }
  setSession(ctx, {
    action: 'withdraw_method',
    channel,
    admin: isOwner(ctx)
  });
  return ctx.reply(
    `💸 <b>WITHDRAW WINNINGS</b>\n\n` +
    `🟢 <b>Withdrawable Balance:</b> ₹${bal.winning.toFixed(2)}\n` +
    `📌 <i>Minimum Withdrawal: ₹20.00 | Withdrawal Tax: 20%</i>\n\n` +
    `Payout method select karein:`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🏦 UPI Transfer', 'wd_method:upi')],
        [Markup.button.callback('🛒 Amazon Gift Card', 'wd_method:amazon')],
        [Markup.button.callback('▶️ Play Store Gift Card', 'wd_method:playstore')]
      ])
    }
  );
}

bot.action(/^bet_game_type:(arrow|ludo)$/, async ctx => {
  const s = getSession(ctx);
  if (!s || s.action !== 'bet_select_game' || !s.channel) {
    return ctx.answerCbQuery('Session expire ho gaya. Dobara button dabayein.', { show_alert: true });
  }
  const gameType = ctx.match[1];
  const maxPlayers = gameType === 'arrow' ? 2 : 6;
  setSession(ctx, {
    ...s,
    action: 'bet_entry_fee',
    gameType,
    maxPlayers
  });
  await ctx.answerCbQuery();
  if (s.isUserPlaced) {
    const bal = await getUserDualBalances(ctx.from.id, s.channel.id);
    return ctx.reply(
      `🎮 Game: <b>${gameType === 'arrow' ? '🎯 Arrow Bet (2 Players)' : '🎲 Ludo Bet (6 Players)'}</b>\n` +
      `💵 Your Total Wallet: <b>₹${bal.total.toFixed(2)}</b> (🟡 ₹${bal.deposit.toFixed(2)} + 🟢 ₹${bal.winning.toFixed(2)})\n\n` +
      `Har player ke liye Entry Fee (₹) kitni rakhni hai? Amount bhejein (aapke wallet se bhi itna hi katega).\n` +
      `<i>🏆 Winner Prize automatic set hoga: 2× Entry Fee (0% game tax)</i>`,
      { parse_mode: 'HTML' }
    );
  }
  return ctx.reply(
    `🎮 Game: <b>${gameType === 'arrow' ? '🎯 Arrow Bet (2 Players)' : '🎲 Ludo Bet (6 Players)'}</b>\n\n` +
    `Permanent Per-Player Entry Fee (₹) bhejein (example: 10 ya 20).\n` +
    `<i>🆓 Free Match ke liye <b>0</b> bhejein (0 entry par winner ko prize 🟡 Deposit Wallet mein milega).</i>`,
    { parse_mode: 'HTML' }
  );
});

bot.action(/^bet_join_cb:(\d+)$/, async ctx => {
  await ctx.answerCbQuery('Joining bet...');
  return joinBetGameById(ctx, Number(ctx.match[1]));
});

bot.action(/^wd_method:(upi|amazon|playstore)$/, async ctx => {
  const s = getSession(ctx);
  if (!s || s.action !== 'withdraw_method' || !s.channel) {
    return ctx.answerCbQuery('Session expire ho gaya. Withdraw button dobara dabayein.', { show_alert: true });
  }
  const method = ctx.match[1];
  const labels = {
    upi: '🏦 UPI Transfer',
    amazon: '🛒 Amazon Gift Card',
    playstore: '▶️ Google Play Store Gift Card'
  };
  await ctx.answerCbQuery();

  if (method === 'upi') {
    setSession(ctx, {
      ...s,
      action: 'withdraw_details',
      method,
      methodLabel: labels[method]
    });
    return ctx.reply(`Selected: <b>${labels[method]}</b>\n\nApni <b>UPI ID</b> bhejein (example: name@oksbi):\nCancel: /cancel`, { parse_mode: 'HTML' });
  }

  // Amazon & Play Store: NO mobile/email needed — code is delivered directly inside the bot after admin approval
  const bal = await getUserDualBalances(ctx.from.id, s.channel.id);
  setSession(ctx, {
    ...s,
    action: 'withdraw_amount',
    method,
    methodLabel: labels[method],
    payoutDetails: 'In-Bot Redeem Code'
  });
  return ctx.reply(
    `Selected: <b>${labels[method]}</b>\n\n` +
    `🎁 <i>Redeem code aapko seedha isi bot chat mein milega (email/mobile ki zaroorat nahi).</i>\n\n` +
    `💰 Kitna amount withdraw karna hai?\n` +
    `🟢 Available Winning Balance: <b>₹${bal.winning.toFixed(2)}</b>\n` +
    `📌 Minimum: <b>₹20.00</b>\n\n` +
    `Amount ₹ mein bhejein:\nCancel: /cancel`,
    { parse_mode: 'HTML' }
  );
});

bot.action(/^wd_approve:(\d+)$/, async ctx => {
  try {
    const rows = await supabaseTable(`zyntra_withdraw_requests?select=*&id=eq.${Number(ctx.match[1])}&limit=1`);
    const r = rows?.[0];
    if (!r) return ctx.answerCbQuery('Request nahi mili.', { show_alert: true });
    if (!(await isChannelPaymentAdmin(ctx.from.id, r.channel_id))) {
      return ctx.answerCbQuery('Permission nahi hai.', { show_alert: true });
    }
    if (r.status !== 'pending') {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      return ctx.answerCbQuery(`Already ${r.status.toUpperCase()}`, { show_alert: true });
    }
    if (r.method === 'amazon' || r.method === 'playstore') {
      setSession(ctx, {
        action: 'withdraw_approve_code',
        request: r,
        review_chat_id: ctx.chat.id,
        review_message_id: ctx.callbackQuery.message.message_id
      });
      await ctx.answerCbQuery();
      const cardLabel = r.method === 'amazon' ? '🛒 Amazon Gift Card' : '▶️ Google Play Store Gift Card';
      return ctx.reply(
        `✅ <b>APPROVE ${cardLabel} #${r.id}</b>\n\n` +
        `💰 Amount: <b>₹${Number(r.amount).toFixed(2)}</b>\n` +
        `👤 User ID: <code>${r.telegram_id}</code>\n\n` +
        `Ab <b>Redeem Code</b> paste/send karein. Bot ye code seedha user ko bhej dega:\n\n` +
        `Cancel: /cancel`,
        { parse_mode: 'HTML' }
      );
    }
    await supabaseTable(`zyntra_withdraw_requests?id=eq.${r.id}`, {
      method: 'PATCH',
      body: {
        status: 'approved',
        reviewed_by: String(ctx.from.id),
        reviewed_at: new Date().toISOString()
      }
    });
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    await ctx.answerCbQuery('Withdrawal Approved!');
    await bot.telegram.sendMessage(
      r.telegram_id,
      `✅ <b>WITHDRAWAL APPROVED!</b>\n\n` +
      `🆔 Request #${r.id}\n` +
      `💰 Amount: <b>₹${Number(r.amount).toFixed(2)}</b>\n` +
      `💳 Method: ${r.method.toUpperCase()}\n` +
      `📩 Details: <code>${contestHtml(r.payout_details)}</code>\n\n` +
      `Aapka payout process kar diya gaya hai!`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
    return ctx.reply(`✅ Withdraw Request #${r.id} APPROVED.`);
  } catch (e) {
    console.error('Withdraw approve:', e);
    return ctx.answerCbQuery('Error occurred.', { show_alert: true });
  }
});

bot.action(/^wd_reject:(\d+)$/, async ctx => {
  try {
    const rows = await supabaseTable(`zyntra_withdraw_requests?select=*&id=eq.${Number(ctx.match[1])}&limit=1`);
    const r = rows?.[0];
    if (!r) return ctx.answerCbQuery('Request nahi mili.', { show_alert: true });
    if (!(await isChannelPaymentAdmin(ctx.from.id, r.channel_id))) {
      return ctx.answerCbQuery('Permission nahi hai.', { show_alert: true });
    }
    if (r.status !== 'pending') {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      return ctx.answerCbQuery(`Already ${r.status.toUpperCase()}`, { show_alert: true });
    }
    setSession(ctx, {
      action: 'withdraw_reject_reason',
      request: r,
      review_chat_id: ctx.chat.id,
      review_message_id: ctx.callbackQuery.message.message_id
    });
    await ctx.answerCbQuery();
    return ctx.reply(`Withdraw Request #${r.id} reject karne ka reason bhejein (amount user ke 🟢 Winning Wallet mein refund ho jayega):`);
  } catch (e) {
    console.error('Withdraw reject:', e);
    return ctx.answerCbQuery('Error occurred.', { show_alert: true });
  }
});


bot.action(/^admin_bet_cancel:(\d+)$/, async ctx => {
  try {
    const gameId = Number(ctx.match[1]);
    const game = await getBetGame(gameId);
    if (!game) {
      return ctx.answerCbQuery('Bet match nahi mila.', { show_alert: true });
    }
    if (!(await isChannelPaymentAdmin(ctx.from.id, game.channel_id))) {
      return ctx.answerCbQuery('Permission nahi hai.', { show_alert: true });
    }
    if (game.status !== 'open') {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      return ctx.answerCbQuery('Ye match pehle hi lock ya cancel ho chuka hai.', { show_alert: true });
    }
    await ctx.answerCbQuery('Cancelling bet & refunding players...');
    const res = await refundAndCancelBetGame(
      game,
      'Admin ne Live Bet cancel kar diya',
      'Admin Cancelled'
    );
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    if (!res.ok) {
      return ctx.reply('ℹ️ Ye match pehle hi process ho chuka hai.', channelAdminKeyboard());
    }
    return ctx.reply(
      `✅ <b>Live Bet Match #${game.id} Cancelled!</b>\n\n` +
      `🗑️ Channel post delete kar diya gaya hai.\n` +
      `👥 Players Refunded: <b>${res.refundedCount}</b>\n` +
      `💰 Total Refunded: <b>₹${res.totalRefunded.toFixed(2)}</b>`,
      { parse_mode: 'HTML', ...channelAdminKeyboard() }
    );
  } catch (e) {
    console.error('Admin bet cancel:', e);
    return ctx.answerCbQuery('Cancel karne mein error aaya.', { show_alert: true });
  }
});

bot.action(/^user_bet_cancel:(\d+)$/, async ctx => {
  try {
    const gameId = Number(ctx.match[1]);
    const game = await getBetGame(gameId);
    if (!game) {
      return ctx.answerCbQuery('Bet match nahi mila.', { show_alert: true });
    }
    const uid = String(ctx.from.id);
    // User can only cancel if they themselves created this match (admin-created matches cannot be cancelled by users)
    if (String(game.created_by) !== uid) {
      return ctx.answerCbQuery('❌ Sirf match creator hi is bet ko cancel kar sakta hai.', { show_alert: true });
    }
    if (game.status !== 'open') {
      await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      return ctx.answerCbQuery('Ye match ab cancel nahi ho sakta (full/completed).', { show_alert: true });
    }
    await ctx.answerCbQuery('Cancelling your match & refunding...');
    const res = await refundAndCancelBetGame(
      game,
      'Match creator ne bet cancel kar diya',
      'User Cancelled'
    );
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    if (!res.ok) {
      return ctx.reply('ℹ️ Ye match pehle hi process ho chuka hai.');
    }
    return ctx.reply(
      `✅ <b>Aapka Bet Match #${game.id} Cancel Ho Gaya!</b>\n\n` +
      `🗑️ Channel se post delete kar diya gaya hai.\n` +
      `💰 Aapka entry fee <b>₹${Number(game.entry_fee).toFixed(2)}</b> wallet mein refund kar diya gaya hai.`,
      { parse_mode: 'HTML' }
    );
  } catch (e) {
    console.error('User bet cancel:', e);
    return ctx.answerCbQuery('Cancel karne mein error aaya.', { show_alert: true });
  }
});

bot.action(/^wh_cat:(\d+):(deposit|voting|bet|withdraw|refund)$/, async ctx => {
  try {
    return await showWalletHistoryCategory(ctx, Number(ctx.match[1]), ctx.match[2]);
  } catch (e) {
    console.error('Wallet history category:', e);
    return ctx.answerCbQuery('History load nahi hui.', { show_alert: true });
  }
});

bot.action(/^wh_menu:(\d+)$/, async ctx => {
  try {
    const cid = Number(ctx.match[1]) || 0;
    await ctx.answerCbQuery();
    const msg =
      `📜 <b>GLOBAL WALLET HISTORY</b>\n` +
      `<i>(Sabhi channels ke transactions ek jagah)</i>\n\n` +
      `Kis category ki history dekhni hai? Neeche se select karein:`;
    return await ctx.editMessageText(msg, { parse_mode: 'HTML', ...walletHistoryMenuKeyboard(cid) });
  } catch (e) {
    console.error('Wallet history menu:', e);
    return ctx.answerCbQuery('Error occurred.', { show_alert: true });
  }
});

// ---------------- END LIVE BET GAMES + WITHDRAWAL ----------------

bot.start(async ctx => {
  const payload = String(ctx.startPayload || '');
  const mContest = payload.match(/^contest_(\d+)$/);
  if (mContest) return registerContestStart(ctx, Number(mContest[1]));
  const mPaid = payload.match(/^paid_(\d+)_(\d+)$/);
  if (mPaid) return startPaidVoteDirect(ctx, Number(mPaid[1]), Number(mPaid[2]));
  const mBet = payload.match(/^bet_(\d+)$/);
  if (mBet) return joinBetGameById(ctx, Number(mBet[1]));
  const mRef = payload.match(/^ref_(\d{5,20})$/);
  if (mRef) {
    await registerReferralInvite(ctx, mRef[1]);
  }
  return showMainMenu(ctx);
});

bot.command("cancel", async ctx => {
  const previous = getSession(ctx);
  if (!isOwner(ctx) && previous?.admin && previous?.channel && await isChannelPaymentAdmin(ctx.from.id, previous.channel.id).catch(() => false)) {
    setSession(ctx, { action: "active_channel", channel: previous.channel, admin: true });
    return ctx.reply("❌ Action cancel kar diya gaya.", channelAdminKeyboard());
  }
  sessions.delete(String(ctx.from.id));
  return ctx.reply("❌ Action cancel kar diya gaya.", isOwner(ctx) ? ownerKeyboard() : userKeyboard());
});

bot.action(/^ann_manage:(create|emoji|edit|delete|auto|back)$/, async ctx => {
  const action = ctx.match[1];
  const session = getSession(ctx) || {};
  const channel = isOwner(ctx) ? null : session.channel;
  if (!isOwner(ctx) && (!session.admin || !channel)) return ctx.answerCbQuery("Permission nahi hai.", { show_alert: true });
  await ctx.answerCbQuery();
  if (action === "back") {
    setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
    return ctx.reply("📣 ANNOUNCEMENT MANAGER", announcementManagerKeyboard());
  }
  if (action === "auto") {
    setSession(ctx, { action: "announcement_auto_delete_default_hours", channel, admin: Boolean(channel) });
    const settings = await getAnnouncementAutoDeleteSettings(channel);
    return ctx.reply(`⏱️ Future post auto-delete setting\nCurrent: ${Number(settings.auto_delete_hours || 0) > 0 ? `${settings.auto_delete_hours} hours` : "OFF"}\n\n1–47 hours bhejein. OFF karne ke liye 0 bhejein. Ye sirf naye posts par apply hoga. Cancel: /cancel`);
  }
  if (action === "create") {
    setSession(ctx, { action: channel ? "admin_announcement" : "announcement_global", channel, admin: Boolean(channel) });
    return ctx.reply("📣 Announcement message bhejein. Create ka existing format same rahega. Cancel: /cancel");
  }
  if (action === "emoji") {
    setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
    return showEmojiEditor(ctx, channel);
  }
  setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
  return listManagedAnnouncements(ctx, action, channel);
});

bot.action(/^ann_pick:(edit|delete):(\d+)$/, async ctx => {
  const mode = ctx.match[1], id = Number(ctx.match[2]);
  const a = await getAnnouncement(id);
  if (!a) return ctx.answerCbQuery("Post nahi mila.", { show_alert: true });
  const session = getSession(ctx) || {};
  const allowed = isOwner(ctx) ? a.scope === "global" : Boolean(session.admin && session.channel && a.scope === "channel" && Number(a.channel_id) === Number(session.channel.id));
  if (!allowed) return ctx.answerCbQuery("Permission nahi hai.", { show_alert: true });
  await ctx.answerCbQuery();
  if (mode === "edit") {
    setSession(ctx, { action: "announcement_edit_text", announcementId: id, channel: session.channel, admin: session.admin });
    return ctx.reply(`✏️ Post #${id} ka corrected message bhejein. Cancel: /cancel\n\nCurrent post:\n${a.message_text}`);
  }
  return ctx.reply(`🗑️ Post #${id} — Delete option select karein:`, Markup.inlineKeyboard([
    [Markup.button.callback("1. Permanent Delete Now", `ann_delete_mode:permanent:${id}`)],
    [Markup.button.callback("2. Automatic Delete Timer", `ann_delete_mode:auto:${id}`)],
    [Markup.button.callback("Cancel", "ann_manage:back")]
  ]));
});

bot.action("ann_emoji_add", async ctx => {
  const session = getSession(ctx) || {};
  const channel = isOwner(ctx) ? null : session.channel;
  if (!isOwner(ctx) && (!session.admin || !channel)) return ctx.answerCbQuery("Permission nahi hai.", { show_alert: true });
  setSession(ctx, { action: "announcement_add_emoji_global", channel, admin: Boolean(channel) });
  await ctx.answerCbQuery();
  return ctx.reply("➕ Add karne wala ek emoji bhejein. Cancel: /cancel");
});

bot.action("ann_emoji_remove", async ctx => {
  const session = getSession(ctx) || {};
  const channel = isOwner(ctx) ? null : session.channel;
  if (!isOwner(ctx) && (!session.admin || !channel)) return ctx.answerCbQuery("Permission nahi hai.", { show_alert: true });
  setSession(ctx, { action: "announcement_remove_emoji_global", channel, admin: Boolean(channel) });
  await ctx.answerCbQuery();
  return ctx.reply("➖ Jo emoji hatana hai, wahi ek emoji bhejein. Cancel: /cancel");
});

async function canManageAnnouncement(ctx, announcement) {
  if (!announcement) return false;
  if (isOwner(ctx)) return true;
  return isChannelPaymentAdmin(ctx.from.id).catch(() => false);
}

bot.action(/^ann_delete_mode:(permanent|auto):(\d+)$/, async ctx => {
  const mode = ctx.match[1], id = Number(ctx.match[2]);
  const announcement = await getAnnouncement(id);
  if (!await canManageAnnouncement(ctx, announcement)) return ctx.answerCbQuery("Permission nahi hai.", { show_alert: true });
  await ctx.answerCbQuery();
  if (mode === "permanent") {
    const result = await deleteAnnouncementEverywhere(id);
    return ctx.reply(`🗑️ Post #${id} ka database data permanently delete kar diya.\nTelegram copies deleted: ${result.deleted}\nTelegram copies not deleted: ${result.failed}\n\nNote: Telegram ki official API 48 ghante se purane messages ko delete karne ki permission nahi deti; is limit ko bot remove nahi kar sakta.`);
  }
  setSession(ctx, { action: "announcement_auto_delete_hours", announcementId: id, channel: getSession(ctx)?.channel || null, admin: Boolean(getSession(ctx)?.admin) });
  return ctx.reply("⏱️ Kitne ghante baad post aur uska database data permanently delete karna hai?\nExample: 2\nMaximum: 47 hours (Telegram ki message deletion limit ke karan).\nCancel: /cancel");
});

bot.action(/^ann_react:(\d+):(e\d+|like|heart|laugh|fire)$/, async ctx => {
  const id = Number(ctx.match[1]);
  const rawReaction = ctx.match[2];
  const emojiIndex = rawReaction.startsWith("e") ? Number(rawReaction.slice(1)) : ({ like: 0, heart: 1, laugh: 2, fire: 3 }[rawReaction]);
  try {
    const announcementRows = await supabaseTable(`zyntra_announcements?id=eq.${id}&select=id,scope,channel_id,reaction_emojis`);
    const announcement = announcementRows?.[0];
    if (!announcement) return ctx.answerCbQuery("Announcement nahi mila.", { show_alert: true });
    const emojis = Array.isArray(announcement.reaction_emojis) && announcement.reaction_emojis.length ? announcement.reaction_emojis : DEFAULT_ANNOUNCEMENT_EMOJIS;
    const reaction = emojis[emojiIndex];
    if (!reaction) return ctx.answerCbQuery("Emoji option available nahi hai.", { show_alert: true });
    if (announcement.scope === "channel") {
      const membership = await supabaseTable(`zyntra_user_channels?select=telegram_id&telegram_id=eq.${ctx.from.id}&channel_id=eq.${announcement.channel_id}`);
      if (!membership?.length) return ctx.answerCbQuery("Ye channel announcement aapke liye nahi hai.", { show_alert: true });
    } else {
      const knownUser = await supabaseTable(`zyntra_bot_users?select=telegram_id&telegram_id=eq.${ctx.from.id}`);
      if (!knownUser?.length) return ctx.answerCbQuery("Pehle bot start karein.", { show_alert: true });
    }
    await supabaseTable("zyntra_announcement_reactions?on_conflict=announcement_id,telegram_id", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: [{ announcement_id: id, telegram_id: String(ctx.from.id), reaction }]
    });
    await refreshAnnouncementMessages(id);
    return ctx.answerCbQuery("Reaction update ho gaya.");
  } catch (e) {
    console.error("Announcement reaction:", e);
    return ctx.answerCbQuery("Reaction save nahi ho saka.", { show_alert: true });
  }
});

bot.action(/^ann_comments:(\d+)$/, async ctx => {
  await ctx.answerCbQuery();
  return showAnnouncementComments(ctx, Number(ctx.match[1]));
});

bot.action(/^ann_comment:(\d+)$/, async ctx => {
  const id = Number(ctx.match[1]);
  const rows = await supabaseTable(`zyntra_announcements?id=eq.${id}&select=id,scope,channel_id,reaction_emojis`);
  const a = rows?.[0];
  if (!a) return ctx.answerCbQuery("Announcement nahi mila.", { show_alert: true });
  if (a.scope === "channel") {
    const mapped = await supabaseTable(`zyntra_user_channels?select=telegram_id&telegram_id=eq.${ctx.from.id}&channel_id=eq.${a.channel_id}`);
    if (!mapped?.length) return ctx.answerCbQuery("Ye channel announcement aapke liye nahi hai.", { show_alert: true });
  } else {
    const known = await supabaseTable(`zyntra_bot_users?select=telegram_id&telegram_id=eq.${ctx.from.id}`);
    if (!known?.length) return ctx.answerCbQuery("Pehle bot start karein.", { show_alert: true });
  }
  await ctx.answerCbQuery();
  const prompt = await ctx.reply("💬 Apna comment bhejein.");
  setSession(ctx, {
    action: "announcement_comment",
    announcementId: id,
    threadChatId: ctx.callbackQuery.message?.chat?.id,
    threadMessageId: ctx.callbackQuery.message?.message_id,
    promptMessageId: prompt.message_id
  });
  return;
});

bot.action("check_membership", async ctx => {
  await ctx.answerCbQuery("Membership check ho rahi hai...");

  try {
    const channels = await getActiveChannels();
    const joined = await getJoinedChannels(ctx, channels);
    await showUserChannelPicker(ctx, channels, joined);

  } catch (e) {
    console.error(e);
    await ctx.reply("Membership check nahi ho saka. /start dobara karein.");
  }
});

bot.action(/^select_owner_channel:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  try {
    const channels = await loadOwnerChannels();

    const channel = channels.find(
      c => String(c.id) === String(ctx.match[1])
    );

    if (!channel) {
      return ctx.answerCbQuery(
        "Channel available nahi hai.",
        { show_alert: true }
      );
    }

    await ctx.answerCbQuery("Channel selected");

    return showChannelDashboard(ctx, channel, true);

  } catch (e) {
    console.error(e);
    return ctx.answerCbQuery(
      "Selection failed",
      { show_alert: true }
    );
  }
});

bot.action(/^show_channel_admins:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const channels = await loadOwnerChannels();

  const channel = channels.find(
    c => String(c.id) === String(ctx.match[1])
  );

  if (!channel) {
    return ctx.answerCbQuery(
      "Channel not found",
      { show_alert: true }
    );
  }

  await ctx.answerCbQuery();

  return showChannelAdmins(ctx, channel);
});

bot.action(/^remove_channel_admin:(\d+):(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  try {
    const channelId = ctx.match[1];
    const targetId = ctx.match[2];

    if (targetId === OWNER_ID) {
      return ctx.answerCbQuery(
        "Owner ko remove nahi kiya ja sakta.",
        { show_alert: true }
      );
    }

    const result = await supabaseRpc("set_channel_admin", {
      p_owner_telegram_id: OWNER_ID,
      p_channel_id: channelId,
      p_admin_telegram_id: targetId,
      p_action: "remove"
    });

    if (!result?.ok) {
      return ctx.answerCbQuery(
        result?.message || result?.error || "Remove failed",
        { show_alert: true }
      );
    }

    await ctx.answerCbQuery("Admin removed");

    const channel = (await loadOwnerChannels()).find(
      c => String(c.id) === String(channelId)
    );

    if (channel) return showChannelAdmins(ctx, channel);

    return ctx.reply("✅ Admin remove ho gaya.", ownerKeyboard());

  } catch (e) {
    console.error("Remove channel admin:", e);

    return ctx.answerCbQuery(
      "Admin remove nahi hua.",
      { show_alert: true }
    );
  }
});

bot.action(/^add_channel_admin:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  const channel = (await loadOwnerChannels()).find(
    c => String(c.id) === String(ctx.match[1])
  );

  if (!channel) {
    return ctx.answerCbQuery("Channel not found", { show_alert: true });
  }

  await ctx.answerCbQuery();

  setSession(ctx, {
    action: "admin_target",
    channel
  });

  return ctx.reply(
    "Naye admin ka Telegram numeric ID bhejein.\nFormat: 123456789 add\nCancel: /cancel"
  );
});

bot.action(/^remove_channel:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery("Owner only.", { show_alert: true });
  }

  try {
    const id = ctx.match[1];

    const channel = (await loadOwnerChannels()).find(
      c => String(c.id) === String(id)
    );

    if (!channel) {
      return ctx.answerCbQuery("Channel not found", { show_alert: true });
    }

    await ctx.answerCbQuery();

    setSession(ctx, {
      action: "confirm_channel_removal",
      channel
    });

    return ctx.reply(
      `⚠️ PERMANENT DELETE\n\nChannel: ${channel.channel_name}\n\nConfirm karne ke liye exactly bhejein:\nDELETE ${channel.channel_id}\n\nCancel: /cancel`
    );

  } catch (e) {
    console.error(e);

    return ctx.answerCbQuery(
      "Channel select nahi ho saka.",
      { show_alert: true }
    );
  }
});

bot.action(/^select_channel:(\d+)$/, async ctx => {
  try {
    const channels = await getActiveChannels();

    const channel = channels.find(
      c => String(c.id) === String(ctx.match[1])
    );

    if (!channel) {
      return ctx.answerCbQuery(
        "Channel available nahi hai.",
        { show_alert: true }
      );
    }

    const adminChannels = await getAdminChannels(ctx.from.id);

    const isChannelAdmin = adminChannels.some(
      c => String(c.id) === String(channel.id)
    );

    if (!isChannelAdmin) {
      const member = await bot.telegram.getChatMember(
        channel.channel_id,
        ctx.from.id
      );

      if (
        !(
          ["creator", "administrator", "member"].includes(member.status) ||
          (member.status === "restricted" && member.is_member)
        )
      ) {
        await ctx.answerCbQuery(
          "Pehle channel join karein.",
          { show_alert: true }
        );

        return ctx.reply(
          "Is channel ko join karne ke baad /start karein.",
          channelJoinKeyboard([channel])
        );
      }
    }

    await ctx.answerCbQuery("Channel selected");

    return showChannelDashboard(
      ctx,
      channel,
      isChannelAdmin
    );

  } catch (e) {
    console.error("Channel selection:", e);

    return ctx.answerCbQuery(
      "Selection failed",
      { show_alert: true }
    );
  }
});


bot.on('photo', async ctx => {
  const s=getSession(ctx);
  if(!s) return;
  if(s.action==='zyntra_ai_chat') {
    const p=ctx.message.photo[ctx.message.photo.length-1];
    const caption=(ctx.message.caption || "").trim();
    return processZyntraAiMedia(ctx, s, p.file_id, "image/jpeg", caption, p.file_size || 0);
  }
  if(s.action==='scanner_upload_qr' && isOwner(ctx)) {
    const p=ctx.message.photo[ctx.message.photo.length-1];
    setSession(ctx,{action:'scanner_account_name',channel:s.channel,qr_file_id:p.file_id});
    return ctx.reply('Account holder ka exact name bhejein:');
  }
  if(s.action==='deposit_screenshot') {
    let waiting;
    try {
      waiting = await ctx.reply('⏳ Payment screenshot verify ho raha hai...');
      return await createDepositRequest(ctx,s,ctx.message.photo[ctx.message.photo.length-1]);
    } catch(e){console.error('Deposit screenshot:',e);return ctx.reply('❌ Screenshot process nahi ho saka. Dobara clear image bhejein.');}
    finally { if(waiting?.message_id) await ctx.telegram.deleteMessage(ctx.chat.id,waiting.message_id).catch(()=>{}); }
  }
});



bot.on('video', async ctx => {
  const s = getSession(ctx);
  if (!s || s.action !== 'zyntra_ai_chat') return;
  const v = ctx.message.video;
  const caption = (ctx.message.caption || "").trim();
  return processZyntraAiMedia(ctx, s, v.file_id, v.mime_type || "video/mp4", caption, v.file_size || 0);
});

bot.on('document', async ctx => {
  const s = getSession(ctx);
  if (!s) return;
  if (s.action === 'hosting_upload_file') {
    const doc = ctx.message.document;
    const fname = String(doc.file_name || "").toLowerCase();
    if (!fname.endsWith(".js") && !fname.endsWith(".py")) {
      return ctx.reply("❌ Sirf <b>.js</b> ya <b>.py</b> file upload karein.", { parse_mode: "HTML" });
    }
    const link = await ctx.telegram.getFileLink(doc.file_id);
    const resp = await fetch(link.href);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (fname.endsWith(".py")) {
      const pyText = buf.toString("utf8");
      if (/^\s*(?:from\s+telegram|import\s+telegram|from\s+telebot|import\s+telebot|from\s+aiogram|import\s+aiogram|from\s+pyrogram|import\s+pyrogram)/m.test(pyText)) {
        setSession(ctx, { action: "active_channel", channel: s.channel || null, admin: Boolean(s.admin) });
        await ctx.reply(
          "⚠️ <b>Is Python file mein external library detect hui hai</b> (<code>telegram</code> / <code>telebot</code> / <code>aiogram</code> / <code>pyrogram</code>), jo is hosting server par installed nahi hai — isliye <code>ModuleNotFoundError</code> aayega.\n\n" +
          "✅ <b>Solution:</b>\n" +
          "1. <b>Edit Welcome &amp; Auto-Reply</b> (No-Code Template mode) use karein, ya\n" +
          "2. Zero-dependency Python (<code>urllib</code>) ya Node.js (<code>index.js</code>) file upload karein.",
          { parse_mode: "HTML" }
        );
        return showHostingMenu(ctx);
      }
    }
    const wsDir = getBotWorkspaceDir(s.hostedBotId);
    fs.mkdirSync(wsDir, { recursive: true });
    const targetName = fname.endsWith(".py") ? "bot.py" : "index.js";
    fs.writeFileSync(path.join(wsDir, targetName), buf);
    await setOwnerSetting(`hosted_code_${Number(s.hostedBotId)}`, {
      fileName: targetName,
      contentBase64: buf.toString("base64"),
      updated_at: new Date().toISOString()
    }).catch(() => {});
    setSession(ctx, { action: "active_channel", channel: s.channel || null, admin: Boolean(s.admin) });
    let restarted = false;
    if (hostedBotRunners.has(Number(s.hostedBotId))) {
      const rows = await supabaseTable(`zyntra_user_hosted_bots?select=*&id=eq.${Number(s.hostedBotId)}&limit=1`).catch(() => []);
      if (rows?.[0]) {
        const r = await startHostedBotRuntime(rows[0]);
        restarted = Boolean(r?.ok);
      }
    }
    await ctx.reply(
      restarted
        ? `✅ Code saved as <code>${targetName}</code> aur bot <b>auto-restart</b> ho gaya!`
        : `✅ Code saved as <code>${targetName}</code>! Ab <b>▶️ Start</b> dabakar run karein.`,
      { parse_mode: "HTML" }
    );
    return showHostingMenu(ctx);
  }
  if (s.action !== 'zyntra_ai_chat') return;
  const doc = ctx.message.document;
  const mime = doc.mime_type || "";
  if (mime.startsWith("image/") || mime.startsWith("video/") || mime === "application/pdf") {
    const caption = (ctx.message.caption || "").trim();
    return processZyntraAiMedia(ctx, s, doc.file_id, mime, caption, doc.file_size || 0);
  }
  return ctx.reply("⚠️ Abhi Zyntra AI sirf Image, Video aur PDF files ko read kar sakta hai.");
});

async function resolveUserActiveChannel(ctx, uid, session) {
  if (session?.channel) {
    return { action: "active_channel", channel: session.channel, admin: Boolean(session.admin) };
  }
  if (session?.action === "active_channel" && session.channel) {
    return session;
  }
  try {
    const remembered = await supabaseTable(
      `zyntra_user_channels?select=channel_id&telegram_id=eq.${encodeURIComponent(uid)}&order=updated_at.desc&limit=1`
    ).catch(() => []);
    const lastId = remembered?.[0]?.channel_id;
    if (lastId != null) {
      const ch = await refreshChannel(lastId).catch(() => null);
      if (ch) {
        let admin = isOwner(ctx);
        if (!admin) {
          const adminChannels = await getAdminChannels(uid).catch(() => []);
          admin = adminChannels.some(c => String(c.id) === String(ch.id));
          if (!admin) {
            const member = await bot.telegram.getChatMember(ch.channel_id, ctx.from.id).catch(() => null);
            const joined = member && (["creator", "administrator", "member"].includes(member.status) || (member.status === "restricted" && member.is_member));
            if (!joined) return null;
          }
        }
        const restored = { action: "active_channel", channel: ch, admin };
        sessions.set(uid, restored);
        return restored;
      }
    }
  } catch (e) {
    console.error("Auto-restore channel failed:", e?.message || e);
  }
  return null;
}

bot.on("text", async ctx => {
  const text = ctx.message.text.trim();

  if (text.startsWith("/")) return;

  const uid = String(ctx.from.id);
  let session = getSession(ctx);

  // A user can enter a deposit amount or send its screenshot without being an admin.
  // Deposit review actions remain restricted to the owner / selected channel admins.
  if (session?.action === "deposit_amount" && [
    ...Object.values(BUTTONS.user), ...Object.values(BUTTONS.admin),
    "👑 Owner Panel", "🛡️ Admin Panel"
  ].map(cleanButton).includes(cleanButton(text))) {
    sessions.set(uid, { action: "active_channel", channel: session.channel, admin: false });
    session = getSession(ctx);
  }

  if (session && session.action === "tool_input") {
    return processToolInput(ctx, session, text);
  }

  if (session && session.action === "zyntra_ai_chat") {
    const handled = await processZyntraAiChat(ctx, session, text);
    if (handled) return;
    session = getSession(ctx);
  }

  if (session) {
    const adminSession = Boolean(session.admin && session.channel) &&
      await isChannelPaymentAdmin(uid, session.channel.id).catch(() => false);
    const userDepositSession = ["deposit_amount", "deposit_screenshot"].includes(session.action);
    const userPromoSession = session.action === "promo_redeem_code";
    const userContestSession = session.action === 'contest_register_name';
    const userPaidVoteSession = session.action === 'paid_vote_amount';
    const userBetSession = Boolean(session.isUserPlaced) && ["bet_select_game", "bet_entry_fee", "bet_winner_prize"].includes(session.action);
    const userWithdrawSession = ["withdraw_method", "withdraw_details", "withdraw_amount", "tool_input"].includes(session.action);
    const userHostingSession = ["hosting_add_token", "hosting_edit_welcome", "hosting_edit_autoreply"].includes(session.action);
    const authorizedDepositReview = ["deposit_approve_confirm", "deposit_reject_reason", "withdraw_reject_reason", "withdraw_approve_code"].includes(session.action) &&
      await isChannelPaymentAdmin(uid, session.request?.channel_id).catch(() => false);

    if (!isOwner(ctx) && !adminSession && !userDepositSession && !userPromoSession && !userContestSession && !userPaidVoteSession && !userBetSession && !userWithdrawSession && !userHostingSession && !authorizedDepositReview &&
      session.action !== "active_channel" && session.action !== "user_channel_pick" && session.action !== "announcement_comment") {
      sessions.delete(uid);
      return ctx.reply("❌ Is action ki permission nahi hai. Menu se option dobara select karein.");
    }


    if (session.action === 'bet_entry_fee') {
      const fee = Number(text);
      const minFee = session.isUserPlaced ? 1 : 0;
      if (!Number.isFinite(fee) || fee < minFee || fee > 100000 || Math.round(fee * 100) !== fee * 100) {
        return ctx.reply(session.isUserPlaced
          ? '❌ ₹1 se ₹100000 tak valid Entry Fee bhejein.'
          : '❌ ₹0 (Free) se ₹100000 tak valid Entry Fee bhejein.');
      }
      if (session.isUserPlaced) {
        const bal = await getUserDualBalances(uid, session.channel.id);
        if (bal.total < fee) {
          return ctx.reply(`❌ Aapka total wallet balance ₹${bal.total.toFixed(2)} hai, jo ₹${fee.toFixed(2)} entry fee se kam hai. Kam amount bhejein ya pehle deposit karein.`);
        }
        // User Place Bet: auto-calculate winner prize = entryFee * 2 (no commission in game)
        const autoPrize = Math.round(fee * 2 * 100) / 100;
        const channel = session.channel;
        const deduction = await deductDualWalletForEntry(
          uid,
          channel.id,
          fee,
          'bet_entry',
          `${session.gameType === 'arrow' ? 'Arrow 1v1' : 'Ludo 6P'} Bet Creation Entry`
        );
        if (!deduction.ok) {
          setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
          return ctx.reply('❌ Wallet balance kam ho gaya hai. Bet create nahi hui.');
        }
        const raceCheck = await getActiveOpenBetInChannel(channel.id);
        if (raceCheck) {
          setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
          return ctx.reply('⚠️ Is channel par pehle se ek live bet active ho chuki hai. Ek baar mein sirf 1 hi bet post ban sakti hai.');
        }
        const createdRows = await supabaseTable('zyntra_bet_games', {
          method: 'POST',
          body: [{
            channel_id: Number(channel.id),
            game_type: session.gameType,
            entry_fee: fee,
            winner_prize: autoPrize,
            max_players: session.maxPlayers,
            status: 'open',
            created_by: uid
          }]
        });
        const game = createdRows?.[0];
        if (!game) throw new Error('BET_GAME_CREATE_FAILED');

        const firstSlot = getBetSlotsConfig(session.gameType)[0];
        const displayName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Player';
        const username = ctx.from.username ? `@${ctx.from.username}` : null;
        await supabaseTable('zyntra_bet_players', {
          method: 'POST',
          body: [{
            game_id: Number(game.id),
            slot_number: firstSlot.number,
            slot_label: `${firstSlot.icon} ${firstSlot.name}`,
            telegram_id: uid,
            username,
            display_name: displayName
          }]
        });

        await publishBetGamePost(game);
        setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
        return ctx.reply(
          `✅ <b>LIVE BET POST PUBLISH HO GAYA!</b>\n\n` +
          `📢 Channel: ${contestHtml(channel.channel_name)}\n` +
          `🎮 Game: ${session.gameType === 'arrow' ? '🎯 Arrow 1v1 (2 Players)' : '🎲 Ludo (6 Players)'}\n` +
          `💵 Entry Fee: ₹${fee.toFixed(2)}\n` +
          `🏆 Winner Prize: ₹${autoPrize.toFixed(2)} <i>(Auto: 2× Entry)</i>\n` +
          `🏷️ Aapki Side: 🔴 RED (Auto-Joined)`,
          {
            parse_mode: 'HTML',
            ...channelUserDashboardKeyboard(isOwner(ctx) || Boolean(session.admin), isOwner(ctx))
          }
        );
      }
      setSession(ctx, { ...session, action: 'bet_winner_prize', entryFee: fee });
      const isFreeMatch = fee === 0;
      const suggested = isFreeMatch ? '10.00' : (fee * session.maxPlayers * 0.9).toFixed(2);
      const poolNote = isFreeMatch
        ? `<i>🆓 Free Entry Match (₹0) — Winner ko prize 🟡 <b>Deposit Wallet</b> mein credit hoga</i>`
        : `<i>(Total pool: ₹${(fee * session.maxPlayers).toFixed(2)} · Suggested: ₹${suggested})</i>`;
      return ctx.reply(
        `🏆 <b>Winner Prize (₹)</b> kitna rakhna hai?\n` +
        `${poolNote}\n\n` +
        `Winner ko milne wala amount ₹ mein bhejein:`,
        { parse_mode: 'HTML' }
      );
    }

    if (session.action === 'bet_winner_prize') {
      const prize = Number(text);
      if (!Number.isFinite(prize) || prize < 1 || prize > 1000000 || Math.round(prize * 100) !== prize * 100) {
        return ctx.reply('❌ Valid Winner Prize amount ₹ mein bhejein.');
      }
      const channel = session.channel;
      if (session.isUserPlaced) {
        const deduction = await deductDualWalletForEntry(
          uid,
          channel.id,
          session.entryFee,
          'bet_entry',
          `${session.gameType === 'arrow' ? 'Arrow 1v1' : 'Ludo 6P'} Bet Creation Entry`
        );
        if (!deduction.ok) {
          setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
          return ctx.reply('❌ Wallet balance kam ho gaya hai. Bet create nahi hui.');
        }
      }
      const raceCheckAdmin = await getActiveOpenBetInChannel(channel.id);
      if (raceCheckAdmin) {
        setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
        return ctx.reply('⚠️ Is channel par pehle se ek live bet active hai. Ek baar mein sirf 1 hi bet post ban sakti hai.');
      }
      const createdRows = await supabaseTable('zyntra_bet_games', {
        method: 'POST',
        body: [{
          channel_id: Number(channel.id),
          game_type: session.gameType,
          entry_fee: session.entryFee,
          winner_prize: prize,
          max_players: session.maxPlayers,
          status: 'open',
          created_by: uid
        }]
      });
      const game = createdRows?.[0];
      if (!game) throw new Error('BET_GAME_CREATE_FAILED');

      if (session.isUserPlaced) {
        const firstSlot = getBetSlotsConfig(session.gameType)[0];
        const displayName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Player';
        const username = ctx.from.username ? `@${ctx.from.username}` : null;
        await supabaseTable('zyntra_bet_players', {
          method: 'POST',
          body: [{
            game_id: Number(game.id),
            slot_number: firstSlot.number,
            slot_label: `${firstSlot.icon} ${firstSlot.name}`,
            telegram_id: uid,
            username,
            display_name: displayName
          }]
        });
      }

      await publishBetGamePost(game);
      setSession(ctx, { action: 'active_channel', channel, admin: isOwner(ctx) });
      return ctx.reply(
        `✅ <b>LIVE BET POST PUBLISH HO GAYA!</b>\n\n` +
        `📢 Channel: ${contestHtml(channel.channel_name)}\n` +
        `🎮 Game: ${session.gameType === 'arrow' ? '🎯 Arrow 1v1 (2 Players)' : '🎲 Ludo (6 Players)'}\n` +
        `💵 Entry Fee: ₹${session.entryFee.toFixed(2)}\n` +
        `🏆 Winner Prize: ₹${prize.toFixed(2)}` +
        (session.isUserPlaced ? `\n🏷️ Aapki Side: 🔴 RED (Auto-Joined)` : ''),
        {
          parse_mode: 'HTML',
          ...(session.isUserPlaced
            ? channelUserDashboardKeyboard(isOwner(ctx) || Boolean(session.admin), isOwner(ctx))
            : channelAdminKeyboard())
        }
      );
    }

    if (session.action === 'withdraw_details') {
      if (text.length < 4 || text.length > 120) {
        return ctx.reply('❌ Valid payout details (UPI ID ya Email/Mobile) bhejein.');
      }
      const bal = await getUserDualBalances(uid, session.channel.id);
      setSession(ctx, { ...session, action: 'withdraw_amount', payoutDetails: text });
      return ctx.reply(
        `💰 Kitna amount withdraw karna hai?\n\n` +
        `🟢 Available Winning Balance: <b>₹${bal.winning.toFixed(2)}</b>\n` +
        `📌 Minimum: <b>₹20.00</b>\n\n` +
        `Amount ₹ mein bhejein:`,
        { parse_mode: 'HTML' }
      );
    }

    if (session.action === 'withdraw_amount') {
      const amount = Number(text);
      if (!Number.isFinite(amount) || amount < 20 || amount > 100000 || Math.round(amount * 100) !== amount * 100) {
        return ctx.reply('❌ Minimum ₹20.00 aur maximum ₹100000 tak valid amount bhejein.');
      }
      const bal = await getUserDualBalances(uid, session.channel.id);
      if (bal.winning < amount) {
        return ctx.reply(`❌ Aapke 🟢 Winning Wallet mein sirf ₹${bal.winning.toFixed(2)} hain (🟡 Deposit balance withdraw nahi ho sakta).`);
      }

      await supabaseTable('zyntra_wallet_ledger', {
        method: 'POST',
        body: [{
          telegram_id: uid,
          channel_id: Number(session.channel.id),
          entry_type: 'withdraw',
          amount: -amount,
          note: `Withdraw (${session.method.toUpperCase()}) -> ${session.payoutDetails}`,
          wallet_type: 'winning'
        }]
      });

      const taxAmount = Math.round(amount * 0.20 * 100) / 100;
      const netPayout = Math.round((amount - taxAmount) * 100) / 100;

      const displayName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'User';
      const wRows = await supabaseTable('zyntra_withdraw_requests', {
        method: 'POST',
        body: [{
          channel_id: Number(session.channel.id),
          channel_name: session.channel.channel_name,
          telegram_id: uid,
          username: ctx.from.username || null,
          display_name: displayName,
          method: session.method,
          payout_details: session.payoutDetails,
          amount: netPayout,
          status: 'pending'
        }]
      });
      const req = wRows?.[0];
      setSession(ctx, { action: 'active_channel', channel: session.channel, admin: isOwner(ctx) });

      const admins = await supabaseRpc('get_channel_admins_and_scanners', {
        p_channel_id: session.channel.id,
        p_admin_telegram_id: OWNER_ID
      }).catch(() => null);
      const notifyIds = new Set([OWNER_ID, ...((admins?.admins || []).map(a => String(a.telegram_id)))]);
      const adminMsg =
        `💸 <b>NEW WITHDRAWAL REQUEST #${req.id}</b>\n\n` +
        `📢 Channel: ${contestHtml(session.channel.channel_name)}\n` +
        `👤 User: ${contestHtml(displayName)} (<code>${uid}</code>)\n` +
        `💰 Requested: <b>₹${amount.toFixed(2)}</b> (🟢 Winning Wallet)\n` +
        `📉 Tax (20%): <b>-₹${taxAmount.toFixed(2)}</b>\n` +
        `✅ <b>Final Payout: ₹${netPayout.toFixed(2)}</b>\n` +
        `💳 Method: <b>${session.methodLabel}</b>\n` +
        `📩 Details: <code>${contestHtml(session.payoutDetails)}</code>`;

      for (const id of notifyIds) {
        if (id !== OWNER_ID && !(await isChannelPaymentAdmin(id, session.channel.id))) continue;
        await bot.telegram.sendMessage(id, adminMsg, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Approve Payout', callback_data: `wd_approve:${req.id}` },
              { text: '❌ Reject & Refund', callback_data: `wd_reject:${req.id}` }
            ]]
          }
        }).catch(() => {});
      }

      return ctx.reply(
        `✅ <b>Withdrawal Request Submit Ho Gayi!</b>\n\n` +
        `🆔 Request ID: #${req.id}\n` +
        `💰 Requested: <b>₹${amount.toFixed(2)}</b>\n` +
        `📉 Tax (20%): <b>-₹${taxAmount.toFixed(2)}</b>\n` +
        `✅ <b>You Will Receive: ₹${netPayout.toFixed(2)}</b>\n` +
        `💳 Method: ${session.methodLabel}\n` +
        `📩 Details: <code>${contestHtml(session.payoutDetails)}</code>\n\n` +
        `Admin verify karke aapke account/gift card par payout bhej dega.`,
        { parse_mode: 'HTML' }
      );
    }

    if (session.action === 'withdraw_approve_code') {
      const r = session.request;
      const redeemCode = text.trim();
      if (redeemCode.length < 4 || redeemCode.length > 100) {
        return ctx.reply('❌ Valid Redeem Code bhejein (4 se 100 characters). Cancel: /cancel');
      }
      await supabaseTable(`zyntra_withdraw_requests?id=eq.${r.id}`, {
        method: 'PATCH',
        body: {
          status: 'approved',
          reviewed_by: uid,
          reviewed_at: new Date().toISOString(),
          payout_details: redeemCode
        }
      });
      sessions.delete(uid);
      if (session.review_chat_id && session.review_message_id) {
        await bot.telegram.editMessageReplyMarkup(session.review_chat_id, session.review_message_id, { inline_keyboard: [] }).catch(() => {});
      }
      const cardLabel = r.method === 'amazon' ? '🛒 Amazon Gift Card' : '▶️ Google Play Store Gift Card';
      await bot.telegram.sendMessage(
        r.telegram_id,
        `🎉 <b>WITHDRAWAL APPROVED — REDEEM CODE!</b>\n\n` +
        `🆔 Request #${r.id}\n` +
        `💰 Amount: <b>₹${Number(r.amount).toFixed(2)}</b>\n` +
        `💳 Method: <b>${cardLabel}</b>\n\n` +
        `🎁 <b>Aapka Redeem Code:</b>\n<code>${contestHtml(redeemCode)}</code>\n\n` +
        `<i>Code par tap karke copy karein aur redeem kar lein!</i>`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
      return ctx.reply(
        `✅ <b>Withdraw Request #${r.id} APPROVED!</b>\n\n🎁 Redeem Code user (<code>${r.telegram_id}</code>) ko bot mein bhej diya gaya hai.`,
        { parse_mode: 'HTML', ...(isOwner(ctx) ? ownerKeyboard() : channelAdminKeyboard()) }
      );
    }

    if (session.action === 'withdraw_reject_reason') {
      const r = session.request;
      if (text.length < 3) return ctx.reply('Rejection reason detail mein bhejein.');
      await supabaseTable(`zyntra_withdraw_requests?id=eq.${r.id}`, {
        method: 'PATCH',
        body: {
          status: 'rejected',
          reviewed_by: uid,
          reviewed_at: new Date().toISOString(),
          reject_reason: text.slice(0, 500)
        }
      });
      await supabaseTable('zyntra_wallet_ledger', {
        method: 'POST',
        body: [{
          telegram_id: String(r.telegram_id),
          channel_id: Number(r.channel_id),
          entry_type: 'withdraw_refund',
          amount: Number(r.amount),
          note: `Withdraw #${r.id} Rejected Refund`,
          wallet_type: 'winning'
        }]
      });
      sessions.delete(uid);
      if (session.review_chat_id && session.review_message_id) {
        await bot.telegram.editMessageReplyMarkup(session.review_chat_id, session.review_message_id, { inline_keyboard: [] }).catch(() => {});
      }
      await bot.telegram.sendMessage(
        r.telegram_id,
        `❌ <b>WITHDRAWAL REJECTED</b>\n\n` +
        `🆔 Request #${r.id} (₹${Number(r.amount).toFixed(2)})\n` +
        `📝 Reason: ${contestHtml(text.slice(0, 500))}\n\n` +
        `💰 Amount aapke 🟢 <b>Winning Wallet</b> mein wapas credit kar diya gaya hai.`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
      return ctx.reply(`❌ Withdraw Request #${r.id} REJECTED aur amount user ke Winning Wallet mein refund kar diya gaya.`);
    }

    if(session.action==="promo_reward"){
      const amount=Number(text);
      if(!Number.isFinite(amount)||amount<0.01||amount>100000||Math.round(amount*100)!==amount*100) return ctx.reply("❌ ₹0.01 se ₹100000 tak valid amount bhejein.");
      setSession(ctx,{...session,action:"promo_max_uses",rewardAmount:amount});
      return ctx.reply("Maximum kitne users is promo ko redeem kar sakenge? 1 se 100000 tak number bhejein:");
    }
    if(session.action==="promo_max_uses"){
      const n=Number(text);
      if(!Number.isInteger(n)||n<1||n>100000) return ctx.reply("❌ 1 se 100000 tak valid maximum users bhejein.");
      setSession(ctx,{...session,action:"promo_mode",maxRedemptions:n});
      return ctx.reply("Promo type select karein:",Markup.inlineKeyboard([
        [Markup.button.callback("⏳ Timer Promo — Duration set karein","promo_mode:timer")],
        [Markup.button.callback("📅 Scheduled — Start & End","promo_mode:scheduled")]
      ]));
    }
    if(session.action==="promo_duration"){
      const durationMs=parsePromoDurationMs(text);
      if(!durationMs) return ctx.reply("❌ Valid duration bhejein, jaise 2h 30m ya 45 minutes. Minutes 0–59 hone chahiye.");
      const startsAt=new Date().toISOString();
      const endsAt=new Date(Date.now()+durationMs).toISOString();
      return createChannelPromo(ctx,{...session,startsAt:null,endsAt,timerDurationMs:durationMs});
    }
    if(session.action==="promo_start"){
      const start=parseIndiaPromoDateTime(text);
      if(!start||new Date(start).getTime()<=Date.now()) return ctx.reply("❌ Future date/time bhejein. Format: YYYY-MM-DD HH:mm ya YYYY-MM-DD hh:mm AM/PM. India time (IST).");
      setSession(ctx,{...session,action:"promo_end",startsAt:start});
      return ctx.reply("📅 Promo end date/time bhejein (India time). Start ke baad ka time hona chahiye. Format: YYYY-MM-DD HH:mm ya YYYY-MM-DD hh:mm AM/PM");
    }
    if(session.action==="promo_end"){
      const end=parseIndiaPromoDateTime(text);
      if(!end||new Date(end).getTime()<=new Date(session.startsAt).getTime()) return ctx.reply("❌ End date/time start se baad ka hona chahiye. Format: YYYY-MM-DD HH:mm ya YYYY-MM-DD hh:mm AM/PM");
      return createChannelPromo(ctx,{...session,endsAt:end});
    }
    if(session.action==="promo_redeem_code"){
      if(!session.channel?.id){sessions.delete(uid);return ctx.reply("Pehle channel select karein.");}
      try{return await redeemChannelPromo(ctx,session,text);}
      catch(e){console.error("Promo redeem:",e);return ctx.reply("❌ Promo redeem nahi ho saka. Thodi der baad try karein.");}
    }
    if(session.action==="promo_edit_reward"){
      const amount=Number(text);
      if(!Number.isFinite(amount)||amount<0.01||amount>100000||Math.round(amount*100)!==amount*100) return ctx.reply("❌ ₹0.01 se ₹100000 tak valid amount bhejein.");
      setSession(ctx,{...session,action:"promo_edit_limit",newReward:amount});
      return ctx.reply(`Maximum users ka naya total limit bhejein. Ye ${session.redeemedCount} users se kam nahi ho sakta:`);
    }
    if(session.action==="promo_edit_limit"){
      const n=Number(text);
      if(!Number.isInteger(n)||n<session.redeemedCount||n>100000) return ctx.reply(`❌ ${session.redeemedCount} ya usse zyada aur 100000 tak number bhejein.`);
      if(!(await ensurePromoAdmin(ctx,session.channel))){sessions.delete(uid);return ctx.reply("Permission nahi hai.");}
      await supabaseTable(`zyntra_channel_promos?id=eq.${session.promoId}&status=eq.active`,{method:"PATCH",body:{reward_amount:session.newReward,max_redemptions:n,updated_at:new Date().toISOString()}});
      setSession(ctx,{action:"active_channel",channel:session.channel,admin:true});
      return ctx.reply("✅ Promo update ho gaya.",promoManagerKeyboard());
    }

    if (session.action === 'paid_vote_amount') {
      const amount=Number(text);
      if(!Number.isFinite(amount)||amount<=0||amount>100000||Math.round(amount*100)!==amount*100) return ctx.reply('❌ ₹0.01 se ₹100000 tak valid amount bhejein (maximum 2 decimal places).');
      const contest=await getContest(session.contest_id);
      if(!contest || !contest.registration_open || !['registration_open','voting_open'].includes(contest.status) || new Date(contest.end_at).getTime()<=Date.now() || !(Number(contest.paid_vote_rate)>0)) { sessions.delete(uid); return ctx.reply('🔴 Registration OFF hai. Paid Add Votes band ho gaye.'); }
      const member=await contestMembership(uid,contest);
      if(!member.ok) { sessions.delete(uid); return ctx.reply('Pehle contest channel join karein.'); }
      const result=await supabaseRpc('zyntra_purchase_contest_votes',{p_contest_id:Number(contest.id),p_participant_id:Number(session.participant_id),p_telegram_id:uid,p_amount:amount});
      if(!result?.ok) {
        const messages={INSUFFICIENT_BALANCE:'❌ Wallet balance kam hai.',REGISTRATION_CLOSED:'🔴 Registration OFF hai. Paid Add Votes band hain.',PARTICIPANT_NOT_FOUND:'❌ Participant available nahi hai.',PAID_VOTES_OFF:'🔴 Admin ne Paid Add Votes OFF kiya hai.'};
        if(result?.code==='INSUFFICIENT_BALANCE') { sessions.delete(uid); return ctx.reply(messages[result.code]||'❌ Wallet balance kam hai.'); }
        if(result?.code==='REGISTRATION_CLOSED'||result?.code==='PARTICIPANT_NOT_FOUND'||result?.code==='PAID_VOTES_OFF') { sessions.delete(uid); return ctx.reply(messages[result.code]); }
        return ctx.reply('❌ Paid votes add nahi ho paaye. Dobara try karein.');
      }
      if (session.channel) setSession(ctx, { action: "active_channel", channel: session.channel, admin: isOwner(ctx) });
      else sessions.delete(uid);
      await updateContestPostCounts(contest.id);
      const total=Number(result.participant_votes||0);
      if(total>=Number(contest.target_votes)) {
        const people=await supabaseTable(`zyntra_contest_participants?select=*&id=eq.${Number(session.participant_id)}&contest_id=eq.${Number(contest.id)}&limit=1`);
        if(people?.[0]) await publishContestWinner(contest,people[0],total);
      }
      return ctx.reply(`✅ Paid votes add ho gaye!\nParticipant: ${result.participant_name || 'Selected participant'}\nAmount deducted: ₹${amount.toFixed(2)}\nVotes added: ${formatContestVotes(result.votes_added)}\nNew wallet balance: ₹${Number(result.balance).toFixed(2)}`);
    }

    if (session.action === 'contest_title') {
      if (text.length < 2 || text.length > 100) return ctx.reply('Title 2–100 characters ka hona chahiye.');
      setSession(ctx,{...session,action:'contest_prize_mode',title:text}); return ctx.reply('Winner type select karein:', Markup.inlineKeyboard([[Markup.button.callback('🏆 Single Winner','contest_prize_mode:single')],[Markup.button.callback('🏆 Multiple Winners','contest_prize_mode:multiple')]]));
    }
    if (session.action === 'contest_winner_count') {
      const n=Number(text); if(!Number.isInteger(n)||n<2||n>10) return ctx.reply('2 se 10 tak valid winner count bhejein.');
      setSession(ctx,{...session,action:'contest_rank_prize',winner_count:n,rank_index:1,rank_prizes:[]});
      return ctx.reply('1st rank ka prize bhejein:');
    }
    if (session.action === 'contest_rank_prize') {
      if(text.length<1||text.length>300) return ctx.reply('Prize 1–300 characters mein bhejein.');
      const prizes=[...(session.rank_prizes||[]),text];
      if(session.rank_index < session.winner_count) {
        const next=session.rank_index+1;
        const suffix=next===2?'nd':next===3?'rd':'th';
        setSession(ctx,{...session,rank_index:next,rank_prizes:prizes});
        return ctx.reply(`${next}${suffix} rank ka prize bhejein:`);
      }
      const details=prizes.map((v,i)=>`${i+1}${i===0?'st':i===1?'nd':i===2?'rd':'th'}: ${v}`).join('\n');
      setSession(ctx,{...session,action:'contest_target',prize_details:details});
      return ctx.reply('Target votes kitne hone chahiye? Sirf number bhejein:');
    }
    if (session.action === 'contest_prize') {
      if (text.length < 1 || text.length > 500) return ctx.reply('Prize detail 1–500 characters mein bhejein.');
      setSession(ctx,{...session,action:'contest_target',prize_details:text}); return ctx.reply('Target votes kitne hone chahiye? Sirf number bhejein:');
    }
    if (session.action === 'contest_target') {
      const n=Number(text); if(!Number.isInteger(n)||n<1||n>1000000) return ctx.reply('Valid target number bhejein.');
      setSession(ctx,{...session,action:'contest_paid_rate_create',target_votes:n}); return ctx.reply('💸 Paid Votes rate set karein. ₹1 mein kitne votes milenge?\nExamples: 1, 1.5, 2\nPaid Votes OFF ke liye 0 bhejein:');
    }
    if (session.action === 'contest_paid_rate_create') {
      const rate=Number(text);
      if(!Number.isFinite(rate)||rate<0||rate>100000||Math.round(rate*100)!==rate*100) return ctx.reply('Valid rate bhejein: 0, 1, 1.5, 2 etc.');
      setSession(ctx,{...session,action:'contest_end',paid_vote_rate:rate});
      return ctx.reply('End date/time bhejein (India time). Format: YYYY-MM-DD hh:mm AM/PM\nExample: 2026-12-31 08:30 PM');
    }
    if (session.action === 'contest_end') {
      const m=text.match(/^(\d{4})-(\d{2})-(\d{2})\s+(0?[1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)$/i);
      if(!m) return ctx.reply('Format sahi nahi hai. Example: 2026-12-31 08:30 PM');
      const year=Number(m[1]), month=Number(m[2]), day=Number(m[3]), hour12=Number(m[4]), minute=Number(m[5]);
      const meridiem=m[6].toUpperCase();
      const hour24=(hour12 % 12) + (meridiem === 'PM' ? 12 : 0);
      const calendarCheck=new Date(Date.UTC(year,month-1,day,hour24,minute));
      if(calendarCheck.getUTCFullYear()!==year || calendarCheck.getUTCMonth()!==month-1 || calendarCheck.getUTCDate()!==day || calendarCheck.getUTCHours()!==hour24 || calendarCheck.getUTCMinutes()!==minute) return ctx.reply('Valid calendar date/time bhejein.');
      const end=new Date(`${m[1]}-${m[2]}-${m[3]}T${String(hour24).padStart(2,'0')}:${m[5]}:00+05:30`);
      if(!Number.isFinite(end.getTime())||end.getTime()<=Date.now()) return ctx.reply('Future date/time bhejein.');
      setSession(ctx,{...session,action:'contest_contact',end_at:end.toISOString()}); return ctx.reply('Winner prize collect karne ke liye admin ka Telegram username bhejein (example: @admin):');
    }
    if (session.action === 'contest_contact') {
      if(!/^@[A-Za-z0-9_]{5,32}$/.test(text)) return ctx.reply('Valid Telegram username @ ke saath bhejein.');
      const active=await getActiveContest(session.channel.id);
      if(active){sessions.delete(uid);return ctx.reply('Is channel par already active contest hai.');}
      const rows=await supabaseTable('zyntra_contests',{method:'POST',body:{channel_id:session.channel.id,title:session.title,prize_details:session.prize_details,target_votes:session.target_votes,end_at:session.end_at,prize_contact_username:text,paid_vote_rate:Number(session.paid_vote_rate||0),status:'registration_open',registration_open:true,voting_open:false,created_by:uid}});
      const contest=rows?.[0]; if(!contest) throw new Error('CONTEST_CREATE_FAILED');
      try { await renderContestRegistrationPost(contest); } catch(e) { console.error('Contest registration post publish failed; contest kept open for retry:', e?.description || e?.message || e); throw e; }
      sessions.delete(uid); return ctx.reply(`✅ Contest post publish ho gaya.\\nChannel: ${session.channel.channel_name}\\nTitle: ${contest.title}\\nPaid Add Votes: ${Number(contest.paid_vote_rate||0)>0?`ON (₹1 = ${formatContestVotes(contest.paid_vote_rate)} vote(s))`:'OFF'}`,channelAdminKeyboard());
    }
    if (session.action === 'contest_register_name') {
      const name=text.trim(); if(name.length<2||name.length>60) return ctx.reply('Name 2–60 characters ka bhejein.');
      const contest=await getContest(session.contest_id);
      if(!contest||!['registration_open','voting_open'].includes(contest.status)||!contest.registration_open) {sessions.delete(uid);return ctx.reply('Registration band ho chuki hai.');}
      const member=await contestMembership(uid,contest);
      if(!member.ok) {sessions.delete(uid);return ctx.reply('Channel join hona zaroori hai. Join karke dobara Register Now dabayein.',member.channel?channelJoinKeyboard([member.channel]):undefined);}
      const already=await supabaseTable(`zyntra_contest_participants?select=id&contest_id=eq.${contest.id}&telegram_id=eq.${uid}&limit=1`);
      if(already?.length){sessions.delete(uid);return ctx.reply('Aap already registered hain.');}
      const rows=await supabaseTable('zyntra_contest_participants',{method:'POST',body:{contest_id:contest.id,telegram_id:uid,username:ctx.from.username?`@${ctx.from.username}`:null,participant_name:name,is_active:true}});
      const participant=rows?.[0]; if(!participant) throw new Error('PARTICIPANT_CREATE_FAILED');
      await sendContestParticipantPost(contest,participant);
      if (!contest.voting_open) await supabaseTable(`zyntra_contests?id=eq.${contest.id}&status=eq.registration_open`,{method:'PATCH',body:{status:'voting_open',voting_open:true}});
      await updateContestPostCounts(contest.id);
      const regChannel = await refreshChannel(contest.channel_id).catch(() => null);
      if (regChannel) setSession(ctx, { action: "active_channel", channel: regChannel, admin: isOwner(ctx) });
      else sessions.delete(uid);
      return ctx.reply('✅ Registration complete! Aapka voting post contest channel par publish ho gaya.');
    }

    if(session.action==='scanner_account_name') {
      if(text.length<2 || text.length>100) return ctx.reply('Valid account name bhejein.');
      setSession(ctx,{...session,action:'scanner_upi_id',account_name:text});
      return ctx.reply('UPI ID bhejein (example: name@bank):');
    }
    if(session.action==='scanner_upi_id') {
      if(!/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$/.test(text)) return ctx.reply('❌ Valid UPI ID bhejein.');
      await saveScannerConfig(session.channel,{...session,upi_id:text}); sessions.delete(uid);
      return ctx.reply(`✅ Scanner config save ho gaya.\nChannel: ${session.channel.channel_name}\nAccount: ${session.account_name}\nUPI: ${text}`,ownerKeyboard());
    }
    if(session.action==='deposit_amount') {
      const amount=Number(text);
      if(!Number.isFinite(amount)||amount<1||amount>100000||Math.round(amount*100)!==amount*100) return ctx.reply('❌ Valid amount enter karein. Minimum ₹1 hai.');
      return sendDepositInstructions(ctx,session.channel,amount);
    }
    if(session.action==='deposit_approve_confirm') {
      const r=session.request; if(text!==`CONFIRM ${r.id}`) return ctx.reply(`Exact bhejein: CONFIRM ${r.id}`);
      const review=await supabaseRpc('zyntra_review_deposit_once',{p_request_id:r.id,p_admin_telegram_id:uid,p_action:'approve',p_reason:null});
      sessions.delete(uid);
      if(!review?.ok) {
        const status=review?.status||'processed';
        if(session.review_chat_id&&session.review_message_id) await bot.telegram.editMessageReplyMarkup(session.review_chat_id,session.review_message_id,{inline_keyboard:[]}).catch(()=>{});
        return ctx.reply(status==='approved'?'ℹ️ ALREADY APPROVED — is request par pehle hi approval ho chuka hai.':'ℹ️ ALREADY REJECTED — ye request pehle hi reject ho chuki hai.');
      }
      if(session.review_chat_id&&session.review_message_id) await bot.telegram.editMessageReplyMarkup(session.review_chat_id,session.review_message_id,{inline_keyboard:[]}).catch(()=>{});
      await bot.telegram.sendMessage(r.telegram_id,`✅ Aapka ₹${Number(r.amount).toFixed(2)} deposit approve ho gaya aur wallet mein credit kar diya gaya.`);
      await processReferralRewardOnDeposit(r.telegram_id, Number(r.amount), r.channel_id);
      return ctx.reply('✅ Deposit APPROVED aur wallet credit ho gaya.',isOwner(ctx)?ownerKeyboard():channelAdminKeyboard());
    }
    if(session.action==='deposit_reject_reason') {
      const r=session.request; if(text.length<3) return ctx.reply('Rejection reason detail mein bhejein.');
      const review=await supabaseRpc('zyntra_review_deposit_once',{p_request_id:r.id,p_admin_telegram_id:uid,p_action:'reject',p_reason:text.slice(0,500)});
      sessions.delete(uid);
      if(!review?.ok) {
        const status=review?.status||'processed';
        if(session.review_chat_id&&session.review_message_id) await bot.telegram.editMessageReplyMarkup(session.review_chat_id,session.review_message_id,{inline_keyboard:[]}).catch(()=>{});
        return ctx.reply(status==='approved'?'ℹ️ ALREADY APPROVED — is request ko reject nahi kiya ja sakta.':'ℹ️ ALREADY REJECTED — is request par pehle hi rejection ho chuka hai.');
      }
      if(session.review_chat_id&&session.review_message_id) await bot.telegram.editMessageReplyMarkup(session.review_chat_id,session.review_message_id,{inline_keyboard:[]}).catch(()=>{});
      await bot.telegram.sendMessage(r.telegram_id,`❌ Aapka ₹${Number(r.amount).toFixed(2)} deposit REJECTED hua.\nReason: ${text.slice(0,500)}`);
      return ctx.reply('❌ Deposit REJECTED. Is request par dobara action nahi ho sakta.',isOwner(ctx)?ownerKeyboard():channelAdminKeyboard());
    }

    if (session.action === "confirm_channel_removal") {
      const expected = `DELETE ${session.channel.channel_id}`;

      if (text !== expected) {
        return ctx.reply(
          `❌ Confirmation match nahi hua.\nExactly bhejein: ${expected}\nCancel: /cancel`
        );
      }

      try {
        const result = await supabaseRpc(
          "permanently_delete_bot_channel",
          {
            p_owner_telegram_id: OWNER_ID,
            p_channel_db_id: session.channel.id
          }
        );

        if (!(result?.ok || result?.success)) {
          return ctx.reply(
            result?.message ||
            result?.error ||
            "❌ Channel delete nahi hua.",
            ownerKeyboard()
          );
        }

        sessions.delete(uid);

        return ctx.reply(
          `🗑️ ${session.channel.channel_name} aur uske linked records permanently delete kar diye gaye.\n\nYe action undo nahi ho sakta.`,
          ownerKeyboard()
        );

      } catch (e) {
        console.error("Permanent channel removal:", e);

        return ctx.reply(
          "❌ Channel delete nahi ho saka. RPC signature aur Supabase logs check karein.",
          ownerKeyboard()
        );
      }
    }

    if (session.action === "hosting_edit_welcome") {
      setSession(ctx, { ...session, action: "hosting_edit_autoreply", welcomeText: text.slice(0, 500) });
      return ctx.reply("✏️ Ab <b>Auto-Reply</b> text bhejein (OFF rakhne ke liye <code>NONE</code> bhejein):", { parse_mode: "HTML" });
    }
    if (session.action === "hosting_edit_autoreply") {
      const autoReply = text.trim().toUpperCase() === "NONE" ? "" : text.slice(0, 500);
      const botId = Number(session.hostedBotId);
      const tplCfg = { welcome: session.welcomeText || "", autoReply };
      hostedBotConfigs.set(botId, tplCfg);
      // Remove any custom uploaded script so template config takes effect on Start
      const wsDir = getBotWorkspaceDir(botId);
      fs.rmSync(path.join(wsDir, "index.js"), { force: true });
      fs.rmSync(path.join(wsDir, "bot.py"), { force: true });
      await supabaseTable(`zyntra_user_hosted_bots?id=eq.${botId}`, {
        method: "PATCH",
        body: { last_error: JSON.stringify(tplCfg), updated_at: new Date().toISOString() }
      }).catch(() => {});
      if (hostedBotRunners.has(botId)) {
        const rows = await supabaseTable(`zyntra_user_hosted_bots?select=*&id=eq.${botId}&limit=1`).catch(() => []);
        if (rows?.[0]) await startHostedBotRuntime(rows[0]);
      }
      setSession(ctx, { action: "active_channel", channel: session.channel || null, admin: Boolean(session.admin) });
      await ctx.reply("✅ Template config save ho gaya! Agar bot chal raha tha to auto-restart ho gaya, warna <b>▶️ Start</b> dabayein.", { parse_mode: "HTML" });
      return showHostingMenu(ctx);
    }
    if (session.action === "hosting_add_token") {
      const existingBots = await getUserHostings(uid);
      if (!isOwner(ctx) && existingBots.length >= 1) {
        setSession(ctx, { action: "active_channel", channel: session.channel || null, admin: Boolean(session.admin) });
        return ctx.reply("❌ Ek purchase mein sirf <b>1 bot</b> hi add ho sakta hai.", { parse_mode: "HTML" });
      }
      const token = text.trim();
      if (!/^\d{6,15}:[A-Za-z0-9_-]{25,60}$/.test(token)) {
        return ctx.reply("❌ Valid Bot Token nahi hai. @BotFather format bhejein (example: 1234567890:AAH...xyz). Cancel: /cancel");
      }
      try {
        const probe = new Telegraf(token);
        const me = await probe.telegram.getMe();
        const label = `@${me.username || me.first_name || "MyBot"}`;
        await supabaseTable("zyntra_user_hosted_bots", {
          method: "POST",
          body: [{
            telegram_id: uid,
            bot_label: label,
            bot_token: token,
            status: "stopped",
            updated_at: new Date().toISOString()
          }]
        });
        setSession(ctx, { action: "active_channel", channel: session.channel || null, admin: Boolean(session.admin) });
        await ctx.reply(`✅ <b>${contestHtml(label)}</b> add ho gaya! Ab neeche <b>▶️ Start</b> dabakar host karein.`, { parse_mode: "HTML" });
        return showHostingMenu(ctx);
      } catch (e) {
        return ctx.reply("❌ Ye Bot Token invalid hai ya Telegram verify nahi ho saka. Token check karke dobara bhejein.");
      }
    }

    if (session.action === "tool_input") {
      return processToolInput(ctx, session, text);
    }

    if (session.action === "owner_tool_set_price") {
      if (!isOwner(ctx)) return ctx.reply("Owner only.");
      const price = Number(text);
      if (!Number.isFinite(price) || price < 0 || price > 100000) {
        return ctx.reply("❌ ₹0 se ₹100000 tak valid price bhejein. Cancel: /cancel");
      }
      await saveToolConfig(session.toolKey, { price, is_premium: price > 0, billing_criteria: price > 0 ? "per_use" : "free" });
      sessions.delete(uid);
      return showOwnerToolDetail(ctx, session.toolKey);
    }

    if (session.action === "owner_tool_set_freelimit") {
      if (!isOwner(ctx)) return ctx.reply("Owner only.");
      const limit = Number(text);
      if (!Number.isInteger(limit) || limit < 0 || limit > 1000) {
        return ctx.reply("❌ 0 se 1000 tak valid number bhejein. Cancel: /cancel");
      }
      await saveToolConfig(session.toolKey, { free_limit: limit });
      sessions.delete(uid);
      return showOwnerToolDetail(ctx, session.toolKey);
    }

    if (session.action === "add_channel") {
      return processAddChannel(ctx, text);
    }

    if (session.action === "owner_give_win_user") {
      if (!isOwner(ctx)) return ctx.reply("Owner only.");
      if (!/^\d{5,20}$/.test(text)) {
        return ctx.reply("❌ Valid numeric Telegram ID bhejein (jaise: 123456789). Cancel: /cancel");
      }
      setSession(ctx, { ...session, action: "owner_give_win_amount", targetTelegramId: text });
      return ctx.reply(`✅ User ID: ${text}\n\nAb amount bhejein kitna 🟢 Winning ₹ dena hai (₹1 se ₹100000):\n\nCancel: /cancel`);
    }

    if (session.action === "owner_give_win_amount") {
      if (!isOwner(ctx)) return ctx.reply("Owner only.");
      const amount = Number(text);
      if (!Number.isFinite(amount) || amount < 1 || amount > 100000 || Math.round(amount * 100) !== amount * 100) {
        return ctx.reply("❌ Valid amount bhejein (minimum ₹1, maximum ₹100000). Cancel: /cancel");
      }
      const res = await supabaseRpc("zyntra_owner_add_winning_balance", {
        p_owner_telegram_id: OWNER_ID,
        p_target_telegram_id: session.targetTelegramId,
        p_channel_id: Number(session.channel.id),
        p_amount: amount,
        p_note: "🟢 Winning ₹ credited by Owner"
      });
      sessions.delete(uid);
      if (!res?.ok) {
        return ctx.reply(`❌ Transfer fail hua: ${res?.message || "Database error"}`, ownerKeyboard());
      }
      await bot.telegram.sendMessage(
        session.targetTelegramId,
        `🎉 Congratulations!\n\nOwner ne aapke **${session.channel.channel_name}** wallet mein **🟢 ₹${Number(res.amount).toFixed(2)}** Winning Balance credit kiya hai.\n💰 Updated Balance: ₹${Number(res.new_balance).toFixed(2)}`
      ).catch(() => {});
      return ctx.reply(
        `✅ WINNING ₹ SENT!\n\n👤 User ID: ${session.targetTelegramId}\n📢 Channel: ${session.channel.channel_name}\n🟢 Added: ₹${Number(res.amount).toFixed(2)}\n💰 New Balance: ₹${Number(res.new_balance).toFixed(2)}`,
        ownerKeyboard()
      );
    }

    if (session.action === "pause_pick") {
      const index = Number(text) - 1;

      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= session.channels.length
      ) {
        return ctx.reply("❌ List se valid channel number bhejein.");
      }

      const channel = session.channels[index];

      if (!channel.is_active) {
        setSession(ctx, {
          action: "resume_confirm",
          channel
        });

        return ctx.reply(
          `▶️ ${channel.channel_name} resume karna hai?\n\nConfirm ke liye RESUME bhejein. Cancel: /cancel`
        );
      }

      setSession(ctx, {
        action: "pause_reason",
        channel
      });

      return ctx.reply(
        `⏸️ ${channel.channel_name} ko pause karne ka reason bhejein. (Max 500 characters)`
      );
    }

    if (session.action === "resume_confirm") {
      if (text !== "RESUME") {
        return ctx.reply(
          "Resume confirm karne ke liye exactly RESUME bhejein. Cancel: /cancel"
        );
      }

      try {
        await supabaseTable(
          `bot_channels?id=eq.${session.channel.id}`,
          {
            method: "PATCH",
            body: {
              is_active: true,
              pause_reason: null,
              pause_mode: null,
              pause_buttons: []
            }
          }
        );

        sessions.delete(uid);

        return ctx.reply(
          `▶️ ${session.channel.channel_name} resume kar diya gaya. Normal access restore ho gaya.`,
          ownerKeyboard()
        );

      } catch (e) {
        console.error(e);
        return ctx.reply(
          "❌ Channel resume nahi ho saka. Database columns/permissions check karein."
        );
      }
    }

    if (session.action === "pause_reason") {
      const reason = text.slice(0, 500);

      if (!reason.trim()) {
        return ctx.reply("Pause reason khaali nahi ho sakta.");
      }

      setSession(ctx, {
        action: "pause_mode",
        channel: session.channel,
        reason
      });

      return ctx.reply(
        "Pause mode select karein:\n\n1. All Buttons — User aur Admin dashboard ke sabhi feature buttons\n2. Specific Buttons — Sirf selected buttons\n\n1 ya 2 bhejein. Cancel: /cancel"
      );
    }

    if (session.action === "pause_mode") {
      if (!["1", "2"].includes(text)) {
        return ctx.reply(
          "Sirf 1 (All Buttons) ya 2 (Specific Buttons) bhejein."
        );
      }

      if (text === "1") {
        try {
          await supabaseTable(
            `bot_channels?id=eq.${session.channel.id}`,
            {
              method: "PATCH",
              body: {
                is_active: false,
                pause_reason: session.reason,
                pause_mode: "all",
                pause_buttons: []
              }
            }
          );

          sessions.delete(uid);

          return ctx.reply(
            `⏸️ ${session.channel.channel_name} pause ho gaya.\nMode: All Buttons\nReason: ${session.reason}`,
            ownerKeyboard()
          );

        } catch (e) {
          console.error(e);
          return ctx.reply(
            "❌ Pause save nahi hua. Migration SQL run hua hai ya nahi check karein."
          );
        }
      }

      setSession(ctx, {
        action: "pause_specific",
        channel: session.channel,
        reason: session.reason,
        selected: []
      });

      const rows = PAUSABLE_BUTTONS.map((label, i) => [
        Markup.button.callback(`☑️ ${label}`, `pause_toggle:${i}`)
      ]);

      rows.push([
        Markup.button.callback(
          "✅ Save Selected Buttons",
          "pause_save"
        )
      ]);

      return ctx.reply(
        "Specific Buttons mode: jin buttons par pause reason dikhana hai unhe select karein. Selected buttons ke aage ☑️ rahega.",
        Markup.inlineKeyboard(rows)
      );
    }

    if (session.action === "pause_specific") {
      return ctx.reply(
        "Buttons ko inline list se select karein, phir Save Selected Buttons dabayein."
      );
    }

    if (
      ["admin_channel", "scanner_channel", "announcement_channel"].includes(session.action)
    ) {
      return processChannelChoice(ctx, session, text);
    }

    if (["announcement_global", "announcement_target", "admin_announcement"].includes(session.action)) {
      if (session.action === "announcement_global" && !isOwner(ctx)) return ctx.reply("Owner only.");
      return processAnnouncement(ctx, session, text);
    }
    if (session.action === "announcement_auto_delete_default_hours") {
      const hours = Number(text.trim());
      if (!Number.isInteger(hours) || hours < 0 || hours > 47) {
        return ctx.reply("0 se 47 ke beech poore hours bhejein. 0 = OFF. Cancel: /cancel");
      }
      const channel = isOwner(ctx) ? null : session.channel;
      if (!isOwner(ctx) && (!session.admin || !channel || !(await isChannelPaymentAdmin(uid, channel.id).catch(() => false)))) {
        sessions.delete(uid);
        return ctx.reply("Permission nahi hai. Channel admin panel dobara kholein.");
      }
      await saveAnnouncementAutoDeleteSettings(channel, hours);
      setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
      return ctx.reply(`✅ Future announcement auto-delete ${hours > 0 ? `${hours} hour(s)` : "OFF"} set ho gaya. Existing posts par koi change nahi hoga.`, announcementManagerKeyboard());
    }

    if (session.action === "announcement_auto_delete_hours") {
      const hours = Number(text.trim());
      if (!Number.isInteger(hours) || hours < 1 || hours > 47) {
        return ctx.reply("1 se 47 ke beech poore hours bhejein. Cancel: /cancel");
      }
      const announcement = await getAnnouncement(session.announcementId);
      if (!await canManageAnnouncement(ctx, announcement)) {
        sessions.delete(String(ctx.from.id));
        return ctx.reply("Permission nahi hai ya post available nahi hai.");
      }
      const deleteAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
      await supabaseTable(`zyntra_announcements?id=eq.${session.announcementId}`, {
        method: "PATCH", body: { auto_delete_at: deleteAt }
      });
      sessions.delete(String(ctx.from.id));
      return ctx.reply(`⏱️ Automatic deletion set ho gaya.\nPost #${session.announcementId} ${hours} hour(s) baad database se permanently delete hoga aur bot Telegram copies ko bhi delete karne ki koshish karega.`);
    }

    if (session.action === "announcement_edit_text") {
      sessions.delete(String(ctx.from.id));
      const a = await getAnnouncement(session.announcementId);
      if (!await ensureAnnouncementManager(ctx, a)) return ctx.reply("Permission nahi hai.");
      const result = await updateAnnouncementText(session.announcementId, text);
      return ctx.reply(`✅ Post #${session.announcementId} edit ho gaya.\nUpdated: ${result.updated}\nFailed: ${result.failed}`);
    }
    if (["announcement_add_emoji_global", "announcement_remove_emoji_global"].includes(session.action)) {
      const channel = isOwner(ctx) ? null : session.channel;
      if (!isOwner(ctx) && (!session.admin || !channel)) return ctx.reply("Permission nahi hai.");
      const emoji = text.trim();
      if (!emoji || emoji.length > 32 || /\s/.test(emoji)) return ctx.reply("Ek valid emoji bhejein.");
      const currentSettings = await getAnnouncementEmojiSettings(channel);
      const current = Array.isArray(currentSettings.reaction_emojis) ? [...currentSettings.reaction_emojis] : [...DEFAULT_ANNOUNCEMENT_EMOJIS];
      if (session.action === "announcement_add_emoji_global") {
        if (current.includes(emoji)) return ctx.reply("Ye emoji pehle se added hai.", announcementManagerKeyboard());
        if (current.length >= 8) return ctx.reply("Maximum 8 reaction emojis allowed hain.", announcementManagerKeyboard());
        await saveAnnouncementEmojiSettings(channel, [...current, emoji]);
        setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
        return ctx.reply(`✅ ${emoji} aage ke announcements ke liye add ho gaya.`, announcementManagerKeyboard());
      }
      if (!current.includes(emoji)) return ctx.reply("Ye emoji current list mein nahi hai.", announcementManagerKeyboard());
      if (current.length <= 1) return ctx.reply("Kam se kam ek reaction emoji rehna zaroori hai.", announcementManagerKeyboard());
      await saveAnnouncementEmojiSettings(channel, current.filter(item => item !== emoji));
      setSession(ctx, { action: "announcement_manager", channel, admin: Boolean(channel) });
      return ctx.reply(`✅ ${emoji} aage ke announcements se remove ho gaya.`, announcementManagerKeyboard());
    }
    if (session.action === "announcement_comment") return processAnnouncementComment(ctx, session, text);

    if (session.action === "admin_scanner") {
      return processAssignment(
        ctx,
        { ...session, action: "scanner_target" },
        text
      );
    }

    if (
      ["admin_target", "scanner_target"].includes(session.action)
    ) {
      return processAssignment(ctx, session, text);
    }
  }

  const key = cleanButton(text);
  const active = await resolveUserActiveChannel(ctx, uid, session);

  /* Owner Panel Back button fix */
  if (key === "Back to User Dashboard") {
    let selected = active?.channel || null;
    if (!selected) {
      const remembered = await supabaseTable(
        `zyntra_user_channels?select=channel_id&telegram_id=eq.${uid}&order=updated_at.desc&limit=1`
      ).catch(() => []);
      if (remembered?.[0]?.channel_id) {
        const found = await refreshChannel(remembered[0].channel_id).catch(() => null);
        selected = found || null;
      }
    }
    if (selected) {
      const fresh = await refreshChannel(selected.id).catch(() => selected);
      return showChannelDashboard(ctx, fresh || selected, true);
    }
    return showMainMenu(ctx);
  }

  /* Refresh channel pause settings before processing dashboard actions */
  if (active?.channel) {
    const fresh = await refreshChannel(active.channel.id)
      .catch(() => active.channel);

    if (fresh) {
      active.channel = fresh;
      sessions.set(uid, active);
    }

    const pauseMessage = pauseMessageFor(active, key);

    if (pauseMessage) {
      return ctx.reply(
        pauseMessage,
        active.admin ? channelAdminKeyboard() : userKeyboard()
      );
    }
  }

  // Shared wallet actions are available to users, channel admins and the owner
  // within the currently selected channel; no channel is auto-switched here.
  if (key === "Add Deposit") {
    if (!active?.channel) return ctx.reply("Pehle apna channel select karein.");
    setSession(ctx, { action: "deposit_amount", channel: active.channel });
    return ctx.reply("💳 Kitna amount add karna hai?\n\nAmount enter karein (minimum ₹1).");
  }
  if (key === "Check Balance") return showWalletBalance(ctx, active?.channel);
  if (key.startsWith("Refer & Earn")) return showReferMenu(ctx);
  if (key === "Tools") return showToolsMenu(ctx);
  if (key === "Hosting") return showHostingMenu(ctx);
  if (key === "Zyntra AI") {
    setSession(ctx, { action: "zyntra_ai_chat", channel: active?.channel || null, admin: Boolean(active?.admin) });
    return ctx.reply(
      "🤖 <b>Zyntra AI Active!</b>\n\n" +
      "Ab aap mujhse kuch bhi pooch sakte hain — sawal, coding, writing, translation ya general chat.\n\n" +
      "<i>Exit karne ke liye /cancel bhejein ya koi aur menu button dabayein.</i>",
      { parse_mode: "HTML" }
    );
  }
  if (key === "Video Downloader") {
    setSession(ctx, { action: "tool_input", toolKey: "video_dl", channel: active?.channel || null, admin: Boolean(active?.admin) });
    return ctx.reply("🎬 <b>VIDEO DOWNLOADER</b>\n\nKoi bhi link bhejein (YouTube, Instagram, TeraBox, DiskWala ya direct .mp4):\n\nCancel: /cancel", { parse_mode: "HTML" });
  }
  if (key === "Wallet History") return showWalletHistory(ctx, active?.channel);
  if (key === "Redeem Promo") {
    if (!active?.channel) return ctx.reply("Pehle channel select karein.");
    setSession(ctx,{action:"promo_redeem_code",channel:active.channel,admin:false});
    return ctx.reply(`🎟️ Promo code bhejein (sabhi channels ke liye valid). Ek user ek promo ko sirf ek baar redeem kar sakta hai. Cancel: /cancel`);
  }
  if (key === "Register Now") {
    return registerActiveContestForChannel(ctx, active?.channel);
  }
  if (key === "My Profile") {
    return showUserProfile(ctx, active?.channel);
  }
  if (key === "Add Votes") {
    return showPaidVoteParticipants(ctx, active?.channel);
  }
  if (key === "Join Live Bet") {
    return showLiveBetsMenu(ctx, active?.channel);
  }
  if (key === "Place Bet") {
    return startCreateBetWizard(ctx, active?.channel, true);
  }
  if (key === "Withdraw") {
    return startWithdrawFlow(ctx, active?.channel);
  }
  if (key === "Create Bet Games") {
    if (!active?.channel) return ctx.reply("Pehle channel select karein.");
    return startCreateBetWizard(ctx, active.channel, false);
  }
  if (key === "Cancel Live Bet") {
    if (!active?.channel) return ctx.reply("Pehle channel select karein.");
    return showCancelLiveBetAdminMenu(ctx, active.channel);
  }
  if (key === "Promo Manager") {
    if (!active?.channel) return ctx.reply("Pehle channel select karein.");
    return showPromoManager(ctx,active.channel);
  }

  if (isOwner(ctx)) {
    try {
      if (key === "Owner Panel") {
        return ctx.reply(
          `👑 ${BOT_NAME}\n\nOwner Panel`,
          ownerKeyboard()
        );
      }

      if (key === "Channel Reports" && active?.channel) return showChannelContestReport(ctx, active.channel);

      if (key === "Admin Panel" && active?.channel) {
        return ctx.reply(
          `🛡️ ADMIN PANEL`,
          channelAdminKeyboard()
        );
      }

      if (
        (key === "Back to Channel Dashboard" || key === "Channel Dashboard") &&
        active?.channel
      ) {
        return showChannelDashboard(ctx, active.channel, true);
      }

      if (key === "Switch Channel") {
        return showMainMenu(ctx, true);
      }

      if (key === "Add Channel") {
        setSession(ctx, { action: "add_channel" });

        return ctx.reply(
          `➕ Channel ka @username ya Telegram Channel ID bhejein.\nBot ko pehle @${BOT_USERNAME} channel Admin banayein.\nCancel: /cancel`
        );
      }

      if (key === "Manage Channels") {
        return showManageChannels(ctx);
      }

      if (key === "Remove Channel") {
        return chooseChannelForRemoval(ctx);
      }

      if (key === "Pause / Resume Channel") {
        const channels = await loadOwnerChannels();

        if (!channels.length) {
          return ctx.reply("Pehle channel add karein.", ownerKeyboard());
        }

        setSession(ctx, {
          action: "pause_pick",
          channels
        });

        return ctx.reply(
          "Pause ya Resume ke liye channel number bhejein:\n\n" +
          channels.map((c, i) =>
            `${i + 1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`
          ).join("\n") +
          "\n\nCancel: /cancel"
        );
      }

      if (key === "Manage Admins" || key === "Manage Global Admins" || key === "Manage Channel Admins") {
        const channels = await loadOwnerChannels();

        if (!channels.length) {
          return ctx.reply("Pehle channel add karein.", ownerKeyboard());
        }

        return ctx.reply(
          "🛡️ Kis channel ke admins dekhne hain?",
          Markup.inlineKeyboard(
            channels.map(c => [
              Markup.button.callback(
                `📢 ${c.channel_name}`,
                `show_channel_admins:${c.id}`
              )
            ])
          )
        );
      }

      if (key === "Manage Scanners") {
        return startScannerConfig(ctx);
      }

      if (key === "Announcement") {
        return startAnnouncement(ctx);
      }
      if (key === "Contest Manager" && active?.channel) return showContestManager(ctx, active.channel);
      if (key === "Bot Status") return showOwnerStatus(ctx);
      if (key === "Bot Settings") return showOwnerSettings(ctx);
      if (key === "Reports") return showOwnerReports(ctx);
      if (key === "Activity Logs") return showOwnerActivityLogs(ctx, 0);
      if (key === "User Management") return showOwnerUsers(ctx, 0);
      if (key === "Payment Records") return showOwnerPayments(ctx, 0);
      if (key === "Broadcast History") return showOwnerBroadcasts(ctx, 0);
      if (key === "Manage Tools") return showOwnerToolsManager(ctx);
      if (key === "Delete Data") return showOwnerDeleteData(ctx);
      if (key === "Send Winning ₹") {
        const channels = await loadOwnerChannels().catch(() => []);
        const defaultChannel = channels[0] || { id: 0, channel_name: "Wallet" };
        setSession(ctx, { action: "owner_give_win_user", channel: defaultChannel });
        return ctx.reply(
          `🟢 <b>SEND WINNING ₹</b>\n\n` +
          `Jis user ko 🟢 Winning ₹ bhejna hai uska <b>Telegram numeric ID</b> bhejein:\n\n` +
          `Cancel: /cancel`,
          { parse_mode: 'HTML' }
        );
      }

    } catch (e) {
      console.error(e);

      return ctx.reply(
        "❌ Request complete nahi ho saki.",
        ownerKeyboard()
      );
    }

  } else {
    if (key === "Switch Channel") {
      return showMainMenu(ctx, true);
    }

    if (active?.admin) {
      if (key === "Admin Panel") {
        return ctx.reply(
          `🛡️ ADMIN PANEL`,
          channelAdminKeyboard()
        );
      }

      if (
        key === "Channel Dashboard" ||
        key === "Back to Channel Dashboard"
      ) {
        return showChannelDashboard(
          ctx,
          active.channel,
          true
        );
      }

      if (key === "Announcement") {
        setSession(ctx, { action: "announcement_manager", channel: null, admin: true });
        return startAnnouncement(ctx, null);
      }
      if (key === "Contest Manager") return showContestManager(ctx, active.channel);
      if (key === "Manage Scanners") {
        setSession(ctx, {
          action: "admin_scanner",
          channel: active.channel,
          admin: true
        });

        return ctx.reply(
          "Scanner Telegram ID aur action bhejein. Format: 123456789 add / remove"
        );
      }

      if (key === "Channel Reports") return showChannelContestReport(ctx, active.channel);
      if (key === "User Management") {
        return showOwnerUsers(ctx, 0);
      }
    }



    if (
      Object.values(BUTTONS.user)
        .map(cleanButton)
        .includes(key)
    ) {
      return ctx.reply("ℹ️ Ye user module abhi enabled nahi hai.");
    }
  }

  const ownerMenuKeys = Object.values(BUTTONS.owner).map(cleanButton);
  const adminMenuKeys = Object.values(BUTTONS.admin).map(cleanButton);
  if (ownerMenuKeys.includes(key) || adminMenuKeys.includes(key)) {
    const reason = !isOwner(ctx)
      ? "Ye Owner Panel ka button hai. Is feature ko sirf bot owner use kar sakta hai."
      : key === "Channel Reports" && !active?.channel
        ? "Pehle Owner Panel se channel select karein, phir Channel Reports kholein."
        : key === "Contest Manager" && !active?.channel
          ? "Pehle channel dashboard select karein. Contest Manager selected channel ke andar hi khulta hai."
          : "Is button ka action is menu flow mein registered nahi hai. Button ko dobara kholne ke liye /start bhejein; agar issue rahe to server.js mein us button ka handler add/fix karna hoga.";
    return ctx.reply(`⚠️ BUTTON ACTION NOT AVAILABLE\n\nButton: ${key}\nReason: ${reason}`, isOwner(ctx) ? ownerKeyboard() : userKeyboard());
  }
  if (isOwner(ctx)) {
    return ctx.reply(`⚠️ OWNER MENU BUTTON MATCH NAHI HUA\n\nReceived: ${text}\nReason: Is text ka Owner Panel ke kisi registered button se match nahi hua. Owner Panel dobara kholkar wahi button dabayein.`, ownerKeyboard());
  }
  return ctx.reply(`⚠️ MENU OPTION MATCH NAHI HUA\n\nReceived: ${text}\nReason: Ye current dashboard ka registered option nahi hai. /start se dashboard refresh karein.`);
});

/* Specific pause buttons toggle */
bot.action(/^pause_toggle:(\d+)$/, async ctx => {
  const s = getSession(ctx);

  if (!isOwner(ctx) || s?.action !== "pause_specific") {
    return ctx.answerCbQuery(
      "Owner only / session expired.",
      { show_alert: true }
    );
  }

  const i = Number(ctx.match[1]);

  if (!Number.isInteger(i) || i < 0 || i >= PAUSABLE_BUTTONS.length) {
    return ctx.answerCbQuery("Invalid button", { show_alert: true });
  }

  const selected = new Set(s.selected || []);

  if (selected.has(PAUSABLE_BUTTONS[i])) {
    selected.delete(PAUSABLE_BUTTONS[i]);
  } else {
    selected.add(PAUSABLE_BUTTONS[i]);
  }

  s.selected = [...selected];
  sessions.set(String(ctx.from.id), s);

  const rows = PAUSABLE_BUTTONS.map((label, index) => [
    Markup.button.callback(
      `${selected.has(label) ? "☑️" : "⬜"} ${label}`,
      `pause_toggle:${index}`
    )
  ]);

  rows.push([
    Markup.button.callback(
      "✅ Save Selected Buttons",
      "pause_save"
    )
  ]);

  await ctx.answerCbQuery(
    selected.has(PAUSABLE_BUTTONS[i]) ? "Selected" : "Unselected"
  );

  return ctx.editMessageReplyMarkup(
    Markup.inlineKeyboard(rows).reply_markup
  );
});

bot.action("pause_save", async ctx => {
  const s = getSession(ctx);

  if (!isOwner(ctx) || s?.action !== "pause_specific") {
    return ctx.answerCbQuery("Session expired.", { show_alert: true });
  }

  if (!s.selected?.length) {
    return ctx.answerCbQuery(
      "Kam se kam ek button select karein.",
      { show_alert: true }
    );
  }

  try {
    await supabaseTable(
      `bot_channels?id=eq.${s.channel.id}`,
      {
        method: "PATCH",
        body: {
          is_active: false,
          pause_reason: s.reason,
          pause_mode: "specific",
          pause_buttons: s.selected
        }
      }
    );

    sessions.delete(String(ctx.from.id));

    await ctx.answerCbQuery("Pause settings saved");

    return ctx.reply(
      `⏸️ ${s.channel.channel_name} pause ho gaya.\nMode: Specific Buttons\nSelected: ${s.selected.join(", ")}\nReason: ${s.reason}`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);

    return ctx.answerCbQuery(
      "Save failed. Migration SQL check karein.",
      { show_alert: true }
    );
  }
});

/* Dedicated error handler */
bot.catch((error, ctx) => {
  if (error?.name === "TimeoutError" || String(error?.message || "").includes("timed out")) {
    console.warn("Telegram handler timeout (ignored for user):", error?.message);
    return;
  }
  console.error("Telegram update error:", {message:error?.message, code:error?.code, description:error?.description, response:error?.response, stack:error?.stack});

  if (ctx?.chat) {
    ctx.reply(
      "Technical dikkat aa gayi. Dobara try karein."
    ).catch(() => {});
  }
});

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    name: BOT_NAME,
    username: "@" + BOT_USERNAME,
    service: "Multi-Channel Bot",
    mode: "Webhook"
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    name: BOT_NAME,
    mode: "webhook"
  });
});

app.use(
  bot.webhookCallback(
    "/telegram/webhook",
    { secretToken: WEBHOOK_SECRET }
  )
);

const server = app.listen(PORT, async () => {
  console.log(`${BOT_NAME} running on port ${PORT}`);

  try {
    // ECONNRESET se bachne ke liye 5 baar retry karega
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        botInfo = await bot.telegram.getMe();
        break;
      } catch (err) {
        if (attempt === 5) throw err;
        console.warn(`getMe() retry ${attempt}/5 failed (${err.code || err.message}), retrying in 3s...`);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
    await loadOwnerSettings();

    if (botInfo.username !== BOT_USERNAME) {
      throw new Error(`Username mismatch: @${botInfo.username}`);
    }

    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await bot.telegram.setWebhook(
          `${APP_URL}/telegram/webhook`,
          {
            secret_token: WEBHOOK_SECRET,
            allowed_updates: [
              "message",
              "callback_query",
              "chat_member",
              "my_chat_member"
            ]
          }
        );
        break;
      } catch (err) {
        if (attempt === 5) throw err;
        console.warn(`setWebhook() retry ${attempt}/5 failed (${err.code || err.message}), retrying in 3s...`);
        await new Promise(r => setTimeout(r, 3000));
      }
    }

    console.log(`Webhook active: @${botInfo.username}`);
    await bot.telegram.setMyCommands([
      { command: "start", description: "Bot start karein aur dashboard kholein" },
      { command: "cancel", description: "Current action cancel karein" }
    ]).catch(e => console.warn("setMyCommands skipped:", e?.message || e));
    await processDueAnnouncementDeletions();
    const announcementDeleteTimer = setInterval(processDueAnnouncementDeletions, 60 * 1000);
    announcementDeleteTimer.unref?.();
    await processDueChannelPromoExpiries();
    const promoExpiryTimer = setInterval(processDueChannelPromoExpiries, 60 * 1000);
    promoExpiryTimer.unref?.();
    const contestDeadlineTimer = setInterval(processDueContestEnds, 60 * 1000);
    contestDeadlineTimer.unref?.();
    await processDueContestEnds();
    const betExpiryTimer = setInterval(processDueBetGameExpiries, 60 * 1000);
    betExpiryTimer.unref?.();
    await processDueBetGameExpiries();
    const planExpiryTimer = setInterval(processDuePlanExpiries, 60 * 1000);
    planExpiryTimer.unref?.();
    await processDuePlanExpiries();
    await restoreRunningHostedBots();

  } catch (e) {
    console.error("Startup error:", e.message);

    server.close(() => process.exit(1));
  }
});

process.on("SIGTERM", () => {
  server.close(() => console.log(`${BOT_NAME} stopped`));
});
