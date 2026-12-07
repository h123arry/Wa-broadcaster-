import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.telegram.org";
const MAX_JOIN_BATCH = 200;
const JOIN_DELAY_MS = 4000;

export function startTelegramController({ requestPairingForSession, createOrGetSession, getSession, sessions, engine }) {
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
  const pending = new Map();
  const lastAction = new Map();
  let offset = 0;
  let stopped = false;

  async function api(method, payload = {}) {
    const response = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.description || `Telegram API ${response.status}`);
    return data.result;
  }

  function sessionIdFor(userId) {
    return `tg_${String(userId).replace(/[^0-9]/g, "")}`;
  }

  function isOwner(userId) {
    return ownerIds.has(String(userId));
  }

  async function say(chatId, text, extra = {}) {
    return api("sendMessage", {
      chat_id: chatId,
      text: String(text).slice(0, 3900),
      disable_web_page_preview: true,
      ...extra,
    });
  }

  function menuKeyboard() {
    return {
      inline_keyboard: [
        [{ text: "🔗 Pair WhatsApp", callback_data: "pair" }, { text: "📡 Connection status", callback_data: "status" }],
        [{ text: "👥 My groups", callback_data: "groups" }, { text: "➕ Join groups", callback_data: "join" }],
        [{ text: "⚡ WhatsApp commands", callback_data: "commands" }, { text: "❔ Help", callback_data: "help" }],
        [{ text: "🔒 Disconnect session", callback_data: "logout" }],
      ],
    };
  }

  async function showMenu(chatId) {
    await say(chatId,
      "WA BROADCASTER CONTROL CENTRE\n\nYour Telegram account controls only its own linked WhatsApp session. Choose an action below.",
      { reply_markup: menuKeyboard() }
    );
  }

  async function handlePair(chatId, userId) {
    const sid = sessionIdFor(userId);
    const current = getSession(sid);
    if (current?.sock?.user) {
      await say(chatId, "This Telegram account already has a connected WhatsApp session. Use Connection status or Disconnect session.");
      return;
    }
    pending.set(String(userId), { type: "pair", sessionId: sid, expires: Date.now() + 5 * 60_000 });
    await say(chatId, "Send your WhatsApp number with country code, digits only. Example: 2348012345678\n\nYour pairing code will be sent only in this private Telegram chat. Never share it.");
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

  async function processText(message) {
    const chat = message.chat;
    const user = message.from;
    if (!chat || !user || chat.type !== "private") {
      if (chat?.id) await say(chat.id, "For account safety, use this controller in a private Telegram chat. Open the bot and send /start.");
      return;
    }
    const chatId = chat.id;
    const userKey = String(user.id);
    const text = String(message.text || "").trim();
    if (!text) return;

    const now = Date.now();
    const previous = lastAction.get(userKey) || 0;
    if (!text.startsWith("/") && now - previous < 700) return;
    lastAction.set(userKey, now);

    if (text === "/start" || text === "/menu") {
      await showMenu(chatId);
      return;
    }
    if (text === "/help") {
      await say(chatId, "Commands:\n/start - open the control menu\n/status - WhatsApp connection status\n/pair - pair your own WhatsApp account\n/groups - list groups your account has joined\n/join - submit invited group links\n\nWhatsApp command prefix: !\nKeep your pairing code private.");
      return;
    }

    const task = pending.get(userKey);
    if (task && task.expires < now) pending.delete(userKey);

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

    if (task?.type === "join" && task.expires >= now && !text.startsWith("/")) {
      const links = [...new Set(text.split(/\s+/).map((v) => {
        const match = v.match(/https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{15,}/i);
        return match ? match[0] : null;
      }).filter(Boolean))].slice(0, MAX_JOIN_BATCH);
      if (!links.length) {
        await say(chatId, "I couldn't find valid WhatsApp invite links. Send one link per line.");
        return;
      }
      pending.set(userKey, { type: "confirm_join", sessionId: task.sessionId, links, expires: Date.now() + 5 * 60_000 });
      await say(chatId, `I found ${links.length} unique invite link(s). Confirm to join them in sequence with a delay between attempts.`, {
        reply_markup: { inline_keyboard: [[{ text: "✅ Confirm join", callback_data: "confirm_join" }, { text: "Cancel", callback_data: "cancel" }]] },
      });
      return;
    }

    if (text === "/pair") return handlePair(chatId, user.id);
    if (text === "/status") return handleStatus(chatId, user.id);
    if (text === "/groups") return handleGroups(chatId, user.id);
    if (text === "/join") return handleJoin(chatId, user.id);
    await say(chatId, "Use the menu below to control your WhatsApp session.", { reply_markup: menuKeyboard() });
  }

  async function handleStatus(chatId, userId) {
    const entry = getSession(sessionIdFor(userId));
    if (!entry) return say(chatId, "No WhatsApp session yet. Choose Pair WhatsApp to get started.");
    const connected = Boolean(entry.sock?.user);
    await say(chatId, `WhatsApp: ${connected ? "CONNECTED" : String(entry.status || "NOT CONNECTED")}\nSession: ${entry.id}\nAccount: ${entry.sock?.user?.id || "Not linked"}\nPrefix: !`, { reply_markup: menuKeyboard() });
  }

  async function handleGroups(chatId, userId) {
    const entry = getSession(sessionIdFor(userId));
    if (!entry?.sock?.user) return say(chatId, "Pair WhatsApp first to view your groups.");
    try {
      const groups = await entry.sock.groupFetchAllParticipating();
      const list = Object.values(groups || {});
      const lines = list.slice(0, 60).map((g, i) => `${i + 1}. ${g.subject || "Unnamed group"} · ${g.participants?.length || 0} members`);
      await say(chatId, `Your WhatsApp groups: ${list.length}\n\n${lines.join("\n") || "No groups found."}${list.length > 60 ? "\n\nShowing the first 60 groups." : ""}`, { reply_markup: menuKeyboard() });
    } catch (error) {
      await say(chatId, `Couldn't load groups: ${error.message}`);
    }
  }

  async function handleCallback(query) {
    const userId = query.from?.id;
    const chatId = query.message?.chat?.id;
    const data = query.data;
    await api("answerCallbackQuery", { callback_query_id: query.id });
    if (!userId || !chatId) return;
    if (query.message?.chat?.type !== "private") return say(chatId, "Use the bot in a private chat.");

    if (data === "pair") return handlePair(chatId, userId);
    if (data === "status") return handleStatus(chatId, userId);
    if (data === "groups") return handleGroups(chatId, userId);
    if (data === "join") return handleJoin(chatId, userId);
    if (data === "help") return processText({ chat: { id: chatId, type: "private" }, from: { id: userId }, text: "/help" });
    if (data === "commands") {
      const count = engine.uniqueCommands().length;
      return say(chatId, `WhatsApp command library currently has ${count} active commands. Prefix: !\nSend !menu in WhatsApp to browse available commands.`, { reply_markup: menuKeyboard() });
    }
    if (data === "cancel") {
      pending.delete(String(userId));
      return say(chatId, "Cancelled.", { reply_markup: menuKeyboard() });
    }
    if (data === "confirm_join") {
      const task = pending.get(String(userId));
      if (!task || task.type !== "confirm_join" || task.expires < Date.now()) return say(chatId, "This confirmation expired. Start again with Join groups.");
      pending.delete(String(userId));
      const entry = getSession(task.sessionId);
      if (!entry?.sock?.user) return say(chatId, "Your WhatsApp session is no longer connected. Pair again.");
      await say(chatId, `Starting the join queue for ${task.links.length} invited group(s). I'll report each result.`);
      let joined = 0;
      let failed = 0;
      for (let i = 0; i < task.links.length; i++) {
        const match = task.links[i].match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
        if (!match) continue;
        try {
          await entry.sock.groupAcceptInvite(match[1]);
          joined++;
          await say(chatId, `Joined ${i + 1}/${task.links.length}`);
        } catch (error) {
          failed++;
          await say(chatId, `Could not join link ${i + 1}: ${String(error.message || error).slice(0, 180)}`);
        }
        if (i < task.links.length - 1) await sleep(JOIN_DELAY_MS);
      }
      return say(chatId, `Join queue finished. Joined: ${joined}. Failed: ${failed}. Total: ${task.links.length}.`, { reply_markup: menuKeyboard() });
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
  }

  async function poll() {
    while (!stopped) {
      try {
        const updates = await api("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
        for (const update of updates || []) {
          offset = update.update_id + 1;
          try {
            if (update.message) await processText(update.message);
            if (update.callback_query) await handleCallback(update.callback_query);
          } catch (error) {
            const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
            if (chatId) await say(chatId, `Action failed: ${error.message}`).catch(() => {});
            console.error("[TELEGRAM]", error?.message || error);
          }
        }
      } catch (error) {
        console.error("[TELEGRAM POLL]", error?.message || error);
        await sleep(3000);
      }
    }
  }

  api("deleteWebhook", { drop_pending_updates: false })
    .then(() => {
      console.log("[TELEGRAM] Control centre polling started.");
      poll().catch((error) => console.error("[TELEGRAM]", error?.message || error));
    })
    .catch((error) => console.error("[TELEGRAM INIT]", error?.message || error));

  return { stop: () => { stopped = true; } };
}
