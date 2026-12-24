import { setTimeout as sleep } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createTelegramApi } from "./telegramApi.js";
import { addVaultLinks, listVaultLinks, addCommunityVaultLinks, listCommunityVaultLinks, getCommunityVaultLinksByCodes } from "./linkVault.js";
import { BRAND_NAME, styleInlineKeyboard, styleTelegramText } from "./telegramPresentation.js";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";
import { getCampaignSnapshot } from "./promoBridge.js";
import { fetchLinkPreview } from "./linkPreview.js";

const MAX_JOIN_BATCH = 200;
const JOIN_DELAY_MS = 4000;

export function startTelegramController({ requestPairingForSession, reconnectSession, createOrGetSession, getSession, logoutSession, listStoredSessions = async () => [], sessions, engine, campaignRoute }) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) {
    console.warn("[TELEGRAM] TELEGRAM_BOT_TOKEN is not set; Telegram controller is disabled.");
    return;
  }

  const ownerIds = new Set([
    "8337841252",
    "7403054947",
    ...String(process.env.TELEGRAM_OWNER_IDS || "").split(",").map((v) => v.trim()).filter(Boolean),
  ]);
  const OWNER_COMMANDS = [
    { command: "owner", description: "Owner administration and session control" },
  ];
  const OWNER_BAN_KEY = "void_spam:telegram_banned_users";
  const bannedUsers = new Set();
  const ownerSelectedSessions = new Map();
  const ownerStateReady = (async () => {
    if (!isDurableStateConfigured()) return;
    const rows = await readDurableState(OWNER_BAN_KEY, []);
    for (const id of Array.isArray(rows) ? rows : []) if (/^\d{5,20}$/.test(String(id))) bannedUsers.add(String(id));
  })().catch((error) => console.error("[OWNER STATE RESTORE]", error?.message || error));
  const NEXORA_CHANNEL_URL = "https://whatsapp.com/channel/0029VbC5DvtFy72746sE6g2J";
  const VOID_COMMUNITY_URL = "https://chat.whatsapp.com/JdqogM75N1F88tlYsMpigZ";
  const PRE_PAIR_COMMANDS = [
    { command: "start", description: "Welcome and get started" },
    { command: "community", description: "Join the VOID community" },
    { command: "nexora", description: "Follow the Nexora WhatsApp channel" },
    { command: "pair", description: "Link your WhatsApp account" },
    { command: "continue", description: "Continue after joining or reviewing the community links" },
    { command: "features", description: "Preview locked VOID SPAM features" },
    { command: "status", description: "Check WhatsApp pairing" },
  ];
  const PAIRED_COMMANDS = [
    ...PRE_PAIR_COMMANDS,
    { command: "app", description: "Open the control centre" },
    { command: "ping", description: "Check bot response speed" },
    { command: "dashboard", description: "Live sessions and system overview" },
    { command: "commands", description: "Browse WhatsApp commands" },
    { command: "botcommands", description: "Browse VOID SPAM command intelligence" },
    { command: "grouptarget", description: "Advanced group targeting studio" },
    { command: "creative", description: "Media and creative studio" },
    { command: "analytics", description: "Broadcast analytics and reports" },
    { command: "gcschedule", description: "Schedule Gcast to joined groups" },
    { command: "statusschedule", description: "Schedule WhatsApp status" },
    { command: "groupstatusschedule", description: "Schedule group status" },
    { command: "statusschedules", description: "Review scheduled status jobs" },
    { command: "statusschedulecancel", description: "Cancel a scheduled status job" },
    { command: "multilink", description: "Broadcast multiple link cards" },
    { command: "gcast", description: "Standard group broadcast" },
    { command: "gstatus", description: "Standard group status" },
    { command: "campaign", description: "Prepare a recipient campaign" },
    { command: "schedule", description: "Schedule a recipient campaign" },
    { command: "cscheduled", description: "View scheduled campaigns" },
    { command: "ccancel", description: "Cancel a scheduled campaign" },
    { command: "cretry", description: "Retry failed campaign recipients" },
    { command: "chistory", description: "View campaign history" },
    { command: "cstatus", description: "View campaign progress" },
    { command: "jobs", description: "View active broadcast jobs" },
    { command: "cpause", description: "Pause active campaign" },
    { command: "cresume", description: "Resume paused campaign" },
    { command: "cstop", description: "Stop active campaign" },
    { command: "delay", description: "Set broadcast delivery pacing" },
    { command: "statuspost", description: "Publish WhatsApp status" },
    { command: "groupstatus", description: "Publish group status" },
    { command: "groups", description: "Browse joined WhatsApp groups" },
    { command: "groupsearch", description: "Search joined groups" },
    { command: "groupinfo", description: "Inspect group details" },
    { command: "groupadmins", description: "List group admins" },
    { command: "join", description: "Join invited WhatsApp groups" },
    { command: "joinstatus", description: "Monitor group join jobs" },
    { command: "canceljoin", description: "Cancel a group join job" },
    { command: "sessions", description: "Manage your linked WhatsApp sessions" },
    { command: "section", description: "Switch WhatsApp session section" },
    { command: "pair", description: "Pair another WhatsApp session" },
    { command: "reconnect", description: "Reconnect WhatsApp" },
    { command: "message", description: "Send a private WhatsApp message" },
    { command: "inbox", description: "Toggle private message forwarding" },
    { command: "templates", description: "Browse saved creatives" },
    { command: "templateadd", description: "Save a creative template" },
    { command: "templateuse", description: "Load a creative template" },
    { command: "templatedelete", description: "Delete a creative template" },
    { command: "audience", description: "View consent-managed audiences" },
    { command: "audienceadd", description: "Import consented contacts" },
    { command: "audienceschedule", description: "Schedule a consent-managed audience" },
    { command: "optout", description: "Suppress a recipient" },
    { command: "optin", description: "Record renewed recipient consent" },
    { command: "optouts", description: "View suppressed recipients" },
    { command: "contacts", description: "Browse saved contacts" },
    { command: "contactadd", description: "Save a contact" },
    { command: "contactsearch", description: "Search saved contacts" },
    { command: "contactdelete", description: "Delete a saved contact" },
    { command: "replies", description: "Browse saved message replies" },
    { command: "replyadd", description: "Save a reusable reply" },
    { command: "replyuse", description: "Use a saved reply" },
    { command: "replydelete", description: "Delete a saved reply" },
    { command: "remind", description: "Create a reminder" },
    { command: "reminders", description: "View reminders" },
    { command: "remindcancel", description: "Cancel a reminder" },
    { command: "vault", description: "Browse the VOID community vault" },
    { command: "myvault", description: "Browse your private invite links" },
    { command: "link", description: "Save a private group invite link" },
    { command: "wa", description: "Run a WhatsApp command from Telegram" },
    { command: "help", description: "Show help" },
  ];
  const groupTargetDrafts = new Map();
  const communityAcknowledged = new Set();
  const scheduledStatusJobs = new Map();
  const STATUS_SCHEDULE_KEY = "void-spam-status-schedules-v1";
  let statusScheduleTimer = null;

  function isWhatsAppConnected(userId) {
    const entry = getSession(sessionIdFor(userId));
    return Boolean(entry?.status === "connected" && entry?.sock?.user &&
      (entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1));
  }

  async function syncUserMenu(userId) {
    const commands = isWhatsAppConnected(userId)
      ? [...PAIRED_COMMANDS, ...(isOwner(userId) ? OWNER_COMMANDS : [])]
      : [...PRE_PAIR_COMMANDS, ...(isOwner(userId) ? OWNER_COMMANDS : [])];
    await api("setMyCommands", { commands, scope: { type: "chat", chat_id: Number(userId) } }).catch(() => {});
  }

  async function showWelcome(chatId) {
    const keyboard = { inline_keyboard: [
      [{ text: "📣 Follow Nexora Channel", url: NEXORA_CHANNEL_URL }],
      [{ text: "👥 Join VOID Community", url: VOID_COMMUNITY_URL }],
      [{ text: "✓ I've joined · Continue", callback_data: "onboard:continue" }],
    ] };
    return say(chatId, "✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼\\nVOID SPAM · CONTROL CENTRE\\n\\nWelcome. First, follow the Nexora WhatsApp channel for product updates and join the main VOID community. When you're done, tap I've joined · Continue to move to WhatsApp setup.\\n\\nMembership is self-confirmed because WhatsApp invite membership cannot be checked by the bot.", { reply_markup: keyboard });
  }

  async function showPairCard(chatId) {
    return say(chatId, "✞ VOID SPAM · WHATSAPP SETUP\\n\\nConnect your WhatsApp account to unlock the full control centre. Your pairing code will be generated securely and shown only in this private chat.", {
      reply_markup: { inline_keyboard: [[{ text: "🔗 Pair WhatsApp", callback_data: "pair" }]] }
    });
  }

  async function persistStatusSchedules() {
    if (!isDurableStateConfigured()) return false;
    await writeDurableState(STATUS_SCHEDULE_KEY, [...scheduledStatusJobs.values()].filter((job) => job.status === "scheduled"));
    return true;
  }

  async function restoreStatusSchedules() {
    if (!isDurableStateConfigured()) return;
    const rows = await readDurableState(STATUS_SCHEDULE_KEY, []);
    for (const job of Array.isArray(rows) ? rows : []) {
      if (!job?.id || !job.userId || !job.sessionId || !job.text || !Number.isFinite(job.dueAt) || job.status !== "scheduled") continue;
      scheduledStatusJobs.set(job.id, job);
    }
  }

  let statusScheduleBusy = false;
  async function runDueStatusSchedules() {
    if (statusScheduleBusy) return;
    statusScheduleBusy = true;
    try {
    for (const job of scheduledStatusJobs.values()) {
      if (job.status !== "scheduled" || job.dueAt > Date.now()) continue;
      job.status = "sending";
      await persistStatusSchedules().catch(() => {});
      try {
        let route = job.groupStatusAll ? "/blast/start" : job.groupJid ? "/group/status" : "/status/publish";
        let payload = { text: job.text, ...(job.groupJid ? { groupJid: job.groupJid } : {}) };
        if (job.groupStatusAll || job.groupJid) {
          const suppression = await campaignRoute("/campaign/optouts", {}, { sessionId: job.sessionId, createOrGetSession });
          const optedOut = new Set(suppression?.targets || []);
          if (job.groupJid && optedOut.has(job.groupJid)) throw new Error("The selected group is on your opt-out list.");
          if (job.groupStatusAll) {
            const entry = getSession(job.sessionId);
            const groups = Object.values(await entry?.sock?.groupFetchAllParticipating?.() || {});
            const targets = groups.map((group) => group.id).filter((jid) => jid?.endsWith("@g.us") && !optedOut.has(jid));
            if (!targets.length) throw new Error("No eligible groups remain after applying your opt-out list.");
            payload = { mode: "gstatus", text: job.text, targets, delayMs: 5000 };
          }
        }
        const result = await campaignRoute(route, payload, { sessionId: job.sessionId, createOrGetSession });
        if (job.groupStatusAll && result?.jobId) {
          let finalJob = null;
          for (let attempt = 0; attempt < 720; attempt++) {
            await sleep(2500);
            const snapshot = await campaignRoute("/job/status", { jobId: result.jobId }, { sessionId: job.sessionId, createOrGetSession }).catch(() => null);
            finalJob = snapshot?.job || finalJob;
            if (["completed", "stopped", "failed"].includes(finalJob?.status)) break;
          }
          if (finalJob?.status === "completed") {
            job.status = "sent";
            job.delivery = { sent: Number(finalJob.sent || 0), failed: Number(finalJob.failed || 0), total: Number(finalJob.total || 0), jobId: result.jobId };
          } else if (finalJob?.status === "stopped" || finalJob?.status === "failed") {
            throw new Error("Group status job ended as " + finalJob.status + " (" + Number(finalJob.sent || 0) + "/" + Number(finalJob.total || 0) + " delivered).");
          } else {
            job.status = "running";
            job.deliveryJobId = result.jobId;
            await persistStatusSchedules().catch(() => {});
            await say(Number(job.userId), "Your scheduled group status is still processing. Track it with /jobs. Job: " + result.jobId);
            continue;
          }
        } else {
          job.status = "sent";
        }
        job.sentAt = new Date().toISOString();
        await say(Number(job.userId), "🗓 Scheduled " + (job.groupStatusAll || job.groupJid ? "group status" : "WhatsApp status") + " published. Job: " + job.id);
      } catch (error) {
        job.status = "failed";
        job.error = String(error?.message || error).slice(0, 220);
        await say(Number(job.userId), "Scheduled status failed: " + job.error);
      }
      await persistStatusSchedules().catch(() => {});
    }
    } finally { statusScheduleBusy = false; }
  }
  const pending = new Map();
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
    const operation = reminderWriteQueue.then(async () => {
      const snapshot = { version: 1, reminders };
      if (isDurableStateConfigured()) {
        try {
          await writeDurableState("telegram-reminders-v1", snapshot);
          return;
        } catch (error) {
          console.error("[TELEGRAM REMINDERS] Durable save failed; using local fallback:", error?.message || error);
        }
      }
      const temp = reminderFile + "." + process.pid + "." + randomUUID() + ".tmp";
      await fs.mkdir(path.dirname(reminderFile), { recursive: true, mode: 0o700 });
      try {
        await fs.writeFile(temp, JSON.stringify(snapshot, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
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
    if (isDurableStateConfigured()) {
      try {
        const saved = await readDurableState("telegram-reminders-v1", null);
        if (saved && saved.version === 1 && Array.isArray(saved.reminders)) {
          reminders = saved.reminders;
          for (const row of reminders) if (row.status === "sending") row.status = "pending";
          await saveReminders();
          console.log("[TELEGRAM REMINDERS] Restored " + reminders.length + " reminder(s) from durable storage.");
          return;
        }
      } catch (error) {
        console.error("[TELEGRAM REMINDERS] Durable restore failed; checking local fallback:", error?.message || error);
      }
    }
    try {
      const saved = JSON.parse(await fs.readFile(reminderFile, "utf8"));
      reminders = Array.isArray(saved.reminders) ? saved.reminders : [];
      for (const row of reminders) if (row.status === "sending") row.status = "pending";
      if (isDurableStateConfigured()) await saveReminders().catch((error) => console.error("[TELEGRAM REMINDERS] Durable migration failed:", error?.message || error));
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
        photo: method === "sendPhoto" ? String(payload.photo || "") : null,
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
    if (isOwner(owner) && ownerSelectedSessions.has(owner)) return ownerSelectedSessions.get(owner);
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

  async function persistBannedUsers() {
    if (!isDurableStateConfigured()) return false;
    await writeDurableState(OWNER_BAN_KEY, [...bannedUsers]);
    return true;
  }

  async function ownerSessionRows() {
    const stored = await listStoredSessions().catch(() => []);
    const ids = new Set([...(Array.isArray(stored) ? stored : []), ...[...sessions.values()].map((entry) => entry.id)]);
    return [...ids].filter((id) => /^tg_\d+(?:_[a-zA-Z0-9_-]+)?$/.test(id)).sort().map((id) => {
      const entry = getSession(id);
      const match = id.match(/^tg_(\d+)/);
      const account = String(entry?.sock?.user?.id || "").split(":")[0].split("@")[0];
      const status = entry?.status === "connected" && entry?.sock?.user ? "connected" : entry?.status || "saved · not loaded";
      return { id, telegramId: match?.[1] || "unknown", status, account };
    });
  }

  async function handleOwnerCommand(chatId, userId, rawText) {
    if (!isOwner(userId)) return say(chatId, "This command is reserved for VOID SPAM owners.");
    await ownerStateReady;
    const args = String(rawText || "").trim().split(/\s+/).slice(1);
    const action = String(args.shift() || "help").toLowerCase();
    if (action === "help") return say(chatId,
      "VOID SPAM · OWNER CONSOLE\n\n/owner sessions · view every saved and active WhatsApp session\n/owner use <session_id> · operate through a member's session\n/owner use reset · return to your own session\n/owner gstatus · prepare group status from the selected session\n/owner unlink <session_id> · disconnect and remove a linked session\n/owner ban <telegram_id> · block bot access\n/owner unban <telegram_id> · restore bot access\n/owner bans · list blocked Telegram accounts\n\nOwner administration is separate from the normal member feature set.");
    if (action === "sessions" || action === "list" || action === "status") {
      const rows = await ownerSessionRows();
      if (!rows.length) return say(chatId, "No Telegram-linked WhatsApp sessions have been saved yet.");
      const lines = rows.slice(0, 60).map((row, index) =>
        (index + 1) + ". " + row.id + "\n   Telegram: " + row.telegramId + " · " + row.status + (row.account ? " · WhatsApp +" + row.account : "")
      );
      return say(chatId, "VOID SPAM · ALL MEMBER SESSIONS\nTotal: " + rows.length + "\nSelected for owner actions: " + (ownerSelectedSessions.get(String(userId)) || "your own session") + "\n\n" + lines.join("\n\n") + "\n\nUse /owner use <session_id> to operate through a member's session. Use /owner unlink <session_id> to remove one.");
    }
    if (action === "use") {
      const target = String(args[0] || "").trim();
      if (target.toLowerCase() === "reset") {
        ownerSelectedSessions.delete(String(userId));
        await syncUserMenu(userId);
        return say(chatId, "Owner session context reset. New commands now use your own WhatsApp session.");
      }
      if (!/^tg_\d+(?:_[a-zA-Z0-9_-]+)?$/.test(target)) return say(chatId, "Use /owner use <session_id>. Get IDs from /owner sessions.");
      const rows = await ownerSessionRows();
      if (!rows.some((row) => row.id === target)) return say(chatId, "That session ID is not in the saved Telegram-linked session list.");
      let entry = getSession(target);
      if (!entry) entry = await createOrGetSession(target, { autoPromptCli: false });
      ownerSelectedSessions.set(String(userId), target);
      await syncUserMenu(userId);
      return say(chatId, "OWNER SESSION SELECTED\n\n" + target + "\nStatus: " + (entry?.status || "starting") + "\n\nYour normal WhatsApp commands now operate through this member's session. Use /owner gstatus to prepare a group status, or /owner use reset to return to your own session.");
    }
    if (action === "gstatus") {
      if (!ownerSelectedSessions.has(String(userId))) return say(chatId, "Select a member session first with /owner use <session_id>.");
      return handleGroupStatus(chatId, userId);
    }
    if (action === "unlink") {
      const target = String(args[0] || "").trim();
      if (!/^tg_\d+(?:_[a-zA-Z0-9_-]+)?$/.test(target)) return say(chatId, "Use /owner unlink <session_id>. Get IDs from /owner sessions.");
      if (ownerIds.has(target.match(/^tg_(\d+)/)?.[1] || "")) return say(chatId, "Owner WhatsApp sessions are protected from unlink through this command.");
      const rows = await ownerSessionRows();
      if (!rows.some((row) => row.id === target)) return say(chatId, "That session ID is not in the saved Telegram-linked session list.");
      try {
        if (!getSession(target)) await createOrGetSession(target, { autoPromptCli: false });
        await logoutSession(target);
        for (const [owner, selected] of ownerSelectedSessions) if (selected === target) ownerSelectedSessions.delete(owner);
        return say(chatId, "Session unlinked and its saved WhatsApp credentials removed: " + target);
      } catch (error) {
        return say(chatId, "Could not unlink " + target + ": " + String(error?.message || error).slice(0, 240));
      }
    }
    if (action === "ban" || action === "unban") {
      const target = String(args[0] || "").trim();
      if (!/^\d{5,20}$/.test(target)) return say(chatId, "Use /owner " + action + " <telegram_id>.");
      if (ownerIds.has(target)) return say(chatId, "Owner accounts cannot be banned through this control.");
      if (action === "ban") bannedUsers.add(target); else bannedUsers.delete(target);
      try {
        const durable = await persistBannedUsers();
        return say(chatId, action === "ban"
          ? "Telegram user " + target + " is now blocked from using VOID SPAM." + (durable ? "" : "\nNote: durable storage is not configured, so this ban lasts only until the service restarts.")
          : "Telegram user " + target + " has been unblocked." + (durable ? "" : "\nNote: durable storage is not configured, so this change lasts only until the service restarts."));
      } catch (error) {
        return say(chatId, "The access change was applied in memory but could not be saved: " + String(error?.message || error).slice(0, 200));
      }
    }
    if (action === "bans") return say(chatId, "BLOCKED TELEGRAM ACCOUNTS\n\n" + ([...bannedUsers].join("\n") || "No accounts are currently blocked."));
    return say(chatId, "Unknown owner action. Send /owner help to see the owner controls.");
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

  function groupBroadcastSummary(groups) {
    const list = Array.isArray(groups) ? groups : [];
    return { groupCount: list.length, names: list.slice(0, 3).map((group) => String(group.subject || "WhatsApp group").slice(0, 48)) };
  }

  async function showBroadcastPreview(chatId, { mode, text, preview, media, sessionId, groupSummary, confirmData, confirmLabel }) {
    const details = [
      "⚡ VOID SPAM · " + mode.toUpperCase() + " PREVIEW",
      "",
      "Session: " + String(sessionId || "main").replace(/^tg_[0-9]+_?/, ""),
      groupSummary ? "Groups: " + groupSummary.groupCount : "Destination: WhatsApp Status",
      groupSummary?.names?.length ? "Groups include: " + groupSummary.names.join(" · ") : "",
      preview?.groupInvite ? "👥 " + preview.groupInvite.subject + " · " + preview.groupInvite.members + " members" : "",
      preview ? "Link: " + preview.url : "",
      preview ? "Title: " + (preview.title || "Link preview") : "",
      preview?.description ? preview.description : "",
      "",
      "Content:",
      text || (media?.mediaType ? "[" + media.mediaType + " attachment]" : "[Link preview]"),
      "",
      "Confirm only if the preview and destination look right."
    ].filter(Boolean).join("\n");
    const reply_markup = { inline_keyboard: [[{ text: confirmLabel, callback_data: confirmData }, { text: "Cancel", callback_data: "cancel" }]] };
    // Keep the URL in the message body so Telegram renders its native link-preview card.
    // A separate sendPhoto would turn the thumbnail into an ordinary photo attachment.
    return say(chatId, details, { disable_web_page_preview: false, reply_markup });
  }

  async function resolveBroadcastContent(text, media, sessionId = null) {
    if (media) return { media, preview: null };
    let preview = await fetchLinkPreview(text);
    const invite = String(text || "").match(/https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
    if (invite && sessionId) {
      const sock = getSession(sessionId)?.sock;
      if (sock?.user && typeof sock.groupGetInviteInfo === "function") {
        try {
          const info = await sock.groupGetInviteInfo(invite[1]);
          preview = preview || { url: invite[0], title: "WhatsApp group", description: "", imageUrl: null, imageBase64: null };
          preview.groupInvite = { id: String(info?.id || ""), subject: String(info?.subject || preview.title || "WhatsApp group"), members: Number(info?.size || 0) };
          preview.title = preview.groupInvite.subject;
          preview.description = preview.groupInvite.members ? "👥 Members: " + preview.groupInvite.members : "";
          // Resolve the invite's own group photo only. Do not enumerate session groups or admins.
          if (preview.groupInvite.id && typeof sock.profilePictureUrl === "function") {
            const groupPhoto = await sock.profilePictureUrl(preview.groupInvite.id, "image").catch(() => null);
            if (groupPhoto) preview.imageUrl = groupPhoto;
          }
        } catch (error) {
          console.warn("[GROUP INVITE PREVIEW] Metadata lookup failed:", error?.message || error);
        }
      }
    }
    return { media: null, preview };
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

  function menuKeyboard(userId = null) {
    if (userId != null && !isWhatsAppConnected(userId)) {
      return { inline_keyboard: [[{ text: "🔗 Pair WhatsApp", callback_data: "pair" }]] };
    }
    return {
      inline_keyboard: [
        [{ text: "⚡ Open VOID SPAM app", callback_data: "app:home" }],
        [{ text: "🎯 Advanced Group Targeting", callback_data: "grouptarget" }, { text: "🎨 Creative Studio", callback_data: "creative" }],
        [{ text: "📊 Broadcast Analytics", callback_data: "analytics" }, { text: "🗓 Schedules", callback_data: "scheduled" }],
        [{ text: "🔗 Multi-link Broadcast", callback_data: "multilink" }],
        [{ text: "🧠 Telegram Command Intelligence", callback_data: "botcommands" }],
        [{ text: "📣 Standard Gcast", callback_data: "campaign" }, { text: "🟢 Group Status", callback_data: "groupstatus" }],
        [{ text: "📊 Dashboard", callback_data: "dashboard" }, { text: "🗂 Sessions", callback_data: "sessions" }],
        [{ text: "🔗 Pair WhatsApp", callback_data: "pair" }, { text: "↻ Reconnect", callback_data: "reconnect" }],
        [{ text: "📡 Connection status", callback_data: "status" }],
        [{ text: "👥 My groups", callback_data: "groups" }, { text: "➕ Join groups", callback_data: "join" }],
        [{ text: "📈 Join job monitor", callback_data: "joinstatus" }],
        [{ text: "📣 Campaign", callback_data: "campaign" }, { text: "🟢 WhatsApp Status", callback_data: "statuspost" }],
        [{ text: "🎯 Audience Studio", callback_data: "audience" }, { text: "🧩 Templates", callback_data: "templates" }],
        [{ text: "📊 Campaign Analytics", callback_data: "analytics" }, { text: "🗓 Schedules", callback_data: "scheduled" }],
        [{ text: "👥 Group Status", callback_data: "groupstatus" }, { text: "💬 Message", callback_data: "message" }],
        [{ text: "📥 Inbox ON", callback_data: "inbox_on" }, { text: "📴 Inbox OFF", callback_data: "inbox_off" }],
        [{ text: "🔗 Link vault", callback_data: "vault" }, { text: "⚡ WhatsApp commands", callback_data: "commands" }],
        [{ text: "🧠 Expansion tools", callback_data: "expansion" }],
        [{ text: "❔ Help", callback_data: "help" }],
        [{ text: "🔒 Disconnect session", callback_data: "logout" }],
      ],
    };
  }

  async function showMenu(chatId, userId = chatId) {
    await syncUserMenu(userId);
    if (!isWhatsAppConnected(userId)) return showWelcome(chatId);
    try {
      await api("sendPhoto", {
        chat_id: chatId,
        photo: "https://raw.githubusercontent.com/h123arry/Wa-broadcaster-/main/public/file_00000000cc708243b65965c500829d5e.png",
        caption: styleTelegramText("⚡⚡ " + BRAND_NAME + "\n𝗖𝗢𝗡𝗧𝗥𝗢𝗟 𝗖𝗘𝗡𝗧𝗥𝗘\n\nYour Telegram account controls only its own linked WhatsApp session. Choose an action below."),
        reply_markup: styleInlineKeyboard(menuKeyboard(userId)),
      });
    } catch (imageError) {
      console.warn("[TELEGRAM MENU] Artwork delivery failed; sending text menu:", imageError?.message || imageError);
      await say(chatId,
        "⚡⚡ VOID SPAM · CONTROL CENTRE\n\nYour Telegram account controls only its own linked WhatsApp session. Choose an action below.",
        { reply_markup: menuKeyboard(userId) }
      );
    }
  }

  async function registerTelegramBrand() {
    const description = "WhatsApp and Telegram messaging workspace. Pair accounts, manage conversations, groups and consent-based campaigns.";
    await api("setMyName", { name: BRAND_NAME });
    await api("setMyDescription", { description });
    await api("setMyShortDescription", { short_description: "WhatsApp and Telegram control centre." });
  }

  // Telegram's bottom-left Menu button is populated through Bot API commands.
  // Keep this list limited to commands that are actually implemented here.
  async function registerTelegramMenu() {
    await api("setMyCommands", { commands: PRE_PAIR_COMMANDS, scope: { type: "all_private_chats" } });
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
        "⚡ ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · JOIN MANAGER",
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
        "📣 ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · BROADCAST CENTRE",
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
        "📱 ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · SESSION MANAGER",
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
        "📊 ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · OPERATION REPORTS",
        "",
        "No join operation has been started in this controller session yet.",
        ...campaignLines
      ].filter(Boolean).join("\n");
      const remaining = Math.max(0, job.total - processed);
      const bar = "█".repeat(Math.round(percent / 10)) + "░".repeat(10 - Math.round(percent / 10));
      return [
        "📊 ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · OPERATION REPORTS",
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
      "⚡⚡ ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼",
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
    if (!forcedSessionId) {
      const saved = ownedSessions(userId).filter((row) => row.status !== "logged_out");
      if (saved.length > 1) {
        return say(chatId, "Which saved WhatsApp session should I reconnect?", { reply_markup: { inline_keyboard: [
          ...saved.slice(0, 20).map((row) => [{ text: sectionLabel(row.id, userId) + (row.status === "connected" ? " · Connected" : " · Reconnect"), callback_data: "reconnect:session:" + row.id }]),
          [{ text: "Cancel", callback_data: "nav:sessions" }]
        ] } });
      }
      if (saved.length === 1) return handleReconnect(chatId, userId, saved[0].id);
    }
    if (typeof reconnectSession !== "function") return say(chatId, "Reconnect is temporarily unavailable.");
    const entry = getSession(sid);
    if (entry?.status === "logged_out") return say(chatId, "WhatsApp has revoked this linked session. Reconnect cannot revive revoked credentials. Use Pair WhatsApp only for this session to create a new link.");
    await say(chatId, "↻ Reconnecting " + sectionLabel(sid, userId) + "… I’m loading its saved WhatsApp credentials and restoring the connection. No new pairing code will be requested.");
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
    if (!communityAcknowledged.has(String(userId))) {
      return say(chatId, "Before pairing, please open the Nexora channel and VOID community links, then tap “I've joined · Continue”. This is a self-confirmation because WhatsApp invite membership cannot be checked by the bot.", { reply_markup: { inline_keyboard: [[{ text: "Follow Nexora Channel", url: NEXORA_CHANNEL_URL }], [{ text: "Join VOID Community", url: VOID_COMMUNITY_URL }], [{ text: "I've joined · Continue", callback_data: "onboard:continue" }]] } });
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
      const eligible = groups.filter((g) => typeof g?.id === "string" && g.id.endsWith("@g.us"));
      if (!eligible.length) return say(chatId, "This WhatsApp session has no joined groups available.");
      const groupSummary = groupBroadcastSummary(eligible);
      pending.set(String(userId), { type: "gstatus_content", sessionId: sid, groupCount: eligible.length, groupSummary, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "👥 VOID SPAM · GROUP STATUS\n\nConnected session: " + sectionLabel(sid, userId) + "\nEligible joined groups: " + eligible.length + "\n\nSend the status text or attach one photo/video. You'll see the group link preview before publishing.");
    } catch (error) {
      return say(chatId, "Could not load groups: " + String(error.message || error).slice(0, 250));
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
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first. Gcast uses the currently connected WhatsApp session.");
    const groups = Object.values(await entry.sock.groupFetchAllParticipating().catch(() => ({})) || {});
    const eligible = groups.filter((g) => typeof g?.id === "string" && g.id.endsWith("@g.us"));
    if (!eligible.length) return say(chatId, "This WhatsApp session has no joined groups available for Gcast.");
    const groupSummary = groupBroadcastSummary(eligible);
    pending.set(String(userId), { type: "gcast_content", sessionId: sid, groupCount: eligible.length, groupSummary, expires: Date.now() + 5 * 60_000 });
    return say(chatId, "📣 VOID SPAM · GCAST\n\nConnected session: " + sectionLabel(sid, userId) + "\nEligible joined groups: " + eligible.length + "\n\nSend your message or attach a photo/video. You'll see the group link preview before confirming.");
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
      "⚡ ✞ 𝚅𝙾⃠𝗜𝗗 𝚂𝙿𝙰𝙼 · JOIN OPERATION",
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
      ...(preview.candidates?.length ? ["GROUP PREVIEWS:", ...preview.candidates.slice(0, 3).map((item) => "👥 " + item.subject + " · " + (item.members || "—") + " members\nhttps://chat.whatsapp.com/" + item.code)] : []),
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
    ].join("\n"), { disable_web_page_preview: false, reply_markup: { inline_keyboard: [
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
      .filter((item) => !needle || item.category === needle || item.menuCategory === needle || item.name.includes(needle) || String(item.desc || "").toLowerCase().includes(needle))
      .sort((a, b) => (a.menuCategory || a.category).localeCompare(b.menuCategory || b.category) || a.name.localeCompare(b.name));
    if (!commands.length) return say(chatId, "No active WhatsApp commands matched that search. Try /commands or /commands groups.");
    const lines = [];
    for (const category of [...new Set(commands.map((item) => item.menuCategory || item.category))]) {
      lines.push(engine.formatCategoryTitle(category));
      for (const item of commands.filter((row) => (row.menuCategory || row.category) === category)) {
        lines.push("• !" + item.name + " — " + String(item.desc || "WhatsApp feature").replace(/\s+/g, " ").trim());
      }
      lines.push("");
    }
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

  async function showGroupTargeting(chatId, userId, draft) {
    const entry = getSession(sessionIdFor(userId));
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first with /pair.");
    let all;
    try { all = Object.values(await entry.sock.groupFetchAllParticipating() || {}); }
    catch (error) { return say(chatId, "Could not load joined groups: " + String(error?.message || error).slice(0, 200)); }
    const ownNumber = String(entry.sock.user.id || "").split(":")[0].split("@")[0];
    const rows = all.map((group) => {
      const participants = group.participants || [];
      const own = participants.find((person) => String(person.id || "").split(":")[0].split("@")[0] === ownNumber);
      return { id: group.id, subject: group.subject || "Unnamed group", size: participants.length, ownAdmin: Boolean(own?.admin), adminCount: participants.filter((person) => Boolean(person.admin)).length };
    }).filter((group) =>
      (!draft.query || group.subject.toLowerCase().includes(draft.query)) &&
      group.size >= draft.minSize && group.size <= draft.maxSize &&
      (!draft.adminsOnly || group.ownAdmin) &&
      !draft.excluded.includes(group.id)
    );
    draft.latest = rows;
    groupTargetDrafts.set(String(userId), draft);
    const selected = new Set(draft.selected);
    const visible = rows.slice(0, 30);
    const body = "ADVANCED GROUP TARGETING\n\nJoined groups: " + all.length + "\nMatching filters: " + rows.length + "\nSelected: " + selected.size + "\nFilters: " + (draft.query || "all names") + " · " + draft.minSize + "–" + draft.maxSize + " members · your-admin-only " + (draft.adminsOnly ? "ON" : "OFF") + "\n\n" +
      (visible.map((group, index) => (index + 1) + ". " + (selected.has(group.id) ? "☑ " : "") + group.subject + " · " + group.size + " members · " + group.adminCount + " admins" + (group.ownAdmin ? " · You are admin" : "")).join("\n") || "No groups match these filters.") +
      "\n\nCommands:\n/grouptarget search <name>\n/grouptarget min <members>\n/grouptarget max <members>\n/grouptarget admins\n/grouptarget select 1,2\n/grouptarget all\n/grouptarget exclude 3\n/grouptarget review\n/grouptarget send <message>\n/grouptarget clear";
    return say(chatId, body, { reply_markup: { inline_keyboard: [[{ text: "Select all matching", callback_data: "grouptarget:all" }, { text: "Review selected", callback_data: "grouptarget:review" }], [{ text: "Clear selection", callback_data: "grouptarget:clear" }]] } });
  }

  async function handleAdvancedGroupTarget(chatId, userId, raw) {
    const parts = String(raw || "").trim().split(/\s+/).filter(Boolean);
    const action = (parts.shift() || "list").toLowerCase();
    let draft = groupTargetDrafts.get(String(userId)) || { query: "", minSize: 0, maxSize: 100000, adminsOnly: false, selected: [], excluded: [], latest: [] };
    if (action === "help") return say(chatId, "ADVANCED GROUP TARGETING\n\n/grouptarget list\n/grouptarget search <group name>\n/grouptarget min <members>\n/grouptarget max <members>\n/grouptarget admins (toggle groups where you are admin)\n/grouptarget select 1,3,5\n/grouptarget all\n/grouptarget exclude 2\n/grouptarget review\n/grouptarget send <message>\n/grouptarget clear\n\nThis audience builder is separate from normal /gcast and /gstatus.");
    if (action === "clear") {
      draft = { query: "", minSize: 0, maxSize: 100000, adminsOnly: false, selected: [], excluded: [], latest: [] };
      groupTargetDrafts.set(String(userId), draft);
      return showGroupTargeting(chatId, userId, draft);
    }
    if (action === "search") { draft.query = parts.join(" ").toLowerCase().slice(0, 80); draft.selected = []; }
    else if (action === "min" || action === "max") {
      const value = Number(parts[0]);
      if (!Number.isInteger(value) || value < 0 || value > 100000 || (action === "max" && value < draft.minSize)) return say(chatId, "Enter a valid member count. Maximum must be at least the minimum.");
      if (action === "min") draft.minSize = value; else draft.maxSize = value;
      draft.selected = [];
    } else if (action === "admins") { draft.adminsOnly = !draft.adminsOnly; draft.selected = []; }
    else if (action === "select" || action === "exclude") {
      const indexes = parts.join(" ").split(/[ ,]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= draft.latest.length);
      if (!indexes.length) return say(chatId, "Use /grouptarget select 1,2 from the latest list.");
      for (const index of indexes) {
        const id = draft.latest[index - 1].id;
        if (action === "select" && !draft.selected.includes(id)) draft.selected.push(id);
        if (action === "exclude" && !draft.excluded.includes(id)) draft.excluded.push(id);
      }
    } else if (action === "all") {
      draft.selected = draft.latest.slice(0, 200).filter((group) => !draft.excluded.includes(group.id)).map((group) => group.id);
    } else if (action === "review") {
      const groups = draft.latest.filter((group) => draft.selected.includes(group.id));
      return say(chatId, "GROUP TARGET REVIEW\n\nSelected groups: " + groups.length + "\nMembers across groups: " + groups.reduce((sum, group) => sum + group.size, 0) + "\nAdmin count across groups: " + groups.reduce((sum, group) => sum + group.adminCount, 0) + "\n\n" + (groups.map((group, index) => (index + 1) + ". " + group.subject + " · " + group.size + " members").join("\n") || "No groups selected.") + "\n\nUse /grouptarget send <message> to prepare this audience. It will ask for confirmation before sending.");
    } else if (action === "send") {
      const groups = draft.latest.filter((group) => draft.selected.includes(group.id));
      const message = parts.join(" ").trim();
      if (!groups.length) return say(chatId, "Select groups first with /grouptarget list, then /grouptarget select.");
      if (!message || message.length > 4000) return say(chatId, "Use /grouptarget send <message> (1–4,000 characters).");
      pending.set(String(userId), { type: "confirm_campaign", sessionId: sessionIdFor(userId), targets: groups.map((group) => group.id), text: message, groupTargetCampaign: true, expires: Date.now() + 5 * 60_000 });
      return say(chatId, "ADVANCED TARGETED BROADCAST REVIEW\n\nGroups: " + groups.length + "\nMembers across selected groups: " + groups.reduce((sum, group) => sum + group.size, 0) + "\n\n" + groups.map((group) => "• " + group.subject).join("\n") + "\n\nMessage:\n" + message + "\n\nThis is a separate targeted campaign. Standard /gcast and /gstatus are unchanged.", { reply_markup: { inline_keyboard: [[{ text: "Confirm targeted broadcast", callback_data: "confirm_campaign" }, { text: "Cancel", callback_data: "cancel" }]] } });
    } else if (action !== "list") return say(chatId, "Unknown targeting action. Use /grouptarget help.");
    return showGroupTargeting(chatId, userId, draft);
  }

  async function handleCreativeStudio(chatId, userId, raw) {
    const [action = "help", ...rest] = String(raw || "").trim().split(/\s+/);
    const value = rest.join(" ").trim();
    if (action === "help") return say(chatId, "MEDIA & CREATIVE STUDIO\n\n/creative list · browse saved templates\n/creative add <name> | <copy> · save campaign copy\n/creative use <name> · load a saved template\n/creative delete <name> · delete a template\n\nFor media campaigns, open /gcast or /statuspost and attach a photo or video. Link previews are generated automatically.", { reply_markup: { inline_keyboard: [[{ text: "Saved creatives", callback_data: "templates" }], [{ text: "Create a Gcast with media", callback_data: "campaign" }, { text: "Create a status with media", callback_data: "statuspost" }]] } });
    if (action === "list") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/templates" });
    if (action === "add") {
      const split = value.indexOf("|");
      if (split < 1) return say(chatId, "Use /creative add <name> | <creative copy>.");
      const result = await runCampaignRoute("/studio/template/save", chatId, userId, { name: value.slice(0, split).trim(), text: value.slice(split + 1).trim() });
      if (!result?.ok) return;
      return say(chatId, "Creative saved: " + result.template.name + ". Use /creative use " + result.template.name + " to load it.");
    }
    if (action === "use") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/templateuse " + value });
    if (action === "delete") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/templatedelete " + value });
    return say(chatId, "Unknown creative action. Use /creative help.");
  }

  async function beginGroupCastSchedule(chatId, userId, rawMinutes) {
    const minutes = Number(rawMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) return say(chatId, "Use /gcschedule <minutes>. Schedule 1 minute to 30 days ahead.");
    const sessionId = sessionIdFor(userId);
    const entry = getSession(sessionId);
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first.");
    const groups = Object.values(await entry.sock.groupFetchAllParticipating().catch(() => ({})) || {}).filter((group) => typeof group.id === "string" && group.id.endsWith("@g.us"));
    const selected = groupTargetDrafts.get(String(userId))?.selected || [];
    const targets = selected.length ? groups.filter((group) => selected.includes(group.id)).map((group) => group.id) : groups.map((group) => group.id);
    if (!targets.length) return say(chatId, "No joined groups are available for scheduled Gcast.");
    pending.set(String(userId), { type: "schedule_gcast_content", sessionId, targets, delayMs: minutes * 60000, expires: Date.now() + 10 * 60_000 });
    return say(chatId, "SCHEDULED GCAST\n\nTarget groups: " + targets.length + (selected.length ? " · from your Advanced Group Targeting selection" : " · all joined groups") + "\nScheduled in: " + minutes + " minute(s)\n\nSend your message or link. A preview and confirmation will appear before the schedule is saved.");
  }

  async function beginStatusSchedule(chatId, userId, rawMinutes, groupJid = null, groupStatusAll = false) {
    const minutes = Number(rawMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) return say(chatId, groupStatusAll ? "Use /groupstatusschedule <minutes> [groupJID]." : "Use /statusschedule <minutes>.");
    const sessionId = sessionIdFor(userId);
    const entry = getSession(sessionId);
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first.");
    if (groupJid) {
      const groups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
      if (!groups?.[groupJid]) return say(chatId, "That group is not part of this connected WhatsApp account. Find its JID with /groups.");
    } else if (groupStatusAll) {
      const groups = Object.values(await entry.sock.groupFetchAllParticipating().catch(() => ({})) || {});
      if (!groups.some((group) => String(group.id || "").endsWith("@g.us"))) return say(chatId, "No joined WhatsApp groups are available for group status.");
    }
    pending.set(String(userId), { type: "status_schedule_content", sessionId, groupJid, groupStatusAll, delayMs: minutes * 60000, expires: Date.now() + 10 * 60_000 });
    return say(chatId, "Send the text or link for your " + (groupStatusAll ? "group status to all joined groups" : groupJid ? "selected group status" : "WhatsApp status") + ". I'll show the preview and schedule confirmation before saving it.");
  }

  async function beginMultiLinkBroadcast(chatId, userId) {
    const draft = groupTargetDrafts.get(String(userId));
    const targets = (draft?.selected || []).slice(0, 25);
    if (!targets.length) return say(chatId, "Select groups first using /grouptarget list and /grouptarget select. Multi-link broadcasting uses its own explicit group selection.");
    pending.set(String(userId), { type: "multilink_content", sessionId: sessionIdFor(userId), targets, expires: Date.now() + 10 * 60_000 });
    return say(chatId, "MULTI-LINK BROADCAST\n\nSend 2–5 http/https links, one per line. You can put a short caption on the first line followed by a blank line. I'll build each preview card and ask you to confirm before anything is sent. Selected groups: " + targets.length + ".");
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
    await ownerStateReady;
    if (bannedUsers.has(userKey) && !isOwner(user.id)) return say(chatId, "Access to VOID SPAM has been suspended for this Telegram account. Contact an administrator if you believe this is a mistake.");
    await syncUserMenu(user.id);
    const command = text.split(/\s+/)[0].split("@")[0];
    if (command === "/owner") return handleOwnerCommand(chatId, user.id, text);
    if (command === "/features") return say(chatId, "VOID SPAM · FEATURE PREVIEW\n\n🔒 Advanced Group Targeting\n🔒 Media & Creative Studio\n🔒 Broadcast Analytics\n🔒 Scheduled Gcast & Group Status\n🔒 Telegram Command Intelligence\n🔒 Multi-Link Broadcasting\n\nPair your WhatsApp to unlock these tools. Your account will get its own private WhatsApp session.", { reply_markup: { inline_keyboard: [[{ text: "Pair WhatsApp", callback_data: "pair" }], [{ text: "Join VOID Community", url: VOID_COMMUNITY_URL }], [{ text: "Follow Nexora", url: NEXORA_CHANNEL_URL }]] } });
    if (command === "/continue") {
      communityAcknowledged.add(String(user.id));
      return say(chatId, "Thanks for confirming. The bot cannot verify WhatsApp community membership, so this is a self-confirmation. You can now pair your WhatsApp to unlock the command centre.", { reply_markup: { inline_keyboard: [[{ text: "Pair WhatsApp", callback_data: "pair" }]] } });
    }
    if (command === "/community") return say(chatId, "Join the main VOID community:", { reply_markup: { inline_keyboard: [[{ text: "Join VOID Community", url: VOID_COMMUNITY_URL }], [{ text: "Follow Nexora", url: NEXORA_CHANNEL_URL }]] } });
    if (command === "/nexora") return say(chatId, "Follow the Nexora WhatsApp channel:", { reply_markup: { inline_keyboard: [[{ text: "Follow Nexora", url: NEXORA_CHANNEL_URL }]] } });
    const awaitingPairNumber = pending.get(userKey)?.type === "pair" && pending.get(userKey)?.expires >= Date.now();
    if (!isWhatsAppConnected(user.id) && !awaitingPairNumber && !["/start", "/menu", "/pair", "/status", "/help", "/community", "/nexora", "/continue"].includes(command)) {
      return say(chatId, "🔒 Pair your WhatsApp first to unlock this command. You can still join the VOID community or follow Nexora below.", { reply_markup: menuKeyboard(user.id) });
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
    if (command === "/grouptarget") return handleAdvancedGroupTarget(chatId, user.id, text.slice(command.length).trim());
    if (command === "/creative") return handleCreativeStudio(chatId, user.id, text.slice(command.length).trim());
    if (command === "/gcschedule") return beginGroupCastSchedule(chatId, user.id, text.slice(command.length).trim());
    if (command === "/statusschedule") return beginStatusSchedule(chatId, user.id, text.slice(command.length).trim(), null);
    if (command === "/groupstatusschedule") { const args = text.split(/\s+/); return beginStatusSchedule(chatId, user.id, args[1] || "", args[2] || null, true); }
    if (command === "/multilink") return beginMultiLinkBroadcast(chatId, user.id, text.slice(command.length).trim());
    if (text === "/dashboard") return handleDashboard(chatId, user.id);
    if (text === "/statuspost") return handleStatusPost(chatId, user.id);
    if (text === "/groupstatus" || text === "/gstatus") return handleGroupStatus(chatId, user.id);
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
      if (vaultTask.type === "schedule_gcast_content") {
        if (media) return say(chatId, "Scheduled Gcast currently supports text and link previews. Use /gcast for an immediate image or video campaign.");
        if (!text || text.length > 4000) return say(chatId, "Gcast text must contain 1–4,000 characters.");
        const resolved = await resolveBroadcastContent(text, media, vaultTask.sessionId);
        pending.set(userKey, { type: "confirm_schedule", sessionId: vaultTask.sessionId, targets: vaultTask.targets, text, ...(resolved.media || {}), audienceTag: null, scheduleInMs: vaultTask.delayMs, repeatEveryDays: 0, expires: Date.now() + 5 * 60_000 });
        return showBroadcastPreview(chatId, { mode: "SCHEDULED GCAST", text, media: media || resolved.media, preview: resolved.preview, sessionId: vaultTask.sessionId, confirmData: "confirm_schedule", confirmLabel: "Confirm Gcast schedule" });
      }
      if (vaultTask.type === "status_schedule_content") {
        if (media) return say(chatId, "Scheduled status currently supports text and link previews. Use /statuspost or /groupstatus for immediate photo/video status.");
        if (!text || text.length > 7000) return say(chatId, "Status content must contain 1–7,000 characters.");
        const resolved = await resolveBroadcastContent(text, media, vaultTask.sessionId);
        pending.set(userKey, { type: "confirm_status_schedule", sessionId: vaultTask.sessionId, groupJid: vaultTask.groupJid || null, groupStatusAll: Boolean(vaultTask.groupStatusAll), text, ...(resolved.media || {}), preview: resolved.preview, dueAt: Date.now() + vaultTask.delayMs, expires: Date.now() + 5 * 60_000 });
        return showBroadcastPreview(chatId, { mode: vaultTask.groupStatusAll ? "SCHEDULED GROUP STATUS · ALL JOINED GROUPS" : vaultTask.groupJid ? "SCHEDULED GROUP STATUS" : "SCHEDULED WHATSAPP STATUS", text, media: media || resolved.media, preview: resolved.preview, sessionId: vaultTask.sessionId, confirmData: "confirm_status_schedule", confirmLabel: "Confirm schedule" });
      }
      if (vaultTask.type === "multilink_content") {
        const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const urls = [...new Set(lines.flatMap((line) => line.match(/https?:\/\/[^\s<>"']+/gi) || []).map((url) => url.replace(/[),.!?;]+$/, "")))].slice(0, 5);
        if (urls.length < 2) return say(chatId, "Send at least two unique http/https links, one per line. Maximum five.");
        const previews = [];
        for (const url of urls) previews.push(await fetchLinkPreview(url));
        const caption = lines.find((line) => !/^https?:\/\//i.test(line)) || "";
        pending.set(userKey, { type: "confirm_multilink", sessionId: vaultTask.sessionId, targets: vaultTask.targets, urls, previews, caption, expires: Date.now() + 5 * 60_000 });
        const summary = urls.map((url, index) => (index + 1) + ". " + (previews[index]?.title || url) + "\n" + url + (previews[index]?.description ? "\n" + previews[index].description : "")).join("\n\n");
        const firstImage = previews.find((item) => item?.imageUrl);
        const keyboard = { inline_keyboard: [[{ text: "Confirm multi-link broadcast", callback_data: "confirm_multilink" }, { text: "Cancel", callback_data: "cancel" }]] };
        if (firstImage?.imageUrl) return api("sendPhoto", { chat_id: chatId, photo: firstImage.imageUrl, caption: styleTelegramText("MULTI-LINK BROADCAST PREVIEW\nSelected groups: " + vaultTask.targets.length + "\nLinks: " + urls.length + "\n\n" + summary).slice(0, 950), reply_markup: styleInlineKeyboard(keyboard) });
        return say(chatId, "MULTI-LINK BROADCAST PREVIEW\nSelected groups: " + vaultTask.targets.length + "\nLinks: " + urls.length + "\n\n" + summary, { reply_markup: keyboard });
      }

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
        const resolved = await resolveBroadcastContent(text, media, vaultTask.sessionId);
        const taskMedia = resolved.media || {};
        pending.set(userKey, { type: "confirm_status", sessionId: vaultTask.sessionId, text, ...taskMedia, linkPreview: resolved.preview, expires: Date.now() + 5 * 60_000 });
        return showBroadcastPreview(chatId, { mode: "WHATSAPP STATUS", text, media: media || taskMedia, preview: resolved.preview, sessionId: vaultTask.sessionId, confirmData: "confirm_status", confirmLabel: "Publish status" });
      }
      if (["gcast_content", "gstatus_content"].includes(vaultTask.type)) {
        if (!text && !media) return say(chatId, "Send message text or attach a photo/video.");
        if (text.length > 4000) return say(chatId, "Message must be 4,000 characters or fewer.");
        const statusMode = vaultTask.type === "gstatus_content";
        const type = statusMode ? "confirm_gstatus_all" : "confirm_gcast_all";
        const resolved = await resolveBroadcastContent(text, media, vaultTask.sessionId);
        const taskMedia = resolved.media || {};
        pending.set(userKey, { type, sessionId: vaultTask.sessionId, text, ...taskMedia, linkPreview: resolved.preview, groupCount: vaultTask.groupCount, groupSummary: vaultTask.groupSummary, expires: Date.now() + 5 * 60_000 });
        return showBroadcastPreview(chatId, { mode: statusMode ? "GROUP STATUS" : "GCAST", text, media: media || taskMedia, preview: resolved.preview, sessionId: vaultTask.sessionId, groupSummary: vaultTask.groupSummary, confirmData: type, confirmLabel: statusMode ? "Publish to all groups" : "Send to all groups" });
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
      await showMenu(chatId, user.id);
      return;
    }
    if (text === "/botcommands") return say(chatId, "VOID SPAM · COMMAND INTELLIGENCE\n\n/grouptarget · Advanced Group Targeting\n/creative · Media & Creative Studio\n/analytics · Broadcast Analytics\n/gcschedule <minutes> · Scheduled Gcast to joined groups\n/statusschedule <minutes> · Scheduled WhatsApp Status\n/groupstatusschedule <minutes> [groupJID] · Scheduled Group Status\n/multilink · Multi-link Broadcasting\n\nStandard commands remain separate: /gcast and /gstatus.");
    if (text === "/help" && !isWhatsAppConnected(user.id)) return showWelcome(chatId);
    if (text === "/help") {
      await say(chatId, "Commands:\n/start - open the control menu\n/audience - audience totals and tags\n/audienceadd - import contacts with recorded opt-in\n/audience <tag> - prepare a consent-eligible segment\n/audienceschedule <minutes> <repeat> <tag> - schedule a consent-eligible segment\n/templates, /templateadd, /templateuse <name> - template library\n/analytics - campaign and audience analytics\n/schedule <minutes> - schedule a one-time campaign\n/cscheduled - list scheduled campaigns\n/ccancel <id> - cancel a scheduled campaign\n/cretry - retry failed recipients\n/statuspost - publish normal WhatsApp status\n/groupstatus - publish to a selected group\n/message - send a private WhatsApp message\n/inbox on|off - private WhatsApp message forwarding\n/campaign or /gcast - confirmed promotion campaign\n/delay <min> <max> - configure campaign delay\n/jobs - campaign report\n/status - WhatsApp connection status\n/pair - pair your own WhatsApp account\n/groups - list groups your account has joined\n/join - submit invited group links\n/cstatus - campaign progress and analytics\n/cqueue, /cstartqueue - queued campaign jobs\n/cpause, /cresume, /cstop - campaign controls\n\nWhatsApp command prefix: !\nKeep your pairing code private.");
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
        const safeCode = String(result.code || "").trim();
        await say(chatId, "╭━━━ ✞ VOID SPAM ━━━╮\\n      WHATSAPP LINK CODE\\n╰━━━━━━━━━━━━━━━━━━╯\\n\\nYour secure pairing code\\n\\n" + safeCode + "\\n\\nOpen WhatsApp → Linked devices → Link a device → Link with phone number, then enter this code.\\n\\nKeep this code private. It can only be used to link your WhatsApp account.", {
          reply_markup: { inline_keyboard: [
            [{ text: "📋 Copy pairing code", copy_text: { text: safeCode } }],
            [{ text: "↻ Check connection", callback_data: "status" }],
          ] }
        });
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
    if (text === "/statusschedules") {
      const rows = [...scheduledStatusJobs.values()].filter((job) => job.userId === String(user.id) && job.status === "scheduled").sort((a, b) => a.dueAt - b.dueAt);
      return say(chatId, "SCHEDULED STATUS JOBS · " + rows.length + "\n\n" + (rows.map((job) => job.id + " · " + new Date(job.dueAt).toLocaleString() + " · " + (job.groupStatusAll ? "Group status · all groups" : job.groupStatusAll ? "Group status · all groups" : job.groupJid ? "Group status" : "WhatsApp status")).join("\n") || "No pending schedules.") + "\n\nCancel with /statusschedulecancel <job_id>.");
    }
    if (text.startsWith("/statusschedulecancel ")) {
      const id = text.slice("/statusschedulecancel ".length).trim();
      const job = scheduledStatusJobs.get(id);
      if (!job || job.userId !== String(user.id) || job.status !== "scheduled") return say(chatId, "Scheduled status job not found.");
      job.status = "cancelled";
      await persistStatusSchedules().catch(() => {});
      return say(chatId, "Status schedule cancelled: " + id);
    }
    if (text === "/analytics") {
      const history = await campaignRoute("/campaign/history", {}, { sessionId: sessionIdFor(user.id), createOrGetSession }).catch(() => null);
      const result = await campaignRoute("/studio/analytics", { history: history?.history || [] }, { sessionId: sessionIdFor(user.id), createOrGetSession }).catch(() => null);
      const groupJobs = await campaignRoute("/jobs/recent", {}, { sessionId: sessionIdFor(user.id), createOrGetSession }).catch(() => ({ jobs: [] }));
      if (!result) return say(chatId, "Analytics are temporarily unavailable. Try again shortly.");
      const recentGroups = (groupJobs?.jobs || []).slice(0, 8).map((job) =>
        String(job.type || "GCAST").toUpperCase() + " · " + String(job.status || "unknown").toUpperCase() +
        " · " + Number(job.sent || 0) + "/" + Number(job.total || 0) + " delivered · " + Number(job.failed || 0) + " failed"
      ).join("\n");
      return say(chatId, "BROADCAST PERFORMANCE INTELLIGENCE\n\nCAMPAIGN ANALYTICS\nCampaigns: " + result.campaigns + "\nRecipients processed: " + result.total + "\nDelivered: " + result.sent + "\nFailed: " + result.failed + "\nSuccess rate: " + result.successRate + "%\n\nAUDIENCE & CREATIVE\nAudience records: " + result.audience + "\nEligible audience: " + result.eligibleAudience + "\nAudience tags: " + result.tags + "\nSaved templates: " + result.templates + "\n\nRECENT GROUP BROADCASTS\n" + (recentGroups || "No group broadcasts recorded in this running session.") + "\n\nUse /jobs for live campaign progress and /chistory for campaign history.");
    }
    await say(chatId, "Use the menu below to control your WhatsApp session.", { reply_markup: menuKeyboard() });
  }

  async function notifyConnection(sessionId, status, details = {}) {
    const match = String(sessionId).match(/^tg_(\d+)(?:_[a-zA-Z0-9_-]+)?$/);
    if (!match) return;
    const chatId = Number(match[1]);
    if (status === "connected") {
      const account = String(details.user?.id || "WhatsApp account").split(":")[0].split("@")[0];
      await syncUserMenu(chatId);
      await say(chatId, `✅ WHATSAPP CONNECTED\n\nAccount: +${account}\nSession: ${sessionId}\n\nYour WhatsApp is linked successfully. Opening your VOID SPAM control centre now…`).catch((error) => console.error("[TELEGRAM STATUS ALERT]", error?.message || error));
      await showMenu(chatId, chatId).catch((error) => console.error("[TELEGRAM MENU]", error?.message || error));
    } else {
      await syncUserMenu(chatId);
      await say(chatId, `⚠️ WhatsApp disconnected\nSession: ${sessionId}\nReason code: ${details.statusCode ?? "unknown"}\n\nUse /status to check the session. Pair again to unlock the command centre.`, { reply_markup: menuKeyboard(chatId) }).catch((error) => console.error("[TELEGRAM STATUS ALERT]", error?.message || error));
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
    if (!entry) return showWelcome(chatId);
    const connected = entry.status === "connected" && Boolean(entry.sock?.user) && (entry.sock.ws?.isOpen === true || entry.sock.ws?.readyState === 1);
    if (!connected) return say(chatId, "WhatsApp is not paired yet. Join the community or follow Nexora, then pair your WhatsApp to unlock the command centre.", { reply_markup: menuKeyboard(userId) });
    await say(chatId, `WhatsApp: CONNECTED\nSession: ${entry.id}\nAccount: ${entry.sock?.user?.id || "Linked"}\nPrefix: !`, { reply_markup: menuKeyboard(userId) });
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
    await ownerStateReady;
    if (bannedUsers.has(String(userId)) && !isOwner(userId)) return say(chatId, "Access to VOID SPAM has been suspended for this Telegram account.");
    await syncUserMenu(userId);
    if (data === "onboard:continue") {
      communityAcknowledged.add(String(userId));
      return showPairCard(chatId);
    }
    if (data === "onboard:community") return say(chatId, "Join the main VOID community:", { reply_markup: { inline_keyboard: [[{ text: "Join VOID Community", url: VOID_COMMUNITY_URL }]] } });
    if (data === "onboard:nexora") return say(chatId, "Follow Nexora:", { reply_markup: { inline_keyboard: [[{ text: "Follow Nexora", url: NEXORA_CHANNEL_URL }]] } });
    if (!isWhatsAppConnected(userId) && !["pair", "status", "cancel"].includes(data)) return say(chatId, "Pair WhatsApp first to unlock the full control centre.", { reply_markup: menuKeyboard(userId) });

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
    if (data === "grouptarget") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/grouptarget" });
    if (data === "creative") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/creative" });
    if (data === "multilink") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/multilink" });
    if (data === "botcommands") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/botcommands" });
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
    if (data.startsWith("reconnect:session:")) {
      const target = data.slice("reconnect:session:".length);
      if (!ownedSessions(userId).some((row) => row.id === target)) return say(chatId, "That session is not available in your account.");
      return handleReconnect(chatId, userId, target);
    }
    if (data === "statuspost") return handleStatusPost(chatId, userId);
    if (data === "groupstatus") return handleGroupStatus(chatId, userId);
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
      return say(chatId, "Cancelled.", { reply_markup: menuKeyboard(userId) });
    }
    if (data === "grouptarget:all") {
      const draft = groupTargetDrafts.get(String(userId)) || { query: "", minSize: 0, maxSize: 100000, adminsOnly: false, selected: [], excluded: [], latest: [] };
      draft.selected = draft.latest.slice(0, 200).filter((group) => !draft.excluded.includes(group.id)).map((group) => group.id);
      return showGroupTargeting(chatId, userId, draft);
    }
    if (data === "grouptarget:review") return handleAdvancedGroupTarget(chatId, userId, "review");
    if (data === "grouptarget:clear") return handleAdvancedGroupTarget(chatId, userId, "clear");
    if (data === "confirm_status_schedule") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_status_schedule" || task.expires < Date.now()) return say(chatId, "This schedule confirmation expired. Start again.");
      pending.delete(String(userId));
      const id = "ss_" + randomUUID().slice(0, 12);
      const job = { id, userId: String(userId), sessionId: task.sessionId, groupJid: task.groupJid || null, groupStatusAll: Boolean(task.groupStatusAll), text: task.text, dueAt: task.dueAt, status: "scheduled", createdAt: new Date().toISOString() };
      scheduledStatusJobs.set(id, job);
      try { await persistStatusSchedules(); }
      catch (error) { scheduledStatusJobs.delete(id); return say(chatId, "Schedule could not be saved, so it was not armed: " + String(error?.message || error).slice(0, 200)); }
      return say(chatId, "STATUS SCHEDULED\n\nType: " + (job.groupStatusAll ? "Group status · all groups" : job.groupJid ? "Group status" : "WhatsApp status") + "\nDue: " + new Date(job.dueAt).toLocaleString() + "\nJob: " + id + "\nStorage: " + (isDurableStateConfigured() ? "restart-recoverable" : "temporary until service restart") + "\nUse /statusschedules to review or /statusschedulecancel " + id + " to cancel.");
    }
    if (data === "confirm_multilink") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_multilink" || task.expires < Date.now()) return say(chatId, "This multi-link confirmation expired. Start again with /multilink.");
      pending.delete(String(userId));
      const entry = getSession(task.sessionId);
      if (!entry?.sock?.user) return say(chatId, "WhatsApp is offline. Reconnect and try again.");
      const suppression = await campaignRoute("/campaign/optouts", {}, { sessionId: task.sessionId, createOrGetSession }).catch(() => ({ targets: [] }));
      const optedOut = new Set(suppression?.targets || []);
      const targets = task.targets.filter((jid) => !optedOut.has(jid));
      const suppressed = task.targets.length - targets.length;
      if (!targets.length) return say(chatId, "Every selected group is on your opt-out list. Nothing was sent.");
      const progress = await say(chatId, "MULTI-LINK BROADCAST STARTED\nGroups: " + targets.length + "\nSuppressed by opt-out: " + suppressed + "\nLinks per group: " + task.urls.length + "\nPreparing paced delivery…");
      const messageId = progress?.message_id;
      void (async () => {
        let delivered = 0, failed = 0;
        for (let groupIndex = 0; groupIndex < targets.length; groupIndex++) {
          const groupJid = targets[groupIndex];
          for (let linkIndex = 0; linkIndex < task.urls.length; linkIndex++) {
            const url = task.urls[linkIndex], preview = task.previews[linkIndex];
            const caption = [task.caption, preview?.title, url].filter(Boolean).join("\n").slice(0, 1800);
            try {
              if (preview?.imageBase64) await entry.sock.sendMessage(groupJid, { image: Buffer.from(preview.imageBase64, "base64"), caption });
              else await entry.sock.sendMessage(groupJid, { text: caption });
              delivered++;
            } catch (error) { failed++; console.warn("[MULTI-LINK] Delivery failed:", error?.message || error); }
            if (!(groupIndex === targets.length - 1 && linkIndex === task.urls.length - 1)) await sleep(4500);
          }
          if (messageId) await api("editMessageText", { chat_id: chatId, message_id: messageId, text: "MULTI-LINK BROADCAST\n\nGroups: " + targets.length + "\nSuppressed: " + suppressed + "\nLinks: " + task.urls.length + "\nDelivered: " + delivered + "\nFailed: " + failed + "\nProgress: " + Math.round((groupIndex + 1) / targets.length * 100) + "%" }).catch(() => {});
        }
        await say(chatId, "MULTI-LINK BROADCAST COMPLETE\n\nDelivered: " + delivered + "\nFailed: " + failed + "\nGroups: " + targets.length + "\nSuppressed: " + suppressed + "\nLinks per group: " + task.urls.length);
      })().catch((error) => say(chatId, "Multi-link broadcast stopped: " + String(error?.message || error).slice(0, 220)).catch(() => {}));
      return;
    }
    if (data === "confirm_campaign") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_campaign" || task.expires < Date.now()) return say(chatId, "This campaign confirmation expired. Start again with /grouptarget or /campaign.");
      pending.delete(String(userId));
      if (!getSession(task.sessionId)?.sock?.user) return say(chatId, "Your WhatsApp session is no longer connected. Pair again.");
      return runCampaignRoute("/campaign/enqueue", chatId, userId, {
        targets: task.targets, text: task.text, audienceTag: task.audienceTag || undefined, cooldownDays: 7,
        mediaBase64: task.mediaBase64, mediaType: task.mediaType,
        ...(campaignSettings.get(String(userId)) || { minDelayMs: 4000, maxDelayMs: 8000 }),
      }, task.sessionId);
    }
    if (data === "statusschedules") {
      const rows = [...scheduledStatusJobs.values()].filter((job) => job.userId === String(userId) && job.status === "scheduled").sort((a, b) => a.dueAt - b.dueAt);
      return say(chatId, "SCHEDULED STATUS JOBS · " + rows.length + "\n\n" + (rows.map((job) => job.id + " · " + new Date(job.dueAt).toLocaleString() + " · " + (job.groupStatusAll ? "Group status · all groups" : job.groupJid ? "Group status" : "WhatsApp status")).join("\n") || "No pending status schedules.") + "\n\nCancel with /statusschedulecancel <job_id>.");
    }
    if (["confirm_status", "confirm_group_status", "confirm_dm"].includes(data)) {
      const task = pending.get(String(userId));
      const expectedType = data === "confirm_status" ? "confirm_status" : data === "confirm_group_status" ? "confirm_group_status" : "confirm_dm";
      if (!task || task.type !== expectedType || task.expires < Date.now()) return say(chatId, "This confirmation expired. Start the action again.");
      pending.delete(String(userId));
      const route = data === "confirm_status" ? "/status/publish" : data === "confirm_group_status" ? "/group/status" : "/message/send";
      const payload = data === "confirm_dm"
        ? { jid: task.jid, text: task.text }
        : { text: task.text, mediaBase64: task.mediaBase64, mediaType: task.mediaType, ...(data === "confirm_group_status" ? { groupJid: task.groupJid } : {}) };
      try {
        const result = await campaignRoute(route, payload, { sessionId: task.sessionId, createOrGetSession });
        return say(chatId, data === "confirm_status"
          ? "WhatsApp Status published successfully. Message ID: " + (result.messageId || "accepted")
          : data === "confirm_group_status"
            ? "Group status published successfully. Message ID: " + (result.messageId || "accepted")
            : "Message sent to " + task.jid + ". Message ID: " + (result.messageId || "accepted"), { reply_markup: menuKeyboard() });
      } catch (error) {
        return say(chatId, "Action failed: " + String(error.message || error).slice(0, 350), { reply_markup: menuKeyboard() });
      }
    }
    if (["confirm_gcast_all", "confirm_gstatus_all"].includes(data)) {
      const task = pending.get(String(userId));
      const expected = data === "confirm_gcast_all" ? "confirm_gcast_all" : "confirm_gstatus_all";
      if (!task || task.type !== expected || task.expires < Date.now()) return say(chatId, "This confirmation expired. Start again.");
      pending.delete(String(userId));
      if (!getSession(task.sessionId)?.sock?.user) return say(chatId, "Your WhatsApp session is offline. Reconnect and try again.");
      try {
        const started = await campaignRoute("/blast/start", {
          mode: data === "confirm_gcast_all" ? "gcast" : "gstatus",
          text: task.text,
          mediaBase64: task.mediaBase64,
          mediaType: task.mediaType,
          caption: task.text,
          delayMs: 5000
        }, { sessionId: task.sessionId, createOrGetSession });
        if (!started?.ok || !started.jobId) throw new Error(started?.error || "The group operation could not start.");
        const message = await say(chatId, "⚡ VOID SPAM · " + (data === "confirm_gcast_all" ? "GCAST" : "GROUP STATUS") + "\n\n🟢 RUNNING\nProgress: 0/" + started.total + "\nSent: 0 · Failed: 0\nCurrent: Preparing group queue\n\nJob: " + started.jobId);
        const messageId = message?.message_id;
        (async () => {
          let last = "";
          for (let attempt = 0; attempt < 720; attempt++) {
            await sleep(2500);
            const snapshot = await campaignRoute("/job/status", { jobId: started.jobId }, { sessionId: task.sessionId, createOrGetSession }).catch(() => null);
            const job = snapshot?.job;
            if (!job) continue;
            const processed = Number(job.processed || 0);
            const total = Number(job.total || started.total || 0);
            const percent = total ? Math.round(processed / total * 100) : 100;
            const body = "⚡ VOID SPAM · " + (job.type === "gstatus" ? "GROUP STATUS" : "GCAST") + "\n\n" + (job.status === "completed" ? "✅ COMPLETED" : job.status === "stopped" ? "⏹ STOPPED" : "🟢 RUNNING") + " · " + percent + "%\n" + "█".repeat(Math.round(percent / 10)) + "░".repeat(10 - Math.round(percent / 10)) + "\n\nProcessed: " + processed + "/" + total + "\nDelivered: " + Number(job.sent || 0) + "\nFailed: " + Number(job.failed || 0) + "\nRemaining: " + Math.max(0, total - processed) + "\nCurrent group: " + String(job.currentItem || "—").slice(0, 100) + "\n\nJob: " + started.jobId + (job.status === "completed" ? "\n\nFINAL REPORT\nDelivered: " + Number(job.sent || 0) + "\nFailed: " + Number(job.failed || 0) + "\nSkipped: " + Number(job.skipped || 0) : "");
            if (body !== last && messageId) {
              last = body;
              await api("editMessageText", { chat_id: chatId, message_id: messageId, text: body, disable_web_page_preview: true }).catch(() => {});
            }
            if (["completed", "stopped", "failed"].includes(job.status)) break;
          }
        })().catch((error) => console.error("[GROUP BLAST PROGRESS]", error?.message || error));
      } catch (error) {
        return say(chatId, "Could not start group operation: " + String(error?.message || error).slice(0, 300));
      }
      return;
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
          const cleanup = () => {
            if (updateQueues.get(queueKey) === task) updateQueues.delete(queueKey);
          };
          // Attach both handlers so cleanup itself never creates an unhandled
          // rejection if a future handler path unexpectedly throws.
          task.then(cleanup, cleanup);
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
    console.log("[TELEGRAM INIT] Starting Telegram controller; clearing any configured webhook.");
    let attempt = 0;
    while (!stopped) {
      try {
        await api("deleteWebhook", { drop_pending_updates: false });
        console.log("[TELEGRAM INIT] Webhook cleared; starting update polling.");
        break;
      } catch (error) {
        attempt++;
        const delay = Math.min(30000, 1000 * (2 ** Math.min(attempt - 1, 5)));
        console.error("[TELEGRAM INIT] Could not clear webhook (attempt " + attempt + "); retrying in " + delay + "ms:", error?.message || error);
        await sleep(delay, undefined, { signal: stopController.signal }).catch(() => {});
      }
    }
    if (stopped) return;

    // Telegram updates must not wait for D1, local reminder files, or cosmetic
    // bot-menu/profile calls. Those dependencies can be slow or unavailable on
    // a cold Render start; keeping them ahead of getUpdates leaves the bot deaf.
    console.log("[TELEGRAM] Control centre polling started.");
    poll().catch((error) => console.error("[TELEGRAM POLL FATAL]", error?.message || error));

    reminderTimer = setInterval(() => { void deliverDueReminders(); }, 15000);
    statusScheduleTimer = setInterval(() => { void runDueStatusSchedules(); }, 15000);
    statusScheduleTimer.unref?.();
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

    // Run optional startup work independently so one slow dependency cannot
    // prevent the other services from becoming available.
    const startupTasks = [
      ["reminders", () => loadReminders()],
      ["owner state", () => ownerStateReady],
      ["join queue", () => restoreJoinState()],
      ["status schedules", () => restoreStatusSchedules()],
      ["Telegram command menu", () => registerTelegramMenu()],
      ["Telegram bot profile", () => registerTelegramBrand()],
    ];
    for (const [name, run] of startupTasks) {
      Promise.resolve().then(run).catch((error) => {
        console.error("[TELEGRAM STARTUP] " + name + " initialization failed; command polling remains active:", error?.message || error);
      });
    }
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
      if (statusScheduleTimer) clearInterval(statusScheduleTimer);
      if (stateCleanupTimer) clearInterval(stateCleanupTimer);
      stopController.abort(new Error("Telegram controller stopping"));
      activePollController?.abort(new Error("Telegram long poll cancelled for shutdown"));
    },
  };
}
