import test from "node:test";
import assert from "node:assert/strict";
import plugin, { hasSuspiciousGroupLink } from "../src/plugins/groups/groupIntelligence.js";

test("WhatsApp group invite links are not reported as suspicious external links", () => {
  assert.equal(hasSuspiciousGroupLink("Join https://chat.whatsapp.com/AbCdEf123"), false);
});

test("external links are flagged while ordinary text is ignored", () => {
  assert.equal(hasSuspiciousGroupLink("Visit https://example.com/path"), true);
  assert.equal(hasSuspiciousGroupLink("hello everyone"), false);
});

test("group info command reports live metadata without requiring admin privileges", async () => {
  let sent;
  await plugin.commands.find((command) => command.name === "groupstats").run({
    isGroup: true,
    jid: "123@g.us",
    sock: {
      async groupMetadata() {
        return {
          subject: "Community",
          creation: 1700000000,
          announce: true,
          restrict: false,
          participants: [{ admin: "superadmin" }, { admin: "admin" }, {}],
        };
      },
      async sendMessage(_jid, payload) { sent = payload.text; },
    },
  }, "");
  assert.match(sent, /Community/);
  assert.match(sent, /Members: 3/);
  assert.match(sent, /Admins: 2/);
  assert.match(sent, /Announcements only: Yes/);
});

test("group info is politely rejected in private chats", async () => {
  let sent;
  await plugin.commands.find((command) => command.name === "groupstats").run({
    isGroup: false,
    jid: "user@s.whatsapp.net",
    sock: { async sendMessage(_jid, payload) { sent = payload.text; } },
  }, "");
  assert.match(sent, /inside a group/);
});
