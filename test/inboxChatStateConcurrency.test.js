import test from "node:test";
import assert from "node:assert/strict";
import {
  loadInboxChatState,
  markInboxChatRead,
  saveInboxChatState,
  updateInboxChatPreference,
} from "../src/inboxHistoryStore.js";

test("marking a conversation read cannot overwrite a concurrent pin or archive change", async () => {
  const envNames = ["CF_ACCOUNT_ID", "CF_D1_DATABASE_ID", "CF_API_TOKEN"];
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const previousFetch = globalThis.fetch;
  const rows = new Map();
  for (const name of envNames) process.env[name] = "test";
  globalThis.fetch = async (_url, options = {}) => {
    const request = JSON.parse(options.body || "{}");
    const params = request.params || [];
    let results = [];
    if (request.sql?.startsWith("SELECT state_json")) {
      const json = rows.get(String(params[0]));
      results = json ? [{ state_json: json }] : [];
    } else if (request.sql?.startsWith("INSERT INTO bot_state")) {
      rows.set(String(params[0]), String(params[1]));
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ success: true, result: [{ results }] }),
    };
  };

  try {
    const jid = "2348012345678@s.whatsapp.net";
    await saveInboxChatState("test-session", {
      [jid]: { pinned: false, archived: false, unread: true, updatedAt: 1 },
    });

    await Promise.all([
      markInboxChatRead("test-session", jid),
      updateInboxChatPreference("test-session", jid, "pinned", true),
    ]);

    const state = await loadInboxChatState("test-session");
    assert.equal(state[jid].unread, false);
    assert.equal(state[jid].pinned, true);
    assert.equal(state[jid].archived, false);
  } finally {
    globalThis.fetch = previousFetch;
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  }
});

test("marking a conversation read rejects invalid WhatsApp identifiers", async () => {
  await assert.rejects(
    markInboxChatRead("test-session", "not-a-whatsapp-chat"),
    /valid WhatsApp conversation/,
  );
});
