const express = require("express");
const crypto = require("crypto");
const { Telegraf, Markup } = require("telegraf");

const app = express();
app.use(express.json({ limit: "1mb" }));
const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const APP_URL = (process.env.APP_URL || "").replace(/\/+$/, "");
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const OWNER_ID = "7927224931";
const BOT_USERNAME = "PAPA_SAI_PANGA_BOT";
const BOT_NAME = "ZYNTRA BOT";
if (!BOT_TOKEN || !APP_URL || !SUPABASE_URL || !SUPABASE_SECRET_KEY) throw new Error("Required environment variables missing");

const WEBHOOK_SECRET = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex");
const bot = new Telegraf(BOT_TOKEN);
const sessions = new Map();
let botInfo = null;

async function supabaseRpc(functionName, params = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: "POST", headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(params)
  });
  const result = await response.text();
  if (!response.ok) { console.error("Supabase RPC:", functionName, response.status, result); throw new Error("DATABASE_ERROR"); }
  return result ? JSON.parse(result) : null;
}
async function supabaseTable(path, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: options.method || "GET",
    headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}`, "Content-Type": "application/json", Prefer: options.prefer || "return=representation" },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  });
  const body = await response.text();
  if (!response.ok) { console.error("Supabase REST:", response.status, body); throw new Error("DATABASE_ERROR"); }
  return body ? JSON.parse(body) : null;
}

const BUTTONS = {
  owner: {
    addChannel: "➕ Add Channel", manageChannels: "📢 Manage Channels", pause: "⏸️ Pause / Resume Channel",
    channelAdmins: "🛡️ Manage Channel Admins", scanners: "🔍 Manage Scanners", announcement: "📣 Announcement",
    status: "🤖 Bot Status", settings: "🛠️ Bot Settings", reports: "📊 Reports", logs: "📋 Activity Logs",
    allUsers: "👥 User Management", payments: "💳 Payment Records", history: "📜 Broadcast History"
  },
  user: { register: "📝 Register Now", addVotes: "🗳️ Add Votes", balance: "💰 Check Balance", profile: "👤 My Profile", paymentHistory: "🧾 Payment History", walletHistory: "📜 Wallet History" }
};
function ownerKeyboard() {
  const b = BUTTONS.owner;
  return Markup.keyboard([[b.addChannel, b.manageChannels], [b.pause, b.channelAdmins], [b.scanners, b.announcement], [b.status, b.settings], [b.reports, b.logs], [b.allUsers, b.payments], [b.history]]).resize();
}
function userKeyboard() {
  const b = BUTTONS.user;
  return Markup.keyboard([[b.register, b.addVotes], [b.balance, b.profile], [b.paymentHistory, b.walletHistory]]).resize();
}
const isOwner = ctx => String(ctx.from?.id) === OWNER_ID;
const cleanButton = v => String(v || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
const setSession = (ctx, data) => sessions.set(String(ctx.from.id), data);
const getSession = ctx => sessions.get(String(ctx.from.id));
async function showMainMenu(ctx) {
  sessions.delete(String(ctx.from.id));
  return isOwner(ctx) ? ctx.reply(`👑 ${BOT_NAME}\n\nOwner Panel`, ownerKeyboard()) : ctx.reply(`👋 ${BOT_NAME} mein swagat hai!\n\nApna menu select karein.`, userKeyboard());
}
function normalizeChannelInput(value) {
  const input = String(value || "").trim();
  if (/^https?:\/\/(www\.)?t\.me\//i.test(input)) {
    try { const slug = new URL(input).pathname.split("/").filter(Boolean)[0]; if (!slug || slug.startsWith("+") || slug === "c") return null; return "@" + slug.replace(/^@/, ""); } catch { return null; }
  }
  if (input.startsWith("@")) return input;
  if (/^-100\d+$/.test(input) || /^\d+$/.test(input)) return input;
  return null;
}
async function loadOwnerChannels() {
  const data = await supabaseRpc("get_accessible_channels", { p_telegram_id: OWNER_ID });
  if (!data?.ok) throw new Error("CHANNEL_LIST_FAILED");
  return data.channels || [];
}
async function chooseChannel(ctx, action, prompt) {
  const channels = await loadOwnerChannels();
  if (!channels.length) return ctx.reply("📢 Pehle Add Channel se channel add karein.", ownerKeyboard());
  setSession(ctx, { action, channels });
  const lines = channels.map((c, i) => `${i + 1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`);
  return ctx.reply(`${prompt}\n\n${lines.join("\n")}\n\nChannel ka number bhejein. Cancel: /cancel`);
}
async function processAddChannel(ctx, value) {
  const channelInput = normalizeChannelInput(value);
  if (!channelInput) return ctx.reply("❌ @username ya valid Telegram Channel ID bhejein.");
  await ctx.reply("🔍 Channel verify ho raha hai...");
  try {
    const chat = await bot.telegram.getChat(channelInput);
    if (chat.type !== "channel") return ctx.reply("❌ Ye Telegram channel nahi hai.");
    const member = await bot.telegram.getChatMember(chat.id, botInfo.id);
    if (!["administrator", "creator"].includes(member.status)) return ctx.reply(`❌ Bot ko channel Admin banayein: @${BOT_USERNAME}`);
    const username = chat.username ? "@" + chat.username : null;
    const result = await supabaseRpc("add_bot_channel", { p_owner_telegram_id: OWNER_ID, p_channel_id: String(chat.id), p_channel_name: chat.title || "Unnamed Channel", p_channel_username: username, p_channel_link: chat.username ? `https://t.me/${chat.username}` : chat.invite_link || null });
    if (!result?.ok) return ctx.reply(result?.message || "❌ Channel add nahi ho saka.", ownerKeyboard());
    await supabaseRpc("set_channel_bot_admin_status", { p_owner_telegram_id: OWNER_ID, p_channel_id: result.channel_db_id, p_is_admin: true });
    sessions.delete(String(ctx.from.id));
    return ctx.reply(`✅ CHANNEL ADDED\n\n📢 ${chat.title}\n🆔 ${chat.id}\n🤖 Bot Admin: Yes`, ownerKeyboard());
  } catch (e) { console.error("Add channel:", e); return ctx.reply("❌ Channel verify/add nahi ho saka. Bot permissions aur database check karein."); }
}
async function showManageChannels(ctx) {
  try {
    const channels = await loadOwnerChannels();
    if (!channels.length) return ctx.reply("📢 Abhi koi channel add nahi hai.", ownerKeyboard());
    const msg = channels.map((c, i) => `${i + 1}. ${c.channel_name}\n🆔 ${c.channel_id}\n👤 ${c.channel_username || "Private"}\n🤖 Bot Admin: ${c.bot_is_admin ? "Yes" : "No"}\n📌 Status: ${c.is_active ? "Active" : "Paused"}${c.pause_reason ? `\n📝 Reason: ${c.pause_reason}` : ""}${c.channel_link ? `\n🔗 ${c.channel_link}` : ""}`).join("\n\n");
    return ctx.reply(`📢 MANAGE CHANNELS\nTotal: ${channels.length}\n\n${msg}`, ownerKeyboard());
  } catch (e) { console.error(e); return ctx.reply("❌ Channels load nahi ho sake.", ownerKeyboard()); }
}
async function processChannelChoice(ctx, session, text) {
  const index = Number(text) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= session.channels.length) return ctx.reply("❌ List se valid channel number bhejein.");
  const channel = session.channels[index];
  if (session.action === "admin_channel" || session.action === "scanner_channel" || session.action === "announcement_channel") {
    setSession(ctx, { action: session.action.replace("_channel", "_target"), channel });
    const next = session.action === "admin_channel" ? "Channel Admin ka Telegram numeric ID aur action bhejein.\nFormat: 123456789 add\nYa: 123456789 remove" : session.action === "scanner_channel" ? "Scanner ka Telegram numeric ID aur action bhejein.\nFormat: 123456789 add\nYa: 123456789 remove" : "Announcement ka message bhejein. Ye selected channel par publish hoga.";
    return ctx.reply(next + "\nCancel: /cancel");
  }
}
async function startAnnouncement(ctx) { return chooseChannel(ctx, "announcement_channel", "📣 Kis channel par announcement bhejna hai?"); }
async function processAnnouncement(ctx, session, text) {
  try {
    await bot.telegram.sendMessage(session.channel.channel_id, text);
    sessions.delete(String(ctx.from.id));
    return ctx.reply(`✅ Announcement ${session.channel.channel_name} par publish ho gaya.`, ownerKeyboard());
  } catch (e) { console.error(e); return ctx.reply("❌ Message publish nahi hua. Bot admin permissions check karein."); }
}
async function processAssignment(ctx, session, text) {
  const parts = text.trim().split(/\s+/);
  const targetId = parts[0];
  const action = (parts[1] || "add").toLowerCase();
  if (!/^\d{5,20}$/.test(targetId) || !["add", "remove"].includes(action)) return ctx.reply("Format: TelegramID add\nYa: TelegramID remove");
  try {
    if (session.action === "admin_target") {
      const result = await supabaseRpc("set_channel_admin", { p_owner_telegram_id: OWNER_ID, p_channel_id: session.channel.id, p_admin_telegram_id: targetId, p_action: action });
      if (!result?.ok) return ctx.reply(result?.message || "❌ Admin update nahi hua.");
    } else {
      const result = await supabaseRpc("set_channel_scanner", { p_channel_id: session.channel.id, p_admin_telegram_id: OWNER_ID, p_scanner_telegram_id: targetId, p_scanner_name: null, p_action: action });
      if (!result?.ok) return ctx.reply(result?.message || "❌ Scanner update nahi hua.");
    }
    sessions.delete(String(ctx.from.id));
    return ctx.reply(`✅ ${session.action === "admin_target" ? "Channel Admin" : "Scanner"} ${action === "add" ? "assign" : "remove"} ho gaya.`, ownerKeyboard());
  } catch (e) { console.error(e); return ctx.reply("❌ Update fail hua. Database aur permissions check karein."); }
}

bot.start(showMainMenu);
bot.command("menu", showMainMenu);
bot.command("cancel", async ctx => { sessions.delete(String(ctx.from.id)); return ctx.reply("❌ Action cancel kar diya gaya.", isOwner(ctx) ? ownerKeyboard() : userKeyboard()); });
bot.on("text", async ctx => {
  const text = ctx.message.text.trim();
  if (text.startsWith("/")) return;
  const uid = String(ctx.from.id);
  const session = getSession(ctx);
  if (session) {
    if (!isOwner(ctx)) { sessions.delete(uid); return ctx.reply("❌ Permission denied."); }
    if (session.action === "add_channel") return processAddChannel(ctx, text);
    if (session.action === "pause_pick") {
      const index = Number(text) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= session.channels.length) return ctx.reply("❌ List se valid channel number bhejein.");
      const channel = session.channels[index];
      if (!channel.is_active) {
        try {
          await supabaseTable(`bot_channels?id=eq.${channel.id}`, { method: "PATCH", body: { is_active: true, pause_reason: null } });
          sessions.delete(uid);
          return ctx.reply(`▶️ ${channel.channel_name} resume kar diya gaya.`, ownerKeyboard());
        } catch (e) { console.error(e); return ctx.reply("❌ Channel resume nahi ho saka."); }
      }
      setSession(ctx, { action: "pause_reason", channel });
      return ctx.reply(`⏸️ ${channel.channel_name} ko pause karne ka reason bhejein. (Max 500 characters)`);
    }
    if (session.action === "pause_reason") {
      const reason = text.slice(0, 500);
      try {
        await supabaseTable(`bot_channels?id=eq.${session.channel.id}`, { method: "PATCH", body: { is_active: false, pause_reason: reason } });
        sessions.delete(uid);
        return ctx.reply(`⏸️ ${session.channel.channel_name} pause kar diya gaya.\nReason: ${reason}`, ownerKeyboard());
      } catch (e) { console.error(e); return ctx.reply("❌ Channel pause nahi ho saka. Supabase permission/column check karein."); }
    }
    if (["admin_channel", "scanner_channel", "announcement_channel"].includes(session.action)) return processChannelChoice(ctx, session, text);
    if (session.action === "announcement_target") return processAnnouncement(ctx, session, text);
    if (["admin_target", "scanner_target"].includes(session.action)) return processAssignment(ctx, session, text);
  }
  const key = cleanButton(text);
  if (isOwner(ctx)) {
    try {
      if (key === "Add Channel") { setSession(ctx, { action: "add_channel" }); return ctx.reply(`➕ Channel ka @username ya Telegram Channel ID bhejein.\nBot ko pehle @${BOT_USERNAME} channel Admin banayein.\nCancel: /cancel`); }
      if (key === "Manage Channels") return showManageChannels(ctx);
      if (key === "Pause / Resume Channel") {
        const channels = await loadOwnerChannels();
        if (!channels.length) return ctx.reply("Pehle channel add karein.", ownerKeyboard());
        setSession(ctx, { action: "pause_pick", channels });
        return ctx.reply("Channel number bhejein:\n\n" + channels.map((c,i)=>`${i+1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`).join("\n") + "\nCancel: /cancel");
      }
      if (key === "Manage Channel Admins") return chooseChannel(ctx, "admin_channel", "🛡️ Kis channel ke admins manage karne hain?");
      if (key === "Manage Scanners") return chooseChannel(ctx, "scanner_channel", "🔍 Kis channel ke scanners manage karne hain?");
      if (key === "Announcement") return startAnnouncement(ctx);
      if (key === "Bot Status") {
        const me = await bot.telegram.getMe(); const wh = await bot.telegram.getWebhookInfo();
        return ctx.reply(`🤖 ${BOT_NAME} STATUS\n\nUsername: @${me.username}\nWebhook: ${wh.url ? "Active" : "Inactive"}\nPending Updates: ${wh.pending_update_count || 0}`, ownerKeyboard());
      }
      if (Object.values(BUTTONS.owner).map(cleanButton).includes(key)) return ctx.reply("ℹ️ Ye module abhi active nahi hai. Is build mein sirf verified features ko enable kiya gaya hai.", ownerKeyboard());
    } catch (e) { console.error(e); return ctx.reply("❌ Request complete nahi ho saki.", ownerKeyboard()); }
  } else {
    if (key === "Register Now") return ctx.reply("📝 Registration filhaal Owner ke instruction ke mutabik OFF hai.", userKeyboard());
    if (key === "Add Votes") return ctx.reply("ℹ️ Paid Votes aur betting features disabled hain.", userKeyboard());
    if (Object.values(BUTTONS.user).map(cleanButton).includes(key)) return ctx.reply("ℹ️ Ye user module abhi enabled nahi hai.", userKeyboard());
  }
  return ctx.reply("Menu se option select karein.", isOwner(ctx) ? ownerKeyboard() : userKeyboard());
});

// Dedicated second stage for pause/resume selection and reason.
bot.catch((error, ctx) => { console.error("Telegram update error:", error); if (ctx?.chat) ctx.reply("Technical dikkat aa gayi. Dobara try karein.").catch(() => {}); });
app.get("/", (_req,res)=>res.json({ok:true,name:BOT_NAME,username:"@"+BOT_USERNAME,service:"Multi-Channel Bot",mode:"Webhook"}));
app.get("/health", (_req,res)=>res.json({ok:true,name:BOT_NAME,mode:"webhook"}));
app.use(bot.webhookCallback("/telegram/webhook", { secretToken: WEBHOOK_SECRET }));
const server = app.listen(PORT, async () => {
  console.log(`${BOT_NAME} running on port ${PORT}`);
  try {
    botInfo = await bot.telegram.getMe();
    if (botInfo.username !== BOT_USERNAME) throw new Error(`Username mismatch: @${botInfo.username}`);
    await bot.telegram.setWebhook(`${APP_URL}/telegram/webhook`, { secret_token: WEBHOOK_SECRET, allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"] });
    console.log(`Webhook active: @${botInfo.username}`);
  } catch (e) { console.error("Startup error:", e.message); server.close(()=>process.exit(1)); }
});
process.on("SIGTERM",()=>server.close(()=>console.log(`${BOT_NAME} stopped`)));
