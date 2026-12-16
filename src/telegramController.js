import { setTimeout as sleep } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createTelegramApi } from "./telegramApi.js";
import { addVaultLinks, listVaultLinks, addCommunityVaultLinks, listCommunityVaultLinks, getCommunityVaultLinksByCodes } from "./linkVault.js";
import { styleInlineKeyboard, styleTelegramText } from "./telegramPresentation.js";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";
import { getCampaignSnapshot } from "./promoBridge.js";
import { getTelegramBillingStatus, saveTelegramPayment, normalizeEmail, linkTelegramAccount, unlinkTelegramAccountByTelegram } from "./accountAuth.js";

const MAX_JOIN_BATCH = 200;
const JOIN_DELAY_MS = 4000;

export function startTelegramController({ requestPairingForSession, reconnectSession, createOrGetSession, getSession, logoutSession, sessions, engine, campaignRoute }) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) {
    console.warn("[TELEGRAM] TELEGRAM_BOT_TOKEN is not set; Telegram controller is disabled.");
    return;
  }

  const ownerIds = new Set(
    String(process.env.TELEGRAM_OWNER_IDS || "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean)
  );
  if (ownerIds.size === 0) {
    console.error("[TELEGRAM SECURITY] TELEGRAM_OWNER_IDS is empty. All controller actions are locked until the owner allowlist is configured.");
  }
  const pending = new Map();
  const groupStatusJobs = new Map();
  const joinJobs = new Map();
  const joinQueues = new Map();
  const joinDrafts = new Map();
  const communityVaultSelections = new Map();
  const JOIN_STATE_KEY = "telegram-join-state-v1";
  let joinStateWriteQueue = Promise.resolve();

  async function persistJoinState() {
    if (!isDurableStateConfigured()) return false;
    const snapshot = {
      version: 1,
      active: [...joinJobs.entries()].map(([userId, job]) => [userId, job]),
      queues: [...joinQueues.entries()],
      sections: [...activeSections.entries()],
      savedAt: new Date().toISOString(),
    };
    const operation = joinStateWriteQueue.then(() => writeDurableState(JOIN_STATE_KEY, snapshot));
    joinStateWriteQueue = operation.catch(() => {});
    return operation;
  }

  async function restoreJoinState() {
    if (!isDurableStateConfigured()) {
      const missing = [
        !process.env.CF_ACCOUNT_ID ? "CF_ACCOUNT_ID" : "",
        !process.env.CF_D1_DATABASE_ID ? "CF_D1_DATABASE_ID" : "",
        !process.env.CF_API_TOKEN ? "CF_API_TOKEN" : "",
      ].filter(Boolean);
      console.warn("[JOIN QUEUE] Durable recovery is not enabled. Missing Render variable(s): " + missing.join(", ") + ". Use a Cloudflare API token with D1:Edit permission; this Render Free service has no persistent disk.");
      return;
    }
    const saved = await readDurableState(JOIN_STATE_KEY, null);
    if (!saved || saved.version !== 1) return;
    for (const [userId, job] of Array.isArray(saved.active) ? saved.active : []) {
      if (!job || !userId) continue;
      if (["running", "paused"].includes(job.status)) {
        job.status = "interrupted";
        if (job.inFlightCode) {
          job.uncertainCodes = [...new Set([...(job.uncertainCodes || []), job.inFlightCode])];
          job.inFlightCode = null;
        }
        job.current = "Service restarted during this job. Any in-flight invite was marked uncertain and will not be retried automatically.";
        job.interruptedAt = Date.now();
      }
      joinJobs.set(String(userId), job);
    }
    for (const [userId, jobs] of Array.isArray(saved.queues) ? saved.queues : []) {
      if (!userId || !Array.isArray(jobs)) continue;
      joinQueues.set(String(userId), jobs.filter((job) => job && job.status === "queued").slice(0, 20));
    }
    for (const [userId, section] of Array.isArray(saved.sections) ? saved.sections : []) {
      if (userId && typeof section === "string" && /^[a-z0-9_-]{2,20}$/.test(section)) activeSections.set(String(userId), section);
    }
    console.log("[JOIN QUEUE] Restored " + [...joinQueues.values()].reduce((sum, jobs) => sum + jobs.length, 0) + " waiting job(s) and " + joinJobs.size + " job record(s) from D1.");
    await persistJoinState();
  }
  const activeSections = new Map();
  const appScreens = new Map();
  const campaignSettings = new Map();
  const inboxEnabled = new Set();
  const replyTargets = new Map();
  let replySequence = 0;
  const lastAction = new Map();
  const updateQueues = new Map();
  let reminderWriteQueue = Promise.resolve();
  const reminderFile = path.resolve(process.env.BOT_DATA_DIR || "./data", "telegram-reminders.json");
  let reminders = [];
  let reminderTimer = null;
  let stateCleanupTimer = null;
  async function saveReminders() {
    const snapshot = JSON.stringify({ version: 1, reminders }, null, 2);
    const operation = reminderWriteQueue.then(async () => {
      await fs.mkdir(path.dirname(reminderFile), { recursive: true, mode: 0o700 });
      const temp = reminderFile + "." + process.pid + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temp, snapshot, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await fs.rename(temp, reminderFile);
        await fs.chmod(reminderFile, 0o600).catch(() => {});
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
    });
    reminderWriteQueue = operation.catch(() => {});
    return operation;
  }
  async function loadReminders() {
    try {
      const saved = JSON.parse(await fs.readFile(reminderFile, "utf8"));
      reminders = Array.isArray(saved.reminders) ? saved.reminders : [];
      for (const row of reminders) if (row.status === "sending") row.status = "pending";
    } catch (error) {
      if (error?.code !== "ENOENT") console.error("[TELEGRAM REMINDERS]", error?.message || error);
    }
  }
  let reminderDeliveryBusy = false;
  async function deliverDueReminders() {
    if (reminderDeliveryBusy) return;
    reminderDeliveryBusy = true;
    try {
    for (const item of reminders.filter((row) => row.status === "pending" && row.dueAt <= Date.now())) {
      item.status = "sending";
      await saveReminders().catch(() => {});
      try {
        await say(Number(item.userId), "⏰ REMINDER\n\n" + item.text + "\n\nID: " + item.id);
        item.status = "sent";
        item.sentAt = new Date().toISOString();
      } catch (error) {
        item.status = "pending";
        item.lastError = String(error?.message || error).slice(0, 180);
      }
      await saveReminders().catch((error) => console.error("[TELEGRAM REMINDERS]", error?.message || error));
    }
    } finally { reminderDeliveryBusy = false; }
  }
  async function handleReminder(chatId, userId, input) {
    const raw = String(input || "").trim();
    if (!raw || raw === "list") {
      const rows = reminders.filter((row) => row.userId === String(userId) && row.status === "pending").slice(0, 30);
      return say(chatId, "YOUR REMINDERS\n\n" + (rows.map((row) => row.id + " · " + new Date(row.dueAt).toLocaleString() + "\n" + row.text).join("\n\n") || "No pending reminders."));
    }
    const split = raw.indexOf("|");
    if (split < 0) return say(chatId, "Use /remind <minutes> | reminder text. Example: /remind 30 | Check the group update");
    const minutes = Number(raw.slice(0, split).trim());
    const body = raw.slice(split + 1).trim();
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 525600 || !body || body.length > 500) return say(chatId, "Choose 1 minute to 365 days and provide reminder text up to 500 characters.");
    const row = { id: "rem_" + Date.now().toString(36), userId: String(userId), dueAt: Date.now() + minutes * 60000, text: body, status: "pending", createdAt: new Date().toISOString() };
    reminders = reminders.filter((item) => item.status === "pending" || Date.now() - Number(new Date(item.sentAt || item.createdAt).getTime()) < 30 * 24 * 60 * 60 * 1000);
    if (reminders.filter((item) => item.userId === String(userId) && item.status === "pending").length >= 100) return say(chatId, "You have reached the 100 pending reminder limit. Cancel or wait for an existing reminder before adding another.");
    reminders.push(row);
    await saveReminders();
    return say(chatId, "Reminder saved.\nID: " + row.id + "\nDue: " + new Date(row.dueAt).toLocaleString());
  }

  let offset = 0;
  let stopped = false;
  const stopController = new AbortController();
  let activePollController = null;

  const telegramApi = createTelegramApi({ token });
  const dashboardContext = new AsyncLocalStorage();
  const dashboardMessageQueue = [];
  const api = (method, payload = {}, options = {}) => {
    const context = dashboardContext.getStore();
    if (context && ["sendMessage", "sendPhoto", "editMessageText"].includes(method)) {
      const text = method === "sendPhoto" ? payload.caption : payload.text;
      context.messages.push({
        text: String(text || "").slice(0, 3900),
        reply_markup: payload.reply_markup || null,
        kind: method === "sendPhoto" ? "photo" : "text",
      });
      if (context.messages.length > 100) context.messages.shift();
      return Promise.resolve({ message_id: 1, ok: true });
    }
    if (context && method === "answerCallbackQuery") return Promise.resolve({ ok: true });
    return telegramApi(method, payload, options);
  };

  function sessionIdFor(userId) {
    const owner = String(userId).replace(/[^0-9]/g, "");
    const section = activeSections.get(owner) || "main";
    return section === "main" ? `tg_${owner}` : `tg_${owner}_${section}`;
  }

  function ownedSessions(userId) {
    const prefix = `tg_${String(userId).replace(/[^0-9]/g, "")}`;
    return [...sessions.values()].filter((entry) => entry.id === prefix || entry.id.startsWith(prefix + "_"));
  }

  function sectionLabel(sessionId, userId) {
    const prefix = `tg_${String(userId).replace(/[^0-9]/g, "")}`;
    return sessionId === prefix ? "main" : sessionId.slice(prefix.length + 1);
  }

  function isOwner(userId) {
    return ownerIds.has(String(userId));
  }

  async function say(chatId, text, extra = {}) {
    return api("sendMessage", {
      chat_id: chatId,
      text: styleTelegramText(text).slice(0, 3900),
      disable_web_page_preview: true,
      ...extra,
      ...(extra.reply_markup ? { reply_markup: styleInlineKeyboard(extra.reply_markup) } : {}),
    });
  }

  async function getTelegramMedia(message) {
    if (message?.dashboardMedia && typeof message.dashboardMedia.base64 === "string") {
      const mediaType = String(message.dashboardMedia.mediaType || "");
      if (!["image", "video"].includes(mediaType)) throw new Error("Dashboard attachments must be an image or video.");
      const encoded = message.dashboardMedia.base64;
      if (encoded.length > 21 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Attachment must be a valid image or video up to 15 MB.");
      const bytes = Buffer.from(encoded, "base64");
      if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error("Attachment must be a valid image or video up to 15 MB.");
      return { mediaBase64: bytes.toString("base64"), mediaType };
    }
    let fileId = "";
    let mediaType = "";
    if (Array.isArray(message.photo) && message.photo.length) {
      fileId = message.photo[message.photo.length - 1].file_id;
      mediaType = "image";
    } else if (message.video?.file_id) {
      fileId = message.video.file_id;
      mediaType = "video";
    } else if (message.document?.file_id && /^(image|video)\//i.test(message.document.mime_type || "")) {
      fileId = message.document.file_id;
      mediaType = String(message.document.mime_type).startsWith("video/") ? "video" : "image";
    }
    if (!fileId) return null;
    const file = await api("getFile", { file_id: fileId });
    if (!file?.file_path) throw new Error("Telegram did not return a media file path.");
    if (Number(file.file_size) > 15 * 1024 * 1024) throw new Error("Media is larger than the 15 MB controller limit.");
    let response;
    try {
      response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(30000) });
    } catch {
      throw new Error("Could not reach Telegram media storage. Please retry the upload.");
    }
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (declaredLength > 15 * 1024 * 1024) throw new Error("Media is larger than the 15 MB controller limit.");
    if (!response.ok) throw new Error("Could not download the Telegram attachment.");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 15 * 1024 * 1024) throw new Error("Media is larger than the 15 MB controller limit.");
    return { mediaBase64: bytes.toString("base64"), mediaType };
  }

  function menuKeyboard() {
    return {
      inline_keyboard: [
        [{ text: "⚡ Open VOID SPAM app", callback_data: "app:home" }],
        [{ text: "📊 Dashboard", callback_data: "dashboard" }, { text: "🗂 Sessions", callback_data: "sessions" }],
        [{ text: "🔗 Pair WhatsApp", callback_data: "pair" }, { text: "↻ Reconnect", callback_data: "reconnect" }],
        [{ text: "📡 Connection status", callback_data: "status" }],
        [{ text: "👥 My groups", callback_data: "groups" }, { text: "➕ Join groups", callback_data: "join" }],
        [{ text: "📈 Join job monitor", callback_data: "joinstatus" }],
        [{ text: "📣 Campaign", callback_data: "campaign" }, { text: "🟢 WhatsApp Status", callback_data: "statuspost" }],
        [{ text: "💳 Subscription", callback_data: "billing:status" }, { text: "⚡ Subscribe / Renew", callback_data: "billing:subscribe" }],
        [{ text: "🎯 Audience Studio", callback_data: "audience" }, { text: "🧩 Templates", callback_data: "templates" }],
        [{ text: "📊 Campaign Analytics", callback_data: "analytics" }, { text: "🗓 Schedules", callback_data: "scheduled" }],
        [{ text: "👥 Group Status", callback_data: "groupstatus" }, { text: "🌐 Group Status All", callback_data: "groupstatusall" }],
        [{ text: "💬 Message", callback_data: "message" }],
        [{ text: "📥 Inbox ON", callback_data: "inbox_on" }, { text: "📴 Inbox OFF", callback_data: "inbox_off" }],
        [{ text: "🔗 Link vault", callback_data: "vault" }, { text: "⚡ WhatsApp commands", callback_data: "commands" }],
        [{ text: "🧠 Expansion tools", callback_data: "expansion" }],
        [{ text: "❔ Help", callback_data: "help" }],
        [{ text: "🔒 Disconnect session", callback_data: "logout" }],
      ],
    };
  }

  async function showMenu(chatId) {
    try {
      await api("sendPhoto", {
        chat_id: chatId,
        photo: "https://raw.githubusercontent.com/h123arry/Wa-broadcaster-/main/public/file_00000000cc708243b65965c500829d5e.png",
        caption: styleTelegramText("⚡⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌\n𝗖𝗢𝗡𝗧𝗥𝗢𝗟 𝗖𝗘𝗡𝗧𝗥𝗘\n\nYour Telegram account controls only its own linked WhatsApp session. Choose an action below."),
        reply_markup: styleInlineKeyboard(menuKeyboard()),
      });
    } catch (imageError) {
      console.warn("[TELEGRAM MENU] Artwork delivery failed; sending text menu:", imageError?.message || imageError);
      await say(chatId,
        "⚡⚡ VOID SPAM · CONTROL CENTRE\n\nYour Telegram account controls only its own linked WhatsApp session. Choose an action below.",
        { reply_markup: menuKeyboard() }
      );
    }
  }

  // Telegram's bottom-left Menu button is populated through Bot API commands.
  // Keep this list limited to commands that are actually implemented here.
  async function registerTelegramMenu() {
    const commands = [
      { command: "start", description: "Open the control centre" },
      { command: "subscribe", description: "Purchase 30 days of VOID SPAM access" },
      { command: "link", description: "Link Telegram to your web account" },
      { command: "unlink", description: "Unlink Telegram from your web account" },
      { command: "plan", description: "Check your access and renewal date" },
      { command: "app", description: "Open the interactive app experience" },
      { command: "ping", description: "Check controller response speed" },
      { command: "dashboard", description: "Live sessions and system overview" },
      { command: "commands", description: "Browse active WhatsApp commands" },
      { command: "replies", description: "Browse your saved message replies" },
      { command: "replyadd", description: "Save a reusable message template" },
      { command: "replyuse", description: "Use a saved message template" },
      { command: "replydelete", description: "Delete a saved message template" },
      { command: "contacts", description: "Browse your saved contacts" },
      { command: "remind", description: "Create a personal reminder" },
      { command: "reminders", description: "View pending reminders" },
      { command: "remindcancel", description: "Cancel a pending reminder" },
      { command: "contactadd", description: "Save a contact" },
      { command: "contactsearch", description: "Search your contact book" },
      { command: "contactdelete", description: "Delete a saved contact" },
      { command: "groupsearch", description: "Search groups joined by your WhatsApp account" },
      { command: "groupinfo", description: "Inspect a group you belong to" },
      { command: "groupadmins", description: "List admins of one of your groups" },
      { command: "wa", description: "Run a WhatsApp command from Telegram" },
      { command: "sessions", description: "List your linked WhatsApp sessions" },
      { command: "section", description: "Switch the active WhatsApp section" },
      { command: "pair", description: "Pair your WhatsApp account" },
      { command: "reconnect", description: "Reconnect using your saved WhatsApp session" },
      { command: "status", description: "Check your WhatsApp connection" },
      { command: "groups", description: "Count and list your groups" },
      { command: "join", description: "Join groups using invited links" },
      { command: "link", description: "Save WhatsApp invite links to your vault" },
      { command: "vault", description: "Browse the shared VOID SPAM Community Vault" },
      { command: "vaultadd", description: "Owner: add links to the shared vault" },
      { command: "myvault", description: "Browse your private invite links" },
      { command: "canceljoin", description: "Cancel your active group join job" },
      { command: "joinstatus", description: "View live join job progress" },
      { command: "campaign", description: "Prepare a confirmed recipient campaign" },
      { command: "gcast", description: "Send a confirmed message to selected groups" },
      { command: "delay", description: "Set campaign delivery delay" },
      { command: "schedule", description: "Schedule a confirmed campaign" },
      { command: "cscheduled", description: "List your scheduled campaigns" },
      { command: "cretry", description: "Retry failed campaign recipients" },
      { command: "ccancel", description: "Cancel a scheduled campaign" },
      { command: "statuspost", description: "Publish a WhatsApp status update" },
      { command: "groupstatus", description: "Publish a status to a selected group" },
      { command: "gstatus", description: "Publish a status to one selected group" },
      { command: "gstatusall", description: "Publish a status to explicitly selected groups" },
      { command: "gstatusjobs", description: "Monitor your group status jobs" },
      { command: "gstatusstop", description: "Stop your latest group status job" },
      { command: "message", description: "Send a private WhatsApp message" },
      { command: "inbox", description: "Toggle private-message forwarding" },
      { command: "jobs", description: "View active promotion jobs" },
      { command: "cstatus", description: "View campaign progress and report" },
      { command: "cpause", description: "Pause your active campaign" },
      { command: "cresume", description: "Resume your paused campaign" },
      { command: "cstop", description: "Stop your active campaign" },
      { command: "chistory", description: "View recent campaign reports" },
      { command: "optout", description: "Suppress a recipient from future campaigns" },
      { command: "optin", description: "Remove a recipient from the opt-out list" },
      { command: "optouts", description: "List suppressed recipients" },
      { command: "help", description: "Show command help" }
    ];
    await api("setMyCommands", { commands, scope: { type: "all_private_chats" } });
    await api("setChatMenuButton", { menu_button: { type: "commands" } });
  }


  function appNavigationKeyboard(userId, screen) {
    const back = screen === "home" ? [] : [{ text: "‹ Back", callback_data: "nav:back" }];
    return { inline_keyboard: [
      [{ text: "⌂ Home", callback_data: "nav:home" }, { text: "↻ Refresh", callback_data: "nav:refresh" }],
      ...(screen === "home" ? [] : [back]),
      ...(screen === "home" ? [[{ text: "Get started →", callback_data: "nav:next" }]] : [[{ text: "Continue →", callback_data: "nav:next" }]]),
      [{ text: "⚡ Join Manager", callback_data: "nav:join" }, { text: "📣 Broadcast", callback_data: "nav:broadcast" }],
      ...(screen === "join" ? [
        [{ text: "➕ Prepare join job", callback_data: "join:start" }, { text: "📈 Monitor job", callback_data: "nav:join-monitor" }],
        [{ text: "📋 View queue", callback_data: "join:queue-list" }]
      ] : []),
      ...(screen === "broadcast" ? [
        [{ text: "➕ Prepare campaign", callback_data: "broadcast:start" }, { text: "📊 Campaign status", callback_data: "broadcast:status" }],
        [{ text: "🗓 Scheduled & history", callback_data: "broadcast:scheduled" }],
        [{ text: "⏸ Pause", callback_data: "broadcast:pause" }, { text: "▶️ Resume", callback_data: "broadcast:resume" }, { text: "⏹ Stop", callback_data: "broadcast:stop" }]
      ] : []),
      ...(screen === "sessions" ? ownedSessions(userId).slice(0, 8).map((row) => [{ text: (sectionLabel(row.id, userId) === sectionLabel(sessionIdFor(userId), userId) ? "✓ " : "") + sectionLabel(row.id, userId), callback_data: "nav:session:" + sectionLabel(row.id, userId) }]) : []),
      ...(screen === "sessions" ? [
        [{ text: "➕ Add WhatsApp session", callback_data: "sessions:new" }],
        [{ text: "↻ Reconnect selected", callback_data: "sessions:reconnect" }],
        [{ text: "🔗 Pair selected session", callback_data: "sessions:pair" }, { text: "🚪 Log out selected", callback_data: "sessions:logout" }]
      ] : []),
      [{ text: "📱 Sessions", callback_data: "nav:sessions" }, { text: "📊 Reports", callback_data: "nav:reports" }],
    ] };
  }

  function appScreenContent(userId, screen) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    const connected = Boolean(entry?.status === "connected" && entry?.sock?.user &&
      (entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1));
    const job = joinJobs.get(String(userId));
    const processed = job ? Math.min(job.total, job.joined + job.failed + (job.skipped || 0)) : 0;
    const percent = job?.total ? Math.round(processed / job.total * 100) : 0;
    if (screen === "join") {
      return [
        "⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · JOIN MANAGER",
        "",
        "A guided workspace for invited WhatsApp groups.",
        "",
        "SELECTED SESSION",
        sectionLabel(sid, userId) + " · " + (connected ? "🟢 CONNECTED" : "🔴 NOT CONNECTED"),
        "",
        "CURRENT OPERATION",
        job ? (String(job.status).toUpperCase() + " · " + processed + "/" + job.total + " processed · " + percent + "%") : "No active join operation.",
        "WAITING QUEUE",
        String((joinQueues.get(String(userId)) || []).length) + " job(s) waiting",
        "SAVED PROGRESS",
        isDurableStateConfigured() ? "🟢 Progress is saved and can be restored" : "⚠️ Progress is not being saved yet · queued work may be lost if the bot restarts",
        "",
        "Prepare another batch while one runs. Configure its delay and Smart Join filter, then add it to the queue. It starts automatically when the active job finishes."
      ].join("\n");
    }
    if (screen === "broadcast") {
      const campaign = getCampaignSnapshot(sid);
      return [
        "📣 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · BROADCAST CENTRE",
        "",
        "SELECTED SESSION",
        sectionLabel(sid, userId) + " · " + (connected ? "🟢 CONNECTED" : "🔴 NOT CONNECTED"),
        "",
        "CURRENT CAMPAIGN",
        String(campaign.status || "idle").toUpperCase() + " · " + (campaign.sent || 0) + "/" + (campaign.total || 0) + " sent",
        "Failed: " + (campaign.failed || 0) + " · Remaining: " + (campaign.remaining || 0),
        "Progress: " + (campaign.progressPercent || 0) + "% · Success rate: " + (campaign.successRate || 0) + "%",
        "State storage: " + (campaign.persistence === "durable" ? "Saved and recoverable" : "Not saved · progress may be lost if the bot restarts"),
        campaign.uncertainRecipient ? "Uncertain in-flight recipient: " + campaign.uncertainRecipient : "",
        "",
        "Campaign sending requires recipient review and explicit confirmation. Use Scheduled & history to inspect queued work and completed reports."
      ].filter(Boolean).join("\n");
    }
    if (screen === "sessions") {
      const rows = ownedSessions(userId);
      return [
        "📱 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · SESSION MANAGER",
        "",
        "Each WhatsApp connection belongs to this Telegram account.",
        "",
        "ACTIVE SECTION",
        sectionLabel(sid, userId),
        "",
        "YOUR SESSIONS",
        ...(rows.length ? rows.map((row) => {
          const live = row.status === "connected" && Boolean(row.sock?.user) &&
            (row.sock.ws?.isOpen === true || row.sock.ws?.readyState === 1);
          const health = live ? "CONNECTED" : String(row.status || "").startsWith("reconnecting") ? "RECONNECTING" : String(row.status || "offline").toUpperCase();
          const issue = row.lastDisconnectCode ? " · last code " + row.lastDisconnectCode : "";
          return (live ? "🟢 " : health === "RECONNECTING" ? "🟡 " : "⚪ ") + sectionLabel(row.id, userId) + " · " + health + issue;
        }) : ["No linked sessions found."])
      ].join("\n");
    }
    if (screen === "reports" || screen === "join-monitor") {
      const campaign = getCampaignSnapshot(sid);
      const campaignLines = [
        "",
        "CAMPAIGN REPORT",
        String(campaign.status || "idle").toUpperCase() + " · " + (campaign.sent || 0) + "/" + (campaign.total || 0) + " sent",
        "Failed: " + (campaign.failed || 0) + " · Remaining: " + (campaign.remaining || 0),
        "Success rate: " + (campaign.successRate || 0) + "%",
        "Campaign storage: " + (campaign.persistence === "durable" ? "Saved and recoverable" : "Not saved"),
        campaign.uncertainRecipient ? "Uncertain recipient: " + campaign.uncertainRecipient : ""
      ];
      if (!job) return [
        "📊 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · OPERATION REPORTS",
        "",
        "No join operation has been started in this controller session yet.",
        ...campaignLines
      ].filter(Boolean).join("\n");
      const remaining = Math.max(0, job.total - processed);
      const bar = "█".repeat(Math.round(percent / 10)) + "░".repeat(10 - Math.round(percent / 10));
      return [
        "📊 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · OPERATION REPORTS",
        "",
        "JOIN OPERATION",
        String(job.status).toUpperCase() + " · " + percent + "%",
        bar,
        "Processed: " + processed + "/" + job.total,
        "Joined: " + job.joined + " · Failed: " + job.failed + " · Skipped: " + (job.skipped || 0),
        "Remaining: " + remaining,
        job.current ? "Current: " + job.current : "",
        "Job: " + job.id,
        "Session: " + sectionLabel(job.sessionId || sid, userId),
        ...campaignLines
      ].filter(Boolean).join("\n");
    }
    const all = ownedSessions(userId);
    const online = all.filter((row) => row.status === "connected" && Boolean(row.sock?.user) &&
      (row.sock.ws?.isOpen === true || row.sock.ws?.readyState === 1)).length;
    return [
      "⚡⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌",
      "𝗖𝗢𝗡𝗧𝗥𝗢𝗟 𝗖𝗘𝗡𝗧𝗥𝗘",
      "",
      "YOUR OPERATIONS AT A GLANCE",
      "",
      "📱 Selected session: " + sectionLabel(sid, userId),
      (connected ? "🟢" : "🔴") + " WhatsApp: " + (connected ? "CONNECTED" : "NOT CONNECTED"),
      "📡 Online sessions: " + online + "/" + all.length,
      "",
      "⚡ JOIN MANAGER",
      job ? String(job.status).toUpperCase() + " · " + processed + "/" + job.total + " · " + percent + "%" : "Ready · No active join job",
      "",
      "📣 BROADCAST CENTRE",
      "Prepare, confirm and monitor recipient campaigns.",
      "",
      "📊 REPORTS & HISTORY",
      "Reopen operation summaries and inspect progress.",
      "",
      "Choose a workspace below. Active WhatsApp operations continue independently of this navigation."
    ].join("\n");
  }

  async function renderAppScreen(chatId, userId, requestedScreen, messageId = null, push = true) {
    const key = String(userId);
    let state = appScreens.get(key);
    if (!state) state = { messageId: null, stack: ["home"], screen: "home" };
    const allowed = new Set(["home", "join", "broadcast", "sessions", "reports", "join-monitor"]);
    const screen = allowed.has(requestedScreen) ? requestedScreen : "home";
    if (screen === "home" && push) state.stack = ["home"];
    else if (push && state.screen !== screen) state.stack = [...state.stack, screen].slice(-20);
    state.screen = screen;
    if (messageId) state.messageId = messageId;
    const text = styleTelegramText(appScreenContent(userId, screen)).slice(0, 3900);
    const reply_markup = styleInlineKeyboard(appNavigationKeyboard(userId, screen));
    if (state.messageId) {
      try {
        await api("editMessageText", { chat_id: chatId, message_id: state.messageId, text, disable_web_page_preview: true, reply_markup });
      } catch (error) {
        if (!/message is not modified/i.test(String(error?.message || error))) {
          const sent = await api("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, reply_markup });
          state.messageId = sent?.message_id || null;
        }
      }
    } else {
      const sent = await api("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, reply_markup });
      state.messageId = sent?.message_id || null;
    }
    appScreens.set(key, state);
    return state;
  }

  async function handleAppNavigation(query) {
    const userId = query.from?.id;
    const chatId = query.message?.chat?.id;
    if (!userId || !chatId) return;
    const data = String(query.data || "");
    let state = appScreens.get(String(userId)) || { messageId: query.message?.message_id || null, stack: ["home"], screen: "home" };
    state.messageId = query.message?.message_id || state.messageId;
    if (data === "nav:back") {
      if (state.stack.length > 1) state.stack.pop();
      const previous = state.stack[state.stack.length - 1] || "home";
      return renderAppScreen(chatId, userId, previous, state.messageId, false);
    }
    if (data === "nav:home") return renderAppScreen(chatId, userId, "home", state.messageId, true);
    if (data === "nav:next") {
      const order = ["home", "join", "broadcast", "sessions", "reports"];
      const index = Math.max(0, order.indexOf(state.screen));
      return renderAppScreen(chatId, userId, order[(index + 1) % order.length], state.messageId, true);
    }
    if (data === "nav:refresh") return renderAppScreen(chatId, userId, state.screen, state.messageId, false);
    if (data.startsWith("nav:session:")) {
      const wanted = data.slice("nav:session:".length);
      const owned = ownedSessions(userId).find((row) => sectionLabel(row.id, userId) === wanted);
      if (!owned) return say(chatId, "That session is no longer available. Refresh the session screen.");
      if (wanted === sectionLabel(sessionIdFor(userId), userId)) {
        return renderAppScreen(chatId, userId, "sessions", state.messageId, false);
      }
      pending.set(String(userId), { type: "confirm_session_switch", section: wanted, expires: Date.now() + 2 * 60_000 });
      return say(chatId, "SWITCH ACTIVE WHATSAPP SESSION?\n\nSelected section: " + sectionLabel(sessionIdFor(userId), userId) + "\nNew section: " + wanted + "\n\nExisting sessions and running jobs will remain untouched. Only new actions will use the selected section.", {
        reply_markup: { inline_keyboard: [[{ text: "Confirm switch", callback_data: "confirm_session_switch" }, { text: "Cancel", callback_data: "cancel" }]] }
      });
    }
    const target = data.slice(4);
    if (!["join", "broadcast", "sessions", "reports", "join-monitor"].includes(target)) return;
    return renderAppScreen(chatId, userId, target, state.messageId, true);
  }

  async function handleDashboard(chatId, userId) {
    const own = getSession(sessionIdFor(userId));
    const all = ownedSessions(userId);
    const online = all.filter((entry) => entry.status === "connected" && Boolean(entry.sock?.user) &&
      (entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1)).length;
    const offline = Math.max(0, all.length - online);
    const ownOnline = Boolean(own?.status === "connected" && own.sock?.user &&
      (own.sock.ws?.isOpen === true || own.sock.ws?.readyState === 1));
    let groupCount = "—";
    if (ownOnline) {
      try { groupCount = Object.keys(await own.sock.groupFetchAllParticipating()).length; }
      catch { groupCount = "unavailable"; }
    }
    await say(chatId,
      "╭━━ WA BROADCASTER ━━╮\n" +
      "       LIVE DASHBOARD\n" +
      "╰━━━━━━━━━━━━━━━━━━╯\n\n" +
      `Selected section: ${sectionLabel(sessionIdFor(userId), userId)}\n` +
      `Your session: ${ownOnline ? "🟢 ONLINE" : "🔴 OFFLINE"}\n` +
      `Connected sessions: ${online}\nOffline sessions: ${offline}\n` +
      `Your groups: ${groupCount}\n` +
      `Active WhatsApp commands: ${engine.uniqueCommands().length}\n\n` +
      "Use the buttons below to manage your own linked account.",
      { reply_markup: menuKeyboard() }
    );
  }

  async function handleReconnect(chatId, userId, forcedSessionId = null) {
    const sid = forcedSessionId || sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry) return say(chatId, "No saved session is loaded for " + sectionLabel(sid, userId) + ". If it was paired before, check session storage; otherwise use Pair WhatsApp once.");
    if (entry.status === "logged_out") return say(chatId, "WhatsApp has revoked this linked session. Reconnect cannot revive revoked credentials. Use Pair WhatsApp only for this session to create a new link.");
    if (typeof reconnectSession !== "function") return say(chatId, "Reconnect is temporarily unavailable.");
    await say(chatId, "↻ Reconnecting your saved WhatsApp session… Existing credentials will be reused; no new pairing code will be requested.");
    try {
      const result = await reconnectSession(sid);
      return say(chatId, "Reconnect started for " + sectionLabel(sid, userId) + ". Current state: " + String(result.status || "connecting").toUpperCase() + ". Use /status to confirm when WhatsApp is online.", { reply_markup: menuKeyboard() });
    } catch (error) { return say(chatId, "Reconnect could not start: " + String(error?.message || error).slice(0, 300), { reply_markup: menuKeyboard() }); }
  }

  async function handlePair(chatId, userId) {
    const sid = sessionIdFor(userId);
    const current = getSession(sid);
    if (current?.status === "connected" && current?.sock?.user && (current.sock.ws?.isOpen === true || current.sock.ws?.readyState === 1)) {
      await say(chatId, "This Telegram account already has a connected WhatsApp session. Use Connection status or Disconnect session.");
      return;
    }
    pending.set(String(userId), { type: "pair", sessionId: sid, expires: Date.now() + 5 * 60_000 });
    await say(chatId, "Send your WhatsApp number with country code, digits only. Example: 2348012345678\n\nYour pairing code will be sent only in this private Telegram chat. Never share it.");
  }

  async function handleStatusPost(chatId, userId) {
    const sid = sessionIdFor(userId);
    if (!getSession(sid)?.sock?.user) return say(chatId, "Pair WhatsApp first. Your status will be published from the currently selected section.");
    pending.set(String(userId), { type: "status_content", sessionId: sid, expires: Date.now() + 5 * 60_000 });
    return say(chatId, "Send the status text, or attach one photo/video with an optional caption. I'll show a confirmation before publishing it to your WhatsApp Status.");
  }

  async function handleGroupStatus(chatId, userId) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first.");
    try {
      const groups = Object.values(await entry.sock.groupFetchAllParticipating());
      const lines = groups.slice(0, 35).map((g) => `${g.subject || "Unnamed group"}\n${g.id} · ${g.participants?.length || 0} members`);
      pending.set(String(userId), { type: "group_status_target", sessionId: sid, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Choose one group by sending its exact group ID (JID):\n\n" + (lines.join("\n\n") || "No groups found.") + (groups.length > 35 ? "\n\nShowing 35. Use /groups for the full list." : ""));
    } catch (error) {
      return say(chatId, "Could not load groups: " + String(error.message || error).slice(0, 250));
    }
  }
 
  async function handleGroupStatusAll(chatId, userId) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first.");
    try {
      const groups = Object.values(await entry.sock.groupFetchAllParticipating());
      const lines = groups.slice(0, 100).map((g) => (g.subject || "Unnamed group") + "\n" + g.id);
      if (!lines.length) return say(chatId, "No WhatsApp groups were found on this session.");
      pending.set(String(userId), { type: "group_status_all_targets", sessionId: sid, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "GROUP STATUS ALL · SELECT TARGETS\n\nCopy and send the exact group IDs you want, separated by commas. You can select up to 100 groups. Nothing is sent automatically.\n\n" + lines.join("\n\n"));
    } catch (error) {
      return say(chatId, "Could not load groups: " + String(error.message || error).slice(0, 250));
    }
  }

  async function showGroupStatusJobs(chatId, userId) {
    const ids = groupStatusJobs.get(String(userId)) || [];
    if (!ids.length) return say(chatId, "No group status jobs have been started in this bot session.");
    const rows = [];
    for (const jobId of ids.slice(0, 8)) {
      try {
        const result = await campaignRoute("/job/status", { jobId }, { sessionId: sessionIdFor(userId), createOrGetSession });
        if (result?.job) {
          const job = result.job;
          rows.push(jobId + " · " + String(job.status || "unknown").toUpperCase() + "\n" + job.processed + "/" + job.total + " processed · " + job.sent + " sent · " + job.failed + " failed" + (job.currentItem ? "\nCurrent: " + job.currentItem : ""));
        }
      } catch {}
    }
    return say(chatId, "GROUP STATUS JOBS\n\n" + (rows.join("\n\n") || "No live job details are available. Jobs are kept in memory until the service restarts."));
  }

  async function stopLatestGroupStatusJob(chatId, userId) {
    const ids = groupStatusJobs.get(String(userId)) || [];
    const jobId = ids[0];
    if (!jobId) return say(chatId, "You have no group status job to stop.");
    try {
      const result = await campaignRoute("/job/stop", { jobId }, { sessionId: sessionIdFor(userId), createOrGetSession });
      return say(chatId, result?.ok ? "Group status job stopped: " + jobId : "Could not stop that job. It may already be complete.");
    } catch (error) {
      return say(chatId, "Could not stop the job: " + String(error.message || error).slice(0, 200));
    }
  }

  async function handleDirectMessage(chatId, userId) {
    const sid = sessionIdFor(userId);
    if (!getSession(sid)?.sock?.user) return say(chatId, "Pair WhatsApp first.");
    pending.set(String(userId), { type: "dm_target", sessionId: sid, expires: Date.now() + 5 * 60_000 });
    return say(chatId, "Send the recipient's phone number with country code, digits only. This sends one private message to the number you enter.");
  }

  async function handleCampaign(chatId, userId) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry?.sock?.user) {
      await say(chatId, "Pair WhatsApp first. Campaigns can only use the exact recipients you provide.");
      return;
    }
    pending.set(String(userId), { type: "campaign", sessionId: sid, expires: Date.now() + 5 * 60_000 });
    await say(chatId,
      "Send an explicit recipient list followed by | and your message. Separate recipients with commas. Use WhatsApp JIDs (for example 2348012345678@s.whatsapp.net or a group JID ending @g.us).\n\nExample:\n2348012345678@s.whatsapp.net,120363000000000000@g.us | Hello everyone\n\nNo ALL_GROUPS or automatic contact scraping. Maximum 200 unique recipients. You must confirm before sending."
    );
  }

  async function runCampaignRoute(route, chatId, userId, payload = {}, forcedSessionId = null) {
    if (typeof campaignRoute !== "function") {
      await say(chatId, "Campaign controls are temporarily unavailable.");
      return;
    }
    try {
      const result = await campaignRoute(route, payload, {
        sessionId: forcedSessionId || sessionIdFor(userId),
        createOrGetSession,
      });
      if (route === "/campaign/scheduled") {
        const rows = result.schedules || [];
        const summary = rows.map((item) => [
          item.scheduleId,
          String(item.status || "unknown").toUpperCase(),
          (item.total || 0) + " recipients",
          item.repeatEveryDays ? "Repeats every " + item.repeatEveryDays + " day(s) · runs: " + Number(item.runCount || 0) : "One-time schedule",
          item.scheduledFor || item.completedAt || item.createdAt || "time unavailable",
          item.error ? "Note: " + String(item.error).slice(0, 140) : ""
        ].filter(Boolean).join(" · " )).join("\n\n");
        await say(chatId, "SCHEDULED CAMPAIGNS & HISTORY\n\n" + (summary || "No scheduled campaigns.") +
          "\n\nPersistence: " + (result.persistence === "durable" ? "Saved schedules can be restored" : "Schedules are only saved temporarily and may clear if the bot restarts") +
          "\nCancel a pending item with /ccancel <schedule_id>.", { reply_markup: menuKeyboard() });
      } else if (route === "/campaign/status") {
        await say(chatId,
          `Campaign status: ${result.status}\nState storage: ${result.persistence === "durable" ? "Saved and recoverable" : "Not saved · progress may be lost if the bot restarts"}\nSent: ${result.sent || 0}/${result.total || 0}\nFailed: ${result.failed || 0}\nRemaining: ${result.remaining || 0}\nProgress: ${result.progressPercent || 0}%\nSuccess rate: ${result.successRate || 0}%\nUncertain delivery: ${result.uncertainRecipient || "none recorded"}\nRetryable failures: ${result.retryableFailures || 0}\nUncertain failures: ${result.uncertainFailures || 0}\n\nFAILURE BREAKDOWN\n${Object.entries(result.errorSummary || {}).map(([kind, count]) => `${kind}: ${count}`).join("\n") || "No failures recorded."}\n\nRECENT FAILURES\n${(result.recentErrors || []).slice(-5).map((item) => `${item.jid || "target"} · ${item.category || "other"} · ${String(item.error || "").slice(0, 100)}`).join("\n") || "None"}`,
          { reply_markup: menuKeyboard() }
        );
      } else if (!route.startsWith("/studio/") && !["/campaign/history", "/campaign/optouts", "/campaign/optout", "/campaign/optin", "/campaign/queue"].includes(route)) {
        await say(chatId, `Campaign: ${result.status || (result.ok ? "started" : "unknown")}\n${result.total ? `Recipients: ${result.total}` : ""}`, { reply_markup: menuKeyboard() });
      }
      return result;
    } catch (error) {
      await say(chatId, `Campaign action failed: ${String(error.message || error).slice(0, 500)}`);
      return { ok: false, error: String(error?.message || error) };
    }
  }


  async function updateJoinProgress(chatId, job, final = false) {
    await persistJoinState();
    const processed = Math.min(job.total, job.joined + job.failed + (job.skipped || 0));
    const remaining = Math.max(0, job.total - processed);
    const percent = job.total ? Math.round(processed / job.total * 100) : 0;
    const filled = Math.round(percent / 10);
    const bar = "█".repeat(filled) + "░".repeat(10 - filled);
    const elapsed = Math.max(0, Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000));
    const heading = job.status === "running" ? "🟢 RUNNING" : job.status === "paused" ? "⏸ PAUSED" : job.status === "completed" ? "✅ COMPLETED" : job.status === "cancelled" ? "⏹ CANCELLED" : "⚠️ " + String(job.status || "UNKNOWN").toUpperCase();
    const body = [
      "⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · JOIN OPERATION",
      "",
      heading + " · " + percent + "%",
      bar,
      "",
      "Processed: " + processed + "/" + job.total,
      "Joined: " + job.joined + " · Failed: " + job.failed,
      "Remaining: " + remaining,
      job.current ? "Current: " + job.current : "",
      "Session: " + sectionLabel(job.sessionId, job.userId),
      "Elapsed: " + elapsed + "s",
      "Job: " + job.id,
      final ? "Success rate: " + (processed ? Math.round(job.joined / processed * 100) : 0) + "%" : ""
    ].filter(Boolean).join("\n");
    const keyboard = { inline_keyboard: [
      [{ text: "📈 Open monitor", callback_data: "nav:join-monitor" }, ...(job.status === "running" ? [{ text: "⏸ Pause", callback_data: "pause_join" }, { text: "⏹ Stop", callback_data: "cancel_join" }] : job.status === "paused" ? [{ text: "▶️ Resume", callback_data: "resume_join" }, { text: "⏹ Stop", callback_data: "cancel_join" }] : [])],
      [{ text: "⚡ Control centre", callback_data: "app:home" }]
    ] };
    if (job.progressMessageId) {
      try {
        await api("editMessageText", {
          chat_id: chatId, message_id: job.progressMessageId,
          text: styleTelegramText(body).slice(0, 3900),
          disable_web_page_preview: true,
          reply_markup: styleInlineKeyboard(keyboard),
        });
        return;
      } catch (error) {
        if (/message is not modified/i.test(String(error?.message || error))) return;
      }
    }
    const sent = await say(chatId, body, { reply_markup: keyboard });
    if (sent?.message_id) job.progressMessageId = sent.message_id;
  }

  async function handleJoinStatus(chatId, userId) {
    const job = joinJobs.get(String(userId));
    if (!job) {
      return say(chatId, "📈 JOIN JOB MONITOR\n\nNo join job has been started in this session yet.", { reply_markup: menuKeyboard() });
    }
    const processed = Math.min(job.total, job.joined + job.failed + (job.skipped || 0));
    const remaining = Math.max(0, job.total - processed);
    const percent = job.total ? Math.round(processed / job.total * 100) : 0;
    const filled = Math.round(percent / 10);
    const bar = "█".repeat(filled) + "░".repeat(10 - filled);
    const elapsed = Math.max(0, Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000));
    const state = job.status === "running" ? "🟢 RUNNING" : job.status === "paused" ? "⏸ PAUSED" : job.status === "completed" ? "✅ COMPLETED" : job.status === "cancelled" ? "⏹ CANCELLED" : "⚠️ " + String(job.status || "UNKNOWN").toUpperCase();
    const report = [
      "📈 VOID SPAM · JOIN MONITOR",
      "",
      state + " · " + percent + "%",
      bar,
      "Processed: " + processed + "/" + job.total,
      "Joined: " + job.joined + " · Failed: " + job.failed,
      "Remaining: " + remaining,
      "Elapsed: " + elapsed + "s",
      "Job: " + job.id,
      job.status === "running" ? "" : "Success rate: " + (processed ? Math.round(job.joined / processed * 100) : 0) + "%"
    ].filter(Boolean).join("\n");
    return say(chatId, report, { reply_markup: menuKeyboard() });
  }

  async function analyzeJoinDraft(chatId, userId, draft) {
    const entry = getSession(draft.sessionId);
    if (!entry?.sock?.user) return say(chatId, "Your selected WhatsApp session is disconnected. Reconnect it before analyzing invite links.");
    const joinedGroups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
    const joinedGroupIds = new Set(Object.keys(joinedGroups || {}));
    const preview = {
      received: Number(draft.receivedCount || draft.links.length),
      duplicates: Math.max(0, Number(draft.duplicateCount || 0)),
      omitted: Math.max(0, Number(draft.omittedCount || 0)),
      valid: 0,
      dead: 0,
      filtered: 0,
      eligible: 0,
      candidates: [],
      reasons: [],
    };
    for (let index = 0; index < draft.links.length; index++) {
      const match = String(draft.links[index]).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
      if (!match) {
        preview.dead++;
        preview.reasons.push("Invalid invite format");
        continue;
      }
      if (!draft.smartJoin) {
        preview.valid++;
        preview.eligible++;
        preview.candidates.push({ code: match[1], subject: "WhatsApp group" });
        continue;
      }
      try {
        const info = await entry.sock.groupGetInviteInfo(match[1]);
        preview.valid++;
        const members = Number(info?.size || 0);
        const subject = String(info?.subject || "WhatsApp group");
        const details = (subject + " " + String(info?.desc || "")).toLowerCase();
        const regionMatch = !(draft.regionKeywords || []).length || draft.regionKeywords.some((keyword) => details.includes(keyword));
        const keywordMatch = !(draft.groupKeywords || []).length || draft.groupKeywords.some((keyword) => details.includes(keyword));
        const approvalRequired = info?.requestNeeded === true || info?.approvalMode === true;
        const alreadyJoined = Boolean(draft.excludeJoined && info?.id && joinedGroupIds.has(String(info.id)));
        let reason = "";
        if (!members) reason = "member count unavailable";
        else if (members < draft.minMembers) reason = "below " + draft.minMembers + " members";
        else if (members > draft.maxMembers) reason = "above " + draft.maxMembers + " members";
        else if (!regionMatch) reason = "region keyword mismatch";
        else if (!keywordMatch) reason = "group keyword mismatch";
        else if (alreadyJoined) reason = "already joined";
        else if (approvalRequired) reason = "join approval required";
        if (reason) {
          preview.filtered++;
          if (preview.reasons.length < 12) preview.reasons.push(subject + ": " + reason);
        } else {
          preview.eligible++;
          preview.candidates.push({ code: match[1], subject, members });
        }
      } catch {
        preview.dead++;
        if (preview.reasons.length < 12) preview.reasons.push("Invite " + (index + 1) + ": expired, invalid or inaccessible");
      }
      if (index < draft.links.length - 1) await sleep(350);
    }
    preview.estimatedSeconds = Math.ceil(preview.eligible * (Math.max(5000, Number(draft.delayMs) || 5000) / 1000));
    draft.preflight = preview;
    draft.preflightComplete = true;
    joinDrafts.set(String(userId), draft);
    pending.set(String(userId), draft);
    return showJoinDraft(chatId, userId, draft);
  }

  function showJoinDraft(chatId, userId, draft) {
    const active = joinJobs.get(String(userId));
    const queue = joinQueues.get(String(userId)) || [];
    const busy = ["running", "paused", "interrupted", "checkpoint_failed"].includes(active?.status);
    const preview = draft.preflight;
    const previewLines = preview ? [
      "",
      "PRE-JOIN INTELLIGENCE",
      "Received: " + preview.received + " · Duplicates: " + preview.duplicates + " · Over batch limit: " + preview.omitted,
      "Valid: " + preview.valid + " · Dead/invalid: " + preview.dead,
      "Filtered: " + preview.filtered + " · Eligible: " + preview.eligible,
      "Estimated joining time: about " + preview.estimatedSeconds + "s",
      ...(preview.reasons.length ? ["Examples filtered:", ...preview.reasons.slice(0, 4).map((reason) => "• " + reason)] : []),
    ] : ["", "Pre-join analysis has not run yet."];
    return say(chatId, [
      "⚡ VOID SPAM · JOIN SETUP", "",
      "Invites received: " + Number(draft.receivedCount || draft.links.length),
      "Unique links: " + draft.links.length,
      "Delay: " + (draft.delayMs / 1000) + " seconds",
      "Mode: " + (draft.smartJoin ? "🧠 SMART JOIN" : "NORMAL JOIN"),
      "Member range: " + draft.minMembers + "–" + draft.maxMembers,
      "Region keywords: " + (draft.regionKeywords?.join(", ") || "Any region"),
      "Group keywords: " + (draft.groupKeywords?.join(", ") || "Any group name"),
      "Exclude already joined: " + (draft.excludeJoined ? "ON" : "OFF"),
      "Pre-checks: invite validity · duplicates · member threshold · optional region match · approval requirement",
      ...previewLines, "",
      busy ? "Confirm to add this job to the queue." : "Confirm to start this batch.",
      "Jobs waiting: " + queue.length
    ].join("\n"), { reply_markup: { inline_keyboard: [
      [{ text: "⏱ Set delay (min 5s)", callback_data: "join:delay" }, { text: "🧠 Smart Join " + (draft.smartJoin ? "ON" : "OFF"), callback_data: "join:smart" }],
      [{ text: "👥 Min: " + draft.minMembers, callback_data: "join:minimum" }, { text: "Max: " + draft.maxMembers, callback_data: "join:maximum" }],
      [{ text: "🌍 Region keywords", callback_data: "join:region" }, { text: "✕ Clear region", callback_data: "join:region-clear" }],
      [{ text: "🔎 Group keywords", callback_data: "join:keywords" }, { text: "✕ Clear keywords", callback_data: "join:keywords-clear" }],
      [{ text: "Exclude joined: " + (draft.excludeJoined ? "ON" : "OFF"), callback_data: "join:exclude-joined" }],
      [{ text: preview ? "↻ Re-analyze links" : "🔎 Analyze links", callback_data: "join:analyze" }],
      [{ text: busy ? "📥 Add to Queue" : "▶️ Confirm & Join", callback_data: "confirm_join" }, { text: "Cancel", callback_data: "cancel" }],
      [{ text: "📋 View queue", callback_data: "join:queue-list" }]
    ] } });
  }

  async function showJoinQueue(chatId, userId) {
    const queue = joinQueues.get(String(userId)) || [];
    const active = joinJobs.get(String(userId));
    const rows = queue.map((job, i) => (i + 1) + ". " + job.total + " links · " + (job.delayMs / 1000) + "s · " + (job.smartJoin ? "Smart " + job.minMembers + "–" + (job.maxMembers || 100000) : "Normal") + " · " + ((job.regionKeywords || []).join("/") || "Any region") + " · " + sectionLabel(job.sessionId, userId));
    const keyboard = queue.map((job, i) => [{ text: "✕ Remove #" + (i + 1), callback_data: "join:remove:" + job.id }]);
    if (["interrupted", "checkpoint_failed"].includes(active?.status)) keyboard.unshift([{ text: "↻ Review & re-queue interrupted job", callback_data: "join:recover" }]);
    keyboard.push([{ text: "↻ Refresh", callback_data: "join:queue-list" }, { text: "⌂ Join Manager", callback_data: "nav:join" }]);
    return say(chatId, "📋 VOID SPAM · JOIN QUEUE\n\nActive: " + (active && ["running", "paused", "interrupted", "checkpoint_failed"].includes(active.status) ? active.status.toUpperCase() : "None") + "\nWaiting: " + queue.length + "\nRecovery storage: " + (isDurableStateConfigured() ? "Saved and recoverable" : "Not saved · restart recovery is not ready") + "\n\n" + (rows.join("\n") || "No jobs waiting."), { reply_markup: { inline_keyboard: keyboard } });
  }

  async function startNextJoinJob(userKey) {
    const queue = joinQueues.get(String(userKey)) || [];
    if (!queue.length) return;
    const next = queue.shift();
    joinQueues.set(String(userKey), queue);
    await persistJoinState().catch((error) => console.error("[JOIN STATE SAVE]", error?.message || error));
    await startJoinJob(next);
  }

  async function startJoinJob(job) {
    const userKey = String(job.userId);
    joinJobs.set(userKey, job);
    job.status = "running";
    job.startedAt = Date.now();
    job.delayMs = Math.max(5000, Number(job.delayMs) || 5000);
    job.regionKeywords = Array.isArray(job.regionKeywords) ? job.regionKeywords : [];
    const entry = getSession(job.sessionId);
    if (!entry?.sock?.user) {
      job.status = "failed";
      job.finishedAt = Date.now();
      job.current = "WhatsApp session disconnected before this job could start";
      await updateJoinProgress(job.chatId, job, true).catch(() => {});
      return startNextJoinJob(userKey);
    }

    // The worker must start even if Telegram cannot send the first status message.
    try {
      const initial = await say(job.chatId, "⚡ VOID SPAM · JOIN OPERATION\n\nStarting join job…", { reply_markup: { inline_keyboard: [[{ text: "📈 Monitor", callback_data: "nav:join-monitor" }, { text: "⏸ Pause", callback_data: "pause_join" }, { text: "⏹ Stop", callback_data: "cancel_join" }]] } });
      job.progressMessageId = initial?.message_id || null;
    } catch (error) {
      console.warn("[TELEGRAM JOIN] Initial progress message failed:", error?.message || error);
    }
    await updateJoinProgress(job.chatId, job, false).catch(() => {});

    void (async () => {
      const candidates = [];
      if (job.preflightComplete && Array.isArray(job.preflight?.candidates)) {
        candidates.push(...job.preflight.candidates);
        job.skipped = Number(job.preflight.dead || 0) + Number(job.preflight.filtered || 0) + Number(job.preflight.duplicates || 0) + Number(job.preflight.omitted || 0);
        job.current = "Preflight complete · " + candidates.length + " eligible group(s)";
        await updateJoinProgress(job.chatId, job, false).catch(() => {});
      } else if (job.smartJoin) {
        job.current = "Smart Join · checking invite links and group eligibility";
        await updateJoinProgress(job.chatId, job, false).catch(() => {});
        for (let i = 0; i < job.links.length; i++) {
          while (job.status === "paused" && !job.cancelled) await sleep(250);
          if (job.cancelled) break;
          const match = String(job.links[i]).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
          if (!match) {
            job.skipped = (job.skipped || 0) + 1;
            job.current = "Removed invalid invite format · " + (i + 1) + "/" + job.total;
            await updateJoinProgress(job.chatId, job, false).catch(() => {});
            continue;
          }
          try {
            const info = await entry.sock.groupGetInviteInfo(match[1]);
            const members = Number(info?.size || 0);
            const titleAndDescription = (String(info?.subject || "") + " " + String(info?.desc || "")).toLowerCase();
            const regionMatch = !job.regionKeywords.length || job.regionKeywords.some((keyword) => titleAndDescription.includes(keyword));
            const approvalRequired = info?.requestNeeded === true || info?.approvalMode === true;
            let reason = "";
            if (!members) reason = "member count unavailable";
            else if (members < job.minMembers) reason = "below " + job.minMembers + " members";
            else if (members > (job.maxMembers || 100000)) reason = "above " + job.maxMembers + " members";
            else if (!regionMatch) reason = "region keywords did not match";
            else if (approvalRequired) reason = "join approval required";
            if (reason) {
              job.skipped = (job.skipped || 0) + 1;
              job.current = "Filtered · " + (info?.subject || "Group") + " · " + reason;
            } else {
              candidates.push({ code: match[1], subject: info?.subject || "WhatsApp group" });
              job.current = "Eligible · " + (info?.subject || "Group") + " · " + members + " members";
            }
          } catch (error) {
            job.skipped = (job.skipped || 0) + 1;
            job.current = "Removed dead, expired or inaccessible invite · " + (i + 1) + "/" + job.total;
          }
          await updateJoinProgress(job.chatId, job, false).catch(() => {});
        }
      } else {
        for (const raw of job.links) {
          const match = String(raw).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
          if (match) candidates.push({ code: match[1], subject: "WhatsApp group" });
          else {
            job.skipped = (job.skipped || 0) + 1;
          }
        }
      }

      const uncertainCodes = new Set(job.uncertainCodes || []);
      const safeCandidates = candidates.filter((candidate) => !uncertainCodes.has(candidate.code));
      job.skipped = (job.skipped || 0) + (candidates.length - safeCandidates.length);
      for (let i = 0; i < safeCandidates.length; i++) {
        while (job.status === "paused" && !job.cancelled) await sleep(250);
        if (job.cancelled) break;
        const candidate = safeCandidates[i];
        job.current = "Joining " + candidate.subject + " · " + (i + 1) + "/" + safeCandidates.length;
        job.inFlightCode = candidate.code;
        await persistJoinState();
        try {
          await entry.sock.groupAcceptInvite(candidate.code);
          job.joined++;
        } catch (error) {
          job.failed++;
          job.lastError = String(error?.message || error).slice(0, 180);
        } finally {
          job.inFlightCode = null;
        }
        try {
          await updateJoinProgress(job.chatId, job, false);
        } catch (checkpointError) {
          job.status = "checkpoint_failed";
          job.uncertainCodes = [...new Set([...(job.uncertainCodes || []), candidate.code])];
          job.finishedAt = Date.now();
          job.current = "Stopped because the post-join checkpoint could not be saved. Review this invite before retrying.";
          job.lastError = String(checkpointError?.message || checkpointError).slice(0, 180);
          console.error("[JOIN CHECKPOINT]", job.lastError);
          break;
        }
        if (i < candidates.length - 1 && !job.cancelled) await sleep(job.delayMs);
      }
      if (job.status !== "checkpoint_failed") {
        job.status = job.cancelled ? "cancelled" : "completed";
        job.finishedAt = Date.now();
        job.current = job.cancelled ? "Stopped by user" : "Pre-check and join process complete";
      }
      job.elapsedSeconds = ((job.finishedAt - job.startedAt) / 1000).toFixed(1);
      await updateJoinProgress(job.chatId, job, true).catch((error) => console.error("[JOIN FINAL CHECKPOINT]", error?.message || error));
      if (job.status !== "checkpoint_failed") await startNextJoinJob(userKey);
    })().catch(async (error) => {
      job.status = "failed";
      job.finishedAt = Date.now();
      job.current = "Stopped after an unexpected error";
      console.error("[TELEGRAM JOIN JOB]", error?.message || error);
      await updateJoinProgress(job.chatId, job, true).catch(() => {});
      await startNextJoinJob(userKey);
    });
  }

  async function showCommunityVault(chatId, userId, offset = 0, query = "") {
    try {
      const page = await listCommunityVaultLinks({ offset, limit: 8, query });
      const selected = communityVaultSelections.get(String(userId)) || new Set();
      const rows = page.links.map((item) => [{ text: (selected.has(item.code) ? "☑ " : "＋ ") + String(item.label || item.category || "WhatsApp group").slice(0, 22) + " · " + item.code.slice(0, 7) + "…", callback_data: "vault:toggle:" + item.id }]);
      const pageIndex = Math.floor(page.offset / page.limit);
      const buttons = [];
      if (page.offset > 0) buttons.push({ text: "← Previous", callback_data: "vault:page:" + Math.max(0, page.offset - page.limit) });
      if (page.offset + page.limit < page.total) buttons.push({ text: "Next →", callback_data: "vault:page:" + (page.offset + page.limit) });
      if (buttons.length) rows.push(buttons);
      rows.push([{ text: "🔎 Search vault", callback_data: "vault:search" }, { text: "↻ Refresh", callback_data: "vault:page:" + page.offset }]);
      if (selected.size) rows.push([{ text: "✅ Send " + selected.size + " selected to Join Manager", callback_data: "vault:submit" }, { text: "Clear selection", callback_data: "vault:clear" }]);
      rows.push([{ text: "⚡ Control centre", callback_data: "app:home" }]);
      const title = "⚡ VOID SPAM · COMMUNITY VAULT\n\nShared group directory · " + page.total + " links" + (query ? "\nSearch: " + query : "") + "\nSelected: " + selected.size + "\n\nTap groups to select them, then send your selection to Join Manager. Nothing joins automatically.\n\n" +
        (page.links.map((item, i) => (page.offset + i + 1) + ". " + (item.label || item.category || "WhatsApp group") + " · " + item.status).join("\n") || "No matching links yet.");
      return say(chatId, title + (page.total > page.limit ? "\n\nPage " + (pageIndex + 1) + " of " + Math.ceil(page.total / page.limit) : ""), { reply_markup: { inline_keyboard: rows } });
    } catch (error) {
      return say(chatId, "COMMUNITY VAULT\n\nThe shared directory is temporarily unavailable. No links were changed.\n" + String(error?.message || error).slice(0, 220), { reply_markup: menuKeyboard() });
    }
  }

  async function submitCommunityVaultSelection(chatId, userId) {
    const key = String(userId);
    const selected = communityVaultSelections.get(key) || new Set();
    const codes = [...selected].slice(0, MAX_JOIN_BATCH);
    if (!codes.length) return say(chatId, "Select at least one group first.");
    const found = await getCommunityVaultLinksByCodes(codes);
    if (!found.length) return say(chatId, "Those vault entries are no longer available. Refresh the Community Vault.");
    const sid = sessionIdFor(userId);
    if (!getSession(sid)?.sock?.user) return say(chatId, "Pair your WhatsApp session first. Nothing has been submitted.");
    const draft = { type: "confirm_join", sessionId: sid, links: found.map((item) => item.url), receivedCount: found.length, duplicateCount: 0, omittedCount: Math.max(0, selected.size - found.length), delayMs: 5000, smartJoin: true, minMembers: 100, maxMembers: 100000, regionKeywords: [], groupKeywords: [], excludeJoined: true, expires: Date.now() + 10 * 60_000, source: "community-vault" };
    communityVaultSelections.delete(key);
    joinDrafts.set(key, draft);
    pending.set(key, draft);
    return showJoinDraft(chatId, userId, draft);
  }

  async function handleJoin(chatId, userId) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry?.sock?.user) {
      await say(chatId, "Pair WhatsApp first, then return here to join groups.");
      return;
    }
    pending.set(String(userId), { type: "join", sessionId: sid, expires: Date.now() + 10 * 60_000 });
    await say(chatId,
      "Send the WhatsApp invite links you want to join, one per line.\n\nYou can submit up to 200 links per batch. Only use groups you are invited to and have permission to join. I will show a confirmation before doing anything."
    );
  }

  async function runWhatsAppCommand(chatId, userId, input) {
    const sid = sessionIdFor(userId);
    const entry = getSession(sid);
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first, then run WhatsApp commands here.");
    const raw = String(input || "").trim().replace(/^!+/, "");
    if (!raw) return say(chatId, "Usage: /wa <command> [arguments]. Example: /wa health");
    const [name, ...parts] = raw.split(/\s+/);
    const args = parts.join(" ");
    const command = engine.commands.get(name.toLowerCase());
    if (!command || command.pluginDisabled) {
      return say(chatId, "I couldn't find an active WhatsApp command named \"" + name + "\". Use /commands to browse available commands.");
    }
    const waJid = String(entry.sock.user.id || "").replace(/:\d+/, "");
    const telegramSock = new Proxy(entry.sock, {
      get(target, property) {
        if (property === "sendMessage") {
          return async (_jid, payload = {}) => {
            const body = payload.text || payload.caption || (payload.image ? "[Image output]" : payload.video ? "[Video output]" : payload.sticker ? "[Sticker output]" : "[WhatsApp command completed]");
            await say(chatId, String(body).slice(0, 3800));
            return { key: { remoteJid: String(chatId), id: "telegram-command-output" } };
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const fakeMsg = {
      key: { remoteJid: waJid, fromMe: true, id: "tgcmd_" + Date.now() },
      message: { conversation: (engine.config.prefix || "!") + raw },
      pushName: "Telegram controller",
    };
    try {
      const handled = await engine.handleCommand(name.toLowerCase(), args, {
        sock: telegramSock, jid: waJid, sender: waJid, msg: fakeMsg,
        isGroup: false, sessionId: sid, sessions, engine,
      });
      if (!handled) return say(chatId, "That command isn't available right now. Use /commands to see active commands.");
    } catch (error) {
      return say(chatId, "Command failed: " + String(error?.message || error).slice(0, 500));
    }
  }

  async function listWhatsAppCommands(chatId, category = "") {
    const needle = String(category || "").trim().toLowerCase();
    const commands = engine.uniqueCommands()
      .filter((item) => !needle || item.category === needle || item.name.includes(needle) || String(item.desc || "").toLowerCase().includes(needle))
      .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    if (!commands.length) return say(chatId, "No active WhatsApp commands matched that search. Try /commands or /commands groups.");
    const lines = commands.map((item) => "• !" + item.name + " — " + String(item.desc || "WhatsApp feature").replace(/\s+/g, " ").trim());
    const pages = [];
    let page = "";
    for (const line of lines) {
      if ((page + "\n" + line).length > 3400) { pages.push(page); page = ""; }
      page += (page ? "\n" : "") + line;
    }
    if (page) pages.push(page);
    await say(chatId, "ACTIVE WHATSAPP COMMANDS · " + commands.length + "\nRun any command here with /wa <command> [arguments].\n\n" + pages[0]);
    for (let i = 1; i < pages.length; i++) await say(chatId, "COMMANDS · " + (i + 1) + "/" + pages.length + "\n" + pages[i]);
  }

  async function processText(message) {
    const chat = message.chat;
    const user = message.from;
    if (!chat || !user || chat.type !== "private") {
      if (chat?.id) await say(chat.id, "For account safety, use this controller in a private Telegram chat. Open the bot and send /start.");
      return;
    }
    const chatId = chat.id;
    const text = String(message.text || message.caption || "").trim();
    const userKey = String(user.id);
    if (text === "/link" || text.startsWith("/link ")) {
      const code = text.slice("/link".length).trim();
      if (!code) return say(chatId, "To link your web account, open Account → Telegram in the VOID SPAM web app, generate a one-time code, then send /link YOURCODE here.");
      try {
        const linked = await linkTelegramAccount(code, userKey);
        const billing = await getTelegramBillingStatus(userKey);
        return say(chatId, "Telegram linked successfully to your VOID SPAM web account.\n\n" + (billing.active ? "Your paid membership is active on both web and Telegram." : "You can now pay on either the web app or Telegram. A successful payment will unlock both linked channels."));
      } catch (error) {
        return say(chatId, "Could not link your account: " + String(error.message || error).slice(0, 250));
      }
    }
    if (text === "/unlink") {
      try {
        const result = await unlinkTelegramAccountByTelegram(userKey);
        return say(chatId, result.unlinked ? "Your Telegram account has been unlinked from the web account. Any independently purchased Telegram access remains valid until expiry." : "This Telegram account is not linked to a web account.");
      } catch (error) {
        return say(chatId, "Could not unlink your account: " + String(error.message || error).slice(0, 200));
      }
    }
    if (!isOwner(user.id)) {
      const subscriptionTask = pending.get(userKey);
      if (subscriptionTask?.type === "subscribe_email" && subscriptionTask.expires >= Date.now() && !text.startsWith("/")) {
        try {
          const email = normalizeEmail(text);
          const secret = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
          const amount = Number(process.env.VOID_SPAM_MONTHLY_PRICE_KOBO || 0);
          const appUrl = String(process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
          if (!secret || !Number.isSafeInteger(amount) || amount < 100 || !appUrl) throw new Error("Online subscription checkout is not configured yet. Please try again later.");
          const response = await fetch("https://api.paystack.co/transaction/initialize", {
            method: "POST",
            headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
            body: JSON.stringify({
              email, amount, currency: "NGN", callback_url: appUrl + "/?payment=complete",
              metadata: { telegram_user_id: userKey, plan: "telegram_monthly_access", period_days: 30 },
            }),
            signal: AbortSignal.timeout(15000),
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || !result.status || !result.data?.authorization_url || !result.data?.reference) throw new Error(result.message || "Could not start secure checkout.");
          await saveTelegramPayment({ reference: result.data.reference, telegramId: userKey, email, amountKobo: amount });
          pending.delete(userKey);
          return say(chatId, "Your 30-day VOID SPAM Telegram access checkout is ready.\n\nComplete payment securely here:\n" + result.data.authorization_url + "\n\nYour access activates automatically after Paystack confirms payment.");
        } catch (error) {
          return say(chatId, "I couldn't start checkout: " + String(error.message || error).slice(0, 240) + "\nSend /subscribe to try again.");
        }
      }
      if (text === "/subscribe") {
        pending.set(userKey, { type: "subscribe_email", expires: Date.now() + 10 * 60_000 });
        return say(chatId, "VOID SPAM MEMBERSHIP\n\nEnter the email address you want to use for your secure Paystack payment. A successful payment activates 30 days of Telegram access.");
      }
      if (text === "/plan") {
        try {
          const status = await getTelegramBillingStatus(userKey);
          return say(chatId, status.active
            ? "YOUR MEMBERSHIP\n\nStatus: ACTIVE\nAccess until: " + new Date(status.expiresAt).toLocaleString()
            : "YOUR MEMBERSHIP\n\nStatus: NOT ACTIVE\nUse /subscribe to purchase 30 days of access.");
        } catch {
          return say(chatId, "Membership status is temporarily unavailable. Please try again later.");
        }
      }
      if (["/start", "/menu", "/help", "/ping"].includes(text)) {
        if (text === "/ping") return say(chatId, "VOID SPAM Telegram controller is online.");
        let status = { active: false };
        try { status = await getTelegramBillingStatus(userKey); } catch {}
        if (status.active && (text === "/start" || text === "/menu")) return showMenu(chatId);
        return say(chatId, "Welcome to VOID SPAM.\n\nTo use WhatsApp pairing, campaigns, groups and messaging, activate your 30-day membership first.\n\nUse /subscribe to pay securely or /plan to check your access.");
      }
      let status;
      try { status = await getTelegramBillingStatus(userKey); }
      catch { return say(chatId, "Subscription services are temporarily unavailable. Please try again later."); }
      if (!status.active) return say(chatId, "Your VOID SPAM Telegram membership is not active. Use /subscribe to activate 30 days of access, or /plan to check your status.");
    }
    const media = await getTelegramMedia(message).catch((error) => { throw error; });
    if (!text && !media) return;

    const receivedAt = Date.now();
    const now = receivedAt;
    if (text === "/ping") {
      const elapsed = Date.now() - receivedAt;
      return say(chatId, "Pong! 🏓\nController: responding\nCommand handling: " + elapsed + " ms");
    }
    const previous = lastAction.get(userKey) || 0;
    if (!text.startsWith("/") && now - previous < 700) return;
    lastAction.set(userKey, now);
    if (lastAction.size > 1000) {
      for (const [key, timestamp] of lastAction) if (now - timestamp > 60 * 60 * 1000) lastAction.delete(key);
    }

    if (text === "/commands" || text.startsWith("/commands ")) return listWhatsAppCommands(chatId, text.split(/\s+/).slice(1).join(" "));
    if (text === "/replies") return runWhatsAppCommand(chatId, user.id, "quickreply list");
    if (text.startsWith("/replyadd ")) return runWhatsAppCommand(chatId, user.id, "quickreply add " + text.slice(10));
    if (text.startsWith("/replyuse ")) return runWhatsAppCommand(chatId, user.id, "quickreply use " + text.slice(10));
    if (text.startsWith("/replydelete ")) return runWhatsAppCommand(chatId, user.id, "quickreply delete " + text.slice(13));
    if (text === "/contacts") return runWhatsAppCommand(chatId, user.id, "contacts list");
    if (text.startsWith("/contactadd ")) return runWhatsAppCommand(chatId, user.id, "contacts add " + text.slice(12));
    if (text.startsWith("/contactsearch ")) return runWhatsAppCommand(chatId, user.id, "contacts search " + text.slice(15));
    if (text.startsWith("/contactdelete ")) return runWhatsAppCommand(chatId, user.id, "contacts delete " + text.slice(15));
    if (text.startsWith("/groupsearch ")) return runWhatsAppCommand(chatId, user.id, "groupsearch " + text.slice(13).trim());
    if (text.startsWith("/groupinfo ")) return runWhatsAppCommand(chatId, user.id, "ginfo " + text.slice(11).trim());
    if (text.startsWith("/groupadmins ")) return runWhatsAppCommand(chatId, user.id, "admins " + text.slice(13).trim());
    if (text.startsWith("/wa ")) return runWhatsAppCommand(chatId, user.id, text.slice(4));
    if (text === "/reminders") return handleReminder(chatId, user.id, "list");
    if (text.startsWith("/remind ")) return handleReminder(chatId, user.id, text.slice(8));
    if (text.startsWith("/remindcancel ")) {
      const id = text.slice(14).trim();
      const row = reminders.find((item) => item.id === id && item.userId === String(user.id) && item.status === "pending");
      if (!row) return say(chatId, "Pending reminder not found.");
      row.status = "cancelled";
      await saveReminders();
      return say(chatId, "Reminder cancelled.");
    }
    if (text === "/app") return renderAppScreen(chatId, user.id, "home");
    if (text === "/dashboard") return handleDashboard(chatId, user.id);
    if (text === "/statuspost") return handleStatusPost(chatId, user.id);
    if (text === "/groupstatus" || text === "/gstatus") return handleGroupStatus(chatId, user.id);
    if (text === "/gstatusall") return handleGroupStatusAll(chatId, user.id);
    if (text === "/gstatusjobs") return showGroupStatusJobs(chatId, user.id);
    if (text === "/gstatusstop") return stopLatestGroupStatusJob(chatId, user.id);
    if (text === "/message") return handleDirectMessage(chatId, user.id);
    if (text === "/inbox on") {
      inboxEnabled.add(String(user.id));
      return say(chatId, "Private WhatsApp inbox forwarding is ON. Only direct one-to-one incoming messages will be forwarded here. Group messages are excluded.");
    }
    if (text === "/inbox off") {
      inboxEnabled.delete(String(user.id));
      return say(chatId, "Private WhatsApp inbox forwarding is OFF.");
    }
    if (text === "/gcast") return handleCampaign(chatId, user.id);
    if (text === "/schedule" || text.startsWith("/schedule ")) {
      const parts = text.split(/\s+/);
      const minutes = Number(parts[1]);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) return say(chatId, "Use /schedule <minutes>. Choose 1 minute to 30 days. Example: /schedule 30");
      if (parts[2]) return say(chatId, "Recurring promotion requires a consent-managed audience. Use /audienceschedule <minutes> <daily|weekly|monthly> <tag>.");
      const sid = sessionIdFor(user.id);
      if (!getSession(sid)?.sock?.user) return say(chatId, "Pair WhatsApp first.");
      pending.set(userKey, { type: "schedule_campaign", sessionId: sid, scheduleInMs: minutes * 60000, repeatEveryDays: 0, expires: Date.now() + 10 * 60_000 });
      return say(chatId, `Your one-time campaign will be scheduled ${minutes} minute(s) from now. Send explicit recipient JIDs separated by commas, then | and your message. Example: 2348012345678@s.whatsapp.net | Hello`);
    }
    if (text === "/cscheduled") return runCampaignRoute("/campaign/scheduled", chatId, user.id);
    if (text === "/cretry") return runCampaignRoute("/campaign/retry", chatId, user.id);
    if (text.startsWith("/ccancel")) {
      const scheduleId = text.split(/\s+/)[1];
      if (!scheduleId) return say(chatId, "Use /ccancel <schedule_id>. Find IDs with /cscheduled.");
      return runCampaignRoute("/campaign/cancel-schedule", chatId, user.id, { scheduleId });
    }
    if (text === "/jobs") return runCampaignRoute("/campaign/status", chatId, user.id);
    if (text.startsWith("/delay")) {
      const parts = text.split(/\s+/);
      const min = Number(parts[1]);
      const max = Number(parts[2] || parts[1]);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 4 || max < min || max > 120) return say(chatId, "Use /delay <minimum-seconds> <maximum-seconds>. Minimum 4 seconds; maximum 120. Example: /delay 5 12");
      campaignSettings.set(String(user.id), { minDelayMs: min * 1000, maxDelayMs: max * 1000 });
      return say(chatId, `Campaign delay saved: ${min}–${max} seconds between recipients.`);
    }
    if (text === "/sessions") {
      const own = ownedSessions(user.id);
      const active = sessionIdFor(user.id);
      const lines = own.map((entry) => `${entry.id === active ? "▶" : "•"} ${sectionLabel(entry.id, user.id)} · ${entry.status}`);
      return say(chatId, "YOUR WHATSAPP SESSIONS\n\n" + (lines.join("\n") || "No sessions created yet.") + "\n\nUse /section <name> to switch sections, then /pair to link that section.", { reply_markup: menuKeyboard() });
    }
    if (text.startsWith("/section")) {
      const requested = text.split(/\s+/)[1]?.toLowerCase();
      if (!requested || !/^[a-z0-9_-]{2,20}$/.test(requested)) return say(chatId, "Choose a section name (2–20 letters, numbers, _ or -). Example: /section promo");
      pending.set(userKey, { type: "confirm_session_switch", section: requested, createIfMissing: true, expires: Date.now() + 2 * 60_000 });
      return say(chatId, "SWITCH ACTIVE WHATSAPP SECTION?\n\nCurrent: " + sectionLabel(sessionIdFor(user.id), user.id) + "\nNew section: " + requested + "\n\nExisting sessions and running jobs remain untouched. Confirm to use this section for new actions, then pair it if needed.", {
        reply_markup: { inline_keyboard: [[{ text: "Confirm switch", callback_data: "confirm_session_switch" }, { text: "Cancel", callback_data: "cancel" }]] }
      });
    }
    if (text === "/vault") return showCommunityVault(chatId, user.id);
    if (text === "/myvault") {
      const links = await listVaultLinks(user.id);
      const lines = links.slice(0, 30).map((item, i) => (i + 1) + ". " + item.url + " · " + item.status);
      return say(chatId, "YOUR PRIVATE LINK VAULT · " + links.length + "\n\n" + (lines.join("\n") || "No personal links saved."), { reply_markup: menuKeyboard() });
    }
    if (text === "/vaultadd") {
      if (!isOwner(user.id)) return say(chatId, "Only VOID SPAM owners can add links to the shared Community Vault.");
      pending.set(userKey, { type: "community_vault_add", expires: Date.now() + 10 * 60_000 });
      return say(chatId, "Send the WhatsApp invite links for the shared VOID SPAM Community Vault, one per line. Up to 5,000 links per import. Links will be normalized and deduplicated; no group will be joined automatically.");
    }
    if (text === "/joinstatus") return handleJoinStatus(chatId, user.id);
    if (text === "/canceljoin" || text === "/canceljob") {
      const job = joinJobs.get(userKey);
      if (!job || job.status !== "running") return say(chatId, "You have no active join job.");
      job.cancelled = true;
      return say(chatId, "Cancellation requested for job " + job.id + ". It will stop after the current attempt.");
    }
    if (text === "/link") {
      pending.set(userKey, { type: "vault_add", expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Send one or more WhatsApp invite links. They will be validated, deduplicated, and saved only to your private vault.");
    }
    const vaultTask = pending.get(userKey);
    if (vaultTask && vaultTask.expires >= now && !text.startsWith("/")) {

      if (vaultTask.type === "audience_import") {
        const contacts = text.split(/\r?\n/).map((line) => {
          const parts = line.split("|").map((value) => value.trim());
          return { jid: parts[0], name: parts[1] || "", tags: (parts[2] || "").split(",").map((value) => value.trim()).filter(Boolean), consent: ["yes", "true", "opted-in"].includes(String(parts[3] || "").toLowerCase()), consentSource: parts[4] || "" };
        }).filter((row) => row.jid);
        const result = await runCampaignRoute("/studio/audience/import", chatId, user.id, { contacts });
        if (!result?.ok) return;
        pending.delete(userKey);
        return say(chatId, "AUDIENCE IMPORT COMPLETE\nAdded: " + result.added + "\nUpdated: " + result.updated + "\nRejected: " + result.rejected + "\nTotal stored: " + result.total + "\nStorage: " + result.persistence);
      }
      if (vaultTask.type === "template_add") {
        const split = text.indexOf("|");
        if (split < 0) return say(chatId, "Use template-name | message text. Your prompt is still active.");
        const result = await runCampaignRoute("/studio/template/save", chatId, user.id, { name: text.slice(0, split).trim(), text: text.slice(split + 1).trim() });
        if (!result?.ok) return;
        pending.delete(userKey);
        return say(chatId, "TEMPLATE SAVED\nName: " + result.template.name + "\nLength: " + result.template.text.length + " characters\nUse /templateuse " + result.template.name + " to prepare it for an audience.");
      }
      if (vaultTask.type === "campaign_from_audience") {
        let campaignText = text;
        if (text.startsWith("@template:")) {
          const templateName = text.slice(10).trim();
          const result = await runCampaignRoute("/studio/template/get", chatId, user.id, { name: templateName });
          if (!result?.ok) return;
          campaignText = result.template.text;
        }
        if (!campaignText || campaignText.length > 4000) return say(chatId, "Campaign message must contain 1–4,000 characters.");
        const targets = vaultTask.targets;
        const pacing = campaignSettings.get(userKey) || { minDelayMs: 4000, maxDelayMs: 8000 };
        pending.set(userKey, { type: "confirm_campaign", sessionId: vaultTask.sessionId, targets, text: campaignText, audienceTag: vaultTask.tag, ...(media || {}), expires: Date.now() + 5 * 60_000 });
        return say(chatId, "VOID SPAM · CAMPAIGN REVIEW\n\nAudience tag: " + vaultTask.tag + "\nConsent-eligible recipients: " + targets.length + "\nFrequency cap: 7 days\nMedia: " + (media?.mediaType || "text") + "\nPacing: " + (pacing.minDelayMs / 1000) + "–" + (pacing.maxDelayMs / 1000) + " seconds\n\nMessage preview:\n" + campaignText.slice(0, 1800) + "\n\n{name} will be personalized from the audience record. Confirm this exact audience and message?", { reply_markup: { inline_keyboard: [[{ text: "Confirm campaign", callback_data: "confirm_campaign" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "schedule_audience_content") {
        if (media) return say(chatId, "Scheduled campaigns currently support text only. Use /gcast for an immediate image or video campaign.");
        let campaignText = text;
        if (text.startsWith("@template:")) {
          const result = await runCampaignRoute("/studio/template/get", chatId, user.id, { name: text.slice(10).trim() });
          if (!result?.ok) return;
          campaignText = result.template.text;
        }
        if (!campaignText || campaignText.length > 4000) return say(chatId, "Campaign message must contain 1–4,000 characters.");
        pending.set(userKey, { type: "confirm_schedule", sessionId: vaultTask.sessionId, targets: vaultTask.targets, text: campaignText, audienceTag: vaultTask.audienceTag, scheduleInMs: vaultTask.scheduleInMs, repeatEveryDays: vaultTask.repeatEveryDays, expires: Date.now() + 5 * 60_000 });
        return say(chatId, "RECURRING CAMPAIGN REVIEW\n\nAudience: " + vaultTask.audienceTag + "\nEligible now: " + vaultTask.targets.length + "\nFirst run: " + new Date(Date.now() + vaultTask.scheduleInMs).toLocaleString() + "\nRepeat: " + (vaultTask.repeatEveryDays === 1 ? "daily" : vaultTask.repeatEveryDays === 7 ? "weekly" : "monthly") + "\nFrequency cap: 7 days per recipient.\n\n" + campaignText.slice(0, 1600) + "\n\nConfirm this recurring campaign?", { reply_markup: { inline_keyboard: [[{ text: "Confirm recurring schedule", callback_data: "confirm_schedule" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "template_audience_tag") {
        const tag = text.trim().toLowerCase();
        const result = await runCampaignRoute("/studio/audience/resolve", chatId, user.id, { tag, cooldownDays: 7 });
        if (!result?.ok) return;
        if (!result.targets.length) return say(chatId, "No eligible recipients in that tag. Your template selection is still active.");
        pending.set(userKey, { type: "confirm_campaign", sessionId: vaultTask.sessionId, targets: result.targets, text: vaultTask.template.text, audienceTag: tag, expires: Date.now() + 5 * 60_000 });
        return say(chatId, "TEMPLATE CAMPAIGN REVIEW\n\nTemplate: " + vaultTask.template.name + "\nAudience: " + tag + "\nEligible recipients: " + result.total + "\n\n" + vaultTask.template.text.slice(0, 1800) + "\n\nConfirm this campaign?", { reply_markup: { inline_keyboard: [[{ text: "Confirm campaign", callback_data: "confirm_campaign" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "contact_name") {
        const name = text.trim().slice(0, 60);
        if (!name) return say(chatId, "Send a name for this contact.");
        pending.delete(userKey);
        return runWhatsAppCommand(chatId, user.id, "contacts add " + vaultTask.phone + " | " + name);
      }

      if (vaultTask.type === "status_content") {
        if (!text && !media) return say(chatId, "Send status text or attach a photo/video.");
        pending.set(userKey, { type: "confirm_status", sessionId: vaultTask.sessionId, text, ...(media || {}), expires: Date.now() + 5 * 60_000 });
        return say(chatId, "READY TO PUBLISH WHATSAPP STATUS\n\n" + (text || "[Media attachment]") + "\n\nPublish this to your normal WhatsApp Status?", { reply_markup: { inline_keyboard: [[{ text: "Publish status", callback_data: "confirm_status" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "group_status_all_targets") {
        const targets = [...new Set(text.split(/[\n,]+/).map((value) => value.trim()).filter(Boolean))];
        if (!targets.length || targets.length > 100 || targets.some((jid) => !/^\d{5,40}-\d{5,40}@g\.us$/.test(jid))) {
          return say(chatId, "Send 1–100 exact WhatsApp group IDs separated by commas. No other text is accepted.");
        }
        const entry = getSession(vaultTask.sessionId);
        if (!entry?.sock?.user) { pending.delete(userKey); return say(chatId, "Your WhatsApp session is no longer connected. Pair again."); }
        const groups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
        if (targets.some((jid) => !Object.prototype.hasOwnProperty.call(groups || {}, jid))) {
          return say(chatId, "One or more selected group IDs are not part of your connected WhatsApp account. Check the IDs and send them again.");
        }
        pending.set(userKey, { type: "group_status_all_content", sessionId: vaultTask.sessionId, targets, expires: Date.now() + 5 * 60_000 });
        return say(chatId, "Selected " + targets.length + " group(s). Now send the status text or attach one photo/video with an optional caption.");
      }
      if (vaultTask.type === "group_status_all_content") {
        if (!text && !media) return say(chatId, "Send status text or attach a photo/video.");
        pending.set(userKey, { type: "confirm_group_status_all", sessionId: vaultTask.sessionId, targets: vaultTask.targets, text, ...(media || {}), expires: Date.now() + 5 * 60_000 });
        return say(chatId, "GROUP STATUS ALL · REVIEW\n\nSelected groups: " + vaultTask.targets.length + "\n\n" + (text || "[Media attachment]") + "\n\nThis publishes a Group Status V2 to each selected group, not a normal group message. Confirm sending?", { reply_markup: { inline_keyboard: [[{ text: "Publish to selected groups", callback_data: "confirm_group_status_all" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "group_status_target") {
        const groupJid = text.trim();
        if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) return say(chatId, "That group ID doesn't look valid. Copy the exact group ID from the list.");
        pending.set(userKey, { type: "group_status_content", sessionId: vaultTask.sessionId, groupJid, expires: Date.now() + 5 * 60_000 });
        return say(chatId, "Now send the group status text or attach one photo/video with an optional caption.");
      }
      if (vaultTask.type === "group_status_content") {
        if (!text && !media) return say(chatId, "Send status text or attach a photo/video.");
        pending.set(userKey, { type: "confirm_group_status", sessionId: vaultTask.sessionId, groupJid: vaultTask.groupJid, text, ...(media || {}), expires: Date.now() + 5 * 60_000 });
        return say(chatId, "READY TO PUBLISH GROUP STATUS\nGroup: " + vaultTask.groupJid + "\n\n" + (text || "[Media attachment]") + "\n\nThis uses WhatsApp's group-status feature, not a normal group chat message. Confirm?", { reply_markup: { inline_keyboard: [[{ text: "Publish group status", callback_data: "confirm_group_status" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
      if (vaultTask.type === "dm_target") {
        const phone = text.replace(/\D/g, "");
        if (!/^[1-9]\d{7,14}$/.test(phone)) return say(chatId, "Enter a valid phone number with country code, digits only.");
        pending.set(userKey, { type: "dm_content", sessionId: vaultTask.sessionId, jid: phone + "@s.whatsapp.net", expires: Date.now() + 5 * 60_000 });
        return say(chatId, "Recipient: +" + phone + "\nNow send the message text.");
      }
      if (vaultTask.type === "dm_content") {
        if (!text || text.length > 4000) return say(chatId, "Message must contain 1–4,000 characters.");
        pending.set(userKey, { type: "confirm_dm", sessionId: vaultTask.sessionId, jid: vaultTask.jid, text, expires: Date.now() + 5 * 60_000 });
        return say(chatId, "PRIVATE MESSAGE PREVIEW\nTo: " + vaultTask.jid + "\n\n" + text + "\n\nSend this message?", { reply_markup: { inline_keyboard: [[{ text: "Send message", callback_data: "confirm_dm" }, { text: "Cancel", callback_data: "cancel" }]] } });
      }
    }
    if (vaultTask?.type === "community_vault_search" && vaultTask.expires >= now && !text.startsWith("/")) {
      pending.delete(userKey);
      return showCommunityVault(chatId, user.id, 0, text.trim().slice(0, 80));
    }
    if (vaultTask?.type === "community_vault_add" && vaultTask.expires >= now && !text.startsWith("/")) {
      if (!isOwner(user.id)) { pending.delete(userKey); return say(chatId, "Owner authorization is required for shared vault imports."); }
      const rawLinks = text.split(/\s+/).filter(Boolean);
      if (rawLinks.length > 5000) return say(chatId, "This import contains more than 5,000 entries. Split it into smaller batches; your import prompt is still active.");
      const result = await addCommunityVaultLinks(rawLinks, "owner:" + user.id);
      pending.delete(userKey);
      return say(chatId, "⚡ COMMUNITY VAULT UPDATED\n\nAdded: " + result.added + "\nDuplicates skipped: " + result.duplicates + "\nRejected: " + result.rejected.length + "\nShared total: " + result.total + "\n\nBrowse with /vault.", { reply_markup: menuKeyboard() });
    }
    if (vaultTask?.type === "vault_add" && vaultTask.expires >= now && !text.startsWith("/")) {
      pending.delete(userKey);
      const result = await addVaultLinks(user.id, text.split(/\s+/).filter(Boolean));
      return say(chatId, "Vault updated. Added: " + result.added + ". Duplicates skipped: " + result.duplicates + ". Rejected: " + result.rejected.length + ". Total saved: " + result.total + ".\nUse /vault to browse.", { reply_markup: menuKeyboard() });
    }

    if (text === "/start" || text === "/menu") {
      await showMenu(chatId);
      return;
    }
    if (text === "/help") {
      await say(chatId, "Commands:\n/start - open the control menu\n/audience - audience totals and tags\n/audienceadd - import contacts with recorded opt-in\n/audience <tag> - prepare a consent-eligible segment\n/audienceschedule <minutes> <repeat> <tag> - schedule a consent-eligible segment\n/templates, /templateadd, /templateuse <name> - template library\n/analytics - campaign and audience analytics\n/schedule <minutes> - schedule a one-time campaign\n/cscheduled - list scheduled campaigns\n/ccancel <id> - cancel a scheduled campaign\n/cretry - retry failed recipients\n/statuspost - publish normal WhatsApp status\n/groupstatus or /gstatus - publish to a selected group\n/message - send a private WhatsApp message\n/inbox on|off - private WhatsApp message forwarding\n/campaign or /gcast - confirmed promotion campaign\n/delay <min> <max> - configure campaign delay\n/jobs - campaign report\n/status - WhatsApp connection status\n/pair - pair your own WhatsApp account\n/groups - list groups your account has joined\n/join - submit invited group links\n/cstatus - campaign progress and analytics\n/cqueue, /cstartqueue - queued campaign jobs\n/cpause, /cresume, /cstop - campaign controls\n\nWhatsApp command prefix: !\nKeep your pairing code private.");
      return;
    }

    const task = pending.get(userKey);
    if (task && task.expires < now) pending.delete(userKey);

    if (task?.type === "new_section" && task.expires >= now && !text.startsWith("/")) {
      const requested = text.trim().toLowerCase();
      if (!/^[a-z0-9_-]{2,20}$/.test(requested)) return say(chatId, "Use 2–20 letters, numbers, _ or -. Try another session name.");
      pending.delete(userKey);
      activeSections.set(userKey, requested);
      await persistJoinState().catch((error) => console.error("[SESSION STATE SAVE]", error?.message || error));
      return say(chatId, "New WhatsApp session section created: " + requested + "\nYour existing sessions remain untouched. Use /pair to link this section.", { reply_markup: menuKeyboard() });
    }

    if (task?.type === "pair" && task.expires >= now && !text.startsWith("/")) {
      const phone = text.replace(/\D/g, "");
      if (phone.length < 8 || phone.length > 15) {
        await say(chatId, "That number doesn't look valid. Send country code and digits only, for example 2348012345678.");
        return;
      }
      pending.delete(userKey);
      await say(chatId, "Preparing your secure WhatsApp pairing request…");
      try {
        const result = await requestPairingForSession(task.sessionId, phone);
        await say(chatId, `Your WhatsApp pairing code: ${result.code}\n\nOn your phone: WhatsApp → Linked devices → Link a device → Link with phone number. Enter this code there.\n\nDo not share this code with anyone.`);
      } catch (error) {
        await say(chatId, `Pairing could not be completed: ${error.message}\n\nTry /pair again in a moment.`);
      }
      return;
    }

    if (task?.type === "join_setting" && task.expires >= now && !text.startsWith("/")) {
      const draft = joinDrafts.get(userKey);
      if (!draft) { pending.delete(userKey); return say(chatId, "Join setup expired. Start again."); }
      const value = Number(text.trim());
      if (!Number.isInteger(value)) return say(chatId, "Please send a whole number.");
      if (task.setting === "delayMs") {
        if (value < 5 || value > 120) return say(chatId, "Delay must be between 5 and 120 seconds.");
        draft.delayMs = value * 1000;
        if (draft.preflight) draft.preflight.estimatedSeconds = Math.ceil(draft.preflight.eligible * value);
      } else if (task.setting === "minMembers") {
        if (value < 100 || value > 1000) return say(chatId, "Minimum group size must be between 100 and 1,000 members.");
        draft.minMembers = value;
        draft.preflight = null;
        draft.preflightComplete = false;
      } else if (task.setting === "maxMembers") {
        if (value < 1000 || value > 100000 || value <= draft.minMembers) return say(chatId, "Maximum members must be 1,000–100,000 and greater than the minimum.");
        draft.maxMembers = value;
        draft.preflight = null;
        draft.preflightComplete = false;
      } else if (task.setting === "regionKeywords" || task.setting === "groupKeywords") {
        const keywords = text.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean).slice(0, 12);
        if (!keywords.length || keywords.some((item) => item.length > 40)) return say(chatId, "Enter 1–12 short keywords, separated by commas.");
        draft[task.setting] = [...new Set(keywords)];
        draft.preflight = null;
        draft.preflightComplete = false;
      }
      pending.set(userKey, draft);
      return showJoinDraft(chatId, user.id, draft);
    }

    if (task?.type === "join" && task.expires >= now && !text.startsWith("/")) {
      const extractedLinks = text.split(/\s+/).map((v) => {
        const match = v.match(/https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{15,}/i);
        return match ? match[0] : null;
      }).filter(Boolean);
      const uniqueLinks = [...new Set(extractedLinks)];
      const links = uniqueLinks.slice(0, MAX_JOIN_BATCH);
      if (!links.length) {
        await say(chatId, "I couldn't find valid WhatsApp invite links. Send one link per line.");
        return;
      }
      const draft = { type: "confirm_join", sessionId: task.sessionId, links, receivedCount: extractedLinks.length, duplicateCount: Math.max(0, extractedLinks.length - uniqueLinks.length), omittedCount: Math.max(0, uniqueLinks.length - links.length), delayMs: 5000, smartJoin: true, minMembers: 500, maxMembers: 100000, regionKeywords: [], groupKeywords: [], excludeJoined: true, expires: Date.now() + 10 * 60_000 };
      joinDrafts.set(userKey, draft);
      pending.set(userKey, draft);
      return showJoinDraft(chatId, user.id, draft);
    }

    if ((task?.type === "campaign" || task?.type === "schedule_campaign") && task.expires >= now && !text.startsWith("/")) {
      if (media && task.type === "schedule_campaign") return say(chatId, "Media campaigns are available for immediate sending only. Start a normal /gcast campaign to attach an image or video.");
      const splitAt = text.indexOf("|");
      if (splitAt < 0) {
        await say(chatId, "Use: recipient1,recipient2 | your message");
        return;
      }
      const rawTargets = text.slice(0, splitAt).split(",").map((v) => v.trim()).filter(Boolean);
      const campaignText = text.slice(splitAt + 1).trim();
      const targets = [...new Set(rawTargets.map((target) => {
        if (/^[1-9][0-9]{7,14}$/.test(target)) return `${target}@s.whatsapp.net`;
        return target;
      }))];
      if (!campaignText || campaignText.length > 4000) {
        await say(chatId, "Your message must contain 1–4,000 characters.");
        return;
      }
      if (!targets.length || targets.length > 200 || targets.some((target) => !/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(target))) {
        await say(chatId, "Recipients must be valid WhatsApp JIDs or phone numbers. Maximum 200 unique recipients. Automatic ALL_GROUPS targeting is disabled.");
        return;
      }
      const duplicateCount = Math.max(0, rawTargets.length - targets.length);
      const pacing = campaignSettings.get(userKey) || { minDelayMs: 4000, maxDelayMs: 8000 };
      const minSeconds = Math.ceil(Math.max(0, targets.length - 1) * pacing.minDelayMs / 1000);
      const maxSeconds = Math.ceil(Math.max(0, targets.length - 1) * pacing.maxDelayMs / 1000);
      pending.set(userKey, {
        type: task.type === "schedule_campaign" ? "confirm_schedule" : "confirm_campaign",
        sessionId: task.sessionId,
        targets,
        text: campaignText,
        duplicateCount,
        scheduleInMs: task.scheduleInMs,
        repeatEveryDays: task.repeatEveryDays || 0,
        ...(media || {}),
        expires: Date.now() + 5 * 60_000,
      });
      const scheduled = task.type === "schedule_campaign";
      const preview = targets.slice(0, 8).map((target, index) => (index + 1) + ". " + target).join("\n");
      await say(chatId, [
        "📣 VOID SPAM · CAMPAIGN REVIEW",
        "",
        "Action: " + (scheduled ? "Schedule" : "Send now"),
        "Media: " + (media?.mediaType || "text"),
        "Session: " + sectionLabel(task.sessionId, user.id),
        "Unique recipients: " + targets.length,
        "Duplicates removed: " + duplicateCount,
        "Pacing: " + (pacing.minDelayMs / 1000) + "–" + (pacing.maxDelayMs / 1000) + " seconds",
        "Estimated delivery window: " + minSeconds + "–" + maxSeconds + " seconds",
        "",
        "RECIPIENT PREVIEW",
        preview,
        targets.length > 8 ? "...and " + (targets.length - 8) + " more recipient(s)." : "",
        "",
        "Review the recipients and message carefully before confirming."
      ].filter(Boolean).join("\n"), {
        reply_markup: { inline_keyboard: [[{ text: scheduled ? "🕒 Confirm schedule" : "✅ Confirm campaign", callback_data: scheduled ? "confirm_schedule" : "confirm_campaign" }, { text: "Cancel", callback_data: "cancel" }]] },
      });
      return;
    }

    if (text === "/pair") return handlePair(chatId, user.id);
    if (text === "/reconnect") return handleReconnect(chatId, user.id);
    if (text === "/status") return handleStatus(chatId, user.id);
    if (text === "/groups") return handleGroups(chatId, user.id);
    if (text === "/join") return handleJoin(chatId, user.id);
    if (text === "/campaign") return handleCampaign(chatId, user.id);
    if (text === "/cstatus") return runCampaignRoute("/campaign/status", chatId, user.id);
    if (text === "/cqueue") {
      const result = await runCampaignRoute("/campaign/queue", chatId, user.id);
      if (!result?.ok) return;
      return say(chatId, "CAMPAIGN DELIVERY QUEUE · " + result.queue.length + "\nStorage: " + result.persistence + "\n\n" + (result.queue.map((job, index) => (index + 1) + ". " + job.id + " · " + job.total + " recipients · " + (job.audienceTag || "explicit list") + " · " + job.status).join("\n") || "No waiting campaigns.") + "\n\nUse /cstartqueue to start the next job after reviewing any delivery warning.");
    }
    if (text === "/cstartqueue") return runCampaignRoute("/campaign/queue/start", chatId, user.id);
    if (text === "/cpause") return runCampaignRoute("/campaign/pause", chatId, user.id);
    if (text === "/cresume") return runCampaignRoute("/campaign/resume", chatId, user.id);
    if (text === "/cstop") return runCampaignRoute("/campaign/stop", chatId, user.id);
    if (text === "/chistory") {
      const result = await runCampaignRoute("/campaign/history", chatId, user.id);
      const rows = result?.history || [];
      return say(chatId, "📊 CAMPAIGN HISTORY · " + rows.length + "\n\n" + (rows.map((row, index) => (index + 1) + ". " + String(row.status).toUpperCase() + " · " + row.sent + "/" + row.total + " sent · " + row.failed + " failed · " + (row.suppressed || 0) + " opted out").join("\n") || "No completed campaigns yet."));
    }
    if (text.startsWith("/optout ")) {
      const raw = text.slice(8).trim();
      const target = /^[1-9][0-9]{7,14}$/.test(raw) ? raw + "@s.whatsapp.net" : raw;
      const result = await runCampaignRoute("/campaign/optout", chatId, user.id, { target });
      return say(chatId, "Recipient added to the opt-out list. Future campaigns for this WhatsApp session will skip " + target + ".");
    }
    if (text.startsWith("/optin ")) {
      const raw = text.slice(7).trim();
      const split = raw.indexOf("|");
      if (split < 0) return say(chatId, "Use /optin <phone-or-jid> | renewed consent source. Example: /optin 2348012345678 | New website opt-in recorded on 2026-12-14");
      const recipient = raw.slice(0, split).trim();
      const consentSource = raw.slice(split + 1).trim();
      const target = /^[1-9][0-9]{7,14}$/.test(recipient) ? recipient + "@s.whatsapp.net" : recipient;
      const result = await runCampaignRoute("/campaign/optin", chatId, user.id, { target, consentSource });
      if (!result?.ok) return;
      return say(chatId, "Recipient reactivated only after renewed consent was recorded: " + target);
    }
    if (text === "/optouts") {
      const result = await runCampaignRoute("/campaign/optouts", chatId, user.id);
      return say(chatId, "OPT-OUT LIST · " + (result?.targets?.length || 0) + "\n\n" + ((result?.targets || []).join("\n") || "No suppressed recipients for this session."));
    }
    if (text === "/audienceadd") {
      pending.set(userKey, { type: "audience_import", sessionId: sessionIdFor(user.id), expires: Date.now() + 10 * 60_000 });
      return say(chatId, "AUDIENCE IMPORT\n\nSend one contact per line using:\nphone | name | tag1,tag2 | yes | consent source\n\nExample:\n2348012345678 | Ada | customers,launch | yes | Website checkout opt-in\n\nOnly import people who explicitly agreed to receive this category of promotion. The consent source is required.");
    }
    if (text === "/audience" || text.startsWith("/audience ")) {
      const tag = text.slice(9).trim().toLowerCase();
      if (!tag) {
        const result = await runCampaignRoute("/studio/audience/list", chatId, user.id);
        if (!result?.ok) return;
        return say(chatId, "AUDIENCE INTELLIGENCE\n\nStored contacts: " + result.total + "\nEligible now: " + result.eligible + "\nSuppressed: " + result.optedOut + "\nSegments: " + (result.tagStats.map((item) => item.name + " (" + item.eligible + "/" + item.total + ")").join(", ") || "none") + "\nStorage: " + result.persistence + "\n\nUse /audienceadd to import confirmed opt-ins. Use /audience <tag> to prepare a campaign for an eligible segment.");
      }
      const result = await runCampaignRoute("/studio/audience/resolve", chatId, user.id, { tag, cooldownDays: 7 });
      if (!result?.ok) return;
      if (!result.targets.length) return say(chatId, "No eligible recipients in tag '" + tag + "'. Contacts may be opted out or inside the 7-day frequency cap.");
      pending.set(userKey, { type: "campaign_from_audience", sessionId: sessionIdFor(user.id), targets: result.targets, tag, expires: Date.now() + 10 * 60_000 });
      return say(chatId, "AUDIENCE SEGMENT READY\nTag: " + tag + "\nEligible: " + result.total + "\nExcluded by 7-day frequency cap: " + result.excludedByFrequencyCap + "\n\nSend the campaign message now, or use @template:name. Personalization token: {name}. A final recipient and message review is required.");
    }
    if (text.startsWith("/audiencesearch ")) {
      const result = await runCampaignRoute("/studio/audience/list", chatId, user.id, { query: text.slice(15).trim() });
      if (!result?.ok) return;
      return say(chatId, "AUDIENCE SEARCH · " + result.matched + " match(es)\n\n" + (result.contacts.slice(0, 20).map((row) => (row.name || "Unnamed") + " · " + row.jid + " · " + row.tags.join(", ")).join("\n") || "No matches."));
    }
    if (text.startsWith("/audienceremove ")) {
      const raw = text.slice(16).trim();
      const jid = /^[1-9][0-9]{7,14}$/.test(raw) ? raw + "@s.whatsapp.net" : raw;
      const result = await runCampaignRoute("/studio/audience/remove", chatId, user.id, { jid });
      if (!result?.ok) return;
      return say(chatId, result.removed ? "Removed from audience: " + jid : "No audience record found for: " + jid);
    }
    if (text.startsWith("/audienceschedule ")) {
      const parts = text.split(/\s+/);
      const minutes = Number(parts[1]);
      const repeat = String(parts[2] || "").toLowerCase();
      const tag = String(parts[3] || "").toLowerCase();
      const repeatEveryDays = repeat === "daily" ? 1 : repeat === "weekly" ? 7 : repeat === "monthly" ? 30 : 0;
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200 || !repeatEveryDays || !/^[a-z0-9_-]{1,32}$/.test(tag)) return say(chatId, "Use /audienceschedule <minutes> <daily|weekly|monthly> <tag>. Example: /audienceschedule 30 weekly launch");
      const result = await runCampaignRoute("/studio/audience/resolve", chatId, user.id, { tag, cooldownDays: 7 });
      if (!result.targets.length) return say(chatId, "No eligible contacts in that audience tag.");
      pending.set(userKey, { type: "schedule_audience_content", sessionId: sessionIdFor(user.id), targets: result.targets, audienceTag: tag, scheduleInMs: minutes * 60000, repeatEveryDays, expires: Date.now() + 10 * 60_000 });
      return say(chatId, "Recurring audience campaign prepared.\nTag: " + tag + "\nEligible recipients: " + result.total + "\nFirst run: in " + minutes + " minute(s)\nRepeat: " + repeat + "\nFrequency cap: 7 days per recipient.\n\nSend the campaign text or @template:name. Text only for scheduled runs.");
    }
    if (text === "/templates") {
      const result = await runCampaignRoute("/studio/template/list", chatId, user.id);
      if (!result?.ok) return;
      return say(chatId, "CAMPAIGN TEMPLATE LIBRARY · " + result.templates.length + "\n\n" + (result.templates.map((item) => item.name + " · " + item.text.slice(0, 120)).join("\n\n") || "No templates saved.") + "\n\nUse /templateadd to create one. Use /templateuse <name> to prepare it for an audience tag.");
    }
    if (text === "/templateadd") {
      pending.set(userKey, { type: "template_add", sessionId: sessionIdFor(user.id), expires: Date.now() + 10 * 60_000 });
      return say(chatId, "Send template name | message text. Use {name} for recipient personalization and {one|two} for a simple wording variation.");
    }
    if (text.startsWith("/templatedelete ")) {
      const name = text.slice(15).trim();
      const result = await runCampaignRoute("/studio/template/delete", chatId, user.id, { name });
      return say(chatId, result.deleted ? "Template deleted: " + name : "Template not found: " + name);
    }
    if (text.startsWith("/templateuse ")) {
      const name = text.slice(13).trim();
      const result = await runCampaignRoute("/studio/template/get", chatId, user.id, { name });
      if (!result?.ok) return;
      pending.set(userKey, { type: "template_audience_tag", sessionId: sessionIdFor(user.id), template: result.template, expires: Date.now() + 10 * 60_000 });
      return say(chatId, "Template loaded: " + result.template.name + "\n\n" + result.template.text + "\n\nNow send the audience tag to prepare this template for that segment.");
    }
    if (text === "/analytics") {
      const history = await runCampaignRoute("/campaign/history", chatId, user.id);
      if (!history?.ok) return;
      const result = await runCampaignRoute("/studio/analytics", chatId, user.id, { history: history.history || [] });
      if (!result?.ok) return;
      return say(chatId, "CAMPAIGN PERFORMANCE INTELLIGENCE\n\nCampaigns: " + result.campaigns + "\nRecipients processed: " + result.total + "\nDelivered: " + result.sent + "\nFailed: " + result.failed + "\nSuccess rate: " + result.successRate + "%\n\nAudience records: " + result.audience + "\nEligible audience: " + result.eligibleAudience + "\nAudience tags: " + result.tags + "\nSaved templates: " + result.templates + "\n\nUse /jobs for the live campaign monitor and /chistory for individual history.");
    }
    await say(chatId, "Use the menu below to control your WhatsApp session.", { reply_markup: menuKeyboard() });
  }

  async function notifyConnection(sessionId, status, details = {}) {
    const match = String(sessionId).match(/^tg_(\d+)(?:_[a-zA-Z0-9_-]+)?$/);
    if (!match) return;
    const chatId = Number(match[1]);
    if (status === "connected") {
      const account = String(details.user?.id || "WhatsApp account").split(":")[0].split("@")[0];
      await say(chatId, `✅ WhatsApp is now CONNECTED\n\nAccount: +${account}\nSession: ${sessionId}\n\nYour WhatsApp connection is ready. Use /status anytime to check it.`, { reply_markup: menuKeyboard() }).catch((error) => console.error("[TELEGRAM STATUS ALERT]", error?.message || error));
    } else {
      await say(chatId, `⚠️ WhatsApp disconnected\nSession: ${sessionId}\nReason code: ${details.statusCode ?? "unknown"}\n\nUse /status to check the session. If it says logged out, use /pair to create a fresh link.`, { reply_markup: menuKeyboard() }).catch((error) => console.error("[TELEGRAM STATUS ALERT]", error?.message || error));
    }
  }

  async function notifyIncomingMessage(sessionId, msg) {
    const match = String(sessionId).match(/^tg_(\d+)(?:_[a-zA-Z0-9_-]+)?$/);
    if (!match || !inboxEnabled.has(match[1])) return;
    const jid = String(msg?.key?.remoteJid || "");
    if (!jid.endsWith("@s.whatsapp.net") || msg?.key?.fromMe) return;
    const raw = msg?.message || {};
    const body = raw.conversation || raw.extendedTextMessage?.text || raw.imageMessage?.caption || raw.videoMessage?.caption ||
      (raw.imageMessage ? "[Photo]" : raw.videoMessage ? "[Video]" : raw.audioMessage ? "[Audio]" : raw.documentMessage ? "[Document]" : "[Message]");
    const sender = jid.split("@")[0];
    const token = String(++replySequence);
    replyTargets.set(token, { userId: match[1], sessionId, jid, messageKey: msg?.key || null, pushName: msg?.pushName || "" });
    if (replyTargets.size > 500) replyTargets.delete(replyTargets.keys().next().value);
    await say(Number(match[1]), "WHATSAPP INBOX\nFrom: " + (msg?.pushName ? msg.pushName + " · " : "") + "+" + sender + "\nSection: " + sectionLabel(sessionId, match[1]) + "\n\n" + String(body).slice(0, 2500), {
      reply_markup: { inline_keyboard: [[{ text: "↩ Reply", callback_data: "reply:" + token }, { text: "💬 Open chat", callback_data: "chat:" + token }], [{ text: "✓ Mark read", callback_data: "read:" + token }, { text: "📇 Save contact", callback_data: "savecontact:" + token }]] },
    }).catch((error) => console.error("[TELEGRAM INBOX]", error?.message || error));
  }

  async function handleStatus(chatId, userId) {
    const entry = getSession(sessionIdFor(userId));
    if (!entry) return say(chatId, "No WhatsApp session yet. Choose Pair WhatsApp to get started.");
    const connected = entry.status === "connected" && Boolean(entry.sock?.user) && (entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1);
    await say(chatId, `WhatsApp: ${connected ? "CONNECTED" : String(entry.status || "NOT CONNECTED")}\nSession: ${entry.id}\nAccount: ${entry.sock?.user?.id || "Not linked"}\nPrefix: !`, { reply_markup: menuKeyboard() });
  }

  async function handleGroups(chatId, userId) {
    const entry = getSession(sessionIdFor(userId));
    if (entry?.status !== "connected" || !entry?.sock?.user || !(entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1)) return say(chatId, "WhatsApp is not connected. Use /pair to create a fresh link.");
    try {
      const groups = Object.values(await entry.sock.groupFetchAllParticipating() || {});
      const rows = groups.slice(0, 45).map((group) => [
        { text: (group.subject || "Unnamed group").slice(0, 32) + " · " + (group.participants?.length || 0), callback_data: "ginfo:" + group.id },
        { text: "Admins", callback_data: "gadmins:" + group.id },
      ]);
      return say(chatId, "YOUR WHATSAPP GROUPS · " + groups.length + "\nChoose a group to inspect it or view its admins. Showing up to 45 groups.", {
        reply_markup: { inline_keyboard: rows.length ? rows : [[{ text: "No groups found", callback_data: "noop" }]] },
      });
    } catch (error) {
      return say(chatId, "Couldn't load groups: " + error.message);
    }
  }

  async function handleCallback(query) {
    const userId = query.from?.id;
    const chatId = query.message?.chat?.id;
    const data = query.data;
    if (!userId || !chatId) return;
    if (query.message?.chat?.type !== "private") return say(chatId, "Use the bot in a private chat.");
    if (!isOwner(userId)) {
      if (data === "billing:subscribe") {
        pending.set(String(userId), { type: "subscribe_email", expires: Date.now() + 10 * 60_000 });
        return say(chatId, "Enter the email address you want to use for your secure Paystack payment.");
      }
      if (data === "billing:status") {
        try {
          const status = await getTelegramBillingStatus(userId);
          return say(chatId, status.active
            ? "MEMBERSHIP ACTIVE · Until " + new Date(status.expiresAt).toLocaleString()
            : "MEMBERSHIP NOT ACTIVE · Use /subscribe to purchase 30 days of access.");
        } catch { return say(chatId, "Membership status is temporarily unavailable."); }
      }
      let status;
      try { status = await getTelegramBillingStatus(userId); }
      catch { return say(chatId, "Subscription services are temporarily unavailable."); }
      if (!status.active) return say(chatId, "Activate your VOID SPAM membership with /subscribe before using these controls.");
    }

    if (data.startsWith("nav:")) return handleAppNavigation(query);
    if (data === "app:home") return renderAppScreen(chatId, userId, "home", query.message?.message_id || null, true);
    if (data === "confirm_session_switch") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_session_switch" || task.expires < Date.now()) {
        pending.delete(String(userId));
        return say(chatId, "That session switch confirmation expired. Open Sessions and try again.");
      }
      const owned = ownedSessions(userId).find((row) => sectionLabel(row.id, userId) === task.section);
      if (!owned && !task.createIfMissing) {
        pending.delete(String(userId));
        return say(chatId, "That WhatsApp session is no longer available. Refresh Sessions.");
      }
      pending.delete(String(userId));
      activeSections.set(String(userId), task.section === "main" ? "main" : task.section);
      await persistJoinState().catch((error) => console.error("[SESSION STATE SAVE]", error?.message || error));
      return renderAppScreen(chatId, userId, "sessions", query.message?.message_id || null, false);
    }
    if (data === "dashboard") return handleDashboard(chatId, userId);
    if (data === "audience") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/audience" });
    if (data === "templates") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/templates" });
    if (data === "analytics") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/analytics" });
    if (data === "scheduled") return runCampaignRoute("/campaign/scheduled", chatId, userId);
    if (data === "sessions") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/sessions" });
    if (data === "sessions:pair") return handlePair(chatId, userId);
    if (data === "sessions:logout") {
      const sid = sessionIdFor(userId);
      if (!getSession(sid)) return say(chatId, "The selected session has no saved WhatsApp connection.");
      return say(chatId, "LOG OUT OF SELECTED SESSION?\n\nSession: " + sectionLabel(sid, userId) + "\n\nThis disconnects WhatsApp and removes its local credentials. You will need to pair this session again. Other sessions will remain untouched.", {
        reply_markup: { inline_keyboard: [[{ text: "Confirm logout", callback_data: "sessions:logout:confirm" }, { text: "Cancel", callback_data: "cancel" }]] }
      });
    }
    if (data === "sessions:logout:confirm") {
      const sid = sessionIdFor(userId);
      if (typeof logoutSession !== "function") return say(chatId, "Session logout is temporarily unavailable.");
      try {
        await logoutSession(sid);
        return renderAppScreen(chatId, userId, "sessions", query.message?.message_id || null, false);
      } catch (error) {
        return say(chatId, "Could not log out this session: " + String(error?.message || error).slice(0, 220));
      }
    }
    if (data === "sessions:new") {
      pending.set(String(userId), { type: "new_section", expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Name your new WhatsApp session (2–20 letters, numbers, _ or -). I'll switch to it and let you pair it without changing your other sessions.");
    }
    if (data === "vault") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/vault" });
    if (data.startsWith("vault:page:")) return showCommunityVault(chatId, userId, Number(data.slice("vault:page:".length)) || 0);
    if (data === "vault:search") {
      pending.set(String(userId), { type: "community_vault_search", expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Send a search term (invite code, label or category).");
    }
    if (data.startsWith("vault:toggle:")) {
      const code = data.slice("vault:toggle:".length);
      const selected = communityVaultSelections.get(String(userId)) || new Set();
      if (selected.has(code)) selected.delete(code);
      else if (selected.size < MAX_JOIN_BATCH) selected.add(code);
      else return say(chatId, "You can select up to " + MAX_JOIN_BATCH + " links per Join Manager batch.");
      communityVaultSelections.set(String(userId), selected);
      return showCommunityVault(chatId, userId);
    }
    if (data === "vault:submit") return submitCommunityVaultSelection(chatId, userId);
    if (data === "vault:clear") { communityVaultSelections.delete(String(userId)); return showCommunityVault(chatId, userId); }
    if (data === "pair") return handlePair(chatId, userId);
    if (data === "reconnect" || data === "sessions:reconnect") return handleReconnect(chatId, userId);
    if (data === "statuspost") return handleStatusPost(chatId, userId);
    if (data === "groupstatus") return handleGroupStatus(chatId, userId);
    if (data === "groupstatusall") return handleGroupStatusAll(chatId, userId);
    if (data === "message") return handleDirectMessage(chatId, userId);
    if (data.startsWith("read:")) {
      const token = data.slice(5);
      const target = replyTargets.get(token);
      if (!target || target.userId !== String(userId) || !target.messageKey) return say(chatId, "This inbox message can no longer be marked read.");
      const entry = getSession(target.sessionId);
      if (!entry?.sock?.user) return say(chatId, "The WhatsApp session that received this message is offline.");
      try {
        await entry.sock.readMessages([target.messageKey]);
        return say(chatId, "✓ Message marked as read in WhatsApp.");
      } catch (error) {
        return say(chatId, "Could not mark this message as read: " + String(error?.message || error).slice(0, 180));
      }
    }
    if (data.startsWith("savecontact:")) {
      const token = data.slice(12);
      const target = replyTargets.get(token);
      if (!target || target.userId !== String(userId)) return say(chatId, "This inbox action expired.");
      const phone = target.jid.split("@")[0];
      pending.set(String(userId), { type: "contact_name", sessionId: target.sessionId, phone, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "What name should I save for +" + phone + "? Send the contact name here.");
    }
    if (data.startsWith("ginfo:")) {
      const groupJid = data.slice(6);
      if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) return say(chatId, "Invalid group selection.");
      return runWhatsAppCommand(chatId, userId, "ginfo " + groupJid);
    }
    if (data.startsWith("gadmins:")) {
      const groupJid = data.slice(8);
      if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) return say(chatId, "Invalid group selection.");
      return runWhatsAppCommand(chatId, userId, "admins " + groupJid);
    }
    if (data === "noop") return;
    if (data.startsWith("chat:")) {
      const token = data.slice(5);
      const target = replyTargets.get(token);
      if (!target || target.userId !== String(userId)) return say(chatId, "This conversation action expired.");
      pending.set(String(userId), { type: "dm_content", sessionId: target.sessionId, jid: target.jid, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Conversation opened with " + target.jid + ". Send a message when ready.");
    }
    if (data === "inbox_on") {
      inboxEnabled.add(String(userId));
      return say(chatId, "Private WhatsApp inbox forwarding is ON. Only one-to-one messages are forwarded.");
    }
    if (data === "inbox_off") {
      inboxEnabled.delete(String(userId));
      return say(chatId, "Private WhatsApp inbox forwarding is OFF.");
    }
    if (data.startsWith("reply:")) {
      const token = data.slice(6);
      const target = replyTargets.get(token);
      if (!target || target.userId !== String(userId)) return say(chatId, "This reply action expired. Use /message to start a new message.");
      replyTargets.delete(token);
      if (!getSession(target.sessionId)?.sock?.user) return say(chatId, "The WhatsApp section that received this message is offline.");
      pending.set(String(userId), { type: "dm_content", sessionId: target.sessionId, jid: target.jid, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "Replying to " + target.jid + " from section " + sectionLabel(target.sessionId, userId) + ". Send your message text.");
    }
    if (data === "status") return handleStatus(chatId, userId);
    if (data === "groups") return handleGroups(chatId, userId);
    if (data === "join") return handleJoin(chatId, userId);
    if (data === "joinstatus") return handleJoinStatus(chatId, userId);
    if (data === "join:start") return handleJoin(chatId, userId);
    if (data === "pause_join") {
      const job = joinJobs.get(String(userId));
      if (!job || job.status !== "running") return say(chatId, "There is no running join operation to pause.");
      job.status = "paused";
      job.current = "Paused safely between invite attempts";
      await updateJoinProgress(chatId, job, false);
      return;
    }
    if (data === "resume_join") {
      const job = joinJobs.get(String(userId));
      if (!job || job.status !== "paused") return say(chatId, "There is no paused join operation to resume.");
      job.status = "running";
      job.current = "Resuming invite queue";
      await updateJoinProgress(chatId, job, false);
      return;
    }
    if (data === "cancel_join") {
      const job = joinJobs.get(String(userId));
      if (!job || !["running", "paused"].includes(job.status)) return say(chatId, "There is no active join operation to stop.");
      job.cancelled = true;
      job.current = "Cancellation requested";
      await updateJoinProgress(chatId, job, false);
      return;
    }
    if (data === "broadcast:start") return handleCampaign(chatId, userId);
    if (data === "broadcast:status") return runCampaignRoute("/campaign/status", chatId, userId);
    if (data === "broadcast:scheduled") return runCampaignRoute("/campaign/scheduled", chatId, userId);
    if (data === "broadcast:pause") {
      await runCampaignRoute("/campaign/pause", chatId, userId);
      return renderAppScreen(chatId, userId, "broadcast", query.message?.message_id || null, false);
    }
    if (data === "broadcast:resume") {
      await runCampaignRoute("/campaign/resume", chatId, userId);
      return renderAppScreen(chatId, userId, "broadcast", query.message?.message_id || null, false);
    }
    if (data === "broadcast:stop") {
      await runCampaignRoute("/campaign/stop", chatId, userId);
      return renderAppScreen(chatId, userId, "broadcast", query.message?.message_id || null, false);
    }
    if (data === "campaign") return handleCampaign(chatId, userId);
    if (data === "help") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/help" });
    if (data === "expansion") {
      const ids = new Set(["advanced-control-centre", "campaign-intelligence", "ai-assistant", "group-intelligence", "automation-studio", "media-studio", "security-intelligence"]);
      const rows = engine.uniqueCommands().filter((command) => ids.has(command.pluginId));
      const body = rows.map((command) => `• !${command.name} — ${command.desc}`).join("\n");
      return say(chatId, `🧠 *SEVEN-AREA EXPANSION*\n\n${body}\n\nRun these commands in the WhatsApp chat. Owner-only controls require BOT_OWNER_JIDS.`, { reply_markup: menuKeyboard() });
    }
    if (data === "commands") return listWhatsAppCommands(chatId);
    if (data === "cancel") {
      pending.delete(String(userId));
      return say(chatId, "Cancelled.", { reply_markup: menuKeyboard() });
    }
    if (["confirm_status", "confirm_group_status", "confirm_group_status_all", "confirm_dm"].includes(data)) {
      const task = pending.get(String(userId));
      const expectedType = data === "confirm_status" ? "confirm_status" : data === "confirm_group_status" ? "confirm_group_status" : data === "confirm_group_status_all" ? "confirm_group_status_all" : "confirm_dm";
      if (!task || task.type !== expectedType || task.expires < Date.now()) return say(chatId, "This confirmation expired. Start the action again.");
      pending.delete(String(userId));
      const route = data === "confirm_status" ? "/status/publish" : data === "confirm_group_status" ? "/group/status" : data === "confirm_group_status_all" ? "/blast/start" : "/message/send";
      const payload = data === "confirm_dm"
        ? { jid: task.jid, text: task.text }
        : data === "confirm_group_status_all"
          ? { mode: "gstatus", targets: task.targets, text: task.text, mediaBase64: task.mediaBase64, mediaType: task.mediaType, caption: task.text, delayMs: 5000 }
          : { text: task.text, mediaBase64: task.mediaBase64, mediaType: task.mediaType, ...(data === "confirm_group_status" ? { groupJid: task.groupJid } : {}) };
      try {
        const result = await campaignRoute(route, payload, { sessionId: task.sessionId, createOrGetSession });
        if (data === "confirm_group_status_all" && result?.jobId) {
          const rows = groupStatusJobs.get(String(userId)) || [];
          groupStatusJobs.set(String(userId), [result.jobId, ...rows.filter((id) => id !== result.jobId)].slice(0, 10));
        }
        return say(chatId, data === "confirm_status"
          ? "WhatsApp Status published successfully. Message ID: " + (result.messageId || "accepted")
          : data === "confirm_group_status"
            ? "Group status published successfully. Message ID: " + (result.messageId || "accepted")
            : data === "confirm_group_status_all"
              ? "Group Status job started for " + result.total + " selected groups. Job ID: " + result.jobId + ". Use /gstatusjobs to monitor progress."
              : "Message sent to " + task.jid + ". Message ID: " + (result.messageId || "accepted"), { reply_markup: menuKeyboard() });
      } catch (error) {
        return say(chatId, "Action failed: " + String(error.message || error).slice(0, 350), { reply_markup: menuKeyboard() });
      }
    }
    if (data === "confirm_schedule") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_schedule" || task.expires < Date.now()) return say(chatId, "This schedule confirmation expired. Start again with /schedule.");
      pending.delete(String(userId));
      const entry = getSession(task.sessionId);
      if (!entry?.sock?.user) return say(chatId, "Your WhatsApp session is no longer connected. Pair again.");
      return runCampaignRoute("/campaign/schedule", chatId, userId, {
        targets: task.targets,
        text: task.text,
        scheduleInMs: task.scheduleInMs,
        repeatEveryDays: task.repeatEveryDays || 0,
        ...(campaignSettings.get(String(userId)) || { minDelayMs: 4000, maxDelayMs: 8000 }),
      }, task.sessionId);
    }
    if (data === "confirm_campaign") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_campaign" || task.expires < Date.now()) return say(chatId, "This campaign confirmation expired. Start again with /campaign.");
      pending.delete(String(userId));
      const entry = getSession(task.sessionId);
      if (!entry?.sock?.user) return say(chatId, "Your WhatsApp session is no longer connected. Pair again.");
      return runCampaignRoute("/campaign/enqueue", chatId, userId, {
        targets: task.targets,
        text: task.text,
        audienceTag: task.audienceTag || undefined,
        cooldownDays: 7,
        mediaBase64: task.mediaBase64,
        mediaType: task.mediaType,
        ...(campaignSettings.get(String(userId)) || { minDelayMs: 4000, maxDelayMs: 8000 }),
      }, task.sessionId);
    }
    if (["join:delay", "join:minimum", "join:maximum", "join:region", "join:keywords"].includes(data)) {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      const setting = data === "join:delay" ? "delayMs" : data === "join:minimum" ? "minMembers" : data === "join:maximum" ? "maxMembers" : data === "join:keywords" ? "groupKeywords" : "regionKeywords";
      pending.set(String(userId), { type: "join_setting", setting, expires: Date.now() + 5 * 60_000 });
      return say(chatId, setting === "delayMs"
        ? "Send your custom delay in seconds. Minimum 5, maximum 120. Example: 8"
        : setting === "minMembers"
          ? "Send the minimum group size (100–1,000)."
          : setting === "maxMembers"
            ? "Send the maximum group size (1,000–100,000). It must be greater than your minimum."
            : setting === "groupKeywords"
              ? "Send group-name/description keywords separated by commas. A matching keyword must appear in the invite metadata."
              : "Send country/region keywords separated by commas, e.g. Nigeria, Nigerian, NG or Korea, Korean. This is a best-effort text match, not verified group location.");
    }
    if (data === "join:smart") {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      draft.smartJoin = !draft.smartJoin;
      draft.preflight = null;
      draft.preflightComplete = false;
      pending.set(String(userId), draft);
      return showJoinDraft(chatId, userId, draft);
    }
    if (data === "join:exclude-joined") {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      draft.excludeJoined = !draft.excludeJoined;
      draft.preflight = null;
      draft.preflightComplete = false;
      return showJoinDraft(chatId, userId, draft);
    }
    if (data === "join:keywords-clear") {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      draft.groupKeywords = [];
      draft.preflight = null;
      draft.preflightComplete = false;
      return showJoinDraft(chatId, userId, draft);
    }
    if (data === "join:region-clear") {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      draft.regionKeywords = [];
      draft.preflight = null;
      draft.preflightComplete = false;
      return showJoinDraft(chatId, userId, draft);
    }
    if (data === "join:queue-list") return showJoinQueue(chatId, userId);
    if (data === "join:analyze") {
      const draft = joinDrafts.get(String(userId));
      if (!draft) return say(chatId, "Join setup expired. Start again.");
      return analyzeJoinDraft(chatId, userId, draft);
    }
    if (data === "join:recover") {
      const interrupted = joinJobs.get(String(userId));
      if (!interrupted || !["interrupted", "checkpoint_failed"].includes(interrupted.status)) return say(chatId, "There is no interrupted join job to recover.");
      const queue = joinQueues.get(String(userId)) || [];
      if (queue.length >= 20) return say(chatId, "Your join queue is full. Remove a waiting job before recovering this one.");
      interrupted.status = "queued";
      interrupted.startedAt = null;
      interrupted.finishedAt = null;
      interrupted.current = "Recovered after restart. A group may already have been joined immediately before the restart; WhatsApp will decide whether each invite is still joinable.";
      joinJobs.delete(String(userId));
      queue.unshift(interrupted);
      joinQueues.set(String(userId), queue);
      await persistJoinState().catch((error) => console.error("[JOIN STATE SAVE]", error?.message || error));
      const activeNow = joinJobs.get(String(userId));
      if (!["running", "paused"].includes(activeNow?.status)) await startNextJoinJob(String(userId));
      return showJoinQueue(chatId, userId);
    }
    if (data.startsWith("join:remove:")) {
      const jobId = data.slice("join:remove:".length);
      const queue = joinQueues.get(String(userId)) || [];
      const index = queue.findIndex((item) => item.id === jobId);
      if (index < 0) return say(chatId, "That queued job is no longer available.");
      queue[index].status = "cancelled";
      queue.splice(index, 1);
      await persistJoinState().catch((error) => console.error("[JOIN STATE SAVE]", error?.message || error));
      await say(chatId, "Queued job removed. The active job was not affected.");
      return showJoinQueue(chatId, userId);
    }
    if (data === "confirm_join") {
      const task = joinDrafts.get(String(userId));
      if (!task || task.expires < Date.now()) return say(chatId, "This join setup expired. Start again.");
      pending.delete(String(userId));
      joinDrafts.delete(String(userId));
      if (!getSession(task.sessionId)?.sock?.user) return say(chatId, "Your WhatsApp session is no longer connected. Pair again.");
      if (!task.preflightComplete || !task.preflight) return analyzeJoinDraft(chatId, userId, task);
      const job = { id: "join_" + userId + "_" + Date.now(), userId: String(userId), chatId, sessionId: task.sessionId, status: "queued", cancelled: false, links: [...task.links], total: Number(task.receivedCount || task.links.length), joined: 0, failed: 0, skipped: 0, startedAt: null, current: "", delayMs: task.delayMs, smartJoin: task.smartJoin, minMembers: task.minMembers, maxMembers: task.maxMembers || 100000, regionKeywords: [...(task.regionKeywords || [])], groupKeywords: [...(task.groupKeywords || [])], excludeJoined: task.excludeJoined !== false, preflight: task.preflight, preflightComplete: true, createdAt: Date.now(), progressMessageId: null };
      const active = joinJobs.get(String(userId));
      if (["running", "paused", "interrupted"].includes(active?.status)) {
        const queue = joinQueues.get(String(userId)) || [];
        if (queue.length >= 20) return say(chatId, "Your join queue is full (20 waiting jobs). Wait for one to start or remove a queued job.");
        queue.push(job);
        joinQueues.set(String(userId), queue);
        await persistJoinState().catch((error) => console.error("[JOIN STATE SAVE]", error?.message || error));
        return say(chatId, "📥 ADDED TO JOIN QUEUE\n\nPosition: " + queue.length + "\nInvites: " + job.total + "\nDelay: " + (job.delayMs / 1000) + "s\nSmart Join: " + (job.smartJoin ? "ON · minimum " + job.minMembers : "OFF") + "\n\nIt will start automatically when the current job finishes.", { reply_markup: { inline_keyboard: [[{ text: "📋 View queue", callback_data: "join:queue-list" }, { text: "📈 Monitor", callback_data: "nav:join-monitor" }]] } });
      }
      await startJoinJob(job);
      return;
    }
    if (data === "logout") {
      const sid = sessionIdFor(userId);
      const entry = getSession(sid);
      if (!entry) return say(chatId, "No session to disconnect.");
      pending.set(String(userId), { type: "confirm_logout", sessionId: sid, expires: Date.now() + 60_000 });
      return say(chatId, "Disconnect your WhatsApp session and delete its local credentials?", {
        reply_markup: { inline_keyboard: [[{ text: "Yes, disconnect", callback_data: "confirm_logout" }, { text: "Cancel", callback_data: "cancel" }]] },
      });
    }
    if (data === "confirm_logout") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_logout" || task.expires < Date.now()) return say(chatId, "This confirmation expired.");
      pending.delete(String(userId));
      const entry = getSession(task.sessionId);
      try { await entry?.sock?.logout?.(); } catch {}
      if (entry?.authDir) {
        const fs = await import("node:fs/promises");
        await fs.rm(entry.authDir, { recursive: true, force: true });
      }
      return say(chatId, "WhatsApp session disconnected and local credentials removed.", { reply_markup: menuKeyboard() });
    }
    // Every visible inline button must produce a useful response, even if an old
    // Telegram message contains a callback from a menu version no longer active.
    return say(chatId, "That control is no longer available. I've refreshed the control centre below.", { reply_markup: menuKeyboard() });
  }

  async function poll() {
    while (!stopped) {
      const pollController = new AbortController();
      activePollController = pollController;
      try {
        const updates = await api(
          "getUpdates",
          { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
          { signal: AbortSignal.any([pollController.signal, AbortSignal.timeout(35000)]) }
        );
        for (const update of updates || []) {
          offset = update.update_id + 1;
          if (update.callback_query) {
            // Acknowledge button taps immediately; Telegram expires callback queries quickly.
            api("answerCallbackQuery", { callback_query_id: update.callback_query.id })
              .catch((error) => console.warn("[TELEGRAM CALLBACK ACK]", error?.message || error));
          }
          const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
          const queueKey = String(chatId ?? `update_${update.update_id}`);
          const previous = updateQueues.get(queueKey) || Promise.resolve();
          const task = previous.catch(() => {}).then(async () => {
            try {
              if (update.message) await processText(update.message);
              if (update.callback_query) await handleCallback(update.callback_query);
            } catch (error) {
              if (chatId) await say(chatId, `Action failed: ${error.message}`).catch(() => {});
              console.error("[TELEGRAM]", error?.message || error);
            }
          });
          updateQueues.set(queueKey, task);
          task.finally(() => {
            if (updateQueues.get(queueKey) === task) updateQueues.delete(queueKey);
          });
        }
      } catch (error) {
        if (stopped || stopController.signal.aborted) break;
        const message = String(error?.message || error);
        if (/conflict|terminated by other getUpdates request/i.test(message)) {
          console.warn("[TELEGRAM POLL] Another instance currently owns polling; retrying after a 12-second handover window.");
          await sleep(12000, undefined, { signal: stopController.signal }).catch(() => {});
        } else {
          console.error("[TELEGRAM POLL]", message);
          await sleep(3000, undefined, { signal: stopController.signal }).catch(() => {});
        }
      } finally {
        if (activePollController === pollController) activePollController = null;
      }
    }
    console.log("[TELEGRAM] Polling stopped cleanly.");
  }

  async function initializeTelegram() {
    let attempt = 0;
    while (!stopped) {
      try {
        await api("deleteWebhook", { drop_pending_updates: false });
        break;
      } catch (error) {
        attempt++;
        const delay = Math.min(30000, 1000 * (2 ** Math.min(attempt - 1, 5)));
        console.error("[TELEGRAM INIT] Telegram API unavailable; retrying in " + delay + "ms:", error?.message || error);
        await sleep(delay, undefined, { signal: stopController.signal }).catch(() => {});
      }
    }
    if (stopped) return;
    await loadReminders();
    await restoreJoinState().catch((error) => console.error("[JOIN STATE RESTORE]", error?.message || error));
    reminderTimer = setInterval(() => { void deliverDueReminders(); }, 15000);
    stateCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, task] of pending) if (!task || Number(task.expires) <= now) pending.delete(key);
      for (const [key, timestamp] of lastAction) if (now - timestamp > 60 * 60 * 1000) lastAction.delete(key);
      let joinStateChanged = false;
      for (const [key, job] of joinJobs) if (job.finishedAt && now - job.finishedAt > 60 * 60 * 1000) { joinJobs.delete(key); joinStateChanged = true; }
      if (joinStateChanged) void persistJoinState().catch((error) => console.error("[JOIN STATE SAVE]", error?.message || error));
    }, 60_000);
    stateCleanupTimer.unref?.();
    reminderTimer.unref?.();
    await registerTelegramMenu().catch((error) => {
      console.error("[TELEGRAM MENU] Could not register Telegram commands:", error?.message || error);
    });
    if (stopped) return;
    console.log("[TELEGRAM] Control centre polling started.");
    poll().catch((error) => console.error("[TELEGRAM]", error?.message || error));
  }

  initializeTelegram().catch((error) => {
    if (!stopped) console.error("[TELEGRAM INIT]", error?.message || error);
  });

  async function runDashboardCommand(rawText, mediaInput = null) {
    const userId = [...ownerIds].find((id) => /^\d+$/.test(id));
    if (!userId || !isOwner(userId)) throw new Error("Configure TELEGRAM_OWNER_IDS with the owner's numeric Telegram ID before using Telegram controls in the web app.");
    const text = String(rawText || "").trim();
    if (!text || text.length > 4000) throw new Error("Enter a Telegram bot command or reply up to 4,000 characters.");
    const dashboardMedia = mediaInput && typeof mediaInput.base64 === "string"
      ? { base64: mediaInput.base64, mediaType: mediaInput.mediaType }
      : undefined;
    const context = { userId, messages: dashboardMessageQueue };
    await dashboardContext.run(context, async () => {
      await processText({
        chat: { id: Number(userId), type: "private" },
        from: { id: Number(userId), is_bot: false, first_name: "VOID SPAM owner" },
        text,
        ...(dashboardMedia ? { dashboardMedia } : {}),
      });
    });
    return { ok: true, messages: dashboardMessageQueue.splice(0) };
  }

  async function runDashboardAction(rawData) {
    const userId = [...ownerIds].find((id) => /^\d+$/.test(id));
    if (!userId || !isOwner(userId)) throw new Error("Configure TELEGRAM_OWNER_IDS with the owner's numeric Telegram ID before using Telegram controls in the web app.");
    const data = String(rawData || "").trim();
    if (!data || data.length > 64) throw new Error("Invalid Telegram control action.");
    const context = { userId, messages: dashboardMessageQueue };
    await dashboardContext.run(context, async () => {
      await handleCallback({
        id: "dashboard_" + Date.now(),
        from: { id: Number(userId), is_bot: false },
        message: { message_id: 1, chat: { id: Number(userId), type: "private" } },
        data,
      });
    });
    return { ok: true, messages: dashboardMessageQueue.splice(0) };
  }

  function drainDashboardMessages() {
    const userId = [...ownerIds].find((id) => /^\d+$/.test(id));
    if (!userId || !isOwner(userId)) throw new Error("Telegram dashboard access is not configured.");
    return { ok: true, messages: dashboardMessageQueue.splice(0) };
  }

  return {
    notifyConnection,
    notifyIncomingMessage,
    runDashboardCommand,
    runDashboardAction,
    drainDashboardMessages,
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (reminderTimer) clearInterval(reminderTimer);
      if (stateCleanupTimer) clearInterval(stateCleanupTimer);
      stopController.abort(new Error("Telegram controller stopping"));
      activePollController?.abort(new Error("Telegram long poll cancelled for shutdown"));
    },
  };
}
