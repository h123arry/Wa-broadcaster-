import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";

const HISTORY_LIMIT = 300;
const pendingWrites = new Map();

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
