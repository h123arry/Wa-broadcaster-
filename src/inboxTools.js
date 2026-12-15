const MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;
const MESSAGE_DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;

export function unwrapMessageContent(message = {}) {
  return message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessageV2Extension?.message ||
    message;
}

export function extractMessagePreview(message = {}) {
  const body = unwrapMessageContent(message);
  const text = body.conversation ||
    body.extendedTextMessage?.text ||
    body.imageMessage?.caption ||
    body.videoMessage?.caption ||
    body.documentMessage?.caption ||
    body.buttonsResponseMessage?.selectedDisplayText ||
    body.listResponseMessage?.title ||
    body.pollCreationMessage?.name ||
    body.pollCreationMessageV3?.name;
  if (text) return String(text).slice(0, 4000);
  if (body.imageMessage) return "[Photo]";
  if (body.videoMessage) return "[Video]";
  if (body.audioMessage) return body.audioMessage.ptt ? "[Voice note]" : "[Audio]";
  if (body.documentMessage) return "[Document]";
  if (body.stickerMessage) return "[Sticker]";
  if (body.locationMessage || body.liveLocationMessage) return "[Location]";
  if (body.contactMessage || body.contactsArrayMessage) return "[Contact]";
  if (body.pollCreationMessage || body.pollCreationMessageV3) return "[Poll]";
  if (body.protocolMessage) return "[Message update]";
  return "[Message]";
}

export function receiptLabel(status) {
  const labels = {
    0: "failed",
    1: "pending",
    2: "sent",
    3: "delivered",
    4: "read",
    5: "played",
  };
  return Object.prototype.hasOwnProperty.call(labels, status) ? labels[status] : "sent";
}

export function findRecentMessage(messages, jid, messageId) {
  return (Array.isArray(messages) ? messages : []).find((item) =>
    item?.id === messageId && item?.jid === jid && item?.rawKey?.id === messageId
  ) || null;
}

export function validateOwnMessageAction(item, action, now = Date.now()) {
  if (!item || !item.fromMe || !item.rawKey?.fromMe || !item.rawKey?.id) {
    return { ok: false, error: "You can only change messages sent by this WhatsApp account." };
  }
  if (item.isDeleted) return { ok: false, error: "This message has already been deleted." };
  if (!Number.isFinite(item.timestamp) || item.timestamp > now + 60_000) {
    return { ok: false, error: "The message timestamp is not valid." };
  }
  const age = now - item.timestamp;
  if (action === "edit" && age > MESSAGE_EDIT_WINDOW_MS) {
    return { ok: false, error: "WhatsApp only allows a short editing window. This message is too old to edit." };
  }
  if (action === "delete" && age > MESSAGE_DELETE_WINDOW_MS) {
    return { ok: false, error: "This message is outside the supported delete-for-everyone window." };
  }
  if (!["edit", "delete"].includes(action)) {
    return { ok: false, error: "Choose edit or delete." };
  }
  return { ok: true };
}

export function normalizeContact(contact = {}) {
  const candidates = [contact.id, contact.jid, contact.phoneNumber].map((value) => String(value || "").trim());
  const id = candidates.find((value) => /^[1-9][0-9]{7,14}@s\.whatsapp\.net$/.test(value)) || "";
  if (!id) return null;
  const name = String(contact.name || contact.notify || contact.verifiedName || id.split("@")[0]).trim().slice(0, 100);
  return { id, name, notify: String(contact.notify || "").slice(0, 100), verifiedName: String(contact.verifiedName || "").slice(0, 100) };
}

export function validatePoll(name, values, selectableCount = 1) {
  const question = String(name || "").trim();
  const options = [...new Set((Array.isArray(values) ? values : []).map((value) => String(value || "").trim()).filter(Boolean))];
  const count = Number(selectableCount);
  if (question.length < 1 || question.length > 255) return { ok: false, error: "A poll question must contain 1–255 characters." };
  if (options.length < 2 || options.length > 12 || options.some((value) => value.length > 100)) {
    return { ok: false, error: "A poll needs 2–12 unique options, each no longer than 100 characters." };
  }
  if (!Number.isInteger(count) || count < 1 || count > options.length) {
    return { ok: false, error: "Choose a valid number of answers." };
  }
  return { ok: true, question, options, selectableCount: count };
}

export function summarizeGroupReceipts(receipts = {}) {
  const values = Object.values(receipts || {});
  return {
    delivered: values.filter((receipt) => receipt?.delivered || receipt?.read || receipt?.played).length,
    read: values.filter((receipt) => receipt?.read || receipt?.played).length,
    played: values.filter((receipt) => receipt?.played).length,
  };
}
