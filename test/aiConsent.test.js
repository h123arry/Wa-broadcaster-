import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "void-ai-consent-"));
process.env.BOT_DATA_DIR = dataDir;
process.env.BOT_OWNER_JIDS = "owner@s.whatsapp.net";
process.env.AI_API_URL = "https://ai.invalid/v1/chat/completions";
process.env.AI_API_KEY = "test-only";
delete process.env.CF_ACCOUNT_ID;
delete process.env.CF_D1_DATABASE_ID;
delete process.env.CF_API_TOKEN;
const { default: plugin } = await import("../src/plugins/utility/aiAssistant.js?ai-consent-test");
const store = await import("../src/expansionStore.js");
const sent = [];
const ctx = {
  sock: { sendMessage: async (...args) => sent.push(args) },
  jid: "customer@s.whatsapp.net",
  sender: "customer@s.whatsapp.net",
  sessionId: "ai-session",
};
const optin = plugin.commands.find((item) => item.name === "aioptin");
const optout = plugin.commands.find((item) => item.name === "aioptout");
const detector = plugin.detectors[0];

test("AI autopilot requires global owner enablement and each contact's explicit consent", async () => {
  await store.updateExpansionState((state) => { state.aiAutoReply["ai-session"] = true; });
  assert.equal(await detector.test({ fromMe: false, isGroup: false, text: "Hello", sender: ctx.sender, sessionId: ctx.sessionId }), false);

  await optin.run(ctx);
  assert.match(sent.at(-1)[1].text, /opted in/);
  assert.equal(await detector.test({ fromMe: false, isGroup: false, text: "Hello", sender: ctx.sender, sessionId: ctx.sessionId }), true);

  await optout.run(ctx);
  assert.equal(await detector.test({ fromMe: false, isGroup: false, text: "Hello", sender: ctx.sender, sessionId: ctx.sessionId }), false);
});

test("AI auto-reply consent is session-scoped and group chats cannot opt in", async () => {
  const otherSession = { ...ctx, sessionId: "other-session" };
  assert.equal(await detector.test({ fromMe: false, isGroup: false, text: "Hello", sender: ctx.sender, sessionId: otherSession.sessionId }), false);
  await optin.run({ ...ctx, jid: "12345-67890@g.us" });
  assert.match(sent.at(-1)[1].text, /private chat/);
});

test.after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});
