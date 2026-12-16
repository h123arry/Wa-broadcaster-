import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "void-workflows-"));
process.env.BOT_DATA_DIR = dataDir;
process.env.BOT_OWNER_JIDS = "owner@s.whatsapp.net";
delete process.env.CF_ACCOUNT_ID;
delete process.env.CF_D1_DATABASE_ID;
delete process.env.CF_API_TOKEN;
const { default: plugin } = await import("../src/plugins/utility/automationStudio.js?workflow-test");
const sent = [];
const sock = { sendMessage: async (...args) => sent.push(args) };
const ctx = { sock, jid: "owner@s.whatsapp.net", sender: "owner@s.whatsapp.net", sessionId: "test-session" };
const command = plugin.commands.find((item) => item.name === "workflow");
const detector = plugin.detectors[0];

test("workflow controls create, pause, resume and delete owner workflows", async () => {
  await command.run(ctx, "add opening | Thanks for reaching out.");
  assert.match(sent.at(-1)[1].text, /created/);
  const stateModule = await import("../src/expansionStore.js");
  let state = await stateModule.readExpansionState();
  const id = state.workflows[0].id;
  assert.equal(state.workflows.length, 1);

  await command.run(ctx, "pause " + id);
  state = await stateModule.readExpansionState();
  assert.equal(state.workflows[0].enabled, false);

  await command.run(ctx, "resume " + id);
  state = await stateModule.readExpansionState();
  assert.equal(state.workflows[0].enabled, true);

  await command.run(ctx, "delete " + id);
  state = await stateModule.readExpansionState();
  assert.equal(state.workflows.length, 0);
});

test("workflow detector ignores groups and applies a per-contact cooldown", async () => {
  await command.run(ctx, "add pricing | Here is our pricing information.");
  const match = await detector.test({ fromMe: false, isGroup: false, text: "Can you share pricing?", sessionId: "test-session" });
  assert.equal(match.length, 1);
  assert.equal(await detector.test({ fromMe: false, isGroup: true, text: "pricing", sessionId: "test-session" }), false);

  const triggerContext = {
    ...ctx,
    sender: "customer@s.whatsapp.net",
    jid: "customer@s.whatsapp.net",
    msg: {},
    isGroup: false,
  };
  const before = sent.length;
  await detector.run(triggerContext, match);
  await detector.run(triggerContext, match);
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1)[1].text, /pricing information/);
});

test("non-owner cannot create or mutate workflows", async () => {
  const before = sent.length;
  await command.run({ ...ctx, sender: "stranger@s.whatsapp.net" }, "add hello | world");
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1)[1].text, /restricted to the (?:bot )?owner of the current WhatsApp account/);
});

test("a member can create workflows only for their own WhatsApp session", async () => {
  const memberJid = "member@s.whatsapp.net";
  const member = { ...ctx, sock: { ...sock, user: { id: memberJid } }, sender: memberJid, sessionId: "member-workflows" };
  await command.run(member, "add welcome | Welcome to our page.");
  assert.match(sent.at(-1)[1].text, /created/);
  const stateModule = await import("../src/expansionStore.js");
  const state = await stateModule.readExpansionState();
  assert.ok(state.workflows.some((row) => row.owner === memberJid && row.sessionId === "member-workflows"));
  await command.run({ ...member, sender: "stranger@s.whatsapp.net" }, "add secret | no");
  assert.match(sent.at(-1)[1].text, /restricted to the owner of the current WhatsApp account/);
});

test.after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});
