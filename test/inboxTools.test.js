import test from "node:test";
import assert from "node:assert/strict";
import {
  extractMessagePreview,
  findRecentMessage,
  normalizeContact,
  receiptLabel,
  summarizeGroupReceipts,
  validateOwnMessageAction,
  validatePoll,
} from "../src/inboxTools.js";

test("message previews cover common WhatsApp media and wrapped messages", () => {
  assert.equal(extractMessagePreview({ conversation: "Hello" }), "Hello");
  assert.equal(extractMessagePreview({ ephemeralMessage: { message: { imageMessage: {} } } }), "[Photo]");
  assert.equal(extractMessagePreview({ audioMessage: { ptt: true } }), "[Voice note]");
  assert.equal(extractMessagePreview({ stickerMessage: {} }), "[Sticker]");
  assert.equal(extractMessagePreview({ pollCreationMessage: { name: "Lunch?" } }), "Lunch?");
});

test("receipt states are represented without inventing a read receipt", () => {
  assert.equal(receiptLabel(2), "sent");
  assert.equal(receiptLabel(3), "delivered");
  assert.equal(receiptLabel(4), "read");
  assert.equal(receiptLabel(undefined), "sent");
});

test("message actions require an own recent message and matching cached key", () => {
  const now = 1_800_000_000_000;
  const item = { fromMe: true, timestamp: now - 60_000, rawKey: { id: "m1", fromMe: true } };
  assert.deepEqual(validateOwnMessageAction(item, "edit", now), { ok: true });
  assert.equal(validateOwnMessageAction({ ...item, fromMe: false }, "delete", now).ok, false);
  assert.equal(validateOwnMessageAction({ ...item, timestamp: now - 16 * 60_000 }, "edit", now).ok, false);
  assert.equal(validateOwnMessageAction({ ...item, timestamp: now - 49 * 60 * 60_000 }, "delete", now).ok, false);
  assert.equal(findRecentMessage([item], "123@g.us", "m1"), null);
});

test("contacts accept only individual WhatsApp JIDs", () => {
  assert.equal(normalizeContact({ id: "123@g.us", name: "Group" }), null);
  assert.deepEqual(normalizeContact({ id: "2348012345678@s.whatsapp.net", notify: "Harrison" }), {
    id: "2348012345678@s.whatsapp.net", name: "Harrison", notify: "Harrison", verifiedName: "",
  });
});

test("poll validation requires unique bounded options and a valid selection count", () => {
  assert.deepEqual(validatePoll("Lunch?", ["Rice", "Pasta"], 1), {
    ok: true, question: "Lunch?", options: ["Rice", "Pasta"], selectableCount: 1,
  });
  assert.equal(validatePoll("Lunch?", ["Rice", "Rice"], 1).ok, false);
  assert.equal(validatePoll("Lunch?", ["Only one"], 1).ok, false);
});

test("group receipt summaries count recipients without exposing their identifiers", () => {
  assert.deepEqual(summarizeGroupReceipts({
    a: { delivered: true, read: true },
    b: { delivered: true },
    c: { played: true },
  }), { delivered: 3, read: 2, played: 1 });
});

test("deleted messages cannot be edited or deleted again", () => {
  const item = { fromMe: true, isDeleted: true, timestamp: Date.now(), rawKey: { id: "gone", fromMe: true } };
  assert.equal(validateOwnMessageAction(item, "delete").ok, false);
  assert.equal(validateOwnMessageAction(item, "edit").ok, false);
});
