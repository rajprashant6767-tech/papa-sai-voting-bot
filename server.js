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

if (!BOT_TOKEN || !APP_URL || !SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  throw new Error("Required environment variables missing");
}

const WEBHOOK_SECRET = crypto.createHash("sha256").update(BOT_TOKEN).digest("hex");
const bot = new Telegraf(BOT_TOKEN);
const sessions = new Map();
let botInfo = null;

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

const BUTTONS = {
  owner: {
    addChannel: "➕ Add Channel",
    manageChannels: "📢 Manage Channels",
    removeChannel: "🗑️ Remove Channel",
    pause: "⏸️ Pause / Resume Channel",
    channelAdmins: "🛡️ Manage Channel Admins",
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
    history: "📜 Broadcast History"
  },

  user: {
    register: "📝 Register Now",
    addVotes: "🗳️ Add Votes",
    balance: "💰 Check Balance",
    profile: "👤 My Profile",
    paymentHistory: "🧾 Payment History",
    walletHistory: "📜 Wallet History",
    switchChannel: "🔄 Switch Channel"
  },

  admin: {
    channel: "📊 Channel Dashboard",
    switchChannel: "🔄 Switch Channel",
    back: "↩️ Back to Channel Dashboard",
    users: "👥 User Management",
    reports: "📈 Channel Reports",
    announcement: "📣 Announcement",
    scanners: "🔍 Manage Scanners"
  }
};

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
    ["↩️ Back to User Dashboard"]
  ]).resize();
}

function userKeyboard() {
  const b = BUTTONS.user;

  return Markup.keyboard([
    [b.register, b.addVotes],
    [b.balance, b.profile],
    [b.paymentHistory, b.walletHistory],
    [b.switchChannel]
  ]).resize();
}

function channelAdminKeyboard() {
  const b = BUTTONS.admin;

  return Markup.keyboard([
    [b.channel, b.switchChannel],
    [b.users, b.reports],
    [b.announcement, b.scanners],
    ["↩️ Back to User Dashboard"]
  ]).resize();
}

function channelUserDashboardKeyboard(isAdminUser = false, isOwnerUser = false) {
  const b = BUTTONS.user;

  const rows = [
    [b.register, b.addVotes],
    [b.balance, b.profile],
    [b.paymentHistory, b.walletHistory],
    [b.switchChannel]
  ];

  if (isAdminUser) rows.push(["🛡️ Admin Panel"]);
  if (isOwnerUser) rows.push(["👑 Owner Panel"]);

  return Markup.keyboard(rows).resize();
}

async function getActiveChannels() {
  return await supabaseTable(
    "bot_channels?select=id,channel_id,channel_name,channel_username,channel_link,is_active,pause_reason&is_active=eq.true&order=created_at.asc"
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

  return (result.channels || []).filter(c => c.is_active);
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
      "Abhi koi active channel available nahi hai. Kripya baad mein /start karein.",
      userKeyboard()
    );
  }

  if (!joined.length) {
    return ctx.reply(
      `👋 ZYNTRA BOT mein swagat hai!\n\nApp use karne ke liye pehle neeche diye gaye channel(s) join karein. Join karne ke baad ‘I Joined — Check Again’ dabayein.`,
      channelJoinKeyboard(channels)
    );
  }

  setSession(ctx, {
    action: "user_channel_pick",
    channels: joined
  });

  const rows = joined.map((c, i) => [
    Markup.button.callback(
      `${i + 1}. ${c.channel_name}`,
      `select_channel:${c.id}`
    )
  ]);

  return ctx.reply(
    `👋 ZYNTRA BOT mein swagat hai!\n\nAap kis channel ka dashboard kholna chahte hain?`,
    Markup.inlineKeyboard(rows)
  );
}

async function showChannelDashboard(ctx, channel, admin = false) {
  const ownerUser = isOwner(ctx);
  const adminUser = ownerUser || admin;

  sessions.set(String(ctx.from.id), {
    action: "active_channel",
    channel,
    admin: adminUser
  });

  const text = `📢 ${channel.channel_name}\n\n👤 User Dashboard\n\nChannel select ho gaya hai. Registration filhaal OFF hai.`;

  return ctx.reply(
    text,
    channelUserDashboardKeyboard(adminUser, ownerUser)
  );
}

const isOwner = ctx => String(ctx.from?.id) === OWNER_ID;

const cleanButton = v =>
  String(v || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

const setSession = (ctx, data) =>
  sessions.set(String(ctx.from.id), data);

const getSession = ctx =>
  sessions.get(String(ctx.from.id));

async function showMainMenu(ctx) {
  sessions.delete(String(ctx.from.id));

  try {
    if (isOwner(ctx)) {
      const channels = await loadOwnerChannels();

      if (!channels.length) {
        return ctx.reply(
          `👑 ${BOT_NAME}\n\nAbhi koi active channel nahi hai. Owner Panel se channel add karein.`,
          ownerKeyboard()
        );
      }

      setSession(ctx, {
        action: "owner_channel_pick",
        channels
      });

      return ctx.reply(
        `👑 ${BOT_NAME}\n\nPehle channel select karein jiska dashboard kholna hai:`,
        Markup.inlineKeyboard(
          channels.map(c => [
            Markup.button.callback(
              `📢 ${c.channel_name}`,
              `select_owner_channel:${c.id}`
            )
          ])
        )
      );
    }

    const allChannels = await getActiveChannels();
    const joined = await getJoinedChannels(ctx, allChannels);
    const adminChannels = await getAdminChannels(ctx.from.id);

    const adminJoined = joined.filter(c =>
      adminChannels.some(a => String(a.id) === String(c.id))
    );

    if (adminJoined.length) {
      return showUserChannelPicker(ctx, allChannels, adminJoined);
    }

    return showUserChannelPicker(ctx, allChannels, joined);

  } catch (e) {
    console.error("User start:", e);
    return ctx.reply(
      "App channels load nahi ho paaye. Thodi der baad /start karein."
    );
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

async function loadOwnerChannels() {
  const data = await supabaseRpc("get_accessible_channels", {
    p_telegram_id: OWNER_ID
  });

  if (!data?.ok) throw new Error("CHANNEL_LIST_FAILED");

  return data.channels || [];
}

async function chooseChannel(ctx, action, prompt) {
  const channels = await loadOwnerChannels();

  if (!channels.length) {
    return ctx.reply(
      "📢 Pehle Add Channel se channel add karein.",
      ownerKeyboard()
    );
  }

  setSession(ctx, { action, channels });

  const lines = channels.map(
    (c, i) => `${i + 1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`
  );

  return ctx.reply(
    `${prompt}\n\n${lines.join("\n")}\n\nChannel ka number bhejein. Cancel: /cancel`
  );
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

    const username = chat.username ? "@" + chat.username : null;

    const result = await supabaseRpc("add_bot_channel", {
      p_owner_telegram_id: OWNER_ID,
      p_channel_id: String(chat.id),
      p_channel_name: chat.title || "Unnamed Channel",
      p_channel_username: username,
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
      return ctx.reply(
        "📢 Abhi koi channel add nahi hai.",
        ownerKeyboard()
      );
    }

    const msg = channels.map((c, i) =>
      `${i + 1}. ${c.channel_name}\n` +
      `🆔 ${c.channel_id}\n` +
      `👤 ${c.channel_username || "Private"}\n` +
      `🤖 Bot Admin: ${c.bot_is_admin ? "Yes" : "No"}\n` +
      `📌 Status: ${c.is_active ? "Active" : "Paused"}` +
      `${c.pause_reason ? `\n📝 Reason: ${c.pause_reason}` : ""}` +
      `${c.channel_link ? `\n🔗 ${c.channel_link}` : ""}`
    ).join("\n\n");

    return ctx.reply(
      `📢 MANAGE CHANNELS\nTotal: ${channels.length}\n\n${msg}`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);
    return ctx.reply(
      "❌ Channels load nahi ho sake.",
      ownerKeyboard()
    );
  }
}

/*
 * CHANNEL ADMIN LIST
 * Owner ko count/list se exclude karta hai.
 * Baaki admins ke names/IDs aur Remove buttons dikhata hai.
 */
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

    // Owner ko admin count aur list se exclude karo.
    const admins = (result.admins || []).filter(
      admin => String(admin.telegram_id) !== String(OWNER_ID)
    );

    // Telegram se available admin names fetch karo.
    const enrichedAdmins = await Promise.all(
      admins.map(async admin => {
        try {
          const chat = await bot.telegram.getChat(admin.telegram_id);

          const fullName = [
            chat.first_name,
            chat.last_name
          ].filter(Boolean).join(" ");

          return {
            ...admin,
            display_name:
              fullName ||
              (chat.username ? `@${chat.username}` : "Telegram User")
          };

        } catch {
          return {
            ...admin,
            display_name: "Name unavailable"
          };
        }
      })
    );

    // Har admin ke saamne alag Remove button.
    const rows = enrichedAdmins.map(admin => [
      Markup.button.callback(
        `➖ Remove ${
          admin.display_name === "Name unavailable"
            ? admin.telegram_id
            : admin.display_name
        }`,
        `remove_channel_admin:${channel.id}:${admin.telegram_id}`
      )
    ]);

    rows.push([
      Markup.button.callback(
        "➕ Add Admin",
        `add_channel_admin:${channel.id}`
      )
    ]);

    const list = enrichedAdmins.length
      ? enrichedAdmins.map((admin, index) =>
          `${index + 1}. ${admin.display_name}\n` +
          `   Telegram ID: ${admin.telegram_id}\n` +
          `   Assigned: ${
            admin.created_at
              ? new Date(admin.created_at).toLocaleString("en-IN")
              : "Unknown"
          }`
        ).join("\n\n")
      : "Abhi Owner ke alawa koi admin assigned nahi hai.";

    return ctx.reply(
      `🛡️ CHANNEL ADMINS\n\n` +
      `Channel: ${channel.channel_name}\n` +
      `Total Admins (Owner excluded): ${admins.length}\n\n` +
      `${list}\n\n` +
      `Kisi admin ko remove karne ke liye uske button par click karein.`,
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
    return ctx.reply(
      "📢 Koi channel available nahi hai.",
      ownerKeyboard()
    );
  }

  const rows = channels.map(c => [
    Markup.button.callback(
      `🗑️ ${c.channel_name}`,
      `remove_channel:${c.id}`
    )
  ]);

  return ctx.reply(
    "⚠️ CHANNEL PERMANENT REMOVAL\n\nChannel select karein. Is action se channel aur usse linked database records delete honge. Ye undo nahi ho sakta.",
    Markup.inlineKeyboard(rows)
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
    session.action === "admin_channel" ||
    session.action === "scanner_channel" ||
    session.action === "announcement_channel"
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

async function startAnnouncement(ctx) {
  return chooseChannel(
    ctx,
    "announcement_channel",
    "📣 Kis channel par announcement bhejna hai?"
  );
}

async function processAnnouncement(ctx, session, text) {
  try {
    await bot.telegram.sendMessage(
      session.channel.channel_id,
      text
    );

    sessions.delete(String(ctx.from.id));

    return ctx.reply(
      `✅ Announcement ${session.channel.channel_name} par publish ho gaya.`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);
    return ctx.reply(
      "❌ Message publish nahi hua. Bot admin permissions check karein."
    );
  }
}

async function processAssignment(ctx, session, text) {
  const parts = text.trim().split(/\s+/);
  const targetId = parts[0];
  const action = (parts[1] || "add").toLowerCase();

  if (!/^\d{5,20}$/.test(targetId) || !["add", "remove"].includes(action)) {
    return ctx.reply(
      "Format: TelegramID add\nYa: TelegramID remove"
    );
  }

  if (
    session.action === "admin_target" &&
    String(targetId) === String(OWNER_ID) &&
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
        return ctx.reply(
          result?.message || "❌ Admin update nahi hua."
        );
      }

      if (action === "add") {
        const access = await supabaseRpc(
          "get_accessible_channels",
          { p_telegram_id: targetId }
        );

        const assigned = (access?.channels || []).some(
          c => String(c.id) === String(session.channel.id)
        );

        if (!assigned) {
          return ctx.reply(
            "⚠️ Database ne admin save kiya, lekin access list mein verify nahi hua. channel_admins table aur get_accessible_channels RPC check karein."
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
        return ctx.reply(
          result?.message || "❌ Scanner update nahi hua."
        );
      }
    }

    sessions.delete(String(ctx.from.id));

    return ctx.reply(
      `✅ ${session.action === "admin_target" ? "Channel Admin" : "Scanner"} ${action === "add" ? "assign" : "remove"} ho gaya.`,
      ownerKeyboard()
    );

  } catch (e) {
    console.error(e);
    return ctx.reply(
      "❌ Update fail hua. Database aur permissions check karein."
    );
  }
}

bot.start(showMainMenu);
bot.command("menu", showMainMenu);

bot.command("cancel", async ctx => {
  sessions.delete(String(ctx.from.id));

  return ctx.reply(
    "❌ Action cancel kar diya gaya.",
    isOwner(ctx) ? ownerKeyboard() : userKeyboard()
  );
});

bot.action("check_membership", async ctx => {
  await ctx.answerCbQuery("Membership check ho rahi hai...");

  try {
    const channels = await getActiveChannels();
    const joined = await getJoinedChannels(ctx, channels);
    const adminChannels = await getAdminChannels(ctx.from.id);

    const adminJoined = joined.filter(c =>
      adminChannels.some(a => String(a.id) === String(c.id))
    );

    await showUserChannelPicker(
      ctx,
      channels,
      adminJoined.length ? adminJoined : joined
    );

  } catch (e) {
    console.error(e);
    await ctx.reply(
      "Membership check nahi ho saka. /start dobara karein."
    );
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

/*
 * REMOVE CHANNEL ADMIN
 * Owner-only action.
 * Owner ID is protected even if a crafted callback is sent.
 */
bot.action(/^remove_channel_admin:(\d+):(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery(
      "Owner only.",
      { show_alert: true }
    );
  }

  try {
    const channelId = ctx.match[1];
    const targetId = ctx.match[2];

    // Owner ko remove karna allowed nahi hai.
    if (String(targetId) === String(OWNER_ID)) {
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

    const channels = await loadOwnerChannels();

    const channel = channels.find(
      c => String(c.id) === String(channelId)
    );

    if (channel) {
      return showChannelAdmins(ctx, channel);
    }

    return ctx.reply(
      "✅ Admin remove ho gaya.",
      ownerKeyboard()
    );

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
    return ctx.answerCbQuery(
      "Owner only.",
      { show_alert: true }
    );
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

  setSession(ctx, {
    action: "admin_target",
    channel
  });

  return ctx.reply(
    `Naye admin ka Telegram numeric ID bhejein.\nFormat: 123456789 add\nCancel: /cancel`
  );
});

bot.action(/^remove_channel:(\d+)$/, async ctx => {
  if (!isOwner(ctx)) {
    return ctx.answerCbQuery(
      "Owner only.",
      { show_alert: true }
    );
  }

  try {
    const id = ctx.match[1];
    const channels = await loadOwnerChannels();

    const channel = channels.find(
      c => String(c.id) === String(id)
    );

    if (!channel) {
      return ctx.answerCbQuery(
        "Channel not found",
        { show_alert: true }
      );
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

    const adminChannels = await getAdminChannels(ctx.from.id);

    const isChannelAdmin = adminChannels.some(
      c => String(c.id) === String(channel.id)
    );

    await ctx.answerCbQuery("Channel selected");

    await showChannelDashboard(
      ctx,
      channel,
      isChannelAdmin
    );

  } catch (e) {
    console.error("Channel selection:", e);

    await ctx.answerCbQuery(
      "Selection failed",
      { show_alert: true }
    );
  }
});

bot.on("text", async ctx => {
  const text = ctx.message.text.trim();

  if (text.startsWith("/")) return;

  const uid = String(ctx.from.id);
  const session = getSession(ctx);

  if (session) {
    const adminSession =
      Boolean(session.admin) &&
      ["admin_announcement", "admin_scanner"].includes(session.action);

    if (
      !isOwner(ctx) &&
      !adminSession &&
      session.action !== "active_channel" &&
      session.action !== "user_channel_pick"
    ) {
      sessions.delete(uid);
      return ctx.reply("❌ Permission denied.");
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
            "❌ Channel delete nahi hua. Database function ka response check karein.",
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

    if (session.action === "add_channel") {
      return processAddChannel(ctx, text);
    }

    if (session.action === "pause_pick") {
      const index = Number(text) - 1;

      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= session.channels.length
      ) {
        return ctx.reply(
          "❌ List se valid channel number bhejein."
        );
      }

      const channel = session.channels[index];

      if (!channel.is_active) {
        try {
          await supabaseTable(
            `bot_channels?id=eq.${channel.id}`,
            {
              method: "PATCH",
              body: {
                is_active: true,
                pause_reason: null
              }
            }
          );

          sessions.delete(uid);

          return ctx.reply(
            `▶️ ${channel.channel_name} resume kar diya gaya.`,
            ownerKeyboard()
          );

        } catch (e) {
          console.error(e);
          return ctx.reply(
            "❌ Channel resume nahi ho saka."
          );
        }
      }

      setSession(ctx, {
        action: "pause_reason",
        channel
      });

      return ctx.reply(
        `⏸️ ${channel.channel_name} ko pause karne ka reason bhejein. (Max 500 characters)`
      );
    }

    if (session.action === "pause_reason") {
      const reason = text.slice(0, 500);

      try {
        await supabaseTable(
          `bot_channels?id=eq.${session.channel.id}`,
          {
            method: "PATCH",
            body: {
              is_active: false,
              pause_reason: reason
            }
          }
        );

        sessions.delete(uid);

        return ctx.reply(
          `⏸️ ${session.channel.channel_name} pause kar diya gaya.\nReason: ${reason}`,
          ownerKeyboard()
        );

      } catch (e) {
        console.error(e);

        return ctx.reply(
          "❌ Channel pause nahi ho saka. Supabase permission/column check karein."
        );
      }
    }

    if (
      [
        "admin_channel",
        "scanner_channel",
        "announcement_channel"
      ].includes(session.action)
    ) {
      return processChannelChoice(ctx, session, text);
    }

    if (session.action === "announcement_target") {
      return processAnnouncement(ctx, session, text);
    }

    if (session.action === "admin_announcement") {
      return processAnnouncement(ctx, session, text);
    }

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

  if (isOwner(ctx)) {
    try {
      const activeOwner =
        session?.action === "active_channel" ? session : null;

      if (key === "Owner Panel") {
        return ctx.reply(
          `👑 ${BOT_NAME}\n\nOwner Panel`,
          ownerKeyboard()
        );
      }

      if (key === "Admin Panel" && activeOwner?.channel) {
        return ctx.reply(
          `🛡️ ADMIN PANEL\n\nChannel: ${activeOwner.channel.channel_name}`,
          channelAdminKeyboard(true)
        );
      }

      if (
        key === "Back to Channel Dashboard" &&
        activeOwner?.channel
      ) {
        return showChannelDashboard(
          ctx,
          activeOwner.channel,
          true
        );
      }

      if (key === "Switch Channel") {
        return showMainMenu(ctx);
      }

      if (
        key === "Channel Dashboard" &&
        activeOwner?.channel
      ) {
        return showChannelDashboard(
          ctx,
          activeOwner.channel,
          true
        );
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
          return ctx.reply(
            "Pehle channel add karein.",
            ownerKeyboard()
          );
        }

        setSession(ctx, {
          action: "pause_pick",
          channels
        });

        return ctx.reply(
          "Channel number bhejein:\n\n" +
          channels.map((c, i) =>
            `${i + 1}. ${c.channel_name} — ${c.is_active ? "Active" : "Paused"}`
          ).join("\n") +
          "\nCancel: /cancel"
        );
      }

      if (key === "Manage Channel Admins") {
        const channels = await loadOwnerChannels();

        if (!channels.length) {
          return ctx.reply(
            "Pehle channel add karein.",
            ownerKeyboard()
          );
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
        return chooseChannel(
          ctx,
          "scanner_channel",
          "🔍 Kis channel ke scanners manage karne hain?"
        );
      }

      if (key === "Announcement") {
        return startAnnouncement(ctx);
      }

      if (key === "Bot Status") {
        const me = await bot.telegram.getMe();
        const wh = await bot.telegram.getWebhookInfo();

        return ctx.reply(
          `🤖 ${BOT_NAME} STATUS\n\nUsername: @${me.username}\nWebhook: ${wh.url ? "Active" : "Inactive"}\nPending Updates: ${wh.pending_update_count || 0}`,
          ownerKeyboard()
        );
      }

      if (
        Object.values(BUTTONS.owner)
          .map(cleanButton)
          .includes(key)
      ) {
        return ctx.reply(
          "ℹ️ Ye module abhi active nahi hai. Is build mein sirf verified features ko enable kiya gaya hai.",
          ownerKeyboard()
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
    const active =
      session?.action === "active_channel" ? session : null;

    if (key === "Switch Channel") {
      return showMainMenu(ctx);
    }

    if (active?.admin) {
      if (key === "Admin Panel") {
        return ctx.reply(
          `🛡️ ADMIN PANEL\n\nChannel: ${active.channel.channel_name}`,
          channelAdminKeyboard()
        );
      }

      if (
        key === "Back to User Dashboard" ||
        key === "Back to Channel Dashboard"
      ) {
        return showChannelDashboard(
          ctx,
          active.channel,
          true
        );
      }

      if (key === "Channel Dashboard") {
        return showChannelDashboard(
          ctx,
          active.channel,
          true
        );
      }

      if (key === "Announcement") {
        setSession(ctx, {
          action: "admin_announcement",
          channel: active.channel,
          admin: true
        });

        return ctx.reply(
          "Announcement message bhejein. Cancel: /cancel"
        );
      }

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

      if (
        key === "User Management" ||
        key === "Channel Reports"
      ) {
        return ctx.reply(
          "ℹ️ Is module ka secure backend workflow abhi enable nahi hai.",
          channelAdminKeyboard()
        );
      }
    }

    if (key === "Register Now") {
      return ctx.reply(
        "📝 Registration filhaal OFF hai.",
        active?.admin ? channelAdminKeyboard() : userKeyboard()
      );
    }

    if (key === "Add Votes") {
      return ctx.reply(
        "ℹ️ Paid Votes aur betting features disabled hain.",
        active?.admin ? channelAdminKeyboard() : userKeyboard()
      );
    }

    if (
      Object.values(BUTTONS.user)
        .map(cleanButton)
        .includes(key)
    ) {
      return ctx.reply(
        "ℹ️ Ye user module abhi enabled nahi hai.",
        active?.admin ? channelAdminKeyboard() : userKeyboard()
      );
    }
  }

  return ctx.reply(
    "Menu se option select karein.",
    isOwner(ctx) ? ownerKeyboard() : userKeyboard()
  );
});

// Dedicated error handler.
bot.catch((error, ctx) => {
  console.error("Telegram update error:", error);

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
    botInfo = await bot.telegram.getMe();

    if (botInfo.username !== BOT_USERNAME) {
      throw new Error(
        `Username mismatch: @${botInfo.username}`
      );
    }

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

    console.log(`Webhook active: @${botInfo.username}`);

  } catch (e) {
    console.error("Startup error:", e.message);

    server.close(() => process.exit(1));
  }
});

process.on("SIGTERM", () => {
  server.close(() => console.log(`${BOT_NAME} stopped`));
});
