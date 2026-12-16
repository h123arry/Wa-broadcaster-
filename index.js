import { handlePromoRoute, handleBlastAndJoinRoute, handleExtendedBridgeRoute, handleDirectPairRoute, restoreScheduledCampaigns, isCampaignOptedOut, isCampaignActive, setLegacyCampaignActive, assertSessionNotCampaignActive } from "./src/promoBridge.js";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import pino from "pino";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
} from "@whiskeysockets/baileys";
import { PluginEngine } from "./src/pluginEngine.js";
import { startTelegramController } from "./src/telegramController.js";
import { registerWhatsAppSessions } from "./src/reminderRuntime.js";
import { randomUUID, timingSafeEqual, createHash, createHmac } from "node:crypto";
import {
  createAccount, authenticateAccount, createAccountSession, resolveAccountSession, createEmailVerificationToken, verifyAccountEmail, findAccountByEmail, createPasswordResetToken, resetAccountPassword, createTelegramLinkCode, linkTelegramAccount, getLinkedTelegramAccount, unlinkTelegramAccountByUser, unlinkTelegramAccountByTelegram,
  revokeAccountSession, updateAccountProfile, updateAccountPassword, updateAccountAvatar,
  getOrCreateDefaultWorkspaceSession, createWorkspaceSession, listWorkspaceSessions,
  ownsWorkspaceSession, getAccountBillingStatus, saveAccountPayment, getAccountPayment, recordAccountPaymentSuccess, getTelegramPayment, recordTelegramPaymentSuccess, ACCOUNT_SESSION_COOKIE, ACCOUNT_SESSION_TTL_SECONDS,
} from "./src/accountAuth.js";
import { extractMessagePreview, findRecentMessage, normalizeContact, receiptLabel, validateOwnMessageAction, validatePoll, summarizeGroupReceipts, unwrapMessageContent } from "./src/inboxTools.js";
import { isInboxHistoryConfigured, loadInboxHistory, saveInboxHistory, loadInboxChatState, saveInboxChatState, loadInboxContactState, saveInboxContactState, updateInboxChatPreference, updateInboxContactPreference } from "./src/inboxHistoryStore.js";

const TG_BRIDGE_PORT = Number(process.env.TG_BRIDGE_PORT || 3099);
const PORT = Number(process.env.PORT || TG_BRIDGE_PORT);
const TG_BRIDGE_KEY = process.env.TG_BRIDGE_KEY || randomUUID();
const SESSIONS_ROOT = path.resolve(process.env.WA_SESSIONS_DIR || "./wa_sessions");
const VOID_SPAM_MENU_IMAGE_URL = "https://raw.githubusercontent.com/h123arry/Wa-broadcaster-/main/public/file_00000000cc708243b65965c500829d5e.png";


async function sendTransactionalEmail({ to, subject, text }) {
  const key = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.EMAIL_FROM || "").trim();
  if (!key || !from) throw new Error("Email delivery is not configured. The owner must set RESEND_API_KEY and EMAIL_FROM.");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [String(to)], subject, text }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || "The verification email could not be sent.");
  return result;
}
function publicAppUrl() {
  return String(process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
}
function paystackSecret() {
  return String(process.env.PAYSTACK_SECRET_KEY || "").trim();
}
function monthlyPriceKobo() {
  const amount = Number(process.env.VOID_SPAM_MONTHLY_PRICE_KOBO || 0);
  return Number.isSafeInteger(amount) && amount >= 100 ? amount : 0;
}
async function verifyPaystackTransaction(reference) {
  const secret = paystackSecret();
  if (!secret) throw new Error("Paystack is not configured yet.");
  const response = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(reference), {
    headers: { authorization: "Bearer " + secret },
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.status || !payload.data) {
    throw new Error(payload.message || "Paystack could not verify this payment.");
  }
  return payload.data;
}
function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}
function hmacBuffer(key, value) {
  return createHmac("sha256", key).update(value).digest();
}
async function uploadAccountAvatar(userId, mimeType, bytes) {
  const accountId = String(process.env.R2_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "").trim();
  const bucket = String(process.env.R2_BUCKET_NAME || "").trim();
  const accessKey = String(process.env.R2_ACCESS_KEY_ID || "").trim();
  const secretKey = String(process.env.R2_SECRET_ACCESS_KEY || "").trim();
  const publicBase = String(process.env.R2_PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
  if (!accountId || !bucket || !accessKey || !secretKey || !publicBase) {
    throw new Error("Profile image storage is not configured yet. The owner must configure the Cloudflare R2 bucket and access keys.");
  }
  const formats = {
    "image/jpeg": { ext: "jpg", valid: bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
    "image/png": { ext: "png", valid: bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) },
    "image/webp": { ext: "webp", valid: bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" },
  };
  const format = formats[mimeType];
  if (!format || !format.valid) throw new Error("The image content does not match a supported JPG, PNG or WebP file.");
  const key = "avatars/" + String(userId) + "/" + randomUUID() + "." + format.ext;
  const host = accountId + ".r2.cloudflarestorage.com";
  const canonicalUri = "/" + encodeURIComponent(bucket) + "/" + key.split("/").map(encodeURIComponent).join("/");
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(bytes);
  const canonicalHeaders = "content-type:" + mimeType + "\n" +
    "host:" + host + "\n" +
    "x-amz-content-sha256:" + payloadHash + "\n" +
    "x-amz-date:" + amzDate + "\n";
  const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = ["PUT", canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = dateStamp + "/auto/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const dateKey = hmacBuffer(Buffer.from("AWS4" + secretKey), dateStamp);
  const regionKey = hmacBuffer(dateKey, "auto");
  const serviceKey = hmacBuffer(regionKey, "s3");
  const signingKey = hmacBuffer(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  const response = await fetch("https://" + host + canonicalUri, {
    method: "PUT",
    headers: {
      "content-type": mimeType,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      authorization,
    },
    body: bytes,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Cloudflare R2 could not store the profile image (HTTP " + response.status + ").");
  return publicBase + "/" + key.split("/").map(encodeURIComponent).join("/");
}


const engine = new PluginEngine();
await engine.loadPlugins();

let telegramController = null;
const sessions = new Map();
const browserSessions = new Set(["default"]);
registerWhatsAppSessions(sessions);
const dashboardSessions = new Map();
const accountAuthAttempts = new Map();
function enforceAccountAuthRateLimit(key, limit = 8) {
  const now = Date.now();
  const normalized = String(key || "unknown").toLowerCase().slice(0, 300);
  const previous = accountAuthAttempts.get(normalized);
  if (!previous || previous.resetAt <= now) {
    accountAuthAttempts.set(normalized, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return true;
  }
  if (previous.count >= limit) return false;
  previous.count++;
  if (accountAuthAttempts.size > 5000) {
    for (const [entry, state] of accountAuthAttempts) if (state.resetAt <= now) accountAuthAttempts.delete(entry);
  }
  return true;
}

// Recent WhatsApp messages power the live dashboard inbox. Raw WhatsApp payloads
// stay bounded in process memory; only sanitized previews may be persisted to D1.
const inboxMessages = new Map();
const inboxContacts = new Map();
const inboxPresence = new Map();
const inboxPresenceSubscribed = new Map();
const inboxHistoryLoaded = new Map();
const INBOX_MESSAGE_LIMIT = 300;
const INBOX_CONTACT_LIMIT = 500;

async function restoreInboxHistory(sessionId) {
  if (inboxHistoryLoaded.has(sessionId)) return inboxHistoryLoaded.get(sessionId);
  const operation = (async () => {
    if (!isInboxHistoryConfigured()) return false;
    try {
      const stored = await loadInboxHistory(sessionId);
      if (Array.isArray(stored) && stored.length) {
        const current = inboxMessages.get(sessionId) || [];
        const merged = new Map();
        for (const item of stored) merged.set(item.jid + "|" + item.id, item);
        for (const item of current) merged.set(item.jid + "|" + item.id, item);
        const restored = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-INBOX_MESSAGE_LIMIT);
        inboxMessages.set(sessionId, restored);
      }
      return true;
    } catch (error) {
      // Allow the next inbox request to retry after a transient D1 failure.
      inboxHistoryLoaded.delete(sessionId);
      console.error("[INBOX HISTORY] Restore failed for " + sessionId + ":", error?.message || error);
      return false;
    }
  })();
  inboxHistoryLoaded.set(sessionId, operation);
  return operation;
}

function persistInboxHistory(sessionId) {
  if (!isInboxHistoryConfigured()) return;
  // Restore first so an early live event cannot overwrite history before it is loaded.
  restoreInboxHistory(sessionId)
    .then((restored) => restored ? saveInboxHistory(sessionId, inboxMessages.get(sessionId) || []) : false)
    .catch((error) => {
      console.error("[INBOX HISTORY] Save failed for " + sessionId + ":", error?.message || error);
    });
}
const activeLegacyBroadcasts = new Set();
let defaultSessionId = "default";

function sanitizeSessionId(raw) {
  const clean = String(raw || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean || "default";
}

function getSession(sessionId = defaultSessionId) {
  return sessions.get(sanitizeSessionId(sessionId)) || null;
}

async function getOrRestoreSession(rawSessionId = defaultSessionId) {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existing = getSession(sessionId);
  if (existing) return existing;
  try {
    await fs.access(path.join(SESSIONS_ROOT, sessionId, "creds.json"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return createOrGetSession(sessionId, { autoPromptCli: false });
}

async function waitForPairingReady(entry, timeoutMs = 45000) {
  if (entry?.pairingReady) return true;
  if (!entry?.pairingReadyPromise) return false;
  let timeout;
  const ready = await Promise.race([
    entry.pairingReadyPromise.then(() => true),
    new Promise((resolve) => { timeout = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timeout);
  return Boolean(ready && entry.pairingReady);
}

const sessionCreationLocks = new Map();

async function createOrGetSession(rawSessionId = "default", options = {}) {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existingOperation = sessionCreationLocks.get(sessionId);
  if (existingOperation) return existingOperation;
  const operation = createOrGetSessionUnlocked(sessionId, options);
  sessionCreationLocks.set(sessionId, operation);
  try {
    return await operation;
  } finally {
    if (sessionCreationLocks.get(sessionId) === operation) sessionCreationLocks.delete(sessionId);
  }
}

async function createOrGetSessionUnlocked(rawSessionId = "default", { autoPromptCli = false, forceNew = false } = {}) {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existing = sessions.get(sessionId);
  const resetLoggedOutSession = existing?.status === "logged_out";
  if (existing && !forceNew && !resetLoggedOutSession) return existing;
  if (existing) {
    existing.manualStop = true;
    try { existing.sock?.end?.(new Error("Session restart requested")); } catch {}
    sessions.delete(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  const authDir = path.join(SESSIONS_ROOT, sessionId);
  // A 401/logged-out session has invalid WhatsApp credentials. Remove only
  // that session's stale auth files before allowing a fresh pairing attempt.
  if (resetLoggedOutSession || forceNew) {
    await fs.rm(authDir, { recursive: true, force: true });
    console.warn(`[${sessionId}] Removed stale logged-out WhatsApp credentials before fresh pairing.`);
  }
  await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
  await fs.chmod(authDir, 0o700).catch(() => {});

  const entry = {
    id: sessionId,
    authDir,
    sock: null,
    status: "starting",
    lastDisconnectCode: null,
    pairingRequested: false,
    pairingInFlight: false,
    lastPairPhone: "",
    lastPairCode: "",
    restarting: false,
    manualStop: false,
    wasConnected: false,
    pairingReady: false,
    pairingReadyPromise: null,
    resolvePairingReady: null,
    pairingCodeIssuedAt: 0,
  };
  sessions.set(sessionId, entry);

  async function bootSocket() {
    if (entry.restarting) return;
    entry.restarting = true;
    try {
      entry.pairingReady = false;
      entry.pairingReadyPromise = new Promise((resolve) => { entry.resolvePairingReady = resolve; });
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      inboxPresenceSubscribed.set(sessionId, new Set());
      const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        browser: Browsers.ubuntu("Chrome"),
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000,
        syncFullHistory: false,
        markOnlineOnConnect: false,
      });

      entry.sock = sock;
      entry.status = state.creds.registered ? "connecting" : "awaiting_pairing";

      sock.ev.on("creds.update", saveCreds);

      const rememberContacts = (contacts) => {
        const cache = inboxContacts.get(sessionId) || new Map();
        for (const contact of contacts || []) {
          const normalized = normalizeContact(contact);
          if (normalized) cache.set(normalized.id, { ...cache.get(normalized.id), ...normalized, updatedAt: Date.now() });
        }
        while (cache.size > INBOX_CONTACT_LIMIT) cache.delete(cache.keys().next().value);
        inboxContacts.set(sessionId, cache);
      };
      sock.ev.on("contacts.upsert", rememberContacts);
      sock.ev.on("contacts.update", rememberContacts);
      sock.ev.on("messages.update", (updates) => {
        const recent = inboxMessages.get(sessionId) || [];
        for (const event of updates || []) {
          const key = event?.key;
          const update = event?.update || {};
          if (!key?.id || !key?.remoteJid || update.status === undefined) continue;
          const item = recent.find((candidate) => candidate.id === String(key.id) && candidate.jid === String(key.remoteJid));
          if (item) item.receipt = receiptLabel(update.status);
        }
        persistInboxHistory(sessionId);
      });

      sock.ev.on("presence.update", ({ id, presences }) => {
        const jid = String(id || "");
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) return;
        const rows = Object.values(presences || {});
        const active = rows.filter((item) => ["composing", "recording"].includes(String(item?.lastKnownPresence || "")));
        const online = rows.filter((item) => String(item?.lastKnownPresence || "") === "available");
        const lastSeenValues = rows.map((item) => Number(item?.lastSeen || 0)).filter((value) => Number.isFinite(value) && value > 0);
        const state = active.some((item) => item.lastKnownPresence === "recording") ? "recording" : active.length ? "typing" : online.length ? "online" : "offline";
        let cache = inboxPresence.get(sessionId);
        if (!cache) { cache = new Map(); inboxPresence.set(sessionId, cache); }
        cache.set(jid, { state, typingCount: active.length, onlineCount: online.length, lastSeen: lastSeenValues.length ? Math.max(...lastSeenValues) : null, updatedAt: Date.now() });
      });

      sock.ev.on("message-receipt.update", (updates) => {
        const recent = inboxMessages.get(sessionId) || [];
        for (const event of updates || []) {
          const key = event?.key;
          const receipt = event?.receipt || {};
          const userJid = String(receipt.userJid || "");
          if (!key?.id || !key?.remoteJid || !userJid) continue;
          const item = recent.find((candidate) => candidate.id === String(key.id) && candidate.jid === String(key.remoteJid));
          if (!item) continue;
          item.groupReceipts ||= {};
          item.groupReceipts[userJid] = {
            delivered: Boolean(receipt.receiptTimestamp || receipt.readTimestamp || receipt.playedTimestamp),
            read: Boolean(receipt.readTimestamp || receipt.playedTimestamp),
            played: Boolean(receipt.playedTimestamp),
          };
        }
        persistInboxHistory(sessionId);
      });

      sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
          entry.pairingReady = true;
          entry.resolvePairingReady?.();
          entry.resolvePairingReady = null;
          console.log(`[${sessionId}] WhatsApp pairing handshake is ready.`);
        }
        if (connection === "close") {
          inboxPresence.delete(sessionId);
          inboxPresenceSubscribed.delete(sessionId);
          entry.pairingInFlight = false;
          entry.pairingCodeIssuedAt = 0;
          const statusCode = lastDisconnect?.error?.output?.statusCode ?? null;
          entry.lastDisconnectCode = statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut && !entry.manualStop;
          const wasConnected = entry.wasConnected;
          entry.wasConnected = false;
          entry.status = shouldReconnect ? `reconnecting_${statusCode || "close"}` : "logged_out";
          if (wasConnected) telegramController?.notifyConnection?.(sessionId, "disconnected", { statusCode });
          const disconnectError = lastDisconnect?.error;
          console.error(`[${sessionId}] WhatsApp disconnected`, JSON.stringify({
            statusCode,
            errorName: disconnectError?.name || null,
            errorMessage: String(disconnectError?.message || "").slice(0, 180),
            reconnect: shouldReconnect,
          }));
          if (shouldReconnect) {
            setTimeout(() => {
              entry.restarting = false;
              bootSocket().catch((e) => console.error(`[${sessionId}] Reconnect error:`, e?.message || e));
            }, 2200);
          } else {
            entry.restarting = false;
          }
        } else if (connection === "open") {
          entry.pairingInFlight = false;
          entry.pairingRequested = false;
          entry.status = "connected";
          entry.wasConnected = true;
          entry.lastDisconnectCode = null;
          entry.pairingCodeIssuedAt = 0;
          telegramController?.notifyConnection?.(sessionId, "connected", { user: sock.user || null });
          console.log(`[${sessionId}] WhatsApp connected.`);
        }
      });

      sock.ev.on("messages.upsert", async ({ messages }) => {
        // Keep a bounded preview of every event in the upsert batch, including
        // outgoing messages, without persisting private message bodies to disk.
        const recent = inboxMessages.get(sessionId) || [];
        for (const inboxMsg of messages || []) {
          if (!inboxMsg?.message || !inboxMsg.key?.remoteJid) continue;
          const body = unwrapMessageContent(inboxMsg.message);
          const preview = extractMessagePreview(inboxMsg.message);
          recent.push({
            id: String(inboxMsg.key.id || randomUUID()),
            jid: String(inboxMsg.key.remoteJid),
            chatName: String(inboxMsg.pushName || "").slice(0, 100),
            sender: String(inboxMsg.key.participant || inboxMsg.key.remoteJid).slice(0, 100),
            text: String(preview || "[Message]").slice(0, 4000),
            fromMe: Boolean(inboxMsg.key.fromMe),
            isGroup: String(inboxMsg.key.remoteJid).endsWith("@g.us"),
            timestamp: Number(inboxMsg.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000,
            receipt: inboxMsg.key.fromMe ? "sent" : "received",
            isDeleted: false,
            // Keep the original message only in bounded process memory so the browser can
            // request a genuine WhatsApp quoted reply without storing message history.
            rawKey: inboxMsg.key ? {
              remoteJid: String(inboxMsg.key.remoteJid || ""),
              id: String(inboxMsg.key.id || ""),
              fromMe: Boolean(inboxMsg.key.fromMe),
              ...(inboxMsg.key.participant ? { participant: String(inboxMsg.key.participant) } : {}),
            } : null,
            rawMessage: inboxMsg.message,
          });
        }
        if (recent.length > INBOX_MESSAGE_LIMIT) recent.splice(0, recent.length - INBOX_MESSAGE_LIMIT);
        inboxMessages.set(sessionId, recent);
        persistInboxHistory(sessionId);
        const msg = messages?.[0];
        if (!msg?.message) return;
        const jid = msg.key?.remoteJid;
        if (!jid) return;

        const message = msg.message;
        const contextInfo =
          message.extendedTextMessage?.contextInfo ||
          message.imageMessage?.contextInfo ||
          message.videoMessage?.contextInfo ||
          message.documentMessage?.contextInfo ||
          message.buttonsResponseMessage?.contextInfo ||
          message.listResponseMessage?.contextInfo ||
          {};
        const text =
          message.conversation ||
          message.extendedTextMessage?.text ||
          message.imageMessage?.caption ||
          message.videoMessage?.caption ||
          message.documentMessage?.caption ||
          message.buttonsResponseMessage?.selectedDisplayText ||
          message.listResponseMessage?.title ||
          "";
        const sender = msg.key.participant || msg.key.remoteJid;
        if (msg.key.fromMe) return;
        telegramController?.notifyIncomingMessage?.(sessionId, msg);
        const isGroup = jid.endsWith("@g.us");
        const quoted = contextInfo.quotedMessage || {};
        const quotedText =
          quoted.conversation ||
          quoted.extendedTextMessage?.text ||
          quoted.imageMessage?.caption ||
          quoted.videoMessage?.caption ||
          quoted.documentMessage?.caption ||
          "";
        const ctx = {
          sock, jid, msg, text, sender, isGroup,
          mentions: Array.isArray(contextInfo.mentionedJid) ? contextInfo.mentionedJid : [],
          quotedSender: contextInfo.participant || null,
          quotedText,
          fromMe: Boolean(msg.key.fromMe),
          sessionId,
          engine,
          sessions,
          session: sessions.get(sessionId) || null,
        };

        const prefix = engine.config.prefix || "!";
        if (text.startsWith(prefix)) {
          const withoutPrefix = text.slice(prefix.length).trim();
          const [cmdName, ...rest] = withoutPrefix.split(/\s+/);
          const args = rest.join(" ");
          if (cmdName === "reload") {
            const res = await engine.loadPlugins();
            await sock.sendMessage(jid, { text: `Reloaded: ${res.plugins} plugins, ${res.commands} commands.` });
            return;
          }
          if (cmdName === "menu") {
            const menuText = engine.buildMenu(args);
            try {
              await sock.sendMessage(jid, {
                image: { url: VOID_SPAM_MENU_IMAGE_URL },
                caption: "⚡⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 · 𝗪𝗛𝗔𝗧𝗦𝗔𝗣𝗣 𝗖𝗢𝗡𝗧𝗥𝗢𝗟𝗟𝗘𝗥\nOfficial bot menu",
              });
            } catch (imageError) {
              console.warn("[VOID SPAM MENU] WhatsApp artwork delivery failed; sending text menu:", imageError?.message || imageError);
            }
            await sock.sendMessage(jid, { text: menuText });
            return;
          }
          const handled = await engine.handleCommand(cmdName?.toLowerCase(), args, ctx).catch((error) => {
            console.error(`[PLUGIN ${cmdName || "unknown"}]`, error?.message || error);
            return false;
          });
          if (!handled) await engine.runAutoDetectors(ctx);
          return;
        }

        await engine.runAutoDetectors(ctx);
      });

      if (autoPromptCli && !sock.authState.creds.registered && !entry.pairingRequested && !entry.pairingInFlight) {
        entry.pairingRequested = true;
        entry.pairingInFlight = true;
        setTimeout(async () => {
          let rl;
          try {
            rl = readline.createInterface({ input, output });
            const ans = await rl.question(`[${sessionId}] Enter WhatsApp phone number (country code + digits, no +): `);
            rl.close();
            rl = null;
            const phone = String(ans || "").replace(/\D/g, "");
            if (!phone || phone.length < 8) {
              entry.pairingRequested = false;
              entry.pairingInFlight = false;
              console.log("Invalid phone number.");
              return;
            }
            entry.lastPairPhone = phone;
            const pairingReady = await waitForPairingReady(entry, 45000);
            if (!pairingReady || entry.sock !== sock) throw new Error("WhatsApp pairing handshake did not become ready. Please try again.");
            const code = await sock.requestPairingCode(phone);
            entry.lastPairCode = code;
            entry.pairingInFlight = false;
            console.log(`\nPAIRING CODE FOR +${phone}: ${code}\n`);
          } catch (err) {
            if (rl) rl.close();
            entry.pairingInFlight = false;
            entry.pairingRequested = false;
            console.error("[PAIR ERROR]", err?.message || err);
          }
        }, 1800);
      }
    } finally {
      entry.restarting = false;
    }
  }

  entry.reconnectNow = async () => {
    if (entry.status === "logged_out") throw new Error("WhatsApp has revoked this session. A fresh pairing is required; reconnect cannot restore revoked credentials.");
    if (entry.reconnectPromise) return entry.reconnectPromise;
    entry.reconnectPromise = (async () => {
      entry.manualStop = true;
      try { entry.sock?.end?.(new Error("Manual reconnect requested")); } catch {}
      await new Promise((resolve) => setTimeout(resolve, 350));
      entry.manualStop = false;
      entry.restarting = false;
      await bootSocket();
      return entry;
    })();
    try { return await entry.reconnectPromise; }
    finally { entry.reconnectPromise = null; }
  };

  await bootSocket();
  return entry;
}

async function reconnectWhatsAppSession(rawSessionId) {
  const sessionId = sanitizeSessionId(rawSessionId || defaultSessionId);
  assertSessionNotCampaignActive(sessionId, "reconnect");
  let entry = getSession(sessionId);
  if (!entry) {
    const authDir = path.join(SESSIONS_ROOT, sessionId);
    try { await fs.access(path.join(authDir, "creds.json")); }
    catch { throw new Error("No saved WhatsApp credentials were found for this session. Pair it once before using reconnect."); }
    entry = await createOrGetSession(sessionId, { autoPromptCli: false });
  }
  if (entry.status === "logged_out") throw new Error("WhatsApp has revoked this session. Reconnect cannot restore revoked credentials; pair this session again.");
  if (typeof entry.reconnectNow !== "function") throw new Error("Reconnect is not ready for this session yet. Wait a few seconds and try again.");
  await entry.reconnectNow();
  return { ok: true, sessionId, status: entry.status };
}

async function logoutWhatsAppSession(rawSessionId) {
  const sessionId = sanitizeSessionId(rawSessionId || defaultSessionId);
  const entry = getSession(sessionId);
  if (!entry) throw new Error(`Session '${sessionId}' not found`);
  assertSessionNotCampaignActive(sessionId, "log out");
  try {
    await entry.sock?.logout?.();
  } catch {}
  await fs.rm(entry.authDir, { recursive: true, force: true });
  sessions.delete(sessionId);
  return { ok: true, sessionId, wiped: true };
}

async function requestPairingForSession(rawSessionId, rawPhone) {
  const sessionId = sanitizeSessionId(rawSessionId || defaultSessionId);
  if (!/^tg_/i.test(sessionId)) browserSessions.add(sessionId);
  const phone = String(rawPhone || "").replace(/\D/g, "");
  if (!phone || phone.length < 8) {
    throw new Error("Invalid phone number. Include country code and digits only (no +).");
  }

  const current = getSession(sessionId);
  if (current?.status === "connected" && current?.sock?.user && (current.sock.ws?.isOpen === true || current.sock.ws?.readyState === 1)) throw new Error("This WhatsApp account is already connected. Use /status instead.");
  const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
  if (entry.pairingInFlight) {
    throw new Error("A pairing request is already in progress for this session.");
  }
  if (entry.pairingCodeIssuedAt && Date.now() - entry.pairingCodeIssuedAt < 180000) {
    throw new Error("A pairing code was already issued for this session. Use that code first; requesting another code can invalidate the active pairing.");
  }

  entry.pairingInFlight = true;
  entry.pairingRequested = true;
  entry.lastPairPhone = phone;

  try {
    const pairingReady = await waitForPairingReady(entry, 45000);
    if (!pairingReady || !entry.sock?.requestPairingCode) {
      throw new Error("WhatsApp did not emit its pairing-ready event within 45 seconds. No pairing code was requested.");
    }
    const code = await entry.sock.requestPairingCode(phone);
    entry.lastPairCode = code;
    entry.pairingCodeIssuedAt = Date.now();
    entry.pairingInFlight = false;
    return { sessionId, phone, code };
  } catch (err) {
    entry.pairingInFlight = false;
    entry.pairingRequested = false;
    const details = {
      name: err?.name || "Error",
      message: err?.message || String(err),
      statusCode: err?.output?.statusCode ?? err?.statusCode ?? null,
      data: err?.data ?? null,
      payload: err?.output?.payload ?? null,
      cause: err?.cause?.message ?? null,
    };
    console.error(`[${sessionId}] Pairing request failed:`, JSON.stringify({ name: details.name, statusCode: details.statusCode, message: String(details.message || "").slice(0, 180) }));
    const hint = details.statusCode === 401
      ? "WhatsApp rejected the current session (401). Run /pair again; the bot will clear that logged-out session and start a fresh link."
      : details.statusCode
        ? `WhatsApp returned error ${details.statusCode}. Please retry /pair once; if it repeats, send this error code to support.`
        : "The pairing request failed before a code was returned. Please retry /pair once.";
    const publicError = new Error(`${hint} Details: ${details.message}`);
    publicError.cause = err;
    throw publicError;
  }
}

async function restoreSavedTelegramSessions() {
  await fs.mkdir(SESSIONS_ROOT, { recursive: true, mode: 0o700 });
  await fs.chmod(SESSIONS_ROOT, 0o700).catch(() => {});
  let entries = [];
  try {
    entries = await fs.readdir(SESSIONS_ROOT, { withFileTypes: true });
  } catch (error) {
    console.error("[SESSIONS] Could not read session storage:", error?.message || error);
    return;
  }

  for (const item of entries) {
    if (!item.isDirectory()) continue;
    const isTelegramSession = /^tg_\d+(?:_[a-zA-Z0-9_-]{2,20})?$/.test(item.name);
    const isBrowserSession = /^[a-zA-Z0-9_-]{2,24}$/.test(item.name) && !/^tg_/i.test(item.name);
    if (!isTelegramSession && !isBrowserSession) continue;
    const authDir = path.join(SESSIONS_ROOT, item.name);
    try {
      await fs.access(path.join(authDir, "creds.json"));
      if (isBrowserSession) browserSessions.add(item.name);
      console.log(`[SESSIONS] Restoring saved WhatsApp session ${item.name}`);
      await createOrGetSession(item.name, { autoPromptCli: false });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        console.error(`[SESSIONS] Restore failed for ${item.name}:`, error?.message || error);
      }
    }
  }
}

const httpServer = http.createServer((req, res) => {
  // Normalize the request path so query strings and trailing slashes do not
  // accidentally bypass the dashboard and API route matching.
  const pathname = new URL(req.url || "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";
  if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard")) {
    fs.readFile(path.join(process.cwd(), "public", "dashboard.html"), "utf8")
      .then((html) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
      })
      .catch(() => {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Dashboard files are missing. Redeploy the latest repository commit.");
      });
    return;
  }
  if (req.method === "GET" && ["/manifest.webmanifest", "/sw.js", "/app-icon.png"].includes(pathname)) {
    const assets = {
      "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8", cache: "public, max-age=3600" },
      "/sw.js": { file: "sw.js", type: "application/javascript; charset=utf-8", cache: "no-cache" },
      "/app-icon.png": { file: "file_00000000cc708243b65965c500829d5e.png", type: "image/png", cache: "public, max-age=86400" },
    };
    const asset = assets[pathname];
    fs.readFile(path.join(process.cwd(), "public", asset.file))
      .then((bytes) => {
        res.writeHead(200, {
          "Content-Type": asset.type,
          "Cache-Control": asset.cache,
          ...(pathname === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
        });
        res.end(bytes);
      })
      .catch(() => {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("App asset not found.");
      });
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json", Allow: "GET, POST" });
    return res.end(JSON.stringify({ ok: false, error: "Method not allowed. Open the dashboard at /" }));
  }
  const cookieParts = String(req.headers.cookie || "").split(";").map((part) => part.trim());
  const legacyCookieToken = cookieParts.find((part) => part.startsWith("wb_session="))?.slice("wb_session=".length) || "";
  const accountCookieToken = cookieParts.find((part) => part.startsWith(ACCOUNT_SESSION_COOKIE + "="))?.slice((ACCOUNT_SESSION_COOKIE + "=").length) || "";
  const cookieExpiry = dashboardSessions.get(legacyCookieToken);
  const dashboardAuthorized = Boolean(legacyCookieToken && cookieExpiry && cookieExpiry > Date.now());
  if (legacyCookieToken && cookieExpiry && cookieExpiry <= Date.now()) dashboardSessions.delete(legacyCookieToken);
  const suppliedKey = Buffer.from(String(req.headers["x-bridge-key"] || ""));
  const expectedKey = Buffer.from(TG_BRIDGE_KEY);
  const bridgeAuthorized = suppliedKey.length === expectedKey.length && timingSafeEqual(suppliedKey, expectedKey);
  const publicAccountPaths = new Set(["/account/register", "/account/login", "/account/me", "/account/verify-email", "/account/verification/resend", "/account/password/request-reset", "/account/password/reset", "/billing/webhook"]);
  if (!publicAccountPaths.has(pathname) && pathname !== "/dashboard/login" && !dashboardAuthorized && !bridgeAuthorized && !accountCookieToken) {
    res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "Sign in or create your VOID SPAM account first." }));
  }
  let body = "";
  let bodyTooLarge = false;
  const maxBodyBytes = ["/telegram-command", "/status", "/send", "/blast/start"].includes(pathname) ? 22 * 1024 * 1024 : pathname === "/account/avatar" ? 7 * 1024 * 1024 : 1024 * 1024;
  req.on("data", (chunk) => {
    if (bodyTooLarge) return;
    body += chunk;
    if (Buffer.byteLength(body) > maxBodyBytes) {
      bodyTooLarge = true;
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Request body exceeds the configured request limit" }));
      req.destroy();
    }
  });
  req.on("end", async () => {
    if (bodyTooLarge) return;
    try {
      const payload = body ? JSON.parse(body) : {};

      const accountUser = accountCookieToken ? await resolveAccountSession(accountCookieToken) : null;
      const billingStatus = accountUser ? await getAccountBillingStatus(accountUser.id) : null;
      const billingExemptPaths = new Set(["/account/me", "/account/profile", "/account/password", "/account/avatar", "/account/logout", "/account/verify-email", "/account/verification/resend", "/account/password/request-reset", "/account/password/reset", "/account/telegram/link-code", "/account/telegram/link-status", "/account/telegram/unlink", "/dashboard/logout", "/billing/status", "/billing/initialize", "/billing/verify"]);
      if (accountUser && !billingStatus.active && !billingExemptPaths.has(pathname)) {
        res.writeHead(402, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: false, error: "An active VOID SPAM subscription is required. Open Account → Subscription to continue.", code: "SUBSCRIPTION_REQUIRED" }));
      }

      if (pathname === "/billing/webhook") {
        const secret = paystackSecret();
        const signature = String(req.headers["x-paystack-signature"] || "");
        if (!secret || !signature) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false }));
        }
        const expected = createHmac("sha512", secret).update(body).digest("hex");
        const receivedBytes = Buffer.from(signature);
        const expectedBytes = Buffer.from(expected);
        if (receivedBytes.length !== expectedBytes.length || !timingSafeEqual(receivedBytes, expectedBytes)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false }));
        }
        if (payload?.event === "charge.success" && payload?.data?.reference) {
          const payment = await getAccountPayment(payload.data.reference);
          if (payment) {
            const transaction = await verifyPaystackTransaction(payment.reference);
            if (transaction.status === "success" && Number(transaction.amount) === Number(payment.amount_kobo) && String(transaction.currency) === "NGN" && String(transaction.customer?.email || "").toLowerCase() === String(payment.email || "").toLowerCase()) {
              await recordAccountPaymentSuccess({
                reference: payment.reference, userId: payment.user_id,
                amountKobo: transaction.amount,
                paidAt: Number(transaction.paid_at ? Date.parse(transaction.paid_at) : Date.now()),
              });
            }
          } else {
            const telegramPayment = await getTelegramPayment(payload.data.reference);
            if (telegramPayment) {
              const transaction = await verifyPaystackTransaction(telegramPayment.reference);
              if (transaction.status === "success" && Number(transaction.amount) === Number(telegramPayment.amount_kobo) && String(transaction.currency) === "NGN" && String(transaction.customer?.email || "").toLowerCase() === String(telegramPayment.email || "").toLowerCase()) {
                await recordTelegramPaymentSuccess({
                  reference: telegramPayment.reference, telegramId: telegramPayment.telegram_id,
                  amountKobo: transaction.amount,
                  paidAt: Number(transaction.paid_at ? Date.parse(transaction.paid_at) : Date.now()),
                });
              }
            }
          }
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ received: true }));
      }

      if (pathname === "/billing/status") {
        if (!accountUser) throw new Error("Sign in to view subscription status.");
        return res.end(JSON.stringify({
          ok: true, ...billingStatus, configured: Boolean(paystackSecret() && monthlyPriceKobo()),
          amountKobo: monthlyPriceKobo(), currency: "NGN", periodDays: 30,
        }));
      }

      if (pathname === "/billing/initialize") {
        if (!accountUser) throw new Error("Sign in before starting a subscription.");
        const amount = monthlyPriceKobo();
        const secret = paystackSecret();
        const appUrl = String(process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
        if (!amount || !secret || !appUrl) throw new Error("Paid access is not configured. The owner must set PAYSTACK_SECRET_KEY, VOID_SPAM_MONTHLY_PRICE_KOBO and PUBLIC_APP_URL.");
        const response = await fetch("https://api.paystack.co/transaction/initialize", {
          method: "POST",
          headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
          body: JSON.stringify({
            email: accountUser.email, amount, currency: "NGN",
            callback_url: appUrl + "/?payment=complete",
            metadata: { user_id: accountUser.id, plan: "monthly_access", period_days: 30 },
          }),
          signal: AbortSignal.timeout(15000),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.status || !result.data?.authorization_url || !result.data?.reference) {
          throw new Error(result.message || "Could not start Paystack checkout.");
        }
        await saveAccountPayment({ reference: result.data.reference, userId: accountUser.id, amountKobo: amount, currency: "NGN" });
        return res.end(JSON.stringify({ ok: true, authorizationUrl: result.data.authorization_url, reference: result.data.reference }));
      }

      if (pathname === "/billing/verify") {
        if (!accountUser) throw new Error("Sign in to verify this payment.");
        const reference = String(payload.reference || "").trim();
        const payment = await getAccountPayment(reference);
        if (!payment || payment.user_id !== accountUser.id) throw new Error("Payment reference does not belong to your account.");
        const transaction = await verifyPaystackTransaction(reference);
        if (transaction.status !== "success") throw new Error("Payment has not been completed yet.");
        if (Number(transaction.amount) !== Number(payment.amount_kobo) || String(transaction.currency) !== "NGN") throw new Error("Payment amount or currency does not match your subscription.");
        if (String(transaction.customer?.email || "").toLowerCase() !== accountUser.email.toLowerCase()) throw new Error("The payment email does not match your VOID SPAM account.");
        const status = await recordAccountPaymentSuccess({
          reference, userId: accountUser.id, amountKobo: transaction.amount,
          paidAt: Number(transaction.paid_at ? Date.parse(transaction.paid_at) : Date.now()),
        });
        return res.end(JSON.stringify({ ok: true, ...status }));
      }

      if (!publicAccountPaths.has(pathname) && pathname !== "/dashboard/login" && !dashboardAuthorized && !bridgeAuthorized && !accountUser) {
        res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: false, error: "Your session expired. Please sign in again." }));
      }

      if (pathname === "/account/register") {
        if (!enforceAccountAuthRateLimit("register:" + String(payload.email || "" ), 4)) {
          res.writeHead(429, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: false, error: "Too many registration attempts. Please wait 15 minutes." }));
        }
        const user = await createAccount(payload);
        const token = await createEmailVerificationToken(user.id);
        const appUrl = publicAppUrl();
        if (!appUrl) throw new Error("PUBLIC_APP_URL must be configured before account verification emails can be sent.");
        await sendTransactionalEmail({
          to: user.email, subject: "Verify your VOID SPAM account",
          text: "Welcome to VOID SPAM. Verify your email within 24 hours using this link:\n\n" + appUrl + "/?verify_email=" + encodeURIComponent(token) + "\n\nIf you did not create this account, you can ignore this email.",
        });
        res.writeHead(201, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, verificationRequired: true, message: "Check your email for a verification link before signing in." }));
      }

      if (pathname === "/account/login") {
        if (!enforceAccountAuthRateLimit("login:" + String(payload.email || ""), 8)) {
          res.writeHead(429, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: false, error: "Too many sign-in attempts. Please wait 15 minutes." }));
        }
        const user = await authenticateAccount(payload);
        const session = await createAccountSession(user.id);
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": `${ACCOUNT_SESSION_COOKIE}=${session.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${ACCOUNT_SESSION_TTL_SECONDS}`,
        });
        return res.end(JSON.stringify({ ok: true, user }));
      }

      if (pathname === "/account/verify-email") {
        const user = await verifyAccountEmail(payload.token);
        const session = await createAccountSession(user.id);
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": `${ACCOUNT_SESSION_COOKIE}=${session.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${ACCOUNT_SESSION_TTL_SECONDS}`,
        });
        return res.end(JSON.stringify({ ok: true, user }));
      }

      if (pathname === "/account/verification/resend") {
        if (!enforceAccountAuthRateLimit("verify-resend:" + String(payload.email || ""), 4)) throw new Error("Too many requests. Please wait 15 minutes.");
        const user = await findAccountByEmail(payload.email);
        if (user) {
          const token = await createEmailVerificationToken(user.id);
          const appUrl = publicAppUrl();
          if (!appUrl) throw new Error("Email delivery is not configured.");
          await sendTransactionalEmail({ to: user.email, subject: "Verify your VOID SPAM account", text: "Verify your VOID SPAM account within 24 hours:\n\n" + appUrl + "/?verify_email=" + encodeURIComponent(token) });
        }
        return res.end(JSON.stringify({ ok: true, message: "If that account exists, a verification email has been sent." }));
      }

      if (pathname === "/account/password/request-reset") {
        if (!enforceAccountAuthRateLimit("password-reset:" + String(payload.email || ""), 4)) throw new Error("Too many requests. Please wait 15 minutes.");
        const token = await createPasswordResetToken(payload.email);
        if (token) {
          const user = await findAccountByEmail(payload.email);
          const appUrl = publicAppUrl();
          if (!appUrl) throw new Error("Email delivery is not configured.");
          await sendTransactionalEmail({ to: user.email, subject: "Reset your VOID SPAM password", text: "This password reset link expires in 30 minutes:\n\n" + appUrl + "/?reset_password=" + encodeURIComponent(token) + "\n\nIf you did not request this, ignore this email." });
        }
        return res.end(JSON.stringify({ ok: true, message: "If that account exists, a password reset email has been sent." }));
      }

      if (pathname === "/account/password/reset") {
        await resetAccountPassword(payload.token, payload.newPassword);
        return res.end(JSON.stringify({ ok: true, message: "Password reset. Sign in with your new password." }));
      }

      if (pathname === "/account/me") {
        if (!accountUser) {
          res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: false, error: "Sign in to continue." }));
        }
        return res.end(JSON.stringify({ ok: true, user: accountUser, billing: billingStatus }));
      }

      if (pathname === "/account/logout") {
        await revokeAccountSession(accountCookieToken);
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": `${ACCOUNT_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      if (pathname === "/account/profile") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        const user = await updateAccountProfile(accountUser.id, payload);
        return res.end(JSON.stringify({ ok: true, user }));
      }

      if (pathname === "/account/telegram/link-code") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        return res.end(JSON.stringify({ ok: true, ...(await createTelegramLinkCode(accountUser.id)) }));
      }

      if (pathname === "/account/telegram/link-status") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        return res.end(JSON.stringify({ ok: true, ...(await getLinkedTelegramAccount(accountUser.id)) }));
      }

      if (pathname === "/account/telegram/unlink") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        return res.end(JSON.stringify({ ok: true, ...(await unlinkTelegramAccountByUser(accountUser.id)) }));
      }

      if (pathname === "/account/avatar") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        const mimeType = String(payload.mimeType || "").toLowerCase();
        const encoded = String(payload.base64 || "");
        if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) || !encoded || encoded.length > 6 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          throw new Error("Choose a JPG, PNG or WebP profile image up to 4 MB.");
        }
        const bytes = Buffer.from(encoded, "base64");
        if (!bytes.length || bytes.length > 4 * 1024 * 1024) throw new Error("Profile images must be 4 MB or smaller.");
        const avatarUrl = await uploadAccountAvatar(accountUser.id, mimeType, bytes);
        const user = await updateAccountAvatar(accountUser.id, avatarUrl);
        return res.end(JSON.stringify({ ok: true, user }));
      }

      if (pathname === "/account/password") {
        if (!accountUser) throw new Error("Account sign-in is required.");
        await updateAccountPassword(accountUser.id, payload.currentPassword, payload.newPassword);
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": `${ACCOUNT_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
        });
        return res.end(JSON.stringify({ ok: true, reauthenticationRequired: true }));
      }

      if (pathname === "/dashboard/login") {
        const configuredPassword = String(process.env.DASHBOARD_PASSWORD || "");
        if (!configuredPassword) {
          res.writeHead(503, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false, error: "Legacy owner login is not configured. Use your VOID SPAM account." }));
        }
        const suppliedPassword = Buffer.from(String(payload.password || ""));
        const expectedPassword = Buffer.from(configuredPassword);
        const valid = suppliedPassword.length === expectedPassword.length && timingSafeEqual(suppliedPassword, expectedPassword);
        if (!valid) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: false, error: "Incorrect dashboard password." }));
        }
        const token = randomUUID();
        dashboardSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": `wb_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`,
        });
        return res.end(JSON.stringify({ ok: true, legacy: true }));
      }

      if (pathname === "/dashboard/logout") {
        dashboardSessions.delete(legacyCookieToken);
        await revokeAccountSession(accountCookieToken).catch(() => {});
        res.writeHead(200, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
          "Set-Cookie": "wb_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0, void_account=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      const accountWorkspace = accountUser ? await getOrCreateDefaultWorkspaceSession(accountUser.id) : null;
      const sessionId = sanitizeSessionId(payload.sessionId || accountWorkspace?.id || defaultSessionId);
      if (accountUser && ["/telegram-command", "/telegram-action", "/telegram-messages", "/reload"].includes(pathname)) {
        res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: false, error: "This control is reserved for the service owner. Use the Telegram bot from your own Telegram account." }));
      }
      if (accountUser && !["/session/create", "/sessions", "/command-library", "/telegram-info"].includes(pathname) &&
          !(await ownsWorkspaceSession(accountUser.id, sessionId))) {
        res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: false, error: "That WhatsApp workspace does not belong to your account." }));
      }

      if (pathname === "/session/create") {
        if (accountUser) {
          const created = await createWorkspaceSession(accountUser.id, payload.newSessionId);
          browserSessions.add(created.id);
          res.writeHead(201, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, session: created }));
        }
        const requested = String(payload.newSessionId || "").trim();
        if (!/^[a-zA-Z0-9_-]{2,24}$/.test(requested) || /^tg_/i.test(requested)) throw new Error("Choose a 2–24 character session name. The tg_ prefix is reserved for Telegram-owned sessions.");
        if (browserSessions.has(requested) || sessions.has(requested)) throw new Error("That session already exists. Select it from the session switcher.");
        browserSessions.add(requested);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, session: { id: requested, status: "not_paired", connected: false } }));
      }

      if (pathname === "/sessions") {
        const list = [];
        if (accountUser) {
          const owned = await listWorkspaceSessions(accountUser.id);
          for (const row of owned) {
            const entry = sessions.get(row.id);
            list.push({
              id: row.id, label: row.label,
              status: entry?.status || "not_paired",
              connected: Boolean(entry?.sock?.user),
              userId: entry?.sock?.user?.id || null,
              lastPairPhone: entry?.lastPairPhone || null,
              lastDisconnectCode: entry?.lastDisconnectCode || null,
            });
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, defaultSessionId: accountWorkspace.id, sessions: list }));
        }
        for (const [id, entry] of sessions.entries()) {
          if (/^tg_/i.test(id)) continue;
          browserSessions.add(id);
          list.push({ id, status: entry.status, connected: Boolean(entry.sock?.user), userId: entry.sock?.user?.id || null, lastPairPhone: entry.lastPairPhone || null, lastDisconnectCode: entry.lastDisconnectCode });
        }
        for (const id of browserSessions) if (!sessions.has(id)) list.push({ id, status: "not_paired", connected: false, userId: null, lastPairPhone: null, lastDisconnectCode: null });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, defaultSessionId, sessions: list }));
      }

      if (pathname === "/pair") {
        const result = await requestPairingForSession(sessionId, payload.phone);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, ...result }));
      }

      if (pathname === "/logout") {
        if (/^tg_/i.test(sessionId)) throw new Error("Telegram-owned WhatsApp sessions cannot be disconnected from the browser workspace.");
        const result = await logoutWhatsAppSession(sessionId);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify(result));
      }

      if (pathname === "/presence") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        const state = String(payload.state || "");
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid WhatsApp conversation is required.");
        if (!["composing", "recording", "paused"].includes(state)) throw new Error("Choose a supported chat presence state.");
        await entry.sock.sendPresenceUpdate(state, jid);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, state }));
      }

      if (pathname === "/message-action") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        const messageId = String(payload.messageId || "").trim();
        const action = String(payload.action || "");
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid WhatsApp conversation is required.");
        const target = findRecentMessage(inboxMessages.get(sessionId), jid, messageId);
        const validation = validateOwnMessageAction(target, action);
        if (!validation.ok) throw new Error(validation.error);
        if (action === "edit") {
          const text = String(payload.text || "").trim();
          if (!text || text.length > 4000) throw new Error("Edited messages must contain 1–4,000 characters.");
          const original = unwrapMessageContent(target.rawMessage || {});
          if (!original.conversation && !original.extendedTextMessage?.text) throw new Error("Only text messages can be edited from the web inbox.");
          await entry.sock.sendMessage(jid, { text, edit: target.rawKey });
          target.text = text;
          target.rawMessage = { conversation: text };
          target.edited = true;
        } else if (action === "delete") {
          await entry.sock.sendMessage(jid, { delete: target.rawKey });
          target.text = "This message was deleted";
          target.rawMessage = null;
          target.isDeleted = true;
        }
        persistInboxHistory(sessionId);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, action, messageId }));
      }

      if (pathname === "/inbox-media") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        const messageId = String(payload.messageId || "").trim();
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid WhatsApp conversation is required.");
        const target = findRecentMessage(inboxMessages.get(sessionId), jid, messageId);
        if (!target?.rawMessage || !target.rawKey || target.isDeleted) throw new Error("This media is no longer available in the live session cache.");
        const content = unwrapMessageContent(target.rawMessage);
        const mediaKind = content.imageMessage ? "image" : content.videoMessage ? "video" : content.audioMessage ? "audio" : content.documentMessage ? "document" : content.stickerMessage ? "sticker" : "";
        if (!mediaKind) throw new Error("This message does not contain downloadable media.");
        const mediaNode = content[mediaKind + "Message"];
        const mimeType = String(mediaNode?.mimetype || "").split(";")[0].trim();
        const allowed = /^(?:image\/(?:jpeg|png|webp|gif)|video\/mp4|audio\/(?:ogg|mpeg|mp4|webm)|application\/pdf)$/i;
        if (!allowed.test(mimeType)) throw new Error("This media type is not supported in the web inbox.");
        const declaredSize = Number(mediaNode?.fileLength || 0);
        if (declaredSize > 15 * 1024 * 1024) throw new Error("Media exceeds the 15 MB inbox preview limit.");
        const message = { key: target.rawKey, message: target.rawMessage, messageTimestamp: Math.floor(Number(target.timestamp || Date.now()) / 1000) };
        const mediaStream = await downloadMediaMessage(message, "stream", {}, { logger: pino({ level: "silent" }), reuploadRequest: entry.sock.updateMediaMessage });
        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of mediaStream) {
          const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += part.length;
          if (totalBytes > 15 * 1024 * 1024) {
            mediaStream.destroy?.();
            throw new Error("Media exceeds the 15 MB inbox preview limit.");
          }
          chunks.push(part);
        }
        const buffer = Buffer.concat(chunks, totalBytes);
        if (!buffer.length) throw new Error("Media is empty or unavailable.");
        res.writeHead(200, { "Content-Type": mimeType, "Content-Length": buffer.length, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" });
        return res.end(buffer);
      }

      if (pathname === "/forward-message") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const sourceJid = String(payload.sourceJid || "").trim();
        const targetJid = String(payload.targetJid || "").trim();
        const messageId = String(payload.messageId || "").trim();
        const validJid = /^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/;
        if (!validJid.test(sourceJid) || !validJid.test(targetJid)) throw new Error("Choose valid source and destination WhatsApp chats.");
        const target = findRecentMessage(inboxMessages.get(sessionId), sourceJid, messageId);
        if (!target?.rawMessage || target.isDeleted) throw new Error("This message is no longer available to forward. Refresh the conversation.");
        await entry.sock.sendMessage(targetJid, { forward: target.rawMessage });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, forwarded: true, targetJid }));
      }

      if (pathname === "/poll") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(jid)) throw new Error("Polls can only be created in a WhatsApp group.");
        const groups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
        if (!Object.prototype.hasOwnProperty.call(groups || {}, jid)) throw new Error("This group is not part of the selected WhatsApp account.");
        const poll = validatePoll(payload.question, payload.options, payload.selectableCount ?? 1);
        if (!poll.ok) throw new Error(poll.error);
        await entry.sock.sendMessage(jid, { poll: { name: poll.question, values: poll.options, selectableCount: poll.selectableCount } });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, posted: true }));
      }

      if (pathname === "/contact-action") {
        const jid = String(payload.jid || "").trim();
        const action = String(payload.action || "");
        if (!/^[1-9][0-9]{7,14}@s\.whatsapp\.net$/.test(jid)) throw new Error("A valid WhatsApp contact is required.");
        if (!["favorite", "note", "label"].includes(action)) throw new Error("Choose favorite, note or label.");
        if (!isInboxHistoryConfigured()) throw new Error("Contact organization needs the configured Cloudflare D1 store.");
        let value = typeof payload.value === "boolean" ? payload.value : null;
        if (action === "note") {
          value = String(payload.value || "").trim();
          if (value.length > 240) throw new Error("Contact notes must be 240 characters or fewer.");
        }
        if (action === "label") {
          value = String(payload.value || "").trim();
          if (value.length > 40) throw new Error("Contact labels must be 40 characters or fewer.");
        }
        const current = await updateInboxContactPreference(sessionId, jid, action, value);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, jid, state: current }));
      }

      if (pathname === "/contacts") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const cache = inboxContacts.get(sessionId) || new Map();
        const recent = inboxMessages.get(sessionId) || [];
        for (const item of recent) {
          if (!item.isGroup && item.jid.endsWith("@s.whatsapp.net") && !cache.has(item.jid)) {
            cache.set(item.jid, { id: item.jid, name: item.chatName || item.jid.split("@")[0], notify: "", verifiedName: "", updatedAt: item.timestamp });
          }
        }
        const contacts = [...cache.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ id, name, notify, verifiedName }) => ({ id, name, notify, verifiedName }));
        const contactState = isInboxHistoryConfigured() ? await loadInboxContactState(sessionId) : {};
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, contacts, contactState, source: "linked-session-contact-events-and-recent-conversations" }));
      }

      if (pathname === "/react") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        const messageId = String(payload.messageId || "").trim();
        const reaction = String(payload.reaction || "");
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid WhatsApp conversation is required.");
        if (!["👍", "❤️", "😂", "😮", "😢", "🙏"].includes(reaction)) throw new Error("Choose a supported reaction.");
        const target = (inboxMessages.get(sessionId) || []).find((item) => item.id === messageId && item.jid === jid && item.rawKey);
        if (!target) throw new Error("That message is no longer available to react to. Refresh the conversation.");
        await entry.sock.sendMessage(jid, { react: { text: reaction, key: target.rawKey } });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, reacted: true }));
      }

      if (pathname === "/status") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry) {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, sessionId, status: "not_paired", connected: false, user: null, groupCount: 0, commands: engine.commands?.size || 0, lastDisconnectCode: null }));
        }
        const sock = entry.sock;
        const groups = sock?.user ? await sock.groupFetchAllParticipating().catch(() => ({})) : {};
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          ok: true,
          sessionId,
          status: entry.status,
          connected: Boolean(sock?.user),
          user: sock?.user || null,
          groupCount: Object.keys(groups || {}).length,
          commands: engine.commands?.size || 0,
          lastDisconnectCode: entry.lastDisconnectCode,
        }));
      }

      if (pathname === "/inbox-chat-action") {
        const jid = String(payload.jid || "").trim();
        const action = String(payload.action || "");
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid WhatsApp conversation is required.");
        if (!["pin", "archive", "unread"].includes(action)) throw new Error("Choose pin, archive or unread.");
        if (!isInboxHistoryConfigured()) throw new Error("Chat organization needs the configured Cloudflare D1 store.");
        const field = action === "pin" ? "pinned" : action === "archive" ? "archived" : "unread";
        const value = typeof payload.value === "boolean" ? payload.value : null;
        const current = await updateInboxChatPreference(sessionId, jid, field, value);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, jid, state: current }));
      }

      if (pathname === "/inbox") {
        await restoreInboxHistory(sessionId);
        const recent = inboxMessages.get(sessionId) || [];
        const requestedJid = String(payload.jid || "").trim();
        const selected = requestedJid ? recent.filter((item) => item.jid === requestedJid) : recent;
        if (requestedJid.endsWith("@s.whatsapp.net")) {
          const subscribed = inboxPresenceSubscribed.get(sessionId) || new Set();
          if (!subscribed.has(requestedJid)) {
            const presenceEntry = await getOrRestoreSession(sessionId);
            if (presenceEntry?.sock?.presenceSubscribe) {
              await presenceEntry.sock.presenceSubscribe(requestedJid).catch(() => {});
              subscribed.add(requestedJid);
              inboxPresenceSubscribed.set(sessionId, subscribed);
            }
          }
        }
        const byChat = new Map();
        for (const item of recent) {
          const previous = byChat.get(item.jid);
          const unreadCount = !item.fromMe && !item.readMarkedAt ? 1 : 0;
          if (!previous) {
            byChat.set(item.jid, { jid: item.jid, name: item.chatName || item.jid, isGroup: item.isGroup, lastMessage: item.text, timestamp: item.timestamp, unreadCount });
          } else {
            previous.unreadCount += unreadCount;
            if (item.timestamp >= previous.timestamp) {
              previous.name = item.chatName || item.jid;
              previous.lastMessage = item.text;
              previous.timestamp = item.timestamp;
            }
          }
        }
        const chats = [...byChat.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, 100);
        const entry = payload.markRead ? await getOrRestoreSession(sessionId) : null;
        if (entry?.sock?.user && selected.length && typeof entry.sock.readMessages === "function") {
          const unread = selected.filter((item) => !item.fromMe && !item.readMarkedAt && item.rawKey).map((item) => item.rawKey);
          if (unread.length) {
            const marked = await entry.sock.readMessages(unread).then(() => true).catch(() => false);
            if (marked) {
              const markedAt = Date.now();
              for (const item of selected) if (!item.fromMe && !item.readMarkedAt && item.rawKey) item.readMarkedAt = markedAt;
              persistInboxHistory(sessionId);
            }
          }
        }
        const messages = selected.slice(-100).map(({ rawKey, rawMessage, groupReceipts, ...preview }) => {
          const content = rawMessage ? unwrapMessageContent(rawMessage) : {};
          const mediaKind = content.imageMessage ? "image" : content.videoMessage ? "video" : content.audioMessage ? "audio" : content.documentMessage ? "document" : content.stickerMessage ? "sticker" : "";
          const mediaNode = mediaKind ? content[mediaKind + "Message"] : null;
          return {
            ...preview,
            rawAvailable: Boolean(rawMessage && !preview.isDeleted),
            ...(mediaKind ? { mediaKind, mediaMimeType: String(mediaNode?.mimetype || "").slice(0, 100), mediaCaption: String(mediaNode?.caption || mediaNode?.fileName || "").slice(0, 300) } : {}),
            ...(groupReceipts ? { groupReceiptCounts: summarizeGroupReceipts(groupReceipts) } : {}),
          };
        });
        const chatState = isInboxHistoryConfigured() ? await loadInboxChatState(sessionId) : {};
        const presence = requestedJid ? inboxPresence.get(sessionId)?.get(requestedJid) || null : null;
        if (payload.markRead && requestedJid && chatState[requestedJid]?.unread) {
          chatState[requestedJid].unread = false;
          chatState[requestedJid].updatedAt = Date.now();
          await saveInboxChatState(sessionId, chatState);
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, chats, messages, chatState, presence, retention: isInboxHistoryConfigured() ? "durable-d1-history" : "recent-live-session-only", historyPersistent: isInboxHistoryConfigured() }));
      }

      if (pathname === "/groups") {
        const entry = await getOrRestoreSession(sessionId);
        const sock = entry?.sock;
        const groups = sock?.user ? await sock.groupFetchAllParticipating().catch(() => ({})) : {};
        const list = Object.values(groups || {}).map((g) => ({
          id: g.id,
          subject: g.subject,
          size: g.participants?.length || 0,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, sessionId, groups: list }));
      }

      if (pathname === "/group-action") {
        const groupJid = String(payload.jid || "").trim();
        if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) throw new Error("A valid WhatsApp group JID is required.");
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const groups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
        if (!Object.prototype.hasOwnProperty.call(groups || {}, groupJid)) throw new Error("This group is not part of the selected WhatsApp account.");
        const metadata = await entry.sock.groupMetadata(groupJid);
        const ownNumber = String(entry.sock.user.id || "").split(":")[0].split("@")[0];
        const ownParticipant = (metadata.participants || []).find((participant) => String(participant.id || "").split(":")[0].split("@")[0] === ownNumber);
        if (!ownParticipant?.admin) throw new Error("Only a group admin can change this group's settings or participants.");
        const action = String(payload.action || "");
        if (action === "subject") {
          const subject = String(payload.value || "").trim();
          if (!subject || subject.length > 100) throw new Error("Group names must contain 1–100 characters.");
          await entry.sock.groupUpdateSubject(groupJid, subject);
        } else if (action === "description") {
          const description = String(payload.value || "").trim();
          if (description.length > 512) throw new Error("Group descriptions must be 512 characters or fewer.");
          await entry.sock.groupUpdateDescription(groupJid, description);
        } else if (action === "participants") {
          const operation = String(payload.operation || "");
          if (!["add", "remove", "promote", "demote"].includes(operation)) throw new Error("Choose add, remove, promote or demote.");
          const numbers = [...new Set((Array.isArray(payload.participants) ? payload.participants : []).map((value) => String(value || "").trim()).filter(Boolean))];
          if (!numbers.length || numbers.length > 10 || numbers.some((value) => !/^(?:[1-9][0-9]{7,14}|[1-9][0-9]{7,14}@s\.whatsapp\.net)$/.test(value))) throw new Error("Enter 1–10 valid phone numbers or WhatsApp contact JIDs.");
          const participants = numbers.map((value) => value.includes("@") ? value : value + "@s.whatsapp.net");
          const memberSet = new Set((metadata.participants || []).map((participant) => String(participant.id || "").split(":")[0].replace(/@.*$/, "") + "@s.whatsapp.net"));
          if (participants.some((jid) => jid.split("@")[0].split(":")[0] === String(entry.sock.user.id || "").split("@")[0].split(":")[0])) throw new Error("You cannot remove or change your own admin role here.");
          if (operation !== "add" && participants.some((jid) => !memberSet.has(jid))) throw new Error("Every selected contact must already be a group participant.");
          if (operation === "add" && participants.some((jid) => memberSet.has(jid))) throw new Error("One or more selected contacts are already in this group.");
          await entry.sock.groupParticipantsUpdate(groupJid, participants, operation);
        } else {
          throw new Error("Choose a supported group action.");
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, groupJid, action, updated: true }));
      }

      if (pathname === "/group-detail") {
        const groupJid = String(payload.jid || "").trim();
        if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) throw new Error("A valid WhatsApp group JID is required.");
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected`);
        const groups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
        if (!Object.prototype.hasOwnProperty.call(groups || {}, groupJid)) throw new Error("This group is not part of the selected WhatsApp account.");
        const metadata = await entry.sock.groupMetadata(groupJid);
        const allParticipants = metadata.participants || [];
        const ownNumber = String(entry.sock.user?.id || "").split(":")[0].split("@")[0];
        const ownParticipant = allParticipants.find((participant) => String(participant.id || "").split(":")[0].split("@")[0] === ownNumber);
        const participants = allParticipants.slice(0, 500).map((participant) => ({
          id: String(participant.id || ""),
          admin: participant.admin || null,
          isAdmin: Boolean(participant.admin),
        }));
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({
          ok: true, sessionId, group: {
            id: metadata.id, subject: metadata.subject || groups[groupJid]?.subject || "WhatsApp group",
            description: metadata.desc || "", owner: metadata.owner || null,
            creation: metadata.creation || null, size: allParticipants.length,
            announce: Boolean(metadata.announce), restrict: Boolean(metadata.restrict), canAdmin: Boolean(ownParticipant?.admin),
            participants, participantsTruncated: allParticipants.length > participants.length,
          }
        }));
      }

      if (pathname === "/command-library") {
        const commands = engine.uniqueCommands().map((command) => ({
          name: command.name, aliases: command.aliases || [], category: command.category,
          pluginId: command.pluginId, description: String(command.desc || "").slice(0, 240),
          usage: String(command.usage || "").slice(0, 180),
        })).sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
        const plugins = (engine.modules || []).map((plugin) => ({
          id: plugin.pluginId, category: plugin.category, commands: plugin.commandCount,
          detectors: plugin.detectorCount, disabled: Boolean(plugin.disabled),
        }));
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, prefix: engine.config.prefix || "!", commands, plugins }));
      }

      if (pathname === "/telegram-command") {
        if (!telegramController?.runDashboardCommand) throw new Error("Telegram bot controller is not enabled. Configure TELEGRAM_BOT_TOKEN on Render.");
        const result = await telegramController.runDashboardCommand(payload.text, payload.media || null);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify(result));
      }

      if (pathname === "/telegram-action") {
        if (!telegramController?.runDashboardAction) throw new Error("Telegram bot controller is not enabled. Configure TELEGRAM_BOT_TOKEN on Render.");
        const result = await telegramController.runDashboardAction(payload.data);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify(result));
      }

      if (pathname === "/telegram-messages") {
        if (!telegramController?.drainDashboardMessages) throw new Error("Telegram bot controller is not enabled.");
        const result = telegramController.drainDashboardMessages();
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify(result));
      }

      if (pathname === "/telegram-info") {
        const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
        const ownerConfigured = String(process.env.TELEGRAM_OWNER_IDS || "").split(",").some((id) => id.trim());
        if (!token) {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, enabled: false, ownerConfigured, bot: null, commands: [] }));
        }
        const telegramCall = async (method) => {
          const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { signal: AbortSignal.timeout(10000) });
          const data = await response.json().catch(() => ({}));
          if (!response.ok || !data.ok) throw new Error(data.description || `Telegram ${method} request failed`);
          return data.result;
        };
        try {
          const [bot, commands] = await Promise.all([telegramCall("getMe"), telegramCall("getMyCommands")]);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, enabled: true, ownerConfigured, bot: { id: bot.id, username: bot.username, firstName: bot.first_name }, commands }));
        } catch (error) {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, enabled: true, ownerConfigured, bot: null, commands: [], error: String(error?.message || error).slice(0, 180) }));
        }
      }

      if (pathname === "/send") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const jid = String(payload.jid || "").trim();
        const messageText = String(payload.text || "");
        const delayMs = Number(payload.delayMs ?? 1500);
        if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) throw new Error("A valid explicit WhatsApp recipient JID is required.");
        const media = payload.media && typeof payload.media === "object" ? payload.media : null;
        if ((!messageText.trim() && !media) || messageText.length > 4000) throw new Error("Write a message or attach media. Text and captions must be 4,000 characters or fewer.");
        if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 120000) throw new Error("Delay must be between 0 and 120 seconds.");
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        let sendContent;
        if (media) {
          const mimeType = String(media.mimeType || "");
          const mediaType = String(media.mediaType || "");
          const base64 = String(media.base64 || "");
          const allowed = {
            image: ["image/jpeg", "image/png", "image/webp"],
            video: ["video/mp4"],
            audio: ["audio/ogg", "audio/mpeg", "audio/mp4", "audio/webm"],
            document: ["application/pdf"],
          };
          if (!allowed[mediaType]?.includes(mimeType)) throw new Error("Choose a JPG, PNG, WebP image, MP4 video, supported audio file or PDF.");
          if (!base64 || base64.length > 21 * 1024 * 1024) throw new Error("Attachments must be 15 MB or smaller.");
          const buffer = Buffer.from(base64, "base64");
          if (!buffer.length || buffer.length > 15 * 1024 * 1024) throw new Error("Attachments must be 15 MB or smaller.");
          if (mediaType === "audio" && messageText.trim()) throw new Error("Send audio without a caption, then send your text separately.");
          if (mediaType === "image") sendContent = { image: buffer, mimetype: mimeType, ...(messageText.trim() ? { caption: messageText } : {}) };
          else if (mediaType === "video") sendContent = { video: buffer, mimetype: mimeType, ...(messageText.trim() ? { caption: messageText } : {}) };
          else if (mediaType === "audio") sendContent = { audio: buffer, mimetype: mimeType === "audio/ogg" ? "audio/ogg; codecs=opus" : mimeType, ptt: mimeType === "audio/ogg" };
          else sendContent = { document: buffer, mimetype: mimeType, fileName: String(media.fileName || "document.pdf").slice(0, 120), ...(messageText.trim() ? { caption: messageText } : {}) };
        } else {
          sendContent = { text: messageText };
        }
        const mentionNumbers = [...new Set([...messageText.matchAll(/@([1-9][0-9]{7,14})/g)].map((match) => match[1]))];
        if (mentionNumbers.length > 10) throw new Error("Mention up to 10 people in one message.");
        if (jid.endsWith("@g.us") && mentionNumbers.length) {
          const metadata = await entry.sock.groupMetadata(jid);
          const memberJids = new Set((metadata.participants || []).map((participant) => String(participant.id || "")));
          const mentionJids = mentionNumbers.map((number) => number + "@s.whatsapp.net");
          if (mentionJids.some((mentionJid) => !memberJids.has(mentionJid))) {
            throw new Error("Every mentioned person must be a current participant in this group.");
          }
          sendContent.mentions = mentionJids;
        } else if (mentionNumbers.length) {
          throw new Error("Mentions are available inside a WhatsApp group conversation.");
        }
        const quoteId = String(payload.quoteId || "").trim();
        let sendOptions = {};
        if (quoteId) {
          const recent = inboxMessages.get(sessionId) || [];
          const quoted = recent.find((item) => item.id === quoteId && item.jid === jid && item.rawKey && item.rawMessage);
          if (!quoted) throw new Error("That message is no longer available to reply to. Refresh the conversation and try again.");
          sendOptions.quoted = { key: quoted.rawKey, message: quoted.rawMessage };
        }
        await entry.sock.sendMessage(jid, sendContent, sendOptions);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId }));
      }

      if (pathname === "/status") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const statusText = String(payload.text || "").trim();
        const media = payload.media && typeof payload.media === "object" ? payload.media : null;
        const statusRecipients = [...new Set((Array.isArray(payload.recipients) ? payload.recipients : [])
          .map((value) => String(value || "").trim())
          .map((value) => /^\d{8,15}$/.test(value) ? value + "@s.whatsapp.net" : value))];
        if (!statusRecipients.length || statusRecipients.length > 100 ||
            statusRecipients.some((jid) => !/^[1-9][0-9]{7,14}@s\.whatsapp\.net$/.test(jid))) {
          throw new Error("Choose 1–100 explicit WhatsApp contacts using phone numbers with country codes.");
        }
        if (statusText.length > 700) throw new Error("A WhatsApp status caption must be 700 characters or fewer.");
        if (!statusText && !media) throw new Error("Write a status update or choose an image/video.");
        let statusPayload;
        let statusType = "text";
        if (media) {
          const mediaType = String(media.mediaType || "");
          const mimeType = String(media.mimeType || "");
          const base64 = String(media.base64 || "");
          if (!["image", "video"].includes(mediaType)) throw new Error("Choose an image or video status.");
          const allowedMime = mediaType === "image" ? ["image/jpeg", "image/png", "image/webp"] : ["video/mp4"];
          if (!allowedMime.includes(mimeType)) throw new Error("Use JPG, PNG or WebP images, or MP4 videos.");
          if (!base64 || base64.length > 21 * 1024 * 1024) throw new Error("Status media must be 15 MB or smaller.");
          const buffer = Buffer.from(base64, "base64");
          if (!buffer.length || buffer.length > 15 * 1024 * 1024) throw new Error("Status media must be 15 MB or smaller.");
          statusPayload = mediaType === "image"
            ? { image: buffer, ...(statusText ? { caption: statusText } : {}) }
            : { video: buffer, ...(statusText ? { caption: statusText } : {}) };
          statusType = mediaType;
        } else {
          statusPayload = { text: statusText };
        }
        await entry.sock.sendMessage("status@broadcast", statusPayload, {
          statusJidList: statusRecipients,
          broadcast: true,
        });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, submitted: true, type: statusType, recipientCount: statusRecipients.length, verificationNote: "Check the linked WhatsApp device to confirm the status is visible." }));
      }

      if (pathname === "/broadcast") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const targets = [...new Set((Array.isArray(payload.targets) ? payload.targets : []).map((jid) => String(jid).trim()))];
        const text = String(payload.text || "");
        const delayMs = Number(payload.delayMs ?? 4000);
        if (!targets.length || targets.length > 200 || !text.trim() || text.length > 4000) throw new Error("Provide 1–200 explicit recipients and message text up to 4,000 characters.");
        if (targets.some((jid) => !/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid))) throw new Error("All recipients must be valid explicit WhatsApp JIDs.");
        if (!Number.isFinite(delayMs) || delayMs < 3000 || delayMs > 120000) throw new Error("Broadcast pacing must be between 3 and 120 seconds.");

        if (activeLegacyBroadcasts.has(sessionId) || isCampaignActive(sessionId)) {
          throw new Error("A campaign is already active for this WhatsApp session. Finish it before starting another broadcast.");
        }
        const suppressed = targets.filter((jid) => isCampaignOptedOut(sessionId, jid));
        const eligible = targets.filter((jid) => !isCampaignOptedOut(sessionId, jid));
        if (!eligible.length) throw new Error("All selected recipients are on the opt-out list. No messages were sent.");
        activeLegacyBroadcasts.add(sessionId);
        setLegacyCampaignActive(sessionId, true);
        try {
          let sent = 0;
          const errors = [];
          for (const jid of eligible) {
            try {
              await entry.sock.sendMessage(jid, { text });
              sent++;
            } catch (e) {
              errors.push({ jid, error: String(e?.message || e).slice(0, 180) });
            }
            if (jid !== eligible[eligible.length - 1]) await new Promise((r) => setTimeout(r, delayMs));
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          return res.end(JSON.stringify({ ok: true, sessionId, requested: targets.length, total: eligible.length, suppressed: suppressed.length, sent, errors }));
        } finally {
          activeLegacyBroadcasts.delete(sessionId);
          setLegacyCampaignActive(sessionId, false);
        }
      }

      if (pathname === "/join-links") {
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        const links = [...new Set((Array.isArray(payload.links) ? payload.links : []).map((value) => String(value).trim()).filter(Boolean))];
        if (!links.length || links.length > 200) throw new Error("Submit 1–200 unique invited WhatsApp group links.");
        const results = [];
        for (const raw of links) {
          const match = String(raw).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/);
          if (!match) continue;
          try {
            const gid = await entry.sock.groupAcceptInvite(match[1]);
            results.push({ code: match[1], status: "joined", gid });
          } catch (e) {
            results.push({ code: match[1], status: "error", error: e?.message || String(e) });
          }
          await new Promise((r) => setTimeout(r, 2500));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, sessionId, results }));
      }

      if (pathname === "/run-cmd") {
        const rawCmd = String(payload.command || "").trim();
        const prefix = engine.config.prefix || "!";
        const clean = rawCmd.startsWith(prefix) ? rawCmd.slice(prefix.length).trim() : rawCmd;
        const [requestedCommand] = clean.split(/\s+/);
        const restrictedAccountCommands = new Set(["health", "bothealth", "sessions", "sessionlist", "features", "featurelist", "feature", "accountinfo", "waaccount", "autopilot", "audit", "ownercheck"]);
        if (accountUser && restrictedAccountCommands.has(String(requestedCommand || "").toLowerCase())) {
          throw new Error("That service-wide control is reserved for the VOID SPAM owner. Your own WhatsApp workspace remains available.");
        }
        const entry = await getOrRestoreSession(sessionId);
        if (!entry?.sock?.user) throw new Error(`Session '${sessionId}' is not connected. Pair it first.`);
        if (!rawCmd || rawCmd.length > 500) throw new Error("Enter a WhatsApp command up to 500 characters.");
        const [cmdName, ...rest] = clean.split(/\s+/);
        const args = rest.join(" ");
        const jid = String(entry.sock.user.id || "").replace(/:\d+@/, "@");
        if (!/^\d{5,20}@s\.whatsapp\.net$/.test(jid)) throw new Error("Could not resolve the selected WhatsApp account's private chat JID.");
        const fakeMsg = { key: { remoteJid: jid, fromMe: false, id: `dashboard_${Date.now()}` }, message: { conversation: `${prefix}${clean}` } };
        const ctx = { sock: entry.sock, jid, msg: fakeMsg, text: `${prefix}${clean}`, sender: jid, isGroup: false, mentions: [], quotedSender: null, quotedText: "", fromMe: false, sessionId, engine, sessions, session: entry };
        const handled = await engine.handleCommand(cmdName?.toLowerCase(), args, ctx);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify({ ok: true, sessionId, handled: Boolean(handled), command: cmdName, output: "Command replies are delivered to this WhatsApp account's own chat and appear in the Inbox when captured." }));
      }

      const directPairRes = await handleDirectPairRoute(pathname, payload, { sessionId, createOrGetSession, requestPairingForSession });
      if (directPairRes) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(directPairRes));
      }

      const extRes = await handleExtendedBridgeRoute(pathname, payload, { sessionId, createOrGetSession });
      if (extRes) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(extRes));
      }

      const blastJoinRes = await handleBlastAndJoinRoute(pathname, payload, { sessionId, createOrGetSession });
      if (blastJoinRes) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(blastJoinRes));
      }

      const promoRes = await handlePromoRoute(pathname, payload, { sessionId, createOrGetSession });
      if (promoRes) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(promoRes));
      }

      if (pathname === "/reload") {
        const summary = await engine.loadPlugins();
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, summary }));
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    }
  });
});
const server = httpServer;
await restoreSavedTelegramSessions();
await restoreScheduledCampaigns(createOrGetSession).catch((error) => {
  console.error("[CAMPAIGN SCHEDULE RESTORE] Durable restore failed; service will start without restored schedules:", error?.message || error);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[TG BRIDGE] listening on 0.0.0.0:${PORT}`);
});

telegramController = startTelegramController({ requestPairingForSession, reconnectSession: reconnectWhatsAppSession, createOrGetSession, getSession, logoutSession: logoutWhatsAppSession, sessions, engine, campaignRoute: (route, payload, ctx) => ["/blast/start", "/job/status", "/job/stop"].includes(route) ? handleBlastAndJoinRoute(route, payload, ctx) : handlePromoRoute(route, payload, ctx) });

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SHUTDOWN] ${signal} received; closing bot services.`);
  telegramController?.stop?.();
  for (const entry of sessions.values()) {
    entry.manualStop = true;
    try { entry.sock?.end?.(new Error("Service shutting down")); } catch {}
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
