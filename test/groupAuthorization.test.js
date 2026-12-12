import test from "node:test";
import assert from "node:assert/strict";
import { requireGroupAdmin } from "../src/plugins/groups/groupSuite.js";

function fakeSocket(participants) {
  const sent = [];
  return {
    user: { id: "100:2@s.whatsapp.net" },
    sent,
    async groupMetadata() { return { participants }; },
    async sendMessage(jid, payload) { sent.push({ jid, payload }); },
  };
}

test("group management denies a non-admin caller", async () => {
  const sock = fakeSocket([
    { id: "100@s.whatsapp.net", admin: "admin" },
    { id: "200@s.whatsapp.net", admin: null },
  ]);
  const result = await requireGroupAdmin({ sock, jid: "group@g.us", sender: "200@s.whatsapp.net" });
  assert.equal(result, null);
  assert.match(sock.sent[0].payload.text, /Only group admins/);
});

test("group management requires the bot itself to be an admin", async () => {
  const sock = fakeSocket([
    { id: "100@s.whatsapp.net", admin: null },
    { id: "200@s.whatsapp.net", admin: "admin" },
  ]);
  const result = await requireGroupAdmin({ sock, jid: "group@g.us", sender: "200@s.whatsapp.net" });
  assert.equal(result, null);
  assert.match(sock.sent[0].payload.text, /Make the bot a group admin/);
});

test("group management allows an admin when the bot is also an admin", async () => {
  const participants = [
    { id: "100@s.whatsapp.net", admin: "admin" },
    { id: "200@s.whatsapp.net", admin: "superadmin" },
  ];
  const sock = fakeSocket(participants);
  const result = await requireGroupAdmin({ sock, jid: "group@g.us", sender: "200@s.whatsapp.net" });
  assert.deepEqual(result.participants, participants);
  assert.equal(sock.sent.length, 0);
});
