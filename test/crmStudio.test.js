import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "void-crm-"));
process.env.BOT_DATA_DIR = dataDir;
process.env.BOT_OWNER_JIDS = "owner@s.whatsapp.net";
delete process.env.CF_ACCOUNT_ID;
delete process.env.CF_D1_DATABASE_ID;
delete process.env.CF_API_TOKEN;
const { default: plugin } = await import("../src/plugins/business/crmStudio.js?crm-test");
const messages = [];
const ctx = {
  sock: { sendMessage: async (...args) => messages.push(args) },
  jid: "owner@s.whatsapp.net",
  sender: "owner@s.whatsapp.net",
  sessionId: "crm-session",
};
const leadCommand = plugin.commands.find((item) => item.name === "lead");
const listCommand = plugin.commands.find((item) => item.name === "leads");
const reportCommand = plugin.commands.find((item) => item.name === "crmreport");
const store = await import("../src/expansionStore.js");

test("CRM lead lifecycle persists stages and bounded notes", async () => {
  await leadCommand.run(ctx, "add Avery Shop | avery@example.test | website form");
  let state = await store.readExpansionState();
  assert.equal(state.leads.length, 1);
  const id = state.leads[0].id;
  assert.equal(state.leads[0].stage, "new");

  await leadCommand.run(ctx, "stage " + id + " qualified");
  await leadCommand.run(ctx, "note " + id + " | Asked for a product catalogue.");
  state = await store.readExpansionState();
  assert.equal(state.leads[0].stage, "qualified");
  assert.equal(state.leads[0].notes.length, 1);
  assert.match(state.leads[0].notes[0].text, /product catalogue/);

  await listCommand.run(ctx);
  assert.match(messages.at(-1)[1].text, /Avery Shop/);
  assert.match(messages.at(-1)[1].text, /qualified/);
  await reportCommand.run(ctx);
  assert.match(messages.at(-1)[1].text, /Win rate of closed leads/);
  assert.match(messages.at(-1)[1].text, /website form/);
});

test("CRM data is isolated by owner and WhatsApp session", async () => {
  const stranger = { ...ctx, sender: "other@s.whatsapp.net" };
  await listCommand.run(stranger);
  assert.match(messages.at(-1)[1].text, /restricted to the (?:bot )?owner of the current WhatsApp account/);

  const otherSession = { ...ctx, sessionId: "another-session" };
  await listCommand.run(otherSession);
  assert.match(messages.at(-1)[1].text, /No leads yet/);
});

test("a member can manage CRM data for their own WhatsApp session only", async () => {
  const memberJid = "member@s.whatsapp.net";
  const member = { ...ctx, sock: { ...ctx.sock, user: { id: memberJid } }, sender: memberJid, sessionId: "member-session" };
  await leadCommand.run(member, "add Member Shop | member@example.test | signup");
  const state = await store.readExpansionState();
  assert.ok(state.leads.some((row) => row.name === "Member Shop" && row.sessionId === "member-session"));
  const stranger = { ...member, sender: "stranger@s.whatsapp.net" };
  await listCommand.run(stranger);
  assert.match(messages.at(-1)[1].text, /restricted to the owner of the current WhatsApp account/);
});

test.after(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});
