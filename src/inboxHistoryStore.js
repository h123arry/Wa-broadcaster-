import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";

const HISTORY_LIMIT = 300;
const pendingWrites = new Map();
const preferenceMutations = new Map();

function serializePreferenceMutation(key, operation) {
  const previous = preferenceMutations.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  preferenceMutations.set(key, next);
  return next.finally(() => {
    if (preferenceMutations.get(key) === next) preferenceMutations.delete(key);
  });
}

function stateKey(sessionId) {
  return "void_spam_inbox_history:" + String(sessionId || "default");
}

function safePreview(item) {
  if (!item || typeof item !== "object") return null;
  const id = String(item.id || "").slice(0, 200);
  const jid = String(item.jid || "").slice(0, 100);
  if (!id || !/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) return null;
  return {
    id,
    jid,
    chatName: String(item.chatName || "").slice(0, 100),
    sender: String(item.sender || "").slice(0, 100),
    text: String(item.text || "[Message]").slice(0, 4000),
    fromMe: Boolean(item.fromMe),
    isGroup: Boolean(item.isGroup),
    timestamp: Number.isFinite(Number(item.timestamp)) ? Number(item.timestamp) : Date.now(),
    receipt: String(item.receipt || "sent").slice(0, 20),
    isDeleted: Boolean(item.isDeleted),
    ...(item.edited ? { edited: true } : {}),
    ...(Number.isFinite(Number(item.readMarkedAt)) ? { readMarkedAt: Number(item.readMarkedAt) } : {}),
  };
}

export function isInboxHistoryConfigured() {
  return isDurableStateConfigured();
}

export async function loadInboxHistory(sessionId) {
  if (!isDurableStateConfigured()) return null;
  const stored = await readDurableState(stateKey(sessionId), []);
  if (!Array.isArray(stored)) return [];
  return stored.map(safePreview).filter(Boolean).slice(-HISTORY_LIMIT);
}

export async function saveInboxHistory(sessionId, messages) {
  if (!isDurableStateConfigured()) return false;
  const snapshot = (Array.isArray(messages) ? messages : [])
    .map(safePreview)
    .filter(Boolean)
    .slice(-HISTORY_LIMIT);
  const key = stateKey(sessionId);
  const previous = pendingWrites.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => writeDurableState(key, snapshot));
  pendingWrites.set(key, next);
  try {
    await next;
    return true;
  } finally {
    if (pendingWrites.get(key) === next) pendingWrites.delete(key);
  }
}

const CHAT_STATE_LIMIT = 500;

function safeChatState(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [jid, item] of Object.entries(value).slice(0, CHAT_STATE_LIMIT)) {
    if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net|[0-9]{5,40}-[0-9]{5,40}@g\.us)$/.test(jid)) continue;
    if (!item || typeof item !== "object") continue;
    result[jid] = {
      pinned: Boolean(item.pinned),
      archived: Boolean(item.archived),
      unread: Boolean(item.unread),
      updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : Date.now(),
    };
  }
  return result;
}

export async function loadInboxChatState(sessionId) {
  if (!isDurableStateConfigured()) return {};
  const stored = await readDurableState("void_spam_inbox_chat_state:" + String(sessionId || "default"), {});
  return safeChatState(stored);
}

export async function saveInboxChatState(sessionId, value) {
  if (!isDurableStateConfigured()) return false;
  const safe = safeChatState(value);
  await writeDurableState("void_spam_inbox_chat_state:" + String(sessionId || "default"), safe);
  return true;
}

export function markInboxChatRead(sessionId, jid) {
  if (!/^(?:[1-9][0-9]{7,14}@s\\.whatsapp\\.net|[0-9]{5,40}-[0-9]{5,40}@g\\.us)$/.test(String(jid || ""))) {
    throw new Error("A valid WhatsApp conversation is required.");
  }
  const session = String(sessionId || "default");
  return serializePreferenceMutation("chat:" + session, async () => {
    const state = await loadInboxChatState(session);
    const current = state[jid] || { pinned: false, archived: false, unread: false };
    if (!current.unread) return current;
    current.unread = false;
    current.updatedAt = Date.now();
    state[jid] = current;
    await saveInboxChatState(session, state);
    return current;
  });
}

export function updateInboxChatPreference(sessionId, jid, field, value) {
  if (!["pinned", "archived", "unread"].includes(field)) throw new Error("Invalid chat preference.");
  const session = String(sessionId || "default");
  return serializePreferenceMutation("chat:" + session, async () => {
    const state = await loadInboxChatState(session);
    const current = state[jid] || { pinned: false, archived: false, unread: false };
    current[field] = value === null ? !current[field] : Boolean(value);
    current.updatedAt = Date.now();
    state[jid] = current;
    await saveInboxChatState(session, state);
    return current;
  });
}

const CONTACT_STATE_LIMIT = 500;

function safeContactState(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [jid, item] of Object.entries(value).slice(0, CONTACT_STATE_LIMIT)) {
    if (!/^(?:[1-9][0-9]{7,14}@s\.whatsapp\.net)$/.test(jid)) continue;
    if (!item || typeof item !== "object") continue;
    result[jid] = {
      favorite: Boolean(item.favorite),
      note: String(item.note || "").slice(0, 240),
      label: String(item.label || "").slice(0, 40),
      updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : Date.now(),
    };
  }
  return result;
}

export async function loadInboxContactState(sessionId) {
  if (!isDurableStateConfigured()) return {};
  const stored = await readDurableState("void_spam_inbox_contact_state:" + String(sessionId || "default"), {});
  return safeContactState(stored);
}

export async function saveInboxContactState(sessionId, value) {
  if (!isDurableStateConfigured()) return false;
  await writeDurableState("void_spam_inbox_contact_state:" + String(sessionId || "default"), safeContactState(value));
  return true;
}

export function updateInboxContactPreference(sessionId, jid, action, value) {
  if (!["favorite", "note", "label"].includes(action)) throw new Error("Invalid contact preference.");
  const session = String(sessionId || "default");
  return serializePreferenceMutation("contact:" + session, async () => {
    const state = await loadInboxContactState(session);
    const current = state[jid] || { favorite: false, note: "", label: "" };
    if (action === "favorite") current.favorite = value === null ? !current.favorite : Boolean(value);
    if (action === "note") current.note = String(value || "");
    if (action === "label") current.label = String(value || "");
    current.updatedAt = Date.now();
    state[jid] = current;
    await saveInboxContactState(session, state);
    return current;
  });
}
