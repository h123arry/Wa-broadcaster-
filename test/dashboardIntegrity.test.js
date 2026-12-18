import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const dashboard = await readFile(new URL("../public/dashboard.html", import.meta.url), "utf8");

test("web inbox has one authoritative composer handler", () => {
  const handlers = dashboard.match(/\$\('inboxComposer'\)\.onsubmit=async event=>/g) || [];
  assert.equal(handlers.length, 1, "a duplicate handler can silently replace voice-note support");
});

test("inbox notifications are opt-in and only request permission after a user action", () => {
  assert.match(dashboard, /id="inboxNotifications"/);
  assert.match(dashboard, /Notification\.requestPermission\(\)/);
  assert.match(dashboard, /void-spam-inbox-notifications/);
  assert.match(dashboard, /inboxNotificationBaseline/);
  assert.match(dashboard, /!message\.fromMe/);
});

test("WhatsApp inbox can search recent messages in the selected conversation", () => {
  assert.match(dashboard, /id="inboxFindToggle"/);
  assert.match(dashboard, /id="inboxMessageSearch"/);
  assert.match(dashboard, /const allRows=\(data\.messages\|\|\[\]\)\.filter\(m=>m\.jid===selectedInboxJid\)/);
  assert.match(dashboard, /No recent messages match that search/);
});

test("hidden tabs continue inbox polling for notifications but pause Telegram polling", () => {
  assert.match(dashboard, /if\(currentPage==='inbox'&&!inboxPollInFlight\)/);
  assert.match(dashboard, /if\(currentPage==='telegram'&&!document\.hidden&&!telegramPollInFlight\)/);
  assert.match(dashboard, /inboxPollInFlight/);
  assert.match(dashboard, /telegramPollInFlight/);
});
